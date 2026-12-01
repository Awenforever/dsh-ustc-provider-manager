/**
 * Host half of dsh-ustc-provider-manager.
 *
 * Registers one in-process LLM adapter ("ustc-lb") that fronts N USTC keys. The
 * adapter is the only place that sees every model request, so new sessions,
 * subagents, scheduled tasks and peer sessions all pass the same admission gate.
 * Keys never leave this process: the client half only sees pool state.
 */

import { KeyPool, eligibility as poolEligibility, recentHits, cooldownRemaining, wallSeverity } from './pool.js'
import { buildBody, postStream, translateChunk, UpstreamError } from './upstream.js'
import { requestFromBody, chunksFromInternal, finalChunk, sseFrame, SSE_DONE } from './endpoint.js'
import { VERSION } from './version.js'
import { networkInterfaces } from 'node:os'
import { createHash } from 'node:crypto'

function ownedNetworkInterfaces() {
  return networkInterfaces()
}

const ROUTE = '/plugins/dsh-ustc-provider-manager'

/**
 * The edge is a plain HTTP provider: DSH sends no conversation id with the request, so a
 * conversation-to-key binding cannot be observed from the wire alone. The host does emit
 * `llm/stream` (a waterfall) for every model call in this same process, and that carries
 * `options.sessionId`. Both surfaces see the same user text, so the session is recovered by
 * fingerprinting the request and joining the two observations.
 */
const PENDING_SESSION_TTL_MS = 120_000
const PENDING_SESSION_MAX = 500
const pendingSessions = new Map()

function messageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue
    if (typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('')
}

export function requestFingerprint(model, messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null
  // The last user turn is what both shapes preserve: the harness keeps content as blocks,
  // the wire body may already be a string, and the system prompt is assembled differently
  // on each side, so only this part can be compared reliably.
  let lastUser = null
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message && message.role === 'user') { lastUser = message; break }
  }
  if (lastUser === null) return null
  const text = messageText(lastUser.content).trim()
  if (text === '') return null
  return createHash('sha256').update(String(model || '') + '\u0000' + text).digest('hex')
}

function rememberPendingSession(fingerprint, sessionId) {
  if (fingerprint === null || typeof sessionId !== 'string' || sessionId === '') return
  const now = Date.now()
  if (pendingSessions.size >= PENDING_SESSION_MAX) {
    for (const [key, pendingEntry] of pendingSessions) {
      if (now - pendingEntry.at > PENDING_SESSION_TTL_MS) pendingSessions.delete(key)
    }
    if (pendingSessions.size >= PENDING_SESSION_MAX) {
      const oldest = pendingSessions.keys().next()
      if (!oldest.done) pendingSessions.delete(oldest.value)
    }
  }
  pendingSessions.set(fingerprint, { sessionId, at: now })
}

export function takePendingSession(fingerprint) {
  if (fingerprint === null) return null
  const entry = pendingSessions.get(fingerprint)
  if (entry === undefined) return null
  pendingSessions.delete(fingerprint)
  if (Date.now() - entry.at > PENDING_SESSION_TTL_MS) return null
  return entry.sessionId
}

/**
 * Which pool key does one quota-snapshot entry describe?
 *
 * Edge mode advertises a single provider row (`ustc-lb`), so every key arrives under the
 * same provider id and the id lookup cannot find it. The credential ref still names the
 * key, so fall back to it — otherwise the poll reports "no keys in snapshot" forever and
 * the quota windows are never applied.
 */
export function budgetKeyFor(keys, entry) {
  const provider = String((entry && entry.provider) || '')
  const id = provider.replace(/^ustc-/, '')
  const byId = keys.find((key) => key.id === id)
  if (byId !== undefined) return byId
  const ref = entry && typeof entry.keyRef === 'string' ? entry.keyRef : ''
  if (ref === '') return undefined
  const byRef = keys.filter((key) => key.credential === ref)
  return byRef.length === 1 ? byRef[0] : undefined
}
const PROVIDER = 'ustc-lb'

/**
 * What a caller should be told when the pool cannot serve right now.
 *
 * A wall is not a rate limit: it clears when a quota window resets, so the wait is minutes
 * to hours and the honest answer is "quota exhausted, about N minutes". Anything shorter
 * is a burst or a fault and stays a plain rate limit. Returns null when the generic
 * failure is the right answer.
 */
export function exhaustionError(lastError, rawSoonestMs) {
  if (lastError === null) return null
  if (lastError.code !== 'QUOTA' && lastError.code !== 'RATE_LIMIT') return null
  if (!(rawSoonestMs >= 5 * 60_000)) return null
  const minutes = Math.max(1, Math.round(rawSoonestMs / 60_000))
  return {
    message: '额度已用尽，约 ' + minutes + ' 分钟后恢复',
    code: 'QUOTA',
    status: lastError.status,
    failure: { message: 'quota exhausted', code: 'QUOTA' },
    minutes,
  }
}


const PROVIDER_NAME = 'USTC 号池'
const DEFAULT_BASE_URL = 'https://api.llm.ustc.edu.cn'

/** Models the pool route advertises; ids mirror the USTC gateway's own list. */
const CATALOG = [
  {
    id: 'deepseek-v4-flash-ascend',
    name: 'deepseek-v4-flash-ascend',
    description: 'USTC 网关上的 DeepSeek Flash（Ascend 后端）',
    contextWindow: 1000000,
    maxTokens: 8192,
  },
  {
    id: 'smart/default',
    name: 'smart/default',
    description: 'USTC 网关的自动路由模型',
    contextWindow: 1000000,
    maxTokens: 8192,
  },
  {
    // The id the official USTC DSH guide uses; without it users following the guide hit
    // UNKNOWN_MODEL and no key is ever tried.
    id: 'deepseek-flash',
    name: 'deepseek-flash',
    description: 'DeepSeek Flash（USTC 官方 DSH 指南模型）',
    contextWindow: 393216,
    maxTokens: 32768,
  },
]

const EFFORTS = [
  { id: 'off', name: 'none' },
  { id: 'low', name: 'low' },
  { id: 'high', name: 'high' },
  { id: 'max', name: 'max' },
]

// webServer is required again: probing it with ctx.get() let apply run before the HTTP server
// was published, so the edge routes were silently skipped and never registered later (/state
// returned 404 forever). A headless profile cannot host the edge at all — see AUDIT.md.
export const inject = ['llm', 'webServer']

const PI_AI_PLUGIN = '@deepseek-ai/dsh-llm-pi-ai'

/** Key ids that cannot be used: 'lb' is our own adapter, 'llm' is the tokenworks row. */
/**
 * Optional cap on a request body, in bytes. 0 (the default) means "no cap": the edge is a
 * pass-through, and deciding how large a prompt may be is the host's call, not this plugin's.
 * A long conversation can legitimately exceed any fixed number, so a cap here is only a
 * backstop for a deployment that wants one.
 */
let maxBodyBytes = 0

const RESERVED_KEY_IDS = new Set(['lb', 'llm'])

/**
 * Cap on simultaneous upstream requests, shared by every pool in this process.
 *
 * A tunnel or gateway may only accept a few concurrent connections; the rest hang until the
 * connect timeout and look like broken keys. Setting `maxConcurrentRequests` makes the pool
 * queue instead of opening doomed connections. 0 keeps the old unlimited behaviour.
 */
let maxUpstreamRequests = 0
let upstreamActive = 0
const upstreamWaiters = []
function releaseUpstreamSlot() {
  const next = upstreamWaiters.shift()
  // Hand the slot over rather than bouncing the counter, so a waiter cannot overtake.
  if (next !== undefined) next()
  else upstreamActive = Math.max(0, upstreamActive - 1)
}
function acquireUpstreamSlot() {
  if (maxUpstreamRequests <= 0) return Promise.resolve(() => {})
  if (upstreamActive < maxUpstreamRequests) {
    upstreamActive += 1
    return Promise.resolve(() => releaseUpstreamSlot())
  }
  return new Promise((resolve) => upstreamWaiters.push(resolve)).then(() => () => releaseUpstreamSlot())
}

/**
 * Serialise management writes for the whole process.
 *
 * "Check it is free, tag the ref, set the secret, commit the config" is not atomic, and a
 * plugin reload starts a new apply() — a per-apply lock would let two adds interleave
 * across that boundary and leave one key pointing at the other's secret.
 */
let writeChain = Promise.resolve()
function withWriteLock(task) {
  const run = writeChain.then(task, task)
  // Keep the chain alive even when a task rejects.
  writeChain = run.then(() => undefined, () => undefined)
  return run
}

/** Effective config of one loader row, mirroring how the host composes patches. */
function rowConfig(row) {
  // Prefer the loader's composed value: the home layer is applied last, so reading
  // override() first would report a value the host has already superseded.
  const composed = row && row.entry && row.entry.options ? row.entry.options.config : null
  if (composed && typeof composed === 'object' && Object.keys(composed).length > 0) return composed
  const override = row && row.override && typeof row.override === 'object' ? row.override : null
  if (override && Object.keys(override).length > 0) return override
  const inherited = row && row.inherited && typeof row.inherited === 'object' ? row.inherited : null
  if (inherited && Object.keys(inherited).length > 0) return inherited
  const direct = row && row.entry && row.entry.options && row.entry.options.config
  return direct && typeof direct === 'object' ? direct : {}
}

/**
 * Seed the pool from the providers the profile already declares, so an existing
 * installation upgrades with zero manual configuration. Explicit config wins.
 */
const POOL_REF_PREFIX = 'USTC_POOL_'
/** The credential ref holding the edge token. Not a key: discovery must never adopt it. */
const EDGE_TOKEN_REF = POOL_REF_PREFIX + 'LB_EDGE_TOKEN'

/** A credential ref that names a USTC key, legacy (USTC_API_KEY, USTC1_API_KEY) or pooled. */
const USTC_KEY_REF = /^USTC(\d*_API_KEY|\d*(?:_POOL)?_[A-Za-z0-9_]*_API_KEY)$/

/** NFC, no control/format characters, bounded: a label is identity, not free text. */
function normalizeLabel(raw) {
  return String(raw)
    .normalize('NFC')
    // Everything Unicode classifies as control, format, or line/paragraph separator.
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .trim()
    .slice(0, 64)
}

/**
 * Derive a pool-owned credential reference. The prefix keeps user-added keys from
 * colliding with the provider refs the profile declares (USTC_FLH_API_KEY and friends);
 * labels that slug to nothing get a deterministic suffix.
 */
function refFor(label) {
  const stem = String(label).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  if (stem !== '') return POOL_REF_PREFIX + stem + '_API_KEY'
  let hash = 0
  for (const char of String(label)) hash = (hash * 31 + char.codePointAt(0)) >>> 0
  return POOL_REF_PREFIX + 'KEY_' + hash.toString(36).toUpperCase() + '_API_KEY'
}

/** Every apiKeyEnv the profile's own providers declare, regardless of pool state. */
function declaredProviderRefs(editor) {
  if (!editor || typeof editor.configuration !== 'function') return new Set()
  let rows = []
  // Best effort here: callers that need to distinguish a read failure use resolveKeys,
  // which lets the error through.
  try { rows = editor.configuration() } catch { return new Set() }
  const refs = new Set()
  for (const row of Array.isArray(rows) ? rows : []) {
    const name = row && row.entry && row.entry.options ? row.entry.options.name : null
    if (name !== PI_AI_PLUGIN) continue
    const providers = rowConfig(row).providers
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) continue
    for (const definition of Object.values(providers)) {
      const ref = definition && typeof definition === 'object' && typeof definition.apiKeyEnv === 'string'
        ? definition.apiKeyEnv.trim()
        : ''
      if (ref !== '') refs.add(ref)
    }
  }
  return refs
}

function discoverKeysFromConfig(editor) {
  if (!editor || typeof editor.configuration !== 'function') return []
  let rows = []
  // Swallowing this into an empty list is what made the caller's "discovery failed"
  // branch unreachable: a failed read looked exactly like "nothing configured".
  rows = editor.configuration()
  const found = []
  const seen = new Set()
  for (const row of Array.isArray(rows) ? rows : []) {
    const name = row && row.entry && row.entry.options ? row.entry.options.name : null
    if (name !== PI_AI_PLUGIN) continue
    const providers = rowConfig(row).providers
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) continue
    for (const [providerId, definition] of Object.entries(providers)) {
      if (!/^ustc-/.test(providerId)) continue
      const value = definition && typeof definition === 'object' ? definition : {}
      const ref = typeof value.apiKeyEnv === 'string' ? value.apiKeyEnv.trim() : ''
      // 'ustc-lb' is this plugin's own provider row; its credential is the edge token, not
      // a key. Discovering it on the second boot created a fake key that could be deleted,
      // which withdrew the row and the token with it.
      if (providerId === PROVIDER) continue
      if (ref === '' || ref === EDGE_TOKEN_REF) continue
      if (!USTC_KEY_REF.test(ref)) continue
      if (seen.has(providerId) || seen.has('ref:' + ref)) continue
      seen.add(providerId)
      seen.add('ref:' + ref)
      found.push({
        id: providerId.replace(/^ustc-/, ''),
        // A profile's displayName is untrusted text; it goes through the same
        // normalisation as a label typed in the UI.
        label: normalizeLabel(typeof value.displayName === 'string' && value.displayName !== '' ? value.displayName : providerId),
        credential: ref,
      })
    }
  }
  return found
}



/** Limits are recomputed per apply so removing an override restores the default. */
function keyLimits(config) {
  // Every tuning knob the pool exposes must be forwarded, or a documented option is
  // silently ignored.
  const limits = {}
  for (const name of ['concurrency', 'rpm', 'wallFraction', 'cooldownMs', 'rpmWindowMs', 'lookaheadMs',
    'burnRateSmoothing', 'budgetFreshMs', 'strikeThreshold', 'strikeCooldownMs']) {
    const value = config[name]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) limits[name] = value
  }
  return limits
}

/** The breaker outlives apply(): a config write must not hide a tripped pool. */
function newFuseState() {
  return { failures: 0, trippedAt: 0, threshold: 5, cooldownMs: 60_000, probeLeaseMs: 120_000, probeAt: 0, probeGeneration: 0, lastCode: null }
}

/** Pools survive an apply()/dispose() cycle; a config write restarts the instance. */
const sharedPools = new Map() // baseURL -> { pool, fuse }

export function apply(ctx, config = {}) {
  // Edge mode makes `ustc-lb` a normal provider row that pi-ai talks to over OpenAI. It is
  // the default now that the token mints itself; `edgeMode: false` keeps the old adapter
  // path for one release as an escape hatch.
  // A link that only accepts a few simultaneous connections (a VPN tunnel, a strict
  // gateway) fails the rest with connect timeouts, which then look like broken keys.
  maxUpstreamRequests = Number.isFinite(config.maxConcurrentRequests) && config.maxConcurrentRequests > 0
    ? Math.floor(config.maxConcurrentRequests)
    : 0
  // See maxBodyBytes: default 0 keeps the pass-through unlimited.
  maxBodyBytes = Number.isFinite(config.maxRequestBodyBytes) && config.maxRequestBodyBytes > 0
    ? Math.floor(config.maxRequestBodyBytes)
    : 0
  const edgeMode = config.edgeMode !== false
  // The edge is the plugin's own HTTP endpoint. Without a web server there is nothing to
  // register, and a provider row pointing at a dead URL is worse than the adapter route —
  // so degrade to adapter mode and record why, instead of hanging in "pending".
  const edgeServed = () => {
    const web = ctx.get('webServer')
    return web !== undefined && web !== null
  }
  // Every route registration goes through this: in a headless profile the service is absent,
  // and a bare ctx.webServer.register would throw during apply and take the plugin down.
  const inertWebServer = { register() { return () => {} }, getOrigin() { return undefined } }
  const webServer = () => (edgeServed() ? ctx.webServer : inertWebServer)
  let edgeActive = edgeMode
  // Set by syncEdgeRow once the token is settled; the route compares against this.
  let edgeTokenValue = null
  const edgeToken = typeof config.edgeToken === 'string' && config.edgeToken.length >= 16
    ? config.edgeToken
    : null

  const configuredKeys = Array.isArray(config.keys) ? config.keys : []
  const managed = config.managed === true
  // Discovery needs configEditor, which is published after plugin apply on a real cold
  // start. An empty result here may mean "no keys" OR "the editor was not up yet", so the
  // resolution is re-run once the service appears (see resolveKeys in settle()).
  const shouldDiscover = !(managed || configuredKeys.length > 0 || config.autoDiscover === false)
  const discovered = shouldDiscover ? discoverKeysFromConfig(ctx.get('configEditor')) : []
  const keys = configuredKeys.length > 0 ? configuredKeys : discovered
  const baseURL = typeof config.baseURL === 'string' && config.baseURL.trim() !== ''
    ? config.baseURL.trim()
    : DEFAULT_BASE_URL
  /** How long a request may wait for a slot when every key is saturated. */
  // Debug drills may outlive a reload; clear them so a torn-down instance is not kept
  // alive by a two-minute timer that still holds a pool reference.
  const holdTimers = new Set()
  // Inflight counts a drill acquired; dispose must give them back.
  const heldCounts = new Map()
  const debugRoutes = config.debug === true
  const queueTimeoutMs = Number.isFinite(config.queueTimeoutMs) && config.queueTimeoutMs >= 0
    ? config.queueTimeoutMs
    : 20_000
  // Keep at most two pools: repeatedly probing a different baseURL would otherwise
  // leave a full pool (with its sticky table) behind for every address.
  const poolKey = baseURL
  if (!sharedPools.has(poolKey) && sharedPools.size >= 2) {
    const oldest = sharedPools.keys().next()
    if (!oldest.done) sharedPools.delete(oldest.value)
  }
  let shared = sharedPools.get(poolKey)
  if (shared === undefined) {
    shared = { pool: new KeyPool(keys, keyLimits(config)), fuse: newFuseState() }
    sharedPools.set(poolKey, shared)
  } else {
    // Surviving keys keep their cooldown, budgets, strikes, sticky bindings and inflight
    // counters; configure() preserves everything by id. Limits are recomputed, so
    // removing an override really does fall back to the defaults.
    shared.pool.setLimits(keyLimits(config))
    shared.pool.configure(keys)
  }
  const pool = shared.pool
  // Test-only handle: proves the pool survives an apply() restart.
  if (ctx && typeof ctx === 'object' && '__exposePool' in ctx) {
    ctx.__poolForTest = pool
    ctx.__refreshBudgetsForTest = () => refreshBudgets()
    ctx.__forceFuseTrippedAt = (value) => { fuse.trippedAt = value }
    // There is no `fuse.stage`: the reported stage is derived (fuseStage()). Writing one
    // made "reset the fuse" look like it worked while the state still read as tripped.
    ctx.__resetFuseForTest = () => {
      fuse.failures = 0
      fuse.trippedAt = 0
      fuse.probeAt = 0
    }
  }

  // A broken adapter would otherwise take every model call down with it. After
  // repeated failures the pool stops dispatching, cools down, and then lets a single
  // probe through (half-open) instead of retrying forever.
  const fuse = shared.fuse
  fuse.threshold = Number.isFinite(config.fuseThreshold) && config.fuseThreshold > 0 ? config.fuseThreshold : 5
  fuse.cooldownMs = Number.isFinite(config.fuseCooldownMs) && config.fuseCooldownMs >= 0 ? config.fuseCooldownMs : 60_000
  fuse.probeLeaseMs = Number.isFinite(config.fuseProbeLeaseMs) && config.fuseProbeLeaseMs > 0 ? config.fuseProbeLeaseMs : 120_000

  /**
   * Elapsed time since the trip, or null when the clock moved backwards.
   *
   * A negative elapsed value used to read as "still cooling": a 600s rollback blocked the
   * pool for 600 extra seconds and reported a retry delay far past the host's cap, so the
   * host dropped the retry instead of waiting.
   */
  function fuseElapsed(now = Date.now()) {
    if (fuse.trippedAt === 0) return null
    const elapsed = now - fuse.trippedAt
    return elapsed >= 0 ? elapsed : null
  }

  function fuseBlocked() {
    const elapsed = fuseElapsed()
    // Unknown (backwards clock) counts as expired: a broken clock must not hold the pool shut.
    return elapsed !== null && elapsed < fuse.cooldownMs
  }

  /** pass | blocked | armed (cooldown over, probe not yet taken) | probe */
  function fuseStage() {
    if (fuse.trippedAt === 0) return 'pass'
    if (fuse.probeAt !== 0) return 'probe'
    return fuseBlocked() ? 'blocked' : 'armed'
  }

  /**
   * One gate for all three fuse states. `probe` is granted to exactly one request
   * after the cooldown; concurrent requests see `blocked` until it settles.
   */
  function enterFuse() {
    if (fuse.trippedAt === 0) return { kind: 'pass' }
    const now = Date.now()
    // A backwards clock makes the age negative; that must reclaim the lease, not hold it
    // forever (a stuck probe would keep the whole pool on LB_TRIPPED until the clock caught up).
    const probeAge = fuse.probeAt !== 0 ? now - fuse.probeAt : 0
    if (fuse.probeAt !== 0 && (!(probeAge >= 0) || probeAge > fuse.probeLeaseMs)) {
      // The lease expired: bump the generation so a late settlement cannot claim the
      // probe that replaces it.
      fuse.probeAt = 0
      fuse.probeGeneration += 1
    }
    const elapsed = fuseElapsed(now)
    if (elapsed !== null && elapsed < fuse.cooldownMs) return { kind: 'blocked' }
    if (fuse.probeAt !== 0) return { kind: 'blocked' }
    fuse.probeAt = now
    return { kind: 'probe', token: fuse.probeGeneration }
  }

  function settleProbe(gate, ok) {
    if (gate === null || gate.kind !== 'probe') return
    // Only the probe that still owns the lease may settle it.
    if (gate.token !== fuse.probeGeneration || fuse.probeAt === 0) return
    fuse.probeAt = 0
    if (ok) {
      fuse.failures = 0
      fuse.trippedAt = 0
    } else {
      fuse.trippedAt = Date.now()
      fuse.failures = Math.max(fuse.failures, fuse.threshold)
    }
  }

  function recordSuccess() {
    fuse.failures = 0
    fuse.trippedAt = 0
    // A recovered pool must not keep reporting the fault that tripped it.
    fuse.lastCode = null
  }

  function recordFailure(code = null) {
    fuse.lastCode = code
    fuse.failures += 1
    if (fuse.failures >= fuse.threshold) {
      fuse.trippedAt = Date.now()
      note({ kind: 'fuse-tripped', failures: fuse.failures })
    }
  }

  let budgetPolling = true

  let lastRequest = null
  let lastRawShape = null
  let lastServed = null
  const log = []
  const note = (entry) => {
    log.push({ at: Date.now(), ...entry })
    if (log.length > 200) log.shift()
  }

  function catalogEntry(model) {
    // Keep both shapes: the runtime reads the flat fields for display and the nested
    // ones for capacity; extra properties are ignored.
    return Object.assign({ provider: PROVIDER }, model, {
      inputModalities: ['text'],
      context: { contextWindow: model.contextWindow },
      defaultMaxTokens: model.maxTokens,
    })
  }

  function exactInfo(modelId) {
    // A deployment may be authorised for models this file has never heard of; refusing
    // them makes the whole route unusable for that account.
    const model = CATALOG.find((candidate) => candidate.id === modelId)
      ?? { id: modelId, name: String(modelId), description: 'USTC gateway model', contextWindow: 262_144, maxTokens: 32_768 }
    return {
      provider: PROVIDER,
      id: model.id,
      name: model.name,
      description: model.description,
      inputModalities: ['text'],
      context: { contextWindow: model.contextWindow },
      defaultMaxTokens: model.maxTokens,
      reasoning: { efforts: EFFORTS.map((effort) => Object.assign({}, effort)), defaultEffort: 'high' },
    }
  }

  async function resolveApiKey(ref, signal) {
    if (typeof ref !== 'string' || ref === '') return undefined
    let credentials = ctx.get('credentials')
    if (credentials === undefined || credentials === null) {
      // The service is published seconds after start-up. Treating that window as "the key
      // has no credential" rests the key for a minute while the credential is in fact fine.
      for (let attempt = 0; attempt < 32 && (credentials === undefined || credentials === null); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        credentials = ctx.get('credentials')
      }
      if (credentials === undefined || credentials === null) {
        throw new UpstreamError('credential store is not ready yet', { code: 'STORE_NOT_READY' })
      }
    }
    if (typeof credentials.resolve === 'function') {
      try {
        // resolve() answers { value, source }, not a bare string. A hung credential
        // store must not pin a slot forever, and an IO error is not a dead key.
        let timer = null
        let onAbort = null
        const guard = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new UpstreamError('credential store timed out', { code: 'TIMEOUT' })), 5_000)
          if (signal && typeof signal.addEventListener === 'function') {
            onAbort = () => reject(new UpstreamError('aborted', { code: 'ABORTED' }))
            signal.addEventListener('abort', onAbort, { once: true })
          }
        })
        let resolved
        try {
          resolved = await Promise.race([credentials.resolve(ref), guard])
        } finally {
          // Leaving the listener behind leaks one per request on a long-lived signal.
          if (timer !== null) clearTimeout(timer)
          if (onAbort !== null && signal) signal.removeEventListener('abort', onAbort)
        }
        const value = resolved && typeof resolved === 'object' ? resolved.value : resolved
        if (typeof value === 'string' && value !== '') {
          knownSecrets.delete(value)
          knownSecrets.add(value)
          // The secret is back: do not keep the key rested for a missing-credential error.
          // Only a credential that came BACK clears its rest. Clearing on every resolve
          // would reset strikes to 1 and erase a 429 cooldown earned by another request.
          const key = pool.keys.find((candidate) => candidate.credential === ref)
          if (key !== undefined && key.lastError !== null && key.lastError.code === 'MISSING_CREDENTIAL') {
            key.cooldownUntil = null
            key.lastError = null
          }
          while (knownSecrets.size > 64) knownSecrets.delete(knownSecrets.values().next().value)
          return value
        }
      } catch (error) {
        if (error instanceof UpstreamError) throw error
        // Do not echo the store's own message: it may quote the secret it failed to read, and
        // at this moment scrub() does not know that secret yet. The kind plus the ref is the
        // diagnostic; the raw text is not worth the leak.
        note({ kind: 'credential-error', ref, reason: typeof error.name === 'string' ? scrub(error.name).slice(0, 40) : 'unknown' })
        throw new UpstreamError('credential store unavailable', { code: 'TRANSPORT' })
      }
    }
    const fromEnv = typeof process !== 'undefined' ? process.env[ref] : undefined
    if (typeof fromEnv === 'string' && fromEnv !== '') {
      // An env-resolved secret is just as leakable as a stored one.
      knownSecrets.delete(fromEnv)
      knownSecrets.add(fromEnv)
      while (knownSecrets.size > 64) knownSecrets.delete(knownSecrets.values().next().value)
    }
    return typeof fromEnv === 'string' && fromEnv !== '' ? fromEnv : undefined
  }

  /**
   * One attempt against one key. Returns the chunks it produced, or throws an
   * UpstreamError the caller can classify (429 rests the key and retries).
   */
  async function* attempt(key, options, signal) {
    const apiKey = await resolveApiKey(key.credential, signal)
    if (apiKey === undefined) {
      throw new UpstreamError('missing credential ' + key.credential, { code: 'MISSING_CREDENTIAL' })
    }
    // Edge requests carry the caller's own JSON: forward it unchanged. Adapter requests are
    // built here because the host hands us structured options instead.
    const body = options.rawBody !== undefined && options.rawBody !== null ? options.rawBody : buildBody(options)
    const state = { indexHint: Date.now(), blocks: null, usage: undefined, finishReason: null, sawFinish: false, sawDone: false }
    const meta = { sawDone: false, sawEof: false }
    try {
    for await (const payload of postStream({ baseURL, apiKey, body, signal, meta })) {
      let chunks
      try {
        chunks = translateChunk(payload, state)
      } catch (error) {
        // A translation failure is not a transport problem: retrying another key would
        // hide the real defect and burn the whole pool.
        const failure = new UpstreamError('invalid response frame: ' + String(error && error.message || error), { code: 'INVALID_RESPONSE' })
        failure.partialUsage = state.usage
        throw failure
      }
      for (const chunk of chunks) yield { chunk, key: key.id }
    }
    } catch (error) {
      // A frame carrying usage may already have arrived; losing it would under-report
      // the turn, so attach whatever was parsed.
      if (error && typeof error === 'object' && error.partialUsage === undefined) error.partialUsage = state.usage
      throw error
    }
    state.sawDone = meta.sawDone
    yield { final: state, key: key.id }
  }

  /**
   * Admission with a short wait. Saturation (every key busy or rate-limited) is
   * temporary by nature: a slot frees up in seconds, so a request waits for one
   * instead of failing immediately. Hard refusals (all cooling, all disabled) still
   * end quickly once the deadline passes.
   */
  // Ticket order keeps the wait queue FIFO: with pure polling, a late arrival can take
  // every slot first and an early waiter starves.
  const waitTickets = []
  let ticketSeq = 0

  /** Recent requests for one key: a timestamp in the future (clock rollback) is not one. */
  // Single implementation lives in pool.js: the rule drifted twice while it was copied.
  function recentHitsOf(key, now) {
    return recentHits(key, now, pool.limits.rpmWindowMs)
  }

  function soonestRecoveryMs(now) {
    const waits = pool.keys
      .filter((key) => key.enabled)
      .map((key) => {
        const cooldown = cooldownRemaining(key, now)
        // Same rule as hardBlock: a timestamp in the future (clock rollback) is not a
        // recent request, or the key looks rate-limited for as long as the drift lasts.
        const recentHits = recentHitsOf(key, now)
        const rpmBlocked = recentHits >= (key.rpm ?? pool.limits.rpm)
        const rpmFree = rpmBlocked && key.rpmHits.length > 0 ? Math.max(0, key.rpmHits[0] + pool.limits.rpmWindowMs - now) : 0
        return Math.max(cooldown, rpmFree)
      })
    return waits.length === 0 ? 0 : Math.min(...waits)
  }

  /** The host gives up instead of waiting when a delay exceeds its own cap. */
  function retryReportCapMs() {
    try {
      const policy = ctx.llm && typeof ctx.llm.providerRetryPolicy === 'function'
        ? ctx.llm.providerRetryPolicy(PROVIDER)
        : null
      if (policy && Number.isFinite(policy.maxDelayMs) && policy.maxDelayMs > 0) return policy.maxDelayMs
    } catch { /* fall through */ }
    return 60_000
  }

  function sleepWithAbort(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) { reject(new UpstreamError('aborted', { code: 'ABORTED' })); return }
      const timer = setTimeout(() => { cleanup(); resolve() }, Math.max(0, ms))
      const onAbort = () => { cleanup(); reject(new UpstreamError('aborted', { code: 'ABORTED' })) }
      const cleanup = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort) }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  async function admitWithWait(scope, signal, exclude = null, deadline = null) {
    if (ctx && typeof ctx === 'object' && '__admitDeadlines' in ctx) ctx.__admitDeadlines.push(deadline)
    // Nothing to wait for: an empty pool or every key disabled is a permanent state.
    if (pool.keys.length === 0 || pool.keys.every((key) => !key.enabled)) return null
    if (signal && signal.aborted) throw new UpstreamError('aborted before admission', { code: 'ABORTED' })
    const now = Date.now()
    const soonestRecovery = Math.min(...pool.keys
      .filter((key) => key.enabled)
      .map((key) => {
        const cooldown = cooldownRemaining(key, now)
        // Only a key that is actually rate-limited has an rpm recovery time. The shared
        // helper applies the same future-timestamp rule as hardBlock; this is the third
        // copy of that rule and it had already drifted twice.
        const recentHits = recentHitsOf(key, now)
        const rpmBlocked = recentHits >= (key.rpm ?? pool.limits.rpm)
        const rpmFree = rpmBlocked && key.rpmHits.length > 0
          ? Math.max(0, key.rpmHits[0] + pool.limits.rpmWindowMs - now)
          : 0
        return Math.max(cooldown, rpmFree)
      }))
    // Waiting is only worthwhile if a slot can actually appear before the deadline.
    if (soonestRecovery > queueTimeoutMs) return null
    // Elapsed time must come from a monotonic source: a wall-clock deadline stretched by a
    // rollback hangs the request for the size of the jump.
    const mono = () => (typeof performance !== 'undefined' && performance && typeof performance.now === 'function' ? performance.now() : Date.now())
    const started = mono()
    // The request owns one queue budget: a later attempt on another key must spend what is
    // left of it, not start a fresh one (that multiplied the wait by the pool size).
    const remainingForRequest = deadline === null ? queueTimeoutMs : Math.max(0, deadline - mono())
    const budget = Math.min(queueTimeoutMs, remainingForRequest)
    let waited = 0
    const ticket = ++ticketSeq
    waitTickets.push(ticket)
    // The ticket must leave the queue on *every* exit path: a cancelled request that
    // keeps its ticket at the head freezes admission for the whole process.
    try {
      for (;;) {
        const tick = Date.now()
        const elapsed = mono() - started
        if (signal && signal.aborted) throw new UpstreamError('aborted while queued', { code: 'ABORTED' })
        const atHead = waitTickets[0] === ticket
        const key = atHead ? pool.admit(tick, scope, exclude) : null
        if (key !== null) {
          if (waited > 0) note({ kind: 'queued-served', scope, waitedMs: waited })
          return key
        }
        if (atHead) {
          // The head could not use the free capacity (for example its retry exclusion
          // covers the only idle key). Let the next waiter try instead of blocking it.
          waitTickets.push(waitTickets.shift())
        }
        if (elapsed >= budget) return null
        const slice = Math.min(waitTickets.length > 1 ? 50 : 200, Math.max(1, budget - elapsed))
        await new Promise((resolve) => setTimeout(resolve, slice))
        waited = Math.round(mono() - started)
      }
    } finally {
      const position = waitTickets.indexOf(ticket)
      if (position >= 0) waitTickets.splice(position, 1)
    }
  }

  /** Re-throw a copy whose message and failure carry no secret. */
  function scrubError(error) {
    if (error === null || typeof error !== 'object') return error
    const message = scrub(String(error.message || error))
    const failure = error.failure && typeof error.failure === 'object'
      ? Object.assign({}, error.failure, { message: scrub(String(error.failure.message || '')) })
      : error.failure
    if (typeof UpstreamError === 'function' && error instanceof UpstreamError) {
      return new UpstreamError(message, {
        status: Number.isFinite(error.status) ? error.status : 0,
        code: error.code || 'TRANSPORT',
        failure: failure ?? undefined,
      })
    }
    return error
  }

  async function* streamImpl(options) {
    // The queue budget belongs to the request: waiting on key A then key B must not
    // restart the clock and multiply the total wait by the pool size.
    // Monotonic like the wait itself: a wall-clock deadline is stretched by a rollback.
    const queueDeadline = (typeof performance !== 'undefined' && performance && typeof performance.now === 'function' ? performance.now() : Date.now()) + queueTimeoutMs
    let gate = null
    let lastError = null
    const rid = Math.random().toString(36).slice(2, 10)
    try {
    if (fuseBlocked()) {
      note({ kind: 'fuse-blocked', failures: fuse.failures })
      // Clamp to what the host will honour: a delay above its cap makes it drop the retry
      // entirely, which is worse than a short one.
      const wait = Math.max(1, Math.min((fuse.trippedAt + fuse.cooldownMs) - Date.now(), retryReportCapMs()))
      throw new UpstreamError('号池熔断中：连续失败 ' + fuse.failures + ' 次，稍后自动恢复', {
        code: 'LB_TRIPPED',
        failure: { message: 'pool fuse is open', code: 'LB_TRIPPED', providerRetryAfterMs: wait },
      })
    }
    const signal = options.signal
    if (pool.keys.length === 0) {
      throw new UpstreamError('号池里还没有 Key：打开 设置 → USTC 号池 → 添加 Key 后再试', { code: 'NO_KEY' })
    }
    const scope = typeof options.sessionId === 'string' ? options.sessionId : null
    // admit() binds a conversation that had no key yet. That provisional binding must
    // not outrank the key that really answered: otherwise a new conversation whose first
    // key fails keeps retrying the bad key on every following turn.
    const hadBinding = scope !== null && pool.sticky.has(scope)
    const tried = new Set()
    // Bounded same-key retries for transient failures. `tried` means "do not ask this key
    // twice in one request", which is right for a refusal but wrong for a gateway hiccup:
    // the key is still eligible, so refusing would break the pool's own promise.
    const transientRetries = new Map()
    const MAX_TRANSIENT_RETRIES = 2
    // A transient failure whose retry was postponed because another key looked available.
    // That other key can turn out to be broken (401, missing credential); the postponed
    // retry is then the only way to serve the request.
    const deferredRetries = new Set()

    const maxRounds = Math.max(1, pool.keys.length)
    let passes = 0
    for (let round = 0; round < maxRounds * (2 + MAX_TRANSIENT_RETRIES * 2); round++) {
      // Re-check every round: the attempt that just failed may have tripped the breaker.
      // Same code and same refusal as the entry check, so a caller cannot tell (or care)
      // whether the breaker opened before or during its request.
      if (round > 0 && fuseBlocked()) {
        note({ kind: 'fuse-blocked', failures: fuse.failures })
        const wait = Math.max(0, retryReportCapMs())
        throw new UpstreamError('号池熔断中：连续失败 ' + fuse.failures + ' 次，稍后自动恢复', {
          code: 'LB_TRIPPED',
          failure: { message: 'pool fuse is open', code: 'LB_TRIPPED', providerRetryAfterMs: wait },
        })
      }
      if (tried.size >= pool.keys.length) {
        if (passes >= 1) break
        // Before giving up, honour a postponed retry. This must come before the recovery
        // check below: a broken sibling is rested for minutes, so soonest > budget would
        // break out while the flaky key is still perfectly usable.
        const deferred = [...deferredRetries].find((id) => (transientRetries.get(id) ?? 0) < MAX_TRANSIENT_RETRIES)
        if (deferred !== undefined) {
          transientRetries.set(deferred, (transientRetries.get(deferred) ?? 0) + 1)
          tried.delete(deferred)
          continue
        }
        const soonest = soonestRecoveryMs(Date.now())
        // Nothing is recovering: a second pass would just repeat every failed call.
        if (!(soonest > 0) || soonest > queueTimeoutMs) break
        passes += 1
        await sleepWithAbort(soonest, signal)
        tried.clear()
      }
      const key = await admitWithWait(scope, signal, tried, queueDeadline)
      if (key === null) {
        const rawSoonest = Math.max(soonestRecoveryMs(Date.now()) || 0, soonestWallResetMs(Date.now())) || queueTimeoutMs
        const soonest = Math.max(1, Math.min(rawSoonest, retryReportCapMs()))
        // Only a quota wall (or a rate limit that lasts until a window resets) is worth
        // reporting as exhausted. A 500, an auth failure or a strike cooldown are key or
        // provider faults: telling the user "quota exhausted" would be a lie.
        // This check used to live inside `lastError === null`, where it could never be
        // true: a wall leaves lastError set, so the wall was reported as a plain rate
        // limit and the retry policy never saw QUOTA.
        const exhausted = exhaustionError(lastError, rawSoonest)
        if (exhausted !== null) {
          note({ kind: 'exhausted', scope, message: 'quota exhausted for ' + exhausted.minutes + 'min' })
          throw new UpstreamError(exhausted.message, { code: exhausted.code, failure: exhausted.failure })
        }
        if (lastError === null) {
          const enabled = pool.keys.filter((key) => key.enabled)
          if (enabled.length === 0) {
            note({ kind: 'exhausted', scope, message: 'no enabled key' })
            throw new UpstreamError('every key is disabled', { code: 'NO_KEY' })
          }
          // Every key is momentarily busy, cooling or rate-limited: tell the runtime to
          // wait rather than presenting this as a permanent failure.
          // Report a delay the host's retry policy can actually honour; a value above its
          // maxDelayMs makes it drop the retry instead of waiting.
          note({ kind: 'exhausted', scope, message: 'all keys busy for ' + soonest + 'ms' })
          throw new UpstreamError('all keys are busy or cooling down', {
            code: 'RATE_LIMIT',
            failure: { message: 'all keys are busy or cooling down', code: 'RATE_LIMIT', providerRetryAfterMs: soonest },
          })
        }
        const message = lastError !== null
          ? 'no key left after ' + tried.size + ' attempts: ' + lastError.code
          : 'no key is eligible right now'
        note({ kind: 'exhausted', scope, message })
        throw new UpstreamError(message, { code: lastError ? lastError.code : 'NO_KEY' })
      }
      if (gate === null) {
        // Claim the half-open probe only once a key is in hand: holding it while
        // queued would reject every other request for the whole queue window.
        gate = enterFuse()
        if (gate.kind === 'blocked') {
          pool.release(key.id)
          note({ kind: 'fuse-blocked', failures: fuse.failures })
          // If the cooldown is already over, the block is the probe's lease. Reporting 1ms
          // made the host retry immediately into the still-open breaker and spend its only
          // retry; tell it how long the probe may take.
          const cooling = Math.max(0, (fuse.trippedAt + fuse.cooldownMs) - Date.now())
          const lease = fuse.probeAt !== 0 ? Math.min(fuse.probeLeaseMs, 5_000) : 0
          const wait = Math.max(1, Math.min(Math.max(cooling, lease), retryReportCapMs()))
          throw new UpstreamError('号池熔断中：连续失败 ' + fuse.failures + ' 次，稍后自动恢复', {
            code: 'LB_TRIPPED',
            failure: { message: 'pool fuse is open', code: 'LB_TRIPPED', providerRetryAfterMs: wait },
          })
        }
        if (gate.kind === 'probe') note({ kind: 'fuse-probe', failures: fuse.failures })
      }
      tried.add(key.id)
      if (typeof options.onDispatch === 'function') {
        try { options.onDispatch(key.id) } catch { /* attribution is best-effort */ }
      }
      note({ kind: 'dispatch', rid, scope, key: key.id, model: options.model, purpose: options.purpose })
      const releaseUpstream = await acquireUpstreamSlot()
      const startedAt = Date.now()
      let final = null
      let usageYielded = false
      let yielded = 0
      let visibleBlocks = 0
      try {
        for await (const item of attempt(key, options, signal)) {
          if (item.final !== undefined) {
            final = item.final
            continue
          }
          yield item.chunk
          yielded += 1
          if (item.chunk.type === 'block-start') {
            visibleBlocks += 1
            if (gate !== null && gate.kind === 'probe') {
              // The probe proved the pool works; release the gate immediately instead of
              // holding everyone off until the whole answer finishes.
              settleProbe(gate, true)
              gate = { kind: 'settled' }
            }
          }
        }
        if (final !== null && final.sawFinish !== true) {
          // Both direct adapters treat a missing finish_reason as a broken stream, even
          // when a trailing [DONE] arrived.
          throw new UpstreamError('stream ended without finish_reason', { code: 'STREAM_CLOSED' })
        }
        if (final !== null && final.finishReason === 'content_filter') {
          // A pure refusal carries no visible blocks; calling it EMPTY_RESPONSE would
          // retry the same refusal on every key. Usage is real and must be billed.
          if (!usageYielded && final.usage !== undefined) { usageYielded = true; yield { type: 'usage', usage: final.usage } }
          throw new UpstreamError('content filtered by the provider', { code: 'CONTENT_REFUSED' })
        }
        if (final !== null && final.finishReason !== null
          && !['stop', 'end', 'length', 'tool_calls', 'function_call', 'content_filter'].includes(final.finishReason)) {
          throw new UpstreamError('unknown finish reason: ' + String(final.finishReason), { code: 'INVALID_RESPONSE' })
        }
        if (final !== null && visibleBlocks === 0) {
          throw new UpstreamError('upstream returned an empty completion', { code: 'EMPTY_RESPONSE' })
        }
        if (final !== null && final.finishReason !== 'length' && Array.isArray(final.toolArguments)) {
          for (const entry of final.toolArguments) {
            try {
              if (entry.trim() !== '') JSON.parse(entry)
            } catch {
              if (!usageYielded && final.usage !== undefined) { usageYielded = true; yield { type: 'usage', usage: final.usage } }
              throw new UpstreamError('tool arguments are not valid JSON', { code: 'MALFORMED_RESPONSE' })
            }
          }
        }
        // Another key just served a request the failed one could not: that is the only
        // evidence that the failure was this key's fault rather than the gateway's.
        if (lastError !== null) {
          const failedCode = lastError && lastError.code ? lastError.code : 'TRANSPORT'
          if (failedCode === 'SERVER' || failedCode === 'TIMEOUT' || failedCode === 'TRANSPORT' || failedCode === 'INVALID_RESPONSE') {
            for (const failedId of tried) {
              if (failedId !== key.id) pool.strike(failedId, Date.now(), { code: failedCode, at: Date.now() })
            }
          }
        }
        recordSuccess()
        pool.clearKeyError(key.id)
        note({ kind: 'served', rid, scope, key: key.id, elapsedMs: Date.now() - startedAt })
        // Edge requests carry no conversation id, so the last served key is the only
        // truthful "who is working right now" signal the card can show.
        lastServed = { key: key.id, at: Date.now(), scope }
        // Only a conversation without a live binding adopts this key; a borrow or a
        // transient-failure retry returns to its original, cache-warm key.
        if (scope !== null) {
          if (hadBinding) pool.claim(scope, key.id)
          else pool.promote(scope, key.id)
        }
        if (final !== null) {
          if (final.usage !== undefined && !usageYielded) {
            usageYielded = true
            yield { type: 'usage', usage: final.usage }
          }
          const kind = final.finishReason === 'length'
            ? { kind: 'max-tokens' }
            : final.finishReason === 'tool_calls' || final.finishReason === 'function_call'
              ? { kind: 'tool-calls' }
              : final.finishReason === 'content_filter'
                ? { kind: 'error', failure: { message: 'content filtered by the provider', code: 'CONTENT_REFUSED' } }
                : { kind: 'stop' }
          yield { type: 'finish', reason: kind }
        }
        return
      } catch (error) {
        lastError = error
        const code = error && error.code ? error.code : 'TRANSPORT'
        const status = error && Number.isFinite(error.status) ? error.status : 0
        note({ kind: 'attempt-failed', rid, scope, key: key.id, code, message: scrub(String(error && error.message || error)).slice(0, 200) })
        // A transient failure with nothing delivered yet will be retried on this same key.
        // That retry is still the same request, so it must not strike or rest the key twice.
        const transientFault = code === 'SERVER' || code === 'TRANSPORT' || code === 'TIMEOUT' || code === 'STREAM_CLOSED'
        // Retrying this key is only right when there is nothing else to try. With another
        // eligible key the pool must move on: a sticky binding would otherwise send the same
        // failing key back, spending 2 extra upstream calls per request while healthy keys
        // sat idle, and the bad key would never accumulate the strikes that rest it.
        const now = Date.now()
        const anotherKeyAvailable = pool.keys.some((other) => other.id !== key.id
          && other.enabled
          && !tried.has(other.id)
          && poolEligibility(other, pool.limits, now) === null)
        const willRetrySameKey = transientFault && yielded === 0 && !anotherKeyAvailable
          && (transientRetries.get(key.id) ?? 0) < MAX_TRANSIENT_RETRIES
        if (!willRetrySameKey) pool.noteKeyError(key.id, { code, status, at: Date.now(), message: scrub(String(error && error.message || error)).slice(0, 120) })
        // A store that is still starting up is nobody's fault: it must not cool the key.
    const keyScopedEarly = code === 'RATE_LIMIT' || code === 'QUOTA' || code === 'AUTH' || code === 'MISSING_CREDENTIAL'
        // A credential-store failure is global, not this key's fault: blaming the key
        // would rest every key and then report the wrong reason.
        const storeFailure = code === 'TRANSPORT' && /credential|keyring|vault/i.test(String(error && error.message || ''))
        // Strike is normally attributed when another key serves the same request (see the
        // success path). With a single key there is nobody else to blame, so a repeated
        // failure is this key's own.
        if (pool.keys.length === 1 && !storeFailure && !willRetrySameKey && code !== 'STORE_NOT_READY') {
          pool.strike(key.id, Date.now(), { code, status, at: Date.now(), message: scrub(String(error && error.message || error)).slice(0, 120) })
        }
        // A pool-wide failure (shared gateway 5xx, network) says nothing about this key.
        // Strike is applied later, only when another key serves the same request.
        if (keyScopedEarly && scope !== null) pool.unbind(scope)
        if (keyScopedEarly) {
          // Even when the answer already reached the caller (so it cannot be retried),
          // the key itself is now known bad and must rest.
          const serverWait = error && error.failure && Number.isFinite(error.failure.providerRetryAfterMs)
            ? error.failure.providerRetryAfterMs
            : null
          // Ten minutes is right for a rejected key, far too long for a credential the
          // operator may be fixing right now.
          const capMs = retryReportCapMs()
          // A rate limit caused by an exhausted window lasts until that window resets;
          // a fixed 60s cost another failed request every minute through the peak.
          const keyBudget = pool.keys.find((candidate) => candidate.id === key.id)
          // `binding` has been an object (id/ratio/resetAt/ttwMs) since 0.4.45; matching a
          // string here made this whole branch dead code.
          const bindingId = keyBudget && keyBudget.binding && typeof keyBudget.binding === 'object'
            ? keyBudget.binding.id
            : (keyBudget && typeof keyBudget.binding === 'string' ? keyBudget.binding : null)
          const bindingWindow = bindingId !== null && keyBudget ? keyBudget.budgets[bindingId] : null
          // Clamp: a wall clock that jumped backwards would otherwise turn a 30-minute
          // rest into hours, and the capped re-throw below would keep the key off all day.
          const rawResetWait = bindingWindow && typeof bindingWindow.resetAt === 'string'
            ? Date.parse(bindingWindow.resetAt) - Date.now()
            : Number.NaN
          const resetWait = Number.isFinite(rawResetWait)
            ? Math.min(Math.max(rawResetWait, 0), 6 * 3600_000)
            : Number.NaN
          const restMs = code === 'AUTH'
            ? 10 * 60 * 1000
            : code === 'MISSING_CREDENTIAL'
              ? 60 * 1000
              : (serverWait !== null
                ? Math.min(Math.max(serverWait, 5_000), capMs)
                // The window reset is OUR own rest, not a delay we ask the host to wait:
                // clamping it to maxDelayMs would put the key back before the window opens.
                : (Number.isFinite(resetWait) && resetWait > 0 ? Math.min(resetWait, 6 * 3600_000) : undefined))
          if (!willRetrySameKey) pool.onRateLimited(key.id, Date.now(), restMs, status)
        }
        // Once bytes reached the caller a retry would duplicate the answer, so the
        // stream is closed with an error finish instead -- exactly what a direct
        // adapter does, which lets the retry policy decide instead of failing hard.
        const partialUsage = final === null && error && typeof error === 'object' ? error.partialUsage : undefined
        if (yielded > 0) {
          if (!usageYielded && partialUsage !== undefined) {
            usageYielded = true
            yield { type: 'usage', usage: partialUsage }
          }
          if (!usageYielded && final !== null && final.usage !== undefined) {
            usageYielded = true
            yield { type: 'usage', usage: final.usage }
          }
          const failure = Object.assign(
            { message: scrub(String(error && error.message || error)), code },
            status >= 100 && status <= 599 ? { status } : {},
          )
          yield { type: 'finish', reason: code === 'ABORTED' ? { kind: 'aborted', failure } : { kind: 'error', failure } }
          return
        }
        const retryable = code === 'RATE_LIMIT'
          || code === 'QUOTA'
          || code === 'MISSING_CREDENTIAL'
          || code === 'AUTH'
          || code === 'TRANSPORT'
          || code === 'TIMEOUT'
          || code === 'SERVER'
          || code === 'MALFORMED_RESPONSE'
          || code === 'EMPTY_RESPONSE'
          || code === 'STREAM_CLOSED'
          || code === 'INVALID_RESPONSE'
          || code === 'STORE_NOT_READY'
          // A 404 is the gateway saying "this key cannot serve that route", which can differ
          // per key (plan, model allow-list). Treating it as fatal broke the promise with a
          // healthy sibling sitting right there; other keys get one chance each.
          || (code === 'INVALID_REQUEST' && status === 404)
        if (!retryable) throw scrubError(error)
        // Network and gateway failures say nothing about this key: do not idle it.
        // If nothing reached the caller yet, allow a bounded retry on the same key.
        if (transientFault && yielded === 0 && (transientRetries.get(key.id) ?? 0) < MAX_TRANSIENT_RETRIES) {
          deferredRetries.add(key.id)
        }
        if (willRetrySameKey) {
          transientRetries.set(key.id, (transientRetries.get(key.id) ?? 0) + 1)
          tried.delete(key.id)
          // Each real attempt that failed reached the upstream, so it must count toward the
          // breaker. Counting only once per request would let a retrying request hammer a
          // broken upstream three times for one failure and delay the trip by 3x.
          recordFailure(code)
        }
      } finally {
        releaseUpstream()
        pool.release(key.id)
      }
    }
    // STORE_NOT_READY is a startup race, not a provider failure: counting it would trip
    // the fuse during the 0.6-2.8s window the credential store needs.
    // Not merely "don't count it as a code": the counter itself must not move, or five
    // requests during the credential store's startup window trip the breaker.
    // MISSING_CREDENTIAL already rests the key for 60s; counting it again opens the global
    // breaker, and fixing the secret then leaves the pool tripped.
    // MISSING_CREDENTIAL already rests the key; counting it again opens the breaker and
    // fixing the secret then leaves the pool tripped.
    // INVALID_REQUEST means the caller's body was rejected (a 400), which says nothing about
    // the keys: counting it let one malformed request trip the breaker for every session.
    const globalFault = lastError !== null && lastError.code !== 'STORE_NOT_READY' && lastError.code !== 'MISSING_CREDENTIAL' && lastError.code !== 'INVALID_REQUEST'
    if (globalFault) recordFailure(lastError.code)
    else if (lastError === null) recordFailure(null)
    const failure = lastError && lastError.failure ? lastError.failure : null
    // Every key was tried and each one came back rate-limited or walled. When the wait is
    // long enough to be a window reset rather than a momentary burst, say so: "rate limited"
    // sends the user looking for a burst, "quota exhausted, about N minutes" tells the truth.
    {
      const rawSoonest = Math.max(soonestRecoveryMs(Date.now()) || 0, soonestWallResetMs(Date.now()))
      const exhausted = exhaustionError(lastError, rawSoonest)
      if (exhausted !== null) {
        note({ kind: 'exhausted', scope, message: 'quota exhausted for ' + exhausted.minutes + 'min' })
        throw new UpstreamError(exhausted.message, { code: exhausted.code, status: exhausted.status, failure: exhausted.failure })
      }
    }
    const safeMessage = scrub(String(lastError && lastError.message || 'all attempts failed'))
    throw new UpstreamError('all attempts failed: ' + safeMessage, {
      code: lastError && lastError.code ? lastError.code : 'TRANSPORT',
      status: lastError && Number.isFinite(lastError.status) ? lastError.status : 0,
      // A delay above the host's cap makes it drop the retry entirely.
      failure: failure === null ? undefined : Object.assign({}, failure, {
        message: scrub(String(failure.message || '')),
        ...(Number.isFinite(failure.providerRetryAfterMs)
          ? { providerRetryAfterMs: Math.max(1, Math.min(failure.providerRetryAfterMs, retryReportCapMs())) }
          : {}),
      }),
    })
    } finally {
      try {
        if (gate !== null && gate.kind === 'probe') {
          const code = lastError && lastError.code
          // Cancellation and a rejected request say nothing about pool health.
          // A startup race says nothing about pool health either: re-arming the cooldown
          // because the credential store was not up yet would punish the whole pool.
          const neutral = lastError === null || code === 'ABORTED' || code === 'INVALID_REQUEST'
            || code === 'CONTEXT_WINDOW_EXCEEDED' || code === 'STORE_NOT_READY'
          if (neutral) {
            // Only the current lease holder may release it: a stale probe must not clear
            // the probe that replaced it.
            if (gate.token === fuse.probeGeneration) fuse.probeAt = 0
          } else {
            settleProbe(gate, false)
          }
          note({ kind: 'probe-settled', rid, code: code ?? null })
        }
      } catch (error) {
        // A bookkeeping failure must never mask the result of the request.
        fuse.probeAt = 0
        note({ kind: 'probe-settle-failed', rid, message: String(error && error.message || error).slice(0, 120) })
      }
    }
  }

  let budgetFetchInFlight = false
  let budgetPollState = { at: 0, ok: null, reason: null, keys: 0 }
  let lastBudgetSignature = ''

  let quotaOriginOk = null

  /**
   * Milliseconds until the soonest quota window reset, when every enabled key is past a
   * wall. 0 when any key is still spendable.
   */
  function soonestWallResetMs(now) {
    let soonest = 0
    for (const key of pool.keys) {
      if (!key.enabled) continue
      if (wallSeverity(key, pool.limits, now) === null) return 0
      for (const id of Object.keys(key.budgets ?? {})) {
        const budget = key.budgets[id]
        if (!budget || typeof budget.ratio !== 'number' || budget.ratio <= pool.limits.wallFraction) continue
        const resetAt = Number(budget.resetAt)
        if (!Number.isFinite(resetAt)) continue
        const wait = resetAt - now
        if (wait > 0 && (soonest === 0 || wait < soonest)) soonest = wait
      }
    }
    return soonest
  }

  /** Loopback candidates, then whatever the host says it is bound to. */
  function pickQuotaOrigin(web, port) {
    if (quotaOriginOk !== null) return quotaOriginOk
    const protocol = typeof web.protocol === 'string' ? web.protocol.replace(/:$/, '') : 'http'
    const candidates = [protocol + '://127.0.0.1:' + port, protocol + '://[::1]:' + port]
    if (typeof web.getOrigin === 'function') {
      try {
        const origin = web.getOrigin()
        if (typeof origin === 'string' && origin !== '') candidates.push(origin.replace(/\/$/, ''))
      } catch { /* ignore */ }
    }
    return candidates
  }

  /**
   * Base URL pi-ai should use for the `ustc-lb` row.
   *
   * The host binds one address only, so 127.0.0.1 is not always listening. getOrigin()
   * knows the real bind (TLS, IPv6 brackets, LAN), and the edge is same-process, so use it.
   */
  function edgeBaseURL() {
    const web = ctx.get('webServer')
    if (!web) return null
    const port = web.port ?? web.listenPort ?? web.server?.address?.()?.port
    if (!Number.isFinite(port)) return null
    // Loopback only. The caller is this same process, and acceptEdgeToken() refuses a
    // non-loopback peer — a row pointing at the bind address (a tailnet/LAN IP) would be
    // rejected by our own guard.
    const protocol = typeof web.protocol === 'string' ? web.protocol.replace(/:$/, '') : 'http'
    return protocol + '://127.0.0.1:' + port + ROUTE + '/v1'
  }

  /**
   * Decide whether a presented edge token may spend the pool.
   *
   * Returns true, 'unsettled' or 'mismatch'. Never true while no token is settled: the
   * route spends every key, so "no token yet" must refuse rather than allow.
   */
  async function acceptEdgeToken(presented) {
    if (typeof presented !== 'string' || presented === '') return 'mismatch'
    if (edgeTokenValue !== null) {
      if (presented === edgeTokenValue) return true
      // A mismatch may be a rotation: re-read the store before refusing.
      const store = ctx.get('credentials')
      if (store && typeof store.resolve === 'function') {
        try {
          const stored = await store.resolve(EDGE_TOKEN_REF)
          if (stored && stored.value === presented) { edgeTokenValue = presented; return true }
        } catch { /* fall through to mismatch */ }
      }
      return 'mismatch'
    }
    // Not settled in memory yet. That is a startup race, not a refusal: settle() mints the
    // token a moment after the services come up, and a message sent right after launch would
    // otherwise see a spurious 503. Wait for it briefly, then decide. Failing closed means
    // "never accept an unverified token", not "refuse while the boot finishes".
    const settleDeadline = Date.now() + 8_000
    while (Date.now() < settleDeadline) {
      if (edgeTokenValue !== null) {
        if (presented === edgeTokenValue) return true
        return 'mismatch'
      }
      const store = ctx.get('credentials')
      if (store && typeof store.resolve === 'function') {
        try {
          const stored = await store.resolve(EDGE_TOKEN_REF)
          if (stored && typeof stored.value === 'string' && stored.value !== '' && stored.value === presented) {
            edgeTokenValue = stored.value
            return true
          }
        } catch { /* keep waiting */ }
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return 'unsettled'
  }

  async function refreshBudgets() {
    if (budgetFetchInFlight) return { skipped: 'in-flight' }
    const web = ctx.get('webServer')
    const port = web && (web.port ?? web.listenPort ?? web.server?.address?.()?.port)
    if (!Number.isFinite(port)) return { skipped: 'no-port' }
    // web.getOrigin() knows about TLS, IPv6 brackets and the real bind address; hand
    // building the URL from host+port breaks on "::1" and on a LAN bind.
    // Talk to the quota plugin over loopback. Its guard trusts only a loopback Host and
    // peer, so using the bind origin (a LAN or tailnet address) made every poll 403 and
    // silently disabled walls, migration and degradation on exactly the hosts that
    // configured remote access.
    const quotaOrigin = pickQuotaOrigin(web, port)
    budgetFetchInFlight = true
    const controller = new AbortController()
    // The quota plugin refreshes key info upstream; a cold snapshot can take many
    // seconds. Aborting too early turns every budget into "unknown".
    const timeout = setTimeout(() => controller.abort(), 25_000)
    try {
      let response = null
      const origins = Array.isArray(quotaOrigin) ? quotaOrigin : [quotaOrigin]
      for (const origin of origins) {
        try {
          // A cold-start poll can reach the quota plugin before its services are ready; a
          // cached empty answer would keep the walls off for the whole TTL.
          const forceFirst = budgetPollState.ok !== true ? '?force=1' : ''
          const attempt = await fetch(origin + '/plugins/dsh-ustc-quota/snapshot' + forceFirst, {
            headers: { accept: 'application/json' },
            signal: controller.signal,
          })
          if (attempt.ok || attempt.status !== 403) {
            quotaOriginOk = origin
            response = attempt
            break
          }
          // A 403 means this origin is not trusted by the other plugin; try the next one.
          response = attempt
        } catch (error) {
          if (controller.signal.aborted) throw error
          response = null
        }
      }
      if (response === null) {
        const reason = 'quota-unreachable'
        // Declared here: this block runs before the sibling blocks that used to own the
        // name, so referring to theirs threw a ReferenceError the caller swallowed.
        const changed = budgetPollState.ok !== false || budgetPollState.reason !== reason
        budgetPollState = { at: Date.now(), ok: false, reason, keys: 0 }
        if (changed) note({ kind: 'budget-poll-failed', message: reason })
        return { skipped: reason }
      }
      if (!response.ok) {
        const reason = 'quota-' + response.status
        const changed = budgetPollState.ok !== false || budgetPollState.reason !== reason
        budgetPollState = { at: Date.now(), ok: false, reason, keys: 0 }
        if (changed) note({ kind: 'budget-poll-failed', message: reason })
        return { skipped: reason }
      }
      const body = await response.json()
      const observations = {}
      const unmatchedRefs = new Set()
      // One note per process: a persistent mismatch would otherwise flush the log buffer.
      let keyRefMissingNoted = false
      const blockedIds = new Set()
      const idsWithBlockedFlag = new Set()
      for (const entry of Array.isArray(body.keys) ? body.keys : []) {
        const target = budgetKeyFor(pool.keys, entry)
        if (target === undefined) continue
        const id2 = target.id
        // A leftover provider row and a freshly added key can share a label but not a
        // credential. Applying the wrong key's numbers would either invent a wall or hide
        // a real one, so a mismatched ref counts as "no data".
        // Fail closed: a snapshot that does not name the credential (older quota, proxy,
        // malformed field) must not be applied to this key. Applying a stranger's numbers
        // either invents a wall or hides a real one.
        const reportedRef = typeof entry.keyRef === 'string' && entry.keyRef !== '' ? entry.keyRef : null
        // A blocked verdict is independent of the quota numbers -- but a row that names a
        // DIFFERENT credential describes another key, so it must not ban this one.
        const otherCredential = typeof entry.keyRef === 'string' && entry.keyRef !== '' && typeof target.credential === 'string' && entry.keyRef !== target.credential
        if (!otherCredential && entry.ok === true && typeof entry.blocked === 'boolean') {
          idsWithBlockedFlag.add(id2)
          if (entry.blocked === true) blockedIds.add(id2)
        }
        if (reportedRef === null) {
          unmatchedRefs.add(id2)
          if (keyRefMissingNoted === false) {
            keyRefMissingNoted = true
            note({ kind: 'budget-keyref-missing', provider: id2 })
          }
          continue
        }
        if (typeof target.credential === 'string' && reportedRef !== target.credential) {
          unmatchedRefs.add(id2)
          continue
        }
        const windows = {}
        for (const window of Array.isArray(entry.windows) ? entry.windows : []) {
          if (typeof window.limit !== 'number' || !(window.limit > 0)) continue
          // The quota plugin marks a replayed value in several ways: key-level ok:false
          // with stale:true, window state 'stale'/'cache', or source 'cache'.
          // A failed REFRESH (entry.ok === false) still returns the provider's real last
          // known value: it counts for the ratio and the wall, it just must not advance
          // the burn-rate projection. A genuine replay (state/source cache) is ignored.
          const replayed = window.stale === true || window.state === 'stale' || window.state === 'cache' || window.source === 'cache'
          if (typeof window.used === 'number') {
            windows[window.id] = {
              used: window.used,
              limit: window.limit,
              resetAt: window.resetAt,
              state: window.state ?? null,
              stale: replayed,
              // Ratio/wall still count; only the projection is held back.
              // quota's real failure shape is entry.ok:false + entry.stale:true while the
              // window itself still says state:"active"/source:"key" (last success).
              frozen: entry.ok === false || entry.stale === true || replayed,
              // Kept separately: a frozen sample must not make the poll look healthy.
              replayed,
            }
          } else if (window.state === 'resetting' || (typeof window.resetAt === 'string' && Number.isFinite(Date.parse(window.resetAt)) && Date.parse(window.resetAt) <= Date.now())) {
            // The window rolled over and the provider reports no usage yet: that is a
            // zero, not "no data", otherwise the old wall never expires.
            // A reset is a real observation even when it arrives on a cached entry.
            windows[window.id] = { used: 0, limit: window.limit, resetAt: window.resetAt, state: 'resetting', stale: false }
          }
        }
        // Only a successful read may clear a block: quota's failure path always reports
        // blocked:false, which would un-ban a key the platform just banned.
        if (entry.ok === true && typeof entry.blocked === 'boolean') {
          idsWithBlockedFlag.add(id2)
          if (entry.blocked === true) blockedIds.add(id2)
        } else if (entry.blocked === true) {
          idsWithBlockedFlag.add(id2)
          blockedIds.add(id2)
        }
        if (Object.keys(windows).length > 0) observations[id2] = windows
      }
      pool.updateBudgets(observations)
      // "blocked" is the platform's own verdict (soft ban / cooldown); it outranks the
      // window ratios, which can still look healthy when a key is rested server-side.
      for (const key of pool.keys) {
        const blocked = blockedIds.has(key.id)
        if (blocked && key.lastError === null) {
          key.lastError = { code: 'RATE_LIMIT', status: 0, at: Date.now(), message: 'blocked by the quota provider' }
        }
      }
      // An empty or partial snapshot means "no data", not "nothing is blocked": clearing
      // on absence would make a platform-banned key selectable again.
      // Merge per id: only a row that actually reported a boolean verdict may change that
      // key's block. Replacing the whole set would clear a block on a key whose own row
      // failed, just because a sibling key succeeded.
      const blockedMerge = {}
      for (const id of idsWithBlockedFlag) blockedMerge[id] = blockedIds.has(id)
      if (Object.keys(blockedMerge).length > 0) pool.setBlocked(blockedMerge)
      const ids = Object.keys(observations)
      const signature = ids.map((id) => id + ':' + JSON.stringify(observations[id])).join('|')
      // A 30s heartbeat would otherwise flush real failures out of the ring buffer.
      if (signature !== lastBudgetSignature) {
        lastBudgetSignature = signature
        note({ kind: 'budgets', keys: ids })
      }
      // Only a genuinely new sample counts as fresh: a replay that merely repeats the last
      // success must not report ok, or the backoff never engages and the UI lies.
      const freshKeys = ids.filter((id) => Object.values(observations[id]).some((window) => window.frozen !== true)).length
      // A key whose reported credential does not match ours has no usable quota data; say
      // so once per change instead of silently treating it as "no wall".
      if (unmatchedRefs.size > 0) note({ kind: 'budget-credential-mismatch', keys: [...unmatchedRefs] })
      budgetPollState = freshKeys === 0
        ? { at: Date.now(), ok: false, reason: ids.length === 0 ? 'no keys in snapshot' : 'every window was a cached replay', keys: ids.length }
        : { at: Date.now(), ok: true, reason: null, keys: freshKeys }
      return { keys: ids }
    } catch (error) {
      const reason = String(error && error.message || error).slice(0, 120)
      const changed = budgetPollState.ok !== false || budgetPollState.reason !== reason
      budgetPollState = { at: Date.now(), ok: false, reason, keys: 0 }
      if (changed) note({ kind: 'budget-poll-failed', message: reason })
      return { skipped: 'error', message: reason }
    } finally {
      clearTimeout(timeout)
      budgetFetchInFlight = false
    }
  }

  /**
   * Resolve the pool's key list, retrying discovery now that configEditor is up.
   *
   * A zero-config profile keeps its keys only in the pi-ai provider rows. If the editor was
   * not ready at apply() time the first pass returns nothing, and registering that empty
   * pool turns every request into NO_KEY (which the host does not retry) while the settings
   * page says "no keys yet" — a dead install that looks healthy.
   */
  /**
   * Keys to serve with, re-read once the editor is available.
   *
   * Returns { keys, error }: an empty list is a valid answer ("nothing configured"), but a
   * read that THREW is not, and the caller must not register an empty pool because of it.
   */
  function resolveKeys(editor) {
    if (configuredKeys.length > 0) return { keys: configuredKeys, error: null }
    if (!shouldDiscover) return { keys: [], error: null }
    if (editor === undefined || editor === null) return { keys: discovered, error: null }
    try {
      const late = discoverKeysFromConfig(editor)
      if (late.length > 0) return { keys: late, error: null }
      return { keys: discovered, error: null }
    } catch (error) {
      return { keys: discovered, error: String(error && error.message || error) }
    }
  }

  /**
   * Wait until a service is available.
   *
   * On a real cold start `configEditor` becomes ready about 60ms AFTER plugin apply, so a
   * synchronous ctx.get() returns undefined and every config-dependent step silently
   * skipped: no stale-row withdrawal, no orphan adoption, no provider backfill.
   */
  async function waitForService(name, timeoutMs = 8_000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const service = ctx.get(name)
      if (service !== undefined && service !== null) return service
      if (Date.now() >= deadline) return null
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  // ---- key management -------------------------------------------------------

  /**
   * Serialise management writes. "Check it is free, then set the secret, then commit
   * the config" is not atomic; two concurrent adds of the same label would both pass
   * the check and the later set would overwrite the winner's secret.
   */

  /** Write the key list back to this plugin's own config row. */
  /**
   * Mutate the persisted key list. `mutate` runs inside the config write, so uniqueness
   * checks against the freshly read base cannot be raced by a second request.
   */
  async function persistKeys(mutate) {
    const entry = ctx.fiber && ctx.fiber.entry
    const editor = ctx.get('configEditor')
    if (entry === undefined || editor === undefined) return { ok: false, reason: 'no-config-editor' }
    const slim = (key) => ({
      id: key.id,
      label: key.label,
      credential: key.credential,
      ...(key.weight !== undefined && key.weight !== 1 ? { weight: key.weight } : {}),
      ...(key.concurrency !== undefined ? { concurrency: key.concurrency } : {}),
      ...(key.rpm !== undefined ? { rpm: key.rpm } : {}),
      ...(key.enabled === false ? { enabled: false } : {}),
    })
    let written = null
    try {
      // The mutation runs against the *current* on-disk list, not a stale in-memory
      // snapshot, so two windows editing different keys cannot drop each other's change.
      // An empty configured list means "seeded from the profile": fall back to the live
      // pool, otherwise the first management write would drop every discovered key.
      await editor.edit(entry, (current) => {
        const configured = Array.isArray(current.keys) ? current.keys : []
        const base = configured.length > 0 ? configured : currentKeys()
        const next = mutate(base.map((key) => Object.assign({}, key)))
        if (!Array.isArray(next)) throw new Error('mutation did not return a key list')
        // Re-check the invariants on the list we are about to write: two windows adding
        // the same label would otherwise both pass the pre-write check.
        const ids = new Set()
        const refs = new Set()
        for (const key of next) {
          if (!key || typeof key.id !== 'string' || key.id === '') throw new Error('duplicate-id')
          if (ids.has(key.id)) throw new Error('duplicate-id')
          ids.add(key.id)
          const ref = typeof key.credential === 'string' ? key.credential : ''
          if (ref !== '') {
            if (refs.has(ref)) throw new Error('credential-name-in-use')
            refs.add(ref)
          }
        }
        written = next.map((key) => Object.assign({}, key))
        return Object.assign({}, current, { managed: true, keys: next.map(slim) })
      })
      return { ok: true, next: written }
    } catch (error) {
      // A config editor error can quote the very row being written, so it is untrusted text
      // and goes through the same redaction as everything else that leaves this plugin.
      const message = scrub(String(error && error.message || error))
      // dsh-config-editor refuses to write an entry that a higher layer overrides; the
      // user needs to know which layer to move the config to.
      if (/overrid/i.test(message)) return { ok: false, reason: 'config-overridden: ' + message.slice(0, 180) }
      return { ok: false, reason: message.slice(0, 200) }
    }
  }

  /** True when any persisted row of this plugin still references the credential. */
  function refIsPersisted(ref) {
    const editor = ctx.get('configEditor')
    if (!editor || typeof editor.configuration !== 'function') return false
    let rows = []
    try { rows = editor.configuration() } catch { return false }
    for (const row of Array.isArray(rows) ? rows : []) {
      const entry = row && row.entry ? row.entry : null
      const options = entry && entry.options ? entry.options : {}
      const marks = [options.id, options.name].filter((value) => typeof value === 'string')
      if (!marks.includes('ustc-provider-manager') && !marks.includes('dsh-ustc-provider-manager')) continue
      const config = row.override ?? (row.entry && row.entry.options ? row.entry.options.config : null)
      const keys = config && Array.isArray(config.keys) ? config.keys : []
      if (keys.some((key) => key && key.credential === ref)) return true
    }
    return false
  }

  /**
   * Keep the profile's provider list in step with the pool.
   *
   * The quota card finds keys by scanning llm-pi-ai provider rows, so a key that exists
   * only in the pool has no quota data: no wall, no projection, no degraded tier. Adding
   * a key therefore also advertises it; removing one withdraws it. Both are best-effort:
   * a failure here costs quota visibility, not the key itself.
   */
  /**
 * Decide what this pool wants the provider row to look like.
 *
 * `skip` reports why the row must not be touched (the user owns it). `remove` marks a
 * withdrawal. Otherwise `row` is the exact object to write, so the caller can compare
 * it with what is already stored and skip the write entirely.
 */
/** Provider ids this plugin must never see in the profile (they collide with ours). */
const RESERVED_PROVIDER_IDS = new Set([PROVIDER, 'ustc-llm'])

/**
 * Withdraw provider rows an older version wrote for a reserved id.
 *
 * The host registers adapter groups all-or-nothing: if `ustc-lb` is present, registering
 * our own adapter throws DUPLICATE_ADAPTER and the whole apply() dies. That is an upgrade
 * hazard, so this runs BEFORE registration and its result is awaited.
 */
/** Synchronously list reserved provider rows this plugin wrote. */
function reservedRowsPresent() {
  const editor = ctx.get('configEditor')
  if (!editor || typeof editor.configuration !== 'function') return []
  let rows = []
  try { rows = editor.configuration() } catch { return [] }
  const target = (Array.isArray(rows) ? rows : []).find((row) => {
    const name = row && row.entry && row.entry.options ? row.entry.options.name : null
    return name === PI_AI_PLUGIN
  }) ?? null
  if (target === null) return []
  const composed = target.entry && target.entry.options ? target.entry.options.config : null
  const providers = composed && typeof composed === 'object' && composed.providers && typeof composed.providers === 'object'
    ? composed.providers
    : (target.override && target.override.providers) || {}
  return Object.keys(providers).filter((id) => {
    if (!RESERVED_PROVIDER_IDS.has(id)) return false
    const ref = providers[id] && providers[id].apiKeyEnv
    return typeof ref === 'string' && ref.startsWith(POOL_REF_PREFIX)
  })
}

async function withdrawReservedRows() {
  const editor = ctx.get('configEditor')
  if (!editor || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') {
    return { ok: false, reason: 'no-config-editor', pending: [] }
  }
  let rows = []
  try { rows = editor.configuration() } catch { rows = [] }
  const target = (Array.isArray(rows) ? rows : []).find((row) => {
    const name = row && row.entry && row.entry.options ? row.entry.options.name : null
    return name === PI_AI_PLUGIN
  }) ?? null
  const composed = target && target.entry && target.entry.options && target.entry.options.config
  const providers = composed && typeof composed === 'object' && composed.providers && typeof composed.providers === 'object'
    ? composed.providers
    : (target && target.override && target.override.providers) || {}
  const stale = Object.keys(providers).filter((id) => RESERVED_PROVIDER_IDS.has(id))
  const pending = []
  for (const id of stale) {
    const existing = providers[id]
    const ref = existing && typeof existing.apiKeyEnv === 'string' ? existing.apiKeyEnv : null
    // Only rows this plugin wrote: they carry a pool credential ref.
    if (ref === null || !ref.startsWith(POOL_REF_PREFIX)) continue
    const keyId = id.replace(/^ustc-/, '')
    const result = await syncProviderRow({ id: keyId, label: id, ref, remove: true })
    if (result.ok === true) note({ kind: 'reserved-row-removed', id })
    else pending.push({ id, reason: result.reason })
  }
  return { ok: pending.length === 0, pending }
}
/**
 * Strip every provider row this plugin wrote, in one config write.
 *
 * On unload the adapter is gone, so those rows can only confuse the model picker: they
 * name a provider that cannot authenticate. Reserved ids are included.
 */
/**
 * Remove pool-owned provider rows whose key no longer exists.
 *
 * A key can disappear while the plugin was unloaded (or its row was written by an older
 * build); those rows make the model picker offer providers that cannot authenticate.
 */
/**
 * Remove provider rows for keys the config no longer lists.
 *
 * This is the only reliable place for such a sweep: during dispose the host refuses config
 * edits ("HMR transactions cannot be nested"), measured even 30s after unload. Startup is
 * safe because the comparison is against the persisted key list, not against in-memory
 * state that a reload is still filling in.
 */
async function withdrawOrphanedRows(shouldStop) {
  if (configuredKeys.length === 0) return
  const editor = ctx.get('configEditor')
  if (!editor || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') return
  let target = null
  try {
    const rows = editor.configuration()
    target = (Array.isArray(rows) ? rows : []).find((row) => {
      const name = row && row.entry && row.entry.options ? row.entry.options.name : null
      return name === PI_AI_PLUGIN
    }) ?? null
  } catch { return }
  if (target === null) return
  const current = rowConfig(target)
  const providers = current && typeof current === 'object' && current.providers ? current.providers : {}
  const live = new Set(configuredKeys.map((key) => 'ustc-' + key.id))
  const orphaned = Object.keys(providers).filter((id) => {
    if (RESERVED_PROVIDER_IDS.has(id)) return false
    const ref = providers[id] && typeof providers[id].apiKeyEnv === 'string' ? providers[id].apiKeyEnv : ''
    return ref.startsWith(POOL_REF_PREFIX) && !live.has(id)
  })
  if (orphaned.length === 0 || shouldStop() === true) return
  await editor.edit(target.entry, (latest) => {
    const table = latest && typeof latest === 'object' && latest.providers && typeof latest.providers === 'object'
      ? latest.providers
      : {}
    const kept = {}
    for (const [id, value] of Object.entries(table)) {
      if (orphaned.includes(id)) continue
      kept[id] = value
    }
    return Object.assign({}, latest, { providers: kept })
  })
}

function desiredProviderRow(existing, action) {
  if (action.remove === true) {
    const poolOwned = existing && typeof existing.apiKeyEnv === 'string'
      && existing.apiKeyEnv.startsWith(POOL_REF_PREFIX)
      && existing.apiKeyEnv === action.ref
    // Not ours: leave the table exactly as it is. Returning row:null here would write
    // null over a provider the user declared.
    return poolOwned ? { remove: true, skip: null, row: null } : { keep: true, remove: false, skip: null, row: null }
  }
  // 'ustc-lb' is this plugin's own adapter id: advertising a provider with that name makes
  // the host's registerAdapter throw DUPLICATE_ADAPTER and drop the entire group.
  // 'ustc-llm' is the row a TokenWorks host publishes for its own account; a pool key
  // with that id would be merged away and silently lose its quota data.
  if (RESERVED_KEY_IDS.has(action.id) || 'ustc-' + action.id === PROVIDER) {
    return { remove: false, skip: 'provider-id-reserved', row: null }
  }
  if (existing !== undefined && existing !== null && existing.apiKeyEnv !== action.ref) {
    return { remove: false, skip: 'provider-route-owned-by-user', row: null }
  }
  const base = existing && typeof existing === 'object' ? existing : {}
  const EFFORTS = { low: 'low', medium: 'medium', high: 'high' }
  const declared = Array.isArray(base.models) && base.models.length > 0
    ? base.models
    : CATALOG.map((model) => ({ id: model.id, name: model.name }))
  // A row written by an older version carries only id/name, and pi-ai falls back to its own
  // defaults for the rest — which is why effort was not selectable. Fill every field, keeping
  // whatever the user already set.
  const models = declared.map((model) => {
    const known = CATALOG.find((entry) => entry && entry.id === model.id) || CATALOG[0]
    return Object.assign({}, model, {
      name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
      contextWindow: Number.isFinite(model.contextWindow) ? model.contextWindow : known.contextWindow,
      maxTokens: Number.isFinite(model.maxTokens) ? model.maxTokens : known.maxTokens,
      input: Array.isArray(model.input) ? model.input : (Array.isArray(known.input) ? known.input : ['text']),
      reasoningEfforts: model.reasoningEfforts !== undefined ? model.reasoningEfforts : EFFORTS,
    })
  })
  // Preserve anything else the row carries (headers, compat flags, pricing); this pool
  // only owns the routing fields it needs to set.
  return {
    remove: false,
    skip: null,
    row: Object.assign({}, base, {
      displayName: typeof base.displayName === 'string' && base.displayName !== '' ? base.displayName : action.label,
      api: typeof base.api === 'string' && base.api !== '' ? base.api : 'openai-completions',
      baseURL: typeof action.baseURL === 'string' && action.baseURL !== ''
        ? action.baseURL
        : (typeof base.baseURL === 'string' && base.baseURL !== '' ? base.baseURL : baseURL),
      apiKeyEnv: action.ref,
      models,
      // Provider-level defaults: the settings page shows these for any model that does not
      // override them, and the runtime falls back to them when building a request.
      defaultContextWindow: typeof base.defaultContextWindow === 'number' ? base.defaultContextWindow : CATALOG[0].contextWindow,
      defaultMaxTokens: typeof base.defaultMaxTokens === 'number' ? base.defaultMaxTokens : CATALOG[0].maxTokens,
      defaultInput: Array.isArray(base.defaultInput) ? base.defaultInput : ['text'],
    }),
  }
}

/**
 * A credential ref that names a USTC key, in either the legacy shape this plugin adopted
 * from real profiles (`USTC_API_KEY`, `USTC1_API_KEY`, `USTC_LJA_API_KEY`) or the pooled
 * shape it writes itself (`USTC_POOL_<SLUG>_API_KEY`).
 *
 * The edge token ref (`USTC_POOL_LB_EDGE_TOKEN`) deliberately does not match: importing it
 * would make the endpoint token deletable as if it were a key.
 */

/** A fresh edge token. Long enough that guessing is not a shortcut. */
function mintEdgeToken() {
  const bytes = new Uint8Array(24)
  const source = typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function'
    ? crypto
    : null
  if (source !== null) source.getRandomValues(bytes)
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  let text = ''
  for (const byte of bytes) text += byte.toString(16).padStart(2, '0')
  return 'edge-' + text
}

/**
 * Remove the per-key provider rows the previous shape wrote.
 *
 * Edge mode exposes exactly one provider; leaving `ustc-<id>` rows behind would show the
 * user N extra providers that no longer route through the pool.
 */
async function withdrawKeyRows(shouldStop) {
  // Withdraw what the profile actually declares, not what the pool is configured with: an
  // upgraded profile can carry rows for keys that are no longer in the list, and those are
  // exactly the rows the user sees as extra providers.
  let rows = []
  try { rows = discoverKeysFromConfig(ctx.get('configEditor')) } catch { return }
  if (rows.length === 0) return
  for (const row of rows) {
    if (shouldStop !== null && shouldStop() === true) return
    const result = await syncProviderRow({ id: row.id, label: row.label ?? row.id, ref: row.credential, remove: true }).catch((error) => ({ ok: false, reason: String(error && error.message || error) }))
    if (result && result.ok === false) note({ kind: 'legacy-row-remove-failed', id: row.id, reason: result.reason })
  }
  // Read back: a silent failure here leaves the user with extra providers in Settings.
  let left = []
  try { left = discoverKeysFromConfig(ctx.get('configEditor')) } catch { left = [] }
  if (left.length > 0) note({ kind: 'legacy-rows-remain', count: left.length, ids: left.map((row) => row.id).join(',') })
}

/**
 * One provider row, `ustc-lb`, pointing at this plugin's OpenAI edge.
 *
 * pi-ai owns the route (a provider id may have exactly one provider), so it speaks OpenAI
 * to the edge and the pool picks the key behind it. `apiKeyEnv` names a credential this
 * plugin writes itself, so another local process cannot spend the pool without it.
 */
/** syncEdgeRow plus a note: a skipped or refused row write must never be silent. */
  async function syncEdgeRowReporting() {
    try {
      const result = await syncEdgeRow({ edgeBaseURL: edgeBaseURL(), token: edgeToken })
      if (result && result.ok === false) note({ kind: 'edge-row-failed', reason: String(result.reason || 'unknown').slice(0, 120) })
      else if (result && result.unchanged === true) note({ kind: 'edge-row-unchanged' })
      return result
    } catch (error) {
      note({ kind: 'edge-row-failed', reason: String(error && error.message || error).slice(0, 120) })
      return { ok: false, reason: 'threw' }
    }
  }

  async function syncEdgeRow({ edgeBaseURL, token }) {
  const editor = ctx.get('configEditor')
  const credentials = ctx.get('credentials')
  // The credentials service may not be published yet on a cold start; wait for it rather
  // than reporting a failure the next boot would have to repair by hand.
  let store = credentials
  if (editor === undefined || store === null || store === undefined) {
    const late = await waitForService('credentials').catch(() => null)
    if (late === null || late === undefined) return { ok: false, reason: 'credentials-unavailable' }
    store = late
  }
  // Resolve the token: an explicit config wins, then whatever is already stored (so a
  // restart keeps working), then a fresh random one.
  let value = typeof token === 'string' && token.length >= 16 ? token : null
  if (value === null && store && typeof store.resolve === 'function') {
    try {
      const stored = await store.resolve(EDGE_TOKEN_REF)
      if (stored && typeof stored.value === 'string' && stored.value.length >= 16) value = stored.value
    } catch { /* fall through to minting */ }
  }
  if (value === null) value = mintEdgeToken()
  if (!store || typeof store.set !== 'function') return { ok: false, reason: 'credentials-unavailable' }
  if (typeof store.set === 'function') {
    try { await store.set(EDGE_TOKEN_REF, value) } catch { return { ok: false, reason: 'credential-write-failed' } }
  }
  const action = {
    id: PROVIDER,
    ref: EDGE_TOKEN_REF,
    label: PROVIDER_NAME,
    baseURL: edgeBaseURL,
  }
  edgeTokenValue = value
  return syncProviderRow({
    id: action.id,
    label: action.label,
    ref: action.ref,
    baseURL: action.baseURL,
    rowId: PROVIDER,
  })
}

async function syncProviderRow(action) {
    const editor = ctx.get('configEditor')
    if (!editor || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') {
      return { ok: false, reason: 'no-config-editor' }
    }
    let target = null
    try {
      const rows = editor.configuration()
      target = (Array.isArray(rows) ? rows : []).find((row) => {
        const name = row && row.entry && row.entry.options ? row.entry.options.name : null
        return name === PI_AI_PLUGIN
      }) ?? null
    } catch { return { ok: false, reason: 'no-pi-ai-row' } }
    // configuration() returns rows; edit() takes the entry inside one.
    const entry = target && target.entry ? target.entry : null
    if (entry === null) return { ok: false, reason: 'no-pi-ai-entry' }
    const providerId = action.rowId !== undefined ? action.rowId : 'ustc-' + action.id
    // Read the effective provider table first: the host rewrites and reconciles the whole
    // profile on every edit, so an unchanged row must never reach edit().
    // entry.options.config is the host-composed value (home applied last); override alone
    // would hide a row declared in a lower layer and silently skip the ownership check.
    const composed = entry.options && entry.options.config && Object.keys(entry.options.config).length > 0
      ? entry.options.config
      : null
    const currentConfig = composed ?? target.override ?? {}
    const currentProviders = currentConfig && typeof currentConfig.providers === 'object' && currentConfig.providers !== null
      ? currentConfig.providers
      : {}
    const wanted = desiredProviderRow(currentProviders[providerId], action)
    if (wanted.skip !== null) return { ok: false, reason: wanted.skip }
    if (wanted.keep === true) return { ok: true, unchanged: true }
    if (wanted.remove === true) {
      if (currentProviders[providerId] === undefined) return { ok: true, unchanged: true }
    } else if (JSON.stringify(currentProviders[providerId]) === JSON.stringify(wanted.row)) {
      return { ok: true, unchanged: true }
    }
    try {
      await editor.edit(entry, (current) => {
        const next = Object.assign({}, current)
        const providers = Object.assign({}, next.providers && typeof next.providers === 'object' ? next.providers : {})
        if (wanted.remove === true) delete providers[providerId]
        else providers[providerId] = wanted.row
        next.providers = providers
        return next
      })
      return { ok: true, unchanged: false }
    } catch (error) {
      const message = String(error && error.message || error)
      if (/overrid/i.test(message)) {
        return { ok: false, reason: 'llm-pi-ai-overridden: 把 llm-pi-ai 的 config 移到 profile 层，或从 $DSH_HOME/cordis.patch.yml 删除该条目' }
      }
      return { ok: false, reason: scrub(String(error && error.message || error)).slice(0, 160) }
    }
  }

  /**
   * Secrets this process wrote but no key references (a crash between set and commit, or a
   * failed unset). Without this they are invisible: you cannot see or delete them.
   */
  const ORPHAN_LIMIT = 64
  const orphanRefs = new Set()

  function noteOrphan(ref) {
    if (typeof ref !== 'string' || ref === '') return
    if (orphanRefs.has(ref)) return
    orphanRefs.add(ref)
    // Unbounded growth would leak one entry per failed attempt; the oldest are dropped.
    while (orphanRefs.size > ORPHAN_LIMIT) {
      const oldest = orphanRefs.values().next()
      if (oldest.done) break
      orphanRefs.delete(oldest.value)
    }
  }
  /**
   * Advertise every pool key that has no provider row yet.
   *
   * This edits the same package.json the withdrawal does, and the config editor serialises
   * writes with a 2s lock. Starting it before the withdrawal wins the queue and makes the
   * withdrawal time out — so it runs only after registration has settled.
   */
  async function backfillProviderRows(shouldStop = null) {
    const editor = await waitForService('configEditor')
    if (editor === null) {
      note({ kind: 'backfill-skipped', reason: 'no-config-editor' })
      return
    }
    let fixed = 0
    for (const key of pool.keys) {
      if (shouldStop !== null && shouldStop() === true) return
      if (typeof key.credential !== 'string' || !key.credential.startsWith(POOL_REF_PREFIX)) continue
      // The key may have been deleted after this loop started; re-check before writing a row
      // that would then point at a credential nobody has.
      if (!pool.keys.some((live) => live.id === key.id)) continue
      const result = await syncProviderRow({ id: key.id, label: key.label ?? key.id, ref: key.credential })
      if (result.ok) fixed += 1
      else note({ kind: 'provider-row-skipped', id: key.id, reason: result.reason })
    }
    if (fixed > 0) note({ kind: 'provider-rows-reconciled', count: fixed })
  }

  /**
   * Surface credentials a previous process left mid-add.
   *
   * Runs after the withdrawal, not before: both edit the same config file, and whichever
   * wins the 2s package.json.lock makes the other time out — losing the withdrawal would
   * leave a colliding provider row behind for the whole session.
   */
  async function adoptOrphans(shouldStop = null) {
    const editor = await waitForService('configEditor')
    if (editor === null) {
      note({ kind: 'orphans-skipped', reason: 'no-config-editor' })
      return
    }
    // The credential store comes up seconds later than the editor; without it a ref cannot
    // be verified, and treating "unknown" as "configured" would grant overwrite rights.
    const store = await waitForService('credentials')
    if (store === null) {
      note({ kind: 'orphans-skipped', reason: 'no-credentials' })
      return
    }
    const adopted = await adoptStrandedRefs(store, shouldStop)
    if (adopted > 0) note({ kind: 'orphans-adopted', count: adopted })
  }

  /** Refs this pool tagged as "being added" but never committed to the key list. */
  function pendingRefsFrom(config) {
    const list = config && Array.isArray(config.pendingRefs) ? config.pendingRefs : []
    return list.filter((ref) => typeof ref === 'string' && ref !== '')
  }

  /** Mark a ref as in-flight (or clear it) in this plugin's own config, best effort. */
  async function persistPendingRef(ref, action) {
    const entry = ctx.fiber && ctx.fiber.entry
    const editor = ctx.get('configEditor')
    if (entry === undefined || editor === undefined) return false
    try {
      await editor.edit(entry, (current) => {
        const pending = new Set(pendingRefsFrom(current))
        if (action === 'add') pending.add(ref)
        else pending.delete(ref)
        return Object.assign({}, current, { pendingRefs: [...pending].slice(-ORPHAN_LIMIT) })
      })
      return true
    } catch { return false }
  }

  /** Adopt refs a previous process left mid-add, so they are visible after a restart. */
  async function adoptStrandedRefs(store, shouldStop = null) {
    const entry = ctx.fiber && ctx.fiber.entry
    const editor = ctx.get('configEditor')
    if (entry === undefined || editor === undefined) return 0
    let config = null
    try { config = entry.options && entry.options.config ? entry.options.config : null } catch { return 0 }
    const pending = pendingRefsFrom(config)
    const referenced = new Set()
    for (const key of currentKeys()) {
      if (typeof key.credential === 'string') referenced.add(key.credential)
    }
    let adopted = 0
    let unverified = 0
    for (const ref of pending) {
      if (typeof shouldStop === 'function' && shouldStop() === true) break
      if (referenced.has(ref)) continue
      let described = null
      try {
        described = store !== null && store !== undefined && typeof store.describe === 'function'
          ? await store.describe(ref)
          : null
      } catch { described = null }
      if (described === null || described === undefined) {
        // "Could not ask" is neither "yes" nor "no". Keep the tag so the next start can
        // retry: clearing it would reset the tag while the credential stays in the store,
        // and the operator would then be unable to re-create that label at all.
        unverified += 1
        continue
      }
      if (described.configured !== true) {
        // The store says this ref holds nothing: the tag is stale, drop it.
        await persistPendingRef(ref, 'clear').catch(() => false)
        continue
      }
      noteOrphan(ref)
      adopted += 1
    }
    if (unverified > 0) note({ kind: 'orphans-skipped', reason: 'unverified', count: unverified })
    return adopted
  }

  function currentKeys() {
    return pool.keys.map((key) => ({
      id: key.id,
      label: key.label,
      credential: key.credential,
      enabled: key.enabled,
      ...(key.weight !== 1 ? { weight: key.weight } : {}),
      ...(key.concurrency !== undefined ? { concurrency: key.concurrency } : {}),
      ...(key.rpm !== undefined ? { rpm: key.rpm } : {}),
    }))
  }


  /** Remove anything that looks like a live secret before it reaches a log or route. */
  const knownSecrets = new Set()

  function scrub(text) {
    let out = String(text)
    for (const secret of knownSecrets) {
      if (typeof secret !== 'string' || secret.length < 4) continue
      out = out.split(secret).join('<redacted>')
      // A gateway that echoes base64(Authorization) must not hand the key back.
      // What leaves this process is `Bearer <secret>`, and a gateway may echo THAT encoded.
      const forms = [
        Buffer.from(secret),
        Buffer.from('Bearer ' + secret),
        Buffer.from('bearer ' + secret),
      ]
      for (const buffer of forms) {
        for (const encoded of [buffer.toString('base64'), buffer.toString('base64url')]) {
          if (encoded.length >= 8) out = out.split(encoded).join('<redacted>')
        }
      }
    }
    return out
      .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-<redacted>')
      .replace(/\bustc-[A-Za-z0-9_-]{8,}/g, 'ustc-<redacted>')
      .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer <redacted>')
      // A long opaque run is not readable prose: it is an encoded payload (possibly a
      // truncated echo of the Authorization header, which no literal match can catch).
      .replace(/[A-Za-z0-9+/_=-]{40,}/g, '<redacted>')
  }

  const adapter = {
    providerInfo(provider) {
      return { id: provider, name: PROVIDER_NAME }
    },
    // The host calls these without optional chaining (dsh-token-meter
    // _routeImagePricing), so a missing method is a TypeError on every pre-step and
    // auto-compaction silently stops working.
    imageRequestPricing() {
      return undefined
    },
    imageRequestTarget(provider, model, image) {
      if (!image || typeof image !== 'object') return undefined
      return { width: image.width, height: image.height, maxBytes: image.bytes }
    },
    // Not an adapter contract: the host adds its own attribution headers per request.
    // Kept only so an older carrier that asks here still gets a truthful answer.
    attributionHeaders(identity) {
      const base = typeof ctx.llm?.attributionHeaders === 'function' ? ctx.llm.attributionHeaders(identity) : {}
      const host = typeof base['user-agent'] === 'string' ? base['user-agent'] : ''
      return Object.assign({}, base, {
        'user-agent': (host === '' ? '' : host + ' ') + 'dsh-ustc-provider-manager/' + VERSION,
      })
    },
    providerRetryPolicy() {
      // The pool tries every key itself. Leaving this undefined means the runtime's
      // normal defaults (5 retries) stack on top, so a long step could spin ~100s.
      return {
        mode: 'normal',
        maxRetries: 1,
        retryableCodes: [
        'STORE_NOT_READY','RATE_LIMIT', 'TIMEOUT', 'TRANSPORT', 'SERVER', 'EMPTY_RESPONSE', 'MALFORMED_RESPONSE', 'STREAM_CLOSED', 'LB_TRIPPED'],
        initialDelayMs: 2_000,
        maxDelayMs: 60_000,
        jitterRatio: 0.1,
      }
    },
    async listModels() {
      return CATALOG.map(catalogEntry)
    },
    async resolveModel(_provider, model) {
      return exactInfo(model)
    },
    // The base class declares stream() abstract; the host dispatches through
    // prepareCall today, but a carrier calling stream() directly must still work.
    stream(options) {
      return streamImpl(options)
    },
    // The host passes a cancellation signal; a resolution that ignores it could outlive
    // the request it belongs to.
    async prepareCall(provider, model, signal) {
      if (signal && typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
      const info = exactInfo(model)
      return { model: info, stream: (options) => streamImpl(Object.assign({}, options, { provider, model })) }
    },
  }

  ctx.effect(() => {
    // Refs a previous process left mid-add are invisible otherwise: the credential is
    // written but no key references it, and the in-memory set died with that process.
    // Adoption consults the credential store, which is async.
    // Adoption is started by settle(), AFTER the withdrawal: its pendingRefs cleanup is a
    // config edit too, and whichever edit wins the 2s package.json.lock makes the other
    // It runs from settle() instead (see adoptOrphans).
    // The host rejects a duplicate provider id for the WHOLE group, so a stale row must be
    // gone before registration. This is the upgrade path from <=0.4.66: withdrawing after
    // registering leaves the plugin dead until the next restart, because apply() throws.
    // Registration must wait for configEditor (about 60ms late on a real cold start):
    // a stale ustc-lb row has to be withdrawn BEFORE we register, because the host
    // rejects a duplicate provider id for the whole group and pi-ai would lose its routes.
    let registration = null
    let cancelled = false
    // Observation only: the host's waterfall for every model call carries the session id, and
  // this plugin serves the pool as an HTTP provider that does not. Remember it for a short
  // while so the edge handler can join the two by request fingerprint.
  if (typeof ctx.on === 'function') {
    ctx.on('llm/stream', (options, next) => {
      try {
        if (options && options.provider === PROVIDER) {
          rememberPendingSession(requestFingerprint(options.model, options.messages), options.sessionId)
        }
      } catch { /* an observation must never break a model call */ }
      return next()
    })
  }
  if (edgeMode && !edgeServed()) {
      edgeActive = false
      note({ kind: 'edge-unavailable', reason: 'no-webServer-adapter-fallback' })
    }
    // A row that would collide with this plugin's registration. In edge mode the row with
    // id PROVIDER is ours (pi-ai owns it, syncEdgeRow updates it), so it never counts.
    const collidingReservedRows = () => reservedRowsPresent().filter((id) => !(edgeActive && id === PROVIDER))
    let settled = false
    // Fast path: when the editor is already up and nothing collides, register now so the
    // adapter exists synchronously for callers (and for the host's own bookkeeping).
    const editorNow = ctx.get('configEditor')
    if (editorNow !== undefined && editorNow !== null && collidingReservedRows().length === 0) {
      settled = true
      try {
        if (!edgeActive) {
          registration = ctx.llm.registerAdapter([PROVIDER], adapter)
          note({ kind: 'registered', provider: PROVIDER, keys: pool.keys.length })
        } else note({ kind: 'edge-mode', provider: PROVIDER })
      } catch (error) {
        note({ kind: 'register-failed', reason: scrub(String(error && error.message || error)).slice(0, 160) })
      }
      // Advertise keys that predate the provider rows, now that registration is done.
    // A poll started before the services were ready can also hang in-flight, in which case
    // this one is skipped. Ask again once the settle path finishes too.
    void (async () => {
      // Serial: both need the config editor's file lock, and a 4-8s edit makes a same-tick
      // start fail silently on one side.
      if (edgeActive) {
        await syncEdgeRowReporting()
        await withdrawKeyRows(() => cancelled).catch(() => { /* migration is best effort */ })
      } else {
        await backfillProviderRows(() => cancelled).catch(() => { /* advertising is best-effort */ })
      }
      if (cancelled) return
      await adoptOrphans(() => cancelled).catch((error) => {
        note({ kind: 'orphans-skipped', reason: scrub(String(error && error.message || error)).slice(0, 120) })
      })
      if (cancelled) return
      await withdrawOrphanedRows(() => cancelled).catch(() => { /* cosmetic */ })
    })()
      return () => {
        cancelled = true
        try { registration?.replace?.([]) } catch {}
      }
    }
    const settle = async () => {
      const editor = await waitForService('configEditor')
      if (cancelled || settled) return
      settled = true
      if (editor === null) {
        // Without the editor we cannot see a colliding provider row. Registering blind
        // risks DUPLICATE_ADAPTER, which takes the other plugin's routes down with it.
        note({ kind: 'config-editor-missing', skipped: 'register' })
        return
      }
      {
        // Re-run discovery now that the editor is readable: the apply-time pass may have
        // seen nothing and configuring an empty pool kills every request with NO_KEY.
        const resolution = resolveKeys(editor)
        const lateKeys = resolution.keys
        // A failed read is not an empty profile: registering an empty pool would answer
        // every request with NO_KEY, which the host does not retry.
        if (resolution.error !== null) {
          const declared = declaredProviderRefs()
          if (declared.size > 0 || pool.keys.length === 0) {
            note({ kind: 'keys-discovery-failed', reason: scrub(resolution.error).slice(0, 120) })
            return
          }
        }
        if (lateKeys.length !== pool.keys.length || lateKeys.length > 0) {
          pool.configure(lateKeys)
          if (lateKeys.length > 0) note({ kind: 'keys-resolved-late', count: lateKeys.length })
        }
        const stale = collidingReservedRows()
        if (stale.length > 0) {
          const result = await withdrawReservedRows()
          if (cancelled) return
          if (!result.ok) {
            // The row is still there: registering anyway would make the host reject one of
            // the two groups. Leave our adapter out and say why.
            note({ kind: 'reserved-row-remove-failed', pending: result.pending })
            return
          }
        }
      }
      if (cancelled) return
      if (edgeActive && edgeTokenValue === null) {
        await syncEdgeRowReporting()
      }
      try {
        if (!edgeActive) registration = ctx.llm.registerAdapter([PROVIDER], adapter)
        if (cancelled) {
          try { registration?.replace?.([]) } catch { /* ignore */ }
          return
        }
        note(edgeActive ? { kind: 'edge-mode', provider: PROVIDER } : { kind: 'registered', provider: PROVIDER, keys: pool.keys.length })
      } catch (error) {
        note({ kind: 'register-failed', reason: scrub(String(error && error.message || error)).slice(0, 160) })
      }
      // Only now: this edits the same config file the withdrawal just wrote.
      void (async () => {
      // Serial: backfill and adoption both need the config editor's file lock.
      if (edgeActive) {
        // One provider row, written by syncEdgeRow above. Backfilling here would recreate a
        // row per key, which is exactly what migration removed.
        await syncEdgeRowReporting()
        await withdrawKeyRows(() => cancelled).catch(() => { /* migration is best effort */ })
      } else {
        await backfillProviderRows(() => cancelled).catch(() => { /* advertising is best-effort */ })
        await adoptOrphans(() => cancelled).catch(() => { /* adoption is best effort */ })
        await withdrawOrphanedRows(() => cancelled).catch(() => { /* cosmetic */ })
      }
      if (cancelled) return
      // Both registration paths ask for one poll after the services are up; the startup
      // poll usually ran too early and its answer was cached as empty.
      void refreshBudgets().catch(() => { /* the timer will retry */ })
    })()
    }
    void settle().catch(() => { /* logged above */ })
    return () => {
      cancelled = true
      try { registration?.replace?.([]) } catch {}
      // The provider rows we wrote point at an adapter that no longer exists; leaving them
      // makes the model picker offer providers that can never authenticate. Best effort and
      // deliberately not awaited: disposal must not block on a config write.
    }
  }, 'dsh-ustc-provider-manager: adapter')

  ctx.effect(() => {
    // The test hooks pause this while injecting synthetic budgets, so the real
    // snapshot cannot overwrite the numbers under test mid-flight.
    let timer = null
    let stopped = false
    let failures = 0
    // One self-scheduling timer: a failed poll backs off instead of being retried by a
    // second timer every ten seconds (which doubled the load exactly when it was failing).
    const schedule = (delay) => {
      if (stopped) return
      timer = setTimeout(async () => {
        if (stopped) return
        if (budgetPolling) {
          await refreshBudgets()
          failures = budgetPollState.ok === false ? failures + 1 : 0
        }
        // Cap the backoff at one minute: after an outage the walls must come back quickly,
        // and every blind minute is a minute the pool can walk into a wall. The first
        // failure retries in a second: on a cold start the failure is usually "not ready
        // yet", and a 10s first step turned that into a 10s blind window.
        const wait = failures === 0 ? 30_000 : Math.min(1_000 * 2 ** (failures - 1), 60_000)
        schedule(wait)
      }, delay)
    }
    if (budgetPolling) void refreshBudgets().then(() => {
      failures = budgetPollState.ok === false ? 1 : 0
      schedule(failures === 0 ? 30_000 : 1_000)
    })
    else schedule(30_000)
    return () => {
      stopped = true
      if (timer !== null) clearTimeout(timer)
      // A /hold drill keeps a pool reference until its timer fires; drop those now.
      for (const holdTimer of holdTimers) clearTimeout(holdTimer)
      holdTimers.clear()
      for (const [heldId, heldCount] of heldCounts) {
        for (let i = 0; i < heldCount; i += 1) pool.release(heldId)
      }
      heldCounts.clear()
    }
  }, 'dsh-ustc-provider-manager: budget poller')

  const json = (response, body, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    response.end(JSON.stringify(body))
  }

  // Fires N concurrent tiny requests through the same admission gate the agent
  // uses, so a spread test does not need N windows.
  if (debugRoutes) ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/budget',
    handler: (request, response) => {
      if (debugDenied(request, response)) return
      const url = new URL(request.url, 'http://localhost')
      const key = url.searchParams.get('key')
      const windowId = url.searchParams.get('window') || '24h'
      const used = Number(url.searchParams.get('used'))
      const limit = Number(url.searchParams.get('limit'))
      if (key !== null && Number.isFinite(used) && Number.isFinite(limit)) {
        pool.updateBudgets({ [key]: { [windowId]: { used, limit } } })
      }
      json(response, { keys: pool.state(), migration: pool.lastMigration ?? null })
    },
  }), 'dsh-ustc-provider-manager: budget route')

  // Deterministic tool-call test: give the model one trivial tool and see whether our
  // translation produces the tool-call chunks the runtime needs.
  // Long-output test: proves text deltas stream to completion and the usage/finish
  // chunks arrive in the order the runtime expects.
  // Raw frame probe: shows whether the gateway reports token usage at all.
  // Abort test: cancelling mid-stream must surface ABORTED and free the slot.
  if (debugRoutes) ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/aborttest',
    handler: async (request, response) => {
      if (debugDenied(request, response)) return
      if (debugDenied(request, response)) return
      const controller = new AbortController()
      const before = pool.state().reduce((sum, key) => sum + key.inflight, 0)
      let error = null
      let chunks = 0
      const timer = setTimeout(() => controller.abort(), 800)
      try {
        for await (const _chunk of streamImpl({
          provider: PROVIDER,
          model: 'deepseek-v4-flash-ascend',
          sessionId: 'aborttest-' + Date.now(),
          messages: [{ role: 'user', content: 'Write 600 words about mountains.' }],
          maxTokens: 1500,
          signal: controller.signal,
        })) {
          chunks += 1
        }
      } catch (caught) {
        error = { message: String(caught && caught.message || caught).slice(0, 120), code: caught && caught.code }
      } finally {
        clearTimeout(timer)
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
      const after = pool.state().reduce((sum, key) => sum + key.inflight, 0)
      json(response, { ok: error !== null && error.code === 'ABORTED', chunks, error, inflightBefore: before, inflightAfter: after })
    },
  }), 'dsh-ustc-provider-manager: aborttest route')

  if (debugRoutes) ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/rawtest',
    handler: async (request, response) => {
      if (debugDenied(request, response)) return
      if (debugDenied(request, response)) return
      const key = pool.admit(Date.now(), null)
      if (key === null) { json(response, { ok: false, reason: 'no-key' }); return }
      try {
        const resolved = typeof ctx.get('credentials')?.resolve === 'function'
          ? await ctx.get('credentials').resolve(key.credential)
          : null
        const apiKey = resolved && typeof resolved === 'object' ? resolved.value : resolved
        const payloads = []
        for await (const payload of postStream({
          // Never publish userinfo or query strings: an operator may paste a signed URL.
      baseURL: String(baseURL).replace(/\/\/[^/@]*@/, '//<redacted>@').replace(/\?.*$/, ''),
          apiKey,
          signal: undefined,
          body: buildBody({
            model: 'deepseek-v4-flash-ascend',
            messages: [{ role: 'user', content: 'Say hi in one word.' }],
            maxTokens: 20,
          }),
        })) {
          if (payloads.length < 400) payloads.push(payload)
        }
        const withUsage = payloads.filter((p) => p && p.usage)
        const last = payloads[payloads.length - 1] || null
        json(response, {
          ok: true,
          frames: payloads.length,
          usageFrames: withUsage.length,
          usage: withUsage[0] ? withUsage[0].usage : null,
          lastKeys: last ? Object.keys(last) : [],
          lastChoiceKeys: last && last.choices && last.choices[0] ? Object.keys(last.choices[0]) : [],
        })
      } catch (error) {
        json(response, { ok: false, message: String(error && error.message || error).slice(0, 200) })
      } finally {
        pool.release(key.id)
      }
    },
  }), 'dsh-ustc-provider-manager: rawtest route')

  if (debugRoutes) ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/longtest',
    handler: async (request, response) => {
      if (debugDenied(request, response)) return
      const url = new URL(request.url, 'http://localhost')
      const words = Math.max(50, Math.min(1200, Number(url.searchParams.get('words')) || 300))
      const mode = url.searchParams.get('mode') || 'prose'
      const options = {
        provider: PROVIDER,
        model: 'deepseek-v4-flash-ascend',
        sessionId: 'longtest-' + Date.now(),
        messages: [{
          role: 'user',
          content: mode === 'short'
            ? 'Reply with exactly one short sentence: the ocean is deep.'
            : 'Write exactly ' + words + ' words of plain prose about the ocean. No headings, no lists.',
        }],
        maxTokens: 2000,
      }
      const seen = {}
      let text = ''
      let finish = null
      let usage = null
      let order = []
      try {
        for await (const chunk of streamImpl(options)) {
          seen[chunk.type] = (seen[chunk.type] || 0) + 1
          if (chunk.type === 'text-delta') text += chunk.text
          if (chunk.type === 'finish') finish = chunk.reason
          if (chunk.type === 'usage') usage = chunk.usage
          if (order.length < 6) order.push(chunk.type)
        }
        json(response, { ok: true, seen, chars: text.length, words: text.split(/\s+/).filter(Boolean).length, finish, usage, firstChunks: order, tail: text.slice(-120) })
      } catch (error) {
        json(response, { ok: false, seen, chars: text.length, message: String(error && error.message || error).slice(0, 200) })
      }
    },
  }), 'dsh-ustc-provider-manager: longtest route')

  if (debugRoutes) ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/tooltest',
    handler: async (request, response) => {
      if (debugDenied(request, response)) return
      if (debugDenied(request, response)) return
      const url = new URL(request.url, 'http://localhost')
      const multi = url.searchParams.get('multi') === '1'
      const loop = url.searchParams.get('loop') === '1'
      const tool = (name) => ({
        name,
        description: 'Echo the given text back.',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      })
      const options = {
        provider: PROVIDER,
        model: 'deepseek-v4-flash-ascend',
        sessionId: 'tooltest-' + Date.now(),
        messages: [{
          role: 'user',
          content: multi
            ? 'Call both echo_text and echo_text_2 in the same response, each with text "hi". Do not answer in prose.'
            : 'Call the echo_text tool with text "hi". Do not answer in prose.',
        }],
        tools: multi ? [tool('echo_text'), tool('echo_text_2')] : [tool('echo_text')],
        maxTokens: 300,
      }
      if (loop) {
        // Full tool round-trip: ask for a call, then send the result back the way the
        // agent loop does. A broken tool_calls/tool_call_id mapping fails the second step.
        const toolDef = (name) => ({ name, description: 'Echo the given text back.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } })
        const read = async (messages, required) => {
          const chunks = []
          for await (const chunk of streamImpl({
            provider: PROVIDER,
            model: 'deepseek-v4-flash-ascend',
            sessionId: 'loop-' + Date.now(),
            messages,
            tools: [toolDef('echo_text')],
            // Only the first turn is forced: the second must be free to answer in prose,
            // which is what proves the tool result was accepted.
            ...(required ? { toolChoice: 'required' } : {}),
            maxTokens: 300,
          })) chunks.push(chunk)
          return chunks
        }
        const first = await read([{ role: 'user', content: 'Call the echo_text tool with text "hi". Do not answer in prose.' }], true)
        const callChunk = first.find((chunk) => chunk.type === 'tool-call-delta')
        const args = first.filter((chunk) => chunk.type === 'tool-call-delta').map((chunk) => chunk.argumentsDelta).join('')
        if (callChunk === undefined) { json(response, { ok: false, stage: 'first', chunks: first.map((c) => c.type) }); return }
        const finishFirst = first.find((chunk) => chunk.type === 'finish')
        const second = await read([
          { role: 'user', content: 'Call the echo_text tool with text "hi". Do not answer in prose.' },
          { role: 'assistant', content: [
            { type: 'tool-call', id: callChunk.id, name: callChunk.name, arguments: args },
          ] },
          { role: 'tool', toolCallId: callChunk.id, content: [{ type: 'text', text: 'hi' }] },
          // A different instruction: re-asking for the same call would just make the
          // model call again, and this step exists to prove the tool result was accepted.
          { role: 'user', content: 'Reply with the single word done.' },
        ])
        const text = second.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
        json(response, {
          ok: true,
          first: { id: callChunk.id, name: callChunk.name, args, finish: finishFirst ? finishFirst.reason : null },
          second: { chunks: second.map((c) => c.type), text: text.slice(0, 120), finish: (second.find((c) => c.type === 'finish') || {}).reason ?? null },
        })
        return
      }
      const seen = {}
      const calls = new Map()
      let toolName = null
      let args = ''
      let text = ''
      let finish = null
      try {
        for await (const chunk of streamImpl(options)) {
          seen[chunk.type] = (seen[chunk.type] || 0) + 1
          if (chunk.type === 'tool-call-delta') {
            if (chunk.name) toolName = chunk.name
            args += chunk.argumentsDelta || ''
            const entry = calls.get(chunk.id) || { name: chunk.name || null, args: '' }
            if (chunk.name) entry.name = chunk.name
            entry.args += chunk.argumentsDelta || ''
            calls.set(chunk.id, entry)
          }
          if (chunk.type === 'text-delta') text += chunk.text
          if (chunk.type === 'finish') finish = chunk.reason
        }
        json(response, {
          ok: true,
          seen,
          toolName,
          args: args.slice(0, 200),
          calls: [...calls.entries()].map(([id, entry]) => ({ id, name: entry.name, args: entry.args.slice(0, 120) })),
          text: text.slice(0, 200),
          finish,
        })
      } catch (error) {
        json(response, { ok: false, seen, message: String(error && error.message || error).slice(0, 200) })
      }
    },
  }), 'dsh-ustc-provider-manager: tooltest route')

  // Occupies slots for a while so the concurrency colouring can be seen and tested
  // without opening real conversations.
  if (debugRoutes) ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/hold',
    handler: (request, response) => {
      if (debugDenied(request, response)) return
      const url = new URL(request.url, 'http://localhost')
      const id = url.searchParams.get('key')
      const count = Math.max(1, Math.min(32, Number(url.searchParams.get('n')) || 1))
      const ms = Math.max(500, Math.min(120_000, Number(url.searchParams.get('ms')) || 15_000))
      const key = pool.keys.find((candidate) => candidate.id === id)
      if (key === undefined) { json(response, { ok: false, reason: 'no-key' }); return }
      const now = Date.now()
      for (let i = 0; i < count; i += 1) pool.record(key, now)
      const holdTimer = setTimeout(() => {
        holdTimers.delete(holdTimer)
        const left = (heldCounts.get(key.id) || 0) - count
        if (left > 0) heldCounts.set(key.id, left)
        else heldCounts.delete(key.id)
        for (let i = 0; i < count; i += 1) pool.release(key.id)
      }, ms)
      holdTimers.add(holdTimer)
      heldCounts.set(key.id, (heldCounts.get(key.id) || 0) + count)
      json(response, { ok: true, id, held: count, ms, inflight: key.inflight })
    },
  }), 'dsh-ustc-provider-manager: hold route')

  if (debugRoutes) ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/poll',
    handler: (request, response) => {
      if (debugDenied(request, response)) return
      const url = new URL(request.url, 'http://localhost')
      const on = url.searchParams.get('on')
      if (on !== null) budgetPolling = on !== '0'
      json(response, { ok: true, polling: budgetPolling })
    },
  }), 'dsh-ustc-provider-manager: poll route')

  if (debugRoutes) ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/reset',
    handler: (request, response) => {
      if (debugDenied(request, response)) return
      if (debugDenied(request, response)) return
      fuse.failures = 0
      fuse.trippedAt = 0
      fuse.probeAt = 0
      json(response, { ok: true, fuse: { failures: 0, trippedAt: 0, blocked: false } })
    },
  }), 'dsh-ustc-provider-manager: reset route')

  if (debugRoutes) ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/trip',
    handler: (request, response) => {
      if (debugDenied(request, response)) return
      // Idempotent while already tripped: re-tripping would extend the cooldown and make a
      // drill look like a longer outage than it is.
      if (fuse.trippedAt !== 0) {
        json(response, { already: true, failures: fuse.failures, tripped: true, stage: fuseStage() })
        return
      }
      recordFailure()
      json(response, { failures: fuse.failures, tripped: fuse.trippedAt !== 0 })
    },
  }), 'dsh-ustc-provider-manager: trip route')

  if (debugRoutes) ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/cool',
    handler: (request, response) => {
      if (debugDenied(request, response)) return
      const url = new URL(request.url, 'http://localhost')
      const key = url.searchParams.get('key')
      if (key !== null) pool.onRateLimited(key)
      json(response, { keys: pool.state() })
    },
  }), 'dsh-ustc-provider-manager: cool route')

  if (debugRoutes) ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/diag',
    handler: (request, response) => {
      if (debugDenied(request, response)) return
      if (debugDenied(request, response)) return
      const now = Date.now()
      json(response, {
        limits: pool.limits,
        webServer: (() => {
          const web = ctx.get('webServer')
          return web === undefined ? null : Object.keys(web)
        })(),
        keys: pool.keys.map((key) => ({
          id: key.id,
          windows: key.windows,
          enabled: key.enabled,
          inflight: key.inflight,
          eligible: poolEligibility(key, pool.limits, now),
        })),
      })
    },
  }), 'dsh-ustc-provider-manager: diag route')

  if (debugRoutes) ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/selftest',
    handler: async (request, response) => {
      if (debugDenied(request, response)) return
      const url = new URL(request.url, 'http://localhost')
      const count = Math.min(12, Math.max(1, Number(url.searchParams.get('n')) || 5))
      const started = Date.now()
      // An explicit scope lets a caller check stickiness; without one every probe invents
      // its own, which is why a scope-based end-to-end check once proved nothing.
      const fixedScope = url.searchParams.get('scope')
      const results = await Promise.all(Array.from({ length: count }, async (_unused, index) => {
        const scope = fixedScope !== null && fixedScope !== '' ? fixedScope : 'selftest-' + started + '-' + index
        const options = {
          provider: PROVIDER,
          model: 'deepseek-v4-flash-ascend',
          sessionId: scope,
          messages: [{ role: 'user', content: 'reply with the single word ok' }],
          maxTokens: 16,
          onDispatch: (keyId) => { assigned = keyId },
        }
        let assigned = null
        let text = ''
        try {
          for await (const chunk of streamImpl(options)) {
            if (chunk && chunk.type === 'text-delta') text += chunk.text
          }
          return { ok: true, key: assigned, text: text.slice(0, 40) }
        } catch (error) {
          return { ok: false, key: assigned, message: String(error && error.message || error).slice(0, 160) }
        }
      }))
      const byKey = {}
      for (const item of results) {
        const name = item.key === null ? 'unknown' : item.key
        byKey[name] = (byKey[name] || 0) + 1
      }
      json(response, { count, elapsedMs: Date.now() - started, byKey, results, state: pool.state() })
    },
  }), 'dsh-ustc-provider-manager: selftest route')

  const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
  // Off-machine administration needs a secret the page cannot guess; absent it, remote
  // callers are refused outright.
  const adminToken = typeof config.adminToken === 'string' && config.adminToken.length >= 16 ? config.adminToken : null
  // The edge is reachable from this machine only, but any local process could POST to it.
  // pi-ai authenticates with the provider row's apiKeyEnv, so hold a token the plugin owns.
  const trustedHosts = new Set(Array.isArray(config.trustedHosts)
    ? config.trustedHosts.map((value) => {
      const text = String(value).trim().toLowerCase()
      // Bracketed form: keep the address, drop any port.
      const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(text)
      if (bracketed !== null) return bracketed[1]
      // A bare IPv6 address has colons of its own: only strip a port from IPv4 / hostnames.
      if ((text.match(/:/g) || []).length > 1) return text
      return text.replace(/:\d+$/, '')
    })
    : [])

  /** A host or address without brackets, lower-cased: "[fd7a::1]" and "fd7a::1" must match. */
  function bareAddress(text) {
    if (typeof text !== 'string') return ''
    let value = text.trim().toLowerCase()
    if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
    return value
  }

  function hostNameOf(header) {
    if (typeof header !== 'string' || header === '') return ''
    // IPv6 literals keep their brackets; strip only the port.
    const withoutPort = header.startsWith('[')
      ? header.slice(0, header.indexOf(']') + 1)
      : header.split(':')[0]
    return withoutPort.toLowerCase()
  }

  /**
   * The carrier does not authenticate plugin routes, so the plugin does it: only
   * loopback/configured hosts (DNS-rebinding defence), no null/cross-site origins,
   * and writes must carry a header that a cross-origin page cannot set without a
   * CORS preflight this plugin never grants.
   */
  /** True only for addresses that cannot be reached from another machine. */
  /** Addresses of this machine, so a self-call over the bind address counts as local. */
  function ownAddresses() {
    const set = new Set()
    try {
      const interfaces = ownedNetworkInterfaces()
      for (const list of Object.values(interfaces)) {
        for (const entry of list || []) {
          if (entry && typeof entry.address === 'string') set.add(entry.address)
        }
      }
    } catch { /* fall through */ }
    return set
  }

  function peerIsLocal(request) {
    if (peerIsLoopback(request)) return true
    const address = request.socket && typeof request.socket.remoteAddress === 'string' ? request.socket.remoteAddress : ''
    const plain = address.startsWith('::ffff:') ? address.slice(7) : address
    return plain !== '' && ownAddresses().has(plain)
  }

  function peerIsLoopback(request) {
    // Only the socket address: this is the one field a caller cannot influence.
    const address = request && request.socket && typeof request.socket.remoteAddress === 'string'
      ? request.socket.remoteAddress
      : ''
    if (address === '') return false
    const plain = address.startsWith('::ffff:') ? address.slice(7) : address
    return plain === '::1' || plain === '127.0.0.1' || plain.startsWith('127.')
  }

  function guardRequest(request, { write }) {
    const host = hostNameOf(request.headers.host)
    const bareHost = bareAddress(host)
    const addresses = ownAddresses()
    const hostIsOurs = (host !== '' && (LOOPBACK_HOSTS.has(host) || trustedHosts.has(host) || trustedHosts.has(bareAddress(host))))
      || (bareHost !== '' && addresses.has(bareHost))
    if (!hostIsOurs) return 'untrusted-host'
    // A Host header is caller-controlled, so the socket peer decides whether this is a
    // local caller. A sibling plugin may call us over the bind address (DSH listens on one
    // address only); a remote caller must present the admin token instead.
    if (!peerIsLocal(request)) {
      const token = typeof request.headers['x-dsh-pool-token'] === 'string' ? request.headers['x-dsh-pool-token'] : ''
      if (adminToken === null || token !== adminToken) return 'untrusted-peer'
    }
    const origin = request.headers.origin
    if (origin === 'null') return 'null-origin'
    if (typeof origin === 'string' && origin !== '') {
      let parsedHost = ''
      try { parsedHost = hostNameOf(new URL(origin).host) } catch { return 'bad-origin' }
      if (parsedHost !== host) return 'cross-origin'
    }
    const site = String(request.headers['sec-fetch-site'] || '').toLowerCase()
    if (site === 'cross-site') return 'cross-site'
    if (write) {
      const fromBrowser = typeof origin === 'string' && origin !== ''
      // A browser page must prove intent with a header it cannot set without a
      // preflight; a local tool (curl, no Origin) is already inside the trust boundary.
      if (fromBrowser && request.headers['x-dsh-pool-write'] !== '1') return 'missing-write-header'
      const type = String(request.headers['content-type'] || '')
      if (!fromBrowser && request.method === 'POST' && !type.includes('application/json')) return 'content-type-required'
    }
    return null
  }

  function rejectGuard(response, reason) {
    json(response, { ok: false, reason }, 403)
  }

  function debugDenied(request, response) {
    const reason = guardRequest(request, { write: false })
    if (reason !== null) { rejectGuard(response, reason); return true }
    return false
  }

  const readBody = (request) => new Promise((resolve) => {
    const chunks = []
    let bytes = 0
    let tooLarge = false
    // The caller may hold the write lock while we wait; a stalled client must not be able to
    // block every key write until the host's own request timeout (300s by default).
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(bodyTimer)
      resolve(value)
    }
    const bodyTimer = setTimeout(() => finish(null), 10_000)
    request.on('data', (chunk) => {
      if (tooLarge) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      chunks.push(buffer)
      bytes += buffer.length
      if (maxBodyBytes > 0 && bytes > maxBodyBytes) { tooLarge = true; chunks.length = 0 }
    })
    request.on('end', () => {
      if (tooLarge) { finish({ __tooLarge: true, limit: maxBodyBytes }); return }
      // Decode once: per-chunk decoding turns a split multi-byte character into U+FFFD
      // and silently corrupts a CJK label or secret.
      let raw = ''
      try { raw = Buffer.concat(chunks).toString('utf8') } catch { finish(null); return }
      try { finish(JSON.parse(raw === '' ? '{}' : raw)) } catch { finish(null) }
    })
    request.on('error', () => finish(null))
  })

  ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/ping2',
    handler: (request, response) => {
      // Every route goes through the same gate; an unguarded liveness probe is still a
      // fingerprinting surface.
      const reason = guardRequest(request, { write: false })
      if (reason !== null) { rejectGuard(response, reason); return }
      json(response, { ok: true, build: 'v2' })
    },
  }), 'dsh-ustc-provider-manager: ping2 route')

  const credentialsApi = () => {
    const credentials = ctx.get('credentials')
    return credentials && typeof credentials.set === 'function' ? credentials : null
  }

  /** Remove a pool-owned secret; provider-owned refs are never touched. */
  async function dropSecret(ref) {
    // Only refs this plugin created are removed. Legacy refs predate the USTC_POOL_
    // namespace and another profile sharing this credential store may declare them, so
    // deleting one is outside what the README promises.
    //
    // This used to consult the profile's declared refs. That check was replaced by this
    // constant in 0.4.119 and the read was left behind; the guarantee now comes from the
    // prefix alone, which is why it is stated here rather than implied.
    const legacyOwned = false
    if (typeof ref !== 'string' || (!ref.startsWith(POOL_REF_PREFIX) && !legacyOwned)) return
    const credentials = credentialsApi()
    if (credentials === null) return
    const remove = typeof credentials.unset === 'function' ? credentials.unset : null
    if (remove === null) return
    try {
      await remove.call(credentials, ref)
      orphanRefs.delete(ref)
    } catch {
      // The secret is still there: keep it visible so it can be cleaned up later.
      noteOrphan(ref)
    }
  }

  ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/keys',
    handler: async (request, response) => {
      if (debugDenied(request, response)) return
      if (request.method === 'GET') {
        const states = new Map(pool.state().map((entry) => [entry.id, entry]))
        json(response, {
          keys: currentKeys().map((key) => Object.assign({}, key, { state: states.get(key.id) ?? null })),
        })
        return
      }
      // Everything below mutates the key list and the credential store; serialise it.
      return withWriteLock(() => handleKeyWrite(request, response))
    },
  }), 'dsh-ustc-provider-manager: keys route')

  async function handleKeyWrite(request, response) {
    {
      if (request.method !== 'POST') { response.writeHead(405); response.end(); return }
      const writeReason = guardRequest(request, { write: true })
        if (writeReason !== null) { rejectGuard(response, writeReason); return }
      const body = await readBody(request)
      if (body !== null && body.__tooLarge === true) { json(response, { ok: false, reason: 'body-too-large' }, 413); return }
      if (body === null || typeof body.label !== 'string' || body.label.trim() === ''
        || typeof body.secret !== 'string' || body.secret.trim() === '') {
        json(response, { ok: false, reason: 'label-and-secret-required' })
        return
      }
      const label = normalizeLabel(body.label)
      if (label === '') { json(response, { ok: false, reason: 'label-and-secret-required' }); return }
      // A secret with CR/LF/NUL is accepted by the header layer at write time and then
      // throws on every use ("Bearer ... is an invalid header value").
      if (/[\u0000-\u001F\u007F]/.test(body.secret)) {
        json(response, { ok: false, reason: 'secret-contains-control-characters' })
        return
      }
      const id = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || ('key-' + Date.now())
      // These ids belong to this plugin's own adapter and to the TokenWorks quota row. A
      // key that took one would silently inherit another account's quota and block state.
      if (RESERVED_KEY_IDS.has(id)) { json(response, { ok: false, reason: 'reserved-key-id' }); return }
      if (pool.keys.some((key) => key.id === id)) { json(response, { ok: false, reason: 'duplicate-id' }); return }
      const ref = refFor(label)
      // Check before writing: a collision would silently rotate another key's secret.
      if (currentKeys().some((key) => key.credential === ref)) {
        json(response, { ok: false, reason: 'credential-name-in-use' })
        return
      }
      const credentials = credentialsApi()
      if (credentials === null) { json(response, { ok: false, reason: 'credentials-unavailable' }); return }
      // Best effort: another instance may already hold this ref. describe() is optional
      // in the credential contract, so absence of the API must not block the write.
      if (typeof credentials.describe === 'function') {
        try {
          const existing = await credentials.describe(ref)
          // The real contract is { configured, source, writable, masked }; earlier
          // shapes ({value}/{exists}) are kept as fallbacks so a stub still works.
          const occupied = existing === null || existing === undefined
            ? false
            : (existing.configured === true
              || existing.exists === true
              || (typeof existing === 'string' && existing !== '')
              || (typeof existing.value === 'string' && existing.value !== ''))
          // Overwriting is only safe for a secret this process saw stranded; "no key in
          // this profile references it" is not proof, because another profile with the
          // same $DSH_HOME shares the credential store.
          if (occupied && !orphanRefs.has(ref)) {
            json(response, { ok: false, reason: 'credential-name-in-use' })
            return
          }
          if (occupied) orphanRefs.delete(ref)
        } catch { /* describe may throw for a missing ref */ }
      }
      try {
        // Tag the ref before writing the secret: if this process dies before the config
        // commit, the next start still knows the credential exists and can show it.
        await persistPendingRef(ref, 'add')
        await credentials.set(ref, body.secret.trim())
      } catch (error) {
        // Nothing was written, so the tag must not survive: a stale pending ref would make
        // the next start treat someone else's credential as this pool's to overwrite.
        await persistPendingRef(ref, 'clear').catch(() => false)
        json(response, { ok: false, reason: 'credential-write-failed: ' + scrub(String(error && error.message || error)).slice(0, 120) })
        return
      }
      try {
        const stored = await credentials.resolve(ref)
        const value = stored && typeof stored.value === 'string' ? stored.value : null
        if (value !== body.secret.trim()) {
          await persistPendingRef(ref, 'clear').catch(() => false)
          json(response, { ok: false, reason: 'credential-write-mismatch' })
          return
        }
      } catch { /* resolve is best effort; the key is still usable */ }
      const saved = await persistKeys((base) => base.concat([{ id, label, credential: ref }]))
      if (!saved.ok) {
        // Another writer may have won this ref between our set and our failed write;
        // deleting then would strand the winner's key without a secret.
        const claimed = (saved.next ?? []).some((key) => key && key.credential === ref)
          || currentKeys().some((key) => key.credential === ref)
          // The pool can lag the committed config; the disk is the tie-breaker.
          || refIsPersisted(ref)
        if (!claimed) await dropSecret(ref)
        await persistPendingRef(ref, 'clear')
        pool.configure(currentKeys())
        json(response, { ok: false, reason: 'persist-failed: ' + (saved.reason || 'unknown') })
        return
      }
      orphanRefs.delete(ref)
      await persistPendingRef(ref, 'clear')
      pool.configure(saved.next ?? currentKeys().concat([{ id, label, credential: ref }]))
      const advertised = await syncProviderRow({ id, label, ref })
      if (!advertised.ok) note({ kind: 'provider-row-skipped', id, reason: advertised.reason })
      note({ kind: 'key-added', id, ref })
      json(response, {
        ok: true,
        id,
        ref,
        persisted: true,
        // A key whose provider row could not be written still works, but has no quota
        // data; saying so beats a silent "added" followed by "额度未知" forever.
        // A reserved id is skipped deliberately and the key is still discovered by the quota
      // plugin through /keys, so it must not report the quota warning.
      ...(advertised.ok || advertised.reason === 'provider-id-reserved'
        ? {}
        : { warning: 'quota-unavailable: ' + advertised.reason }),
        keys: currentKeys(),
      })
    }
  }

  /** One key toggle or removal. Runs inside withWriteLock so it cannot interleave. */
  async function handleOneKeyWrite(request, response, id) {
    if (request.method === 'DELETE') {
        const removed = currentKeys().find((key) => key.id === id)
        if (removed === undefined) { json(response, { ok: false, reason: 'unknown-id' }); return }
        const saved = await persistKeys((base) => base.filter((key) => key.id !== id))
        if (!saved.ok) {
          json(response, { ok: false, reason: 'persist-failed: ' + (saved.reason || 'unknown'), keys: currentKeys() })
          return
        }
        // Withdraw the provider row BEFORE dropping the secret: if the withdrawal fails, a
        // deleted key would leave a provider that still appears in the model picker (and in
        // the quota card) but can never authenticate.
        let withdrawFailed = null
        if (!currentKeys().some((key) => key.id !== id && key.credential === removed.credential)) {
          const withdrawn = await syncProviderRow({ id, label: removed.label ?? id, ref: removed.credential, remove: true })
          if (withdrawn.ok !== true) {
            withdrawFailed = withdrawn.reason || 'provider-row-remove-failed'
            note({ kind: 'provider-row-remove-failed', id, reason: withdrawFailed })
          } else {
            await dropSecret(removed.credential)
          }
        }
        pool.configure(saved.next ?? currentKeys().filter((key) => key.id !== id))
        note({ kind: 'key-removed', id, ...(withdrawFailed === null ? {} : { warning: withdrawFailed }) })
        json(response, {
          ok: true,
          keys: currentKeys(),
          // The key is gone from the pool either way; say what was left behind.
          ...(withdrawFailed === null ? {} : { warning: 'provider-row-remove-failed: ' + withdrawFailed }),
        })
        return
      }
      if (request.method === 'POST') {
        const body = await readBody(request)
        if (body !== null && body.__tooLarge === true) { json(response, { ok: false, reason: 'body-too-large' }, 413); return }
        if (body === null || typeof body.enabled !== 'boolean') {
          json(response, { ok: false, reason: 'enabled-boolean-required' })
          return
        }
        if (!currentKeys().some((key) => key.id === id)) { json(response, { ok: false, reason: 'unknown-id' }); return }
        const saved = await persistKeys((base) => base.map((key) => (key.id === id ? Object.assign({}, key, { enabled: body.enabled }) : key)))
        if (!saved.ok) {
          json(response, { ok: false, reason: 'persist-failed: ' + (saved.reason || 'unknown'), keys: currentKeys() })
          return
        }
        pool.configure(saved.next ?? currentKeys().map((key) => (key.id === id ? Object.assign({}, key, { enabled: body.enabled }) : key)))
        json(response, { ok: true, keys: currentKeys() })
        return
      }
      response.writeHead(405); response.end()
  }

  ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/key',
    handler: async (request, response) => {
      if (debugDenied(request, response)) return
      const url = new URL(request.url, 'http://localhost')
      const id = url.searchParams.get('id')
      if (id === null) { json(response, { ok: false, reason: 'id-required' }); return }
      if (request.method === 'GET') {
        response.writeHead(405); response.end()
        return
      }
      const writeReason = guardRequest(request, { write: true })
      if (writeReason !== null) { rejectGuard(response, writeReason); return }
      // Both branches below rewrite the key list, so they take the same lock as /keys.
      // Without it a slow earlier write applied its stale snapshot over a newer toggle and
      // the pool kept a key disabled that the config had already enabled.
      return withWriteLock(() => handleOneKeyWrite(request, response, id))
    },

  }), 'dsh-ustc-provider-manager: key route')

  ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/import',
    handler: async (request, response) => {
      if (request.method !== 'POST') { response.writeHead(405); response.end(); return }
      const writeReason = guardRequest(request, { write: true })
      if (writeReason !== null) { rejectGuard(response, writeReason); return }
      return withWriteLock(async () => {
        let candidates = []
        try { candidates = discoverKeysFromConfig(ctx.get('configEditor')) } catch (error) {
          json(response, { ok: false, reason: 'discovery-failed: ' + scrub(String(error && error.message || error)).slice(0, 120) })
          return
        }
        const existing = new Set(currentKeys().map((key) => key.id))
        const existingRefs = new Set(currentKeys().map((key) => key.credential))
        const imported = []
        const skipped = []
        const rejected = []
        for (const candidate of candidates) {
          // The pool's own provider row points at the edge token; adopting it would make the
          // token deletable as a "key" and withdraw the row.
          if (candidate.id === PROVIDER.replace(/^ustc-/, '')) { rejected.push({ id: candidate.id, reason: 'reserved-id' }); continue }
          // Only USTC key refs belong in the pool. A provider pointing at an unrelated secret
          // would have that secret sent to the USTC gateway as a Bearer token.
          if (!USTC_KEY_REF.test(candidate.credential)) {
            rejected.push({ id: candidate.id, reason: 'not-a-ustc-key' }); continue
          }
          if (existing.has(candidate.id) || existingRefs.has(candidate.credential)) { skipped.push(candidate.id); continue }
          imported.push(candidate)
        }
        if (imported.length === 0) {
          json(response, { ok: true, imported: [], skipped, rejected, keys: currentKeys() })
          return
        }
        const saved = await persistKeys((base) => base.concat(imported.map((key) => ({
          id: key.id,
          label: key.label,
          credential: key.credential,
        }))))
        if (!saved.ok) { json(response, { ok: false, reason: 'persist-failed: ' + (saved.reason || 'unknown') }); return }
        pool.configure(saved.next ?? currentKeys())
        note({ kind: 'keys-imported', count: imported.length, skipped: skipped.length })
        json(response, { ok: true, imported: imported.map((key) => key.id), skipped, rejected, keys: currentKeys() })
      })
    },
  }), 'dsh-ustc-provider-manager: import route')

  if (edgeActive) ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/v1/chat/completions',
    handler: async (request, response) => {
      if (request.method !== 'POST') { response.writeHead(405); response.end(); return }
      const reason = guardRequest(request, { write: false })
      if (reason !== null) { rejectGuard(response, reason); return }
      // Compare against the value this instance settled on: syncEdgeRow mints one at boot
      // when the user has not configured any, so a hardcoded config check would reject every
      // request in the common case.
      const auth = typeof request.headers.authorization === 'string' ? request.headers.authorization : ''
      const presented = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      const accepted = await acceptEdgeToken(presented)
      if (accepted !== true) {
        json(response, { error: { message: accepted === 'unsettled' ? 'edge token not ready' : 'invalid edge token' } }, accepted === 'unsettled' ? 503 : 401)
        return
      }
      const body = await readBody(request)
      if (body === null) { json(response, { error: { message: 'invalid body' } }, 400); return }
      if (body && body.__tooLarge === true) {
        json(response, { error: { message: 'request body exceeds ' + maxBodyBytes + ' bytes' } }, 413)
        return
      }
      // Capture the shape BEFORE validation: a body we reject is exactly the interesting one,
      // and validating first made "messages-required" impossible to diagnose.
      let captured = null
      if (config.debug === true) {
        try {
          // readBody() already parsed the JSON, so `body` is an object here; a string only
          // reaches this point from an older host or a test harness.
          const raw = typeof body === 'string' ? JSON.parse(body) : body
          captured = {
            at: Date.now(),
            bodyType: typeof body,
            keys: raw && typeof raw === 'object' ? Object.keys(raw).sort() : null,
            messages: Array.isArray(raw && raw.messages) ? raw.messages.length : null,
            roles: Array.isArray(raw && raw.messages) ? raw.messages.map((m) => (m && m.role) || '?').slice(0, 8) : null,
            hasInput: Boolean(raw && Object.prototype.hasOwnProperty.call(raw, 'input')),
            hasPrompt: Boolean(raw && Object.prototype.hasOwnProperty.call(raw, 'prompt')),
            stream: Boolean(raw && raw.stream === true),
          }
        } catch (error) {
          captured = { at: Date.now(), parse: 'failed', bodyType: typeof body, error: String(error && error.message || error).slice(0, 60) }
        }
        lastRawShape = captured
      }
      const parsed = requestFromBody(body)
      if (parsed.ok !== true) {
        if (captured !== null) captured.reason = parsed.reason
        // In debug mode name the fields we actually got: the caller's shape is the only thing
        // that explains a rejection, and it saves a round trip through /state.
        const detail = config.debug === true && captured !== null && Array.isArray(captured.keys)
          ? ' (got: ' + captured.keys.join(',') + ')'
          : ''
        json(response, { error: { message: parsed.reason + detail } }, 400)
        return
      }
      // Recover the conversation this request belongs to. `llm/stream` saw the session id a
      // moment ago; the fingerprint ties this HTTP body to that observation.
      const pendingSession = takePendingSession(requestFingerprint(parsed.options.model, parsed.options.messages))
      if (pendingSession !== null) parsed.options.sessionId = pendingSession
      if (config.debug === true) {
        lastRequest = {
          at: Date.now(),
          model: parsed.options.model,
          sessionId: pendingSession,
          maxTokens: parsed.options.maxTokens ?? null,
          reasoningEffort: parsed.options.reasoningEffort ?? null,
          reasoning: parsed.options.reasoning ?? null,
          tools: Array.isArray(parsed.options.tools) ? parsed.options.tools.length : 0,
          hasImage: Array.isArray(parsed.options.messages) && parsed.options.messages.some((m) => Array.isArray(m && m.content)
            && m.content.some((part) => part && (part.type === 'image' || part.type === 'image_url' || part.type === 'input_image'))),
          messageCount: Array.isArray(parsed.options.messages) ? parsed.options.messages.length : 0,
        }
      }
      const id = 'chatcmpl-' + Math.random().toString(36).slice(2, 12)
      const model = parsed.options.model
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' })
      // A client that hangs up must release its key slot immediately. Listening on the
      // request was wrong: Node fires IncomingMessage 'close' as soon as the body is read,
      // which is before this line, so the flag never flipped and the slot stayed taken for
      // the whole upstream lifetime (measured 3.1s here, up to the 300s idle timeout).
      let closed = false
      let finished = false
      const controller = new AbortController()
      const onClose = () => {
        if (finished) return
        closed = true
        try { controller.abort() } catch { /* already aborted */ }
      }
      try { response.on('close', onClose) } catch { /* no lifecycle */ }
      try {
        // The pool reports a broken or refused stream as a `finish` chunk with an error
        // reason, after the bytes it already delivered. Writing 'stop' regardless would turn
        // a truncated answer into a complete-looking one -- the caller would show half an
        // answer as if it were the whole thing.
        let finishKind = null
        let finishFailure = null
        for await (const chunk of streamImpl(Object.assign({}, parsed.options, { signal: controller.signal }))) {
          if (closed) break
          if (chunk && chunk.type === 'finish') {
            finishKind = chunk.reason && typeof chunk.reason.kind === 'string' ? chunk.reason.kind : null
            finishFailure = chunk.reason && chunk.reason.failure ? chunk.reason.failure : null
            continue
          }
          for (const out of chunksFromInternal(chunk, id, model)) response.write(sseFrame(out))
        }
        if (!closed) {
          if (finishKind === 'error' || finishKind === 'aborted') {
            const detail = finishFailure && finishFailure.message ? String(finishFailure.message) : finishKind
            response.write(sseFrame({ error: { message: detail, type: 'pool_error', code: finishFailure && finishFailure.code } }))
          } else {
            response.write(sseFrame(finalChunk(id, model, finishKind === null ? 'stop' : 'stop')))
          }
          response.write(SSE_DONE)
        }
      } catch (error) {
        if (!closed) {
          // Errors travel as an SSE frame: pi-ai is already streaming and cannot read a 500.
          response.write(sseFrame({ error: { message: String(error && error.message || error), type: 'pool_error' } }))
          response.write(SSE_DONE)
        }
      } finally {
        finished = true
        try { response.removeListener('close', onClose) } catch { /* no lifecycle */ }
        try { response.end() } catch { /* already gone */ }
      }
    },
  }), 'dsh-ustc-provider-manager: openai edge')

  ctx.effect(() => webServer().register({
    kind: 'exact',
    path: ROUTE + '/state',
    handler: (request, response) => {
      if (debugDenied(request, response)) return
      json(response, {
      provider: PROVIDER,
      // A baseURL may carry credentials in its userinfo; the state endpoint is read by the
      // settings panel and by anything that can reach it, so it gets the same treatment as
      // the diagnostics view below.
      baseURL: String(baseURL).replace(/\/\/[^/@]*@/, '//<redacted>@'),
      keys: pool.state(),
      fuse: {
        failures: fuse.failures,
        threshold: fuse.threshold,
        trippedAt: fuse.trippedAt,
        // During a half-open probe the pool still rejects everyone else, so the UI
        // must not claim "healthy" just because the cooldown elapsed.
        blocked: fuseBlocked() || fuse.probeAt !== 0,
        probing: fuse.probeAt !== 0,
        stage: fuseStage(),
        retryAfterMs: fuseBlocked() ? Math.max(0, (fuse.trippedAt + fuse.cooldownMs) - Date.now()) : 0,
        lastCode: fuse.lastCode ?? null,
      },
      admission: pool.lastAdmission ?? null,
      migration: pool.lastMigration == null ? null : {
        from: pool.lastMigration.from ?? null,
        to: pool.lastMigration.to ?? null,
        reason: pool.lastMigration.reason ?? null,
        ttwMs: Number.isFinite(pool.lastMigration.ttwMs) ? pool.lastMigration.ttwMs : null,
        // The key we LEFT: these are why the migration happened.
        ratio: Number.isFinite(pool.lastMigration.ratio) ? pool.lastMigration.ratio : null,
        // The key we moved TO, kept separate so the record is not misread.
        toTtwMs: Number.isFinite(pool.lastMigration.toTtwMs) ? pool.lastMigration.toTtwMs : null,
        toRatio: Number.isFinite(pool.lastMigration.toRatio) ? pool.lastMigration.toRatio : null,
        at: pool.lastMigration.at,
      },
      stickySize: pool.sticky.size,
      // Which key each conversation is bound to. The card marks the focused conversation's key,
      // and the only way a client plugin can know that conversation is its own session id.
      // Capped: the table can hold every conversation ever seen.
      bindings: (() => {
        const out = {}
        let taken = 0
        for (const [session, key] of pool.sticky) {
          if (taken >= 200) break
          out[session] = key
          taken += 1
        }
        return out
      })(),
      upstream: { cap: maxUpstreamRequests, active: upstreamActive, waiting: upstreamWaiters.length },
      lastServed: lastServed === null ? null : Object.assign({}, lastServed),
      ...(config.debug === true && lastRawShape !== null ? { lastRawShape } : {}),
      // Scrub on the way out: the stored reason comes from a thrown fetch/JSON error, which
      // can embed a URL. The log path already scrubs; this closes the field-level gap.
      budgetPoll: budgetPollState === null ? null : Object.assign({}, budgetPollState, {
        reason: typeof budgetPollState.reason === 'string' ? scrub(budgetPollState.reason) : budgetPollState.reason,
      }),
      // Debug-only: the shape of the last request the caller actually sent, so "the field is
      // configured" can be checked against "the field reaches the wire".
      ...(config.debug === true && lastRequest !== null ? { lastRequest } : {}),
      // Which code is actually running: a deployment check cannot otherwise tell a stale
      // copy from the one just built.
      version: VERSION,
      // Secrets nobody references: visible so they can be cleaned up, never silent.
      orphans: [...orphanRefs],
      log: log.slice(-40).map((entry) => {
        if (entry === null || typeof entry !== 'object') return entry
        const safe = Object.assign({}, entry, { message: typeof entry.message === 'string' ? scrub(entry.message) : entry.message })
        delete safe.scope
        delete safe.purpose
        return safe
      }),
      })
    },
  }), 'dsh-ustc-provider-manager: state route')
}

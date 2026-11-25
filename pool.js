/**
 * Key pool admission control for the USTC provider manager.
 *
 * The pool answers one question, synchronously: "which key should carry the next
 * request?" Every decision is taken and recorded in the same tick, so two agents
 * that ask at the same instant cannot both be handed the same free key -- the
 * caller's race is removed by construction rather than by retrying.
 *
 * Time is injected so the tests can move it without sleeping.
 */

/** Shorter windows recover sooner, so a wall there is cheaper to wait out. */
const WINDOW_ORDER = { '3h': 0, '12h': 1, '24h': 2 }

export const DEFAULT_LIMITS = {
  /** Requests a single key may carry at once. */
  concurrency: 8,
  /** Requests per rolling minute, per key. */
  rpm: 60,
  /** A key is skipped once any window reaches this used fraction. */
  wallFraction: 0.9,
  /** How long a key rests after the provider answers 429. */
  cooldownMs: 60_000,
  /** Rolling window for the rpm counter. */
  rpmWindowMs: 60_000,
  /** Repeat failures of a key that is not key-scoped before it is rested. */
  strikeThreshold: 3,
  /** First rest applied when a key keeps failing; escalates up to 5 minutes. */
  strikeCooldownMs: 60_000,
  /** A key enters the migration window when its projected time-to-wall is shorter. */
  lookaheadMs: 90_000,
  /** Weight of each new burn-rate sample in the exponential average. */
  burnRateSmoothing: 0.4,
  /** A budget observation older than this is treated as unknown, not as zero usage. */
  budgetFreshMs: 120_000,
}
/**
 * Milliseconds left on a key's rest, or 0 when it is over.
 *
 * A rest is stored as an absolute instant, so a backwards clock makes it look arbitrarily
 * far away. Comparing against the moment it began detects that: if "now" is before that,
 * the clock moved and the rest is over. A rest beyond any sane window is an artifact too.
 */
export function cooldownRemaining(key, now) {
  if (key === null || key === undefined || key.cooldownUntil === null) return 0
  if (!Number.isFinite(key.cooldownUntil)) return 0
  const setAt = Number.isFinite(key.cooldownSetAt) ? key.cooldownSetAt : null
  if (setAt !== null && now < setAt) return 0
  const remaining = key.cooldownUntil - now
  if (!(remaining > 0)) return 0
  if (remaining > 6 * 3600_000) return 0
  return remaining
}


/**
 * Hard blocks are facts the pool may not override: the key cannot serve a request
 * at all right now (disabled, resting, saturated, rate-limited).
 */
export function hardBlock(key, limits, now) {
  if (!key.enabled) return 'disabled'
  // The provider itself said this key is blocked; its window ratios may still look fine.
  if (key.platformBlocked === true) return 'blocked'
  // A cooldown is an absolute instant, so a backwards clock can stretch it arbitrarily.
  // Compare against the moment it was set: if "now" is before that, the clock moved and
  // the rest is over. A rest longer than any sane window is also a clock artifact — but
  // it must only stop the cooling check, not the busy/rpm checks below.
  if (cooldownRemaining(key, now) > 0) return 'cooling'
  if (key.inflight >= (key.concurrency ?? limits.concurrency)) return 'busy'
  // A clock rollback leaves timestamps in the future; they must not keep the key
  // rate-limited until the clock catches up. The rule lives in recentHits().
  if (recentHits(key, now, limits.rpmWindowMs) >= (key.rpm ?? limits.rpm)) return 'rpm'
  return null
}

/**
 * Soft blocks are policy preferences: the key still answers, but spending it now
 * would shorten its runway. They only apply while a better key exists, because
 * refusing every key at once would throw away the last of the budget.
 */
export function softBlock(key, limits, now = Date.now()) {
  // Every window is checked; the label names the wall that is actually in play so
  // logs and the UI can say 3h/12h/24h instead of a generic "wall". Only fresh
  // observations count: after a reset or a stalled poll an old ratio is not a wall.
  const fresh = (budget) => {
    if (!budget) return false
    const observedAtOk = Number.isFinite(budget.observedAt) && now - budget.observedAt <= limits.budgetFreshMs
    if (observedAtOk) return true
    // A stalled quota feed is not evidence that the wall expired: keep honouring a
    // window whose resetAt is still in the future, or a 95% key would be picked again.
    if (typeof budget.resetAt === 'string') {
      const resetMs = Date.parse(budget.resetAt)
      return Number.isFinite(resetMs) && resetMs > now
    }
    return false
  }
  let bindingId = null
  let bindingRatio = -1
  for (const id of Object.keys(key.budgets ?? {})) {
    const budget = key.budgets[id]
    // "more than 90%" is the rule: exactly at the threshold is still usable.
    if (fresh(budget) && typeof budget.ratio === 'number' && budget.ratio > limits.wallFraction
      && budget.ratio > bindingRatio) {
      bindingRatio = budget.ratio
      bindingId = id
    }
  }
  if (bindingId !== null) return 'wall:' + bindingId
  let worst = null
  for (const id of Object.keys(key.budgets ?? {})) {
    const budget = key.budgets[id]
    if (!fresh(budget) || budget.ttwMs === null || !Number.isFinite(budget.ttwMs)) continue
    if (worst === null || budget.ttwMs < worst.ttwMs) worst = { id, ttwMs: budget.ttwMs }
  }
  if (worst !== null && worst.ttwMs <= (key.lookaheadMs ?? limits.lookaheadMs)) return 'near-wall:' + worst.id
  return null
}

/** Recovery cost of this key: the longest window that is already walled decides it. */
export function wallSeverity(key, limits, now = Date.now()) {
  let severity = null
  for (const id of Object.keys(key.budgets ?? {})) {
    const budget = key.budgets[id]
    // A stalled quota feed is not proof the wall expired: a window whose resetAt has not
    // passed still counts, so a degraded pick still prefers the shortest wall.
    if (!budget || !budgetStillApplies(budget, limits, now)) continue
    if (typeof budget.ratio !== 'number' || budget.ratio <= limits.wallFraction) continue
    const value = WINDOW_ORDER[id] ?? 9
    if (severity === null || value > severity) severity = value
  }
  return severity
}

function budgetStillApplies(budget, limits, now) {
  if (Number.isFinite(budget.observedAt) && now - budget.observedAt <= limits.budgetFreshMs) return true
  if (typeof budget.resetAt === 'string') {
    const resetMs = Date.parse(budget.resetAt)
    return Number.isFinite(resetMs) && resetMs > now
  }
  return false
}

/** How much the pool trusts this key's quota picture. */
export function budgetFreshness(key, limits, now) {
  if (!Number.isFinite(key.budgetAt)) return 'unknown'
  const age = now - key.budgetAt
  // A negative age means the clock moved backwards; the sample cannot be called fresh.
  if (!(age >= 0) || age > limits.budgetFreshMs) return 'stale'
  return 'fresh'
}

/** Unchanged public predicate: a key that is "fine to use", ignoring the fallback tier. */
export function eligibility(key, limits, now) {
  return hardBlock(key, limits, now) ?? softBlock(key, limits, now)
}

/**
 * Recent request timestamps for one key.
 *
 * A timestamp in the future (clock rollback) is NOT a recent request: counting it would
 * make the key look rate-limited until the wall clock catches up. This rule drifted
 * twice while it was copied into three places, so it lives here and is imported.
 */
export function recentHits(key, now, windowMs) {
  if (!Array.isArray(key.rpmHits)) return 0
  return key.rpmHits.filter((at) => at <= now && now - at < windowMs).length
}

/** Absolute remaining budget, used to rank keys once every key is past the wall. */
function remainingBudget(key) {
  // Compare fractions of each window's own limit, not raw units: a 3h window (limit 30)
  // and a 24h window (limit 100) are not on the same scale.
  let best = null
  for (const id of Object.keys(key.budgets ?? {})) {
    const budget = key.budgets[id]
    if (!budget || !Number.isFinite(budget.limit) || budget.limit <= 0 || !Number.isFinite(budget.used)) continue
    const fraction = Math.max(0, Math.min(1, (budget.limit - budget.used) / budget.limit))
    if (best === null || fraction < best) best = fraction
  }
  return best
}

/** A per-key cap must be a finite positive integer; 0 or Infinity would brick the key. */
/** One place for the bounds, so the first start and a hot reload agree. */
function validateLimit(name, value, fallback) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  if (name === 'wallFraction') return number > 0 && number <= 1 ? number : fallback
  return number > 0 ? number : fallback
}

function readCap(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : null
}

function makeKey(definition) {
  return {
    id: definition.id,
    label: definition.label ?? definition.id,
    provider: definition.provider ?? null,
    credential: definition.credential ?? null,
    enabled: definition.enabled !== false,
    weight: typeof definition.weight === 'number' && definition.weight > 0 ? definition.weight : 1,
    concurrency: readCap(definition.concurrency),
    rpm: readCap(definition.rpm),
    windows: {},
    budgets: {},
    budgetAt: null,
    ttwMs: null,
    burnRate: null,
    lookaheadMs: null,
    cooldownUntil: null,
    // When the current rest started. A backwards clock is detected against this.
    cooldownSetAt: null,
    strikes: 0,
    platformBlocked: false,
    inflight: 0,
    rpmHits: [],
    served: 0,
    lastServedAt: 0,
    lastError: null,
  }
}

/**
 * Least-loaded first: in-flight count, then how recently the key served a
 * request, then the configured weight. Everything is synchronous.
 */
export class KeyPool {
  constructor(keys = [], limits = {}) {
    // Spreading a caller's explicit undefined would erase the default, and a missing
    // wallFraction silently disables the quota-wall rule.
    const defined = {}
    for (const [key, value] of Object.entries(limits)) {
      if (value !== undefined) defined[key] = value
    }
    this.limits = { ...DEFAULT_LIMITS, ...defined }
    // A fraction outside (0, 1] would disable the wall rule or wall everything.
    if (!(this.limits.wallFraction > 0 && this.limits.wallFraction <= 1)) {
      this.limits.wallFraction = DEFAULT_LIMITS.wallFraction
    }
    if (!(this.limits.budgetFreshMs > 0)) this.limits.budgetFreshMs = DEFAULT_LIMITS.budgetFreshMs
    if (!(this.limits.lookaheadMs >= 0)) this.limits.lookaheadMs = DEFAULT_LIMITS.lookaheadMs
    const seen = new Set()
    this.keys = keys
      .filter((definition) => {
        if (definition === null || typeof definition !== 'object') return false
        const id = String(definition.id ?? '')
        if (id === '' || seen.has(id)) return false
        seen.add(id)
        return true
      })
      .map(makeKey)
    /** conversation identity -> key id, so a conversation keeps one key while it lives. */
    this.sticky = new Map()
    this.stickyLimit = limits.stickyLimit ?? 512
  }
  /** Keys the quota provider reports as blocked, independent of their window ratios. */
  /**
   * Apply platform-block verdicts.
   *
   * A plain set/array is treated as the complete verdict (every unlisted key unblocked).
   * An object map is a partial update: only the listed keys change, so a key whose own
   * row failed keeps whatever verdict it already had.
   */
  setBlocked(ids) {
    if (ids !== null && typeof ids === 'object' && !Array.isArray(ids) && !(ids instanceof Set)) {
      for (const key of this.keys) {
        const verdict = ids[key.id]
        if (typeof verdict === 'boolean') key.platformBlocked = verdict
      }
      return this
    }
    const next = ids instanceof Set ? ids : new Set(Array.isArray(ids) ? ids : [])
    for (const key of this.keys) key.platformBlocked = next.has(key.id)
    return this
  }

  /** Replace the limits; omitted fields fall back to the defaults. */
  setLimits(limits) {
    const merged = {}
    for (const [name, value] of Object.entries(DEFAULT_LIMITS)) {
      const override = limits && limits[name]
      merged[name] = validateLimit(name, override, value)
    }
    this.limits = merged
    return this.limits
  }


  /** Replace the key list, keeping live counters for keys that survive. */
  configure(definitions) {
    const seen = new Set()
    const keys = (Array.isArray(definitions) ? definitions : []).filter((definition) => {
      if (definition === null || typeof definition !== 'object') return false
      const id = String(definition.id ?? '')
      if (id === '' || seen.has(id)) return false
      seen.add(id)
      return true
    })
    const previous = new Map(this.keys.map((key) => [key.id, key]))
    this.keys = keys.map((definition) => {
      const kept = previous.get(definition.id)
      if (kept === undefined) return makeKey(definition)
      return Object.assign(kept, {
        label: definition.label ?? kept.label,
        provider: definition.provider ?? kept.provider,
        // 'in' keeps "not supplied" distinct from an explicit null, so rotating a key
        // to no credential actually clears it and a manual disable survives a reload.
        credential: 'credential' in definition ? definition.credential ?? null : kept.credential,
        enabled: 'enabled' in definition ? definition.enabled !== false : kept.enabled,
        weight: typeof definition.weight === 'number' && definition.weight > 0 ? definition.weight : 1,
        concurrency: readCap(definition.concurrency),
        rpm: readCap(definition.rpm),
      })
    })
    for (const id of [...this.sticky.values()]) {
      if (!this.keys.some((key) => key.id === id)) {
        for (const [scope, keyId] of this.sticky) if (keyId === id) this.sticky.delete(scope)
      }
    }
  }

  /**
   * Feed one quota observation per key/window and project the time to the wall.
   * `used` must be the absolute amount already spent in that window; the delta
   * against the previous sample becomes the burn rate.
   */
  updateBudgets(observations, now = Date.now()) {
    for (const key of this.keys) {
      const incoming = observations?.[key.id]
      if (!incoming) continue
      let worstTtw = null
      let worstRate = null
      let validCount = 0
      let lastSampleFrozen = null
      for (const windowId of Object.keys(incoming)) {
        const sample = incoming[windowId]
        if (!sample || !Number.isFinite(sample.used) || !Number.isFinite(sample.limit) || sample.limit <= 0) continue
        const previous = key.budgets[windowId]
        // Frozen means "the provider could not refresh": trust the value for the wall,
        // but do not pretend it is a new measurement.
        const frozen = sample.frozen === true
        // A cached/stale replay carries the same "used" it had minutes ago. Treating it
        // as a fresh sample decays the burn rate and inflates the projection, so it is
        // skipped entirely and freshness ages out on its own.
        if (sample.stale === true) {
          // A replay proves nothing new, but it does prove the window still exists. Keep
          // the last known ratio and refresh its receive time so a long cache period
          // cannot delete a wall the provider is still reporting.
          if (previous !== undefined) previous.reportedAt = now
          continue
        }
        const resetAtMs = typeof sample.resetAt === 'string' ? Date.parse(sample.resetAt) : Number.NaN
        const resetByState = sample.state === 'resetting' || (Number.isFinite(resetAtMs) && resetAtMs <= now)
        const reset = resetByState
          || (previous !== undefined && Number.isFinite(previous.used) && sample.used < previous.used)
        const dt = previous !== undefined && Number.isFinite(previous.observedAt)
          ? now - previous.observedAt
          : 0
        // A negative dt means the clock moved backwards. Treating it as sub-second noise
        // dropped every sample for as long as the drift lasted, so the wall stopped
        // updating exactly when the clock was wrong.
        const clockRolledBack = dt < 0
        // Sub-second spacing is noise (a manual refresh in the same tick): skip the
        // sample without touching observedAt, or the projection would freeze forever.
        if (!reset && !clockRolledBack && previous !== undefined && dt < 1000) continue
        // A backwards clock cannot measure a rate: keep the previous one and update only
        // the value, or the projection would claim the quota burns in milliseconds.
        const measuredDt = clockRolledBack ? null : dt
        lastSampleFrozen = frozen
        const budgetEntry = {
          used: sample.used,
          limit: sample.limit,
          ratio: sample.used / sample.limit,
          // A frozen sample keeps the previous timestamp: the value is valid but it is
          // not new evidence, so the projection must not treat it as one.
          observedAt: frozen && previous !== undefined && Number.isFinite(previous.observedAt) ? previous.observedAt : now,
          resetAt: sample.resetAt ?? null,
          reportedAt: now,
          ttwMs: null,
        }
        key.budgets[windowId] = budgetEntry
        validCount += 1
        // A backwards clock cannot measure a rate: fall back to the previous one instead of
        // dividing by a clamped dt (which produced a burn rate that emptied the wall in
        // milliseconds). measuredDt is null exactly when the clock moved back.
        const rate = reset || frozen || measuredDt === null || previous === undefined || !Number.isFinite(previous.used)
          ? null
          : Math.max(0, (sample.used - previous.used) / Math.max(1, measuredDt))
        const smoothed = reset
          ? null
          : frozen
            ? (previous !== undefined && Number.isFinite(previous.rate) ? previous.rate : null)
          : rate === null
            ? (previous !== undefined && Number.isFinite(previous.rate) ? previous.rate : null)
          : (previous !== undefined && Number.isFinite(previous.rate)
            ? previous.rate * (1 - this.limits.burnRateSmoothing) + rate * this.limits.burnRateSmoothing
            : rate)
        budgetEntry.rate = smoothed
        if (smoothed !== null && smoothed > 0) {
          const remaining = Math.max(0, sample.limit - sample.used)
          // rate is spend per millisecond, so the quotient is milliseconds.
          const ttw = remaining / smoothed
          budgetEntry.ttwMs = ttw
          if (worstTtw === null || ttw < worstTtw) {
            worstTtw = ttw
            worstRate = smoothed
          }
        }
      }
      // A frozen sample is the last known value, not fresh evidence: advancing budgetAt
      // on it reports "fresh" while the poll itself failed.
      if (validCount > 0 && lastSampleFrozen !== true) key.budgetAt = now
      // A window id the provider no longer reports must not live forever in state():
      // bound the history to a few freshness periods.
      for (const id of Object.keys(key.budgets)) {
        const entry = key.budgets[id]
        // Age on the last time the provider MENTIONED the window (even as a replay), not
        // on the last fresh sample: dropping it would erase a wall that is still real.
        const lastSeen = Number.isFinite(entry && entry.reportedAt) ? entry.reportedAt : (entry && entry.observedAt)
        if (!entry || !Number.isFinite(lastSeen) || now - lastSeen > this.limits.budgetFreshMs * 5) {
          // A window that has not reset yet stays: its resetAt is still in the future.
          const resetMs = typeof entry?.resetAt === 'string' ? Date.parse(entry.resetAt) : Number.NaN
          if (Number.isFinite(resetMs) && resetMs > now) continue
          delete key.budgets[id]
        }
      }
      key.ttwMs = worstTtw
      key.burnRate = worstRate
      let binding = null
      for (const windowId of Object.keys(key.budgets)) {
        const budget = key.budgets[windowId]
        const severity = WINDOW_ORDER[windowId] ?? 9
        if (binding === null
          || budget.ratio > binding.ratio + 1e-9
          || (Math.abs(budget.ratio - binding.ratio) < 1e-9 && severity < binding.severity)) {
          binding = { id: windowId, ratio: budget.ratio, severity, resetAt: budget.resetAt ?? null, ttwMs: budget.ttwMs ?? null }
        }
      }
      key.binding = binding
      key.windows = Object.fromEntries(Object.entries(key.budgets).map(([id, entry]) => [id, { ratio: entry.ratio, ttwMs: entry.ttwMs }]))
      key.ratio = Math.max(0, ...Object.values(key.budgets).map((entry) => entry.ratio))
    }
  }

  /**
   * Pick a key for a request. Returns null when nothing is eligible -- the caller
   * must decide whether to wait, fail over to a direct provider, or retry later.
   */
  admit(now = Date.now(), scope = null, exclude = null) {
    const hardOk = this.keys.filter((key) => hardBlock(key, this.limits, now) === null
      && !(exclude !== null && exclude.has(key.id)))
    if (hardOk.length === 0) {
      this.lastAdmission = { key: null, degraded: false, reason: 'none-usable', at: now }
      return null
    }

    // Three tiers: 0 fresh and below every wall, 1 usable but the budget picture is
    // unknown/stale, 2 over (or about to hit) a wall. A key is never dropped for a
    // soft reason while a hard-eligible one exists -- that is what wasted the tail.
    const categoryOf = (key) => (softBlock(key, this.limits, now) !== null ? 2 : 0)
    // Freshness ranks a key *within* a tier instead of demoting it: an unknown/stale
    // quota figure must not sideline a key whose daily budget will expire unused.
    const freshnessRank = (key) => (budgetFreshness(key, this.limits, now) === 'fresh' ? 0 : 1)
    const best = Math.min(...hardOk.map(categoryOf))
    const tier = hardOk.filter((key) => categoryOf(key) === best)
    const degraded = best === 2

    if (scope !== null) {
      const bound = this.sticky.get(scope)
      if (bound !== undefined) {
        const boundKey = this.keys.find((candidate) => candidate.id === bound)
        const excluded = exclude !== null && exclude.has(bound)
        if (excluded) {
          // The caller already failed this key in the current request; fall through to
          // the ranking so another key gets a chance, but keep the binding for later.
        } else if (boundKey === undefined) {
          this.sticky.delete(scope)
          this.lastMigration = { scope, from: bound, reason: 'key-gone', at: now }
        } else {
          const blocked = hardBlock(boundKey, this.limits, now)
          const category = blocked === null ? categoryOf(boundKey) : null
          if (blocked === null && category === best) {
            // Refresh insertion order so an active conversation outlives idle ones.
            this.sticky.delete(scope)
            this.sticky.set(scope, bound)
            this.record(boundKey, now)
            this.lastAdmission = { key: boundKey.id, degraded, reason: degraded ? 'all-wall' : null, tier: best, at: now }
            return boundKey
          }
          if (blocked === 'busy' || blocked === 'rpm' || blocked === 'cooling') {
            // Temporary saturation: borrow another key for this request but keep the
            // binding, so the conversation returns to its cache-warm key afterwards.
            const borrowPool = tier.length > 0 ? tier : hardOk
            const borrowed = borrowPool
              .slice()
              .sort((left, right) => {
                const byLoad = (left.inflight + 1) / left.weight - (right.inflight + 1) / right.weight
                if (Math.abs(byLoad) > 1e-9) return byLoad
                // Rotation: without it every sequential borrow lands on the same spare
                // key and the rest of the pool never gets used.
                const byServed = (left.lastServedAt ?? 0) - (right.lastServedAt ?? 0)
                if (byServed !== 0) return byServed
                return freshnessRank(left) - freshnessRank(right)
              })[0]
            if (borrowed !== undefined) {
              this.record(borrowed, now)
              this.lastAdmission = { key: borrowed.id, borrowedFrom: bound, degraded, reason: 'borrow:' + blocked, tier: best, at: now }
              return borrowed
            }
          } else if (blocked === null) {
            this.sticky.delete(scope)
            this.lastMigration = {
              scope,
              from: bound,
              to: null,
              reason: category > best ? (degraded ? 'hard-tier' : 'better-tier') : 'same-tier',
              ttwMs: Number.isFinite(boundKey.ttwMs) ? boundKey.ttwMs : null,
              ratio: Number.isFinite(boundKey.ratio) ? boundKey.ratio : null,
              at: now,
            }
          } else {
            this.sticky.delete(scope)
            this.lastMigration = {
              scope,
              from: bound,
              to: null,
              reason: 'hard-blocked:' + blocked,
              ttwMs: Number.isFinite(boundKey.ttwMs) ? boundKey.ttwMs : null,
              ratio: Number.isFinite(boundKey.ratio) ? boundKey.ratio : null,
              at: now,
            }
          }
        }
      }
    }

    const load = (key) => (key.inflight + 1) / key.weight
    const ranked = tier.slice().sort((left, right) => {
      if (degraded) {
        // Prefer the wall that recovers soonest (3h before 12h before 24h), then
        // spread, then spend the key that still has the most room.
        const severity = (key) => wallSeverity(key, this.limits, now) ?? 9
        const bySeverity = severity(left) - severity(right)
        if (bySeverity !== 0) return bySeverity
      }
      const byLoad = load(left) - load(right)
      if (Math.abs(byLoad) > 1e-9) return byLoad
      const byFreshness = freshnessRank(left) - freshnessRank(right)
      if (byFreshness !== 0) return byFreshness
      if (degraded) {
        const byRoom = (remainingBudget(right) ?? 0) - (remainingBudget(left) ?? 0)
        if (Math.abs(byRoom) > 1e-9) return byRoom
      }
      if (left.lastServedAt !== right.lastServedAt) return left.lastServedAt - right.lastServedAt
      return 0
    })
    const chosen = ranked[0]
    // The binding was released before a pick existed; record where it actually landed.
    if (this.lastMigration != null && this.lastMigration.scope === scope && this.lastMigration.to === null
      && this.lastMigration.at === now) {
      this.lastMigration.to = chosen.id
      // ratio/ttwMs describe the key we LEFT (why we moved). The destination gets its own
      // fields, or the record reads as if we migrated away from a nearly empty key.
      this.lastMigration.toTtwMs = Number.isFinite(chosen.ttwMs) ? chosen.ttwMs : null
      this.lastMigration.toRatio = Number.isFinite(chosen.ratio) ? chosen.ratio : null
    }
    this.record(chosen, now)
    // A borrowed key only becomes the conversation's key after it actually succeeds
    // (promote), so a failed retry cannot drag the sticky binding onto a bad key.
    if (scope !== null && !this.sticky.has(scope)) this.bind(scope, chosen.id)
    this.lastAdmission = { key: chosen.id, degraded, reason: degraded ? 'all-wall' : null, tier: best, at: now }
    return chosen
  }

  record(key, now) {
    key.inflight += 1
    key.served += 1
    key.lastServedAt = now
    const cutoff = now - this.limits.rpmWindowMs
    // The cap must exceed the configured rpm, or the window can never reach it and the
    // local rate limit silently stops working.
    const keep = Math.max((key.rpm ?? this.limits.rpm) * 2, 512)
    key.rpmHits = key.rpmHits.filter((at) => at <= now && at > cutoff)
    key.rpmHits.push(now)
    if (key.rpmHits.length > keep) key.rpmHits.splice(0, key.rpmHits.length - keep)
  }

  /**
   * Adopt a key only when the conversation has no binding yet.
   *
   * A borrow or a transient-failure retry must not steal the binding: the original key
   * is still healthy and warm, and moving the conversation there would throw away its
   * prompt cache. Only a conversation whose binding was released (key-scoped failure)
   * or never existed claims the key that actually served it.
   */
  claim(scope, keyId) {
    if (scope === null || keyId === null || keyId === undefined) return
    if (this.sticky.has(scope)) return
    this.promote(scope, keyId)
  }

  /** Make this key the conversation's key after it served a request successfully. */
  promote(scope, keyId) {
    if (scope === null || keyId === null || keyId === undefined) return
    if (!this.keys.some((key) => key.id === keyId)) return
    this.bind(scope, keyId)
  }

  bind(scope, keyId) {
    if (this.sticky.size >= this.stickyLimit && !this.sticky.has(scope)) {
      const oldest = this.sticky.keys().next()
      if (!oldest.done) this.sticky.delete(oldest.value)
    }
    this.sticky.set(scope, keyId)
  }

  unbind(scope) {
    this.sticky.delete(scope)
  }

  /** Record why this key failed recently, so an operator can see which one is sick. */
  noteKeyError(keyId, info) {
    const key = this.keys.find((candidate) => candidate.id === keyId)
    if (key !== undefined) key.lastError = info
  }

  /** The key just served a request; the previous error is no longer current. */
  clearKeyError(keyId) {
    const key = this.keys.find((candidate) => candidate.id === keyId)
    if (key === undefined) return
    key.strikes = 0
    // While a cooldown is still running, keep its reason: a concurrent success must not
    // make the operator guess why the key is resting.
    if (Number.isFinite(key.cooldownUntil) && key.cooldownUntil > Date.now()) return
    key.lastError = null
  }

  /**
   * Count a failure that is not key-scoped by itself (5xx, timeout, transport).
   * One blip must not rest a key, but a key that fails every single time would
   * otherwise stay the first pick forever and burn a round trip per request.
   */
  strike(keyId, now = Date.now(), info = null) {
    const key = this.keys.find((candidate) => candidate.id === keyId)
    if (key === undefined) return 0
    key.strikes += 1
    if (info !== null) key.lastError = info
    const threshold = this.limits.strikeThreshold
    if (key.strikes >= threshold) {
      const steps = Math.min(Math.floor(key.strikes / threshold) - 1, 4)
      const rest = Math.min(this.limits.strikeCooldownMs * (steps + 1), 5 * 60_000)
      const until = now + rest
      if (!Number.isFinite(key.cooldownUntil) || until > key.cooldownUntil) {
        key.cooldownUntil = until
        key.cooldownSetAt = now
      }
    }
    return key.strikes
  }

  /** The request finished; the key is free again. */
  release(keyId) {
    const key = this.keys.find((candidate) => candidate.id === keyId)
    if (key !== undefined && key.inflight > 0) key.inflight -= 1
  }

  /** Provider said 429: rest the key and drop the conversation's stickiness for it. */
  onRateLimited(keyId, now = Date.now(), cooldownMs = this.limits.cooldownMs, status = null) {
    const key = this.keys.find((candidate) => candidate.id === keyId)
    if (key === undefined) return
    const until = now + cooldownMs
    // A 429 must not shorten a longer rest that a strike already earned.
    // A rolled-back clock leaves the old instant in the future; a fresh rest must replace
    // it instead of being skipped for being "shorter".
    const rolledBack = Number.isFinite(key.cooldownSetAt) && now < key.cooldownSetAt
    if (rolledBack || !(Number.isFinite(key.cooldownUntil) && key.cooldownUntil > until)) {
      key.cooldownUntil = until
      key.cooldownSetAt = now
    }
    // Merge: the reason recorded by the failing attempt must survive the cooldown.
    key.lastError = Object.assign({}, key.lastError ?? {}, { at: now, status, cooldownMs })
    for (const [scope, bound] of this.sticky) if (bound === keyId) this.sticky.delete(scope)
  }

  /** Observable state, for the card, the settings page and the tests. */
  state(now = Date.now()) {
    return this.keys.map((key) => ({
      id: key.id,
      label: key.label,
      enabled: key.enabled,
      inflight: key.inflight,
      concurrency: key.concurrency ?? this.limits.concurrency,
      rpm: key.rpm ?? this.limits.rpm,
      served: key.served,
      weight: key.weight,
      eligible: eligibility(key, this.limits, now),
      hardBlocked: hardBlock(key, this.limits, now),
      softBlocked: softBlock(key, this.limits, now),
      cooldownMs: key.cooldownUntil === null ? 0 : Math.max(0, key.cooldownUntil - now),
      windows: key.windows,
      ratio: key.ratio ?? 0,
      binding: key.binding ?? null,
      budgetFreshness: budgetFreshness(key, this.limits, now),
      wallSeverity: wallSeverity(key, this.limits, now),
      ttwMs: key.ttwMs,
      burnRate: key.burnRate,
      lastError: key.lastError,
    }))
  }
}

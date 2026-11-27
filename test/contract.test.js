import test from 'node:test'
import assert from 'node:assert/strict'
import { apply as applyRaw } from '../index.js'

// These suites exercise the adapter path; edge mode is the shipped default, so opt out here
// unless a test asks for edge mode explicitly.
const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })

// The runtime validates every adapter reply and throws LlmError on a shape it does not
// accept, so a passing boot does not prove the contract. These mirror the checks read
// out of app.asar (dsh-llm/lib/index.js: registerAdapter / listModels / normalizeModelInfo).

function stubContext(rows) {
  const routes = new Map(), adapters = new Map(), effects = [], credentials = new Map()
  const services = {
    webServer: { port: 12345, register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    credentials: {
      async resolve(ref) { return credentials.has(ref) ? { value: credentials.get(ref), source: 'test' } : undefined },
      async set(ref, v) { credentials.set(ref, v) },
      async unset(ref) { credentials.delete(ref) },
      async describe(ref) { return { configured: credentials.has(ref) } },
    },
    configEditor: {
      configuration() { return rows },
      async edit(entry, change) { entry.options.config = change(entry.options.config ?? {}) },
    },
    llm: { registerAdapter(ids, adapter) { for (const id of ids) adapters.set(id, adapter); return { replace() {} } } },
  }
  return { routes, adapters, credentials, llm: services.llm, webServer: services.webServer,
    credentials: services.credentials, configEditor: services.configEditor,
    get(n) { return services[n] }, effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); return d },
    on() {}, __exposePool: true, disposeAll() { for (const d of effects.splice(0)) { try { d() } catch {} } } }
}

const ROWS = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
  override: { providers: { 'ustc-api': { displayName: 'api', baseURL: 'https://api.test/', apiKeyEnv: 'USTC_API_API_KEY' } } } }]

test('the adapter passes the runtime validators', async () => {
  const ctx = stubContext(ROWS)
  ctx.credentials.set('USTC_API_API_KEY', 'sk-api')
  apply(ctx, { keys: [{ id: 'api', label: 'api', credential: 'USTC_API_API_KEY' }], managed: true })
  const adapter = ctx.adapters.get('ustc-lb')
  // registerAdapter: id is preserved and the name is non-empty.
  const info = adapter.providerInfo('ustc-lb')
  assert.equal(info.id, 'ustc-lb')
  assert.ok(typeof info.name === 'string' && info.name.length > 0)
  // providerRetryPolicy must be a flat resolved policy.
  const policy = adapter.providerRetryPolicy('ustc-lb')
  assert.equal(typeof policy.mode, 'string')
  assert.equal(typeof policy.maxRetries, 'number')
  assert.ok(Array.isArray(policy.retryableCodes))
  assert.equal(typeof policy.initialDelayMs, 'number')
  assert.equal(typeof policy.maxDelayMs, 'number')
  assert.equal(typeof policy.jitterRatio, 'number')
  // listModels: every entry names this provider, with id/name/description and a context.
  const models = await adapter.listModels('ustc-lb')
  assert.ok(models.length > 0)
  for (const model of models) {
    assert.equal(model.provider, 'ustc-lb')
    assert.ok(typeof model.id === 'string' && model.id.length > 0)
    assert.ok(typeof model.name === 'string' && model.name.length > 0)
    assert.notEqual(model.description, '')
    assert.ok(model.context && model.context.contextWindow > 0)
  }
  // resolveModel: the same shape, for an id the catalog has never heard of.
  for (const id of ['deepseek-flash', 'a-model-added-yesterday']) {
    const resolved = await adapter.resolveModel('ustc-lb', id)
    assert.equal(resolved.provider, 'ustc-lb')
    assert.equal(resolved.id, id)
  }
  // prepareCall: { model, stream(options) }.
  const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
  assert.equal(prepared.model.id, 'deepseek-flash')
  assert.equal(typeof prepared.stream, 'function')
  ctx.disposeAll()
})

test('the request envelope carries a stable session identity', async () => {
  const { apply: applyRaw2 } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw2(ctx, { edgeMode: false, ...config })
  const ctx = stubContext(ROWS)
  ctx.credentials.set('USTC_API_API_KEY', 'sk-api')
  apply(ctx, { keys: [{ id: 'api', label: 'api', credential: 'USTC_API_API_KEY' }], managed: true })
  const adapter = ctx.adapters.get('ustc-lb')
  const pool = ctx.__poolForTest
  // dsh-agent-loop passes sessionId on every turn; dsh-subagent uses a fresh child id.
  // Sticky, migration and subagent isolation all hang off that one field.
  const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
  assert.equal(typeof prepared.stream, 'function')
  const run = async (sessionId) => {
    const realFetch = globalThis.fetch
    globalThis.fetch = async (_url, init) => {
      const auth = String((init && init.headers && (init.headers.authorization || init.headers.Authorization)) || '')
      if (auth === '') return new Response('{"keys":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    try {
      for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId })) { /* drain */ }
    } finally {
      globalThis.fetch = realFetch
    }
  }
  await run('conversation-a')
  await run('conversation-b')
  assert.ok(pool.sticky.has('conversation-a'), 'each conversation must get its own binding')
  assert.ok(pool.sticky.has('conversation-b'))
  assert.notEqual(pool.sticky.get('conversation-a'), undefined)
  ctx.disposeAll()
})

test('the edge passes request parameters through untouched', async () => {
  // max_tokens and reasoning effort belong to the caller. The pool must forward them,
  // not reinterpret them per key, or a caller asking for a short answer gets a long one.
  const { requestFromBody } = await import('../endpoint.js')
  const parsed = requestFromBody({
    model: 'deepseek-flash',
    max_tokens: 256,
    reasoning_effort: 'high',
    temperature: 0.2,
    top_p: 0.9,
    tools: [{ type: 'function', function: { name: 'f' } }],
    tool_choice: 'auto',
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.options.maxTokens, 256)
  assert.equal(parsed.options.reasoningEffort, 'high')
  assert.equal(parsed.options.temperature, 0.2)
  assert.equal(parsed.options.topP, 0.9)
  assert.ok(Array.isArray(parsed.options.tools))
  assert.equal(parsed.options.toolChoice, 'auto')
})

test('the edge rejects a body it cannot serve', async () => {
  const { requestFromBody } = await import('../endpoint.js')
  assert.equal(requestFromBody(null).ok, false)
  assert.equal(requestFromBody({ messages: [] }).ok, false)
  assert.equal(requestFromBody({ model: 'm' }).reason, 'messages-required')
  assert.equal(requestFromBody({ messages: [{ role: 'user', content: 'x' }] }).reason, 'model-required')
})

test('the edge writes OpenAI-shaped chunks', async () => {
  const { chunksFromInternal, finalChunk, sseFrame, SSE_DONE } = await import('../endpoint.js')
  const text = chunksFromInternal({ type: 'text-delta', text: 'ok' }, 'id1', 'm1')
  assert.equal(text.length, 1)
  assert.equal(text[0].object, 'chat.completion.chunk')
  assert.equal(text[0].choices[0].delta.content, 'ok')
  assert.equal(text[0].choices[0].finish_reason, null)
  assert.equal(chunksFromInternal({ type: 'usage', total: 1 }, 'id1', 'm1').length, 0)
  const last = finalChunk('id1', 'm1', 'stop')
  assert.equal(last.choices[0].finish_reason, 'stop')
  assert.equal(last.choices[0].delta.content, undefined)
  assert.ok(sseFrame(last).startsWith('data: {'))
  assert.equal(SSE_DONE, 'data: [DONE]\n\n')
})

test('a wall is reported as quota exhaustion, a burst is not', async () => {
  // The branch that produced this answer was unreachable for two days: it sat inside
  // `lastError === null`, where its own condition is always false. Keeping the decision in
  // one exported function makes it testable without rebuilding a whole pool.
  const { exhaustionError } = await import('../index.js')
  assert.equal(exhaustionError(null, 10 * 60_000), null, 'nothing failed, so nothing is exhausted')
  assert.equal(exhaustionError({ code: 'TRANSPORT' }, 10 * 60_000), null, 'a transport fault is not a quota wall')
  assert.equal(exhaustionError({ code: 'AUTH' }, 10 * 60_000), null, 'an auth failure is not a quota wall')
  assert.equal(exhaustionError({ code: 'RATE_LIMIT' }, 60_000), null, 'a one-minute wait is a burst, not a wall')
  const wall = exhaustionError({ code: 'RATE_LIMIT', status: 429 }, 180 * 60_000)
  assert.ok(wall !== null, 'a three-hour wait must be reported as exhaustion')
  assert.equal(wall.code, 'QUOTA')
  assert.equal(wall.minutes, 180)
  assert.match(wall.message, /额度已用尽/, 'the message must name the quota: ' + wall.message)
  const quota = exhaustionError({ code: 'QUOTA' }, 6 * 60_000)
  assert.equal(quota && quota.code, 'QUOTA', 'an explicit QUOTA error past the threshold stays QUOTA')
})

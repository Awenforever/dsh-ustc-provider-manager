import test from 'node:test'
import assert from 'node:assert/strict'

// The zero-config path used to call an apply()-scoped helper from module scope, which
// threw ReferenceError and left the plugin with no routes and no adapter at all.
// Importing the module and running apply() is the only thing that catches that class.

function stubContext(configRows) {
  const routes = new Map()
  const adapters = new Map()
  const effects = []
  const credentials = new Map()
  const services = {
    webServer: {
      port: 12345,
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    credentials: {
      async resolve(ref) { return credentials.has(ref) ? { value: credentials.get(ref), source: 'test' } : undefined },
      async set(ref, value) { credentials.set(ref, value) },
      async unset(ref) { credentials.delete(ref) },
      async describe(ref) { return { configured: credentials.has(ref), source: 'test', writable: true, masked: '***' } },
    },
    configEditor: {
      configuration() { return configRows },
      async edit(entry, change) { entry.options.config = change(entry.options.config ?? {}) },
    },
    llm: {
      registerAdapter(providers, adapter) {
        for (const provider of providers) adapters.set(provider, adapter)
        return { replace() {} }
      },
    },
  }
  return {
    routes,
    adapters,
    credentials,
    // cordis puts injected services on the context itself; the plugin uses ctx.llm,
    // ctx.webServer and ctx.get('credentials').
    llm: services.llm,
    webServer: services.webServer,
    credentials: services.credentials,
    configEditor: services.configEditor,
    __exposePool: true,
    get(name) { return services[name] },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose); return dispose },
    // The plugin starts pollers; the test must stop them or node --test never exits.
    disposeAll() { for (const dispose of effects.splice(0)) { try { dispose() } catch { /* already gone */ } } },
    on() {},
    fiber: undefined,
  }
}

const PI_AI_ROWS = [{
  entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
  override: {
    providers: {
      'ustc-alice': { displayName: 'alice', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_ALICE_API_KEY' },
      'ustc-bob': { displayName: 'bob', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_BOB_API_KEY' },
    },
  },
}]

test('a zero-config start discovers the profile providers without throwing', async (t) => {
  const { apply } = await import('../index.js')
  const ctx = stubContext(PI_AI_ROWS)
  t.after(() => ctx.disposeAll())
  assert.doesNotThrow(() => apply(ctx, {}))
  // one adapter route and the read routes must exist
  assert.ok(ctx.adapters.has('ustc-lb'), 'adapter was not registered')
  assert.ok(ctx.routes.has('/plugins/dsh-ustc-provider-manager/keys'))
  assert.ok(ctx.routes.has('/plugins/dsh-ustc-provider-manager/state'))
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  const captured = { status: 0, body: null }
  await keysRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/keys', headers: { host: '127.0.0.1:12345' }, socket: { remoteAddress: '127.0.0.1' } },
    { writeHead(status) { captured.status = status }, end(text) { captured.body = JSON.parse(text) }, on() {} })
  assert.equal(captured.status, 200)
  assert.deepEqual(captured.body.keys.map((key) => key.id).sort(), ['alice', 'bob'])
  ctx.disposeAll()
})

test('a write rejected with 200 + ok:false must not look successful', async (t) => {
  const { apply } = await import('../index.js')
  const ctx = stubContext(PI_AI_ROWS)
  t.after(() => ctx.disposeAll())
  apply(ctx, { keys: [{ id: 'alice', label: 'alice', credential: 'USTC_ALICE_API_KEY' }], managed: true })
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  const captured = { status: 0, body: null }
  const request = {
    method: 'POST',
    url: '/plugins/dsh-ustc-provider-manager/keys',
    headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, handler) { if (event === 'data') handler(JSON.stringify({ label: 'x', secret: 'sk-abcdefgh' })); if (event === 'end') handler() },
  }
  // No configEditor entry means persistKeys cannot report success.
  ctx.fiber = undefined
  await keysRoute.handler(request, { writeHead(status) { captured.status = status }, end(text) { captured.body = JSON.parse(text) }, on() {} })
  assert.equal(captured.body.ok, false)
  assert.match(String(captured.body.reason), /persist|config/)
  ctx.disposeAll()
})

test('an unknown model id resolves instead of being rejected', async (t) => {
  const { apply } = await import('../index.js')
  const ctx = stubContext(PI_AI_ROWS)
  t.after(() => ctx.disposeAll())
  apply(ctx, { keys: [{ id: 'alice', label: 'alice', credential: 'USTC_ALICE_API_KEY' }], managed: true })
  const adapter = ctx.adapters.get('ustc-lb')
  const info = await adapter.resolveModel('ustc-lb', 'some-new-gateway-model')
  assert.equal(info.id, 'some-new-gateway-model')
  assert.ok(info.context.contextWindow > 0)
  await assert.doesNotReject(() => adapter.prepareCall('ustc-lb', 'some-new-gateway-model'))
  ctx.disposeAll()
})

test('a config write must not reset cooldowns, walls or sticky bindings', async () => {
  const { apply } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-zed': { displayName: 'zed', baseURL: 'https://restart.test/', apiKeyEnv: 'USTC_ZED_API_KEY' },
      'ustc-yan': { displayName: 'yan', baseURL: 'https://restart.test/', apiKeyEnv: 'USTC_YAN_API_KEY' },
    } } }]
  const first = stubContext(rows)
  apply(first, {})
  const pool = first.__poolForTest
  assert.ok(pool, 'pool handle missing')
  const zed = pool.keys.find((key) => key.id === 'zed')
  pool.onRateLimited('zed', Date.now(), 60_000, 429)
  pool.bind('conv-1', 'zed')
  first.disposeAll()

  // The host restarts the plugin for every config write; the same pool must come back.
  const second = stubContext(rows)
  apply(second, {})
  const revived = second.__poolForTest
  assert.equal(revived, pool, 'the pool instance was replaced')
  const revivedZed = revived.keys.find((key) => key.id === 'zed')
  assert.ok(revivedZed.cooldownUntil > Date.now(), 'cooldown was lost')
  assert.equal(revived.sticky.get('conv-1'), 'zed', 'sticky binding was lost')
  second.disposeAll()
})

test('an interrupted add leaves a visible orphan that can be reused', async () => {
  const { apply } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-orph': { displayName: 'orph', baseURL: 'https://orphan.test/', apiKeyEnv: 'USTC_ORPH_API_KEY' } } } }]
  const ctx = stubContext(rows)
  // Both halves must fail: the config write, and the compensating unset. Only then is
  // the secret really stranded, which is the case this test is about.
  ctx.configEditor.edit = async () => { throw new Error('disk full') }
  ctx.credentials.unset = async () => { throw new Error('credential store read-only') }
  apply(ctx, { keys: [] })
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  const post = async (payload) => {
    const captured = { status: 0, body: null }
    const request = {
      method: 'POST', url: '/plugins/dsh-ustc-provider-manager/keys', socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
      on(event, handler) { if (event === 'data') handler(JSON.stringify(payload)); if (event === 'end') handler() },
    }
    await keysRoute.handler(request, { writeHead(status) { captured.status = status }, end(text) { captured.body = JSON.parse(text) }, on() {} })
    return captured.body
  }
  const failed = await post({ label: 'stranded', secret: 'sk-orphan-secret' })
  assert.equal(failed.ok, false)
  const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
  const captured = { body: null }
  await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:12345' }, socket: { remoteAddress: '127.0.0.1' } },
    { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
  assert.ok(Array.isArray(captured.body.orphans) && captured.body.orphans.length > 0, 'the leftover secret must be visible')
  ctx.disposeAll()
})

test('a remote peer cannot borrow the loopback Host to reach the admin API', async (t) => {
  const { apply } = await import('../index.js')
  const ctx = stubContext(PI_AI_ROWS)
  t.after(() => ctx.disposeAll())
  apply(ctx, { keys: [{ id: 'alice', label: 'alice', credential: 'USTC_ALICE_API_KEY' }], managed: true })
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  const call = async (remoteAddress, headers) => {
    const captured = { status: 0, body: null }
    await keysRoute.handler(
      { method: 'GET', url: '/plugins/dsh-ustc-provider-manager/keys', headers, socket: { remoteAddress } },
      { writeHead(status) { captured.status = status }, end(text) { captured.body = JSON.parse(text) }, on() {} })
    return captured
  }
  const spoofed = await call('192.168.0.101', { host: '127.0.0.1:12345' })
  assert.equal(spoofed.status, 403, 'a LAN peer spoofing the loopback Host must be refused')
  assert.equal(spoofed.body.reason, 'untrusted-peer')
  const local = await call('127.0.0.1', { host: '127.0.0.1:12345' })
  assert.equal(local.status, 200)
  const v6 = await call('::ffff:127.0.0.1', { host: 'localhost:12345' })
  assert.equal(v6.status, 200, 'mapped loopback peers are local')
  ctx.disposeAll()
})

test('a key that always fails is rested even though its credential resolves', async () => {
  const { apply } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-bad': { displayName: 'bad', baseURL: 'https://strike.test/', apiKeyEnv: 'USTC_BAD_API_KEY' },
      'ustc-good': { displayName: 'good', baseURL: 'https://strike.test/', apiKeyEnv: 'USTC_GOOD_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  ctx.credentials.set('USTC_BAD_API_KEY', 'sk-bad')
  ctx.credentials.set('USTC_GOOD_API_KEY', 'sk-good')
  const realFetch = globalThis.fetch
  // bad always 500s, good streams a minimal SSE answer
  globalThis.fetch = async (url, init) => {
    const auth = String((init && init.headers && (init.headers.authorization || init.headers.Authorization)) || '')
    if (auth.includes('sk-bad')) return new Response('boom', { status: 500, headers: { 'content-type': 'text/plain' } })
    const body = ['data: {"choices":[{"delta":{"content":"ok"}}]}', 'data: [DONE]', ''].join('\n\n')
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [
      { id: 'bad', label: 'bad', credential: 'USTC_BAD_API_KEY' },
      { id: 'good', label: 'good', credential: 'USTC_GOOD_API_KEY' },
    ], managed: true, strikeThreshold: 2, strikeCooldownMs: 60_000 })
    const adapter = ctx.adapters.get('ustc-lb')
    for (let i = 0; i < 4; i++) {
      const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
      try { for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'strike-' + i })) { /* drain */ } } catch { /* expected on the bad key */ }
    }
    const pool = ctx.__poolForTest
    const bad = pool.keys.find((key) => key.id === 'bad')
    assert.equal(pool.limits.strikeThreshold, 2, 'the configured strike threshold must reach the pool')
    assert.equal(pool.limits.strikeCooldownMs, 60_000, 'the configured strike cooldown must reach the pool')
    assert.ok(bad.strikes >= 2 || (Number.isFinite(bad.cooldownUntil) && bad.cooldownUntil > Date.now()),
      'a key that fails every time must be rested, got strikes=' + bad.strikes + ' cooldown=' + bad.cooldownUntil)
  } finally {
    globalThis.fetch = realFetch
    ctx.disposeAll()
  }
})

test('two concurrent adds of the same label cannot both land', async (t) => {
  const { apply } = await import('../index.js')
  const ctx = stubContext(PI_AI_ROWS)
  t.after(() => ctx.disposeAll())
  // The plugin persists through its own config row.
  const ownRow = { options: { name: 'ustc-provider-manager', config: {} } }
  ctx.fiber = { entry: ownRow }
  apply(ctx, { keys: [], managed: true })
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  const post = async (label) => {
    const captured = { status: 0, body: null }
    await keysRoute.handler({
      method: 'POST', url: '/plugins/dsh-ustc-provider-manager/keys',
      headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      on(event, handler) { if (event === 'data') handler(JSON.stringify({ label, secret: 'sk-abcdefgh' })); if (event === 'end') handler() },
    }, { writeHead(status) { captured.status = status }, end(text) { captured.body = JSON.parse(text) }, on() {} })
    return captured.body
  }
  const results = await Promise.all([post('same label'), post('same-label')])
  const okCount = results.filter((body) => body.ok === true).length
  assert.equal(okCount, 1, 'exactly one add may win, got ' + JSON.stringify(results.map((b) => b.ok)))
  const ids = ctx.__poolForTest.keys.map((key) => key.id)
  assert.equal(new Set(ids).size, ids.length, 'ids must stay unique: ' + ids.join(','))
  ctx.disposeAll()
})

test('the queue budget is per request, not per attempt', async (t) => {
  const { apply } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-q1': { displayName: 'q1', baseURL: 'https://queue.test/', apiKeyEnv: 'USTC_Q1_API_KEY' },
      'ustc-q2': { displayName: 'q2', baseURL: 'https://queue.test/', apiKeyEnv: 'USTC_Q2_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.__admitDeadlines = []
  ctx.credentials.set('USTC_Q1_API_KEY', 'sk-q1')
  ctx.credentials.set('USTC_Q2_API_KEY', 'sk-q2')
  const realFetch = globalThis.fetch
  // The first key answers with a rate limit so the adapter must try the second one.
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    if (calls === 1) return new Response('slow down', { status: 429, headers: { 'content-type': 'text/plain', 'retry-after': '1' } })
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [
      { id: 'q1', label: 'q1', credential: 'USTC_Q1_API_KEY' },
      { id: 'q2', label: 'q2', credential: 'USTC_Q2_API_KEY' },
    ], managed: true, queueTimeoutMs: 5_000 })
    const adapter = ctx.adapters.get('ustc-lb')
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    let text = ''
    for await (const chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'budget' })) {
      if (chunk && chunk.type === 'text-delta') text += chunk.text
    }
    assert.equal(text, 'ok')
    const deadlines = ctx.__admitDeadlines
    assert.ok(deadlines.length >= 1, 'the request never reached the queue')
    // A missing budget shows up as null here; a per-attempt budget shows up as several
    // different values. Either way the request would restart its clock on every key.
    assert.ok(deadlines.every((value) => Number.isFinite(value)), 'every attempt needs the request deadline, got ' + JSON.stringify(deadlines))
    const distinct = new Set(deadlines)
    assert.equal(distinct.size, 1, 'attempts must share one request deadline, got ' + [...distinct].join(','))
  } finally {
    globalThis.fetch = realFetch
  }
})
test('the adapter provides the methods the host calls without guards', async (t) => {
  const { apply } = await import('../index.js')
  const ctx = stubContext(PI_AI_ROWS)
  t.after(() => ctx.disposeAll())
  apply(ctx, { keys: [{ id: 'alice', label: 'alice', credential: 'USTC_ALICE_API_KEY' }], managed: true })
  const adapter = ctx.adapters.get('ustc-lb')
  // dsh-token-meter calls these directly: a missing method breaks auto-compaction.
  // Every method LlmAdapter defines; the host calls several of them without ?. guards.
  for (const name of ['providerInfo', 'providerRetryPolicy', 'imageRequestPricing', 'imageRequestTarget', 'listModels', 'resolveModel', 'prepareCall']) {
    assert.equal(typeof adapter[name], 'function', 'adapter is missing ' + name)
  }
  assert.equal(typeof adapter.imageRequestPricing, 'function')
  assert.equal(typeof adapter.imageRequestTarget, 'function')
  assert.equal(typeof adapter.attributionHeaders, 'function')
  assert.equal(adapter.imageRequestPricing('ustc-lb', 'deepseek-flash'), undefined)
  assert.deepEqual(adapter.imageRequestTarget('ustc-lb', 'deepseek-flash', { width: 4, height: 5, bytes: 6 }),
    { width: 4, height: 5, maxBytes: 6 })
  // attributionHeaders is NOT an adapter contract; the host adds its own per request.
  assert.match(adapter.attributionHeaders()['user-agent'], /dsh-ustc-provider-manager/)
  ctx.disposeAll()
})

test('an occupied credential is never overwritten unless this process stranded it', async (t) => {
  const { apply } = await import('../index.js')
  const ctx = stubContext(PI_AI_ROWS)
  t.after(() => ctx.disposeAll())
  // Another profile already stored a secret under this ref.
  ctx.credentials.set('USTC_POOL_SHARED_API_KEY', 'sk-other-profile')
  apply(ctx, { keys: [], managed: true })
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  const captured = { status: 0, body: null }
  await keysRoute.handler({
    method: 'POST', url: '/plugins/dsh-ustc-provider-manager/keys',
    headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, handler) { if (event === 'data') handler(JSON.stringify({ label: 'shared', secret: 'sk-mine' })); if (event === 'end') handler() },
  }, { writeHead(status) { captured.status = status }, end(text) { captured.body = JSON.parse(text) }, on() {} })
  assert.equal(captured.body.ok, false)
  assert.equal(captured.body.reason, 'credential-name-in-use')
  const stored = await ctx.credentials.resolve('USTC_POOL_SHARED_API_KEY')
  assert.equal(stored.value, 'sk-other-profile', 'the other profile secret must survive')
  ctx.disposeAll()
})

test('a complete tool-call turn is not treated as truncated', async () => {
  const { apply } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-tool': { displayName: 'tool', baseURL: 'https://tool.test/', apiKeyEnv: 'USTC_TOOL_API_KEY' } } } }]
  const ctx = stubContext(rows)
  ctx.credentials.set('USTC_TOOL_API_KEY', 'sk-tool')
  const realFetch = globalThis.fetch
  const frames = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ].map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n'
  globalThis.fetch = async () => new Response(frames, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  try {
    apply(ctx, { keys: [{ id: 'tool', label: 'tool', credential: 'USTC_TOOL_API_KEY' }], managed: true })
    const adapter = ctx.adapters.get('ustc-lb')
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    const chunks = []
    for await (const chunk of prepared.stream({ messages: [{ role: 'user', content: 'read a.txt' }], maxTokens: 64, sessionId: 'tool-turn' })) chunks.push(chunk)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.deepEqual(finish.reason, { kind: 'tool-calls' }, 'a complete tool call must finish normally')
    const end = chunks.find((chunk) => chunk.type === 'block-end')
    assert.equal(JSON.parse(end.block.arguments).path, 'a.txt')
  } finally {
    globalThis.fetch = realFetch
    ctx.disposeAll()
  }
})

test('a slow config commit does not let the loser delete the winner', async (t) => {
  const { apply } = await import('../index.js')
  const ctx = stubContext(PI_AI_ROWS)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [], managed: true })
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  const post = async (label) => {
    const captured = { body: null }
    await keysRoute.handler({
      method: 'POST', url: '/plugins/dsh-ustc-provider-manager/keys',
      headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      on(event, handler) { if (event === 'data') handler(JSON.stringify({ label, secret: 'sk-same-secret' })); if (event === 'end') handler() },
    }, { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
    return captured.body
  }
  const [first, second] = await Promise.all([post('racer'), post('racer')])
  assert.equal([first.ok, second.ok].filter(Boolean).length, 1, 'exactly one add must win')
  // Whichever one won, its secret must still be readable.
  const stored = await ctx.credentials.resolve('USTC_POOL_RACER_API_KEY').catch(() => null)
  assert.ok(stored && stored.value === 'sk-same-secret', 'the winner secret must survive')
  ctx.disposeAll()
})

test('an error after bytes are sent keeps the text and finishes as an error', async (t) => {
  const { apply } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-mid': { displayName: 'mid', baseURL: 'https://mid.test/', apiKeyEnv: 'USTC_MID_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_MID_API_KEY', 'sk-mid')
  const realFetch = globalThis.fetch
  // Text and usage arrive, then the gateway reports a failure. Losing the text (or the
  // usage) here is exactly what the R6 scope bug did.
  const body = [
    'data: ' + JSON.stringify({ choices: [{ delta: { content: 'partial' } }] }) + '\n\n',
    'data: ' + JSON.stringify({ usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } }) + '\n\n',
    'data: ' + JSON.stringify({ error: { type: 'server_error', message: 'boom' } }) + '\n\n',
  ].join('')
  globalThis.fetch = async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  try {
    apply(ctx, { keys: [{ id: 'mid', label: 'mid', credential: 'USTC_MID_API_KEY' }], managed: true })
    const adapter = ctx.adapters.get('ustc-lb')
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    const chunks = []
    for await (const chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 32, sessionId: 'mid-stream' })) chunks.push(chunk)
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    assert.equal(text, 'partial', 'bytes already delivered must not be dropped')
    const usageChunks = chunks.filter((chunk) => chunk.type === 'usage')
    assert.equal(usageChunks.length, 1, 'usage must be reported exactly once')
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.equal(pool_inflight(ctx), 0, 'the slot must be released')
  } finally {
    globalThis.fetch = realFetch
  }
})

function pool_inflight(ctx) {
  return ctx.__poolForTest.keys.reduce((sum, key) => sum + key.inflight, 0)
}

test('a new conversation adopts the key that actually served it', async (t) => {
  const { apply } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-s1': { displayName: 's1', baseURL: 'https://sticky.test/', apiKeyEnv: 'USTC_S1_API_KEY' },
      'ustc-s2': { displayName: 's2', baseURL: 'https://sticky.test/', apiKeyEnv: 'USTC_S2_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_S1_API_KEY', 'sk-s1')
  ctx.credentials.set('USTC_S2_API_KEY', 'sk-s2')
  const realFetch = globalThis.fetch
  const authOf = (init) => String((init && init.headers && (init.headers.authorization || init.headers.Authorization)) || '')
  const seen = []
  // The first key is simply broken (5xx, not a key-level verdict), the second works.
  globalThis.fetch = async (_url, init) => {
    const auth = authOf(init)
    seen.push(auth.includes('sk-s1') ? 'k1' : 'k2')
    if (auth.includes('sk-s1')) return new Response('boom', { status: 500, headers: { 'content-type': 'text/plain' } })
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [
      { id: 's1', label: 's1', credential: 'USTC_S1_API_KEY' },
      { id: 's2', label: 's2', credential: 'USTC_S2_API_KEY' },
    ], managed: true, strikeThreshold: 99 })
    const adapter = ctx.adapters.get('ustc-lb')
    const run = async (sid) => {
      const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
      for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: sid })) { /* drain */ }
    }
    await run('brand-new')
    const pool = ctx.__poolForTest
    assert.equal(pool.sticky.get('brand-new'), 's2', 'a new conversation must adopt the key that served it :: seen=' + seen.join(',') + ' sticky=' + [...pool.sticky.entries()].map((e) => e.join('=')).join(','))
    const before = seen.length
    await run('brand-new')
    const secondTurn = seen.slice(before)
    assert.deepEqual(secondTurn, ['k2'], 'the next turn must go straight to the healthy key')
  } finally {
    globalThis.fetch = realFetch
  }
})

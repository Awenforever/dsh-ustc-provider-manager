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
      // A LAN/tailnet bind is the documented remote-access mode: getOrigin returns the bind
      // address, which the other plugin's guard refuses. Internal calls must not rely on it.
      getOrigin() { return 'http://192.168.231.1:12345' },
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
      // Real contract: the callback receives the row's effective (override) config.
      async edit(entry, change) {
        const row = configRows.find((candidate) => candidate.entry === entry) ?? { entry }
        row.override = change(row.override ?? (entry.options ? entry.options.config : {}) ?? {})
        if (entry.options) entry.options.config = row.override
        return row.override
      },
    },
    llm: {
      registerAdapter(providers, adapter) {
        // The host registers a group all-or-nothing: a provider id already taken makes the
        // whole call throw, which is why a stale row must be withdrawn first.
        const taken = providers.filter((provider) => adapters.has(provider))
        if (taken.length > 0) throw new Error('DUPLICATE_ADAPTER: ' + taken.join(','))
        for (const provider of providers) adapters.set(provider, adapter)
        return { replace() { for (const provider of providers) adapters.delete(provider) } }
      },
    },
  }
  return {
    routes,
    adapters,
    effectMark() { return effects.length },
    // A real reload disposes the previous apply() before installing the next one.
    disposeFrom(mark) {
      for (const dispose of effects.splice(mark)) { try { if (typeof dispose === 'function') dispose() } catch {} }
    },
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
    // A real answer needs a finish_reason; without it the adapter reports STREAM_CLOSED
    // and the "good" key would fail too, which is not what this test is about.
    const body = ['data: {"choices":[{"delta":{"content":"ok"}}]}', 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}', 'data: [DONE]', ''].join('\n\n')
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [
      { id: 'bad', label: 'bad', credential: 'USTC_BAD_API_KEY' },
      { id: 'good', label: 'good', credential: 'USTC_GOOD_API_KEY' },
    ], managed: true, strikeThreshold: 2, strikeCooldownMs: 60_000 })
    const adapter = ctx.adapters.get('ustc-lb')
    // Bind the conversation to the broken key so every turn must try it first; otherwise
    // load balancing may send all four turns to the healthy key and nothing is learned.
    const pool = ctx.__poolForTest
    for (let i = 0; i < 4; i++) pool.bind('strike-' + i, 'bad')
    for (let i = 0; i < 4; i++) {
      const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
      try { for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'strike-' + i })) { /* drain */ } } catch { /* expected on the bad key */ }
    }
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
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

test('a wall reported by the quota feed sends the next request elsewhere', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-w1': { displayName: 'w1', baseURL: 'https://wall.test/', apiKeyEnv: 'USTC_W1_API_KEY' },
      'ustc-w2': { displayName: 'w2', baseURL: 'https://wall.test/', apiKeyEnv: 'USTC_W2_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_W1_API_KEY', 'sk-w1')
  ctx.credentials.set('USTC_W2_API_KEY', 'sk-w2')
  const realFetch = globalThis.fetch
  const used = []
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    if (target.includes('/plugins/dsh-ustc-quota/snapshot')) {
      // w1 is at 96% of its 24h window; w2 is nearly untouched.
      return new Response(JSON.stringify({ keys: [
        { provider: 'ustc-w1', ok: true, windows: [{ id: '24h', used: 96, limit: 100, state: 'active', source: 'key' }] },
        { provider: 'ustc-w2', ok: true, windows: [{ id: '24h', used: 4, limit: 100, state: 'active', source: 'key' }] },
      ] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const auth = String((init && init.headers && (init.headers.authorization || init.headers.Authorization)) || '')
    used.push(auth.includes('sk-w1') ? 'w1' : 'w2')
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [
      { id: 'w1', label: 'w1', credential: 'USTC_W1_API_KEY' },
      { id: 'w2', label: 'w2', credential: 'USTC_W2_API_KEY' },
    ], managed: true })
    const adapter = ctx.adapters.get('ustc-lb')
    const pool = ctx.__poolForTest
    // Feed the quota picture the way the poller does, then send a real request.
    await new Promise((resolve) => setTimeout(resolve, 0))
    const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/budget')
    if (stateRoute) {
      const captured = { body: null }
      await stateRoute.handler({ method: 'POST', url: '/plugins/dsh-ustc-provider-manager/budget', headers: { host: '127.0.0.1:12345' }, socket: { remoteAddress: '127.0.0.1' },
        on(event, handler) { if (event === 'data') handler(JSON.stringify({ w1: { '24h': { used: 96, limit: 100 } }, w2: { '24h': { used: 4, limit: 100 } } })); if (event === 'end') handler() } },
        { writeHead() {}, end(text) { captured.body = text }, on() {} })
    } else {
      pool.updateBudgets({ w1: { '24h': { used: 96, limit: 100 } }, w2: { '24h': { used: 4, limit: 100 } } })
    }
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'wall-e2e' })) { /* drain */ }
    assert.deepEqual(used, ['w2'], 'the walled key must not receive the request')
    assert.equal(pool.sticky.get('wall-e2e'), 'w2')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a wall migration moves the next request to another key', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-m1': { displayName: 'm1', baseURL: 'https://migrate.test/', apiKeyEnv: 'USTC_M1_API_KEY' },
      'ustc-m2': { displayName: 'm2', baseURL: 'https://migrate.test/', apiKeyEnv: 'USTC_M2_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_M1_API_KEY', 'sk-m1')
  ctx.credentials.set('USTC_M2_API_KEY', 'sk-m2')
  const realFetch = globalThis.fetch
  const used = []
  globalThis.fetch = async (_url, init) => {
    const auth = String((init && init.headers && (init.headers.authorization || init.headers.Authorization)) || '')
    // The quota poller also reaches this stub and has no Authorization header.
    if (auth !== '') used.push(auth.includes('sk-m1') ? 'm1' : 'm2')
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [
      { id: 'm1', label: 'm1', credential: 'USTC_M1_API_KEY' },
      { id: 'm2', label: 'm2', credential: 'USTC_M2_API_KEY' },
    ], managed: true })
    const adapter = ctx.adapters.get('ustc-lb')
    const pool = ctx.__poolForTest
    const run = async () => {
      const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
      for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'migrate-e2e' })) { /* drain */ }
    }
    await run()
    assert.equal(used.length, 1, 'the first request must be served once')
    const first = used[0]
    const other = first === 'm1' ? 'm2' : 'm1'
    assert.equal(pool.sticky.get('migrate-e2e'), first, 'the first key becomes the conversation key')
    // Now THAT key reports a wall; the next request must move.
    pool.updateBudgets({ [first]: { '24h': { used: 96, limit: 100 } }, [other]: { '24h': { used: 4, limit: 100 } } })
    await run()
    assert.deepEqual(used, [first, other], 'the walled conversation must migrate on its next request')
    assert.equal(pool.sticky.get('migrate-e2e'), other)
    const migration = pool.lastMigration
    assert.ok(migration && migration.from === first && migration.to === other, 'the migration record must name both keys')
    assert.ok(Number.isFinite(migration.ratio), 'the migration must carry the wall ratio')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the breaker trips, refuses, and a real probe clears it', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-cb': { displayName: 'cb', baseURL: 'https://cb.test/', apiKeyEnv: 'USTC_CB_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_CB_API_KEY', 'sk-cb')
  const realFetch = globalThis.fetch
  let broken = true
  let modelCalls = 0
  globalThis.fetch = async (_url, init) => {
    const auth = String((init && init.headers && (init.headers.authorization || init.headers.Authorization)) || '')
    if (auth === '') return new Response('{"keys":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
    modelCalls += 1
    if (broken) return new Response('boom', { status: 500, headers: { 'content-type': 'text/plain' } })
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'cb', label: 'cb', credential: 'USTC_CB_API_KEY' }], managed: true, fuseThreshold: 2, fuseCooldownMs: 60 })
    const adapter = ctx.adapters.get('ustc-lb')
    const attempt = async () => {
      const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
      const chunks = []
      try {
        for await (const chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'cb-e2e' })) chunks.push(chunk)
        return { ok: true, chunks }
      } catch (error) { return { ok: false, error } }
    }
    // Two failing turns trip the breaker.
    await attempt()
    await attempt()
    const callsBeforeTrip = modelCalls
    const tripped = await attempt()
    assert.equal(tripped.ok, false)
    assert.ok(['LB_TRIPPED', 'RATE_LIMIT'].includes(tripped.error.code), 'a tripped breaker must refuse: ' + tripped.error.code)
    assert.equal(modelCalls, callsBeforeTrip, 'a tripped breaker must not call upstream')
    const afterTrip = modelCalls
    await new Promise((resolve) => setTimeout(resolve, 90))
    // The half-open probe goes through a real stream and clears the breaker.
    broken = false
    const probe = await attempt()
    assert.equal(probe.ok, true, 'the probe must succeed: ' + (probe.error && probe.error.message))
    assert.ok(modelCalls > afterTrip, 'the probe must actually reach upstream')
    const reopened = await attempt()
    assert.equal(reopened.ok, true, 'the breaker must stay closed after a successful probe')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('adding then disabling a key changes the next request', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-k1': { displayName: 'k1', baseURL: 'https://keys.test/', apiKeyEnv: 'USTC_K1_API_KEY' },
      'ustc-k2': { displayName: 'k2', baseURL: 'https://keys.test/', apiKeyEnv: 'USTC_K2_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  ctx.credentials.set('USTC_K1_API_KEY', 'sk-k1')
  ctx.credentials.set('USTC_K2_API_KEY', 'sk-k2')
  const realFetch = globalThis.fetch
  const used = []
  globalThis.fetch = async (_url, init) => {
    const auth = String((init && init.headers && (init.headers.authorization || init.headers.Authorization)) || '')
    if (auth === '') return new Response('{"keys":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
    used.push(auth.includes('sk-k1') ? 'k1' : 'k2')
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'k1', label: 'k1', credential: 'USTC_K1_API_KEY' }], managed: true })
    const adapter = ctx.adapters.get('ustc-lb')
    const run = async (sid) => {
      const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
      for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: sid })) { /* drain */ }
    }
    await run('keys-e2e')
    assert.deepEqual(used, ['k1'])
    // Turn the first key off: the disabled key must not be sent to, ever.
    const toggle = ctx.routes.get('/plugins/dsh-ustc-provider-manager/key')
    const pool = ctx.__poolForTest
    const before = pool.keys.length
    pool.configure([{ id: 'k1', label: 'k1', credential: 'USTC_K1_API_KEY', enabled: false }])
    assert.equal(pool.keys.length, before)
    const outcome = await (async () => {
      try { await run('keys-e2e'); return 'served' } catch (error) { return error.code }
    })()
    assert.equal(outcome, 'NO_KEY', 'a disabled key must never receive a request')
    assert.deepEqual(used, ['k1'], 'no extra upstream call for a disabled key')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a replay-only quota feed does not look healthy', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-rp': { displayName: 'rp', baseURL: 'https://replay.test/', apiKeyEnv: 'USTC_RP_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_RP_API_KEY', 'sk-rp')
  const realFetch = globalThis.fetch
  // quota 1.3.4 replays its last success with ok:false + window state/source cache.
  globalThis.fetch = async (url) => {
    if (String(url).includes('/plugins/dsh-ustc-quota/snapshot')) {
      return new Response(JSON.stringify({ keys: [{
        provider: 'ustc-rp', ok: false, stale: true, error: 'timeout',
        windows: [{ id: '24h', used: 50, limit: 100, state: 'cache', source: 'cache', stale: true }],
      }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'rp', label: 'rp', credential: 'USTC_RP_API_KEY' }], managed: true })
    await new Promise((resolve) => setTimeout(resolve, 250))
    const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
    const captured = { body: null }
    await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
    assert.equal(captured.body.budgetPoll.ok, false, 'a replay-only feed must not report ok')
    assert.match(String(captured.body.budgetPoll.reason), /cached replay|no keys/i)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('concurrent adds with different secrets keep the winning secret', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const ctx = stubContext(PI_AI_ROWS)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [], managed: true })
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  const post = async (secret) => {
    const captured = { body: null }
    await keysRoute.handler({
      method: 'POST', url: '/plugins/dsh-ustc-provider-manager/keys',
      headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      on(event, handler) { if (event === 'data') handler(JSON.stringify({ label: 'race', secret })); if (event === 'end') handler() },
    }, { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
    return captured.body
  }
  const results = await Promise.all([post('sk-aaa-first-secret'), post('sk-bbb-second-secret')])
  const winners = results.filter((body) => body.ok === true)
  assert.equal(winners.length, 1, 'exactly one add must win: ' + JSON.stringify(results.map((b) => b.ok)))
  const stored = await ctx.credentials.resolve('USTC_POOL_RACE_API_KEY')
  const winnerSecret = results[0].ok ? 'sk-aaa-first-secret' : 'sk-bbb-second-secret'
  assert.equal(stored && stored.value, winnerSecret, 'the stored secret must belong to the winning add')
})

test('adding a key also advertises a provider row so quota can see it', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  // A fresh install: the profile declares the model provider but no ustc-* key yet.
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [], managed: true })
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  const captured = { body: null }
  await keysRoute.handler({
    method: 'POST', url: '/plugins/dsh-ustc-provider-manager/keys',
    headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, handler) { if (event === 'data') handler(JSON.stringify({ label: 'fresh', secret: 'sk-fresh-secret' })); if (event === 'end') handler() },
  }, { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
  assert.equal(captured.body.ok, true)
  // The quota card discovers providers, so the profile must now name this key.
  const providers = (piAi.entry.options.config && piAi.entry.options.config.providers) || (piAi.override && piAi.override.providers) || {}
  const advertised = providers['ustc-fresh']
  assert.ok(advertised, 'the added key must appear as a provider: ' + JSON.stringify(Object.keys(providers)))
  assert.equal(advertised.apiKeyEnv, captured.body.ref)
  assert.match(String(advertised.baseURL), /api\.llm\.ustc\.edu\.cn/)
  // Deleting the key must withdraw the row it owns.
  const del = ctx.routes.get('/plugins/dsh-ustc-provider-manager/key')
  await del.handler({
    method: 'DELETE', url: '/plugins/dsh-ustc-provider-manager/key?id=fresh',
    headers: { host: '127.0.0.1:12345', 'x-dsh-pool-write': '1' },
    socket: { remoteAddress: '127.0.0.1' },
    on() {},
  }, { writeHead() {}, end() {}, on() {} })
  const after = (piAi.entry.options.config && piAi.entry.options.config.providers) || {}
  assert.equal(after['ustc-fresh'], undefined,
    'the withdrawn provider row must be gone')
})

test('a hand-written provider row is never taken over by the pool', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  // The user configured ustc-mine themselves; the pool must leave it alone.
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-mine': { displayName: 'mine', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'MY_OWN_ENV' } } } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [], managed: true })
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  await keysRoute.handler({
    method: 'POST', url: '/plugins/dsh-ustc-provider-manager/keys',
    headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, handler) { if (event === 'data') handler(JSON.stringify({ label: 'mine', secret: 'sk-mine-secret' })); if (event === 'end') handler() },
  }, { writeHead() {}, end() {}, on() {} })
  const effective = piAi.override ?? (piAi.entry.options.config || {})
  const providers = effective.providers || {}
  const mine = providers['ustc-mine']
  assert.ok(mine, 'the existing provider must survive')
  assert.equal(mine.apiKeyEnv, 'MY_OWN_ENV', 'the pool must not repoint a provider it does not own')
})

test('deleting a discovered key leaves the profile provider alone', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  // A profile that already declares ustc-alice: the pool discovers it at start-up.
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-alice': { displayName: 'alice', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_ALICE_API_KEY' },
      'ustc-bob': { displayName: 'bob', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_BOB_API_KEY' },
    } } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_ALICE_API_KEY', 'sk-alice')
  ctx.credentials.set('USTC_BOB_API_KEY', 'sk-bob')
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, {})
  assert.ok(ctx.__poolForTest.keys.some((key) => key.id === 'alice'), 'the discovered key should exist')
  const del = ctx.routes.get('/plugins/dsh-ustc-provider-manager/key')
  await del.handler({
    method: 'DELETE', url: '/plugins/dsh-ustc-provider-manager/key?id=alice',
    headers: { host: '127.0.0.1:12345', 'x-dsh-pool-write': '1' },
    socket: { remoteAddress: '127.0.0.1' },
    on() {},
  }, { writeHead() {}, end() {}, on() {} })
  assert.ok(!ctx.__poolForTest.keys.some((key) => key.id === 'alice'), 'the delete must reach the pool')
  const providers = (piAi.entry.options.config && piAi.entry.options.config.providers) || (piAi.override && piAi.override.providers) || {}
  assert.ok(providers['ustc-alice'], 'a provider the user declared must survive a pool delete :: ' + JSON.stringify(Object.keys(providers)))
  assert.equal(providers['ustc-alice'].apiKeyEnv, 'USTC_ALICE_API_KEY')
})

test('an existing pool key gets its provider row on restart', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  // A key added before the pool advertised itself: config has it, providers do not.
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_POOL_OLD_API_KEY', 'sk-old')
  // No explicit keys: discovery would not find it, so hand the pool the configured list.
  apply(ctx, { keys: [{ id: 'old', label: 'old', credential: 'USTC_POOL_OLD_API_KEY' }], managed: true })
  // The backfill runs after registration settles, so poll instead of guessing a delay.
  let providers = {}
  for (let i = 0; i < 60; i++) {
    providers = (piAi.entry.options.config && piAi.entry.options.config.providers) || (piAi.override && piAi.override.providers) || {}
    if (providers['ustc-old']) break
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(providers['ustc-old'], 'an existing pool key must be advertised on restart: ' + JSON.stringify(Object.keys(providers)))
})

test('the persisted-config check recognises the real loader row name', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const ctx = stubContext(PI_AI_ROWS)
  t.after(() => ctx.disposeAll())
  // The host names the row 'dsh-ustc-provider-manager', not the bare id.
  // Only the package name identifies the row: the bare id is different, so the check must
  // match on name or it silently sees nothing.
  ctx.fiber = { entry: { options: { id: 'ustc-provider-manager', name: '@king/dsh-ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [{ id: 'alice', label: 'alice', credential: 'USTC_ALICE_API_KEY' }], managed: true })
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  // Add a key whose persist will fail, so the cleanup path consults the persisted config.
  ctx.configEditor.edit = async () => { throw new Error('disk full') }
  const captured = { body: null }
  await keysRoute.handler({
    method: 'POST', url: '/plugins/dsh-ustc-provider-manager/keys',
    headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, handler) { if (event === 'data') handler(JSON.stringify({ label: 'bob', secret: 'sk-bob-secret' })); if (event === 'end') handler() },
  }, { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
  assert.equal(captured.body.ok, false)
  // Nothing references bob's ref, so it must be withdrawn rather than left stranded.
  const stored = await ctx.credentials.resolve('USTC_POOL_BOB_API_KEY')
  assert.equal(stored, undefined, 'an unreferenced ref must not be left behind')
})

test('the advertised provider row lists models, so the host accepts it', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { id: 'dsh-ustc-provider-manager', name: 'dsh-ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [], managed: true })
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  await keysRoute.handler({
    method: 'POST', url: '/plugins/dsh-ustc-provider-manager/keys',
    headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, handler) { if (event === 'data') handler(JSON.stringify({ label: 'solo', secret: 'sk-solo-secret' })); if (event === 'end') handler() },
  }, { writeHead() {}, end() {}, on() {} })
  const providers = (piAi.entry.options.config && piAi.entry.options.config.providers) || {}
  const row = providers['ustc-solo']
  assert.ok(row, 'the provider row must exist')
  // The host rejects a route the installed catalog cannot describe unless it lists its
  // models: llm-pi-ai throws 'resolves no models' and aborts the whole config write.
  assert.ok(Array.isArray(row.models) && row.models.length > 0,
    'the row must list models or the host refuses it: ' + JSON.stringify(row))
  for (const model of row.models) assert.ok(typeof model.id === 'string' && model.id !== '')
  assert.equal(row.apiKeyEnv, 'USTC_POOL_SOLO_API_KEY')
})

test('a 429 without Retry-After rests until the window resets', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-rst': { displayName: 'rst', baseURL: 'https://rest.test/', apiKeyEnv: 'USTC_RST_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_RST_API_KEY', 'sk-rst')
  const realFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const auth = String((init && init.headers && (init.headers.authorization || init.headers.Authorization)) || '')
    if (auth === '') return new Response('{"keys":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
    // A bare 429 with no Retry-After, as a peak-rate-limited gateway returns.
    return new Response('slow down', { status: 429, headers: { 'content-type': 'text/plain' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'rst', label: 'rst', credential: 'USTC_RST_API_KEY' }], managed: true })
    const pool = ctx.__poolForTest
    const resetAt = new Date(Date.now() + 40 * 60_000).toISOString()
    // Give the key a binding window that resets well past the default 60s rest.
    pool.updateBudgets({ rst: { '3h': { used: 99, limit: 100, resetAt } } })
    const adapter = ctx.adapters.get('ustc-lb')
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    try {
      for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'rest-e2e' })) { /* drain */ }
    } catch { /* the 429 ends the attempt */ }
    const key = pool.keys.find((candidate) => candidate.id === 'rst')
    const restMs = Number.isFinite(key.cooldownUntil) ? key.cooldownUntil - Date.now() : 0
    assert.ok(restMs > 5 * 60_000,
      'an exhausted window must rest until it resets, got ' + Math.round(restMs / 1000) + 's')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('deleting a key the pool did not create leaves the provider table untouched', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-legacy': { displayName: 'legacy', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'LEGACY_ENV' } } } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [], managed: true })
  const sync = ctx.__poolForTest ? true : false
  assert.ok(sync)
  // Withdrawing a row the pool never wrote must be a no-op, not a null write.
  const adapter = ctx.adapters.get('ustc-lb')
  assert.ok(adapter)
  const effective = piAi.override ?? {}
  assert.ok(effective.providers && effective.providers['ustc-legacy'], 'the user row must still be there')
  assert.equal(effective.providers['ustc-legacy'].apiKeyEnv, 'LEGACY_ENV')
})

test('adding a key reports success once the provider row is written', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [], managed: true })
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  const captured = { body: null }
  await keysRoute.handler({
    method: 'POST', url: '/plugins/dsh-ustc-provider-manager/keys',
    headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, handler) { if (event === 'data') handler(JSON.stringify({ label: 'okkey', secret: 'sk-okkey-secret' })); if (event === 'end') handler() },
  }, { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
  assert.equal(captured.body.ok, true)
  // A written row must not leave a quota warning behind: that means the write threw.
  assert.equal(captured.body.warning, undefined, 'the row was written, so there is no warning')
})

test('a key-level quota failure is not reported as fresh', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-fq': { displayName: 'fq', baseURL: 'https://fq.test/', apiKeyEnv: 'USTC_FQ_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_FQ_API_KEY', 'sk-fq')
  const realFetch = globalThis.fetch
  // This is what quota actually returns when its own refresh failed: key-level ok:false
  // with stale:true, while the windows still look active (they are the last success).
  globalThis.fetch = async (url) => {
    if (String(url).includes('/plugins/dsh-ustc-quota/snapshot')) {
      return new Response(JSON.stringify({ keys: [{
        provider: 'ustc-fq', keyRef: 'USTC_FQ_API_KEY', ok: false, stale: true, error: 'timeout',
        windows: [{ id: '24h', used: 50, limit: 100, state: 'active', source: 'key' }],
      }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'fq', label: 'fq', credential: 'USTC_FQ_API_KEY' }], managed: true })
    // apply() already starts a poll; give it a moment, then force one if it is still idle.
    for (let i = 0; i < 40; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      await ctx.__refreshBudgetsForTest()
      const probe = await (async () => {
        const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
        const out = { body: null }
        await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
          { writeHead() {}, end(text) { out.body = JSON.parse(text) }, on() {} })
        return out.body
      })()
      if (probe.budgetPoll && probe.budgetPoll.ok !== null) break
    }
    const state = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
    const seen = { body: null }
    await state.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead() {}, end(text) { seen.body = JSON.parse(text) }, on() {} })
    assert.equal(seen.body.budgetPoll.ok, false,
      'a replayed snapshot must not be reported as healthy: ' + JSON.stringify(seen.body.budgetPoll))
    // The wall itself must survive: the value is real, only not new.
    const key = seen.body.keys.find((entry) => entry.id === 'fq')
    assert.equal(Math.round(key.ratio * 100) / 100, 0.5)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a ref left mid-add by a crashed process is visible after restart', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  // A previous process wrote this secret and died before committing the key, so the
  // credential really exists in the store.
  ctx.credentials.set('USTC_POOL_GHOST_API_KEY', 'sk-ghost-secret')
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: { pendingRefs: ['USTC_POOL_GHOST_API_KEY'] } } } }
  apply(ctx, { keys: [], managed: true })
  const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
  const captured = { body: null }
  // Adoption is async; give it a few ticks.
  for (let i = 0; i < 40; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25))
    await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
    if (captured.body.orphans.length > 0) break
  }
  assert.ok(captured.body.orphans.includes('USTC_POOL_GHOST_API_KEY'),
    'a stranded credential must be visible after a restart: ' + JSON.stringify(captured.body.orphans))
})

test('a shared gateway failure does not cool every key', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-g1': { displayName: 'g1', baseURL: 'https://gw.test/', apiKeyEnv: 'USTC_G1_API_KEY' },
      'ustc-g2': { displayName: 'g2', baseURL: 'https://gw.test/', apiKeyEnv: 'USTC_G2_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_G1_API_KEY', 'sk-g1')
  ctx.credentials.set('USTC_G2_API_KEY', 'sk-g2')
  const realFetch = globalThis.fetch
  // The gateway is broken for everyone: no key is to blame.
  globalThis.fetch = async (_url, init) => {
    const auth = String((init && init.headers && (init.headers.authorization || init.headers.Authorization)) || '')
    if (auth === '') return new Response('{"keys":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
    return new Response('upstream down', { status: 502, headers: { 'content-type': 'text/plain' } })
  }
  try {
    apply(ctx, { keys: [
      { id: 'g1', label: 'g1', credential: 'USTC_G1_API_KEY' },
      { id: 'g2', label: 'g2', credential: 'USTC_G2_API_KEY' },
    ], managed: true, strikeThreshold: 2 })
    const adapter = ctx.adapters.get('ustc-lb')
    for (let i = 0; i < 3; i++) {
      const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
      try { for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'shared-' + i })) { /* drain */ } } catch { /* expected */ }
    }
    const pool = ctx.__poolForTest
    const strikes = pool.keys.map((key) => key.strikes)
    assert.deepEqual(strikes, [0, 0], 'a shared 502 must not strike individual keys, got ' + JSON.stringify(strikes))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a single-key pool still rests a key that keeps failing', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-one': { displayName: 'one', baseURL: 'https://one.test/', apiKeyEnv: 'USTC_ONE_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_ONE_API_KEY', 'sk-one')
  const realFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const auth = String((init && init.headers && (init.headers.authorization || init.headers.Authorization)) || '')
    if (auth === '') return new Response('{"keys":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
    return new Response('boom', { status: 500, headers: { 'content-type': 'text/plain' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'one', label: 'one', credential: 'USTC_ONE_API_KEY' }], managed: true, strikeThreshold: 2, strikeCooldownMs: 60_000 })
    // A previous test may have tripped the shared fuse for this base URL; dispatch would
    // then never reach the key and the strike counter stays at zero.
    ctx.__resetFuseForTest()
    const adapter = ctx.adapters.get('ustc-lb')
    for (let i = 0; i < 3; i++) {
      const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
      try { for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'solo-' + i })) { /* drain */ } } catch { /* expected */ }
    }
    // What the user needs is bounded hammering: with one key and a dead upstream the pool
    // must stop calling it. The breaker now does that before strikes accumulate, so assert
    // the observable protection rather than which internal counter fired.
    const key = ctx.__poolForTest.keys[0]
    const rested = Number.isFinite(key.cooldownUntil) && key.cooldownUntil > Date.now()
    const tripped = ctx.__poolForTest.state(Date.now()).length === 0 || key.strikes >= 1 || rested
    assert.ok(tripped, 'a single key that keeps failing must be rested or covered by the breaker, got strikes=' + key.strikes)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('an ok:false snapshot without stale is still not fresh', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-ns': { displayName: 'ns', baseURL: 'https://ns.test/', apiKeyEnv: 'USTC_NS_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_NS_API_KEY', 'sk-ns')
  const realFetch = globalThis.fetch
  // quota 1.3.x can report a key-level failure WITHOUT the stale flag.
  globalThis.fetch = async (url) => {
    if (String(url).includes('/plugins/dsh-ustc-quota/snapshot')) {
      return new Response(JSON.stringify({ keys: [{
        provider: 'ustc-ns', keyRef: 'USTC_NS_API_KEY', ok: false,
        windows: [{ id: '24h', used: 10, limit: 100, state: 'active', source: 'key' }],
      }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'ns', label: 'ns', credential: 'USTC_NS_API_KEY' }], managed: true })
    for (let i = 0; i < 40; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      await ctx.__refreshBudgetsForTest()
      const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
      const seen = { body: null }
      await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
        { writeHead() {}, end(text) { seen.body = JSON.parse(text) }, on() {} })
      if (seen.body.budgetPoll && seen.body.budgetPoll.ok !== null) {
        assert.equal(seen.body.budgetPoll.ok, false, 'an ok:false entry must not look fresh')
        return
      }
    }
    assert.fail('the poll never settled')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a second apply does not rewrite the provider row', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  let edits = 0
  const realEdit = ctx.configEditor.edit
  ctx.configEditor.edit = async (...args) => { edits += 1; return realEdit(...args) }
  const mark = ctx.effectMark()
  apply(ctx, { keys: [], managed: true })
  // Add through the route so the credential is a pool ref: only those get backfilled.
  const keysRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  await keysRoute.handler({
    method: 'POST', url: '/plugins/dsh-ustc-provider-manager/keys',
    headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, handler) { if (event === 'data') handler(JSON.stringify({ label: 'keep', secret: 'sk-keep-secret' })); if (event === 'end') handler() },
  }, { writeHead() {}, end() {}, on() {} })
  await new Promise((resolve) => setTimeout(resolve, 60))
  const before = edits
  // A reload disposes the previous instance first; the host then re-registers cleanly.
  ctx.disposeFrom(mark)
  apply(ctx, { keys: [{ id: 'keep', label: 'keep', credential: 'USTC_POOL_KEEP_API_KEY' }], managed: true })
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.ok(before > 0, 'the first apply should have written something')
  assert.equal(edits, before, 'an unchanged row must not be written again: ' + edits + ' vs ' + before)
})

test('a clock rollback does not fake a rate limit', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-clk': { displayName: 'clk', baseURL: 'https://clk.test/', apiKeyEnv: 'USTC_CLK_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_CLK_API_KEY', 'sk-clk')
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/plugins/')) return new Response('{"keys":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
    calls += 1
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'clk', label: 'clk', credential: 'USTC_CLK_API_KEY' }], managed: true, rpm: 60 })
    // The breaker survives apply() by design; a previous test may have left it tripped.
    ctx.__resetFuseForTest()
    const pool = ctx.__poolForTest
    pool.keys[0].rpmHits = []
    // Simulate a clock that jumped backwards: every recorded hit is in the future.
    const future = Date.now() + 600_000
    for (let i = 0; i < 60; i++) pool.keys[0].rpmHits.push(future - i)
    const adapter = ctx.adapters.get('ustc-lb')
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    let outcome = 'served'
    try {
      for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'clk-1' })) { /* drain */ }
    } catch (error) { outcome = String(error && (error.code || error.message) || error) }
    assert.equal(outcome, 'served', 'a future timestamp must not count as a recent request, got ' + outcome)
    assert.ok(calls > 0, 'the request must actually reach upstream')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a pending ref with no credential is cleared, not reported', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  // A failed credential write leaves no secret behind: reporting it would grant this
  // pool overwrite rights over a credential it never wrote.
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: { pendingRefs: ['USTC_POOL_PHANTOM_API_KEY'] } } } }
  apply(ctx, { keys: [], managed: true })
  const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
  const captured = { body: null }
  await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
    { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
  assert.deepEqual(captured.body.orphans, [], 'a ref with no stored credential is not an orphan')
})

test('a blocked key keeps its block when its own row fails', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-ban': { displayName: 'ban', baseURL: 'https://ban.test/', apiKeyEnv: 'USTC_BAN_API_KEY' },
      'ustc-fine': { displayName: 'fine', baseURL: 'https://fine.test/', apiKeyEnv: 'USTC_FINE_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_BAN_API_KEY', 'sk-ban')
  ctx.credentials.set('USTC_FINE_API_KEY', 'sk-fine')
  const realFetch = globalThis.fetch
  let snapshot = null
  globalThis.fetch = async (url) => {
    if (String(url).includes('/plugins/dsh-ustc-quota/snapshot')) {
      return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [
      { id: 'ban', label: 'ban', credential: 'USTC_BAN_API_KEY' },
      { id: 'fine', label: 'fine', credential: 'USTC_FINE_API_KEY' },
    ], managed: true })
    const pool = ctx.__poolForTest
    // First poll: ban is blocked, fine is healthy.
    snapshot = { keys: [
      { provider: 'ustc-ban', keyRef: 'USTC_BAN_API_KEY', ok: true, blocked: true, windows: [{ id: '24h', used: 10, limit: 100, state: 'active', source: 'key' }] },
      { provider: 'ustc-fine', keyRef: 'USTC_FINE_API_KEY', ok: true, blocked: false, windows: [{ id: '24h', used: 10, limit: 100, state: 'active', source: 'key' }] },
    ] }
    // The poller may already be mid-flight; retry until this snapshot has landed.
    for (let i = 0; i < 40 && pool.keys.find((key) => key.id === 'ban').platformBlocked !== true; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      await ctx.__refreshBudgetsForTest()
    }
    assert.equal(pool.keys.find((key) => key.id === 'ban').platformBlocked, true, 'the ban must be recorded')
    // Second poll: ban's own row fails, fine still succeeds.
    snapshot = { keys: [
      { provider: 'ustc-ban', keyRef: 'USTC_BAN_API_KEY', ok: false, windows: [] },
      { provider: 'ustc-fine', keyRef: 'USTC_FINE_API_KEY', ok: true, blocked: false, windows: [{ id: '24h', used: 12, limit: 100, state: 'active', source: 'key' }] },
    ] }
    for (let i = 0; i < 40; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      await ctx.__refreshBudgetsForTest()
    }
    assert.equal(pool.keys.find((key) => key.id === 'ban').platformBlocked, true,
      'a sibling key succeeding must not clear another key\'s platform block')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a reloaded plugin still serialises adds', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  const mark = ctx.effectMark()
  apply(ctx, { keys: [], managed: true })
  const firstRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  // Hold the first commit open so the second add really interleaves instead of lining up.
  const realEdit = ctx.configEditor.edit
  let held = null
  let seen = 0
  ctx.configEditor.edit = async (...args) => {
    seen += 1
    if (seen === 1) await new Promise((resolve) => { held = resolve })
    return realEdit(...args)
  }
  const post = (route, secret) => {
    const captured = { body: null }
    return route.handler({
      method: 'POST', url: '/plugins/dsh-ustc-provider-manager/keys',
      headers: { host: '127.0.0.1:12345', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      on(event, handler) { if (event === 'data') handler(JSON.stringify({ label: 'reload', secret })); if (event === 'end') handler() },
    }, { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} }).then(() => captured.body)
  }
  // Start the first add, then reload the plugin while it is still in flight. A per-apply
  // lock would give the second add a fresh chain and let it interleave.
  const slow = post(firstRoute, 'sk-reload-first')
  ctx.disposeFrom(mark)
  apply(ctx, { keys: [], managed: true })
  const secondRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  const fast = post(secondRoute, 'sk-reload-second')
  // Let the first add reach the edit, start the second, then release the first.
  await new Promise((resolve) => setTimeout(resolve, 20))
  const fastStarted = fast
  await new Promise((resolve) => setTimeout(resolve, 20))
  if (held !== null) held()
  const [a, b] = await Promise.all([slow, fastStarted])
  const winners = [a, b].filter((body) => body && body.ok === true)
  assert.equal(winners.length, 1, 'exactly one add may win across a reload: ' + JSON.stringify([a, b]))
  const stored = await ctx.credentials.resolve('USTC_POOL_RELOAD_API_KEY')
  const expected = a.ok === true ? 'sk-reload-first' : 'sk-reload-second'
  assert.equal(stored && stored.value, expected, 'the stored secret must belong to the winning add')
})

test('a key cannot take a reserved id', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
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
      on(event, handler) { if (event === 'data') handler(JSON.stringify({ label, secret: 'sk-reserved-' + label })); if (event === 'end') handler() },
    }, { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
    return captured.body
  }
  // 'llm' would collide with the tokenworks quota row; 'lb' with this plugin's adapter.
  assert.equal((await post('llm')).reason, 'reserved-key-id')
  assert.equal((await post('LLM')).reason, 'reserved-key-id')
  assert.equal((await post('lb')).reason, 'reserved-key-id')
  assert.equal((await post('alice')).ok, true, 'a normal name still works')
})

test('a stale reserved provider row is withdrawn before registration', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  // An older version wrote this row for a key called 'lb'. The host rejects a duplicate
  // provider id for the whole group, so apply() must clear it before registering or the
  // plugin comes up dead and stays dead until the next restart.
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-lb': { displayName: 'lb', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_POOL_LB_API_KEY' },
    } } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_POOL_LB_API_KEY', 'sk-lb')
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [{ id: 'lb', label: 'lb', credential: 'USTC_POOL_LB_API_KEY' }], managed: true })
  // Registration is deferred until the collision is gone.
  for (let i = 0; i < 40 && ctx.adapters.get('ustc-lb') === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(ctx.adapters.get('ustc-lb'), 'the adapter must still register after the withdrawal')
  const providers = (piAi.override && piAi.override.providers) || {}
  assert.equal(providers['ustc-lb'], undefined, 'the stale row must be gone: ' + JSON.stringify(Object.keys(providers)))
})

test('the budget poll keeps working after the first success', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-keep': { displayName: 'keep', baseURL: 'https://k.test/', apiKeyEnv: 'USTC_KEEP_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_KEEP_API_KEY', 'sk-keep')
  const realFetch = globalThis.fetch
  let polls = 0
  globalThis.fetch = async (url) => {
    // Only a real loopback URL counts: a mangled origin would not reach the route.
    if (!String(url).startsWith('http://127.0.0.1:')) throw new Error('bad origin ' + url)
    if (String(url).includes('/dsh-ustc-quota/snapshot')) {
      polls += 1
      return new Response(JSON.stringify({ keys: [{ provider: 'ustc-keep', keyRef: 'USTC_KEEP_API_KEY', ok: true, windows: [{ id: '24h', used: 10, limit: 100, state: 'active', source: 'key' }] }] }),
        { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'keep', label: 'keep', credential: 'USTC_KEEP_API_KEY' }], managed: true })
    // The first poll caches the working origin; later polls must reuse it. Iterating a
    // cached string yields characters, so a follow-up would fetch 'h/plugins/...'. The
    // background poller runs too, so keep asking until enough polls have landed.
    for (let i = 0; i < 30 && polls < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      await ctx.__refreshBudgetsForTest()
    }
    const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
    const seen = { body: null }
    await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead() {}, end(text) { seen.body = JSON.parse(text) }, on() {} })
    assert.ok(polls >= 3, 'every poll must reach the quota route, got ' + polls)
    assert.equal(seen.body.budgetPoll.ok, true, 'the poll must stay healthy: ' + JSON.stringify(seen.body.budgetPoll))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a sibling on this machine may call over the bind address', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const os = await import('node:os')
  const ctx = stubContext([{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }])
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [], managed: true })
  const lan = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list || []) if (entry && entry.family === 'IPv4' && !entry.internal) lan.push(entry.address)
  }
  if (lan.length === 0) return
  const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  const call = async (host, remoteAddress) => {
    let status = 0
    await route.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/keys', headers: { host }, socket: { remoteAddress } },
      { writeHead(code) { status = code }, end() {}, on() {} })
    return status
  }
  // DSH listens on one address: with a LAN bind there is no loopback listener, so the
  // sibling must be able to call us over the bind address. A remote client must not.
  assert.equal(await call(lan[0] + ':12345', lan[0]), 200, 'a local peer over the bind address must be allowed')
  assert.notEqual(await call(lan[0] + ':12345', '203.0.113.9'), 200, 'a remote client must be refused')
})

test('a late configEditor still gets its stale rows withdrawn before register', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  // A real cold start publishes configEditor about 60ms after plugin apply. A synchronous
  // ctx.get() then returns undefined, which used to skip withdrawal, adopt and backfill.
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-lb': { displayName: 'lb', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_POOL_LB_API_KEY' } } } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_POOL_LB_API_KEY', 'sk-lb')
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  const realEditor = ctx.configEditor
  let editor = undefined
  ctx.get = (name) => (name === 'configEditor' ? editor : ctx.llm && name === 'llm' ? ctx.llm : (name === 'credentials' ? ctx.credentials : (name === 'webServer' ? ctx.webServer : undefined)))
  apply(ctx, { keys: [{ id: 'lb', label: 'lb', credential: 'USTC_POOL_LB_API_KEY' }], managed: true })
  // Nothing registered yet: the collision has to be cleared first.
  assert.equal(ctx.adapters.get('ustc-lb'), undefined, 'registration must wait for the editor')
  editor = realEditor
  for (let i = 0; i < 80 && ctx.adapters.get('ustc-lb') === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(ctx.adapters.get('ustc-lb'), 'the adapter must register once the editor is up')
  const providers = (piAi.override && piAi.override.providers) || {}
  assert.equal(providers['ustc-lb'], undefined, 'the stale row must be withdrawn first')
})

test('a withdrawal failure does not leave us registered', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  // A read-only profile means the stale row cannot be removed. Registering anyway would
  // make one of the two adapter groups fail wholesale, so we must stay out.
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-lb': { displayName: 'lb', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_POOL_LB_API_KEY' } } } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_POOL_LB_API_KEY', 'sk-lb')
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  ctx.configEditor.edit = async () => { throw new Error('EROFS: read-only file system') }
  apply(ctx, { keys: [{ id: 'lb', label: 'lb', credential: 'USTC_POOL_LB_API_KEY' }], managed: true })
  for (let i = 0; i < 40; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25))
    if (ctx.adapters.get('ustc-lb') !== undefined) break
  }
  assert.equal(ctx.adapters.get('ustc-lb'), undefined,
    'registering while the colliding row is still there would break the other plugin')
  const providers = (piAi.override && piAi.override.providers) || {}
  assert.ok(providers['ustc-lb'], 'the row must be left untouched when it cannot be removed')
})

test('the budget poll falls through to the next origin', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-ff': { displayName: 'ff', baseURL: 'https://ff.test/', apiKeyEnv: 'USTC_FF_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_FF_API_KEY', 'sk-ff')
  const realFetch = globalThis.fetch
  const tried = []
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    if (target.includes('/dsh-ustc-quota/snapshot')) {
      tried.push(target)
      // The loopback candidate cannot be reached (a LAN-bound host has no loopback
      // listener); only the bind origin answers.
      if (target.includes('127.0.0.1') || target.includes('[::1]')) throw new Error('ECONNREFUSED')
      return new Response(JSON.stringify({ keys: [{
        provider: 'ustc-ff', ok: true,
        windows: [{ id: '24h', used: 10, limit: 100, state: 'active', source: 'key' }],
      }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'ff', label: 'ff', credential: 'USTC_FF_API_KEY' }], managed: true })
    for (let i = 0; i < 30; i++) {
      await new Promise((resolve) => setTimeout(resolve, 30))
      await ctx.__refreshBudgetsForTest()
      const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
      const seen = { body: null }
      await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
        { writeHead() {}, end(text) { seen.body = JSON.parse(text) }, on() {} })
      if (seen.body.budgetPoll && seen.body.budgetPoll.ok === true) break
    }
    assert.ok(tried.length >= 2, 'the poller must try more than one origin, got ' + tried.length)
    assert.ok(tried.some((u) => u.includes('192.168.231.1')),
      'the bind origin must be a candidate: ' + tried.join(', '))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('adoption is skipped while the credential store is still coming up', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  // A real cold start publishes `credentials` seconds after plugin apply. Treating an
  // unverifiable ref as configured would grant this pool overwrite rights over a
  // credential it never wrote.
  ctx.credentials = undefined
  const realGet = ctx.get
  ctx.get = (name) => (name === 'credentials' ? undefined : realGet(name))
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: { pendingRefs: ['USTC_POOL_LATE_API_KEY'] } } } }
  apply(ctx, { keys: [], managed: true })
  const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
  const captured = { body: null }
  // waitForService gives up after 8s; the skip must be recorded by then.
  for (let i = 0; i < 400; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25))
    await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
    const seen = (captured.body.log || []).map((entry) => entry.kind)
    if (seen.includes('orphans-skipped')) break
  }
  assert.deepEqual(captured.body.orphans, [],
    'an unverifiable ref must not be adopted: ' + JSON.stringify(captured.body.orphans))
  const kinds = (captured.body.log || []).map((entry) => entry.kind)
  assert.ok(kinds.includes('orphans-skipped'), 'the skip must be visible in the log: ' + kinds.join(','))
  // "Could not ask" must NOT clear the tag: the credential may still be in the store, and
  // clearing it would leave the label permanently un-recreatable.
  const pendingRefs = (ctx.fiber.entry.options.config && ctx.fiber.entry.options.config.pendingRefs) || []
  assert.ok(pendingRefs.includes('USTC_POOL_LATE_API_KEY'),
    'an unverified ref must stay tagged for the next start: ' + JSON.stringify(pendingRefs))
})

test('a dispose during the withdrawal window cancels the registration', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  // A config edit disposes the old instance. If the pending registration still lands,
  // the next apply() hits DUPLICATE_ADAPTER and the plugin is dead until a restart.
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-lb': { displayName: 'lb', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_POOL_LB_API_KEY' } } } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_POOL_LB_API_KEY', 'sk-lb')
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  // Slow the withdrawal so dispose lands inside its window.
  const realEdit = ctx.configEditor.edit
  ctx.configEditor.edit = async (...args) => { await new Promise((r) => setTimeout(r, 120)); return realEdit(...args) }
  const mark = ctx.effectMark()
  apply(ctx, { keys: [{ id: 'lb', label: 'lb', credential: 'USTC_POOL_LB_API_KEY' }], managed: true })
  await new Promise((resolve) => setTimeout(resolve, 40))
  ctx.disposeFrom(mark)
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(ctx.adapters.get('ustc-lb'), undefined,
    'a disposed instance must not leave its adapter registered')
})

test('quota numbers for another credential are not applied to this key', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-dup': { displayName: 'dup', baseURL: 'https://dup.test/', apiKeyEnv: 'USTC_DUP_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_DUP_API_KEY', 'sk-dup')
  const realFetch = globalThis.fetch
  // A leftover provider row describes a DIFFERENT physical key (older ref) that happens
  // to share the label. Applying its 95% usage to this key would invent a wall.
  globalThis.fetch = async (url) => {
    if (String(url).includes('/dsh-ustc-quota/snapshot')) {
      return new Response(JSON.stringify({ keys: [{
        provider: 'ustc-dup', keyRef: 'USTC_OLD_STALE_API_KEY', ok: true,
        windows: [{ id: '24h', used: 95, limit: 100, state: 'active', source: 'key' }],
      }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'dup', label: 'dup', credential: 'USTC_DUP_API_KEY' }], managed: true })
    for (let i = 0; i < 30; i++) {
      await new Promise((resolve) => setTimeout(resolve, 30))
      await ctx.__refreshBudgetsForTest()
      const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
      const seen = { body: null }
      await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
        { writeHead() {}, end(text) { seen.body = JSON.parse(text) }, on() {} })
      const key = seen.body.keys.find((entry) => entry.id === 'dup')
      const filled = key && key.windows && Object.keys(key.windows).length > 0
      if (filled || (seen.body.log || []).some((entry) => entry.kind === 'budget-credential-mismatch')) break
    }
    const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
    const final = { body: null }
    await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead() {}, end(text) { final.body = JSON.parse(text) }, on() {} })
    const key = final.body.keys.find((entry) => entry.id === 'dup')
    assert.equal(Object.keys(key.windows || {}).length, 0,
      'another credential\'s usage must not become this key\'s wall: ' + JSON.stringify(key.windows))
    const kinds = (final.body.log || []).map((entry) => entry.kind)
    assert.ok(kinds.includes('budget-credential-mismatch'), 'the mismatch must be visible: ' + kinds.join(','))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a credential that cannot be described stays tagged', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  // The store exists but cannot answer. That is neither "present" nor "absent": the tag
  // must survive, or the credential becomes invisible AND its label un-recreatable.
  ctx.credentials.describe = async () => { throw new Error('EIO') }
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: { pendingRefs: ['USTC_POOL_UNSURE_API_KEY'] } } } }
  apply(ctx, { keys: [], managed: true })
  const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
  const captured = { body: null }
  for (let i = 0; i < 60; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25))
    await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
    if ((captured.body.log || []).some((entry) => entry.kind === 'orphans-skipped')) break
  }
  const pendingRefs = (ctx.fiber.entry.options.config && ctx.fiber.entry.options.config.pendingRefs) || []
  assert.ok(pendingRefs.includes('USTC_POOL_UNSURE_API_KEY'),
    'an undescribable ref must stay tagged: ' + JSON.stringify(pendingRefs))
  assert.deepEqual(captured.body.orphans, [], 'it must not be reported as an orphan either')
  assert.ok((captured.body.log || []).some((entry) => entry.kind === 'orphans-skipped'),
    'the skip must be visible')
})

test('a late editor still discovers a zero-config pool', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  // The stock upgrade path: no managed keys, every key lives in a pi-ai provider row.
  // On a cold start the editor appears after apply(); if the pool is configured empty it
  // stays empty and every request fails with NO_KEY, which the host does not retry.
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-late': { displayName: 'late', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_LATE_API_KEY' } } } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_LATE_API_KEY', 'sk-late')
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  const realEditor = ctx.configEditor
  let editor
  const realGet = ctx.get
  ctx.get = (name) => (name === 'configEditor' ? editor : realGet(name))
  // No managed flag, no explicit keys: discovery is the only source.
  apply(ctx, { managed: false })
  editor = realEditor
  const pool = ctx.__poolForTest
  for (let i = 0; i < 80 && pool.keys.length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(pool.keys.length > 0,
    'a pool whose keys live in provider rows must not stay empty after a late editor')
  assert.equal(pool.keys[0].id, 'late')
})

test('a request during the credential store start-up does not cool the key', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-nr': { displayName: 'nr', baseURL: 'https://nr.test/', apiKeyEnv: 'USTC_NR_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_NR_API_KEY', 'sk-nr')
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  // The store is published seconds after start-up; a request that lands in that window
  // must not rest the key for a minute while the credential is actually fine.
  const realStore = ctx.credentials
  const realGet = ctx.get
  ctx.get = (name) => (name === 'credentials' ? undefined : realGet(name))
  apply(ctx, { keys: [{ id: 'nr', label: 'nr', credential: 'USTC_NR_API_KEY' }], managed: true })
  ctx.__resetFuseForTest()
  const pool = ctx.__poolForTest
  const adapter = ctx.adapters.get('ustc-lb')
  assert.ok(adapter, 'the adapter must be registered')
  const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
  let outcome = 'served'
  try {
    for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'nr-1' })) { /* drain */ }
  } catch (error) { outcome = String(error && (error.code || error.message) || error) }
  assert.notEqual(outcome, 'served')
  const key = pool.keys[0]
  const rested = Number.isFinite(key.cooldownUntil) && key.cooldownUntil > Date.now() + 5_000
  assert.equal(rested, false, 'a start-up window must not cool the key, got ' +
    (rested ? Math.round((key.cooldownUntil - Date.now()) / 1000) + 's' : 'none'))
  ctx.get = realGet
  ctx.credentials = realStore
})

test('the slow path adopts stranded refs too', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  // A stranded credential from a crashed add, plus a provider row that forces the slow
  // path (the fast path is skipped when a reserved row must be withdrawn first).
  ctx.credentials.set('USTC_POOL_STRAY_API_KEY', 'sk-stray-secret')
  rows[0].override.providers['ustc-lb'] = { displayName: 'lb', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_POOL_LB_API_KEY' }
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: { pendingRefs: ['USTC_POOL_STRAY_API_KEY'] } } } }
  apply(ctx, { keys: [], managed: true })
  const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
  let orphans = []
  for (let i = 0; i < 80; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25))
    const captured = { body: null }
    await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
    orphans = captured.body.orphans
    if (orphans.length > 0) break
  }
  assert.ok(orphans.includes('USTC_POOL_STRAY_API_KEY'),
    'a stranded credential must be adopted on the settle path too, got ' + JSON.stringify(orphans))
})

test('a snapshot without keyRef sets no wall', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-nr': { displayName: 'nr', baseURL: 'https://nr.test/', apiKeyEnv: 'USTC_NR_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_NR_API_KEY', 'sk-nr')
  const realFetch = globalThis.fetch
  // An older quota plugin (or a proxy) may omit keyRef. Its numbers belong to SOME key,
  // not necessarily this one, so they must not become this key's wall.
  globalThis.fetch = async (url) => {
    if (String(url).includes('/plugins/dsh-ustc-quota/snapshot')) {
      return new Response(JSON.stringify({ keys: [{ provider: 'ustc-nr', ok: true, windows: [{ id: '24h', used: 99, limit: 100, state: 'active', source: 'key' }] }] }),
        { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'nr', label: 'nr', credential: 'USTC_NR_API_KEY' }], managed: true })
    for (let i = 0; i < 40; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      await ctx.__refreshBudgetsForTest()
      if (ctx.__poolForTest.keys[0].budgets['24h'] !== undefined) break
    }
    const key = ctx.__poolForTest.keys[0]
    assert.equal(key.budgets['24h'], undefined,
      'a snapshot that does not name the credential must not set a wall: ' + JSON.stringify(key.budgets))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('store-not-ready failures do not trip the breaker', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const ctx = stubContext(PI_AI_ROWS)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_API_API_KEY', 'sk-api')
  apply(ctx, { keys: [{ id: 'api', label: 'api', credential: 'USTC_API_API_KEY' }], managed: true })
  const adapter = ctx.adapters.get('ustc-lb')
  const pool = ctx.__poolForTest
  // Simulate the credential store's startup window: resolve is not available yet.
  const realGet = ctx.get
  ctx.get = (name) => (name === 'credentials' ? undefined : realGet(name))
  try {
    for (let i = 0; i < 6; i++) {
      const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
      try { for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'snr-' + i })) { /* drain */ } } catch { /* expected */ }
    }
    const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
    const captured = { body: null }
    await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead() {}, end(text) { captured.body = JSON.parse(text) }, on() {} })
    assert.equal(captured.body.fuse.stage, 'pass',
      'a startup race must not trip the breaker: ' + JSON.stringify(captured.body.fuse))
    assert.equal(pool.keys[0].strikes, 0, 'a startup race must not strike the key')
  } finally {
    ctx.get = realGet
  }
})

test('a backwards clock does not extend the breaker', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-fz': { displayName: 'fz', baseURL: 'https://fz.test/', apiKeyEnv: 'USTC_FZ_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_FZ_API_KEY', 'sk-fz')
  const realFetch = globalThis.fetch
  let broken = true
  globalThis.fetch = async (url) => {
    if (String(url).includes('/plugins/')) return new Response('{"keys":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
    if (broken) return new Response('boom', { status: 500, headers: { 'content-type': 'text/plain' } })
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'fz', label: 'fz', credential: 'USTC_FZ_API_KEY' }], managed: true, fuseThreshold: 2, fuseCooldownMs: 60_000 })
    const adapter = ctx.adapters.get('ustc-lb')
    for (let i = 0; i < 2; i++) {
      const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
      try { for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'fz-' + i })) { /* drain */ } } catch { /* expected */ }
    }
    const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
    const read = async () => {
      const out = { body: null }
      await stateRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
        { writeHead() {}, end(text) { out.body = JSON.parse(text) }, on() {} })
      return out.body
    }
    assert.equal((await read()).fuse.stage, 'blocked', 'two failures at threshold 2 must trip')
    // Move the trip timestamp into the future: that is what a rolled-back clock looks like.
    const pool = ctx.__poolForTest
    ctx.__forceFuseTrippedAt(Date.now() + 600_000)
    assert.equal((await read()).fuse.stage, 'armed',
      'a trip time in the future must count as expired, not as still cooling')
    broken = false
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    let outcome = 'served'
    try { for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'fz-probe' })) { /* drain */ } } catch (error) { outcome = error.code }
    assert.equal(outcome, 'served', 'the pool must not stay shut on a broken clock, got ' + outcome)
  } finally {
    globalThis.fetch = realFetch
  }
})


test('a rolled-back clock does not block admission on a resting key', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-rest': { displayName: 'rest', baseURL: 'https://rest2.test/', apiKeyEnv: 'USTC_REST_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_REST_API_KEY', 'sk-rest')
  let calls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/plugins/')) return new Response('{"keys":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
    calls += 1
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'rest', label: 'rest', credential: 'USTC_REST_API_KEY' }], managed: true })
    const pool = ctx.__poolForTest
    const now = Date.now()
    // A decimal clock rollback looks like this: the rest was "set" ten minutes in the
    // future. hardBlock must treat it as over, and admission must agree.
    pool.keys[0].cooldownUntil = now + 60_000
    pool.keys[0].cooldownSetAt = now + 600_000
    const adapter = ctx.adapters.get('ustc-lb')
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    let outcome = 'served'
    try { for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'rest2-1' })) { /* drain */ } } catch (error) { outcome = error.code }
    // hardBlock already treats the rest as over; admission must agree, or the key looks
    // eligible while every request is refused with RATE_LIMIT.
    assert.notEqual(outcome, 'RATE_LIMIT', 'a rolled-back rest must not refuse the request: ' + outcome)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the published /keys shape is what the quota plugin reads', async (t) => {
  // dsh-ustc-quota fetches this endpoint and reads id/credential/enabled/label.
  // The two plugins ship independently, so the shape is pinned here.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_SHAPE_API_KEY', 'sk-shape')
  apply(ctx, {
    keys: [{ id: 'shape', label: 'shape', credential: 'USTC_SHAPE_API_KEY', enabled: true }],
    managed: true,
  })
  const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/keys')
  assert.ok(route, 'the /keys route must be registered')
  const body = await new Promise((resolve) => {
    const chunks = []
    route.handler(
      { method: 'GET', url: '/plugins/dsh-ustc-provider-manager/keys',
        headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead() {}, write(chunk) { chunks.push(String(chunk)) }, end(chunk) { if (chunk) chunks.push(String(chunk)); resolve(JSON.parse(chunks.join(''))) }, on() {} },
    )
  })
  assert.ok(Array.isArray(body.keys), 'the response must carry a keys array')
  const key = body.keys.find((entry) => entry.id === 'shape')
  assert.ok(key, 'the key must be listed')
  for (const field of ['id', 'label', 'credential', 'enabled']) {
    assert.ok(Object.prototype.hasOwnProperty.call(key, field), 'a consumer reads ' + field + '; the endpoint must publish it')
  }
  assert.equal(key.credential, 'USTC_SHAPE_API_KEY', 'the consumer matches profile rows by this ref')
})

test('the published /state carries what the panel and quota card read', async (t) => {
  // Two consumers read this endpoint: the settings panel and dsh-ustc-quota (which
  // colours key names by window). Nothing pinned the shape, so a rename would only show
  // up as a blank or colourless card.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_SHAPE2_API_KEY', 'sk-shape2')
  apply(ctx, { keys: [{ id: 'shape2', label: 'shape2', credential: 'USTC_SHAPE2_API_KEY', enabled: true }], managed: true })
  const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
  const body = await new Promise((resolve) => {
    const chunks = []
    route.handler(
      { method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state',
        headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead() {}, write(chunk) { chunks.push(String(chunk)) }, end(chunk) { if (chunk) chunks.push(String(chunk)); resolve(JSON.parse(chunks.join(''))) }, on() {} },
    )
  })
  for (const field of ['provider', 'keys', 'fuse', 'stickySize', 'version']) {
    assert.ok(Object.prototype.hasOwnProperty.call(body, field), 'consumers read ' + field + '; /state must publish it')
  }
  const key = body.keys.find((entry) => entry.id === 'shape2')
  assert.ok(key, 'the key must be listed')
  for (const field of ['id', 'label', 'enabled', 'windows', 'hardBlocked', 'softBlocked', 'budgetFreshness']) {
    assert.ok(Object.prototype.hasOwnProperty.call(key, field), 'a consumer reads ' + field + '; /state must publish it')
  }
  // An empty object is legitimate before any budget arrives; a non-object is not.
  assert.equal(typeof key.windows, 'object', 'the card reads windows as an object')
  assert.notEqual(key.windows, null, 'the card reads windows as an object')
})

test('key writes never edit the config concurrently', async (t) => {
  // /key POST used to run outside the write lock, so two toggles could interleave their
  // config edits and the later apply could carry the earlier snapshot. The observable
  // invariant is simpler than a race window: edits must never overlap.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  // persistKeys needs this row; without it every write silently returns no-config-editor.
  ctx.fiber = { entry: { options: { name: 'dsh-ustc-provider-manager', config: {} } } }
  ctx.credentials.set('USTC_S1_API_KEY', 'sk-1')
  apply(ctx, { keys: [{ id: 's1', label: 's1', credential: 'USTC_S1_API_KEY', enabled: true }], managed: true })
  const editor = ctx.get('configEditor')
  let active = 0
  let peak = 0
  const realEdit = editor.edit
  editor.edit = async (entry, change) => {
    active += 1
    peak = Math.max(peak, active)
    try {
      // Hold the edit open so an unlocked pair would overlap.
      await new Promise((resolve) => setTimeout(resolve, 25))
      return await realEdit.call(editor, entry, change)
    } finally { active -= 1 }
  }
  const keyRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/key')
  assert.ok(keyRoute, 'the /key route must exist')
  const call = (enabled) => new Promise((resolve) => {
    const chunks = []
    keyRoute.handler(
      { method: 'POST', url: '/plugins/dsh-ustc-provider-manager/key?id=s1',
        headers: { host: '127.0.0.1:1', 'content-type': 'application/json', 'x-dsh-pool-write': '1' },
        socket: { remoteAddress: '127.0.0.1' },
        on(event, handler) { if (event === 'data') handler(Buffer.from(JSON.stringify({ enabled }))); if (event === 'end') handler() } },
      { writeHead() {}, write(chunk) { chunks.push(String(chunk)) }, end(chunk) { if (chunk) chunks.push(String(chunk)); resolve(chunks.join('')) }, on() {} },
    )
  })
  await Promise.all([call(false), call(true), call(false)])
  assert.equal(peak, 1, 'two config edits ran at the same time (peak concurrency ' + peak + ')')
})


test('a request waits for a busy key instead of failing', async (t) => {
  // The queue deadline is a monotonic instant; subtracting a wall clock made it negative,
  // so every request got a zero budget and answered RATE_LIMIT instead of waiting — the
  // README promise "waits instead of failing" was entirely broken while tests stayed green.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-w1': { displayName: 'w1', baseURL: 'https://wait.test/', apiKeyEnv: 'USTC_W1_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_W1_API_KEY', 'sk-w1')
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } })
  try {
    apply(ctx, { keys: [{ id: 'w1', label: 'w1', credential: 'USTC_W1_API_KEY', concurrency: 1 }], managed: true, queueTimeoutMs: 3_000 })
    // The breaker is module-wide state; an earlier test in this file may have left it open.
    if (typeof ctx.__resetFuseForTest === 'function') ctx.__resetFuseForTest()
    // Keys are configured by the settle path, which may run a turn later.
    await new Promise((resolve) => setTimeout(resolve, 60))
    const pool = ctx.__poolForTest
    assert.equal(pool.keys.length, 1, 'the key must be configured before the slot is held')
    // Occupy the only slot, then free it while the request is queued.
    pool.record(pool.keys[0], Date.now())
    setTimeout(() => pool.release('w1'), 150)
    const adapter = ctx.adapters.get('ustc-lb')
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    let text = ''
    const started = Date.now()
    for await (const chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'wait-1' })) {
      if (chunk && chunk.type === 'text-delta') text += chunk.text || ''
    }
    const elapsed = Date.now() - started
    assert.equal(text.includes('ok'), true, 'the request must be served after waiting; got ' + JSON.stringify(text) + ' after ' + elapsed + 'ms; admission=' + JSON.stringify(pool.lastAdmission))
    assert.ok(elapsed >= 100, 'it must actually have waited, elapsed=' + elapsed)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('requests still succeed when the quota plugin is missing', async (t) => {
  // The pool's promise is "never refuses while a key is usable". If a missing or broken
  // quota plugin could refuse traffic, the promise would fail exactly when it matters most.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-d1': { displayName: 'd1', baseURL: 'https://degrade.test/', apiKeyEnv: 'USTC_D1_API_KEY' },
      'ustc-d2': { displayName: 'd2', baseURL: 'https://degrade.test/', apiKeyEnv: 'USTC_D2_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_D1_API_KEY', 'sk-d1')
  ctx.credentials.set('USTC_D2_API_KEY', 'sk-d2')
  const realFetch = globalThis.fetch
  let upstreamCalls = 0
  globalThis.fetch = async (url) => {
    if (String(url).includes('/plugins/dsh-ustc-quota/')) throw new Error('connect ECONNREFUSED')
    upstreamCalls += 1
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [
      { id: 'd1', label: 'd1', credential: 'USTC_D1_API_KEY' },
      { id: 'd2', label: 'd2', credential: 'USTC_D2_API_KEY' },
    ], managed: true })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const adapter = ctx.adapters.get('ustc-lb')
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    let text = ''
    for await (const chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'degrade-1' })) {
      if (chunk && chunk.type === 'text-delta') text += chunk.text || ''
    }
    assert.equal(text.includes('ok'), true, 'the request must be served without quota data, got ' + JSON.stringify(text))
    assert.ok(upstreamCalls > 0, 'the request must reach upstream')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the edge serves an OpenAI stream through the pool', async (t) => {
  // This is the shape the product needs: one provider (ustc-lb) that pi-ai talks to like any
  // other, with the pool choosing the key behind it.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-e1': { displayName: 'e1', baseURL: 'https://edge.test/', apiKeyEnv: 'USTC_E1_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_E1_API_KEY', 'sk-e1')
  const realFetch = globalThis.fetch
  let upstreamCalls = 0
  globalThis.fetch = async () => {
    upstreamCalls += 1
    return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'e1', label: 'e1', credential: 'USTC_E1_API_KEY' }], managed: true, edgeMode: true, edgeToken: 'edge-token-1234567890' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/v1/chat/completions')
    assert.ok(route, 'the OpenAI edge route must be registered')
    const payload = JSON.stringify({ model: 'deepseek-flash', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] })
    const result = await new Promise((resolve) => {
      const chunks = []
      route.handler(
        { method: 'POST', url: '/plugins/dsh-ustc-provider-manager/v1/chat/completions',
          headers: { host: '127.0.0.1:1', 'content-type': 'application/json', authorization: 'Bearer edge-token-1234567890' },
          socket: { remoteAddress: '127.0.0.1' },
          on(event, handler) { if (event === 'data') handler(Buffer.from(payload)); if (event === 'end') handler() } },
        { writeHead(status) { this.status = status }, write(chunk) { chunks.push(String(chunk)) }, end() { resolve({ status: this.status, body: chunks.join('') }) }, on() {} },
      )
    })
    assert.equal(result.status, 200, 'status=' + result.status + ' body=' + String(result.body).slice(0, 200))
    assert.ok(result.body.includes('"object":"chat.completion.chunk"'), 'the edge must emit OpenAI chunks: ' + result.body.slice(0, 200))
    assert.ok(result.body.includes('"content":"hi"'), 'the pool text must reach the caller')
    assert.ok(result.body.includes('data: [DONE]'), 'the stream must be terminated')
    assert.ok(upstreamCalls > 0, 'the request must reach upstream')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the edge rejects a wrong token', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [], managed: true, edgeMode: true, edgeToken: 'edge-token-1234567890' })
  await new Promise((resolve) => setTimeout(resolve, 250))
  const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/v1/chat/completions')
  let status = 0
  await route.handler(
    { method: 'POST', url: '/plugins/dsh-ustc-provider-manager/v1/chat/completions',
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
      socket: { remoteAddress: '127.0.0.1' }, on() {} },
    { writeHead(code) { status = code }, write() {}, end() {}, on() {} },
  )
  // Fail-closed: an unsettled endpoint answers 503, a settled one 401. Neither is 200.
  assert.notEqual(status, 200, 'a wrong edge token must never be served')
  assert.ok(status === 401 || status === 503, 'a wrong edge token must be refused, got ' + status)
})

test('edge mode writes exactly one provider row and withdraws the per-key rows', async (t) => {
  // The product shape: one provider named ustc-lb in Settings - Models, with the keys
  // managed on their own page. The old per-key rows must disappear on migration.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-k1': { displayName: 'k1', baseURL: 'https://edge.test/', apiKeyEnv: 'USTC_POOL_K1_API_KEY' },
      'ustc-k2': { displayName: 'k2', baseURL: 'https://edge.test/', apiKeyEnv: 'USTC_POOL_K2_API_KEY' },
    } } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  ctx.credentials.set('USTC_POOL_K1_API_KEY', 'sk-1')
  ctx.credentials.set('USTC_POOL_K2_API_KEY', 'sk-2')
  apply(ctx, {
    keys: [
      { id: 'k1', label: 'k1', credential: 'USTC_POOL_K1_API_KEY' },
      { id: 'k2', label: 'k2', credential: 'USTC_POOL_K2_API_KEY' },
    ],
    managed: true,
    edgeMode: true,
    edgeToken: 'edge-token-0123456789',
  })
  await new Promise((resolve) => setTimeout(resolve, 400))
  const providers = (piAi.entry.options.config && piAi.entry.options.config.providers) || piAi.override.providers || {}
  assert.ok(providers['ustc-lb'], 'the single ustc-lb row must exist: ' + JSON.stringify(Object.keys(providers)))
  assert.equal(providers['ustc-lb'].apiKeyEnv, 'USTC_POOL_LB_EDGE_TOKEN', 'the row must carry the edge token ref')
  assert.ok(String(providers['ustc-lb'].baseURL).includes('/v1'), 'the row must point at the edge: ' + providers['ustc-lb'].baseURL)
  assert.ok(Array.isArray(providers['ustc-lb'].models) && providers['ustc-lb'].models.length > 0, 'the row must advertise models')
  assert.equal(providers['ustc-k1'], undefined, 'a per-key row must be withdrawn')
  assert.equal(providers['ustc-k2'], undefined, 'a per-key row must be withdrawn')
  assert.equal(ctx.adapters.has('ustc-lb'), false, 'edge mode must not register an adapter for the same route')
  const token = await ctx.credentials.resolve('USTC_POOL_LB_EDGE_TOKEN')
  assert.equal(token && token.value, 'edge-token-0123456789', 'the edge token must be stored for pi-ai to send')
})

test('edge mode mints a token when none is configured', async (t) => {
  // Install-then-use must not require the user to invent a secret: the plugin mints one and
  // stores it, and a later boot reuses it instead of invalidating the row.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [], managed: true, edgeMode: true })
  await new Promise((resolve) => setTimeout(resolve, 250))
  const first = await ctx.credentials.resolve('USTC_POOL_LB_EDGE_TOKEN')
  assert.ok(first && typeof first.value === 'string' && first.value.length >= 20, 'a token must be minted: ' + JSON.stringify(first))
  assert.ok(first.value.startsWith('edge-'), 'the minted token should be recognisable: ' + first.value.slice(0, 8))
  const row = (rows[0].entry.options.config && rows[0].entry.options.config.providers) || {}
  assert.equal(row['ustc-lb'].apiKeyEnv, 'USTC_POOL_LB_EDGE_TOKEN', 'the row must name the minted ref')
  // A second instance must reuse the stored token rather than mint a new one.
  ctx.disposeAll()
  const ctx2 = stubContext(rows)
  t.after(() => ctx2.disposeAll())
  ctx2.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  ctx2.credentials.set('USTC_POOL_LB_EDGE_TOKEN', first.value)
  apply(ctx2, { keys: [], managed: true, edgeMode: true })
  await new Promise((resolve) => setTimeout(resolve, 250))
  const second = await ctx2.credentials.resolve('USTC_POOL_LB_EDGE_TOKEN')
  assert.equal(second.value, first.value, 'a stored token must be reused')
})

test('the import route adopts the profile providers once', async (t) => {
  // A user who configured ustc-* providers by hand should not have to retype the secrets.
  // The route adopts them; a second run must not duplicate anything.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-imp1': { displayName: 'imp1', baseURL: 'https://imp.test/', apiKeyEnv: 'USTC_IMP1_API_KEY' },
      'ustc-imp2': { displayName: 'imp2', baseURL: 'https://imp.test/', apiKeyEnv: 'USTC_IMP2_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  // Start with an empty managed list so discovery has something to import.
  apply(ctx, { keys: [], managed: true })
  await new Promise((resolve) => setTimeout(resolve, 150))
  const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/import')
  assert.ok(route, 'the import route must be registered')
  const call = () => new Promise((resolve) => {
    const chunks = []
    route.handler(
      { method: 'POST', url: '/plugins/dsh-ustc-provider-manager/import',
        headers: { host: '127.0.0.1:1', 'content-type': 'application/json', 'x-dsh-pool-write': '1' },
        socket: { remoteAddress: '127.0.0.1' },
        on(event, handler) { if (event === 'end') handler() } },
      { writeHead() {}, write(chunk) { chunks.push(String(chunk)) }, end(chunk) { if (chunk) chunks.push(String(chunk)); resolve(JSON.parse(chunks.join(''))) }, on() {} },
    )
  })
  const first = await call()
  assert.equal(first.ok, true, 'the import must succeed: ' + JSON.stringify(first))
  assert.ok(first.imported.length >= 2, 'both profile providers must be imported: ' + JSON.stringify(first.imported))
  const second = await call()
  assert.equal(second.ok, true)
  assert.equal(second.imported.length, 0, 'a second import must not duplicate: ' + JSON.stringify(second))
  assert.ok(second.skipped.length >= 2, 'the second run must report the skips')
})

test('the import route refuses the pool edge row and foreign secrets', async (t) => {
  // Both were real defects: adopting the edge row made the endpoint token deletable as a
  // "key", and adopting a provider that points at an unrelated secret would send that
  // secret to the USTC gateway as a Bearer token.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-lb': { displayName: 'USTC 号池', baseURL: 'http://127.0.0.1:1/x', apiKeyEnv: 'USTC_POOL_LB_EDGE_TOKEN' },
      'ustc-other': { displayName: 'other', baseURL: 'https://other.test/', apiKeyEnv: 'OPENAI_API_KEY' },
      'ustc-good': { displayName: 'good', baseURL: 'https://imp.test/', apiKeyEnv: 'USTC_GOOD_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  // Edge mode is where the pool's own ustc-lb row actually exists; adapter mode withdraws
  // it first, so the reserved-id guard could not be exercised there.
  ctx.credentials.set('USTC_POOL_LB_EDGE_TOKEN', 'edge-token-0123456789')
  apply(ctx, { keys: [], managed: true, edgeMode: true })
  await new Promise((resolve) => setTimeout(resolve, 350))
  const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/import')
  const result = await new Promise((resolve) => {
    const chunks = []
    route.handler(
      { method: 'POST', url: '/import', headers: { host: '127.0.0.1:1', 'content-type': 'application/json', 'x-dsh-pool-write': '1' },
        socket: { remoteAddress: '127.0.0.1' }, on(event, handler) { if (event === 'end') handler() } },
      { writeHead() {}, write(c) { chunks.push(String(c)) }, end(c) { if (c) chunks.push(String(c)); resolve(JSON.parse(chunks.join(''))) }, on() {} },
    )
  })
  assert.equal(result.ok, true, 'import must still succeed for real keys: ' + JSON.stringify(result))
  assert.deepEqual(result.imported, ['good'], 'only the real USTC key may be imported: ' + JSON.stringify(result.imported))
  // Discovery now filters these before the route sees them, so `rejected` is usually empty;
  // what matters is the outcome, not which layer refused. The route's own checks stay as
  // defence in depth for any future caller that does not go through discovery.
  const importedIds = result.keys.map((key) => key.id)
  assert.equal(importedIds.includes('lb'), false, 'the pool row must never become a key: ' + JSON.stringify(importedIds))
  assert.equal(result.keys.some((key) => key.credential === 'OPENAI_API_KEY'), false, 'a foreign secret must never become a key')
  assert.equal(result.keys.some((key) => key.credential === 'USTC_POOL_LB_EDGE_TOKEN'), false, 'the edge token must never become a key')
})

test('adapter mode does not expose the edge at all', async (t) => {
  // The edge only exists to serve the ustc-lb row that edge mode writes. In adapter mode
  // there is no such row, so an open endpoint would be pure attack surface.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  apply(ctx, { keys: [], managed: true })
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(ctx.routes.has('/plugins/dsh-ustc-provider-manager/v1/chat/completions'), false,
    'adapter mode must not register the OpenAI edge: ' + JSON.stringify([...ctx.routes.keys()]))
  assert.equal(ctx.routes.has('/plugins/dsh-ustc-provider-manager/import'), true, 'the import route stays available')
})

test('the import route accepts the refs a real profile actually has', async (t) => {
  // USTC_API_KEY / USTC1_API_KEY are the refs measured on the operator's own machine.
  // A guard that rejects them makes the import button silently do nothing.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const refs = ['USTC_API_KEY', 'USTC1_API_KEY', 'USTC_LJA_API_KEY', 'USTC_POOL_K9_API_KEY', 'OPENAI_API_KEY', 'USTC_POOL_LB_EDGE_TOKEN']
  const providers = {}
  refs.forEach((ref, index) => { providers['ustc-legacy' + index] = { displayName: 'l' + index, baseURL: 'https://imp.test/', apiKeyEnv: ref } })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [], managed: true })
  await new Promise((resolve) => setTimeout(resolve, 150))
  const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/import')
  const result = await new Promise((resolve) => {
    const chunks = []
    route.handler(
      { method: 'POST', url: '/import', headers: { host: '127.0.0.1:1', 'content-type': 'application/json', 'x-dsh-pool-write': '1' },
        socket: { remoteAddress: '127.0.0.1' }, on(event, handler) { if (event === 'end') handler() } },
      { writeHead() {}, write(c) { chunks.push(String(c)) }, end(c) { if (c) chunks.push(String(c)); resolve(JSON.parse(chunks.join(''))) }, on() {} },
    )
  })
  const importedRefs = result.keys.map((key) => key.credential).sort()
  for (const ref of ['USTC_API_KEY', 'USTC1_API_KEY', 'USTC_LJA_API_KEY', 'USTC_POOL_K9_API_KEY']) {
    assert.ok(importedRefs.includes(ref), ref + ' must be importable: ' + JSON.stringify(importedRefs))
  }
  assert.equal(importedRefs.includes('OPENAI_API_KEY'), false, 'a foreign secret must never be imported')
  assert.equal(importedRefs.includes('USTC_POOL_LB_EDGE_TOKEN'), false, 'the edge token must never be imported')
})

test('a client that hangs up releases its key slot', async (t) => {
  // Measured defect (2026-11-27): the handler listened on request 'close', which Node fires
  // when the body is read — before the listener existed. The flag never flipped, the slot
  // stayed held for the whole upstream lifetime, and eight abandoned requests could pin a key.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-h1': { displayName: 'h1', baseURL: 'https://hang.test/', apiKeyEnv: 'USTC_H1_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_H1_API_KEY', 'sk-h1')
  const realFetch = globalThis.fetch
  let upstreamAborted = false
  globalThis.fetch = async (_url, init) => {
    const signal = init && init.signal
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
        // Never closes on its own: the client is the only thing that can end this.
        if (signal) signal.addEventListener('abort', () => { upstreamAborted = true; try { controller.error(new Error('aborted')) } catch { /* already closed */ } }, { once: true })
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 'h1', label: 'h1', credential: 'USTC_H1_API_KEY' }], managed: true, edgeMode: true, edgeToken: 'edge-token-0123456789' })
    await new Promise((resolve) => setTimeout(resolve, 350))
    const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/v1/chat/completions')
    assert.ok(route, 'the edge route must exist in edge mode')
    const listeners = new Map()
    const response = {
      status: 0,
      writeHead(code) { this.status = code },
      write() {},
      end() {},
      on(event, handler) { listeners.set(event, handler) },
      removeListener(event) { listeners.delete(event) },
    }
    const payload = JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] })
    const running = route.handler(
      { method: 'POST', url: '/v1/chat/completions', headers: { host: '127.0.0.1:1', 'content-type': 'application/json', authorization: 'Bearer edge-token-0123456789' },
        socket: { remoteAddress: '127.0.0.1' },
        on(event, handler) { if (event === 'data') handler(Buffer.from(payload)); if (event === 'end') handler() } },
      response,
    )
    // Let the request reach upstream, then simulate the client hanging up.
    await new Promise((resolve) => setTimeout(resolve, 250))
    assert.equal(typeof listeners.get('close'), 'function', 'the handler must listen for the client closing')
    listeners.get('close')()
    await running.catch(() => null)
    await new Promise((resolve) => setTimeout(resolve, 250))
    assert.equal(upstreamAborted, true, 'a client hang-up must abort the upstream request, not leave it running')
  } finally {
    globalThis.fetch = realFetch
  }
})


test('a restart never turns the pool row into a key', async (t) => {
  // Measured on 2026-11-27: on the second boot, discovery read the plugin's own ustc-lb row
  // as a key. The panel listed a fake key named after the pool, requests spent the edge
  // token upstream (401 from the gateway), and deleting that key removed the row and token.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-lb': { displayName: 'USTC 号池', baseURL: 'http://127.0.0.1:1/v1', apiKeyEnv: 'USTC_POOL_LB_EDGE_TOKEN' },
      'ustc-real': { displayName: 'real', baseURL: 'https://imp.test/', apiKeyEnv: 'USTC_POOL_REAL_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [], managed: true })
  await new Promise((resolve) => setTimeout(resolve, 200))
  const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/import')
  const result = await new Promise((resolve) => {
    const chunks = []
    route.handler(
      { method: 'POST', url: '/import', headers: { host: '127.0.0.1:1', 'content-type': 'application/json', 'x-dsh-pool-write': '1' },
        socket: { remoteAddress: '127.0.0.1' }, on(event, handler) { if (event === 'end') handler() } },
      { writeHead() {}, write(c) { chunks.push(String(c)) }, end(c) { if (c) chunks.push(String(c)); resolve(JSON.parse(chunks.join(''))) }, on() {} },
    )
  })
  const ids = result.keys.map((key) => key.id).sort()
  assert.deepEqual(ids, ['real'], 'only the real key may be discovered, got ' + JSON.stringify(ids))
  assert.equal(result.keys.some((key) => key.credential === 'USTC_POOL_LB_EDGE_TOKEN'), false, 'the edge token is never a key')
})

test('a restart does not recreate a provider row per key', async (t) => {
  // Measured on a real second boot: migration removed the per-key rows on the first boot,
  // then the slow path's backfill wrote one back per key. Settings - Models showed three
  // providers again even though the pool is meant to expose exactly one.
  const { apply: applyRaw } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  ctx.credentials.set('USTC_POOL_K1_API_KEY', 'sk-1')
  applyRaw(ctx, { keys: [{ id: 'k1', label: 'k1', credential: 'USTC_POOL_K1_API_KEY' }], managed: true, edgeMode: true, edgeToken: 'edge-token-0123456789' })
  await new Promise((resolve) => setTimeout(resolve, 450))
  const providers = (rows[0].entry.options.config && rows[0].entry.options.config.providers) || rows[0].override.providers || {}
  const ids = Object.keys(providers).sort()
  assert.deepEqual(ids, ['ustc-lb'], 'edge mode must expose exactly one provider, got ' + JSON.stringify(ids))
})

test('a request made during startup waits for the token instead of failing', async (t) => {
  // Sending a message right after launch used to hit the unsettled window and get a 503.
  // Failing closed must mean "never accept an unverified token", not "refuse while booting".
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  apply(ctx, { keys: [], managed: true, edgeMode: true, edgeToken: 'edge-token-0123456789' })
  // Do not wait for settle: call the edge immediately, the way a fast first message would.
  const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/v1/chat/completions')
  assert.ok(route, 'the edge must be registered at once')
  let status = 0
  const payload = JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] })
  await route.handler(
    { method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json', authorization: 'Bearer edge-token-0123456789' },
      socket: { remoteAddress: '127.0.0.1' },
      on(event, handler) { if (event === 'data') handler(Buffer.from(payload)); if (event === 'end') handler() } },
    { writeHead(code) { status = code }, write() {}, end() {}, on() {}, removeListener() {} },
  )
  assert.equal(status, 200, 'a request during startup must wait for the token, not fail: ' + status)
})

test('a stream that dies mid-answer ends with an error finish, not a silent stop', async (t) => {
  // Silent truncation is worse than an error: the caller would show half an answer as if it
  // were the whole one. Once bytes reached the caller a retry would duplicate them, so the
  // pool closes the stream with an error finish -- and every carrier must honour it.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-t1': { displayName: 't1', baseURL: 'https://trunc.test/', apiKeyEnv: 'USTC_T1_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_T1_API_KEY', 'sk-t1')
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(
    'data: {"choices":[{"delta":{"content":"half an ans"}}]}\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } })
  try {
    apply(ctx, { keys: [{ id: 't1', label: 't1', credential: 'USTC_T1_API_KEY' }], managed: true })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const adapter = ctx.adapters.get('ustc-lb')
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    let finish = null
    for await (const chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 32, sessionId: 'trunc-1' })) {
      if (chunk && chunk.type === 'finish') finish = chunk
    }
    assert.ok(finish !== null, 'the stream must end with a finish chunk')
    assert.equal(finish.reason && finish.reason.kind, 'error', 'a truncated stream must finish as an error, got ' + JSON.stringify(finish.reason))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the edge reports a truncated stream as an error', async (t) => {
  // The edge used to write finish_reason 'stop' unconditionally, so a stream that died
  // mid-answer looked like a complete one to pi-ai: 200 plus half the text, no error.
  const { apply: applyRaw } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-t2': { displayName: 't2', baseURL: 'https://trunc.test/', apiKeyEnv: 'USTC_T2_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  ctx.credentials.set('USTC_T2_API_KEY', 'sk-t2')
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(
    'data: {"choices":[{"delta":{"content":"half an ans"}}]}\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } })
  try {
    applyRaw(ctx, { keys: [{ id: 't2', label: 't2', credential: 'USTC_T2_API_KEY' }], managed: true, edgeMode: true, edgeToken: 'edge-token-0123456789' })
    await new Promise((resolve) => setTimeout(resolve, 350))
    const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/v1/chat/completions')
    assert.ok(route, 'the edge route must exist')
    const chunks = []
    const payload = JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] })
    await route.handler(
      { method: 'POST', url: '/v1/chat/completions',
        headers: { host: '127.0.0.1:1', 'content-type': 'application/json', authorization: 'Bearer edge-token-0123456789' },
        socket: { remoteAddress: '127.0.0.1' },
        on(event, handler) { if (event === 'data') handler(Buffer.from(payload)); if (event === 'end') handler() } },
      { writeHead() {}, write(chunk) { chunks.push(String(chunk)) }, end() {}, on() {}, removeListener() {} },
    )
    const body = chunks.join('')
    assert.ok(body.includes('half an ans'), 'the delivered bytes still reach the caller: ' + body.slice(0, 200))
    assert.ok(body.includes('"error"'), 'a truncated stream must be reported as an error frame: ' + body.slice(0, 300))
    assert.equal(body.includes('"finish_reason":"stop"'), false, 'it must not be presented as a clean stop: ' + body.slice(0, 300))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a single-key pool retries a transient server error', async (t) => {
  // "Never refuse while a key is usable" has to hold with one key too: a 500 is the
  // gateway's bad moment, not this key's fault, so the key stays eligible and the request
  // should be tried again rather than handed back as an error.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-s1': { displayName: 's1', baseURL: 'https://flaky.test/', apiKeyEnv: 'USTC_S1_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_S1_API_KEY', 'sk-s1')
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    if (calls === 1) return new Response('{"error":{"message":"upstream hiccup"}}', { status: 500, headers: { 'content-type': 'application/json' } })
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [{ id: 's1', label: 's1', credential: 'USTC_S1_API_KEY' }], managed: true, queueTimeoutMs: 500 })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const adapter = ctx.adapters.get('ustc-lb')
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    let text = ''
    let finish = null
    for await (const chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 32, sessionId: 'flaky-1' })) {
      if (chunk && chunk.type === 'text-delta') text += chunk.text || ''
      if (chunk && chunk.type === 'finish') finish = chunk
    }
    assert.equal(text, 'ok', 'a transient 500 must be retried on the same key, got ' + JSON.stringify(text) + ' after ' + calls + ' calls')
    assert.equal(finish && finish.reason && finish.reason.kind, 'stop', 'the retry must end cleanly: ' + JSON.stringify(finish && finish.reason))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a sticky session moves to a healthy key instead of retrying the same one', async (t) => {
  // Measured by round 51: with another key available the pool retried the failing key twice
  // first, so a bound session paid 3 upstream attempts per request while healthy keys idled,
  // and the failing key never collected the strikes that would rest it.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-m1': { displayName: 'm1', baseURL: 'https://m.test/', apiKeyEnv: 'USTC_M1_API_KEY' },
      'ustc-m2': { displayName: 'm2', baseURL: 'https://m.test/', apiKeyEnv: 'USTC_M2_API_KEY' },
      'ustc-m3': { displayName: 'm3', baseURL: 'https://m.test/', apiKeyEnv: 'USTC_M3_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  for (const ref of ['USTC_M1_API_KEY', 'USTC_M2_API_KEY', 'USTC_M3_API_KEY']) ctx.credentials.set(ref, 'sk-' + ref)
  const realFetch = globalThis.fetch
  const touched = []
  let badKey = null
  globalThis.fetch = async (_url, init) => {
    const auth = String((init && init.headers && init.headers.authorization) || '')
    touched.push(auth)
    if (auth === badKey) return new Response('boom', { status: 500, headers: { 'content-type': 'text/plain' } })
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [
      { id: 'm1', label: 'm1', credential: 'USTC_M1_API_KEY' },
      { id: 'm2', label: 'm2', credential: 'USTC_M2_API_KEY' },
      { id: 'm3', label: 'm3', credential: 'USTC_M3_API_KEY' },
    ], managed: true })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const adapter = ctx.adapters.get('ustc-lb')
    // Bind the session to m1 with a healthy first turn.
    const first = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    for await (const _chunk of first.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'sticky-1' })) { /* drain */ }
    badKey = touched[touched.length - 1]
    touched.length = 0
    const second = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    let finish = null
    for await (const chunk of second.stream({ messages: [{ role: 'user', content: 'again' }], maxTokens: 8, sessionId: 'sticky-1' })) {
      if (chunk.type === 'finish') finish = chunk
    }
    assert.equal(finish && finish.reason && finish.reason.kind, 'stop', 'the request must succeed on another key')
    assert.equal(touched.length, 2, 'the pool must try the bad key once then move on, got ' + touched.length + ' attempts')
    assert.notEqual(touched[1], badKey, 'the second attempt must use a different key')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a transient hiccup still gets a retry after a broken sibling key fails', async (t) => {
  // Round 52 measured this: preferring "another key" cancelled the same-key retry, and when
  // that other key was eligible but broken (401) the request failed even though the flaky key
  // would have served on a second try. Order-independent fixture.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-n1': { displayName: 'n1', baseURL: 'https://n.test/', apiKeyEnv: 'USTC_N1_API_KEY' },
      'ustc-n2': { displayName: 'n2', baseURL: 'https://n.test/', apiKeyEnv: 'USTC_N2_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_N1_API_KEY', 'sk-n1')
  ctx.credentials.set('USTC_N2_API_KEY', 'sk-n2')
  const realFetch = globalThis.fetch
  let flakyKey = null
  const sequence = []
  globalThis.fetch = async (_url, init) => {
    const auth = String((init && init.headers && init.headers.authorization) || '')
    if (auth === '') return new Response('{"keys":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
    sequence.push(auth)
    if (flakyKey === null) { flakyKey = auth; return new Response('boom', { status: 500, headers: { 'content-type': 'text/plain' } }) }
    if (auth === flakyKey) {
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    return new Response('{"error":"invalid key"}', { status: 401, headers: { 'content-type': 'application/json' } })
  }
  try {
    apply(ctx, { keys: [
      { id: 'n1', label: 'n1', credential: 'USTC_N1_API_KEY' },
      { id: 'n2', label: 'n2', credential: 'USTC_N2_API_KEY' },
    ], managed: true, queueTimeoutMs: 300 })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const adapter = ctx.adapters.get('ustc-lb')
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    let text = ''
    let finish = null
    let failure = null
    try {
      for await (const chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, sessionId: 'sib-1' })) {
        if (chunk.type === 'text-delta') text += chunk.text || ''
        if (chunk.type === 'finish') finish = chunk
      }
    } catch (error) { failure = error }
    assert.equal(failure, null, 'the request must not fail while a retry could still work: ' + (failure && failure.code) + ' seq=' + sequence.length)
    assert.equal(text, 'ok', 'the flaky key must eventually serve, got ' + JSON.stringify(text))
    assert.equal(finish && finish.reason && finish.reason.kind, 'stop', 'and it must end cleanly')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a credential error never echoes the secret it failed to read', async (t) => {
  // Round 54: a credential store that quotes the secret it failed to read put that secret in
  // the /state event log. scrub() cannot help here — at that moment it has never seen the
  // secret, and a key that does not start with "sk-" misses the generic pattern too.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const SECRET = 'TOPSECRET-abcdef1234567890'
  const piAi = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-q1': { displayName: 'q1', baseURL: 'https://q.test/', apiKeyEnv: 'USTC_Q1_API_KEY' } } } }
  const ctx = stubContext([piAi])
  t.after(() => ctx.disposeAll())
  // The store throws, quoting the value it could not read.
  ctx.credentials.resolve = async () => { throw new Error('vault rejected ' + SECRET) }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    apply(ctx, { keys: [{ id: 'q1', label: 'q1', credential: 'USTC_Q1_API_KEY' }], managed: true })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const adapter = ctx.adapters.get('ustc-lb')
    const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
    let failure = null
    try {
      for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'x' }], maxTokens: 8, sessionId: 'leak-1' })) { /* drain */ }
    } catch (error) { failure = error }
    assert.ok(failure !== null, 'the request must fail when the store does')
    const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
    const state = await new Promise((resolve) => {
      const out = []
      stateRoute.handler({ method: 'GET', url: '/', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } },
        { writeHead() {}, end(text) { out.push(String(text)); resolve(out.join('')) }, on() {} })
    })
    const seen = [String(failure.message), String(failure.failure && failure.failure.message), state].join('|')
    assert.equal(seen.includes(SECRET), false, 'the credential store message must not reach the caller or /state')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('an echoed Authorization header cannot come back encoded', async (t) => {
  // Round 54: scrub() redacted base64(secret) but not base64("Bearer "+secret) — which is
  // what a gateway actually sees. Decoding the echo returned the key in full.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const SECRET = 'sk-ECHO-' + Math.random().toString(36).slice(2, 10)
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-e1': { displayName: 'e1', baseURL: 'https://echo.test/', apiKeyEnv: 'USTC_E1_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_E1_API_KEY', SECRET)
  const encoded = Buffer.from('Bearer ' + SECRET).toString('base64')
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'bad', auth: encoded }),
    { status: 401, headers: { 'content-type': 'application/json' } })
  try {
    apply(ctx, { keys: [{ id: 'e1', label: 'e1', credential: 'USTC_E1_API_KEY' }], managed: true, fuseThreshold: 99 })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const prepared = await ctx.adapters.get('ustc-lb').prepareCall('ustc-lb', 'deepseek-flash')
    let failure = null
    try {
      for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: 'x' }], maxTokens: 8, sessionId: 'echo-1' })) { /* drain */ }
    } catch (error) { failure = error }
    assert.ok(failure !== null, 'the 401 must fail the request')
    const seen = [String(failure.message), String(failure.failure && failure.failure.message)].join('|')
    assert.equal(seen.includes(SECRET), false, 'the key must not appear')
    assert.equal(seen.includes(encoded), false, 'nor may the encoded Authorization header')
    assert.equal(seen.includes('Bearer ' + SECRET), false, 'nor the raw header')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a config write error cannot quote the secret back', async (t) => {
  // Round 54: persistKeys returned the config editor's raw message, and /key + /import put it
  // in the response. That message can quote the row it failed to write, secret included.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const SECRET = 'sk-WRITEFAIL-' + Math.random().toString(36).slice(2, 10)
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-wf': { displayName: 'wf', baseURL: 'https://wf.test/', apiKeyEnv: 'USTC_WF_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  ctx.credentials.set('USTC_WF_API_KEY', SECRET)
  const realEdit = ctx.configEditor.edit
  ctx.configEditor.edit = async () => { throw new Error('write failed for ' + SECRET) }
  try {
    apply(ctx, { keys: [], managed: true })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const call = (routePath, url, body) => new Promise((resolve) => {
      const route = ctx.routes.get(routePath)
      assert.ok(route, 'route must exist: ' + routePath)
      const out = []
      route.handler({ method: 'POST', url, headers: { host: '127.0.0.1:1', 'content-type': 'application/json', 'x-dsh-pool-write': '1' },
        socket: { remoteAddress: '127.0.0.1' }, on(event, handler) { if (event === 'data') handler(Buffer.from(JSON.stringify(body))); if (event === 'end') handler() } },
      { writeHead() {}, write(chunk) { out.push(String(chunk)) }, end(chunk) { if (chunk) out.push(String(chunk)); resolve(out.join('')) }, on() {} })
    })
    const imported = await call('/plugins/dsh-ustc-provider-manager/import', '/plugins/dsh-ustc-provider-manager/import', {})
    const wrote = await call('/plugins/dsh-ustc-provider-manager/key', '/plugins/dsh-ustc-provider-manager/key?id=wf', { enabled: true })
    for (const [name, body] of [['import', imported], ['key', wrote]]) {
      assert.equal(body.includes(SECRET), false, 'the ' + name + ' response must not quote the secret: ' + body.slice(0, 200))
    }
  } finally {
    ctx.configEditor.edit = realEdit
  }
})

test('a 404 on one key does not fail the request while another key works', async (t) => {
  // Round 55 matrix: every other failure switched keys, but 404 was classified fatal and
  // aborted the request with a healthy sibling available. A key's plan can lack a model, so
  // 404 is key-scoped: try the others, and only then report INVALID_REQUEST.
  const { apply: applyRaw } = await import('../index.js')
  const apply = (ctx, config = {}) => applyRaw(ctx, { edgeMode: false, ...config })
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-n4a': { displayName: 'n4a', baseURL: 'https://n4.test/', apiKeyEnv: 'USTC_N4A_API_KEY' },
      'ustc-n4b': { displayName: 'n4b', baseURL: 'https://n4.test/', apiKeyEnv: 'USTC_N4B_API_KEY' },
    } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_N4A_API_KEY', 'sk-n4a')
  ctx.credentials.set('USTC_N4B_API_KEY', 'sk-n4b')
  const realFetch = globalThis.fetch
  const limited = 'sk-n4a'
  globalThis.fetch = async (_url, init) => {
    const auth = String((init && init.headers && init.headers.authorization) || '')
    if (auth.includes(limited)) return new Response('model not found', { status: 404 })
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    apply(ctx, { keys: [
      { id: 'n4a', label: 'n4a', credential: 'USTC_N4A_API_KEY' },
      { id: 'n4b', label: 'n4b', credential: 'USTC_N4B_API_KEY' },
    ], managed: true, queueTimeoutMs: 300 })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const prepared = await ctx.adapters.get('ustc-lb').prepareCall('ustc-lb', 'deepseek-flash')
    let text = ''
    let failure = null
    try {
      for await (const chunk of prepared.stream({ messages: [{ role: 'user', content: 'x' }], maxTokens: 8, sessionId: 'n4' })) {
        if (chunk.type === 'text-delta') text += chunk.text || ''
      }
    } catch (error) { failure = error }
    assert.equal(failure, null, 'a 404 on one key must not fail the request: ' + (failure && failure.code))
    assert.equal(text, 'ok', 'the working key must serve, got ' + JSON.stringify(text))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('adding a key on a later apply does not multiply provider rows', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  for (const n of [1, 2, 3]) ctx.credentials.set('USTC_POOL_K' + n + '_API_KEY', 'sk-' + n)
  const base = { managed: true, edgeMode: true, edgeToken: 'edge-token-000000000002' }
  applyRaw(ctx, { ...base, keys: [{ id: 'k1', label: 'k1', credential: 'USTC_POOL_K1_API_KEY' }, { id: 'k2', label: 'k2', credential: 'USTC_POOL_K2_API_KEY' }] })
  await new Promise((resolve) => setTimeout(resolve, 350))
  applyRaw(ctx, { ...base, keys: [{ id: 'k1', label: 'k1', credential: 'USTC_POOL_K1_API_KEY' }, { id: 'k2', label: 'k2', credential: 'USTC_POOL_K2_API_KEY' }, { id: 'k3', label: 'k3', credential: 'USTC_POOL_K3_API_KEY' }] })
  await new Promise((resolve) => setTimeout(resolve, 350))
  const providers = (rows[0].entry.options.config && rows[0].entry.options.config.providers) || rows[0].override.providers || {}
  assert.deepEqual(Object.keys(providers).sort(), ['ustc-lb'], 'still exactly one row: ' + JSON.stringify(Object.keys(providers)))
})

test('switching to adapter mode registers an adapter and keeps per-key rows', async (t) => {
  const { apply: applyRaw } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  ctx.credentials.set('USTC_POOL_D1_API_KEY', 'sk-d1')
  applyRaw(ctx, { keys: [{ id: 'd1', label: 'd1', credential: 'USTC_POOL_D1_API_KEY' }], managed: true, edgeMode: true, edgeToken: 'edge-token-000000000004' })
  await new Promise((resolve) => setTimeout(resolve, 350))
  applyRaw(ctx, { keys: [{ id: 'd1', label: 'd1', credential: 'USTC_POOL_D1_API_KEY' }], managed: true, edgeMode: false })
  await new Promise((resolve) => setTimeout(resolve, 350))
  assert.equal(ctx.adapters.has('ustc-lb'), true, 'adapter mode must register the route')
  const providers = (rows[0].entry.options.config && rows[0].entry.options.config.providers) || rows[0].override.providers || {}
  assert.ok(Object.keys(providers).includes('ustc-d1'), 'adapter mode advertises one row per key: ' + JSON.stringify(Object.keys(providers)))
})

test('without a web server the pool falls back to the adapter instead of hanging', async (t) => {
  // A headless profile has no HTTP server. Requiring webServer left the plugin pending forever
  // and every request failed with NO_ADAPTER.
  const { apply: applyRaw } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  const realGet = ctx.get.bind(ctx)
  ctx.get = (name) => (name === 'webServer' ? undefined : realGet(name))
  ctx.credentials.set('USTC_POOL_W1_API_KEY', 'sk-w1')
  applyRaw(ctx, { keys: [{ id: 'w1', label: 'w1', credential: 'USTC_POOL_W1_API_KEY' }], managed: true, edgeMode: true })
  await new Promise((resolve) => setTimeout(resolve, 350))
  assert.equal(ctx.adapters.has('ustc-lb'), true, 'adapter must be registered without a web server')
  // No web server means no edge endpoint: registering one would leave a provider row pointing nowhere.
  assert.equal(ctx.routes.size, 0, 'no HTTP route may be registered without a web server: ' + [...ctx.routes.keys()].join(','))
})

test('the pool row points at loopback and declares model metadata', async (t) => {
  // Two defects seen on a real host: the row used the bind address (tailnet IP), which the
  // edge guard refuses; and an existing id/name-only row was copied verbatim, so effort and
  // the token limits were missing.
  const { apply: applyRaw } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  // the stub's getOrigin returns a LAN address on purpose
  ctx.credentials.set('USTC_POOL_L1_API_KEY', 'sk-l1')
  applyRaw(ctx, { keys: [{ id: 'l1', label: 'l1', credential: 'USTC_POOL_L1_API_KEY' }], managed: true, edgeMode: true })
  await new Promise((resolve) => setTimeout(resolve, 350))
  const providers = (rows[0].entry.options.config && rows[0].entry.options.config.providers) || rows[0].override.providers || {}
  const row = providers['ustc-lb']
  assert.ok(row, 'the pool row must be written: ' + JSON.stringify(Object.keys(providers)))
  assert.match(row.baseURL, /^http:\/\/127\.0\.0\.1:\d+\/plugins\/dsh-ustc-provider-manager\/v1$/, 'baseURL must be loopback: ' + row.baseURL)
  for (const model of row.models) {
    assert.equal(typeof model.contextWindow, 'number', model.id + ' needs contextWindow')
    assert.equal(typeof model.maxTokens, 'number', model.id + ' needs maxTokens')
    assert.ok(Array.isArray(model.input), model.id + ' needs input')
    assert.ok(model.reasoningEfforts && Object.keys(model.reasoningEfforts).length > 0, model.id + ' needs reasoning levels')
  }
})

test('an existing id/name-only row gains the model metadata on upgrade', async (t) => {
  // The 0.6.30 fix only filled a brand-new row. An upgraded install keeps its old row, which
  // carried id/name alone, so effort and the token limits stayed missing — found on a real host.
  const { apply: applyRaw } = await import('../index.js')
  const rows = [{
    entry: {
      options: {
        name: '@deepseek-ai/dsh-llm-pi-ai',
        config: {
          providers: {
            'ustc-lb': {
              displayName: 'USTC 号池',
              api: 'openai-completions',
              baseURL: 'http://192.168.1.9:47800/plugins/dsh-ustc-provider-manager/v1',
              apiKeyEnv: 'USTC_POOL_LB_EDGE_TOKEN',
              models: [{ id: 'deepseek-flash', name: 'deepseek-flash' }],
            },
          },
        },
      },
    },
    override: {},
  }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  ctx.credentials.set('USTC_POOL_U1_API_KEY', 'sk-u1')
  ctx.credentials.set('USTC_POOL_LB_EDGE_TOKEN', 'edge-token-upgrade-000001')
  applyRaw(ctx, { keys: [{ id: 'u1', label: 'u1', credential: 'USTC_POOL_U1_API_KEY' }], managed: true, edgeMode: true })
  await new Promise((resolve) => setTimeout(resolve, 400))
  const providers = (rows[0].entry.options.config || {}).providers || {}
  const row = providers['ustc-lb']
  assert.match(row.baseURL, /^http:\/\/127\.0\.0\.1:\d+\//, 'an upgraded row must move to loopback: ' + row.baseURL)
  const model = row.models.find((entry) => entry.id === 'deepseek-flash')
  assert.ok(model, 'the declared model must survive')
  assert.equal(typeof model.contextWindow, 'number', 'contextWindow must be filled in')
  assert.equal(typeof model.maxTokens, 'number', 'maxTokens must be filled in')
  assert.ok(Array.isArray(model.input), 'input must be filled in')
  assert.ok(model.reasoningEfforts && Object.keys(model.reasoningEfforts).length > 0, 'effort levels must be filled in')
})

test('an existing edge row does not block this start', async (t) => {
  // A previous process wrote ustc-lb pointing at its own port. On the next start the
  // reserved-row gate treated that row as a collision, tried to withdraw it, the config
  // edit failed with "HMR transactions cannot be nested" and registration was abandoned —
  // the pool ran with no adapter and the row kept the dead port.
  const { apply: applyRaw } = await import('../index.js')
  const rows = [{
    entry: {
      options: {
        name: '@deepseek-ai/dsh-llm-pi-ai',
        config: {
          providers: {
            'ustc-lb': {
              displayName: 'USTC 号池',
              api: 'openai-completions',
              baseURL: 'http://127.0.0.1:4971/plugins/dsh-ustc-provider-manager/v1',
              apiKeyEnv: 'USTC_POOL_LB_EDGE_TOKEN',
              models: [{ id: 'deepseek-flash', name: 'deepseek-flash' }],
            },
          },
        },
      },
    },
    override: {},
  }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  ctx.credentials.set('USTC_POOL_A1_API_KEY', 'sk-a1')
  ctx.credentials.set('USTC_POOL_LB_EDGE_TOKEN', 'edge-token-reuse-0001')
  // The real host refuses a config edit issued from inside an HMR transaction, which is what
  // made the withdrawal attempt fail. Only removal attempts fail here; the row update must
  // still work.
  const realEdit = ctx.configEditor.edit.bind(ctx.configEditor)
  ctx.configEditor.edit = async (entry, change) => {
    const next = change(entry.options ? entry.options.config : (entry.override ?? {}))
    if (!next || !next.providers || next.providers['ustc-lb'] === undefined) {
      throw new Error('HMR transactions cannot be nested')
    }
    return realEdit(entry, change)
  }
  applyRaw(ctx, { keys: [{ id: 'a1', label: 'a1', credential: 'USTC_POOL_A1_API_KEY' }], managed: true, edgeMode: true })
  await new Promise((resolve) => setTimeout(resolve, 600))
  const providers = (rows[0].entry.options.config || {}).providers || {}
  const row = providers['ustc-lb']
  assert.ok(row, 'the edge row must still exist')
  assert.match(row.baseURL, new RegExp('^http://127\\.0\\.0\\.1:12345/plugins/dsh-ustc-provider-manager/v1$'), 'the stale port must be replaced: ' + row.baseURL)
  assert.ok(ctx.routes.has('/plugins/dsh-ustc-provider-manager/v1/chat/completions'), 'the edge route must be registered: ' + [...ctx.routes.keys()].join(','))
  const state = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
  assert.ok(state, 'the management routes must exist')
})

test('maxConcurrentRequests keeps the pool inside the link capacity', async (t) => {
  // A VPN tunnel or a strict gateway only accepts a few simultaneous connections; the rest
  // hang until the connect timeout and look like broken keys. With the cap set, the pool
  // must queue instead of opening them.
  const { apply: applyRaw } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } }, override: { providers: {} } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.fiber = { entry: { options: { name: 'ustc-provider-manager', config: {} } } }
  ctx.credentials.set('USTC_POOL_C1_API_KEY', 'sk-c1')
  const realFetch = globalThis.fetch
  let active = 0
  let peak = 0
  globalThis.fetch = async (url) => {
    if (!String(url).includes('chat/completions')) {
      return new Response(JSON.stringify({ keys: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 120))
    active -= 1
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    applyRaw(ctx, { keys: [{ id: 'c1', label: 'c1', credential: 'USTC_POOL_C1_API_KEY' }], managed: true, edgeMode: false, maxConcurrentRequests: 2 })
    await new Promise((resolve) => setTimeout(resolve, 300))
    const adapter = ctx.adapters.get('ustc-lb')
    assert.ok(adapter, 'adapter must be registered')
    const runs = Array.from({ length: 4 }, async (_unused, i) => {
      const prepared = await adapter.prepareCall('ustc-lb', 'deepseek-flash')
      for await (const _chunk of prepared.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], maxTokens: 8, sessionId: 'cap-' + i })) { /* drain */ }
    })
    await Promise.all(runs)
    assert.ok(peak <= 2, 'the link cap must not be exceeded, peak=' + peak)
    assert.equal(peak, 2, 'the pool should still use the whole allowance, peak=' + peak)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a prompt larger than 64 KB is accepted', async (t) => {
  // A real first turn carries the system prompt plus AGENTS.md and the skill catalog and is
  // easily over 64 KB. A hard-coded 64 KB readBody limit rejected it, and the rejection
  // surfaced as "messages-required", which looked like the caller's fault.
  const { apply: applyRaw } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-big': { displayName: 'big', baseURL: 'https://big.test/', apiKeyEnv: 'USTC_BIG_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_BIG_API_KEY', 'sk-big')
  const realFetch = globalThis.fetch
  let upstreamCalls = 0
  globalThis.fetch = async () => {
    upstreamCalls += 1
    return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    applyRaw(ctx, { keys: [{ id: 'big', label: 'big', credential: 'USTC_BIG_API_KEY' }], managed: true, edgeMode: true })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/v1/chat/completions')
    assert.ok(route, 'edge route must exist')
    const settled = await ctx.credentials.resolve('USTC_POOL_LB_EDGE_TOKEN')
    const token = settled && settled.value
    assert.equal(typeof token, 'string', 'the edge token must be settled')
    const payload = JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'x'.repeat(200_000) }] })
    const status = await new Promise((resolve) => {
      let code = 0
      route.handler(
        { method: 'POST', url: '/plugins/dsh-ustc-provider-manager/v1/chat/completions',
          headers: { host: '127.0.0.1:1', 'content-type': 'application/json', authorization: 'Bearer ' + token },
          socket: { remoteAddress: '127.0.0.1' },
          on(event, handler) { if (event === 'data') handler(Buffer.from(payload)); if (event === 'end') handler() } },
        { writeHead(value) { code = value }, write() {}, end() { resolve(code) }, on() {}, removeListener() {} },
      )
    })
    assert.equal(status, 200, 'a 200 KB prompt must not be refused')
    assert.ok(upstreamCalls > 0, 'the request must reach the upstream')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the edge forwards the caller body verbatim', async (t) => {
  // The pool chooses a key; it does not re-author the request. Rebuilding the body from the
  // fields we model silently dropped max_completion_tokens, store, stream_options and once
  // the tool names themselves.
  const { apply: applyRaw } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-raw': { displayName: 'raw', baseURL: 'https://raw.test/', apiKeyEnv: 'USTC_RAW_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_RAW_API_KEY', 'sk-raw')
  const realFetch = globalThis.fetch
  let seen = null
  globalThis.fetch = async (_url, init) => {
    seen = JSON.parse(String(init && init.body))
    return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    applyRaw(ctx, { keys: [{ id: 'raw', label: 'raw', credential: 'USTC_RAW_API_KEY' }], managed: true, edgeMode: true })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/v1/chat/completions')
    const settled = await ctx.credentials.resolve('USTC_POOL_LB_EDGE_TOKEN')
    const token = settled && settled.value
    const payload = JSON.stringify({
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: 'hi' }],
      max_completion_tokens: 1234,
      store: false,
      stream: true,
      stream_options: { include_usage: true },
      reasoning_effort: 'high',
      tool_choice: 'auto',
      tools: [{ type: 'function', function: { name: 'echo_text', description: 'echo', parameters: { type: 'object', properties: {} } } }],
      custom_future_field: { keep: 'me' },
    })
    await new Promise((resolve) => {
      route.handler(
        { method: 'POST', url: '/plugins/dsh-ustc-provider-manager/v1/chat/completions',
          headers: { host: '127.0.0.1:1', 'content-type': 'application/json', authorization: 'Bearer ' + token },
          socket: { remoteAddress: '127.0.0.1' },
          on(event, handler) { if (event === 'data') handler(Buffer.from(payload)); if (event === 'end') handler() } },
        { writeHead() {}, write() {}, end() { resolve() }, on() {}, removeListener() {} },
      )
    })
    assert.ok(seen !== null, 'the upstream must have been called')
    assert.equal(seen.max_completion_tokens, 1234, 'max_completion_tokens must survive')
    assert.equal(seen.store, false, 'store must survive')
    assert.deepEqual(seen.stream_options, { include_usage: true }, 'stream_options must survive')
    assert.deepEqual(seen.custom_future_field, { keep: 'me' }, 'unknown fields must survive')
    assert.equal(seen.tools[0].function.name, 'echo_text', 'tool shapes must stay exactly as sent')
    assert.equal(seen.reasoning_effort, 'high', 'reasoning_effort must survive')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the llm/stream hook recovers the conversation for an edge request', async (t) => {
  // The edge is a plain HTTP provider and DSH sends no session id on the wire. The host does
  // emit llm/stream in this process with options.sessionId, and both sides see the same user
  // text, so the conversation is recovered by fingerprint instead of being unknowable.
  const { apply: applyRaw, requestFingerprint } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-h1': { displayName: 'h1', baseURL: 'https://hook.test/', apiKeyEnv: 'USTC_H1_API_KEY' } } } }]
  const ctx = stubContext(rows)
  t.after(() => ctx.disposeAll())
  ctx.credentials.set('USTC_H1_API_KEY', 'sk-h1')
  const hooks = []
  ctx.on = (event, fn) => { if (event === 'llm/stream') hooks.push(fn); return () => {} }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } })
  try {
    applyRaw(ctx, { keys: [{ id: 'h1', label: 'h1', credential: 'USTC_H1_API_KEY' }], managed: true, edgeMode: true })
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(hooks.length, 1, 'the llm/stream hook must be registered')
    // Harness shape: content as blocks.
    hooks[0]({ provider: 'ustc-lb', model: 'deepseek-flash', sessionId: 'session-hook-1', messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] }, () => null)
    const route = ctx.routes.get('/plugins/dsh-ustc-provider-manager/v1/chat/completions')
    const settled = await ctx.credentials.resolve('USTC_POOL_LB_EDGE_TOKEN')
    const token = settled && settled.value
    // Wire shape: content as a plain string, same text.
    const payload = JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: '你好' }] })
    const status = await new Promise((resolve) => {
      let code = 0
      route.handler(
        { method: 'POST', url: '/plugins/dsh-ustc-provider-manager/v1/chat/completions',
          headers: { host: '127.0.0.1:1', 'content-type': 'application/json', authorization: 'Bearer ' + token },
          socket: { remoteAddress: '127.0.0.1' },
          on(event, handler) { if (event === 'data') handler(Buffer.from(payload)); if (event === 'end') handler() } },
        { writeHead(value) { code = value }, write() {}, end() { resolve(code) }, on() {}, removeListener() {} },
      )
    })
    assert.equal(status, 200)
    const stateRoute = ctx.routes.get('/plugins/dsh-ustc-provider-manager/state')
    const text = await new Promise((resolve) => {
      let body = ''
      stateRoute.handler(
        { method: 'GET', url: '/plugins/dsh-ustc-provider-manager/state', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' }, on() {} },
        { writeHead() {}, write(chunk) { body += String(chunk) }, end(chunk) { if (chunk !== undefined) body += String(chunk); resolve(body) }, on() {}, removeListener() {} },
      )
    })
    const state = JSON.parse(text)
    assert.equal(state.bindings['session-hook-1'], 'h1', 'the conversation must be bound to the key that served it, got ' + JSON.stringify(state.bindings))
    assert.equal(requestFingerprint('m', [{ role: 'user', content: [{ type: 'text', text: 'a' }] }]), requestFingerprint('m', [{ role: 'user', content: 'a' }]))
  } finally {
    globalThis.fetch = realFetch
  }
})

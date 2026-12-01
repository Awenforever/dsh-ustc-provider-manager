import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

// The client captures h = React.createElement when the module loads, so the hooks must be
// installed BEFORE the factory runs. A fake React with a noop setState only renders the
// first frame — that is how three "coverage" tests in a row guarded nothing. This runtime
// re-renders on state change and runs effects, so the real refresh path executes.
const hookState = []
const hookCleanups = new Map()
let hookCursor = 0
let hookDirty = false
let hookEffects = []

function installHooks(React) {
  React.createElement = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) })
  React.useState = (init) => {
    const slot = hookCursor
    hookCursor += 1
    if (hookState[slot] === undefined) hookState[slot] = { value: init }
    const store = hookState[slot]
    const set = (next) => {
      const value = typeof next === 'function' ? next(store.value) : next
      if (value !== store.value) { store.value = value; hookDirty = true }
    }
    return [store.value, set]
  }
  React.useEffect = (fn, deps) => {
    const slot = hookCursor
    hookCursor += 1
    const previous = hookState[slot]
    const changed = previous === undefined || !deps || !previous.deps
      || deps.length !== previous.deps.length || deps.some((dep, i) => dep !== previous.deps[i])
    if (changed) {
      hookState[slot] = { deps: deps || null }
      hookEffects.push([slot, fn])
    }
  }
  React.useMemo = (fn) => fn()
  React.useCallback = (fn) => fn
  React.useRef = (value) => {
    const slot = hookCursor
    hookCursor += 1
    if (hookState[slot] === undefined) hookState[slot] = { current: value }
    return hookState[slot]
  }
}

function renderPass(component) {
  hookCursor = 0
  hookDirty = false
  hookEffects = []
  const tree = component({})
  const effects = hookEffects
  for (const [slot, fn] of effects) {
    const cleanup = hookCleanups.get(slot)
    if (typeof cleanup === 'function') { try { cleanup() } catch { /* ignore */ } }
    hookCleanups.set(slot, fn())
  }
  return tree
}

function createRuntime(component) {
  return {
    flush() {
      let tree = renderPass(component)
      for (let guard = 0; hookDirty; guard += 1) {
        if (guard > 50) throw new Error('render loop did not settle')
        tree = renderPass(component)
      }
      return tree
    },
    dispose() {
      for (const cleanup of hookCleanups.values()) {
        if (typeof cleanup === 'function') { try { cleanup() } catch { /* ignore */ } }
      }
    },
  }
}

function text(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) { for (const item of node) text(item, out); return out }
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (node.children) for (const child of node.children) text(child, out)
  return out
}

function collect(node) {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(collect)
  return [node, ...(node.children || []).flatMap(collect)]
}

function mount(options) {
  const React = {}
  installHooks(React)
  let section = null
  const calls = []
  const state = options.state || {}
  let keys = options.keys || []
  const fetchImpl = async (url, init) => {
    const target = String(url)
    const method = (init && init.method) || 'GET'
    calls.push({ url: target, method })
    const body = method === 'POST'
      ? options.add
      : (target.endsWith('/state') ? state : { keys })
    if (method === 'POST' && options.add && options.add.ok === true) keys = keys.concat([{ id: options.add.id }])
    return { ok: true, status: 200, json: async () => body }
  }
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let factory = null
  const sandbox = {
    window: { __ModuleLoader__: { load({ factory: fn }) { factory = fn } } },
    React,
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    fetch: fetchImpl,
    setInterval: () => 0,
    clearInterval: () => {},
    confirm: () => true,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(source, sandbox)
  assert.ok(factory, 'the module factory must register')
  const plugin = factory((name) => (name === 'react' ? React : {}))
  plugin.apply({
    effect: (fn) => { fn(); return () => {} },
    slots: { inject: (_name, fn) => fn(), register: (_meta, component) => { section = component; return () => {} } },
  })
  const runtime = createRuntime((props) => section(props))
  return { runtime, calls, render: () => runtime.flush(), dispose: () => runtime.dispose() }
}

async function settle(runtime, rounds = 15) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    runtime.flush()
  }
}

async function submitAdd(app) {
  // Fill the form the way the operator does: the component reads label/secret from state
  // set by these onChange handlers, so poking state directly would test nothing.
  const inputs = collect(app.render()).filter((node) => node && node.type === 'input' && node.props && typeof node.props.onChange === 'function')
  assert.equal(inputs.length, 2, 'the form must render a name and a secret field')
  inputs[0].props.onChange({ target: { value: 'alice' } })
  app.render()
  const refreshed = collect(app.render()).filter((node) => node && node.type === 'input' && node.props && typeof node.props.onChange === 'function')
  refreshed[1].props.onChange({ target: { value: 'sk-alice-secret' } })
  app.render()
  const form = collect(app.render()).find((node) => node && node.type === 'form' && node.props && typeof node.props.onSubmit === 'function')
  assert.ok(form, 'the add form must render')
  await form.props.onSubmit({ preventDefault() {} })
  await settle(app.runtime)
  return text(app.render()).join(' ')
}

test('the refresh that follows a successful add does not erase the message', async () => {
  const state = { keys: [], budgetPoll: { ok: true, at: Date.now() }, version: '0.4.69' }
  const app = mount({ state, add: { ok: true, id: 'alice', ref: 'USTC_POOL_ALICE_API_KEY' } })
  try {
    await settle(app.runtime)
    const shown = await submitAdd(app)
    assert.match(shown, /已添加/, 'the add result must still be on screen: ' + shown.slice(0, 240))
  } finally {
    app.dispose()
  }
})

test('a quota warning survives the refresh that follows it', async () => {
  const state = { keys: [], budgetPoll: { ok: true, at: Date.now() }, version: '0.4.69' }
  const app = mount({ state, add: { ok: true, id: 'bob', ref: 'USTC_POOL_BOB_API_KEY', warning: 'quota-unavailable: provider-id-reserved' } })
  try {
    await settle(app.runtime)
    const shown = await submitAdd(app)
    assert.match(shown, /额度数据不可用/, 'the warning must survive the refresh: ' + shown.slice(0, 240))
  } finally {
    app.dispose()
  }
})

test('the header shows the version the host reports', async () => {
  const state = { keys: [], budgetPoll: { ok: true, at: Date.now() }, version: '0.4.61' }
  const app = mount({ state })
  try {
    await settle(app.runtime)
    const shown = text(app.render()).join(' ')
    assert.match(shown, /v0[.]4[.]61/, 'the host version must reach the header: ' + shown.slice(0, 200))
  } finally {
    app.dispose()
  }
})

test("the header counts only real keys", async () => {
  const state = { keys: [], budgetPoll: { ok: true, at: Date.now() }, version: '0.4.70' }
  const app = mount({ state, keys: [{ id: 'a', label: 'a', state: { available: true, inflight: 0, concurrency: 8 } }, null] })
  try {
    await settle(app.runtime)
    const shown = text(app.render()).join(' ')
    assert.match(shown, /1 把 Key/, 'a null entry must not be counted: ' + shown.slice(0, 160))
  } finally {
    app.dispose()
  }
})

test('the import button is present in the rendered section', async () => {
  // The import route existed before the button did; a feature the user cannot reach is not
  // shipped. This asserts the control is actually in the painted tree.
  const state = { keys: [], budgetPoll: { ok: true, at: Date.now() }, version: '0.6.2' }
  const app = mount({ state })
  try {
    await settle(app.runtime)
    const shown = text(app.render()).join(' ')
    assert.ok(shown.includes('从 provider 导入'), 'the import button must be rendered: ' + shown.slice(0, 240))
    assert.ok(shown.includes('添加 Key'), 'the add form must still be rendered')
  } finally {
    app.dispose()
  }
})

test('the panel says when it is serving past a wall', async () => {
  // Serving past a wall is the plugin's promise, so the panel must not look healthy while
  // every key is over the line. The state carried this and the UI dropped it.
  const state = { keys: [], budgetPoll: { ok: true, at: Date.now() }, version: '0.6.11',
    admission: { degraded: true, reason: 'all-wall', tier: 2, borrowedFrom: 'alpha' } }
  const app = mount({ state })
  try {
    await settle(app.runtime)
    const shown = text(app.render()).join(' ')
    assert.match(shown, /已降级服务/, 'the panel must admit it is degraded: ' + shown.slice(0, 240))
    assert.match(shown, /所有 Key 都已过额度墙/, 'it must say why: ' + shown.slice(0, 240))
    assert.match(shown, /借用/, 'it must say the request borrowed another key: ' + shown.slice(0, 240))
  } finally {
    app.dispose()
  }
})

test('an event keeps the reason that explains it', async () => {
  // A bare "keys-discovery-failed" tells the user nothing; the reason is the whole message.
  const state = { keys: [], budgetPoll: { ok: true, at: Date.now() }, version: '0.6.11',
    log: [{ kind: 'keys-discovery-failed', reason: 'configuration threw', at: Date.now() }] }
  const app = mount({ state })
  try {
    await settle(app.runtime)
    const shown = text(app.render()).join(' ')
    assert.match(shown, /keys-discovery-failed/, 'the event must appear')
    assert.match(shown, /configuration threw/, 'its reason must appear too: ' + shown.slice(0, 240))
  } finally {
    app.dispose()
  }
})

test('a migration says how far the abandoned key was from the wall', async () => {
  const at = Date.now() - 5_000
  const state = { keys: [], budgetPoll: { ok: true, at: Date.now() }, version: '0.6.11',
    migration: { from: 'alpha', to: 'beta', reason: 'near-wall:3h', ttwMs: 62_000, ratio: 0.96, at } }
  const app = mount({ state })
  try {
    await settle(app.runtime)
    const shown = text(app.render()).join(' ')
    assert.match(shown, /alpha → beta/, 'the migration must appear')
    assert.match(shown, /距墙 62s/, 'the remaining time must appear: ' + shown.slice(0, 240))
    assert.match(shown, /已用 96%/, 'the ratio must appear: ' + shown.slice(0, 240))
  } finally {
    app.dispose()
  }
})

test('the availability line never overstates what the pool can do', async () => {
  // A settings panel that says "2 把可用" while both keys are disabled or walled is worse
  // than a blank panel: the user makes a decision on it.
  const key = (id, over = {}) => Object.assign({ id, label: id, credential: 'USTC_POOL_' + id.toUpperCase() + '_API_KEY', enabled: true, state: { id, enabled: true, inflight: 0, concurrency: 8 } }, over)
  const cases = [
    { name: 'empty', keys: [], expect: [/还没有 Key/] },
    { name: 'one-enabled', keys: [key('a1')], expect: [/1 把可用/] },
    // The availability segment is "· N 把可用" or "· N/M 把可用"; anchor on the separator so
    // "0/1 把可用" is not mistaken for a healthy "1 把可用".
    { name: 'one-disabled', keys: [key('a1', { enabled: false })], expect: [/· 0\/1 把可用/], forbid: [/· 1 把可用/] },
    { name: 'two-one-disabled', keys: [key('a1'), key('a2', { enabled: false })], expect: [/· 1\/2 把可用/], forbid: [/· 2 把可用/] },
    // 'cooling' is a value hardBlock actually returns; 'quota' is not (walls are soft).
    { name: 'all-walled', keys: [key('a1', { state: { id: 'a1', enabled: true, inflight: 0, concurrency: 8, hardBlocked: 'cooling', cooldownMs: 30_000, lastError: { code: 'RATE_LIMIT' } } })],
      expect: [/· 0\/1 把可用/], forbid: [/· 1 把可用/] },
    { name: 'budget-down', keys: [key('a1')], budgetPoll: { ok: false, reason: 'quota-404' }, expect: [/额度数据不可用/] },
    { name: 'fuse-blocked', keys: [key('a1')], fuse: { stage: 'blocked', failures: 5, thresh: 5, retryAfterMs: 20_000, blocked: true }, expect: [/熔断中/] },
    { name: 'degraded', keys: [key('a1')], admission: { degraded: true, reason: 'all-wall', tier: 2 }, expect: [/已降级服务/] },
  ]
  const problems = []
  for (const item of cases) {
    const state = Object.assign({ version: '0.6.25', budgetPoll: item.budgetPoll === undefined ? { ok: true, at: Date.now() } : item.budgetPoll },
      item.fuse === undefined ? {} : { fuse: item.fuse }, item.admission === undefined ? {} : { admission: item.admission })
    // /keys is a separate endpoint; the harness serves it from the top-level `keys`.
    // The "read failed" banner needs the /keys request to throw, which this harness cannot
    // reproduce yet; the branch is covered by reading it, not by a test. Recorded in STATUS.
    const app = mount({ state, keys: item.keys })
    try {
      await settle(app.runtime)
      const shown = text(app.render()).join(' ')
      for (const pattern of item.expect || []) if (!pattern.test(shown)) problems.push(item.name + ' missing ' + pattern + ' :: ' + shown.slice(0, 160))
      for (const pattern of item.forbid || []) if (pattern.test(shown)) problems.push(item.name + ' shows ' + pattern + ' :: ' + shown.slice(0, 160))
    } finally {
      app.dispose()
    }
  }
  assert.deepEqual(problems, [], 'misleading panels: ' + problems.join(' | '))
})

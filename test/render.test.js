import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

// The settings section is the only surface a user touches. A string check cannot catch a
// TDZ crash mid-render, and a fake effect loop cannot exercise the real branches. This
// evaluates client.js with a minimal React and renders the section with data supplied
// through its test-only `static` prop.
function loadSection() {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let factory = null
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    useCallback: (fn) => fn,
  }
  const sandbox = {
    window: { __ModuleLoader__: { load({ factory: fn }) { factory = fn } } },
    React,
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    fetch: async () => { throw new Error('the static render must not fetch') },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  vm.runInNewContext(source, sandbox)
  assert.ok(factory, 'the module factory must register')
  return factory((name) => (name === 'react' ? React : {}))
}

function text(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  // State is carried by colour + tooltip now, not by a long cell of text, so the visible
  // title attribute is part of what the user (and this test) can read.
  if (typeof node === 'object' && node.props && typeof node.props.title === 'string') out.push(' title:' + node.props.title)
  if (Array.isArray(node)) { for (const item of node) text(item, out); return out }
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (node.children) for (const child of node.children) text(child, out)
  return out
}

let section = null
const registrations = new Map()
function load() {
  if (section !== null) return section
  const plugin = loadSection()
  plugin.apply({
    effect: (fn) => { fn(); return () => {} },
    slots: {
      inject: (_name, fn) => fn(),
      register: (meta, component) => { registrations.set(meta.name, component); section = component; return () => {} },
    },
  })
  assert.equal(typeof section, 'function', 'the section component must be registered')
  return section
}

function loadCard() {
  load()
  const card = registrations.get('sidebar.footer.action')
  assert.equal(typeof card, 'function', 'the sidebar card must be registered at sidebar.footer.action')
  return card
}

function render(props) {
  return text(load()(Object.assign({ static: true }, props))).join(' ')
}

const KEY = (id, state) => ({ id, label: id, credential: 'USTC_POOL_' + id.toUpperCase() + '_API_KEY', state })

test('an empty pool explains itself', () => {
  const body = render({ keys: [], extra: { budgetPoll: { ok: true, at: Date.now() } } })
  assert.match(body, /还没有 Key/)
})

test('a healthy pool reports how many are usable', () => {
  const body = render({ keys: [KEY('a', { available: true, inflight: 0, concurrency: 8 }), KEY('b', { available: true, inflight: 1, concurrency: 8 })], extra: { budgetPoll: { ok: true, at: Date.now() } } })
  assert.match(body, /2 把可用/)
})

test('a cooling key is shown as cooling, not idle', () => {
  const body = render({ keys: [KEY('c', { available: false, hardBlocked: 'cooling', cooldownUntil: Date.now() + 60000, cooldownMs: 60000 })], extra: { budgetPoll: { ok: true, at: Date.now() } } })
  assert.match(body, /冷却/); assert.doesNotMatch(body, /空闲/) 
})

test('a platform-blocked key says so', () => {
  const body = render({ keys: [KEY('p', { available: false, hardBlocked: 'blocked' })], extra: { budgetPoll: { ok: true, at: Date.now() } } })
  assert.match(body, /平台封禁/)
})

test('quota being down is stated, not hidden behind usable', () => {
  const body = render({ keys: [KEY('q', { available: true, inflight: 0, concurrency: 8 })], extra: { budgetPoll: { ok: false, reason: 'quota-500' } } })
  assert.match(body, /额度数据不可用/); assert.match(body, /可选/)
})

test('stranded credentials are listed', () => {
  const body = render({ keys: [], extra: { budgetPoll: { ok: true, at: Date.now() }, orphans: ['USTC_POOL_GHOST_API_KEY'] } })
  assert.match(body, /残留凭据/); assert.match(body, /GHOST/)
})

test('a migration shows where the conversation moved', () => {
  const body = render({ keys: [KEY('m', { available: true, inflight: 0, concurrency: 8 })], extra: { budgetPoll: { ok: true, at: Date.now() }, migration: { from: 'wmw', to: 'lja', reason: 'wall' } } })
  assert.match(body, /wmw → lja/)
})

test('a write error is visible even when the read succeeds', () => {
  const body = render({ keys: [KEY('e', { available: true, inflight: 0, concurrency: 8 })], extra: { budgetPoll: { ok: true, at: Date.now() } }, message: { kind: 'err', text: '添加失败：HTTP 500' } })
  assert.match(body, /添加失败/)
})

test('a null entry in the key list does not blank the page', () => {
  const body = render({ keys: [KEY('ok', { available: true, inflight: 0, concurrency: 8 }), null], extra: { budgetPoll: { ok: true, at: Date.now() } } })
  assert.match(body, /把可用|ok/)
})

test('marks the key bound to the focused conversation', async () => {
  const props = {
    static: true,
    focusSession: 'sess-42',
    keys: [
      { id: 'k1', label: 'k1', credential: 'USTC_K1_API_KEY', enabled: true, state: null },
      { id: 'k2', label: 'k2', credential: 'USTC_K2_API_KEY', enabled: true, state: null },
    ],
    extra: { bindings: { 'sess-42': 'k2' }, stickySize: 1 },
    message: null,
  }
  const html = render(props)
  assert.match(html, /k2 \*/, 'the key serving the focused conversation must be marked')
  assert.doesNotMatch(html, /k1 \*/)
})

test('the sidebar card marks the focused key and keeps one line per key', () => {
  const card = loadCard()
  const body = text(card({
    static: true,
    focusSession: 's1',
    keys: [
      { id: 'k1', label: 'k1', state: { available: true, inflight: 2, concurrency: 8, windows: { '3h': { ratio: 0.12 } } } },
      { id: 'k2', label: 'k2', state: { available: true, inflight: 0, concurrency: 8 } },
    ],
    state: { bindings: { s1: 'k2' }, fuse: { blocked: false, failures: 0 } },
  })).join(' ')
  assert.match(body, /k2 \*/, 'the focused conversation key must be starred')
  assert.doesNotMatch(body, /k1 \*/)
  assert.match(body, /2\/8/, 'load is in-flight over capacity')
  assert.match(body, /12%/, 'the busiest window is shown as a percentage')
  assert.match(body, /USTC 号池/)
})

test('panel-dock card variables drive the colours, host tokens and hex are fallbacks', () => {
  // The dock owns the card surface and switches palette per theme; hardcoding a hex would
  // make the card unreadable in one of the two themes.
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const pairs = [
    ['--pd-card-ok', '--dsw-alias-state-success-primary'],
    ['--pd-card-warn', '--dsw-alias-state-warn-primary'],
    ['--pd-card-danger', '--dsw-alias-state-error-primary'],
    ['--pd-card-idle', '--dsw-alias-label-secondary'],
    ['--pd-card-muted', '--dsw-alias-label-secondary'],
  ]
  for (const [dock, host] of pairs) {
    assert.ok(source.includes('var(' + dock + ', var(' + host), 'missing fallback chain for ' + dock)
  }
  assert.ok(source.includes('var(--pd-card-border, var(--dsw-alias-border-l1))'), 'borders must prefer the dock token')
})

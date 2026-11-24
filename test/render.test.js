import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

// client.js is loaded by the host's module loader and rendered with React. A string
// check cannot catch a TDZ crash in the middle of render, which is exactly how the
// settings section shipped broken twice. This evaluates the module with a tiny h()
// that builds a tree, then renders the section for several server responses.
function loadSection() {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let factory = null
  const sandbox = {
    window: { __ModuleLoader__: { load({ factory: fn }) { factory = fn } } },
    React: { createElement: (type, props, ...children) => ({ type, props, children }), useState: (v) => [typeof v === 'function' ? v() : v, () => {}], useEffect: () => {}, useMemo: (fn) => fn(), useRef: (v) => ({ current: v }), useCallback: (fn) => fn },
    globalThis: {},
  }
  vm.runInNewContext(source, sandbox)
  assert.ok(factory, 'the module factory must register')
  return factory((name) => (name === 'react' ? sandbox.React : {}))
}

function collect(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) { for (const item of node) collect(item, out); return out }
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (node.children) for (const child of node.children) collect(child, out)
  return out
}

test('the settings section renders without throwing', async () => {
  const plugin = loadSection()
  let section = null
  plugin.apply({ slots: { inject: (_name, fn) => fn(), register: (_meta, component) => { section = component } } })
  assert.equal(typeof section, 'function', 'the section component must be registered')
  const shapes = [
    { keys: [], budgetPoll: null, orphans: [], log: [], migration: null },
    { keys: [{ id: 'a', label: 'a', state: { available: true, inflight: 0, concurrency: 8 } }], budgetPoll: { ok: true, at: Date.now(), keys: 1 }, orphans: [], log: [], migration: null },
    { keys: [{ id: 'b', label: 'b', state: { available: false, hardBlocked: 'cooling', cooldownUntil: Date.now() + 60000 } }], budgetPoll: { ok: false, reason: 'quota-500' }, orphans: ['USTC_POOL_GHOST_API_KEY'], log: [], migration: null },
  ]
  for (const data of shapes) {
    const element = section({ extra: data, ready: true })
    assert.ok(element, 'the section must return an element')
    const text = collect(element).join(' ')
    assert.ok(text.length > 0, 'the section must render visible text')
  }
})

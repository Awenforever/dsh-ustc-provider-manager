
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync('client.js', 'utf8')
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
  fetch: async () => { throw new Error('static') },
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout: () => 0,
}
vm.runInNewContext(source, sandbox)
const plugin = factory((name) => (name === 'react' ? React : {}))
const regs = new Map()
plugin.apply({ slots: { inject: (_name, fn) => fn(), register: (meta, component) => regs.set(meta.name, component) } })

const UNITLESS = new Set(['flex', 'flex-grow', 'flex-shrink', 'opacity', 'font-weight', 'line-height', 'z-index', 'order', 'zoom'])
function css(style) {
  if (!style || typeof style !== 'object') return ''
  return Object.entries(style).map(([k, v]) => {
    const prop = k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())
    // React appends px to numeric lengths; without this the preview silently dropped every
    // width/height and the status dots rendered at zero size.
    const value = typeof v === 'number' && !UNITLESS.has(prop) ? v + 'px' : v
    return prop + ':' + value
  }).join(';')
}
const voidTags = new Set(['br', 'hr', 'img', 'input'])
function html(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(html).join('')
  const { type, props, children } = node
  if (typeof type === 'function') return html(type({ ...props, children }))
  const attrs = []
  if (props.style) attrs.push('style="' + css(props.style) + '"')
  if (props.title) attrs.push('title="' + String(props.title).replace(/"/g, '&quot;') + '"')
  if (props.className) attrs.push('class="' + props.className + '"')
  if (voidTags.has(type)) return '<' + type + (attrs.length ? ' ' + attrs.join(' ') : '') + '>'
  return '<' + type + (attrs.length ? ' ' + attrs.join(' ') : '') + '>' + (children || []).map(html).join('') + '</' + type + '>'
}

const keyState = (inflight, windows, extra = {}) => ({ available: true, inflight, concurrency: 8, windows, ...extra })
const keys = [
  { id: 'wmw', label: 'wmw', credential: 'USTC_WMW_API_KEY', enabled: true, state: keyState(2, { '3h': { ratio: 0.17 }, '12h': { ratio: 0.21 }, '24h': { ratio: 0.15 } }) },
  { id: 'wjh', label: 'wjh', credential: 'USTC_WJH_API_KEY', enabled: true, state: keyState(0, { '3h': { ratio: 0.02 }, '12h': { ratio: 0.04 } }) },
  { id: 'lja', label: 'lja', credential: 'USTC_LJA_API_KEY', enabled: true, state: { available: false, hardBlocked: 'cooling', cooldownUntil: Date.now() + 45000, cooldownMs: 60000 } },
  { id: 'lxy', label: 'lxy', credential: 'USTC_LXY_API_KEY', enabled: true, state: keyState(1, { '3h': { ratio: 0.31 } }) },
  { id: 'flh', label: 'flh', credential: 'USTC_FLH_API_KEY', enabled: false, state: keyState(0, {}) },
]
const extra = {
  bindings: { 'sess-42': 'lxy' },
  stickySize: 1,
  budgetPoll: { ok: true, at: Date.now() },
  admission: { degraded: false },
}
const section = regs.get('settings.section')({ static: true, keys, extra, focusSession: 'sess-42', message: null })
const card = regs.get('sidebar.footer.action')({ static: true, keys, state: { bindings: { 'sess-42': 'lxy' }, fuse: { blocked: false, failures: 0 } }, focusSession: 'sess-42' })
const page = '<!doctype html><html><head><meta charset="utf-8"><style>body{background:#0b0b0d;color:#e8e8ea;font-family:system-ui,Segoe UI,sans-serif;margin:0;padding:24px;display:flex;gap:28px;align-items:flex-start}main{max-width:760px;flex:1}aside{width:260px;background:#16161a;border:1px solid #2a2a30;border-radius:10px}h2{font-size:13px;color:#9aa0a6;font-weight:600;margin:0 0 8px}</style></head><body>' +
  '<main><h2>设置 → USTC 号池</h2>' + html(section) + '</main>' +
  '<aside><h2>侧栏卡片</h2>' + html(card) + '</aside></body></html>'
fs.writeFileSync('preview.html', page)
console.log('bytes=' + page.length)

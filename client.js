window.__ModuleLoader__.load({
  id: 'dsh-ustc-provider-manager',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'dsh-ustc-provider-manager';
    const VERSION = '0.6.57';
    const STATE_ENDPOINT = '/plugins/dsh-ustc-provider-manager/state';
    const KEYS_ENDPOINT = '/plugins/dsh-ustc-provider-manager/keys';
    const KEY_ENDPOINT = '/plugins/dsh-ustc-provider-manager/key';
const IMPORT_ENDPOINT = '/plugins/dsh-ustc-provider-manager/import';

    const COLOR = {
      fg: 'var(--pd-card-fg, inherit)',
      muted: 'var(--pd-card-muted, var(--dsw-alias-label-secondary, #6b7280))',
      border: 'var(--pd-card-border, var(--dsw-alias-border-l1))',
      surface2: 'var(--pd-card-surface-2, transparent)',
      ok: 'var(--pd-card-ok, var(--dsw-alias-state-success-primary, #22c55e))',
      warn: 'var(--pd-card-warn, var(--dsw-alias-state-warn-primary, #d97706))',
      danger: 'var(--pd-card-danger, var(--dsw-alias-state-error-primary, #ef4444))',
      idle: 'var(--pd-card-idle, var(--dsw-alias-label-secondary, #6b7280))',
      // The dock now ships an accent per theme; the text on it must follow the card surface,
      // not a hardcoded white (which was unreadable on the dark theme's light-blue accent).
      accent: 'var(--pd-card-accent, var(--dsw-alias-button-primary-fill, #2563eb))',
      onAccent: 'var(--pd-card-bg, #ffffff)',
    }

    const STYLE = {
      root: { display: 'flex', flexDirection: 'column', gap: 12, padding: '4px 0' },
      hint: { fontSize: 12, color: COLOR.muted, lineHeight: 1.5 },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 13 },
      th: { textAlign: 'left', fontWeight: 600, padding: '6px 8px', whiteSpace: 'nowrap', borderBottom: '1px solid ' + COLOR.border, color: COLOR.muted },
      td: { padding: '6px 8px', borderBottom: '1px solid ' + COLOR.border },
      row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
      input: { flex: '1 1 140px', minWidth: 120, height: 30, padding: '0 8px', borderRadius: 6, border: '1px solid ' + COLOR.border, background: 'transparent', color: 'inherit' },
      button: { height: 28, padding: '0 10px', borderRadius: 6, border: '1px solid ' + COLOR.border, background: 'transparent', color: 'inherit', cursor: 'pointer' },
      primary: { height: 30, padding: '0 12px', borderRadius: 6, border: '1px solid transparent', background: COLOR.accent, color: COLOR.onAccent, cursor: 'pointer' },
      error: { fontSize: 12, color: COLOR.danger },
      ok: { fontSize: 12, color: COLOR.ok },
      badge: (color) => ({ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 7px', borderRadius: 9, border: '1px solid ' + color, color: 'var(--dsw-alias-label-primary)', fontSize: 11, lineHeight: '16px' }),
      dot: (color) => ({ width: 6, height: 6, borderRadius: 3, background: color, display: 'inline-block' }),
    };

    async function fetchJson(url, options) {
      const response = await fetch(url, options);
      let body = null;
      try { body = await response.json() } catch { body = null }
      // The host answers 200 even for a refused write ({ok:false, reason}), so the body
      // decides success -- otherwise a failed add reports green and the pasted key is lost.
      if (!response.ok || body === null || body.ok === false) {
        const reason = body && body.reason ? body.reason : 'HTTP ' + response.status;
        const error = new Error(reason);
        error.reason = reason;
        throw error;
      }
      return body;
    }

    /** Turn a server reason code into something a person can act on. */
    function failText(reason) {
      const map = {
        'quota-unavailable': '额度数据不可用（撞墙防护暂不生效）',
        'reserved-key-id': '这个名称是系统保留的（lb / llm），请换一个',
        'provider-route-owned-by-user': '该名已被你自己的 provider 占用，额度数据不可用',
        'provider-id-reserved': '这个名称与号池自身冲突，已跳过额度登记',
        'label-and-secret-required': '名称和 API Key 都不能为空',
        'duplicate-id': '这个名称已经存在（忽略大小写）',
        'credential-name-in-use': '这个凭据名已被占用（可能是另一把 Key，或残留的凭据；见上方提示）',
        'credentials-unavailable': '凭据服务不可用，无法保存 Key',
        'persist-failed': '写入配置失败，已回滚',
        'config-overridden': '号池配置被上层（$DSH_HOME/cordis.patch.yml）覆盖，无法写入。请把插件配置移到 profile 层，或从 home 层删除对应条目',
        'unknown-id': '这个 Key 已经不存在了',
        'cross-site-write-rejected': '请求被安全策略拒绝（跨站写入）',
        'body-too-large': '请求体过大',
        'enabled-boolean-required': '开关参数无效',
        'untrusted-peer': '远程访问被拒绝：需要在插件配置里设置 adminToken，并在打开页面时带上该 token',
        'untrusted-host': '这个地址不被信任：把主机名加入 trustedHosts，或用 127.0.0.1 打开',
        'null-origin': '请求来自不安全的来源，已拒绝',
        'cross-origin': '跨站请求已拒绝',
        'bad-origin': '请求来源无法识别，已拒绝',
        'credential-write-failed': '写入凭据失败，Key 未保存',
        'no-config-editor': '当前环境无法写配置，Key 未保存',
      };
      if (typeof reason !== 'string') return '未知错误';
      const key = reason.split(':')[0];
      return map[key] || reason;
    }

    /** Server-side budget diagnostics are codes; show something a user can act on. */
    function budgetReasonText(reason) {
      if (typeof reason !== 'string' || reason === '') return '未知原因'
      if (reason.startsWith('quota-')) {
        const status = reason.slice(6)
        if (status === '401' || status === '403') return '额度服务拒绝访问（' + status + '），检查额度插件是否启用'
        if (status === '404') return '没有找到额度插件（404）'
        return '额度服务返回 ' + status
      }
      if (reason === 'no keys in snapshot') return '额度快照里没有可用的 Key'
      if (/cached replay/i.test(reason)) return '额度数据全部来自缓存回放'
      if (/aborted|timeout/i.test(reason)) return '额度服务响应超时'
      return reason
    }

    function pressure(state) {
      const inflight = state && Number.isFinite(state.inflight) ? state.inflight : 0;
      const cap = state && Number.isFinite(state.concurrency) && state.concurrency > 0 ? state.concurrency : 8;
      const load = inflight / cap;
      if (!state) return { color: COLOR.idle, label: '—', inflight, cap };
      if (state.enabled === false) return { color: COLOR.idle, label: '已停用', inflight, cap };
      if (inflight === 0) return { color: COLOR.idle, label: '空闲', inflight, cap };
      if (load < 0.5) return { color: COLOR.ok, label: '轻松', inflight, cap };
      if (inflight < cap) return { color: COLOR.warn, label: '偏忙', inflight, cap };
      return { color: COLOR.danger, label: '满载', inflight, cap };
    }

    function statusColor(state) {
      if (!state) return COLOR.idle
      if (state.enabled === false) return COLOR.idle
      if (state.hardBlocked === 'blocked') return COLOR.danger
      if (state.hardBlocked === 'cooling') return COLOR.warn
      if (state.hardBlocked === 'busy' || state.hardBlocked === 'rpm') return COLOR.warn
      if (typeof state.softBlocked === 'string' && state.softBlocked.indexOf('wall') === 0) return COLOR.danger
      if (typeof state.softBlocked === 'string' && state.softBlocked.indexOf('near-wall') === 0) return COLOR.warn
      return pressure(state).color
    }

    function statusText(state) {
      if (!state) return '未知';
      if (state.enabled === false) return '已停用';
      if (state.hardBlocked === 'blocked') return '平台封禁';
      // The reason a key is resting matters: "冷却中 600s" alone does not tell a user
      // that their secret is wrong.
      if (state.lastError && typeof state.lastError.code === 'string') {
        if (state.lastError.code === 'AUTH') return '密钥无效或无权限';
        if (state.lastError.code === 'MISSING_CREDENTIAL') return '凭据缺失';
        if (state.lastError.code === 'QUOTA') return '额度已耗尽';
      }
      if (state.hardBlocked === 'cooling') return '冷却中 ' + Math.ceil(state.cooldownMs / 1000) + 's';
      if (state.hardBlocked === 'busy') return '并发已满';
      if (state.hardBlocked === 'rpm') return '触发限速';
      if (typeof state.softBlocked === 'string' && state.softBlocked.indexOf('wall') === 0) return '额度撞墙 ' + state.softBlocked.slice(5);
      if (typeof state.softBlocked === 'string' && state.softBlocked.indexOf('near-wall') === 0) return '接近撞墙 ' + state.softBlocked.slice(10);
      if (state.budgetFreshness === 'stale') return '额度数据过期';
      if (state.budgetFreshness === 'unknown') return '额度未知';
      return '可用';
    }

    function bindingFor(bindings, session) {
      if (bindings === null || typeof bindings !== 'object' || typeof session !== 'string') return null
      if (typeof bindings[session] === 'string') return bindings[session]
      const alt = session.indexOf('session-') === 0 ? session.slice(8) : 'session-' + session
      return typeof bindings[alt] === 'string' ? bindings[alt] : null
    }

    function windowsText(state) {
      if (!state || !state.windows) return '—';
      const parts = [];
      for (const id of ['3h', '12h', '24h']) {
        const window = state.windows[id];
        if (!window || typeof window.ratio !== 'number') continue;
        parts.push(id + ' ' + Math.round(window.ratio * 100) + '%');
      }
      return parts.length > 0 ? parts.join(' · ') : '—';
    }


  // Which conversation is focused? The host does not expose it, so each pane's composer dock
  // renders a hidden marker with its session id and a document-level resolver picks the pane
  // that contains the focused element. Same technique dsh-ustc-quota uses for its star.
  let activeSessionId = null
  const activeSessionListeners = new Set()
  const sessionProbes = new Map()
  let probeListening = false
  let probeObserver = null

  function setActiveSession(id) {
    if (activeSessionId === id) return
    activeSessionId = id
    for (const listener of activeSessionListeners) listener()
  }
  function subscribeActiveSession(listener) {
    activeSessionListeners.add(listener)
    return () => activeSessionListeners.delete(listener)
  }
  function nearestCommonAncestor(a, b) {
    const seen = new Set()
    for (let node = a; node; node = node.parentElement) seen.add(node)
    for (let node = b; node; node = node.parentElement) if (seen.has(node)) return node
    return null
  }
  function elementDepth(node) {
    let depth = 0
    for (let current = node; current; current = current.parentElement) depth += 1
    return depth
  }
  function hasOtherSessionMarker(container, sessionId) {
    for (const [otherId, markers] of sessionProbes) {
      if (otherId === sessionId) continue
      for (const marker of markers) if (container.contains(marker)) return true
    }
    return false
  }
  function resolveSessionForTarget(target) {
    if (!target || target.nodeType !== 1 || typeof document === 'undefined') return null
    let best = null
    for (const [id, markers] of sessionProbes) {
      for (const marker of markers) {
        const common = nearestCommonAncestor(marker, target)
        if (!common || common === document.body || common === document.documentElement) continue
        if (hasOtherSessionMarker(common, id)) continue
        const depth = elementDepth(common)
        if (!best || depth > best.depth) best = { id, depth }
      }
    }
    return best ? best.id : null
  }
  function findExplicitFocusedSession() {
    for (const [id, markers] of sessionProbes) {
      for (const marker of markers) {
        for (let node = marker.parentElement; node && node !== document.body; node = node.parentElement) {
          const focused = node.getAttribute && node.getAttribute('data-focused')
          const selected = node.getAttribute && node.getAttribute('aria-selected')
          if (focused === 'true' || selected === 'true') return id
        }
      }
    }
    return null
  }
  function handleSessionFocusEvent(event) {
    const id = resolveSessionForTarget(event.target)
    if (id) setActiveSession(id)
  }
  function ensureProbeListeners() {
    if (probeListening || typeof document === 'undefined') return
    probeListening = true
    document.addEventListener('focusin', handleSessionFocusEvent, true)
    document.addEventListener('pointerdown', handleSessionFocusEvent, true)
    if (typeof MutationObserver !== 'undefined') {
      probeObserver = new MutationObserver(() => {
        const explicit = findExplicitFocusedSession()
        if (explicit) setActiveSession(explicit)
      })
      probeObserver.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-focused', 'aria-selected'] })
    }
  }
  function SessionProbe(props) {
    const id = props && typeof props.sessionId === 'string' ? props.sessionId : null
    const ref = React.useRef(null)
    React.useEffect(() => {
      if (id === null || ref.current === null) return undefined
      const node = ref.current
      let markers = sessionProbes.get(id)
      if (markers === undefined) { markers = new Set(); sessionProbes.set(id, markers) }
      markers.add(node)
      ensureProbeListeners()
      return () => {
        const set = sessionProbes.get(id)
        if (set !== undefined) { set.delete(node); if (set.size === 0) sessionProbes.delete(id) }
      }
    }, [id])
    return h('span', { ref, 'data-ustc-pool-session': id || '', style: { display: 'none' } })
  }


    /** Highest window ratio, as an integer percent; null when there is no data. */
    function worstRatio(state) {
      if (!state || !state.windows) return null
      let worst = null
      for (const id of ['3h', '12h', '24h']) {
        const window = state.windows[id]
        if (!window || typeof window.ratio !== 'number') continue
        const value = Math.round(window.ratio * 100)
        if (worst === null || value > worst) worst = value
      }
      return worst
    }

    // The sidebar card: one line per key, colour carries the state. The star marks the key
    // the focused conversation is using (same probe as the settings table).
    function PoolCard(props) {
      const fixed = props && props.static === true ? props : null
      const [keys, setKeys] = React.useState(fixed && Array.isArray(fixed.keys) ? fixed.keys : null)
      const [state, setState] = React.useState(fixed ? (fixed.state ?? null) : null)
      const [failed, setFailed] = React.useState(fixed ? fixed.failed === true : false)
      const [failedReason, setFailedReason] = React.useState(fixed && typeof fixed.failedReason === 'string' ? fixed.failedReason : '')
      const [focusSession, setFocusSession] = React.useState(fixed && typeof fixed.focusSession === 'string' ? fixed.focusSession : activeSessionId)
      React.useEffect(() => subscribeActiveSession(() => setFocusSession(activeSessionId)), [])
      React.useEffect(() => {
        if (fixed !== null) return undefined
        let alive = true
        const load = async () => {
          try {
            // These are read-only loopback routes; the settings section adds the admin token
            // for remote administration, but the card only needs to read.
            const keysBody = await fetchJson(KEYS_ENDPOINT)
            const stateBody = await fetchJson(STATE_ENDPOINT)
            if (!alive) return
            setKeys(Array.isArray(keysBody.keys) ? keysBody.keys : [])
            setState(stateBody)
            setFailed(false)
          } catch (error) {
            if (!alive) return
            setFailed(true)
            setFailedReason(String(error && (error.reason || error.message) || error).slice(0, 120))
          }
        }
        void load()
        const timer = setInterval(load, 30_000)
        return () => { alive = false; clearInterval(timer) }
      }, [])
      const list = Array.isArray(keys) ? keys : []
      const bindings = state && state.bindings && typeof state.bindings === 'object' ? state.bindings : null
      const boundKey = bindingFor(bindings, focusSession)
      const lastKey = state && state.lastServed && typeof state.lastServed.key === 'string' ? state.lastServed.key : null
      const focusKey = boundKey !== null ? boundKey : lastKey
      const focusWhy = boundKey !== null ? '当前对话正在使用' : lastKey !== null ? '最近一次请求使用' : ''
      const usable = list.filter((key) => !(key.state && key.state.hardBlocked)).length
      const fuse = state && state.fuse ? state.fuse : null
      const fuseColor = fuse === null ? COLOR.idle
        : fuse.blocked ? COLOR.danger
          : fuse.failures > 0 ? COLOR.warn
            : COLOR.ok
      const header = h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 'var(--pd-header-gap, 6px)',
          marginBottom: 'var(--pd-header-margin-bottom, 6px)',
          fontWeight: 600,
        },
      },
        // A fixed icon box keeps the header baseline identical to the other cards; the dot
        // is 6px, so it is centred inside the box instead of pushing the text down.
        h('span', {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 'var(--pd-header-icon, 14px)',
            height: 'var(--pd-header-icon, 14px)',
            flex: '0 0 auto',
          },
        }, h('span', { style: STYLE.dot(fuseColor) })),
        h('span', {
          style: {
            fontSize: 'var(--pd-header-title-size, 13px)',
            fontWeight: 'var(--pd-header-title-weight, 700)',
            lineHeight: 'var(--pd-header-title-line-height, 1.2)',
          },
        }, 'USTC 号池'),
        h('span', { style: { marginLeft: 'auto', fontWeight: 400, color: COLOR.muted, maxWidth: '60%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: failed ? failedReason : undefined },
          failed ? '读取失败：' + (failedReason || '未知') : list.length === 0 ? '未配置' : usable + '/' + list.length))
      if (list.length === 0) {
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12, padding: 0, margin: 0, width: '100%', minWidth: 0, boxSizing: 'border-box' } }, header)
      }
      const rows = list.map((key) => {
        const keyState = key.state || null
        const tone = statusColor(keyState)
        const load = pressure(keyState)
        const worst = worstRatio(keyState)
        const blocked = Boolean(keyState && keyState.hardBlocked)
        return h('div', {
          key: key.id,
          title: key.id + ' · ' + (key.enabled === false ? '已停用' : statusText(keyState)),
          style: Object.assign({}, { display: 'flex', alignItems: 'center', gap: 6 }, key.enabled === false ? { opacity: 0.45 } : {}),
        },
        h('span', { style: STYLE.dot(tone) }),
        h('span', { title: focusKey === key.id ? focusWhy : key.id, style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          (key.label || key.id) + (focusKey === key.id ? ' *' : '')),
        h('span', { style: { marginLeft: 'auto', color: COLOR.muted, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } },
          key.enabled === false ? '停用' : (blocked ? '—' : load.inflight + '/' + load.cap) + (worst === null ? '' : ' · ' + worst + '%')))
      })
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12, padding: 0, margin: 0, width: '100%', minWidth: 0, boxSizing: 'border-box' } }, header, ...rows)
    }

    function SettingsSection(props) {
      // The host passes no props. A test may pass {static:true, keys, extra, message,…} to
      // render a specific state without faking the polling loop (a fake loop once made the
      // "shape" test compare three identical loading screens).
      const fixed = props && props.static === true ? props : null;
      const [keys, setKeys] = React.useState(fixed ? (fixed.keys ?? null) : null);
      const [fuse, setFuse] = React.useState(fixed ? (fixed.fuse ?? null) : null);
      const [extra, setExtra] = React.useState(fixed ? (fixed.extra ?? null) : null);
      const [label, setLabel] = React.useState('');
      const [secret, setSecret] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [pendingId, setPendingId] = React.useState(null);
      const [message, setMessage] = React.useState(fixed ? (fixed.message ?? null) : null);
      const [readFailed, setReadFailed] = React.useState(fixed ? fixed.readFailed === true : false)
      const [focusSession, setFocusSession] = React.useState(fixed && typeof fixed.focusSession === 'string' ? fixed.focusSession : activeSessionId)
      React.useEffect(() => subscribeActiveSession(() => setFocusSession(activeSessionId)), []);
      const [stateStale, setStateStale] = React.useState(fixed ? fixed.stateStale === true : false);
      const alive = React.useRef(true);
      const seq = React.useRef(0);

      // A remote page is refused unless it carries the operator's token; report that in
      // words instead of printing the raw guard code.
      const token = () => (typeof window !== 'undefined' && typeof window.__DSH_POOL_TOKEN__ === 'string'
        ? window.__DSH_POOL_TOKEN__
        : '')
      const withToken = (headers) => {
        const value = token()
        return value === '' ? headers : Object.assign({}, headers, { 'x-dsh-pool-token': value })
      }
      // Every call goes through withToken: reads and writes alike, or remote
      // administration works for viewing but fails on every change.
      const call = (url, init = {}) => fetchJson(url, Object.assign({}, init, {
        headers: withToken(Object.assign({}, init.headers || {})),
      }))

      const refresh = React.useCallback(async () => {
        const mine = ++seq.current;
        try {
          const keysBody = await call(KEYS_ENDPOINT, { headers: withToken({}) });
          if (!alive.current || mine !== seq.current) return;
          setKeys(Array.isArray(keysBody.keys) ? keysBody.keys : []);
          // Only a read error is cleared by a successful read: a failed write must stay
          // on screen until the user acts on it.
          // A successful read must not erase what the user just did: a write result stays
          // on screen until the next write replaces it.
          setMessage((current) => (current !== null && current.source === 'write' ? current : null));
          setReadFailed(false);
        } catch (error) {
          if (alive.current && mine === seq.current) {
            setReadFailed(true);
            setMessage({ kind: 'err', source: 'read', text: '读取号池失败：' + failText(error.reason) });
          }
        }
        try {
          const stateBody = await call(STATE_ENDPOINT);
          if (!alive.current || mine !== seq.current) return;
          setStateStale(false);
          setFuse(stateBody.fuse || null);
          setExtra({
            admission: stateBody.admission || null,
            migration: stateBody.migration || null,
            stickySize: stateBody.stickySize ?? null,
        bindings: stateBody.bindings && typeof stateBody.bindings === 'object' ? stateBody.bindings : null,
        lastServed: stateBody.lastServed && typeof stateBody.lastServed === 'object' ? stateBody.lastServed : null,
            budgetPoll: stateBody.budgetPoll || null,
            // The version the HOST is running: /state.version is the only way to notice a
            // client/host drift after a partial deploy.
            version: typeof stateBody.version === 'string' ? stateBody.version : null,
            // Without this the orphans section renders nothing and a stranded secret stays
            // invisible, which is the whole reason it exists.
            orphans: Array.isArray(stateBody.orphans) ? stateBody.orphans : [],
            log: stateBody.log || [],
          });
        } catch {
          // Keep the last values, but say they are stale instead of silently freezing.
          if (alive.current && mine === seq.current) setStateStale(true);
        }
      }, []);

      React.useEffect(() => {
        // A fixed-state render must not poll: that is what made the old test meaningless.
        if (fixed) return undefined;
        alive.current = true;
        void refresh();
        const timer = setInterval(() => { if (!document.hidden) void refresh() }, 8000);
        const onVisible = () => { if (!document.hidden) void refresh() };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
          alive.current = false;
          clearInterval(timer);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, [refresh]);

      const add = async () => {
        if (busy) return;
        if (label.trim() === '' || secret.trim() === '') {
          setMessage({ kind: 'err', source: 'write', text: '名称和 API Key 都不能为空' });
          return;
        }
        setBusy(true);
        setMessage(null);
        try {
          const body = await call(KEYS_ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-pool-write': '1' },
            body: JSON.stringify({ label: label.trim(), secret: secret.trim() }),
          });
          setLabel('');
          setSecret('');
          // Echo what the user typed (the server may normalise or truncate the label).
          const saved = (Array.isArray(body.keys) ? body.keys : []).find((entry) => entry && entry.id === body.id)
          const added = (saved && saved.label) || body.id
          // source:'write' keeps this on screen: the refresh that follows a successful
          // add would otherwise clear it before it is ever painted.
          setMessage(body.warning
            ? { kind: 'warn', source: 'write', text: '已添加 ' + added + '，但额度数据不可用：' + failText(body.warning) }
            : { kind: 'ok', source: 'write', text: '已添加 ' + added + '（凭据 ' + body.ref + '）' });
          await refresh();
        } catch (error) {
          setMessage({ kind: 'err', source: 'write', text: '添加失败：' + failText(error.reason) });
        } finally {
          setBusy(false);
        }
      };

      const importKeys = async () => {
        if (busy) return;
        setBusy(true);
        setMessage(null);
        try {
          const body = await call(IMPORT_ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-pool-write': '1' },
            body: '{}',
          });
          const added = Array.isArray(body.imported) ? body.imported : [];
          const skipped = Array.isArray(body.skipped) ? body.skipped : [];
          setMessage(added.length === 0
            ? { kind: 'ok', source: 'write', text: skipped.length === 0 ? '没有可导入的 USTC provider' : '全部已存在，跳过 ' + skipped.length + ' 个' }
            : { kind: 'ok', source: 'write', text: '已导入 ' + added.join('、') + (skipped.length > 0 ? '；跳过 ' + skipped.length + ' 个已存在的' : '') });
          await refresh();
        } catch (error) {
          setMessage({ kind: 'err', source: 'write', text: '导入失败：' + failText(error.reason) });
        } finally {
          setBusy(false);
        }
      };

      const toggle = async (id, enabled) => {
        if (pendingId !== null) return;
        setPendingId(id);
        setMessage(null);
        try {
          await call(KEY_ENDPOINT + '?id=' + encodeURIComponent(id), {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-pool-write': '1' },
            body: JSON.stringify({ enabled }),
          });
          await refresh();
        } catch (error) {
          setMessage({ kind: 'err', source: 'write', text: '切换失败：' + failText(error.reason) });
        } finally {
          setPendingId(null);
        }
      };

      const remove = async (id) => {
        if (pendingId !== null) return;
        const confirmFn = typeof window !== 'undefined' ? window.confirm : undefined;
        if (typeof confirmFn === 'function' && !confirmFn('从号池移除 ' + id + '？号池自有的凭据会一并清理，重启后不会回来。')) return;
        setPendingId(id);
        setMessage(null);
        try {
          await call(KEY_ENDPOINT + '?id=' + encodeURIComponent(id), { method: 'DELETE', headers: { 'x-dsh-pool-write': '1' } });
          await refresh();
          setMessage({ kind: 'ok', source: 'write', text: '已移除 ' + id });
        } catch (error) {
          setMessage({ kind: 'err', source: 'write', text: '删除失败：' + failText(error.reason) });
        } finally {
          setPendingId(null);
        }
      };

      // A null entry (proxy, older server, contract drift) must not blank the whole page.
      const keyList = (keys || []).filter((key) => key !== null && typeof key === 'object')
      const usable = keyList.filter((key) => key.enabled !== false && !(key.state && key.state.hardBlocked)).length
      const total = keyList.length
      const soonest = keyList
        .map((key) => (key.state && Number.isFinite(key.state.cooldownMs) ? key.state.cooldownMs : 0))
        .filter((ms) => ms > 0)
        .sort((left, right) => left - right)[0]
      // "usable" means the pool could dispatch to it; without quota data the wall
      // protection is not active, so say "selectable" rather than implying it is safe.
    // Must be declared before the availability line: using it earlier threw a TDZ
    // error and crashed the entire settings section on the real host.
const budget = extra && extra.budgetPoll ? extra.budgetPoll : null
      const budgetDown = budget !== null && budget.ok === false
      const admission = extra && extra.admission ? extra.admission : null
      const degraded = admission !== null && admission.degraded === true
      const availability = total === 0
        ? '还没有 Key'
        : budgetDown
          ? total + ' 把可选 · 额度数据不可用'
          : usable === total
            ? total + ' 把可用'
            : usable + '/' + total + ' 把可用' + (soonest ? ' · 最近 ' + Math.ceil(soonest / 1000) + 's 恢复' : '')
      // Serving past a wall is the plugin's whole promise; saying nothing about it makes the
      // panel claim the pool is healthy while every key is over the line.
      const degradedLine = degraded
        ? h('div', { style: STYLE.hint },
          '已降级服务：' + (admission.reason === 'all-wall' ? '所有 Key 都已过额度墙' : String(admission.reason || 'over the wall'))
          + (admission.borrowedFrom ? ' · 本次请求从 ' + admission.borrowedFrom + ' 借用' : '')
          + (admission.tier ? ' · tier ' + admission.tier : ''))
        : null

      const bindings = (extra && extra.bindings && typeof extra.bindings === 'object') ? extra.bindings : null
      const boundKey = bindingFor(bindings, focusSession)
      // Edge requests carry no conversation id (pi-ai sends only user-agent), so a
      // conversation-to-key binding usually does not exist. The key that served the most
      // recent request is the closest truthful signal, and the tooltip says which one it is.
      const lastKey = extra && extra.lastServed && typeof extra.lastServed.key === 'string' ? extra.lastServed.key : null
      const focusKey = boundKey !== null ? boundKey : lastKey
      const focusWhy = boundKey !== null ? '当前对话正在使用' : lastKey !== null ? '最近一次请求使用' : ''
      const rows = keyList.map((key) => {
        const state = key.state || null
        const load = pressure(state)
        const tone = statusColor(state)
        // The star marks the key serving the focused conversation. The window numbers keep
        // their own meaning; a star there said "this window" and read like a key marker.
        const bound = focusKey === key.id
        return h('tr', { key: key.id },
          h('td', { style: STYLE.td, title: key.id + ' · ' + statusText(state) },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' } },
              h('span', { style: STYLE.dot(tone) }),
              h('span', { style: { fontWeight: 600 } }, (key.label || key.id) + (bound ? ' *' : '')))),
          h('td', {
            style: Object.assign({}, STYLE.td, { whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }),
            // A key that cannot be used has no meaningful load; show a dash and let the
            // tooltip carry the reason, so it never reads as an idle key.
            title: state && state.hardBlocked ? statusText(state) : load.label + ' ' + load.inflight + ' / ' + load.cap,
          }, key.enabled === false ? '停用' : state && state.hardBlocked ? '—' : load.inflight + '/' + load.cap),
          h('td', {
            style: Object.assign({}, STYLE.td, { whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }),
            title: '3 小时 / 12 小时 / 24 小时窗口用量',
          }, windowsText(state)),
          h('td', { style: Object.assign({}, STYLE.td, { whiteSpace: 'nowrap' }) },
            h('button', {
              style: Object.assign({}, STYLE.button, pendingId !== null ? { opacity: 0.6, cursor: 'default' } : {}),
              disabled: pendingId !== null,
              onClick: () => void toggle(key.id, key.enabled === false),
            }, key.enabled === false ? '启用' : '停用'),
            ' ',
            h('button', {
              style: Object.assign({}, STYLE.button, pendingId !== null ? { opacity: 0.6, cursor: 'default' } : {}),
              disabled: pendingId !== null,
              onClick: () => void remove(key.id),
            }, pendingId === key.id ? '处理中…' : '删除')),)
      });

      const fuseLine = fuse === null ? null : h('div', {
        style: fuse.blocked ? STYLE.error : STYLE.hint,
        role: 'status',
      }, (() => {
        if (fuse.stage === 'probe') return '半开探测中：其余请求暂时被拒'
        if (fuse.stage === 'blocked') return '熔断中 ' + Math.ceil((fuse.retryAfterMs || 0) / 1000) + 's · 连续失败 ' + fuse.failures + '（' + (fuse.lastCode || 'unknown') + '）'
        if (fuse.stage === 'armed') return '冷却已结束：下一请求将作为探针（最近失败 ' + (fuse.lastCode || 'unknown') + '）'
        return '熔断未触发 · 连续失败 ' + fuse.failures + ' / ' + fuse.threshold
      })());

      const orphans = extra && Array.isArray(extra.orphans) ? extra.orphans : []
      const orphanLine = orphans.length === 0 ? null : h('div', { style: STYLE.hint, role: 'status' },
        '发现 ' + orphans.length + ' 个没有对应 Key 的残留凭据（' + orphans.join('、') + '）。'
        + '它们会占用同名 Key 的凭据名；如确认无用，可让管理员在凭据服务里删除。')

      const budgetLine = budget === null ? null : h('div', { style: STYLE.hint },
        budget.ok === false
          ? '额度数据不可用：' + budgetReasonText(budget.reason)
          : (budget.at ? '额度数据 ' + Math.max(0, Math.round((Date.now() - budget.at) / 1000)) + 's 前' : '额度数据尚未就绪'))
      const migration = extra && extra.migration ? extra.migration : null
      const migrationLine = migration === null ? null : h('div', { style: STYLE.hint },
        '最近迁移：' + migration.from + ' → ' + (migration.to ?? '?') + '（' + migration.reason + '）'
        + (Number.isFinite(migration.ttwMs) ? ' · 距墙 ' + Math.max(0, Math.round(migration.ttwMs / 1000)) + 's' : '')
        + (Number.isFinite(migration.ratio) ? ' · 已用 ' + Math.round(migration.ratio * 100) + '%' : '')
        + (migration.at ? ' · ' + new Date(migration.at).toLocaleTimeString() : ''))
      const recent = (Array.isArray(extra && extra.log) ? extra.log : []).filter((entry) => entry !== null && typeof entry === 'object').slice(-6)
      const events = recent.length === 0 ? null : h('details', { style: STYLE.hint },
        h('summary', null, '最近事件'),
        h('ul', { style: { margin: '6px 0 0 16px', padding: 0 } },
          recent.map((entry, index) => h('li', { key: index },
            new Date(entry.at || Date.now()).toLocaleTimeString() + ' · ' + String(entry.kind || 'event')
            + (entry.key ? ' · ' + entry.key : '')
            + (entry.to ? ' → ' + entry.to : '')
            + (entry.code ? ' · ' + entry.code : '')
            + (typeof entry.reason === 'string' ? ' · ' + entry.reason : '')
            + (entry.pending ? ' · 待处理 ' + entry.pending : '')
            + (typeof entry.message === 'string' ? ' · ' + entry.message : '')))));

      return h('div', { style: STYLE.root },
        h('div', { style: STYLE.row },
          h('span', { style: { fontWeight: 600 } }, 'USTC 号池'),
          h('span', { style: STYLE.hint }, (extra && typeof extra.version === 'string' && extra.version !== ''
        ? 'v' + extra.version + (extra.version === VERSION ? '' : '（界面 ' + VERSION + '）')
        : 'v' + VERSION) + ' · ' + (keys === null ? (readFailed ? '读取失败' : '加载中…') : keyList.length + ' 把 Key')
            + (keys !== null ? ' · ' + availability : '')
            + (extra && Number.isFinite(extra.stickySize) ? ' · 粘性 ' + extra.stickySize : ''))),
        h('div', { style: STYLE.hint }, 'Key 保存在本机凭据服务，界面与日志都不显示明文。号池按并发与额度自动挑选，撞墙前自动迁移。'),
        stateStale ? h('div', { style: STYLE.hint, role: 'status' }, '运行状态刷新失败：下面显示的是最后一次成功读取的值') : null,
        orphanLine,
        fuseLine,
        degradedLine,
        migrationLine,
        h('table', { style: STYLE.table },
          h('thead', null, h('tr', null,
            h('th', { scope: 'col', style: STYLE.th }, 'Key'),
            h('th', { scope: 'col', style: STYLE.th }, '并发'),
            h('th', { scope: 'col', style: STYLE.th }, '窗口用量'),
            h('th', { scope: 'col', style: STYLE.th }, '操作'))),
          h('tbody', null, rows.length > 0 ? rows : h('tr', null,
            h('td', { style: STYLE.td, colSpan: 4 }, keys === null ? (readFailed ? '读取失败，请检查服务或重试' : '加载中…') : '还没有 Key')))),
        h('form', {
          style: STYLE.row,
          onSubmit: (event) => { event.preventDefault(); void add() },
        },
          h('label', { htmlFor: NS + '-label', style: { display: 'none' } }, '名称'),
          h('input', {
            id: NS + '-label',
            'aria-label': '名称，如 wmw（最多 64 字符）',
            title: '最多 64 字符',
            style: Object.assign({}, STYLE.input, { flex: '1 1 200px', minWidth: 180 }),
            placeholder: '名称，如 wmw',
            maxLength: 64,
            value: label,
            onChange: (event) => setLabel(event.target.value),
          }),
          h('label', { htmlFor: NS + '-secret', style: { display: 'none' } }, 'API Key'),
          h('input', {
            id: NS + '-secret',
            'aria-label': 'API Key',
            style: STYLE.input,
            type: 'password',
            autoComplete: 'new-password',
            placeholder: 'API Key',
            value: secret,
            onChange: (event) => setSecret(event.target.value),
          }),
          h('button', { type: 'submit', style: STYLE.primary, disabled: busy }, busy ? '添加中…' : '添加 Key'),
          ' ',
          h('button', {
            type: 'button',
            style: STYLE.button,
            disabled: busy,
            title: '把 profile 里已有的 ustc-* provider 导入号池，已存在的会跳过',
            onClick: () => void importKeys(),
          }, busy ? '处理中…' : '从 provider 导入')),
        budgetLine,
        message === null ? null : h('div', {
          role: 'status',
          'aria-live': 'polite',
          style: message.kind === 'ok' ? STYLE.ok : STYLE.error,
        }, message.text),
        events,
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'ustc-pool-session-probe',
          order: -999,
        }, SessionProbe));
        // The panel dock draws an absolutely positioned overlay over this slot's area, so a
        // plain sidebar entry ends up underneath it and looks missing. Register with the dock
        // when it exists (it carries side switching, stacking, theme variables and header
        // alignment) and keep the plain entry only as a fallback for hosts without the dock.
        let nativeDispose = null
        ctx.slots.inject('sidebar.footer.action', () => {
          nativeDispose = ctx.slots.register({
            name: 'sidebar.footer.action',
            id: 'ustc-pool-card',
            order: 10,
          }, PoolCard)
          return nativeDispose
        });
        ctx.effect(() => {
          let dispose = null
          let disposed = false
          let timer = 0
          let attempts = 0
          const register = () => {
            const dock = typeof window === 'undefined' ? null : window.__dshPanelDock
            if (!dock) {
              // The dock is optional. Retry briefly, then stop waking the CPU.
              attempts += 1
              if (attempts > 40) return
              timer = setTimeout(register, attempts <= 20 ? 250 : 2_000)
              return
            }
            if (disposed) return
            try {
              dispose = dock.define({
                id: 'ustc-pool',
                title: 'USTC 号池',
                order: 10,
                side: 'left',
                // Below ~230px the load column starts wrapping; the dock promises not to go
                // narrower and only takes the difference from the conversation.
                minWidth: 230,
                height: 'auto',
                component: (props) => h(PoolCard, props || {}),
              })
              // The native entry is now covered by the dock overlay; drop it so it cannot be
              // counted as a stray sibling or double-render.
              if (typeof nativeDispose === 'function') { nativeDispose(); nativeDispose = null }
            } catch (error) {
              console.error('dsh-ustc-provider-manager: dock registration failed', error)
            }
          }
          register()
          return () => {
            disposed = true
            if (timer) clearTimeout(timer)
            if (typeof dispose === 'function') dispose()
          }
        }, 'dsh-ustc-provider-manager: dock card')
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: NS,
          order: 30,
          label: () => 'USTC 号池',
        }, SettingsSection));
      },
    };
  },
});

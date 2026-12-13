// dsh-remote-agybridge — Client half (settings page).
window.__ModuleLoader__.load({
  id: 'dsh-remote-agybridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-remote-agybridge'
    const ROUTE = 'plugins/dsh-remote-agybridge/ui/'
    const L = {
      zh: {
        'ui.pageTitle': '远程agy桥接',
        'ui.subtitle': '查看桥接状态并测试远程连接',
        'ui.ready': '运行正常',
        'ui.notReady': '需要检查',
        'ui.loading': '正在刷新…',
        'ui.refresh': '刷新状态',
        'ui.reregister': '重新注册',
        'ui.reregisterDone': '已更新 {n} 个 MCP 配置和 {h} 个 Hook 配置',
        'ui.ping': '测试远程连接',
        'ui.pingOne': '测试',
        'ui.pingOk': '{name} 连接正常（{ms} ms）',
        'ui.pingFail': '{name} 连接失败：{msg}',
        'ui.checks': '桥接状态',
        'ui.check.enabled': '插件已启用',
        'ui.check.shim': '桥接脚本已就绪',
        'ui.check.webserver': 'Web 服务已就绪',
        'ui.check.endpoint': 'MCP 端点已就绪',
        'ui.check.mirror': '已发现远程工作区',
        'ui.check.tools': '远程工具已就绪',
        'ui.check.registry': 'MCP 注册已生效',
        'ui.check.hooks': 'PreToolUse Hook 已生效',
        'ui.check.accounts': '已发现 Antigravity 账号',
        'ui.error': '无法读取桥接状态：{msg}',
        'ui.busy': '处理中…',
        'ui.mirrors': '全部远程镜像（{n}）',
        'ui.noMirrors': '尚未发现远程镜像',
        'ui.detail.enabledOff': '桥接已禁用',
        'ui.detail.noOrigin': 'Web 服务尚未绑定',
        'ui.detail.noEndpoint': 'MCP 端点尚未发布',
        'ui.detail.noMirror': '请先连接远程主机并选择工作区',
        'ui.detail.mirrors': '已发现 {n} 个远程镜像',
        'ui.detail.tools': '已提供 {n} 个远程工具',
        'ui.detail.regOff': 'MCP 注册已关闭',
        'ui.detail.registry': '{live}/{total} 个 MCP 配置已生效',
        'ui.detail.hooksOff': 'PreToolUse Hook 已关闭',
        'ui.detail.hooks': '{live}/{total} 个 Hook 配置已生效（{mode}）',
        'ui.detail.accounts': '已发现 {n} 个账号目录',
      },
      en: {
        'ui.pageTitle': 'Remote Agy Bridge',
        'ui.subtitle': 'Check bridge health and test remote connections',
        'ui.ready': 'Ready',
        'ui.notReady': 'Needs attention',
        'ui.loading': 'Refreshing…',
        'ui.refresh': 'Refresh',
        'ui.reregister': 'Re-register',
        'ui.reregisterDone': 'Updated {n} MCP files and {h} hook files',
        'ui.ping': 'Test remote connection',
        'ui.pingOne': 'Test',
        'ui.pingOk': '{name} connected ({ms} ms)',
        'ui.pingFail': '{name} connection failed: {msg}',
        'ui.checks': 'Bridge status',
        'ui.check.enabled': 'Plugin enabled',
        'ui.check.shim': 'Bridge script ready',
        'ui.check.webserver': 'Web server ready',
        'ui.check.endpoint': 'MCP endpoint ready',
        'ui.check.mirror': 'Remote workspaces found',
        'ui.check.tools': 'Remote tools ready',
        'ui.check.registry': 'MCP registered',
        'ui.check.hooks': 'PreToolUse hook active',
        'ui.check.accounts': 'Antigravity accounts found',
        'ui.error': 'Cannot read bridge status: {msg}',
        'ui.busy': 'Working…',
        'ui.mirrors': 'Remote mirrors ({n})',
        'ui.noMirrors': 'No remote mirrors found',
        'ui.detail.enabledOff': 'Bridge disabled',
        'ui.detail.noOrigin': 'Web server not bound yet',
        'ui.detail.noEndpoint': 'MCP endpoint not published yet',
        'ui.detail.noMirror': 'Connect a remote host and select its workspace first',
        'ui.detail.mirrors': '{n} remote mirrors found',
        'ui.detail.tools': '{n} remote tools available',
        'ui.detail.regOff': 'MCP registration disabled',
        'ui.detail.registry': '{live}/{total} MCP configurations active',
        'ui.detail.hooksOff': 'PreToolUse hook disabled',
        'ui.detail.hooks': '{live}/{total} hook configurations active ({mode})',
        'ui.detail.accounts': '{n} account directories found',
      },
    }

    let ACTIVE_LANG = 'zh'
    let localeService = null
    function makeTr() {
      const dict = L[ACTIVE_LANG] || L.en
      return (key, params) => {
        let text = dict[key]
        if (text === undefined && ACTIVE_LANG !== 'en') text = L.en[key]
        if (text === undefined) text = key
        if (params) text = String(text).replace(/\{(\w+)\}/g, (m, p) => (p in params ? String(params[p]) : m))
        return text
      }
    }
    let tr = makeTr()

    function wireLocale(ctx) {
      try {
        const locale = ctx && ctx.get && ctx.get('locale')
        if (!locale || typeof locale.register !== 'function') return
        localeService = locale
        ACTIVE_LANG = locale.getLocale().active
        const dispose = locale.register(NS, { zh: L.zh, en: L.en })
        const bound = locale.bind(NS)
        tr = (key, params) => {
          let text = bound(key, params)
          if (text === key) text = makeTr()(key, params)
          return text
        }
        if (ctx.effect) ctx.effect(() => dispose, 'dsh-remote-agybridge.locale')
      } catch { /* local dictionaries remain available */ }
    }

    function apiPath(suffix) {
      if (window.location && window.location.protocol === 'dsh-app:') return '/api/' + ROUTE + suffix
      const base = typeof document !== 'undefined' ? document.baseURI : ''
      if (!base) return '/' + ROUTE + suffix
      try {
        const baseUrl = new URL(base)
        if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') return '/' + ROUTE + suffix
        return new URL('.', baseUrl).pathname + ROUTE + suffix
      } catch { return '/' + ROUTE + suffix }
    }

    async function uiCall(suffix, method, bodyObj, signal) {
      const res = await fetch(apiPath(suffix), {
        method: method || 'GET', credentials: 'same-origin', signal,
        headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
        body: method === 'POST' ? JSON.stringify(bodyObj || {}) : undefined,
      })
      const body = await res.json().catch(() => null)
      if (!res.ok && (!body || body.ok === undefined)) throw new Error('HTTP ' + res.status)
      return body
    }

    const STYLE_PLUGIN = 'dsh-remote-agybridge'
    const CSS = `
      .rb-page {
        --rb-ok: var(--dsw-static-green-500, #22c55e);
        --rb-warn: var(--dsw-static-amber-500, #f59e0b);
        --rb-bad: var(--dsw-static-red-500, #ef4444);
        --rb-ok-ink: #15803d;
        --rb-warn-ink: #b45309;
        --rb-bad-ink: #b91c1c;
        --rb-ok-dot: #166534;
        --rb-bad-dot: #b91c1c;
        --rb-ok-ring: #206c41;
        --rb-bad-ring: #a01b1b;
        --rb-warn-ring: #7c4a03;
        max-width: 760px; padding: 20px 24px;
        color: var(--dsw-alias-label-primary, #1f2329); font-size: 13px;
      }
      body[data-ds-dark-theme] .rb-page {
        --rb-ok-ink: #166534; --rb-warn-ink: #92400e; --rb-bad-ink: #b91c1c;
        --rb-ok-dot: #6ee7a0; --rb-bad-dot: #f87171;
        --rb-ok-ring: #76d99b; --rb-bad-ring: #f08a8a; --rb-warn-ring: #f0b357;
      }
      .rb-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; margin-bottom: 6px; }
      .rb-title { margin: 0; font-size: 18px; font-weight: 600; }
      .rb-sub { margin-bottom: 20px; color: var(--dsw-alias-label-secondary, #6b7280); font-size: 12px; }
      .rb-badge { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; font-size: 12px; font-weight: 500; }
      .rb-badge .dot { width: 8px; height: 8px; border-radius: 50%; }
      .rb-badge.ok .dot { background: var(--rb-ok-dot); }
      .rb-badge.bad .dot { background: var(--rb-bad-dot); }
      .rb-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 20px; }
      .rb-btn { padding: 6px 14px; border: 1px solid var(--dsw-alias-border-l2, #d9dce1); border-radius: 6px; background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary, #1f2329); cursor: pointer; font-size: 12px; }
      .rb-btn.sm { padding: 4px 12px; min-width: 52px; }
      .rb-btn:hover { background: var(--dsw-alias-bg-layer-2, #f3f4f6); }
      .rb-btn:focus-visible { outline: 2px solid var(--dsw-alias-button-primary-fill, #247bbf); outline-offset: 2px; }
      .rb-btn.primary { border-color: transparent; background: var(--dsw-alias-button-primary-fill, #247bbf); color: var(--dsw-alias-label-primary-inverted, #fff); }
      .rb-btn.primary:hover { background: var(--dsw-alias-button-primary-hover, #1d6aa8); }
      .rb-btn:disabled { opacity: .55; cursor: not-allowed; }
      .rb-card { margin-bottom: 14px; padding: 16px; border: 1px solid var(--dsw-alias-border-l1, #e5e7eb); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #fff); }
      .rb-card h4 { margin: 0 0 10px; font-size: 13px; font-weight: 600; }
      .rb-check { display: flex; align-items: flex-start; gap: 8px; padding: 6px 0; }
      .rb-check .mark { flex: none; width: 16px; height: 16px; margin-top: 1px; display: inline-flex; align-items: center; justify-content: center; border-radius: 50%; color: #fff; font-size: 11px; font-weight: 700; }
      .rb-check.ok .mark { background: var(--rb-ok-ink); }
      .rb-check.warn .mark { background: var(--rb-warn-ink); }
      .rb-check.error .mark { background: var(--rb-bad-ink); }
      .rb-check .detail { margin-top: 2px; color: var(--dsw-alias-label-secondary, #6b7280); font-size: 12px; word-break: break-word; }
      .rb-mirror { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px; padding: 12px 0; border-bottom: 1px solid var(--dsw-alias-border-l1, #e5e7eb); }
      .rb-mirror:last-of-type { border-bottom: none; }
      .rb-mirror-main { min-width: 0; flex: 1 1 240px; }
      .rb-mirror-name { font-size: 15px; font-weight: 600; }
      .rb-mirror .dest { margin-top: 3px; color: var(--dsw-alias-label-secondary, #6b7280); font-size: 12px; overflow-wrap: anywhere; }
      .rb-notice { margin-bottom: 12px; padding: 8px 12px; border-radius: 6px; font-size: 12px; }
      .rb-notice.ok { background: var(--dsw-alias-bg-layer-2, #f3f4f6); background: color-mix(in srgb, var(--rb-ok) 15%, transparent); box-shadow: inset 3px 0 0 var(--rb-ok-ring); }
      .rb-notice.bad { background: var(--dsw-alias-bg-layer-2, #f3f4f6); background: color-mix(in srgb, var(--rb-bad) 15%, transparent); box-shadow: inset 3px 0 0 var(--rb-bad-ring); }
      .rb-mirror .rb-notice { flex-basis: 100%; margin: 0; }
      .rb-hint { margin-top: 10px; color: var(--dsw-alias-label-secondary, #6b7280); font-size: 12px; }
      .rb-pre { max-height: 220px; overflow: auto; margin: 10px 0 0; padding: 10px 12px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2, #f6f7f9); font-family: var(--dsh-font-family-code, ui-monospace, monospace); font-size: 11px; white-space: pre-wrap; overflow-wrap: anywhere; }
      @media (max-width: 520px) {
        .rb-page { padding: 16px; }
        .rb-mirror { gap: 10px; }
      }
    `

    function CheckRow(props) {
      const c = props.check
      const level = c.level || (c.ok ? 'ok' : 'error')
      const mark = level === 'ok' ? '✓' : (level === 'warn' ? '!' : '×')
      return h('div', { className: 'rb-check ' + level },
        h('span', { className: 'mark', 'aria-hidden': true }, mark),
        h('div', null,
          h('div', null, tr('ui.check.' + c.id) + '：' + mark),
          (c.detailKey || c.detail) ? h('div', { className: 'detail' }, c.detailKey ? tr(c.detailKey, c.detailParams || undefined) : c.detail) : null))
    }

    function BridgePage() {
      const st = React.useState({ data: null, loading: true, error: null, notice: null, busy: null, ping: null })
      const s = st[0], set = st[1]
      const [localeRevision, setLocaleRevision] = React.useState(0)
      const request = React.useRef({ generation: 0, controllers: new Set() })
      const isCurrent = (generation) => request.current.generation === generation
      const track = (controller) => {
        request.current.controllers.add(controller)
        return () => request.current.controllers.delete(controller)
      }
      const failSilently = (err) => err && err.name === 'AbortError'

      React.useEffect(() => {
        if (!localeService || typeof localeService.subscribe !== 'function') return undefined
        return localeService.subscribe(() => {
          ACTIVE_LANG = localeService.getLocale().active
          setLocaleRevision(localeService.getSnapshot().revision)
        })
      }, [])
      React.useEffect(() => () => {
        request.current.generation += 1
        for (const controller of request.current.controllers) controller.abort()
        request.current.controllers.clear()
      }, [])

      const load = React.useCallback(() => {
        const generation = ++request.current.generation
        for (const controller of request.current.controllers) controller.abort()
        request.current.controllers.clear()
        const controller = new AbortController()
        const untrack = track(controller)
        set(prev => ({ ...prev, loading: true, error: null, busy: null, notice: null, ping: null }))
        uiCall('diagnose', 'GET', undefined, controller.signal).then(body => {
          if (!isCurrent(generation)) return
          if (!body || body.ok !== true) throw new Error((body && body.error) || 'bad response')
          set(prev => ({ ...prev, data: body, loading: false }))
        }).catch(err => {
          if (isCurrent(generation) && !failSilently(err)) set(prev => ({ ...prev, loading: false, error: (err && err.message) || String(err) }))
        }).finally(untrack)
      }, [])
      React.useEffect(() => { load() }, [load])

      const reregister = () => {
        const generation = ++request.current.generation
        for (const controller of request.current.controllers) controller.abort()
        request.current.controllers.clear()
        const controller = new AbortController()
        const untrack = track(controller)
        set(prev => ({ ...prev, busy: 'reg', notice: null, ping: null }))
        uiCall('reregister', 'POST', {}, controller.signal).then(async body => {
          if (!isCurrent(generation)) return
          if (!body || body.ok !== true) throw new Error((body && body.error) || 'failed')
          await uiCall('diagnose', 'GET', undefined, controller.signal).then(data => {
            if (!isCurrent(generation)) return
            if (!data || data.ok !== true) throw new Error((data && data.error) || 'bad response')
            set(prev => ({ ...prev, data, busy: null, notice: { ok: true, text: tr('ui.reregisterDone', { n: (body.registered || []).length, h: (body.registeredHooks || []).length }) } }))
          })
        }).catch(err => {
          if (isCurrent(generation) && !failSilently(err)) set(prev => ({ ...prev, busy: null, notice: { ok: false, text: (err && err.message) || String(err) } }))
        }).finally(untrack)
      }

      const ping = (mirror) => {
        const generation = ++request.current.generation
        for (const controller of request.current.controllers) controller.abort()
        request.current.controllers.clear()
        const controller = new AbortController()
        const untrack = track(controller)
        const name = mirror.name || mirror.alias || mirror.host
        set(prev => ({ ...prev, busy: mirror.dir, notice: null, ping: null }))
        uiCall('ping', 'POST', { cwd: mirror.dir }, controller.signal).then(body => {
          if (!isCurrent(generation)) return
          if (body && body.ok === true) {
            set(prev => ({ ...prev, busy: null, ping: { cwd: mirror.dir, text: body.text || '', notice: { ok: true, text: tr('ui.pingOk', { ms: body.ms || 0, name }) } } }))
          } else {
            const msg = (body && (body.error || body.text)) || 'unknown error'
            set(prev => ({ ...prev, busy: null, ping: { cwd: mirror.dir, text: (body && body.text) || '', notice: { ok: false, text: tr('ui.pingFail', { msg, name }) } } }))
          }
        }).catch(err => {
          if (isCurrent(generation) && !failSilently(err)) set(prev => ({ ...prev, busy: null, ping: { cwd: mirror.dir, text: '', notice: { ok: false, text: tr('ui.pingFail', { msg: (err && err.message) || String(err), name }) } } }))
        }).finally(untrack)
      }

      const d = s.data
      return h('div', { className: 'rb-page', 'data-rb-page': true },
        h('div', { className: 'rb-head' },
          h('h3', { className: 'rb-title' }, tr('ui.pageTitle')),
          d ? h('span', { className: 'rb-badge ' + (d.ready ? 'ok' : 'bad'), role: 'status' },
            h('span', { className: 'dot' }), d.ready ? tr('ui.ready') : tr('ui.notReady')) : null),
        h('div', { className: 'rb-sub' }, tr('ui.subtitle')),
        s.notice ? h('div', { className: 'rb-notice ' + (s.notice.ok ? 'ok' : 'bad'), role: 'status' }, s.notice.text) : null,
        s.error ? h('div', { className: 'rb-notice bad', role: 'alert' }, tr('ui.error', { msg: s.error })) : null,
        h('div', { className: 'rb-actions' },
          h('button', { className: 'rb-btn primary', onClick: load, disabled: s.loading }, s.loading ? tr('ui.loading') : tr('ui.refresh')),
          h('button', { className: 'rb-btn', onClick: reregister, disabled: !!s.busy || !d }, s.busy === 'reg' ? tr('ui.busy') : tr('ui.reregister'))),
        d ? h('section', { className: 'rb-card', 'aria-label': tr('ui.checks') },
          h('h4', null, tr('ui.checks')),
          (d.checks || []).map((c, i) => h(CheckRow, { key: c.id || i, check: c }))) : null,
        d ? h('section', { className: 'rb-card', 'aria-label': tr('ui.mirrors', { n: (d.mirrors || []).length }) },
          h('h4', null, tr('ui.mirrors', { n: (d.mirrors || []).length })),
          (d.mirrors || []).length ? d.mirrors.map((m, i) => h('div', { className: 'rb-mirror', key: m.dir || i },
            h('div', { className: 'rb-mirror-main' },
              h('div', { className: 'rb-mirror-name' }, m.name || m.alias || m.host),
              h('div', { className: 'dest' }, (m.username ? m.username + '@' : '') + m.host + ':' + m.remotePath)),
            h('button', { className: 'rb-btn sm', disabled: !!s.busy, onClick: () => ping(m), 'aria-label': tr('ui.pingOne') + ' ' + (m.name || m.alias || m.host) }, s.busy === m.dir ? tr('ui.busy') : tr('ui.pingOne')),
            s.ping && s.ping.cwd === m.dir ? h('div', { className: 'rb-notice ' + (s.ping.notice.ok ? 'ok' : 'bad'), role: 'status' }, s.ping.notice.text) : null,
            s.ping && s.ping.cwd === m.dir && s.ping.text ? h('pre', { className: 'rb-pre' }, s.ping.text) : null))
            : h('div', { className: 'rb-hint' }, tr('ui.noMirrors'))) : null)
    }

    function BridgeIcon(props) {
      const size = (props && props.size) || 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
        h('circle', { cx: 5, cy: 6, r: 2.5 }), h('circle', { cx: 5, cy: 18, r: 2.5 }),
        h('circle', { cx: 19, cy: 6, r: 2.5 }), h('circle', { cx: 19, cy: 18, r: 2.5 }),
        h('path', { d: 'M7.5 6h9M7.5 18h9M7.2 7.5l9.6 9M7.2 16.5l9.6-9' }))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx.get('slots')
        if (!slots) return
        wireLocale(ctx)
        for (const el of Array.from(document.querySelectorAll('style[data-plugin="' + STYLE_PLUGIN + '"]'))) el.remove()
        const style = document.createElement('style')
        style.setAttribute('data-plugin', STYLE_PLUGIN)
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => { if (style.parentNode) style.remove() }, 'dsh-remote-agybridge.style')
        let already = false
        try {
          const existing = (slots.entries && slots.entries('settings.section')) || []
          already = existing.some(e => e && e.options && e.options.id === NS)
        } catch { /* register below */ }
        if (already) return
        slots.inject('settings.section', () => slots.register({ name: 'settings.section', id: NS, order: 46, label: () => tr('ui.pageTitle') }, props => h(BridgePage, props)))
        slots.inject('settings.section.icon', () => slots.register({ name: 'settings.section.icon', id: NS }, props => h(BridgeIcon, props)))
      },
    }
  },
})

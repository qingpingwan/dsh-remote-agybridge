// dsh-remote-agybridge — DSH Cordis plugin entry (host routes, UI routes, MCP & Hooks lifecycle).

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  BRIDGE_SCRIPT,
  HOOK_KEY_PREFIX,
  PROTOCOL_VERSION,
  ROUTE_ROOT,
  SERVER_INFO,
  agyAccountDirs,
  bearerOk,
  buildEntry,
  buildHooksEntry,
  createHookStore,
  executeCall,
  exposedTools,
  extractHookPid,
  handleMcp,
  hooksTargets,
  isLoopback,
  isPidAlive,
  listMirrors,
  log,
  mcpError,
  normalize,
  readJson,
  registryTargets,
  resolveAgent,
  resolveCatalogAgent,
  resolveDefaultMirror,
  runtimeStateFile,
  writeHooksRegistry,
  writeRegistry,
  writeRuntimeStateFile,
} from './core.js'

export * from './core.js'

export const name = 'dsh-remote-agybridge'
export const inject = ['tools']

// All behavior uses the fixed, tested defaults in core.js; no editable settings.

function sendJson(res, status, obj, extraHeaders) {
  const text = JSON.stringify(obj)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...(extraHeaders || {}),
  })
  res.end(text)
}

function sendMcp(res, req, status, obj, extraHeaders) {
  const accept = String((req.headers && req.headers.accept) || '')
  if (!accept.includes('text/event-stream')) { sendJson(res, status, obj, extraHeaders); return }
  const payload = 'event: message\ndata: ' + JSON.stringify(obj) + '\n\n'
  res.writeHead(status, {
    'content-type': 'text/event-stream; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    connection: 'close',
    ...(extraHeaders || {}),
  })
  res.end(payload)
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('request body exceeds ' + limit + ' bytes'), { statusCode: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function registerRoutes(ctx, config, state) {
  const ws = ctx.get('webServer')
  if (!ws) return () => {}
  const disposers = []
  const runtime = { hookStore: state.hookStore }
  const guard = (handler) => async (req, res) => {
    try {
      if (!isLoopback(req)) { sendJson(res, 403, { ok: false, error: 'dsh-remote-agybridge accepts loopback requests only' }); return }
      if (!bearerOk(req, state.token)) {
        res.setHeader('www-authenticate', 'Bearer realm="dsh-remote-agybridge"')
        sendJson(res, 401, { ok: false, error: 'authentication required' })
        return
      }
      await handler(req, res)
    } catch (err) {
      const status = err && err.statusCode ? err.statusCode : 500
      try { sendJson(res, status, { ok: false, error: err && err.message ? err.message : String(err) }) } catch {}
    }
  }
  const add = (routePath, handler) => {
    const d = ws.register({ kind: 'exact', path: ROUTE_ROOT + routePath, handler: guard(handler) })
    if (typeof d === 'function') disposers.push(d)
  }

  add('/status', async (req, res) => {
    const catalog = resolveCatalogAgent(ctx, config)
    const mirrors = listMirrors()
    sendJson(res, 200, {
      ok: true,
      server: SERVER_INFO,
      protocolVersion: PROTOCOL_VERSION,
      multiWorkspace: true,
      multiWorkspaceStrict: config.multiWorkspaceStrict,
      hookMode: config.hookMode,
      workspaceCwdArg: config.workspaceCwdArg,
      tools: exposedTools(ctx, config, catalog.agent).map(t => t.name),
      mirrorsCount: mirrors.length,
      session: { kind: catalog.kind, cwd: catalog.cwd },
      mirror: catalog.mirror ? { dir: catalog.mirror.dir, host: catalog.mirror.meta.host, remotePath: catalog.mirror.meta.remotePath } : null,
      registryKey: config.registryKey,
      routing: state.hookStore.snapshot(),
    })
  })

  add('/tools', async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const cwd = url.searchParams.get('cwd')
    const sessionId = url.searchParams.get('sessionId')
    const resolved = (cwd || sessionId)
      ? resolveAgent(ctx, config, { sessionId, cwd })
      : resolveCatalogAgent(ctx, config)
    if (resolved.error) { sendJson(res, 409, { ok: false, error: resolved.error, tools: [] }); return }
    sendJson(res, 200, {
      ok: true,
      tools: exposedTools(ctx, config, resolved.agent),
      session: { kind: resolved.kind, cwd: resolved.cwd, source: resolved.source },
    })
  })

  add('/call', async (req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'POST required' }); return }
    const raw = await readBody(req, config.maxRequestBytes)
    let body
    try { body = raw ? JSON.parse(raw) : {} } catch { sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); return }
    const payload = await executeCall(ctx, config, body, runtime)
    sendJson(res, 200, payload)
  })

  add('/hook/pre-tool', async (req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'POST required' }); return }
    const raw = await readBody(req, Math.min(config.maxRequestBytes, 1024 * 1024))
    let body
    try { body = raw ? JSON.parse(raw) : {} } catch { sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); return }
    const entry = state.hookStore.record(body)
    if (!entry) { sendJson(res, 400, { ok: false, error: 'missing toolName' }); return }
    sendJson(res, 200, { ok: true, ticket: entry.ticket, mirrorDir: entry.mirrorDir })
  })

  add('/mcp', async (req, res) => {
    if (req.method === 'GET') {
      sendJson(res, 200, { ok: true, server: SERVER_INFO, protocolVersion: PROTOCOL_VERSION, transport: 'http-jsonrpc', multiWorkspace: true })
      return
    }
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'POST required' }); return }
    const raw = await readBody(req, config.maxRequestBytes)
    let body
    try { body = raw ? JSON.parse(raw) : null } catch { sendMcp(res, req, 400, mcpError(null, -32700, 'parse error')); return }
    if (Array.isArray(body)) {
      const results = await Promise.all(body.map(item => handleMcp(ctx, config, item, runtime)))
      const out = results.filter(Boolean)
      if (!out.length) { res.writeHead(202); res.end(); return }
      sendMcp(res, req, 200, out)
      return
    }
    const r = await handleMcp(ctx, config, body, runtime)
    if (r === null) { res.writeHead(202); res.end(); return }
    sendMcp(res, req, 200, r)
  })

  return () => { for (const d of disposers) { try { d() } catch {} } }
}

function isSameOriginBrowser(req, origin) {
  if (!isLoopback(req)) return false
  const site = req.headers && req.headers['sec-fetch-site']
  if (typeof site === 'string' && site !== '' && !['same-origin', 'same-site', 'none'].includes(site)) return false
  const reqOrigin = req.headers && req.headers.origin
  if (typeof reqOrigin === 'string' && reqOrigin !== '') {
    if (!origin) return false
    try { return new URL(reqOrigin).origin === new URL(origin).origin } catch { return false }
  }
  return true
}

function registryFileStatus(file, key, state) {
  const doc = readJson(file)
  const entry = doc && doc.mcpServers && doc.mcpServers[key]
  const out = { file, exists: doc !== null, hasKey: !!entry, urlMatches: false, pidAlive: false, command: null, url: null }
  if (!entry) return out
  out.command = typeof entry.command === 'string' ? entry.command : null
  const env = entry.env && typeof entry.env === 'object' ? entry.env : {}
  out.url = typeof env.DSH_MCP_URL === 'string' ? env.DSH_MCP_URL : null
  out.urlMatches = !!state.url && out.url === state.url
  const pid = Number(env.DSH_MCP_PID)
  if (Number.isFinite(pid) && pid > 0) out.pidAlive = isPidAlive(pid)
  return out
}

function hooksFileStatus(file, key) {
  const doc = readJson(file)
  const entry = doc && doc[key]
  const out = { file, exists: doc !== null, hasKey: !!entry, pidAlive: false }
  if (!entry) return out
  const pid = extractHookPid(entry)
  if (pid !== null) out.pidAlive = isPidAlive(pid)
  return out
}

function collectDiagnose(ctx, config, state) {
  const ws = ctx.get('webServer')
  let origin = null
  try { if (ws) origin = ws.getOrigin() } catch {}
  const catalog = resolveCatalogAgent(ctx, config)
  const mirrors = listMirrors()
  const tools = exposedTools(ctx, config, catalog.agent)
  const registry = registryTargets(config).map(file => registryFileStatus(file, config.registryKey, state))
  const liveReg = registry.filter(r => r.hasKey && r.urlMatches && r.pidAlive).length
  const hookKey = HOOK_KEY_PREFIX + '-' + String(process.pid)
  const hooks = hooksTargets(config).map(file => hooksFileStatus(file, hookKey))
  const liveHooks = hooks.filter(h => h.hasKey && h.pidAlive).length
  const checks = []
  const add = (id, ok, detail, level, detailKey, detailParams) =>
    checks.push({
      id,
      ok,
      detail: detail || '',
      level: level || (ok ? 'ok' : 'error'),
      detailKey: detailKey || null,
      detailParams: detailParams || null,
    })

  add('enabled', config.enabled, config.enabled ? '' : 'bridge disabled in config', config.enabled ? 'ok' : 'warn', config.enabled ? null : 'ui.detail.enabledOff')
  add('shim', existsSync(BRIDGE_SCRIPT), BRIDGE_SCRIPT)
  add('webserver', !!origin, origin || 'host web server not bound yet', undefined, origin ? null : 'ui.detail.noOrigin')
  add('endpoint', !!state.url, state.url || 'endpoint not published yet', undefined, state.url ? null : 'ui.detail.noEndpoint')
  add('mirror', mirrors.length > 0, mirrors.length + ' remote mirrors discovered', mirrors.length > 0 ? 'ok' : 'warn', mirrors.length > 0 ? 'ui.detail.mirrors' : 'ui.detail.noMirror', { n: mirrors.length })
  add('tools', tools.length > 0, tools.length + ' tools exposed', tools.length > 0 ? 'ok' : 'warn', 'ui.detail.tools', { n: tools.length })
  if (config.mcpConfigScope === 'off') add('registry', true, 'registration disabled (mcpConfigScope=off)', 'warn', 'ui.detail.regOff')
  else add('registry', liveReg > 0, liveReg + '/' + registry.length + ' MCP registry files live', undefined, 'ui.detail.registry', { live: liveReg, total: registry.length })
  if (config.hookMode === 'off' || config.mcpConfigScope === 'off') {
    add('hooks', true, 'PreToolUse hook disabled (hookMode=off)', 'warn', 'ui.detail.hooksOff')
  } else {
    add('hooks', liveHooks > 0, liveHooks + '/' + hooks.length + ' hooks.json files live (' + config.hookMode + ')', liveHooks > 0 ? 'ok' : 'warn', 'ui.detail.hooks', { live: liveHooks, total: hooks.length, mode: config.hookMode })
  }
  add('accounts', true, agyAccountDirs().length + ' Antigravity account dirs detected', 'ok', 'ui.detail.accounts', { n: agyAccountDirs().length })

  const ready = config.enabled && existsSync(BRIDGE_SCRIPT) && !!state.url && tools.length > 0 && (config.mcpConfigScope === 'off' || liveReg > 0)
  return {
    ok: true,
    ready,
    server: SERVER_INFO,
    protocolVersion: PROTOCOL_VERSION,
    config: {
      enabled: config.enabled,
      toolPrefix: config.toolPrefix,
      sessionMode: config.sessionMode,
      multiWorkspaceStrict: config.multiWorkspaceStrict,
      workspaceCwdArg: config.workspaceCwdArg,
      hookMode: config.hookMode,
      mcpConfigScope: config.mcpConfigScope,
      registryKey: config.registryKey,
      workspaceRoot: config.workspaceRoot,
      allowlist: config.allowlist,
      denylist: config.denylist,
    },
    endpoint: state.url,
    hookEndpoint: state.hookUrl,
    origin,
    mirror: catalog.mirror ? { dir: catalog.mirror.dir, host: catalog.mirror.meta.host, remotePath: catalog.mirror.meta.remotePath, port: catalog.mirror.meta.port, username: catalog.mirror.meta.username } : null,
    session: { kind: catalog.kind, cwd: catalog.cwd },
    tools: tools.map(t => ({ name: t.name, description: t.description })),
    registry,
    hooks,
    accounts: agyAccountDirs(),
    checks,
    mirrors: mirrors.map(m => ({
      dir: m.dir,
      host: m.meta.host,
      remotePath: m.meta.remotePath,
      username: m.meta.username || null,
      port: m.meta.port || null,
      name: m.meta.alias || m.meta.host,
      alias: m.meta.alias || null,
      mtime: m.mtime,
    })),
    generatedAt: new Date().toISOString(),
  }
}

function registerUiRoutes(ctx, config, state) {
  const ws = ctx.get('webServer')
  if (!ws) return () => {}
  const disposers = []
  // Settings-page tests always use their explicit mirror, never a real call's pending hook.
  const runtime = {}
  const guard = (handler) => async (req, res) => {
    try {
      if (!isLoopback(req)) { sendJson(res, 403, { ok: false, error: 'dsh-remote-agybridge accepts loopback requests only' }); return }
      let origin = null
      try { origin = ws.getOrigin() } catch {}
      if (!isSameOriginBrowser(req, origin) && !bearerOk(req, state.token)) {
        res.setHeader('www-authenticate', 'Bearer realm="dsh-remote-agybridge"')
        sendJson(res, 401, { ok: false, error: 'authentication required' })
        return
      }
      await handler(req, res)
    } catch (err) {
      try { sendJson(res, 500, { ok: false, error: err && err.message ? err.message : String(err) }) } catch {}
    }
  }
  const add = (routePath, handler) => {
    const d = ws.register({ kind: 'exact', path: ROUTE_ROOT + routePath, handler: guard(handler) })
    if (typeof d === 'function') disposers.push(d)
  }

  add('/ui/diagnose', async (req, res) => { sendJson(res, 200, collectDiagnose(ctx, config, state)) })

  add('/ui/reregister', async (req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'POST required' }); return }
    if (typeof state.publish !== 'function') { sendJson(res, 409, { ok: false, error: 'bridge endpoint is not published yet' }); return }
    const before = state.registered.slice()
    state.publish(true)
    const registered = state.registered.slice()
    const registeredHooks = state.registeredHooks.slice()
    const errors = []
    for (const file of registryTargets(config)) {
      const status = registryFileStatus(file, config.registryKey, state)
      if (!(status.hasKey && status.urlMatches && status.pidAlive)) errors.push('MCP registration did not become active: ' + file)
    }
    const hookKey = HOOK_KEY_PREFIX + '-' + String(process.pid)
    for (const file of hooksTargets(config)) {
      const status = hooksFileStatus(file, hookKey)
      if (!(status.hasKey && status.pidAlive)) errors.push('Hook registration did not become active: ' + file)
    }
    sendJson(res, errors.length ? 500 : 200, {
      ok: errors.length === 0,
      ...(errors.length ? { error: errors.join('; ') } : {}),
      registered,
      registeredHooks,
      before,
      endpoint: state.url,
    })
  })

  add('/ui/ping', async (req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'POST required' }); return }
    const raw = await readBody(req, 65536).catch(() => '')
    let body = {}
    try { body = raw ? JSON.parse(raw) : {} } catch {}
    let targetCwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : ''
    if (!targetCwd) {
      const def = resolveDefaultMirror(config)
      if (def) targetCwd = def.dir
    }
    const payload = await executeCall(ctx, config, { name: 'rw_info', arguments: {}, cwd: targetCwd || undefined }, runtime)
    sendJson(res, 200, payload)
  })

  return () => { for (const d of disposers) { try { d() } catch {} } }
}

export function apply(ctx) {
  const config = normalize()
  const logger = log(ctx)
  if (!config.enabled) { logger.info('[remote-agybridge] disabled by config'); return }
  if (!existsSync(BRIDGE_SCRIPT)) {
    logger.error('[remote-agybridge] missing stdio shim at ' + BRIDGE_SCRIPT + '; bridge not started')
    return
  }

  const state = {
    token: randomBytes(24).toString('hex'),
    url: null,
    hookUrl: null,
    registered: [],
    registeredHooks: [],
    hookStore: createHookStore(),
    publish: null,
  }

  ctx.inject(['webServer'], (inner) => {
    const ws = inner.get('webServer')
    if (!ws) return
    const disposeRoutes = registerRoutes(inner, config, state)
    const disposeUi = registerUiRoutes(inner, config, state)
    const restorers = []
    let timer = null
    let stopped = false

    const cleanupRegistrations = () => {
      for (const r of restorers) { try { r() } catch {} }
      restorers.length = 0
      state.registered.length = 0
      state.registeredHooks.length = 0
    }

    const publish = (force) => {
      if (stopped) return false
      let origin
      try { origin = ws.getOrigin() } catch { return false }
      const nextUrl = origin + ROUTE_ROOT + '/mcp'
      if (!force && state.url === nextUrl) return true
      state.url = nextUrl
      state.hookUrl = origin + ROUTE_ROOT + '/hook/pre-tool'

      if (force) cleanupRegistrations()

      const entry = buildEntry(state.url, state.token)
      for (const file of registryTargets(config)) {
        try {
          restorers.push(writeRegistry(file, entry, config.registryKey, logger))
          state.registered.push(file)
          logger.info('[remote-agybridge] registered MCP server "' + config.registryKey + '" in ' + file)
        } catch (err) {
          logger.warn('[remote-agybridge] could not write ' + file + ': ' + String(err && err.message || err))
        }
      }

      const hookFiles = hooksTargets(config)
      if (hookFiles.length > 0) {
        const stateFile = runtimeStateFile(process.pid)
        try {
          restorers.push(writeRuntimeStateFile(stateFile, state, config))
          const hookKey = HOOK_KEY_PREFIX + '-' + String(process.pid)
          const hookEntry = buildHooksEntry(config, stateFile)
          for (const file of hookFiles) {
            try {
              restorers.push(writeHooksRegistry(file, hookEntry, hookKey, logger))
              state.registeredHooks.push(file)
              logger.info('[remote-agybridge] registered PreToolUse hook "' + hookKey + '" (' + config.hookMode + ') in ' + file)
            } catch (err) {
              logger.warn('[remote-agybridge] could not write hooks ' + file + ': ' + String(err && err.message || err))
            }
          }
        } catch (err) {
          logger.warn('[remote-agybridge] could not write runtime state file: ' + String(err && err.message || err))
        }
      }

      const mirrors = listMirrors()
      logger.info(
        '[remote-agybridge] endpoint ' + state.url +
        ' (multi-workspace strict=' + config.multiWorkspaceStrict +
        ', hookMode=' + config.hookMode +
        ', workspaceCwdArg=' + config.workspaceCwdArg +
        ', mirrors=' + mirrors.length + ')',
      )
      return true
    }

    state.publish = publish

    if (!publish(false)) {
      timer = setInterval(() => {
        if (publish(false) && timer) { clearInterval(timer); timer = null }
      }, 250)
      if (timer.unref) timer.unref()
    }

    inner.effect(() => () => {
      stopped = true
      if (timer) { clearInterval(timer); timer = null }
      cleanupRegistrations()
      state.url = null
      state.hookUrl = null
      state.publish = null
      try { disposeRoutes() } catch {}
      try { disposeUi() } catch {}
    }, 'dsh-remote-agybridge.routes')
  })

  ctx.effect(() => () => { state.token = '' }, 'dsh-remote-agybridge.token')
}

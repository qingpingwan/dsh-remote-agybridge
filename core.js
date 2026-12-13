// dsh-remote-agybridge/core.js — Zero-dependency core logic for multi-workspace
// concurrent routing, PreToolUse correlation, mirror resolution, and OT-safe
// Antigravity MCP / Hooks registry management.

import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  chmodSync, existsSync, readFileSync, readdirSync, realpathSync,
  statSync, mkdirSync, writeFileSync, renameSync, unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const HERE = path.dirname(fileURLToPath(import.meta.url))
export const BRIDGE_SCRIPT = path.join(HERE, 'bridge.mjs')
export const ROUTE_ROOT = '/plugins/dsh-remote-agybridge'
export const HOOK_KEY_PREFIX = 'dsh-remote-agybridge'
export const PROTOCOL_VERSION = '2024-11-05'
export const SERVER_INFO = { name: 'dsh-remote-agybridge', version: '0.3.3' }
export const BRIDGE_INTERNAL_ARGS = ['workspace_cwd', '_bridge_cwd', '_bridge_ticket']

export const DEFAULTS = {
  enabled: true,
  toolPrefix: 'rw_',
  allowlist: '',
  denylist: 'rw_machines,rw_memory_list,rw_memory_search,rw_memory_write,rw_memory_export,rw_memory_peer,rw_connect',
  sessionMode: 'auto',
  workspaceRoot: '',
  multiWorkspaceStrict: true,
  workspaceCwdArg: 'required',
  hookMode: 'sidechannel',
  hooksConfigPath: '',
  mcpConfigScope: 'global',
  mcpConfigPath: '',
  registryKey: 'dsh-remote-agybridge',
  maxRequestBytes: 4194304,
  maxResultChars: 400000,
  callTimeoutMs: 600000,
  logCalls: true,
}

export function splitList(v) {
  if (Array.isArray(v)) return v.map(String).map(s => s.trim()).filter(Boolean)
  if (typeof v !== 'string') return []
  return v.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean)
}

export function normalize(raw) {
  const c = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
  c.enabled = c.enabled !== false
  c.toolPrefix = typeof c.toolPrefix === 'string' ? c.toolPrefix : DEFAULTS.toolPrefix
  c.allowlist = splitList(c.allowlist)
  c.denylist = splitList(c.denylist)
  if (!['auto', 'explicit', 'mirror'].includes(c.sessionMode)) c.sessionMode = 'auto'
  if (!['required', 'optional', 'off'].includes(c.workspaceCwdArg)) c.workspaceCwdArg = 'required'
  if (!['sidechannel', 'overwrite', 'off'].includes(c.hookMode)) c.hookMode = 'sidechannel'
  if (!['global', 'workspace', 'both', 'off'].includes(c.mcpConfigScope)) c.mcpConfigScope = 'global'
  c.multiWorkspaceStrict = c.multiWorkspaceStrict !== false
  c.workspaceRoot = typeof c.workspaceRoot === 'string' ? c.workspaceRoot.trim() : ''
  c.mcpConfigPath = typeof c.mcpConfigPath === 'string' ? c.mcpConfigPath.trim() : ''
  c.hooksConfigPath = typeof c.hooksConfigPath === 'string' ? c.hooksConfigPath.trim() : ''
  c.registryKey = typeof c.registryKey === 'string' && c.registryKey.trim() && !c.registryKey.startsWith('dsh-tools')
    ? c.registryKey.trim() : DEFAULTS.registryKey
  for (const k of ['maxRequestBytes', 'maxResultChars', 'callTimeoutMs']) {
    const n = Number(c[k])
    c[k] = Number.isFinite(n) && n > 0 ? n : DEFAULTS[k]
  }
  c.logCalls = c.logCalls !== false
  return c
}

// ── filesystem & path helpers ─────────────────────────────────────────────────

export function dshBase() {
  const env = process.env.DSH_HOME
  if (env && String(env).trim()) return path.resolve(String(env).trim())
  return path.join(homedir(), '.dsh')
}

export function remoteWorkspacesRoot(overrideRoot) {
  return overrideRoot ? path.resolve(overrideRoot) : path.join(dshBase(), 'remote-workspaces')
}

export function runtimeStateDir() {
  return path.join(dshBase(), 'remote-agybridge')
}

export function runtimeStateFile(pid = process.pid) {
  return path.join(runtimeStateDir(), 'runtime-' + String(pid) + '.json')
}

export function readJson(file) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch { return null }
}

/** Write atomically with owner-only permissions. */
export function writeAtomic(file, text) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex')
  writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch {}
  renameSync(tmp, file)
  try { chmodSync(file, 0o600) } catch {}
}

export function isPidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  if (n === process.pid) return true
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    return !!(err && err.code === 'EPERM')
  }
}

function tryRealpath(p) {
  try { return realpathSync.native(p) } catch { return null }
}

export function samePath(a, b) {
  if (!a || !b) return false
  const x = path.resolve(a)
  const y = path.resolve(b)
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

function isPathUnder(target, baseDir) {
  const a = process.platform === 'win32' ? path.resolve(target).toLowerCase() : path.resolve(target)
  const b = process.platform === 'win32' ? path.resolve(baseDir).toLowerCase() : path.resolve(baseDir)
  const rel = path.relative(b, a)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

function normalizeCandidatePath(raw) {
  if (typeof raw !== 'string') return ''
  let s = raw.trim()
  if (!s) return ''
  if (/^file:\/\//i.test(s)) {
    try { s = fileURLToPath(s) } catch { return '' }
  }
  return path.resolve(s)
}

/** Every mirror directory under the remote-workspaces root, newest first. */
export function listMirrors(rootDir) {
  const out = []
  const root = remoteWorkspacesRoot(rootDir)
  const walk = (dir, depth) => {
    if (depth > 3) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const full = path.join(dir, e.name)
      const meta = readJson(path.join(full, '.dsh-remote-meta.json'))
      if (meta && meta.remotePath && meta.host) {
        let mtime = 0
        try { mtime = statSync(full).mtimeMs } catch {}
        out.push({ dir: path.resolve(full), meta, mtime })
      } else {
        walk(full, depth + 1)
      }
    }
  }
  walk(root, 0)
  out.sort((a, b) => b.mtime - a.mtime)
  return out
}

/**
 * Resolve which remote mirror a local path belongs to.
 * Supports exact mirror roots AND subdirectories inside a mirror, matching
 * dsh-remote/lib/binding.js semantics.
 */
export function findMirrorForPath(localPath, rootDir) {
  const candidate = normalizeCandidatePath(localPath)
  if (!candidate) return null

  const directMeta = readJson(path.join(candidate, '.dsh-remote-meta.json'))
  if (directMeta && directMeta.host && directMeta.remotePath) {
    return { dir: candidate, meta: directMeta }
  }

  const realCandidate = tryRealpath(candidate)
  let best = null
  let bestLen = -1
  for (const m of listMirrors(rootDir)) {
    const realMirror = tryRealpath(m.dir)
    const contained = (realCandidate && realMirror)
      ? isPathUnder(realCandidate, realMirror)
      : isPathUnder(candidate, m.dir) || (realMirror ? isPathUnder(candidate, realMirror) : false)
    if (!contained) continue
    const len = (realMirror || m.dir).length
    if (len > bestLen) {
      best = { dir: m.dir, meta: m.meta }
      bestLen = len
    }
  }
  if (best) return best

  let cur = candidate
  for (let i = 0; i < 10; i++) {
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
    const meta = readJson(path.join(cur, '.dsh-remote-meta.json'))
    if (meta && meta.host && meta.remotePath) return { dir: cur, meta }
  }
  return null
}

// ── canonical JSON & PreToolUse correlation store ─────────────────────────────

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}'
}

export function stripBridgeInternalArgs(args) {
  const out = {}
  if (!args || typeof args !== 'object' || Array.isArray(args)) return out
  for (const [k, v] of Object.entries(args)) {
    if (BRIDGE_INTERNAL_ARGS.includes(k)) continue
    out[k] = v
  }
  return out
}

export function createHookStore({ ttlMs = 30_000, maxPending = 256, rootDir } = {}) {
  const pending = []
  const byTicket = new Map()
  const recentRoutes = new Map()
  const stats = {
    hookRecorded: 0,
    hookMatchedTicket: 0,
    hookMatchedSidechannel: 0,
    argMatched: 0,
    paramMatched: 0,
    failClosedRejects: 0,
    lastHookAt: null,
  }

  function prune(now = Date.now()) {
    for (let i = pending.length - 1; i >= 0; i--) {
      if (now - pending[i].createdAt > ttlMs) {
        byTicket.delete(pending[i].ticket)
        pending.splice(i, 1)
      }
    }
    while (pending.length > maxPending) {
      const oldest = pending.shift()
      if (oldest) byTicket.delete(oldest.ticket)
    }
  }

  function resolveHookMirror(cwd, workspacePaths) {
    const trimmedCwd = typeof cwd === 'string' ? cwd.trim() : ''
    if (trimmedCwd) {
      const m = findMirrorForPath(trimmedCwd, rootDir)
      return { mirror: m || null, rawCwd: trimmedCwd }
    }
    if (Array.isArray(workspacePaths)) {
      const unique = new Map()
      for (const wp of workspacePaths) {
        if (typeof wp !== 'string' || !wp.trim()) continue
        const m = findMirrorForPath(wp.trim(), rootDir)
        if (!m) continue
        const key = process.platform === 'win32' ? m.dir.toLowerCase() : m.dir
        if (!unique.has(key)) unique.set(key, { mirror: m, rawCwd: wp.trim() })
      }
      if (unique.size === 1) return [...unique.values()][0]
    }
    return { mirror: null, rawCwd: '' }
  }

  function record(payload) {
    const now = Date.now()
    prune(now)
    const toolName = typeof payload.toolName === 'string' ? payload.toolName.trim() : ''
    if (!toolName) return null
    const rawArgs = payload.arguments && typeof payload.arguments === 'object' && !Array.isArray(payload.arguments)
      ? payload.arguments : {}
    const strippedArgs = stripBridgeInternalArgs(rawArgs)
    const { mirror, rawCwd } = resolveHookMirror(payload.cwd, payload.workspacePaths)
    const ticket = randomBytes(12).toString('hex')
    const entry = {
      ticket,
      toolName,
      cwd: rawCwd,
      mirrorDir: mirror ? mirror.dir : null,
      mirrorMeta: mirror ? mirror.meta : null,
      conversationId: typeof payload.conversationId === 'string' ? payload.conversationId : '',
      toolCallId: typeof payload.toolCallId === 'string' ? payload.toolCallId : '',
      rawArgsKey: canonicalJson(rawArgs),
      strippedArgsKey: canonicalJson(strippedArgs),
      createdAt: now,
    }
    pending.push(entry)
    byTicket.set(ticket, entry)
    stats.hookRecorded++
    stats.lastHookAt = now
    return entry
  }

  function removeEntry(entry) {
    byTicket.delete(entry.ticket)
    const idx = pending.indexOf(entry)
    if (idx >= 0) pending.splice(idx, 1)
  }

  function consumeByTicket(ticket) {
    if (typeof ticket !== 'string' || !ticket) return null
    prune()
    const entry = byTicket.get(ticket)
    if (!entry) return null
    removeEntry(entry)
    stats.hookMatchedTicket++
    return entry
  }

  function consumeByCall(toolName, rawArgs, strippedArgs) {
    const now = Date.now()
    prune(now)
    const rawKey = canonicalJson(rawArgs || {})
    const strippedKey = canonicalJson(strippedArgs || {})

    const exactRaw = pending.find(e => e.toolName === toolName && e.rawArgsKey === rawKey)
    if (exactRaw) { removeEntry(exactRaw); stats.hookMatchedSidechannel++; return exactRaw }

    const exactStripped = pending.find(e => e.toolName === toolName && e.strippedArgsKey === strippedKey)
    if (exactStripped) { removeEntry(exactStripped); stats.hookMatchedSidechannel++; return exactStripped }

    const recentSameTool = pending.filter(e => e.toolName === toolName && (now - e.createdAt) <= 5000)
    if (recentSameTool.length === 1) {
      const only = recentSameTool[0]
      removeEntry(only)
      stats.hookMatchedSidechannel++
      return only
    }
    return null
  }

  function noteRoute(mirror, source) {
    if (!mirror || !mirror.dir) return
    const key = process.platform === 'win32' ? mirror.dir.toLowerCase() : mirror.dir
    const prev = recentRoutes.get(key)
    recentRoutes.set(key, {
      dir: mirror.dir,
      host: mirror.meta && mirror.meta.host ? mirror.meta.host : '',
      remotePath: mirror.meta && mirror.meta.remotePath ? mirror.meta.remotePath : '',
      username: mirror.meta && mirror.meta.username ? mirror.meta.username : '',
      calls: (prev ? prev.calls : 0) + 1,
      lastAt: new Date().toISOString(),
      lastSource: source,
    })
  }

  function snapshot() {
    prune()
    return {
      pendingCount: pending.length,
      stats: { ...stats },
      recentRoutes: [...recentRoutes.values()].sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || '')),
    }
  }

  return { record, consumeByTicket, consumeByCall, noteRoute, stats, snapshot }
}

// ── mirror / agent resolution ─────────────────────────────────────────────────

function sessionCwd(agent) {
  try {
    const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd
    return typeof cwd === 'string' && cwd ? cwd : null
  } catch { return null }
}

export function resolveDefaultMirror(config, rootDir) {
  if (config.workspaceRoot) {
    const m = findMirrorForPath(config.workspaceRoot, rootDir)
    if (m) return m
  }
  const list = listMirrors(rootDir)
  return list.length ? { dir: list[0].dir, meta: list[0].meta } : null
}

function bindMirrorToAgent(ctx, config, mirror, source) {
  const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : null
  if (agents && config.sessionMode !== 'mirror') {
    let live = []
    try { live = agents.list() || [] } catch { live = [] }
    const exact = live.find(a => {
      const cwd = sessionCwd(a)
      return cwd && samePath(cwd, mirror.dir)
    })
    if (exact) return { agent: exact, kind: 'live-cwd', cwd: sessionCwd(exact), mirror, source }
    const nested = live.find(a => {
      const cwd = sessionCwd(a)
      return cwd && isPathUnder(cwd, mirror.dir)
    })
    if (nested) return { agent: nested, kind: 'live-cwd', cwd: sessionCwd(nested), mirror, source }
    if (config.sessionMode === 'explicit') {
      return {
        error: `no live DSH session is bound to mirror ${mirror.dir} (${mirror.meta.host}:${mirror.meta.remotePath}); open a session in that mirror or set sessionMode to auto/mirror`,
      }
    }
  }
  const id = 'remote-agybridge:' + (mirror.meta.host || 'host') + ':' + (mirror.meta.remotePath || mirror.dir)
  return {
    agent: { id, session: { header: { cwd: mirror.dir } } },
    kind: 'synthetic',
    cwd: mirror.dir,
    mirror,
    source,
  }
}

export function resolveCatalogAgent(ctx, config, rootDir) {
  const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : null
  const def = resolveDefaultMirror(config, rootDir)
  if (def) {
    return bindMirrorToAgent(
      ctx,
      { ...config, sessionMode: config.sessionMode === 'explicit' ? 'auto' : config.sessionMode },
      def,
      'catalog',
    )
  }
  if (agents) {
    let live = []
    try { live = agents.list() || [] } catch { live = [] }
    if (live.length) return { agent: live[0], kind: 'live-mirror', cwd: sessionCwd(live[0]), mirror: null, source: 'catalog' }
  }
  return { agent: undefined, kind: 'none', cwd: null, mirror: null, source: 'catalog' }
}

export function resolveAgent(ctx, config, hint = {}, opts = {}) {
  const rootDir = opts.rootDir
  const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : null

  if (hint.hookMirror && hint.hookMirror.dir) {
    const claimedArgCwd = typeof hint.argCwd === 'string' ? hint.argCwd.trim() : ''
    if (claimedArgCwd) {
      const claimedMirror = findMirrorForPath(claimedArgCwd, rootDir)
      if (!claimedMirror || !samePath(claimedMirror.dir, hint.hookMirror.dir)) {
        return {
          failClosed: true,
          error: 'workspace_cwd does not match this session\'s bound remote workspace. Cross-workspace remote access is denied.',
        }
      }
    }
    const claimedParamCwd = (typeof hint.cwd === 'string' && hint.cwd.trim())
      ? hint.cwd.trim()
      : ((typeof hint.cwdOverride === 'string' && hint.cwdOverride.trim()) ? hint.cwdOverride.trim() : '')
    if (claimedParamCwd) {
      const claimedMirror = findMirrorForPath(claimedParamCwd, rootDir)
      if (!claimedMirror || !samePath(claimedMirror.dir, hint.hookMirror.dir)) {
        return {
          failClosed: true,
          error: 'cwd does not match this session\'s bound remote workspace. Cross-workspace remote access is denied.',
        }
      }
    }
    return bindMirrorToAgent(ctx, config, hint.hookMirror, hint.hookSource || 'hook')
  }

  if (typeof hint.argCwd === 'string' && hint.argCwd.trim() !== '') {
    const m = findMirrorForPath(hint.argCwd, rootDir)
    if (!m) {
      return {
        error: `workspace_cwd "${hint.argCwd}" is not a valid remote workspace directory for this session. Pass your session's exact Command Working Directory from <user_information>.`,
      }
    }
    return bindMirrorToAgent(ctx, config, m, 'arg-cwd')
  }

  const explicitCwd = (typeof hint.cwd === 'string' && hint.cwd.trim())
    ? hint.cwd.trim()
    : ((typeof hint.cwdOverride === 'string' && hint.cwdOverride.trim()) ? hint.cwdOverride.trim() : '')
  if (explicitCwd) {
    const m = findMirrorForPath(explicitCwd, rootDir)
    if (!m) {
      return {
        error: `cwd "${explicitCwd}" is not a valid remote workspace directory.`,
      }
    }
    return bindMirrorToAgent(ctx, config, m, 'param-cwd')
  }

  if (agents && config.sessionMode !== 'mirror' && typeof hint.sessionId === 'string' && hint.sessionId.trim()) {
    const want = hint.sessionId.trim()
    for (const id of [want, 'session-' + want]) {
      const a = agents.get(id)
      if (a) {
        const cwd = sessionCwd(a)
        const m = cwd ? findMirrorForPath(cwd, rootDir) : null
        return { agent: a, kind: 'explicit', cwd, mirror: m, source: 'explicit-session' }
      }
    }
  }

  if (config.workspaceRoot) {
    const m = findMirrorForPath(config.workspaceRoot, rootDir)
    if (m) return bindMirrorToAgent(ctx, config, m, 'config-root')
  }

  const mirrors = listMirrors(rootDir)
  let liveOnMirror = []
  if (agents && config.sessionMode !== 'mirror') {
    let live = []
    try { live = agents.list() || [] } catch { live = [] }
    liveOnMirror = live
      .map(a => ({ agent: a, cwd: sessionCwd(a), mirror: sessionCwd(a) ? findMirrorForPath(sessionCwd(a), rootDir) : null }))
      .filter(x => !!x.mirror)
  }

  if (config.multiWorkspaceStrict && (mirrors.length > 1 || liveOnMirror.length > 1)) {
    return {
      failClosed: true,
      error:
        'Ambiguous remote workspace: this call did not carry a valid session workspace_cwd (nor a PreToolUse hook cwd). ' +
        'Refusing to guess a server. Retry with workspace_cwd set to your current "Command Working Directory" from <user_information>.',
    }
  }

  if (agents && config.sessionMode !== 'mirror' && typeof hint.envSessionId === 'string' && hint.envSessionId.trim()) {
    const want = hint.envSessionId.trim()
    for (const id of [want, 'session-' + want]) {
      const a = agents.get(id)
      if (a) {
        const cwd = sessionCwd(a)
        const m = cwd ? findMirrorForPath(cwd, rootDir) : null
        if (m) return { agent: a, kind: 'live-cwd', cwd, mirror: m, source: 'env-session' }
      }
    }
  }

  if (liveOnMirror.length === 1) {
    const only = liveOnMirror[0]
    return { agent: only.agent, kind: 'live-mirror', cwd: only.cwd, mirror: only.mirror, source: 'single-live' }
  }

  if (mirrors.length >= 1) {
    return bindMirrorToAgent(ctx, config, { dir: mirrors[0].dir, meta: mirrors[0].meta }, 'single-mirror')
  }

  return {
    error: 'no dsh-remote mirror found under ' + remoteWorkspacesRoot(rootDir) + '; connect a machine and pick a workspace first',
  }
}

// ── tool surface ──────────────────────────────────────────────────────────────

function decorateInputSchema(rawParams, config) {
  const base = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? rawParams : {}
  const properties = base.properties && typeof base.properties === 'object' && !Array.isArray(base.properties)
    ? { ...base.properties }
    : {}
  const required = Array.isArray(base.required) ? [...base.required] : []

  if (config.workspaceCwdArg !== 'off') {
    properties.workspace_cwd = {
      type: 'string',
      description:
        'Local remote-workspace mirror directory of THIS conversation (copy "Command Working Directory" from <user_information>, e.g. C:\\Users\\...\\.dsh\\remote-workspaces\\<host>-<user>-<port>\\<name>). ' +
        'Used by dsh-remote-agybridge to isolate concurrent remote workspaces; stripped before executing dsh-remote.',
    }
    if (config.workspaceCwdArg === 'required' && !required.includes('workspace_cwd')) {
      required.push('workspace_cwd')
    }
  }

  const schema = { ...base, type: 'object', properties }
  if (required.length) schema.required = required
  return schema
}

export function exposedTools(ctx, config, agent) {
  let schemas = []
  try { schemas = ctx.tools.schemas(agent) || [] } catch { schemas = [] }
  if (!schemas.length) { try { schemas = ctx.tools.schemas() || [] } catch { schemas = [] } }
  const allow = new Set(config.allowlist)
  const deny = new Set(config.denylist)
  return schemas
    .filter(s => s && typeof s.name === 'string')
    .filter(s => config.toolPrefix ? s.name.startsWith(config.toolPrefix) : true)
    .filter(s => allow.size === 0 || allow.has(s.name))
    .filter(s => !deny.has(s.name))
    .map(s => ({
      name: s.name,
      description: typeof s.description === 'string' ? s.description : '',
      inputSchema: decorateInputSchema(s.parameters, config),
    }))
}

function renderContent(result, maxChars) {
  const blocks = Array.isArray(result && result.content) ? result.content : []
  const out = []
  let used = 0
  let truncated = false
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && typeof b.text === 'string') {
      let text = b.text
      if (used + text.length > maxChars) { text = text.slice(0, Math.max(0, maxChars - used)); truncated = true }
      if (text) { out.push({ type: 'text', text }); used += text.length }
    } else if (b.type === 'image' && b.attachment) {
      out.push({ type: 'text', text: '[image content omitted by dsh-remote-agybridge: ' + (b.attachment.name || b.attachment.id || 'attachment') + ']' })
    } else {
      out.push({ type: 'text', text: '[' + String(b.type || 'content') + ' content omitted by dsh-remote-agybridge]' })
    }
    if (truncated) break
  }
  if (truncated) out.push({ type: 'text', text: '\n[output truncated at ' + maxChars + ' characters by dsh-remote-agybridge]' })
  if (!out.length) out.push({ type: 'text', text: result && result.isError ? 'Error: tool returned no content' : '(no output)' })
  return out
}

export function log(ctx) {
  const noop = { info: () => {}, warn: () => {}, error: () => {} }
  try {
    const svc = ctx && typeof ctx.get === 'function' ? ctx.get('logger') : null
    if (!svc) return noop
    if (typeof svc === 'function') {
      const l = svc('dsh-remote-agybridge')
      if (l && typeof l.info === 'function') return l
    }
    if (typeof svc.info === 'function') return svc
  } catch {}
  return noop
}

export async function executeCall(ctx, config, body, runtime = {}) {
  const toolName = body && typeof body.name === 'string' ? body.name : ''
  if (!toolName) return { ok: false, error: 'missing tool name' }

  const rawArgs = body && body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)
    ? body.arguments
    : {}
  const cleanArgs = stripBridgeInternalArgs(rawArgs)
  const argCwd = typeof rawArgs.workspace_cwd === 'string' && rawArgs.workspace_cwd.trim()
    ? rawArgs.workspace_cwd.trim()
    : (typeof rawArgs._bridge_cwd === 'string' && rawArgs._bridge_cwd.trim() ? rawArgs._bridge_cwd.trim() : '')
  const ticket = typeof rawArgs._bridge_ticket === 'string' ? rawArgs._bridge_ticket.trim() : ''

  const hookStore = runtime.hookStore || null
  let hookHit = null
  let hookSource = ''
  if (hookStore) {
    if (ticket) {
      hookHit = hookStore.consumeByTicket(ticket)
      if (hookHit) hookSource = 'hook-ticket'
    }
    if (!hookHit) {
      hookHit = hookStore.consumeByCall(toolName, rawArgs, cleanArgs)
      if (hookHit) hookSource = 'hook-sidechannel'
    }
  }

  const hookMirror = hookHit && hookHit.mirrorDir
    ? { dir: hookHit.mirrorDir, meta: hookHit.mirrorMeta || readJson(path.join(hookHit.mirrorDir, '.dsh-remote-meta.json')) || {} }
    : null

  const resolved = resolveAgent(ctx, config, {
    hookMirror,
    hookSource,
    argCwd,
    cwd: body && body.cwd,
    cwdOverride: body && body.cwdOverride,
    sessionId: body && body.sessionId,
    envSessionId: body && body.envSessionId,
  }, { rootDir: runtime.rootDir })

  if (resolved.error) {
    if (resolved.failClosed && hookStore) hookStore.stats.failClosedRejects++
    return { ok: false, error: resolved.error, failClosed: !!resolved.failClosed }
  }

  if (hookStore) {
    if (resolved.source === 'arg-cwd') hookStore.stats.argMatched++
    else if (resolved.source === 'param-cwd') hookStore.stats.paramMatched++
    if (resolved.mirror) hookStore.noteRoute(resolved.mirror, resolved.source)
  }

  const visible = exposedTools(ctx, config, resolved.agent)
  if (!visible.some(t => t.name === toolName)) {
    return { ok: false, error: 'tool "' + toolName + '" is not exposed by dsh-remote-agybridge (prefix/allowlist/denylist)' }
  }

  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error('dsh-remote-agybridge call timeout after ' + config.callTimeoutMs + 'ms')),
    config.callTimeoutMs,
  )
  if (timer.unref) timer.unref()

  const started = Date.now()
  const callId = 'agybridge-' + randomBytes(6).toString('hex')
  const input = {
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(cleanArgs) }],
    signal: controller.signal,
    agent: resolved.agent,
  }
  const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : null
  const run = () => ctx.tools.execute(input)
  let batch
  try {
    batch = agents && typeof agents.withInitiator === 'function'
      ? await agents.withInitiator(resolved.agent, run)
      : await run()
  } catch (err) {
    clearTimeout(timer)
    const message = err && err.message ? err.message : String(err)
    if (config.logCalls) log(ctx).warn('[remote-agybridge] ' + toolName + ' failed: ' + message)
    return {
      ok: false,
      error: message,
      session: { kind: resolved.kind, cwd: resolved.cwd, source: resolved.source },
    }
  }
  clearTimeout(timer)

  const first = batch && batch.results && batch.results[0]
  const result = first && first.result
  if (!result) {
    return {
      ok: false,
      error: 'tool pipeline returned no result',
      session: { kind: resolved.kind, cwd: resolved.cwd, source: resolved.source },
    }
  }

  const content = renderContent(result, config.maxResultChars)
  const payload = {
    ok: !result.isError,
    isError: !!result.isError,
    content,
    text: content.filter(c => c.type === 'text').map(c => c.text).join('\n'),
    session: {
      kind: resolved.kind,
      id: String(resolved.agent.id),
      cwd: resolved.cwd,
      source: resolved.source,
      host: resolved.mirror && resolved.mirror.meta ? resolved.mirror.meta.host : undefined,
      remotePath: resolved.mirror && resolved.mirror.meta ? resolved.mirror.meta.remotePath : undefined,
    },
    ms: Date.now() - started,
  }
  if (result.isError && result.error) payload.error = result.error.message || 'tool failed'
  if (config.logCalls) {
    const dest = payload.session.host ? payload.session.host + ':' + (payload.session.remotePath || '') : (payload.session.cwd || 'unknown')
    log(ctx).info(
      '[remote-agybridge] ' + toolName +
      ' [src=' + resolved.source + ', target=' + dest + '] -> ' +
      (payload.ok ? 'ok' : 'error') + ' (' + payload.ms + 'ms, session=' + payload.session.kind + ')',
    )
  }
  return payload
}

// ── MCP JSON-RPC & HTTP helpers ───────────────────────────────────────────────

export function mcpResult(id, result) { return { jsonrpc: '2.0', id: id === undefined ? null : id, result } }
export function mcpError(id, code, message) { return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } } }

export function bearerOk(req, token) {
  const header = req.headers && req.headers.authorization
  if (typeof header !== 'string') return false
  const m = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!m) return false
  const a = Buffer.from(m[1])
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function isLoopback(req) {
  const addr = (req.socket && req.socket.remoteAddress) || ''
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

export async function handleMcp(ctx, config, body, runtime = {}) {
  const method = body && body.method
  const id = body && body.id
  const params = (body && body.params) || {}
  if (method === 'initialize') {
    return mcpResult(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions:
        'Multi-workspace remote tools provided by dsh-remote through dsh-remote-agybridge. ' +
        'Paths are remote unless a tool says otherwise. ' +
        'Always pass workspace_cwd equal to your current Command Working Directory from <user_information> so concurrent sessions route strictly to their own bound remote server.',
    })
  }
  if (method === 'notifications/initialized' || method === 'initialized') return null
  if (method === 'ping') return mcpResult(id, {})
  if (method === 'tools/list') {
    const resolved = resolveCatalogAgent(ctx, config, runtime.rootDir)
    return mcpResult(id, { tools: exposedTools(ctx, config, resolved.agent) })
  }
  if (method === 'tools/call') {
    const toolName = params.name
    if (typeof toolName !== 'string' || !toolName) return mcpError(id, -32602, 'tools/call requires params.name')
    const payload = await executeCall(ctx, config, {
      name: toolName,
      arguments: params.arguments && typeof params.arguments === 'object' ? params.arguments : {},
      sessionId: params.sessionId || (params._meta && params._meta.sessionId),
      envSessionId: params.envSessionId,
      cwd: params.cwd || (params._meta && params._meta.cwd),
      cwdOverride: params.cwdOverride,
    }, runtime)
    if (payload.ok === false && !payload.content) {
      return mcpResult(id, {
        content: [{ type: 'text', text: 'Error: ' + (payload.error || 'call failed') }],
        isError: true,
      })
    }
    return mcpResult(id, { content: payload.content, isError: !!payload.isError })
  }
  return mcpError(id, -32601, 'method not found: ' + String(method))
}

// ── Antigravity CLI MCP & Hooks registry ──────────────────────────────────────

export function geminiConfigPath(explicit, env) {
  if (explicit) return explicit
  const gch = env.GEMINI_CLI_HOME
  if (typeof gch === 'string' && gch !== '') {
    return path.basename(gch) === '.gemini'
      ? path.join(gch, 'config', 'mcp_config.json')
      : path.join(gch, '.gemini', 'config', 'mcp_config.json')
  }
  const home = typeof env.HOME === 'string' && env.HOME !== '' ? env.HOME : homedir()
  return path.join(home, '.gemini', 'config', 'mcp_config.json')
}

export function geminiHooksPath(explicit, mcpExplicit, env) {
  if (explicit) return explicit
  if (mcpExplicit) return path.join(path.dirname(mcpExplicit), 'hooks.json')
  const gch = env.GEMINI_CLI_HOME
  if (typeof gch === 'string' && gch !== '') {
    return path.basename(gch) === '.gemini'
      ? path.join(gch, 'config', 'hooks.json')
      : path.join(gch, '.gemini', 'config', 'hooks.json')
  }
  const home = typeof env.HOME === 'string' && env.HOME !== '' ? env.HOME : homedir()
  return path.join(home, '.gemini', 'config', 'hooks.json')
}

export function agyAccountDirs() {
  const pool = readJson(path.join(dshBase(), 'agy-accounts', 'pool.json'))
  const accounts = pool && Array.isArray(pool.accounts) ? pool.accounts : []
  return accounts.map(a => a && typeof a.dir === 'string' && a.dir ? a.dir : null).filter(Boolean)
}

function accountEnv(dir) {
  const gemini = path.join(dir, '.gemini')
  const env = {
    HOME: dir,
    GEMINI_CLI_HOME: gemini,
    ANTIGRAVITY_GEMINI_DIR: gemini,
    ANTIGRAVITY_APP_DATA_DIR: path.join(gemini, 'antigravity-cli'),
    DSH_STATE_DIR: process.env.DSH_STATE_DIR || path.join(homedir(), '.dsh'),
    SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
  }
  if (process.platform === 'win32') {
    env.USERPROFILE = dir
    env.HOMEDRIVE = path.parse(dir).root.replace(/[\\/]$/, '')
    env.HOMEPATH = dir.slice(env.HOMEDRIVE.length) || '\\'
  }
  return env
}

export function registryTargets(config) {
  if (config.mcpConfigScope === 'off') return []
  const out = []
  if (config.mcpConfigScope === 'global' || config.mcpConfigScope === 'both') {
    out.push(geminiConfigPath(config.mcpConfigPath, process.env))
    for (const dir of agyAccountDirs()) out.push(geminiConfigPath('', accountEnv(dir)))
  }
  if (config.mcpConfigScope === 'workspace' || config.mcpConfigScope === 'both') {
    const mirror = resolveDefaultMirror(config)
    const root = config.workspaceRoot || (mirror ? mirror.dir : process.cwd())
    out.push(path.join(root, '.mcp.json'))
  }
  return [...new Set(out)]
}

export function hooksTargets(config) {
  if (config.hookMode === 'off' || config.mcpConfigScope === 'off') return []
  const out = [geminiHooksPath(config.hooksConfigPath, config.mcpConfigPath, process.env)]
  if (!config.hooksConfigPath) {
    for (const dir of agyAccountDirs()) out.push(geminiHooksPath('', '', accountEnv(dir)))
  }
  return [...new Set(out)]
}

function shQuote(v) { return "'" + String(v).replace(/'/g, "'\\''") + "'" }
function winQuote(v) { return '"' + String(v).replace(/"/g, '""') + '"' }
function escapeRegex(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

export function buildHookCommand(bridgeScript, stateFile, execPath, isElectron, platform = process.platform, pid = process.pid) {
  if (platform === 'win32') {
    const prefix = isElectron ? 'set "ELECTRON_RUN_AS_NODE=1" && ' : ''
    return `${prefix}${winQuote(execPath)} ${winQuote(bridgeScript)} --hook-pre-tool --state ${winQuote(stateFile)} --pid ${String(pid)}`
  }
  const prefix = isElectron ? 'ELECTRON_RUN_AS_NODE=1 ' : ''
  return `${prefix}${shQuote(execPath)} ${shQuote(bridgeScript)} --hook-pre-tool --state ${shQuote(stateFile)} --pid ${String(pid)}`
}

export function buildHooksEntry(config, stateFile, execPath = process.execPath, isElectron = process.versions.electron !== undefined, platform = process.platform, pid = process.pid) {
  const parts = ['call_mcp_tool', 'callMcpTool', 'call_mcp', 'mcp_call', 'mcp_tool', 'mcp_.*']
  if (config.toolPrefix) parts.push(escapeRegex(config.toolPrefix) + '.*')
  return {
    PreToolUse: [
      {
        matcher: parts.join('|'),
        hooks: [
          {
            type: 'command',
            command: buildHookCommand(BRIDGE_SCRIPT, stateFile, execPath, isElectron, platform, pid),
            timeout: 10,
          },
        ],
      },
    ],
  }
}

export function extractHookPid(entry) {
  try {
    const m = /--pid\s+(\d+)/.exec(JSON.stringify(entry))
    return m && m[1] ? Number(m[1]) : null
  } catch { return null }
}

export function writeRegistry(file, entry, key, logger) {
  let previous = null
  try { if (existsSync(file)) previous = readFileSync(file, 'utf8') } catch { previous = null }
  const doc = previous !== null ? (readJson(file) || {}) : {}
  const servers = doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers) ? { ...doc.mcpServers } : {}
  servers[key] = entry
  doc.mcpServers = servers
  const text = JSON.stringify(doc, null, 2) + '\n'
  writeAtomic(file, text)
  const written = text
  let restored = false
  return () => {
    if (restored) return
    restored = true
    try {
      if (!existsSync(file)) return
      const now = readFileSync(file, 'utf8')
      if (previous === null) {
        if (now === written) { try { unlinkSync(file) } catch {} }
        return
      }
      if (now === written) { writeAtomic(file, previous); return }
      const cur = readJson(file)
      if (cur && cur.mcpServers && cur.mcpServers[key]) {
        delete cur.mcpServers[key]
        writeAtomic(file, JSON.stringify(cur, null, 2) + '\n')
      }
    } catch (err) {
      if (logger) logger.warn('[remote-agybridge] could not restore ' + file + ': ' + String(err && err.message || err))
    }
  }
}

export function writeHooksRegistry(file, hookEntry, key, logger) {
  let previous = null
  try { if (existsSync(file)) previous = readFileSync(file, 'utf8') } catch { previous = null }
  const root = previous !== null ? (readJson(file) || {}) : {}
  for (const [k, v] of Object.entries(root)) {
    if (k === key || !k.startsWith(HOOK_KEY_PREFIX + '-')) continue
    const pid = extractHookPid(v)
    if (pid === null || !isPidAlive(pid)) delete root[k]
  }
  root[key] = hookEntry
  const text = JSON.stringify(root, null, 2) + '\n'
  writeAtomic(file, text)
  const written = text
  let restored = false
  return () => {
    if (restored) return
    restored = true
    try {
      if (!existsSync(file)) return
      const now = readFileSync(file, 'utf8')
      if (previous === null) {
        if (now === written) { try { unlinkSync(file) } catch {} }
        return
      }
      if (now === written) { writeAtomic(file, previous); return }
      const cur = readJson(file)
      if (cur && Object.prototype.hasOwnProperty.call(cur, key)) {
        delete cur[key]
        if (Object.keys(cur).length === 0) {
          try { unlinkSync(file) } catch {}
        } else {
          writeAtomic(file, JSON.stringify(cur, null, 2) + '\n')
        }
      }
    } catch (err) {
      if (logger) logger.warn('[remote-agybridge] could not restore hooks ' + file + ': ' + String(err && err.message || err))
    }
  }
}

export function pruneStaleRuntimeFiles() {
  const dir = runtimeStateDir()
  let entries
  try { entries = readdirSync(dir) } catch { return }
  for (const name of entries) {
    const m = /^runtime-(\d+)\.json$/.exec(name)
    if (!m) continue
    const pid = Number(m[1])
    if (!isPidAlive(pid)) {
      try { unlinkSync(path.join(dir, name)) } catch {}
    }
  }
}

export function writeRuntimeStateFile(stateFile, state, config) {
  pruneStaleRuntimeFiles()
  const payload = {
    pid: process.pid,
    url: state.url,
    hookUrl: state.hookUrl,
    token: state.token,
    registryKey: config.registryKey,
    toolPrefix: config.toolPrefix,
    hookMode: config.hookMode,
    updatedAt: new Date().toISOString(),
  }
  writeAtomic(stateFile, JSON.stringify(payload, null, 2) + '\n')
  return () => {
    try { if (existsSync(stateFile)) unlinkSync(stateFile) } catch {}
  }
}

export function buildEntry(url, token) {
  const env = {
    DSH_MCP_URL: url,
    DSH_MCP_TOKEN: token,
    DSH_MCP_PID: String(process.pid),
  }
  if (process.versions.electron !== undefined) env.ELECTRON_RUN_AS_NODE = '1'
  return { type: 'stdio', command: process.execPath, args: [BRIDGE_SCRIPT], env }
}

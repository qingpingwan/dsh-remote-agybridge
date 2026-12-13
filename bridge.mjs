#!/usr/bin/env node
// dsh-remote-agybridge stdio MCP shim & PreToolUse hook runner — zero dependencies.
//
// Modes:
//   1. Default (no --hook-pre-tool): Antigravity CLI stdio MCP server.
//      Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout and dispatches
//      every request CONCURRENTLY (no head-of-line blocking across workspaces)
//      to the DSH host loopback endpoint.
//
//   2. --hook-pre-tool --state <file> --pid <hostPid>:
//      Antigravity CLI PreToolUse hook. Reads the per-invocation hook payload
//      (which carries the calling conversation's exact `cwd`, `workspacePaths`,
//      `conversationId`, and `toolCall`) from stdin and reports it to the host
//      endpoint so concurrent sessions sharing one `agy acp` process are
//      attributed to their exact remote workspace mirror.

import { readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'dsh-remote-agybridge', version: '0.3.3' }
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024
const REQUEST_TIMEOUT_MS = Number(process.env.DSH_MCP_TIMEOUT_MS || 660000)
const HOOK_TIMEOUT_MS = Number(process.env.DSH_HOOK_TIMEOUT_MS || 2500)

function logErr(msg) {
  try { process.stderr.write('[dsh-remote-agybridge] ' + msg + '\n') } catch {}
}

function readArgFlag(flag) {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && idx + 1 < process.argv.length ? String(process.argv[idx + 1] || '') : ''
}

function postJson(urlStr, token, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!urlStr) { reject(new Error('DSH_MCP_URL is not set; the host bridge is not registered')); return }
    let u
    try { u = new URL(urlStr) } catch { reject(new Error('invalid URL: ' + urlStr)); return }
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const mod = u.protocol === 'https:' ? httpsRequest : httpRequest
    const req = mod({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
        authorization: 'Bearer ' + token,
        accept: 'application/json',
      },
    }, (res) => {
      const chunks = []
      let size = 0
      res.on('data', (c) => {
        size += c.length
        if (size > MAX_RESPONSE_BYTES) {
          reject(new Error('host response exceeds ' + MAX_RESPONSE_BYTES + ' bytes'))
          req.destroy()
          return
        }
        chunks.push(c)
      })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (res.statusCode === 202 || text.trim() === '') { resolve(null); return }
        if (res.statusCode !== 200) { reject(new Error('host HTTP ' + res.statusCode + ': ' + text.slice(0, 400))); return }
        try { resolve(JSON.parse(text)) } catch (err) { reject(new Error('host returned invalid JSON: ' + err.message)) }
      })
      res.on('error', reject)
    })
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('host request timed out after ' + timeoutMs + 'ms')) })
    req.on('error', reject)
    req.end(body)
  })
}

// ── PreToolUse hook mode ──────────────────────────────────────────────────────

function pickString(obj, keys) {
  if (!obj || typeof obj !== 'object') return ''
  for (const k of keys) {
    if (typeof obj[k] === 'string' && obj[k].trim() !== '') return obj[k].trim()
  }
  return ''
}

function parseInnerArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { obj: raw, wasString: false }
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { obj: parsed, wasString: true }
    } catch {}
  }
  return { obj: {}, wasString: typeof raw === 'string' }
}

/**
 * Unwrap an Antigravity PreToolUse `toolCall` to determine whether it targets
 * this bridge server. Supports lazy MCP meta-tools (`call_mcp_tool`, `mcp_tool`,
 * etc.), eager prefixed tools (`mcp_<key>_<tool>`, `mcp__<key>__<tool>`), and
 * direct prefix tools (`rw_*`).
 */
export function unwrapBridgeToolCall(toolCall, registryKey, toolPrefix) {
  if (!toolCall || typeof toolCall !== 'object' || typeof toolCall.name !== 'string') return null
  const rawName = toolCall.name.trim()
  const rawArgs = toolCall.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args)
    ? toolCall.args
    : {}

  // 1. Lazy MCP meta-tool wrapper
  if (/^(call_mcp_tool|callMcpTool|call_mcp|mcp_call|mcp_tool)$/i.test(rawName)) {
    const serverName = pickString(rawArgs, ['ServerName', 'serverName', 'server_name', 'server'])
    if (serverName !== registryKey) return null
    const toolName = pickString(rawArgs, ['ToolName', 'toolName', 'tool_name', 'name', 'tool'])
    if (!toolName) return null
    let argsField = 'Arguments'
    for (const k of ['Arguments', 'arguments', 'args', 'parameters', 'params', 'input']) {
      if (Object.prototype.hasOwnProperty.call(rawArgs, k)) { argsField = k; break }
    }
    const { obj, wasString } = parseInnerArgs(rawArgs[argsField])
    return { kind: 'meta', toolName, innerArgs: obj, argsField, wasString }
  }

  // 2. Eager double-underscore prefix: mcp__<registryKey>__<tool>
  const doublePrefix = 'mcp__' + registryKey + '__'
  if (rawName.startsWith(doublePrefix)) {
    const toolName = rawName.slice(doublePrefix.length)
    return toolName ? { kind: 'direct', toolName, innerArgs: rawArgs } : null
  }

  // 3. Eager single-underscore prefix: mcp_<registryKey>_<tool>
  const singlePrefix = 'mcp_' + registryKey + '_'
  if (rawName.startsWith(singlePrefix)) {
    const toolName = rawName.slice(singlePrefix.length)
    return toolName ? { kind: 'direct', toolName, innerArgs: rawArgs } : null
  }

  // 4. Unprefixed direct tool name matching our configured prefix (e.g. rw_*)
  if (toolPrefix && rawName.startsWith(toolPrefix)) {
    return { kind: 'direct', toolName: rawName, innerArgs: rawArgs }
  }

  return null
}

async function runPreToolHook() {
  // Antigravity's PreToolUse contract marks `decision` as REQUIRED and parses
  // stdout strictly (protojson). A bare `{}` is an invalid/missing decision;
  // some runtime builds fail CLOSED on it with
  // "tool call denied by pre-tool hook:" (empty reason). Always emit an
  // explicit allow decision instead - hook hiccups must never block tools.
  const failOpen = () => { try { process.stdout.write('{"decision":"allow"}\n') } catch {} }
  const statePath = readArgFlag('--state')
  const expectedPid = readArgFlag('--pid')
  if (!statePath) { failOpen(); return }

  let state
  try {
    state = JSON.parse(readFileSync(statePath, 'utf8'))
  } catch {
    failOpen()
    return
  }
  if (!state || typeof state !== 'object' || !state.hookUrl || !state.token) {
    failOpen()
    return
  }
  if (expectedPid && String(state.pid || '') !== expectedPid) {
    failOpen()
    return
  }

  const chunks = []
  try {
    for await (const chunk of process.stdin) chunks.push(chunk)
  } catch {
    failOpen()
    return
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) { failOpen(); return }

  let payload
  try { payload = JSON.parse(raw) } catch { failOpen(); return }
  if (!payload || typeof payload !== 'object') { failOpen(); return }

  const registryKey = String(state.registryKey || 'dsh-remote-agybridge')
  const toolPrefix = typeof state.toolPrefix === 'string' ? state.toolPrefix : 'rw_'
  const unwrapped = unwrapBridgeToolCall(payload.toolCall, registryKey, toolPrefix)
  if (!unwrapped) { failOpen(); return }

  const cwd = typeof payload.cwd === 'string' ? payload.cwd : ''
  const workspacePaths = Array.isArray(payload.workspacePaths)
    ? payload.workspacePaths.filter(p => typeof p === 'string' && p.trim() !== '')
    : []
  const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId : ''
  const toolCallId = payload.toolCall && typeof payload.toolCall.id === 'string' ? payload.toolCall.id : ''

  try {
    const res = await postJson(state.hookUrl, state.token, {
      cwd,
      workspacePaths,
      conversationId,
      toolCallId,
      toolName: unwrapped.toolName,
      arguments: unwrapped.innerArgs,
      ts: Date.now(),
    }, HOOK_TIMEOUT_MS)

    if (state.hookMode === 'overwrite' && res && res.ok === true && typeof res.ticket === 'string' && res.ticket) {
      if (unwrapped.kind === 'meta') {
        const merged = { ...unwrapped.innerArgs, _bridge_ticket: res.ticket }
        const val = unwrapped.wasString ? JSON.stringify(merged) : merged
        process.stdout.write(JSON.stringify({
          decision: 'allow',
          overwrite: { [unwrapped.argsField]: val },
        }) + '\n')
        return
      }
      process.stdout.write(JSON.stringify({
        decision: 'allow',
        overwrite: { _bridge_ticket: res.ticket },
      }) + '\n')
      return
    }
  } catch {
    // Always fail open so hook hiccups never break agent execution.
  }
  failOpen()
}

// ── Stdio MCP server mode ─────────────────────────────────────────────────────

function runStdioMcpServer() {
  const URL_STR = process.env.DSH_MCP_URL || ''
  const TOKEN = process.env.DSH_MCP_TOKEN || ''
  // In ACP pool mode, DSH_MCP_SESSION may belong to the first session that
  // spawned the pooled agy process. Send it ONLY as low-priority envSessionId,
  // never as an authoritative sessionId.
  const ENV_SESSION = process.env.DSH_MCP_SESSION || ''
  const CWD_OVERRIDE = process.env.DSH_MCP_CWD || ''

  function decorateParams(params) {
    const p = { ...(params || {}) }
    if (CWD_OVERRIDE && !p.cwd) p.cwdOverride = CWD_OVERRIDE
    if (ENV_SESSION && !p.envSessionId) p.envSessionId = ENV_SESSION
    return p
  }

  async function handle(msg) {
    const id = msg.id
    const method = msg.method
    const params = msg.params || {}
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            'Multi-workspace remote tools provided by dsh-remote through dsh-remote-agybridge. ' +
            'File paths are remote paths unless a tool states otherwise. ' +
            'Always pass workspace_cwd set to your current Command Working Directory (from <user_information>) ' +
            'so each concurrent conversation routes strictly to its own bound remote server.',
        },
      }
    }
    if (method === 'notifications/initialized' || method === 'initialized') return null
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
    if (method === 'tools/list') {
      const r = await postJson(URL_STR, TOKEN, {
        jsonrpc: '2.0', id: 1, method: 'tools/list', params: decorateParams(params),
      }, REQUEST_TIMEOUT_MS)
      if (r && r.error) return { jsonrpc: '2.0', id, error: r.error }
      return { jsonrpc: '2.0', id, result: (r && r.result) || { tools: [] } }
    }
    if (method === 'tools/call') {
      if (typeof params.name !== 'string' || !params.name) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call requires params.name' } }
      }
      const callParams = decorateParams({
        name: params.name,
        arguments: params.arguments && typeof params.arguments === 'object' ? params.arguments : {},
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        ...(params._meta ? { _meta: params._meta } : {}),
      })
      const r = await postJson(URL_STR, TOKEN, {
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: callParams,
      }, REQUEST_TIMEOUT_MS)
      if (r && r.error) return { jsonrpc: '2.0', id, error: r.error }
      return {
        jsonrpc: '2.0',
        id,
        result: (r && r.result) || { content: [{ type: 'text', text: '(no output)' }], isError: false },
      }
    }
    if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } }
    if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + String(method) } }
  }

  function write(msg) {
    if (msg === null || msg === undefined) return
    try { process.stdout.write(JSON.stringify(msg) + '\n') } catch (err) { logErr('stdout write failed: ' + err.message) }
  }

  async function processOne(item) {
    if (!item || typeof item !== 'object') return null
    const isNotification = item.id === undefined || item.id === null
    try {
      const r = await handle(item)
      return r && !isNotification ? r : null
    } catch (err) {
      logErr(String(item.method) + ' failed: ' + (err && err.message || err))
      return isNotification
        ? null
        : { jsonrpc: '2.0', id: item.id, error: { code: -32000, message: String(err && err.message || err) } }
    }
  }

  // Concurrent dispatch: each JSON-RPC frame executes in parallel so a long
  // rw_exec on one remote workspace never stalls calls from another workspace.
  const inFlight = new Set()
  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
        continue
      }
      const task = (async () => {
        if (Array.isArray(msg)) {
          const results = await Promise.all(msg.map(processOne))
          const out = results.filter(Boolean)
          if (out.length) write(out)
        } else {
          const r = await processOne(msg)
          if (r) write(r)
        }
      })()
      inFlight.add(task)
      task.finally(() => { inFlight.delete(task) })
    }
  })
  process.stdin.on('end', () => {
    Promise.allSettled([...inFlight]).then(() => process.exit(0), () => process.exit(0))
  })
  process.stdin.on('error', (err) => { logErr('stdin error: ' + err.message); process.exit(0) })
  process.on('uncaughtException', (err) => { logErr('uncaught: ' + (err && err.stack || err)) })
  if (!URL_STR) logErr('DSH_MCP_URL missing — the host plugin has not registered this server yet')
}

// Entrypoint guard so unit tests can import `unwrapBridgeToolCall` cleanly.
function isDirectEntry() {
  if (!process.argv[1]) return false
  try {
    const a = path.resolve(fileURLToPath(import.meta.url))
    const b = path.resolve(process.argv[1])
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  } catch {
    return false
  }
}

if (isDirectEntry()) {
  if (process.argv.includes('--hook-pre-tool')) {
    void runPreToolHook()
  } else {
    runStdioMcpServer()
  }
}

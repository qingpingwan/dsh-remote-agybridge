// Hermetic unit & integration tests for dsh-remote-agybridge multi-workspace
// concurrent routing, PreToolUse hooks (sidechannel + overwrite), Fail-Closed
// protection, subdirectory mirror resolution, and OT-safe registry restoration.
//
//   node --test test/multi-workspace.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  normalize,
  findMirrorForPath,
  createHookStore,
  exposedTools,
  executeCall,
  handleMcp,
  writeRegistry,
  writeHooksRegistry,
  buildHooksEntry,
} from '../core.js'
import { unwrapBridgeToolCall } from '../bridge.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BRIDGE_SCRIPT = path.join(HERE, '..', 'bridge.mjs')

const HOST_A = '192.0.2.151'
const HOST_B = '192.0.2.159'
const REMOTE_USER = 'remote-user'
const REMOTE_HOME = '/home/remote-user'

function makeFixture() {
  const base = mkdtempSync(path.join(tmpdir(), 'dsh-remote-agybridge-test-'))
  const wsRoot = path.join(base, 'remote-workspaces')
  const mirrorA = path.join(wsRoot, `${HOST_A}-${REMOTE_USER}-22`, REMOTE_USER)
  const mirrorB = path.join(wsRoot, `${HOST_B}-${REMOTE_USER}-22`, REMOTE_USER)
  const subA = path.join(mirrorA, 'projects', 'app')
  mkdirSync(subA, { recursive: true })
  mkdirSync(mirrorB, { recursive: true })
  writeFileSync(path.join(mirrorA, '.dsh-remote-meta.json'), JSON.stringify({
    host: HOST_A, port: 22, username: REMOTE_USER, remotePath: REMOTE_HOME,
  }))
  writeFileSync(path.join(mirrorB, '.dsh-remote-meta.json'), JSON.stringify({
    host: HOST_B, port: 22, username: REMOTE_USER, remotePath: REMOTE_HOME,
  }))

  const executedCalls = []
  const agentA = { id: 'session-a', session: { header: { cwd: mirrorA } } }
  const agentB = { id: 'session-b', session: { header: { cwd: mirrorB } } }
  const liveAgents = [agentA, agentB]

  const ctx = {
    get(svc) {
      if (svc === 'agents') {
        return {
          list: () => liveAgents,
          get: (id) => liveAgents.find(a => a.id === id) || null,
          withInitiator: async (_agent, fn) => await fn(),
        }
      }
      return null
    },
    tools: {
      schemas: () => [
        { name: 'rw_info', description: 'Show remote info', parameters: {} },
        {
          name: 'rw_exec',
          description: 'Execute remote command',
          parameters: {
            type: 'object',
            properties: { command: { type: 'string' }, cwd: { type: 'string' } },
            required: ['command'],
          },
        },
        { name: 'rw_connect', description: 'Connect machine', parameters: { type: 'object', properties: {} } },
        { name: 'rw_machines', description: 'List machines', parameters: { type: 'object', properties: {} } },
        { name: 'rw_memory_list', description: 'List shared memory', parameters: { type: 'object', properties: {} } },
        { name: 'rw_memory_search', description: 'Search shared memory', parameters: { type: 'object', properties: {} } },
        { name: 'rw_memory_write', description: 'Write memory', parameters: { type: 'object', properties: {} } },
      ],
      execute: async ({ calls, agent }) => {
        const call = calls[0]
        const parsedArgs = JSON.parse(call.arguments)
        const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd
        const meta = JSON.parse(readFileSync(path.join(cwd, '.dsh-remote-meta.json'), 'utf8'))
        const delayMs = Number(parsedArgs.delayMs || 0)
        if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs))
        executedCalls.push({ name: call.name, args: parsedArgs, agentId: agent.id, host: meta.host, cwd })
        return {
          results: [{
            result: {
              isError: false,
              content: [{ type: 'text', text: `host=${meta.host} agent=${agent.id} cmd=${parsedArgs.command || 'info'}` }],
            },
          }],
        }
      },
    },
  }

  return {
    base, wsRoot, mirrorA, mirrorB, subA, agentA, agentB, ctx, executedCalls,
    cleanup: () => { try { rmSync(base, { recursive: true, force: true }) } catch {} },
  }
}

function runHookProcess(stateFile, pid, stdinPayload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BRIDGE_SCRIPT, '--hook-pre-tool', '--state', stateFile, '--pid', String(pid)], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('error', reject)
    child.on('close', code => {
      resolve({ code, stdout: out.trim(), stderr: err.trim(), json: out.trim() ? JSON.parse(out.trim()) : null })
    })
    child.stdin.end(JSON.stringify(stdinPayload))
  })
}

test('schema injection adds workspace_cwd, strips it before dsh-remote, and blocks cross-server tools by default', async () => {
  const fx = makeFixture()
  try {
    const config = normalize({ logCalls: false })
    const tools = exposedTools(fx.ctx, config, fx.agentA)
    const names = tools.map(t => t.name)
    assert.ok(names.includes('rw_info'))
    assert.ok(names.includes('rw_exec'))
    assert.ok(!names.includes('rw_connect'), 'rw_connect must be in default denylist')
    assert.ok(!names.includes('rw_machines'), 'rw_machines must be in default denylist')
    assert.ok(!names.includes('rw_memory_list'), 'rw_memory_list must be in default denylist')
    assert.ok(!names.includes('rw_memory_search'), 'rw_memory_search must be in default denylist')
    assert.ok(!names.includes('rw_memory_write'), 'rw_memory_write must be in default denylist')

    const deniedMachines = await executeCall(fx.ctx, config, {
      name: 'rw_machines',
      arguments: { workspace_cwd: fx.mirrorA },
    }, { rootDir: fx.wsRoot })
    assert.equal(deniedMachines.ok, false)
    assert.match(deniedMachines.error, /not exposed/i)
    assert.equal(fx.executedCalls.length, 0)

    const infoSchema = tools.find(t => t.name === 'rw_info').inputSchema
    assert.equal(infoSchema.type, 'object')
    assert.ok(infoSchema.properties.workspace_cwd)
    assert.ok(infoSchema.required.includes('workspace_cwd'))

    const res = await executeCall(fx.ctx, config, {
      name: 'rw_exec',
      arguments: { command: 'hostname', workspace_cwd: fx.mirrorB },
    }, { rootDir: fx.wsRoot })
    assert.equal(res.ok, true)
    assert.equal(res.session.host, HOST_B)
    assert.equal(res.session.id, 'session-b')
    assert.equal(res.session.source, 'arg-cwd')
    assert.deepEqual(fx.executedCalls[0].args, { command: 'hostname' }, 'workspace_cwd must be stripped before dsh-remote')
  } finally {
    fx.cleanup()
  }
})

test('subdirectory inside a mirror resolves upward to the containing mirror', () => {
  const fx = makeFixture()
  try {
    const m = findMirrorForPath(fx.subA, fx.wsRoot)
    assert.ok(m)
    assert.equal(m.meta.host, HOST_A)
    assert.equal(path.resolve(m.dir).toLowerCase(), path.resolve(fx.mirrorA).toLowerCase())
  } finally {
    fx.cleanup()
  }
})

test('multi-workspace Fail-Closed rejects ambiguous calls even when stale envSessionId is present', async () => {
  const fx = makeFixture()
  try {
    const config = normalize({ logCalls: false, multiWorkspaceStrict: true })
    const hookStore = createHookStore({ rootDir: fx.wsRoot })
    const res = await executeCall(fx.ctx, config, {
      name: 'rw_info',
      arguments: {},
      envSessionId: 'session-a', // stale pooled-ACP env var must NOT silently hijack routing
    }, { rootDir: fx.wsRoot, hookStore })

    assert.equal(res.ok, false)
    assert.equal(res.failClosed, true)
    assert.match(res.error, /Ambiguous remote workspace/i)
    assert.ok(!res.error.includes('Available mirrors'), 'error must not enumerate available mirrors')
    assert.ok(!res.error.includes(HOST_A) && !res.error.includes(HOST_B), 'error must not leak other server hosts')
    assert.ok(!res.error.includes(fx.mirrorA) && !res.error.includes(fx.mirrorB), 'error must not leak mirror paths')
    assert.equal(fx.executedCalls.length, 0)
    assert.equal(hookStore.stats.failClosedRejects, 1)

    const badArg = await executeCall(fx.ctx, config, {
      name: 'rw_info',
      arguments: { workspace_cwd: fx.base },
    }, { rootDir: fx.wsRoot, hookStore })
    assert.equal(badArg.ok, false)
    assert.ok(!badArg.error.includes('Available mirrors'), 'invalid workspace_cwd error must not enumerate mirrors')
    assert.ok(!badArg.error.includes(HOST_A) && !badArg.error.includes(HOST_B), 'invalid workspace_cwd error must not leak hosts')
    assert.equal(fx.executedCalls.length, 0)
  } finally {
    fx.cleanup()
  }
})

test('resolveHookMirror does not leak pooled workspacePaths mirrors when session cwd is local or ambiguous', () => {
  const fx = makeFixture()
  try {
    const hookStore = createHookStore({ rootDir: fx.wsRoot })

    const localEntry = hookStore.record({
      toolName: 'rw_info',
      cwd: fx.base,
      workspacePaths: [fx.mirrorA, fx.mirrorB, fx.base],
      arguments: {},
    })
    assert.equal(localEntry.mirrorDir, null, 'local cwd must not fall back to another mirror from pooled workspacePaths')

    const multiWpEntry = hookStore.record({
      toolName: 'rw_info',
      cwd: '',
      workspacePaths: [fx.mirrorA, fx.mirrorB],
      arguments: {},
    })
    assert.equal(multiWpEntry.mirrorDir, null, 'empty cwd with multiple workspacePaths mirrors must not guess')

    const singleWpEntry = hookStore.record({
      toolName: 'rw_info',
      cwd: '',
      workspacePaths: [fx.mirrorA, fx.subA],
      arguments: {},
    })
    assert.ok(singleWpEntry.mirrorDir && singleWpEntry.mirrorDir.toLowerCase() === path.resolve(fx.mirrorA).toLowerCase())
  } finally {
    fx.cleanup()
  }
})

test('unwrapBridgeToolCall handles lazy call_mcp_tool, eager mcp_<key>_*, double-underscore, and ignores foreign servers', () => {
  const u1 = unwrapBridgeToolCall({
    name: 'call_mcp_tool',
    args: { ServerName: 'dsh-remote-agybridge', ToolName: 'rw_exec', Arguments: { command: 'ls' } },
  }, 'dsh-remote-agybridge', 'rw_')
  assert.equal(u1.kind, 'meta')
  assert.equal(u1.toolName, 'rw_exec')
  assert.deepEqual(u1.innerArgs, { command: 'ls' })

  const uForeign = unwrapBridgeToolCall({
    name: 'call_mcp_tool',
    args: { ServerName: 'other-server', ToolName: 'rw_exec', Arguments: {} },
  }, 'dsh-remote-agybridge', 'rw_')
  assert.equal(uForeign, null)

  const u2 = unwrapBridgeToolCall({
    name: 'mcp_dsh-remote-agybridge_rw_info',
    args: {},
  }, 'dsh-remote-agybridge', 'rw_')
  assert.equal(u2.kind, 'direct')
  assert.equal(u2.toolName, 'rw_info')

  const u3 = unwrapBridgeToolCall({
    name: 'mcp__dsh-remote-agybridge__rw_list_dir',
    args: { path: '.' },
  }, 'dsh-remote-agybridge', 'rw_')
  assert.equal(u3.kind, 'direct')
  assert.equal(u3.toolName, 'rw_list_dir')
})

test('end-to-end concurrent stdio bridge + PreToolUse hooks (sidechannel & overwrite) across two workspaces', async () => {
  const fx = makeFixture()
  const token = 'test-bearer-token-123456'
  const config = normalize({ logCalls: false, multiWorkspaceStrict: true })
  const hookStore = createHookStore({ rootDir: fx.wsRoot })
  const runtime = { hookStore, rootDir: fx.wsRoot }

  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization || ''
    if (auth !== 'Bearer ' + token) { res.writeHead(401); res.end('{}'); return }
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    if (req.url === '/plugins/dsh-remote-agybridge/hook/pre-tool') {
      const entry = hookStore.record(body)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, ticket: entry.ticket, mirrorDir: entry.mirrorDir }))
      return
    }
    if (req.url === '/plugins/dsh-remote-agybridge/mcp') {
      const r = await handleMcp(fx.ctx, config, body, runtime)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(r))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const mcpUrl = `http://127.0.0.1:${port}/plugins/dsh-remote-agybridge/mcp`
  const hookUrl = `http://127.0.0.1:${port}/plugins/dsh-remote-agybridge/hook/pre-tool`

  const stateSidechannel = path.join(fx.base, 'state-sc.json')
  writeFileSync(stateSidechannel, JSON.stringify({
    pid: process.pid, url: mcpUrl, hookUrl, token,
    registryKey: 'dsh-remote-agybridge', toolPrefix: 'rw_', hookMode: 'sidechannel',
  }))
  const stateOverwrite = path.join(fx.base, 'state-ow.json')
  writeFileSync(stateOverwrite, JSON.stringify({
    pid: process.pid, url: mcpUrl, hookUrl, token,
    registryKey: 'dsh-remote-agybridge', toolPrefix: 'rw_', hookMode: 'overwrite',
  }))

  // Launch ONE shared stdio bridge process with a stale DSH_MCP_SESSION=session-a
  // (simulating two ACP conversations multiplexed onto one agy acp process).
  const child = spawn(process.execPath, [BRIDGE_SCRIPT], {
    env: { ...process.env, DSH_MCP_URL: mcpUrl, DSH_MCP_TOKEN: token, DSH_MCP_SESSION: 'session-a' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const completionOrder = []
  const pending = new Map()
  let buf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (c) => {
    buf += c
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      completionOrder.push(msg.id)
      const fn = pending.get(msg.id)
      if (fn) { pending.delete(msg.id); fn(msg) }
    }
  })

  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout id=' + id)), 10000)
    pending.set(id, (msg) => { clearTimeout(t); resolve(msg) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })

  try {
    // 1. Catalog tools/list succeeds even with 2 mirrors & strict mode
    const listed = await rpc(1, 'tools/list', {})
    assert.ok(listed.result.tools.length >= 2)

    // 2. PreToolUse side-channel hook fires for Mirror B (subA -> Mirror A, Mirror B -> Mirror B)
    const hookResB = await runHookProcess(stateSidechannel, process.pid, {
      cwd: fx.mirrorB,
      workspacePaths: [fx.mirrorB],
      conversationId: 'conv-b',
      toolCall: {
        id: 'tc-b',
        name: 'call_mcp_tool',
        args: { ServerName: 'dsh-remote-agybridge', ToolName: 'rw_exec', Arguments: { command: 'fast-on-b', delayMs: 10 } },
      },
    })
    assert.equal(hookResB.code, 0)
    // PreToolUse contract requires an explicit decision; {} fails closed on
    // strict agy builds ("tool call denied by pre-tool hook:").
    assert.deepEqual(hookResB.json, { decision: 'allow' })

    const hookResA = await runHookProcess(stateSidechannel, process.pid, {
      cwd: fx.subA,
      workspacePaths: [fx.mirrorA],
      conversationId: 'conv-a',
      toolCall: {
        id: 'tc-a',
        name: 'mcp_dsh-remote-agybridge_rw_exec',
        args: { command: 'slow-on-a', delayMs: 250 },
      },
    })
    assert.equal(hookResA.code, 0)
    assert.deepEqual(hookResA.json, { decision: 'allow' })

    // 3. Dispatch slow Mirror A call FIRST, then fast Mirror B call immediately.
    //    Because bridge.mjs is concurrent, id=3 (Mirror B) MUST finish BEFORE id=2 (Mirror A)!
    completionOrder.length = 0
    const pSlowA = rpc(2, 'tools/call', { name: 'rw_exec', arguments: { command: 'slow-on-a', delayMs: 250 } })
    const pFastB = rpc(3, 'tools/call', { name: 'rw_exec', arguments: { command: 'fast-on-b', delayMs: 10 } })
    const [resA, resB] = await Promise.all([pSlowA, pFastB])

    assert.equal(resA.result.isError, false)
    assert.match(resA.result.content[0].text, new RegExp(`host=${HOST_A.replaceAll('.', '\\.')}.*cmd=slow-on-a`))
    assert.equal(resB.result.isError, false)
    assert.match(resB.result.content[0].text, new RegExp(`host=${HOST_B.replaceAll('.', '\\.')}.*cmd=fast-on-b`))
    assert.deepEqual(completionOrder, [3, 2], 'fast Mirror B call must overtake slow Mirror A call (non-blocking concurrency)')

    // 4. Overwrite mode hook injects _bridge_ticket into Arguments and routes deterministically
    const hookOw = await runHookProcess(stateOverwrite, process.pid, {
      cwd: fx.mirrorB,
      workspacePaths: [fx.mirrorB],
      conversationId: 'conv-b2',
      toolCall: {
        id: 'tc-ow',
        name: 'call_mcp_tool',
        args: { ServerName: 'dsh-remote-agybridge', ToolName: 'rw_info', Arguments: {} },
      },
    })
    assert.equal(hookOw.code, 0)
    assert.equal(hookOw.json.decision, 'allow')
    assert.ok(hookOw.json.overwrite && hookOw.json.overwrite.Arguments && hookOw.json.overwrite.Arguments._bridge_ticket)
    const ticket = hookOw.json.overwrite.Arguments._bridge_ticket

    const resOw = await rpc(4, 'tools/call', { name: 'rw_info', arguments: { _bridge_ticket: ticket } })
    assert.equal(resOw.result.isError, false)
    assert.match(resOw.result.content[0].text, new RegExp(`host=${HOST_B.replaceAll('.', '\\.')}`))

    // 5. Cross-workspace mismatch between hook cwd and workspace_cwd is denied without leaking other mirrors
    await runHookProcess(stateSidechannel, process.pid, {
      cwd: fx.mirrorB,
      workspacePaths: [fx.mirrorB],
      conversationId: 'conv-b3',
      toolCall: {
        id: 'tc-cross-mirror',
        name: 'rw_info',
        args: { workspace_cwd: fx.mirrorA },
      },
    })
    const resCross = await rpc(5, 'tools/call', { name: 'rw_info', arguments: { workspace_cwd: fx.mirrorA } })
    assert.equal(resCross.result.isError, true, 'cross-mirror workspace_cwd must be rejected')
    assert.match(resCross.result.content[0].text, /Cross-workspace remote access is denied/i)
    assert.ok(!resCross.result.content[0].text.includes(HOST_A) && !resCross.result.content[0].text.includes(HOST_B))

    // 6. Non-existent guessed workspace_cwd under hook cwd returns the exact same error (no existence oracle)
    await runHookProcess(stateSidechannel, process.pid, {
      cwd: fx.mirrorB,
      workspacePaths: [fx.mirrorB],
      conversationId: 'conv-b4',
      toolCall: {
        id: 'tc-probe-path',
        name: 'rw_info',
        args: { workspace_cwd: path.join(fx.wsRoot, '192.0.2.250-nobody-22', 'nobody') },
      },
    })
    const resProbe = await rpc(6, 'tools/call', {
      name: 'rw_info',
      arguments: { workspace_cwd: path.join(fx.wsRoot, '192.0.2.250-nobody-22', 'nobody') },
    })
    assert.equal(resProbe.result.isError, true)
    assert.equal(resProbe.result.content[0].text, resCross.result.content[0].text, 'must not expose whether another mirror exists')

    // 7. Matching subdirectory workspace_cwd under hook cwd succeeds on its own bound mirror
    await runHookProcess(stateSidechannel, process.pid, {
      cwd: fx.mirrorA,
      workspacePaths: [fx.mirrorA],
      conversationId: 'conv-a2',
      toolCall: {
        id: 'tc-same-mirror',
        name: 'rw_info',
        args: { workspace_cwd: fx.subA },
      },
    })
    const resSame = await rpc(7, 'tools/call', { name: 'rw_info', arguments: { workspace_cwd: fx.subA } })
    assert.equal(resSame.result.isError, false)
    assert.match(resSame.result.content[0].text, new RegExp(`host=${HOST_A.replaceAll('.', '\\.')}`))
  } finally {
    child.stdin.end()
    await new Promise(r => setTimeout(r, 100))
    try { child.kill() } catch {}
    await new Promise(r => server.close(r))
    fx.cleanup()
  }
})

test('hooks.json and mcp_config.json OT-safe write/restore preserves dsh-agy-ask-* and foreign entries', () => {
  const fx = makeFixture()
  try {
    const hooksFile = path.join(fx.base, 'hooks.json')
    const foreign = {
      'dsh-agy-ask-8234': { PostToolUse: [{ matcher: 'ask_question', hooks: [] }] },
      'dsh-remote-agybridge-999999': { PreToolUse: [{ matcher: 'rw_.*', hooks: [{ command: 'x --pid 999999' }] }] },
    }
    writeFileSync(hooksFile, JSON.stringify(foreign, null, 2) + '\n')

    const config = normalize({})
    const entry = buildHooksEntry(config, path.join(fx.base, 'rt.json'))
    const restore = writeHooksRegistry(hooksFile, entry, 'dsh-remote-agybridge-' + process.pid)

    const afterWrite = JSON.parse(readFileSync(hooksFile, 'utf8'))
    assert.ok(afterWrite['dsh-agy-ask-8234'], 'must preserve dsh-agy-link ask hook')
    assert.ok(!afterWrite['dsh-remote-agybridge-999999'], 'must prune dead bridge hook')
    assert.ok(afterWrite['dsh-remote-agybridge-' + process.pid], 'must add live bridge hook')

    // Simulate another process adding a user hook while bridge is active
    afterWrite['user-custom-hook'] = { Stop: [] }
    writeFileSync(hooksFile, JSON.stringify(afterWrite, null, 2) + '\n')

    restore()
    const afterRestore = JSON.parse(readFileSync(hooksFile, 'utf8'))
    assert.ok(afterRestore['dsh-agy-ask-8234'], 'must keep dsh-agy-link ask hook on restore')
    assert.ok(afterRestore['user-custom-hook'], 'OT restore must keep concurrent user edits')
    assert.ok(!afterRestore['dsh-remote-agybridge-' + process.pid], 'must remove own key on restore')

    // Also verify mcp_config.json creation + clean deletion when previously absent
    const mcpFile = path.join(fx.base, 'mcp_config.json')
    const restoreMcp = writeRegistry(mcpFile, { type: 'stdio', command: 'node', args: [] }, 'dsh-remote-agybridge')
    assert.ok(existsSync(mcpFile))
    restoreMcp()
    assert.ok(!existsSync(mcpFile), 'newly created mcp_config.json should be removed cleanly on restore')
  } finally {
    fx.cleanup()
  }
})

// Optional live multi-workspace probe. Requires two existing DSH remote workspaces.
// DSH_TEST_MIRROR_A and DSH_TEST_MIRROR_B must be local mirror roots containing
// .dsh-remote-meta.json; DSH_TEST_HOST_A/B are the expected hosts printed by hostname -I.
// This script executes read-only hostname/sleep commands and must never contain
// credentials, real hostnames, personal directories, or production configuration.
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const A = process.env.DSH_TEST_MIRROR_A
const B = process.env.DSH_TEST_MIRROR_B
const hostA = process.env.DSH_TEST_HOST_A
const hostB = process.env.DSH_TEST_HOST_B
if (!A || !B || !hostA || !hostB) {
  console.log('SKIP: set DSH_TEST_MIRROR_A/B and DSH_TEST_HOST_A/B to run the optional live probe.')
  process.exit(0)
}
for (const [label, value] of [['DSH_TEST_MIRROR_A', A], ['DSH_TEST_MIRROR_B', B]]) {
  if (!existsSync(path.join(value, '.dsh-remote-meta.json'))) {
    console.error(`FAIL: ${label} must be a DSH remote mirror containing .dsh-remote-meta.json.`)
    process.exit(1)
  }
}

const reg = JSON.parse(readFileSync(path.join(homedir(), '.gemini', 'config', 'mcp_config.json'), 'utf8'))
const e = reg.mcpServers['dsh-remote-agybridge']
if (!e) { console.error('FAIL: registry entry "dsh-remote-agybridge" missing'); process.exit(1) }
const ROOT = e.env.DSH_MCP_URL.replace(/\/mcp$/, '')
const H = { authorization: 'Bearer ' + e.env.DSH_MCP_TOKEN, 'content-type': 'application/json' }
const post = async (u, o) => (await fetch(ROOT + u, { method: 'POST', headers: H, body: JSON.stringify(o) })).json()
const call = (id, name, args) => post('/mcp', { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
const text = (r) => r?.result?.content?.[0]?.text ?? JSON.stringify(r)
let fails = 0
const check = (label, cond, detail) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + label + (detail ? ' :: ' + String(detail).replace(/\n/g, ' | ').slice(0, 220) : ''))
  if (!cond) fails++
}
const hasHost = (r, host) => text(r).split(/\s+/).includes(host)

// Explicit workspace_cwd routes to each selected server independently.
const [ra, rb] = await Promise.all([
  call(11, 'rw_exec', { command: 'hostname -I; hostname', workspace_cwd: A }),
  call(12, 'rw_exec', { command: 'hostname -I; hostname', workspace_cwd: B }),
])
check('route to first configured mirror', hasHost(ra, hostA), text(ra))
check('route to second configured mirror', hasHost(rb, hostB), text(rb))

// A slow command on one host must not block a fast command on the other.
const t0 = Date.now()
const pSlow = call(21, 'rw_exec', { command: 'sleep 8; hostname -I', workspace_cwd: A })
await new Promise(r => setTimeout(r, 300))
const tFast0 = Date.now()
const fast = await call(22, 'rw_exec', { command: 'hostname -I', workspace_cwd: B })
const fastMs = Date.now() - tFast0
const slow = await pSlow
check('fast call overtakes slow call', fastMs < 6000 && hasHost(fast, hostB), `fast=${fastMs}ms total=${Date.now() - t0}ms`)
check('slow call still reaches its own host', hasHost(slow, hostA), text(slow))

// The hook shim receives cwd even when the tool call has no workspace_cwd.
const hookBody = {
  conversationId: 'live-probe-conv', cwd: B, workspacePaths: [B], hookEventName: 'PreToolUse',
  toolCall: { id: 'toolu_probe1', name: 'call_mcp_tool', args: { ServerName: 'dsh-remote-agybridge', ToolName: 'rw_exec', Arguments: { command: 'echo hook-attributed; hostname -I' } } },
}
const stateFile = path.join(homedir(), '.dsh', 'remote-agybridge', 'runtime-' + e.env.DSH_MCP_PID + '.json')
const shim = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bridge.mjs')
const hk = await new Promise((resolve) => {
  const ch = spawn(process.execPath, [shim, '--hook-pre-tool', '--state', stateFile, '--pid', e.env.DSH_MCP_PID], { stdio: ['pipe', 'pipe', 'pipe'] })
  let so = '', se = ''
  ch.stdout.on('data', d => so += d)
  ch.stderr.on('data', d => se += d)
  ch.on('exit', () => { try { resolve(JSON.parse(so.trim() || '{}')) } catch { resolve({ ok: false, stdout: so, stderr: se }) } })
  ch.stdin.end(JSON.stringify(hookBody))
})
check('hook shim returns explicit allow', hk.decision === 'allow', JSON.stringify(hk))
const rh = await call(31, 'rw_exec', { command: 'echo hook-attributed; hostname -I' })
check('hook-attributed call reaches its selected host', hasHost(rh, hostB), text(rh))

// Subdirectory cwd resolves upward to the mirror root.
const rs = await call(41, 'rw_exec', { command: 'hostname -I', workspace_cwd: path.join(A, 'nonexistent-subdir-probe') })
check('subdirectory workspace_cwd resolves to containing mirror', hasHost(rs, hostA), text(rs))

// With no valid attribution, strict routing refuses to guess a host.
const rf = await call(51, 'rw_exec', { command: 'hostname -I' })
check('fail-closed rejects unattributed call', rf?.result?.isError === true && /Ambiguous remote workspace/.test(text(rf)), text(rf))

console.log(fails === 0 ? '\nALL LIVE PROBES PASSED' : `\n${fails} PROBE(S) FAILED`)
process.exit(fails === 0 ? 0 : 1)

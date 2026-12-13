// Live stdio shim probe for dsh-remote-agybridge.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const shim = path.join(here, '..', 'bridge.mjs')
const reg = JSON.parse(readFileSync(path.join(homedir(), '.gemini', 'config', 'mcp_config.json'), 'utf8'))
const entry = reg.mcpServers['dsh-remote-agybridge']
if (!entry) { console.error('FAIL: no registry entry for dsh-remote-agybridge'); process.exit(1) }

const ROOT = entry.env.DSH_MCP_URL.replace(/\/mcp$/, '')
const st = await (await fetch(ROOT + '/status', { headers: { authorization: 'Bearer ' + entry.env.DSH_MCP_TOKEN } })).json()
const mirrorDir = (st.mirror && st.mirror.dir) || ''

const child = spawn(entry.command, [shim], {
  env: { ...process.env, ...entry.env },
  stdio: ['pipe', 'pipe', 'pipe'],
})
let out = ''
const pending = new Map()
child.stdout.setEncoding('utf8')
child.stdout.on('data', (c) => {
  out += c
  let i
  while ((i = out.indexOf('\n')) >= 0) {
    const line = out.slice(0, i).trim(); out = out.slice(i + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { console.error('BAD LINE: ' + line.slice(0, 200)); continue }
    if (Array.isArray(msg)) {
      const fn = pending.get('__batch__')
      if (fn) { pending.delete('__batch__'); fn(msg) }
      continue
    }
    const r = pending.get(msg.id)
    if (r) { pending.delete(msg.id); r(msg) }
  }
})
child.stderr.setEncoding('utf8')
child.stderr.on('data', (c) => process.stderr.write('[shim stderr] ' + c))

let seq = 0
function rpc(method, params, timeoutMs = 120000) {
  const id = ++seq
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('timeout on ' + method)) }, timeoutMs)
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
}
function notify(method, params) { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n') }
const brief = (m) => {
  if (m.error) return 'ERROR ' + JSON.stringify(m.error)
  const r = m.result || {}
  if (r.tools) return 'tools=' + r.tools.length + ' :: ' + r.tools.slice(0, 6).map(t => t.name).join(',') + '...'
  if (r.content) return 'isError=' + !!r.isError + ' text=' + JSON.stringify((r.content.find(c => c.type === 'text') || {}).text || '').slice(0, 420)
  return JSON.stringify(r).slice(0, 300)
}

try {
  console.log('initialize      -> ' + brief(await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '0' } })))
  notify('notifications/initialized', {})
  console.log('ping            -> ' + brief(await rpc('ping', {})))
  console.log('tools/list      -> ' + brief(await rpc('tools/list', {})))
  const baseArgs = mirrorDir ? { workspace_cwd: mirrorDir } : {}
  console.log('call rw_info    -> ' + brief(await rpc('tools/call', { name: 'rw_info', arguments: baseArgs })))
  console.log('call rw_exec    -> ' + brief(await rpc('tools/call', { name: 'rw_exec', arguments: { ...baseArgs, command: 'hostname; pwd; whoami' } })))
  console.log('call denied     -> ' + brief(await rpc('tools/call', { name: 'rw_connect', arguments: baseArgs })))
  console.log('unknown method  -> ' + brief(await rpc('bogus/method', {})))
  console.log('\nPASS: stdio shim round-trips through dsh-remote-agybridge')
} catch (err) {
  console.error('\nFAIL: ' + err.message)
  process.exitCode = 1
} finally {
  child.stdin.end()
  setTimeout(() => { try { child.kill() } catch {} }, 500)
}

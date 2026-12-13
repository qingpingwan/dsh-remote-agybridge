// Failure-path live probe for dsh-remote-agybridge.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const reg = JSON.parse(readFileSync(path.join(homedir(), '.gemini', 'config', 'mcp_config.json'), 'utf8'))
const e = reg.mcpServers['dsh-remote-agybridge']
if (!e) { console.error('FAIL: registry entry "dsh-remote-agybridge" missing'); process.exit(1) }
const ROOT = e.env.DSH_MCP_URL.replace(/\/mcp$/, '')
const H = { authorization: 'Bearer ' + e.env.DSH_MCP_TOKEN, 'content-type': 'application/json' }
const p = async (u, o) => { const r = await fetch(ROOT + u, o); const t = await r.text(); return r.status + ' ' + t.slice(0, 300) }

let mirrorDir = ''
try { const s = await (await fetch(ROOT + '/status', { headers: H })).json(); mirrorDir = (s.mirror && s.mirror.dir) || '' } catch {}

console.log('bad token        -> ' + await p('/status', { headers: { authorization: 'Bearer nope' } }))
console.log('invalid json     -> ' + await p('/call', { method: 'POST', headers: H, body: '{oops' }))
console.log('unknown tool     -> ' + await p('/call', { method: 'POST', headers: H, body: JSON.stringify({ name: 'rw_nope', arguments: mirrorDir ? { workspace_cwd: mirrorDir } : {} }) }))
console.log('denied rw_connect-> ' + await p('/call', { method: 'POST', headers: H, body: JSON.stringify({ name: 'rw_connect', arguments: mirrorDir ? { workspace_cwd: mirrorDir } : {} }) }))
console.log('fail-closed      -> ' + await p('/call', { method: 'POST', headers: H, body: JSON.stringify({ name: 'rw_info', arguments: {} }) }))
console.log('GET on /call     -> ' + await p('/call', { headers: H }))
console.log('mcp notification -> ' + await p('/mcp', { method: 'POST', headers: H, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) }))

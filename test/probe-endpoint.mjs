// End-to-end live probe of dsh-remote-agybridge HTTP/MCP endpoint.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const reg = JSON.parse(readFileSync(path.join(homedir(), '.gemini', 'config', 'mcp_config.json'), 'utf8'))
const entry = reg.mcpServers['dsh-remote-agybridge']
if (!entry) { console.error('FAIL: registry entry "dsh-remote-agybridge" missing'); process.exit(1) }
const URL_MCP = entry.env.DSH_MCP_URL
const TOKEN = entry.env.DSH_MCP_TOKEN
const ROOT = URL_MCP.replace(/\/mcp$/, '')
const H = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' }

async function get(p) { const r = await fetch(ROOT + p, { headers: H }); return { status: r.status, body: await r.json() } }
async function post(p, obj) { const r = await fetch(ROOT + p, { method: 'POST', headers: H, body: JSON.stringify(obj) }); return { status: r.status, body: await r.json() } }
const show = (label, v) => console.log('\n=== ' + label + ' ===\n' + JSON.stringify(v, null, 2).slice(0, 2600))

const unauth = await fetch(ROOT + '/status')
console.log('unauthenticated /status -> HTTP ' + unauth.status + ' (expect 401)')

const st = await get('/status')
show('GET /status', st)
const mirrorDir = (st.body.mirror && st.body.mirror.dir) || ''

show('MCP initialize', await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '0' } } }))
const list = await post('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
console.log('\n=== MCP tools/list ===\ncount=' + (list.body.result?.tools?.length ?? 0))
console.log((list.body.result?.tools || []).map(t => t.name).join(', '))
show('MCP tools/call rw_info (with workspace_cwd)', await post('/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'rw_info', arguments: mirrorDir ? { workspace_cwd: mirrorDir } : {} } }))
show('denied tool rw_connect', await post('/mcp', { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'rw_connect', arguments: mirrorDir ? { workspace_cwd: mirrorDir } : {} } }))
show('unknown method', await post('/mcp', { jsonrpc: '2.0', id: 5, method: 'nope' }))

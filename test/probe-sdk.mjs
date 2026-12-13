// Verify dsh-remote-agybridge against the official MCP client SDK over streamable HTTP.
import { createRequire } from 'node:module'
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { execSync } from 'node:child_process'

function findMcpClient() {
  const candidates = []
  try {
    const root = execSync('npm root -g', { encoding: 'utf8' }).trim()
    candidates.push(path.join(root, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-mcp-client', 'lib', 'index.js'))
    candidates.push(path.join(root, '@deepseek-ai', 'dsh-mcp-client', 'lib', 'index.js'))
  } catch {}
  const home = homedir()
  for (const base of [
    path.join(home, 'AppData', 'Roaming', 'npm', 'node_modules'),
    path.join(home, '.npm-global', 'lib', 'node_modules'),
    '/usr/local/lib/node_modules',
    '/usr/lib/node_modules',
  ]) {
    candidates.push(path.join(base, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-mcp-client', 'lib', 'index.js'))
    candidates.push(path.join(base, '@deepseek-ai', 'dsh-mcp-client', 'lib', 'index.js'))
  }
  if (process.env.DSH_MCP_CLIENT_PATH) candidates.unshift(process.env.DSH_MCP_CLIENT_PATH)
  return candidates.find(c => existsSync(c))
}

const anchor = findMcpClient()
if (!anchor) { console.error('SKIP: @deepseek-ai/dsh-mcp-client not found'); process.exit(0) }
const require = createRequire(anchor)
const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client')

const reg = JSON.parse(readFileSync(path.join(homedir(), '.gemini', 'config', 'mcp_config.json'), 'utf8'))
const e = reg.mcpServers['dsh-remote-agybridge']
if (!e) { console.error('FAIL: registry entry "dsh-remote-agybridge" missing'); process.exit(1) }
const url = e.env.DSH_MCP_URL
const token = e.env.DSH_MCP_TOKEN
const root = url.replace(/\/mcp$/, '')
const st = await (await fetch(root + '/status', { headers: { authorization: 'Bearer ' + token } })).json()
const mirrorDir = (st.mirror && st.mirror.dir) || ''

const transport = new StreamableHTTPClientTransport(new URL(url), {
  requestInit: { headers: { authorization: 'Bearer ' + token } },
})
const client = new Client({ name: 'agybridge-sdk-probe', version: '0.0.0' })
try {
  await client.connect(transport)
  console.log('connected; server = ' + JSON.stringify(client.getServerVersion?.() ?? {}))
  const tools = await client.listTools()
  console.log('listTools -> ' + tools.tools.length + ' tools: ' + tools.tools.slice(0, 5).map(t => t.name).join(', ') + ' ...')
  const r = await client.callTool({ name: 'rw_exec', arguments: { ...(mirrorDir ? { workspace_cwd: mirrorDir } : {}), command: 'hostname; pwd' } })
  console.log('callTool rw_exec -> isError=' + !!r.isError + ' text=' + JSON.stringify((r.content.find(c => c.type === 'text') || {}).text))
  console.log('\nPASS: official MCP SDK speaks to dsh-remote-agybridge over streamable HTTP')
} catch (err) {
  console.error('FAIL: ' + (err && err.stack || err))
  process.exitCode = 1
} finally {
  try { await client.close() } catch {}
}

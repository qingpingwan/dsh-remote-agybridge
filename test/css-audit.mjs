import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const f = join(here, '..', 'client.js')
const t = readFileSync(f, 'utf8')
const s = t.indexOf('const CSS = `') + 'const CSS = `'.length
const e = t.indexOf('\n    `', s)
const css = t.slice(s, e)
const open = (css.match(/\{/g) || []).length
const close = (css.match(/\}/g) || []).length
console.log('rules braces', open, close, open === close ? 'balanced' : 'UNBALANCED')
const defined = new Set([...css.matchAll(/--rb-[a-z-]+(?=\s*:)/g)].map(m => m[0]))
const used = new Set([...css.matchAll(/var\((--rb-[a-z-]+)\)/g)].map(m => m[1]))
const missing = [...used].filter(u => !defined.has(u))
console.log('defined:', [...defined].sort().join(' '))
console.log('missing:', missing.length ? missing.join(' ') : 'none')
const unused = [...defined].filter(d => !used.has(d))
console.log('unused:', unused.length ? unused.join(' ') : 'none')
console.log('rules:', (css.match(/^\s{6}\./gm) || []).length)
if (open !== close || missing.length) process.exitCode = 1

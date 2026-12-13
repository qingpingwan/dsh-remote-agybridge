// Contrast audit for the settings page palette.
//   node test/contrast.mjs

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const css = readFileSync(join(here, '..', 'client.js'), 'utf8')

// Optional: point DSH_ROOT at a local installation to also resolve theme CSS variables.
const THEME_CSS = process.env.DSH_ROOT
  ? join(process.env.DSH_ROOT, 'node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles/design-platform.css')
  : ''
let themeCss = ''
try { themeCss = readFileSync(THEME_CSS, 'utf8') } catch { /* optional */ }

function resolveVar(expr) {
  const m = expr.match(/^var\(\s*(--[a-z0-9-]+)\s*(?:,\s*([^)]+))?\)$/i)
  if (!m) return expr
  const [, tokenName, fallback] = m
  if (themeCss) {
    const hit = themeCss.match(new RegExp('\\' + tokenName + ':\\s*(rgb\\([^)]+\\)|#[0-9a-f]{6})', 'i'))
    if (hit) {
      const v = hit[1]
      if (v.startsWith('#')) return v
      const [r, g, b] = v.match(/\d+/g).map(Number)
      return '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')
    }
  }
  return fallback ? fallback.trim() : expr
}

function token(name) {
  const m = css.match(new RegExp('--' + name + ':\\s*([^;]+);'))
  if (!m) throw new Error('token --' + name + ' not found')
  return resolveVar(m[1].trim())
}

const light = {
  ok: token('rb-ok'),
  warn: token('rb-warn'),
  bad: token('rb-bad'),
  okInk: token('rb-ok-ink'),
  warnInk: token('rb-warn-ink'),
  badInk: token('rb-bad-ink'),
  okDot: token('rb-ok-dot'),
  badDot: token('rb-bad-dot'),
  okRing: token('rb-ok-ring'),
  badRing: token('rb-bad-ring'),
  warnRing: token('rb-warn-ring'),
}

const darkBlock = css.match(/body\[data-ds-dark-theme\] \.rb-page\s*\{([\s\S]*?)\}/)
if (!darkBlock) throw new Error('dark theme override block missing')
const dark = {}
for (const m of darkBlock[1].matchAll(/--rb-([a-z-]+):\s*([^;]+);/g)) {
  const key = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase())
  dark[key] = resolveVar(m[2].trim())
}

const parse = (hex) => {
  const n = (hex.startsWith('#') ? hex.slice(1) : hex).trim()
  if (!/^[0-9a-f]{6}$/i.test(n)) throw new Error('not a 6-digit hex: ' + hex)
  return [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16))
}
const mix = (fg, alpha, bg) => {
  const f = parse(fg)
  const b = parse(bg)
  return '#' + f.map((v, i) => Math.round(v * alpha + b[i] * (1 - alpha)).toString(16).padStart(2, '0')).join('')
}
const luminance = (hex) => {
  const a = parse(hex).map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]
}
const ratio = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)]
  const [hi, lo] = x > y ? [x, y] : [y, x]
  return (hi + 0.05) / (lo + 0.05)
}

const surfaces = {
  light: { base: '#ffffff', label: '#1f2329', secondary: '#646a73' },
  dark: { base: '#232324', label: '#f5f6f7', secondary: '#a6adb8' },
}

const rows = []
const push = (theme, what, fg, bg, min) => {
  const r = ratio(fg, bg)
  rows.push({ theme, what, fg, bg, ratio: Math.round(r * 100) / 100, min, pass: r >= min })
}

for (const [name, p] of Object.entries({ light, dark: { ...light, ...dark } })) {
  const s = surfaces[name]
  const onOk = mix(p.ok, 0.15, s.base)
  const onWarn = mix(p.warn, 0.15, s.base)
  const onBad = mix(p.bad, 0.15, s.base)

  push(name, 'badge text on ok tint', s.label, onOk, 4.5)
  push(name, 'badge text on bad tint', s.label, onBad, 4.5)
  push(name, 'tag text on warn tint', s.label, onWarn, 4.5)
  push(name, 'detail text on card', s.secondary, s.base, 4.5)
  push(name, 'ok glyph on ok ink', '#ffffff', p.okInk, 4.5)
  push(name, 'warn glyph on warn ink', '#ffffff', p.warnInk, 4.5)
  push(name, 'bad glyph on bad ink', '#ffffff', p.badInk, 4.5)
  push(name, 'ok dot on ok tint', p.okDot, onOk, 3)
  push(name, 'bad dot on bad tint', p.badDot, onBad, 3)
  push(name, 'ok ring on ok tint', p.okRing, onOk, 3)
  push(name, 'bad ring on bad tint', p.badRing, onBad, 3)
  push(name, 'warn ring on warn tint', p.warnRing, onWarn, 3)
}

const pad = (s, n) => String(s).padEnd(n)
console.log(pad('theme', 6) + pad('element', 25) + pad('fg', 9) + pad('bg', 9) + pad('ratio', 7) + 'min')
for (const r of rows) {
  console.log(pad(r.theme, 6) + pad(r.what, 25) + pad(r.fg, 9) + pad(r.bg, 9) + pad(r.ratio, 7) + r.min + (r.pass ? '' : '   FAIL'))
}
const failed = rows.filter((r) => !r.pass)
console.log('\n' + rows.length + ' checks, ' + failed.length + ' failed')
if (failed.length) process.exitCode = 1

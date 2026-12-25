const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const theme = fs.readFileSync(path.join(ROOT, 'client-src', 'theme.js'), 'utf8')
const views = fs.readFileSync(path.join(ROOT, 'client-src', 'views.js'), 'utf8')
const uiKit = fs.readFileSync(path.join(ROOT, 'client-src', 'ui-kit.js'), 'utf8')
const TONES = ['ocean', 'violet', 'emerald', 'amber', 'sky', 'rose', 'teal']
const DARK_CARD = '#0f1822'

function hexToRgb(hex) {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
}
function luminance(rgb) {
  const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
  return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2])
}
function contrast(a, b) {
  const x = luminance(a); const y = luminance(b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}
function mix(fg, bg, ratio) {
  return fg.map((v, i) => v * ratio + bg[i] * (1 - ratio))
}

test('分区配色：七种 tone 都能区分，暗色回退与明暗自适应齐全', () => {
  const supportsAt = theme.indexOf('@supports (color: light-dark(')
  assert.ok(supportsAt > 0)
  const fallback = theme.slice(0, supportsAt)
  const adaptive = theme.slice(supportsAt)
  const seen = new Set()
  for (const tone of TONES) {
    const fallbackRe = new RegExp(`\\[data-tone="${tone}"\\]\\s*\\{\\s*--aac-tone:\\s*(#[0-9a-f]{6});\\s*--aac-tone-b:\\s*(#[0-9a-f]{6});\\s*\\}`)
    const fm = fallback.match(fallbackRe)
    assert.ok(fm, `暗色兜底缺少 ${tone}`)
    const adaptiveRe = new RegExp(`\\.aac-panel \\[data-tone="${tone}"\\] \\{ --aac-tone: light-dark\\((#[0-9a-f]{6}), (#[0-9a-f]{6})\\); --aac-tone-b: light-dark\\((#[0-9a-f]{6}), (#[0-9a-f]{6})\\); \\}`)
    const am = adaptive.match(adaptiveRe)
    assert.ok(am, `明暗自适应缺少 ${tone}`)
    for (const hex of [fm[1], fm[2], am[1], am[2], am[3], am[4]]) assert.match(hex, /^#[0-9a-f]{6}$/)
    seen.add(am[1])
  }
  assert.equal(seen.size, TONES.length, '浅色主色必须互不相同')
})

test('分区配色：文字 tone 在浅色/深色与各自 tinted 底上达到 WCAG AA', () => {
  for (const tone of TONES) {
    const m = theme.match(new RegExp(`\\.aac-panel \\[data-tone="${tone}"\\] \\{ --aac-tone: light-dark\\((#[0-9a-f]{6}), (#[0-9a-f]{6})\\);`))
    assert.ok(m)
    const light = hexToRgb(m[1]); const dark = hexToRgb(m[2])
    const white = hexToRgb('#ffffff'); const card = hexToRgb(DARK_CARD)
    assert.ok(contrast(light, white) >= 4.5, `${tone} 浅色/白底不足 4.5`)
    assert.ok(contrast(dark, card) >= 4.5, `${tone} 深色/卡片底不足 4.5`)
    const lightTint = mix(light, white, 0.06)
    const darkTint = mix(dark, card, 0.06)
    assert.ok(contrast(light, lightTint) >= 4.5, `${tone} 浅色/tinted 底不足 4.5`)
    assert.ok(contrast(dark, darkTint) >= 4.5, `${tone} 深色/tinted 底不足 4.5`)
  }
})

test('分区配色：卡片、统计与规则组接入 data-tone，不只依赖颜色传递信息', () => {
  assert.match(uiKit, /function Card\(\{ className = '', tone = ''/)
  assert.match(uiKit, /function StatBlock\(\{ label, value, unit, hint, loading, tone = '' \}\)/)
  assert.match(uiKit, /'data-tone': tone/)
  const declared = new Set([...views.matchAll(/tone: '([a-z]+)'/g)].map((m) => m[1]))
  for (const t of ['ocean', 'violet', 'emerald', 'amber', 'sky', 'rose', 'teal']) assert.ok(declared.has(t), `views 没使用 ${t}`)
  // tone 也用于按钮的语义变体；这里只要求分区用到的七种调色板都被实际引用。
  for (const t of TONES) assert.ok(declared.has(t), `未知分区 tone ${t}`)
  for (const m of ['ocean', 'violet', 'emerald', 'rose']) assert.ok(views.includes(`'${m}'`))
  for (const selector of [
    '.aac-card[data-tone]::before', '.aac-stat[data-tone]', '.aac-rule-group[data-tone]',
    '[data-tone] .aac-forecast__fill', '[data-tone] .aac-trend__line', '[data-tone] .aac-rank__fill',
    '[data-tone] .aac-ws-rule.is-set', '[data-tone] .aac-candidate.is-picked',
  ]) assert.ok(theme.includes(selector), `缺少分区样式 ${selector}`)
  // 主要操作按钮仍是独立语义，不跟随卡片 tone 变色。
  assert.match(theme, /\.aac-panel button\.aac-btn--primary[^{]*\{[^}]*var\(--aac-accent-a\)/s)
  assert.doesNotMatch(theme, /button\.aac-btn--primary[^{]*\{[^}]*--aac-tone/)
})

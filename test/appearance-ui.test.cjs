'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const read = (name) => fs.readFileSync(path.join(ROOT, 'client-src', name), 'utf8')
const views = read('views.js')
const uiKit = read('ui-kit.js')
const theme = read('theme.js')
const buildScript = fs.readFileSync(path.join(ROOT, 'scripts', 'build-client.cjs'), 'utf8')
const bundle = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')

test('外观三态：Hero 有可见文字、图标、aria-pressed 的跟随系统/白天/夜晚按钮', () => {
  assert.match(views, /const APPEARANCE_OPTIONS = \[[\s\S]*?value: 'system', label: '跟随系统', icon: 'system'[\s\S]*?value: 'light', label: '白天', icon: 'sun'[\s\S]*?value: 'dark', label: '夜晚', icon: 'moon'/)
  assert.match(views, /function AppearanceSwitcher\(\{ appearance \}\)/)
  assert.match(views, /role: 'group', 'aria-label': '外观主题'/)
  assert.match(views, /'aria-pressed': active/)
  assert.match(views, /onClick: \(\) => appearance\.setMode\(option\.value\)/)
  assert.match(views, /跟随系统 · 当前\$\{resolvedLabel\}/)
  assert.match(views, /h\(AppearanceSwitcher, \{ appearance \}\)/)
  assert.match(views, /const appearance = useAppearance\(\)/)
  assert.match(views, /'data-appearance': appearance\.mode, 'data-color-mode': appearance\.resolved/)
  assert.ok((views.match(/'data-appearance': appearance\.mode, 'data-color-mode': appearance\.resolved/g) || []).length >= 3, '正常/加载/失败三种根面板都应带外观属性')
  for (const icon of ['sun', 'moon', 'system']) {
    assert.match(uiKit, new RegExp(`\\b${icon}:`), `ui-kit 缺少 ${icon} 图标`)
  }
})

test('外观三态：强制 color-scheme、旧引擎浅色显式兜底和现代 light-dark 同时存在', () => {
  assert.match(theme, /\.aac-panel\[data-color-mode="light"\] \{\s*color-scheme: light;/)
  assert.match(theme, /\.aac-panel\[data-color-mode="dark"\] \{ color-scheme: dark; \}/)
  const lightBlock = theme.match(/\.aac-panel\[data-color-mode="light"\] \{([\s\S]*?)\n      \}/)
  assert.ok(lightBlock, '应有显式浅色变量块')
  for (const token of ['--aac-text: #132a33;', '--aac-muted: #56707b;', '--aac-card: #ffffff;', '--aac-elevated: #f1f6f8;', '--aac-border: #d7e3e8;', '--aac-accent-a: #0f766e;', '--aac-accent-b: #0369a1;', '--aac-button-ink: #ffffff;', '--aac-success: #15803d;', '--aac-warning: #92400e;', '--aac-danger: #be123c;']) {
    assert.ok(lightBlock[1].includes(token), `显式浅色兜底缺少 ${token}`)
  }
  assert.match(theme, /@supports \(color: light-dark\(#000, #fff\)\)/)
  for (const tone of ['ocean', 'violet', 'emerald', 'amber', 'sky', 'rose', 'teal']) {
    assert.match(theme, new RegExp(`\\.aac-panel\\[data-color-mode="light"\\] \\[data-tone="${tone}"\\] \\{ --aac-tone: #[0-9a-f]{6}; --aac-tone-b: #[0-9a-f]{6}; \\}`), `显式浅色缺少 ${tone} tone`)
    assert.match(theme, new RegExp(`\\.aac-panel \\[data-tone="${tone}"\\] \\{ --aac-tone: light-dark\\(`), `现代自适应缺少 ${tone} tone`)
  }
  assert.match(theme, /\.aac-panel \.aac-appearance__options \{[\s\S]*?display: inline-flex;/)
  assert.match(theme, /\.aac-panel \.aac-appearance__btn \{[\s\S]*?min-height: 32px;/)
  assert.match(theme, /\.aac-panel \.aac-appearance__btn\.is-active \{[\s\S]*?color: var\(--aac-accent\);/)
  assert.match(theme, /\.aac-panel \.aac-appearance__btn:focus-visible \{\s*outline: 3px solid var\(--aac-focus\);/)
})

test('外观三态：新模块进入构建清单且已打进可发布 bundle', () => {
  assert.match(buildScript, /'appearance\.js'/)
  assert.ok(bundle.includes("const APPEARANCE_KEY = 'aac.appearance.v1'"), 'client.js 缺少 appearance 模块')
  assert.ok(bundle.includes("'data-color-mode': appearance.resolved"), 'client.js 缺少根面板解析属性')
  assert.ok(bundle.includes('跟随系统 · 当前'), 'client.js 缺少外观提示文案')
})

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ROOT = path.join(__dirname, '..')
const read = (name) => fs.readFileSync(path.join(ROOT, 'client-src', name), 'utf8')
const controller = read('controller.js')
const views = read('views.js')
const format = read('format.js')

test('预测前端链路：/insights 同一响应进入 ForecastCard，并使用服务端给出的中文原因', () => {
  assert.match(controller, /getJson\('\/insights\?days=7'\)/)
  assert.match(controller, /setInsights\(\{ loading: false, error: '', data: j/)
  assert.match(views, /function ForecastCard\(\{ ctrl \}\)[\s\S]*ctrl\.insights/)
  assert.match(views, /Array\.isArray\(data\.forecast\)/)
  assert.match(views, /dayMetrics\.map\(\(day\) =>/)
  assert.match(views, /aac-forecast__items/)
  assert.match(views, /function ForecastItemRow[\s\S]*item\.label[\s\S]*providedLabel \|\|/)
  for (const code of ['archived-grace', 'auto-archive-grace', 'idle', 'auto-archive']) {
    assert.match(format, new RegExp(`['"]?${code}['"]?\\s*:`), `旧后端缺 label 时也要有可读原因 ${code}`)
  }
  // 预测只读：前端只消费响应，不发送任何清理动作。
  assert.doesNotMatch(controller, /getJson\('\/forecast'\)/)
})

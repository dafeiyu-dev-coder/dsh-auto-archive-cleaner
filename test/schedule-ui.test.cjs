'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const read = (name) => fs.readFileSync(path.join(ROOT, 'client-src', name), 'utf8')
const sandbox = {}
vm.createContext(sandbox)
vm.runInContext(read('format.js') + '\n;globalThis.__fmt = { formatScheduleStatus };', sandbox, { filename: 'format.js' })
const formatScheduleStatus = sandbox.__fmt.formatScheduleStatus
const base = new Date(2026, 11, 25, 12, 0, 0).getTime()
const at = (minutes, seconds = 0) => base + minutes * 60_000 + seconds * 1000
const snap = (over = {}) => ({ enabled: true, windowValid: true, running: false, nextRunAt: null, serverTime: base, ...over })

test('调度状态：不存在的快照返回 null，不把旧后端伪装成已暂停', () => {
  assert.equal(formatScheduleStatus(undefined), null)
  assert.equal(formatScheduleStatus(null), null)
  assert.equal(formatScheduleStatus('broken'), null)
})

test('调度状态：总开关关闭/窗口非法/运行中按优先级如实显示', () => {
  assert.equal(formatScheduleStatus(snap({ enabled: false })).label, '自动清理已暂停')
  assert.equal(formatScheduleStatus(snap({ enabled: false, windowValid: false })).label, '自动清理已暂停')
  assert.equal(formatScheduleStatus(snap({ windowValid: false })).label, '自动清理已停用 · 执行窗口无效')
  assert.equal(formatScheduleStatus(snap({ windowValid: false })).tone, 'warn')
  assert.equal(formatScheduleStatus(snap({ running: true, nextRunAt: at(30) })).label, '自动清理运行中…')
  assert.equal(formatScheduleStatus(snap({ running: true, nextRunAt: null })).tone, 'accent')
})

test('调度状态：缺失/非法下次时间显示待安排，不显示 Invalid Date', () => {
  for (const nextRunAt of [null, undefined, 0, -1, NaN, Infinity, 9e15, 'soon']) {
    const out = formatScheduleStatus(snap({ nextRunAt }))
    assert.equal(out.label, '下一次自动清理待安排')
    assert.equal(out.tone, 'neutral')
    assert.ok(!out.title.includes('Invalid'))
  }
})

test('调度状态：不到 1 分钟/若干分钟倒计时以服务端时间为基准', () => {
  assert.deepEqual(formatScheduleStatus(snap({ nextRunAt: at(0, 30) })).label, '不到 1 分钟后自动清理')
  assert.equal(formatScheduleStatus(snap({ nextRunAt: at(0, 30) })).tone, 'success')
  assert.equal(formatScheduleStatus(snap({ nextRunAt: at(0, 60) })).label, '不到 1 分钟后自动清理')
  assert.equal(formatScheduleStatus(snap({ nextRunAt: at(0, 61) })).label, '约 2 分钟后自动清理')
  assert.equal(formatScheduleStatus(snap({ nextRunAt: at(5) })).label, '约 5 分钟后自动清理')
  assert.equal(formatScheduleStatus(snap({ nextRunAt: at(59, 59) })).label, '约 60 分钟后自动清理')
  // now 故意与服务端快照时间差很多：仍以 serverTime 算，避免浏览器时钟偏差导致文案乱跳。
  const out = formatScheduleStatus(snap({ nextRunAt: at(0, 55) }), base + 3 * 3_600_000)
  assert.equal(out.label, '不到 1 分钟后自动清理')
  // serverTime 缺失/非法时退回调用方传入的 now。
  for (const serverTime of [0, -1, NaN, null, 'bad']) {
    const fallback = formatScheduleStatus(snap({ serverTime, nextRunAt: base + 120_500 }), base)
    assert.equal(fallback.label, '约 3 分钟后自动清理')
  }
})

test('调度状态：今天/明天/更远日期用本地时分，标题带完整本地时间', () => {
  const nextToday = new Date(2026, 11, 25, 18, 5, 0).getTime()
  const today = formatScheduleStatus(snap({ nextRunAt: nextToday }))
  assert.equal(today.label, '今天 18:05 自动清理')
  assert.equal(today.tone, 'accent')
  assert.ok(today.title.startsWith('下次自动清理：'))
  assert.ok(today.title.includes(new Date(nextToday).toLocaleString()))

  const nextTomorrow = new Date(2026, 11, 26, 0, 7, 0).getTime()
  assert.equal(formatScheduleStatus(snap({ nextRunAt: nextTomorrow })).label, '明天 00:07 自动清理')
  // 距午夜跨日还有 76 分钟：超过 1 小时走日期分支，显示“明天”。
  const refLate = new Date(2026, 11, 25, 22, 50, 0).getTime()
  const nextEarly = new Date(2026, 11, 26, 0, 6, 0).getTime()
  assert.equal(formatScheduleStatus(snap({ serverTime: refLate, nextRunAt: nextEarly })).label, '明天 00:06 自动清理')
  const later = new Date(2027, 0, 2, 9, 3, 0).getTime()
  assert.equal(formatScheduleStatus(snap({ nextRunAt: later })).label, '1/2 09:03 自动清理')
})

test('调度状态：无法解析的参考时间时只报已安排 + 标题，不声称几分钟内', () => {
  const nextRunAt = at(90)
  const out = formatScheduleStatus(snap({ nextRunAt, serverTime: NaN }), NaN)
  assert.equal(out.label, '已安排自动清理')
  assert.equal(out.tone, 'accent')
  assert.ok(out.title.includes(new Date(nextRunAt).toLocaleString()))
})

test('调度状态 UI 接入：Hero 状态徽标、可见文案、响应式样式都在，且周期刷新不抢占读屏', () => {
  const views = read('views.js')
  const theme = read('theme.js')
  const controller = read('controller.js')
  const uiKit = read('ui-kit.js')
  assert.match(views, /function SchedulePill\(\{ ctrl \}\)/)
  assert.match(views, /const view = formatScheduleStatus\(ctrl\.state\.schedule\)/)
  assert.match(views, /if \(!view\) return null/)
  // 下次运行时间每分钟/每 15 秒可能变化，不能作为 live region 周期打断读屏；保留可见文字与 title。
  const pill = views.slice(views.indexOf('function SchedulePill'), views.indexOf('function Hero'))
  assert.doesNotMatch(pill, /role:\s*'status'|aria-live|aria-atomic/)
  assert.match(views, /h\(Pill, \{ tone: view\.tone, icon: 'clock' \}, view\.label\)/)
  assert.match(views, /h\(SchedulePill, \{ ctrl \}\)/)
  assert.match(theme, /\.aac-panel \.aac-schedule \{ display: inline-flex; max-width: 100%; min-width: 0; \}/)
  assert.match(theme, /\.aac-panel \.aac-schedule \.aac-pill \{ max-width: 100%; white-space: normal; overflow-wrap: anywhere; \}/)
  assert.match(uiKit, /clock:/, '需要 clock 图标')
  // 控制器：只读 /schedule、静默失败、只写 schedule、轮询存在且有清理，不在缺少 setInterval 的沙箱里崩溃。
  assert.match(controller, /const loadSchedule = async \(\) =>/)
  assert.match(controller, /getJson\('\/schedule'\)/)
  assert.match(controller, /setState\(\(prev\) => \(\{ \.\.\.prev, schedule: j\.schedule \}\)\)/)
  assert.match(controller, /typeof setInterval === 'function'/)
  assert.ok(controller.includes("scheduleTicker = setInterval(() => { loadSchedule() }, 15_000)"))
  assert.match(controller, /if \(scheduleTicker !== null\) clearInterval\(scheduleTicker\)/)
  assert.match(controller, /schedule: null \}\)/, '初始 state 应有 schedule')
  assert.match(controller, /schedule: j\.schedule && typeof j\.schedule === 'object' \? j\.schedule : null/)
  assert.match(controller, /schedule: 0 \}\)/, '请求序列应包含 schedule')
  assert.match(controller, /loadInsights, loadSchedule, refreshAfterAction/)
})

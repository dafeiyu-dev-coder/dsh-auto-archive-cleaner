/**
 * 执行窗口/下次运行时间计算与插件调度回归。
 * 运行：node --test test/schedule.test.cjs
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const SCHEDULE_URL = pathToFileURL(path.resolve(__dirname, '..', 'lib', 'schedule.js')).href
const PLUGIN_URL = pathToFileURL(path.resolve(__dirname, '..', 'index.js')).href
let scheduleModulePromise
const loadSchedule = () => (scheduleModulePromise ||= import(SCHEDULE_URL))
function makeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cleaner-schedule-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  return home
}

test('执行窗口解析：严格合法形式，半填/小数/字符串/越界均无效且不钳制', async () => {
  const { parseRunWindow } = await loadSchedule()
  const absent = parseRunWindow({})
  assert.equal(absent.valid, true)
  assert.equal(absent.allDay, true)
  assert.equal(absent.start, -1)
  assert.equal(absent.end, -1)
  assert.equal(absent.error, null)

  for (const input of [{ runHoursStart: -1, runHoursEnd: -1 }, { runHoursStart: 0, runHoursEnd: 0 }, { runHoursStart: 23, runHoursEnd: 23 }]) {
    const parsed = parseRunWindow(input)
    assert.equal(parsed.valid, true, JSON.stringify(input))
    assert.equal(parsed.allDay, true, JSON.stringify(input))
  }
  const range = parseRunWindow({ runHoursStart: 2, runHoursEnd: 6 })
  assert.deepEqual({ valid: range.valid, allDay: range.allDay, start: range.start, end: range.end }, { valid: true, allDay: false, start: 2, end: 6 })
  const cross = parseRunWindow({ runHoursStart: 22, runHoursEnd: 2 })
  assert.equal(cross.valid, true)
  assert.equal(cross.allDay, false)
  assert.equal(parseRunWindow({ runHoursStart: 0, runHoursEnd: 23 }).valid, true)

  const invalid = [
    { runHoursStart: 2 },
    { runHoursEnd: 6 },
    { runHoursStart: -1 },
    { runHoursEnd: -1 },
    { runHoursStart: -1, runHoursEnd: 6 },
    { runHoursStart: 2, runHoursEnd: -1 },
    { runHoursStart: 2, runHoursEnd: undefined },
    { runHoursStart: undefined, runHoursEnd: 6 },
    { runHoursStart: 2.5, runHoursEnd: 6 },
    { runHoursStart: 2, runHoursEnd: 6.1 },
    { runHoursStart: '2', runHoursEnd: '6' },
    { runHoursStart: 24, runHoursEnd: 6 },
    { runHoursStart: 2, runHoursEnd: 24 },
    { runHoursStart: -2, runHoursEnd: 6 },
    { runHoursStart: NaN, runHoursEnd: 6 },
    { runHoursStart: Infinity, runHoursEnd: 6 },
    { runHoursStart: null, runHoursEnd: null },
    { runHoursStart: true, runHoursEnd: 6 },
  ]
  for (const input of invalid) {
    const parsed = parseRunWindow(input)
    assert.equal(parsed.valid, false, JSON.stringify(input))
    assert.equal(parsed.allDay, false, JSON.stringify(input))
    assert.equal(parsed.start, null)
    assert.equal(parsed.end, null)
    assert.match(parsed.error, /执行窗口/)
  }
})

test('执行窗口：沿用 util.inRunWindow 语义（start 含、end 不含，start===end 全天，跨零点）', async () => {
  const { inRunWindow } = await loadSchedule()
  assert.equal(inRunWindow(-1, -1, 3), true)
  assert.equal(inRunWindow(2, 2, 15), true)
  assert.equal(inRunWindow(2, 4, 2), true)
  assert.equal(inRunWindow(2, 4, 3), true)
  assert.equal(inRunWindow(2, 4, 4), false, '现有窗口是 [start, end)，结束小时不含')
  assert.equal(inRunWindow(2, 4, 1), false)
  assert.equal(inRunWindow(22, 2, 22), true)
  assert.equal(inRunWindow(22, 2, 1), true)
  assert.equal(inRunWindow(22, 2, 2), false)
  assert.equal(inRunWindow(22, 2, 12), false)
  assert.equal(inRunWindow(2, undefined, 2), false)
  assert.equal(inRunWindow(undefined, undefined, 2), false)
})

test('下次运行：启动延迟落在窗口外对齐到窗口开始；240 分钟窗口 2–4 不会困在 04:10', async () => {
  const { computeNextRunAt } = await loadSchedule()
  const at = (hour, minute = 0, second = 0, day = 15) => new Date(2026, 6, day, hour, minute, second)

  const boot = computeNextRunAt(at(0, 10), { intervalMinutes: 240, start: 2, end: 4, startupDelaySeconds: 30, first: true })
  assert.equal(+boot, +at(2), '00:10 启动应排到当天 02:00')
  assert.equal(boot.getMinutes(), 0)

  const after = computeNextRunAt(at(2), { intervalMinutes: 240, start: 2, end: 4, first: false })
  assert.equal(+after, +at(2, 0, 0, 16), '02:00 跑完 +240min=06:00 在窗外，对齐到次日 02:00')
})

test('下次运行：按间隔顺延，候选在窗内保留原分钟，窗外对齐下一个允许整点', async () => {
  const { computeNextRunAt } = await loadSchedule()
  const at = (hour, minute = 0, second = 0, day = 15) => new Date(2026, 6, day, hour, minute, second)

  // 窗口 2–4 = 小时 2、3（end 不含）。
  assert.equal(+computeNextRunAt(at(2), { intervalMinutes: 60, start: 2, end: 4, first: false }), +at(3))
  assert.equal(+computeNextRunAt(at(3), { intervalMinutes: 60, start: 2, end: 4, first: false }), +at(2, 0, 0, 16), '04:00 不在窗内，顺延到次日 02:00')
  assert.equal(+computeNextRunAt(at(2, 10), { intervalMinutes: 10, start: 2, end: 6, first: false }), +at(2, 20), '窗内候选保留分钟')
  assert.equal(+computeNextRunAt(at(2, 10), { intervalMinutes: 50, start: 2, end: 6, first: false }), +at(3, 0))
  assert.equal(+computeNextRunAt(at(1, 50), { intervalMinutes: 60, start: 2, end: 6, startupDelaySeconds: 600, first: true }), +at(2), '启动延迟落在 02:00 整点应保留')

  // 跨零点 22–2 = 22、23、0、1。
  assert.equal(+computeNextRunAt(at(23), { intervalMinutes: 60, start: 22, end: 2, first: false }), +at(0, 0, 0, 16))
  assert.equal(+computeNextRunAt(at(1), { intervalMinutes: 60, start: 22, end: 2, first: false }), +at(22), '02:00 在窗外，顺延到当天 22:00')
  assert.equal(+computeNextRunAt(at(22, 30), { intervalMinutes: 60, start: 22, end: 2, first: false }), +at(23, 30))
})

test('下次运行：全天（缺省/-1/start===end）直接 due；非法窗口/间隔返回 null 不调度', async () => {
  const { computeNextRunAt, nextRunAt } = await loadSchedule()
  const at = (hour, minute = 0, second = 0, day = 15) => new Date(2026, 6, day, hour, minute, second)

  assert.equal(+computeNextRunAt(at(0, 10), { intervalMinutes: 10, startupDelaySeconds: 30, first: true }), +at(0, 10, 30), '字段缺省 = 全天')
  assert.equal(+computeNextRunAt(at(0, 10), { intervalMinutes: 10, start: -1, end: -1, first: false }), +at(0, 20))
  assert.equal(+computeNextRunAt(at(0, 10), { intervalMinutes: 10, start: 5, end: 5, first: false }), +at(0, 20), 'start===end 按全天')
  assert.equal(+nextRunAt(at(3, 0), { intervalMinutes: 15, start: 2, end: 6, first: false }), +at(3, 15))

  const badWindows = [
    { start: 2 }, { end: 4 }, { start: 2, end: undefined }, { start: 2.5, end: 6 },
    { start: 24, end: 6 }, { start: 2, end: 24 }, { start: -1, end: 6 }, { start: 2, end: -1 },
    { start: '2', end: '6' }, { start: null, end: null },
  ]
  for (const bad of badWindows) {
    assert.equal(computeNextRunAt(at(0, 10), { intervalMinutes: 60, first: false, ...bad }), null, JSON.stringify(bad))
  }
  assert.equal(computeNextRunAt(at(0, 10), { intervalMinutes: 0, start: 2, end: 6, first: false }), null)
  assert.equal(computeNextRunAt(at(0, 10), { intervalMinutes: -5, start: 2, end: 6, first: false }), null)
  assert.equal(computeNextRunAt(new Date('invalid'), { intervalMinutes: 60, start: 2, end: 6, first: false }), null)
})

test('调度快照：只克隆安全字段，非法时间/未知字段不泄漏', async () => {
  const { createScheduleSnapshot } = await loadSchedule()
  const now = 1_800_000_000_000
  const next = now + 30_000
  const source = { enabled: true, windowValid: true, running: false, nextRunAt: next, secret: 'x', timer: {} }
  const snapshot = createScheduleSnapshot(source, now)
  assert.deepEqual(snapshot, { enabled: true, windowValid: true, running: false, nextRunAt: next, serverTime: now })
  assert.notEqual(snapshot, source)
  assert.equal('secret' in snapshot, false)
  assert.equal('timer' in snapshot, false)
  for (const bad of [undefined, null, 'x', {}, { enabled: 1, windowValid: 'yes', running: 1, nextRunAt: 'soon' }]) {
    const safe = createScheduleSnapshot(bad, now)
    assert.deepEqual({ enabled: safe.enabled, windowValid: safe.windowValid, running: safe.running, nextRunAt: safe.nextRunAt, serverTime: safe.serverTime },
      { enabled: false, windowValid: false, running: false, nextRunAt: null, serverTime: now })
  }
  for (const bad of [0, -1, NaN, Infinity, '123', null]) {
    assert.equal(createScheduleSnapshot({ nextRunAt: bad }, now).nextRunAt, null)
  }
  assert.equal(Number.isFinite(createScheduleSnapshot({}, NaN).serverTime), true)
})

test('插件：/state.schedule 与 /schedule 读取真实调度，停用或销毁时不伪造下一次时间', async (t) => {
  const home = makeHome(t)
  const plugin = await import(PLUGIN_URL)
  const effects = new Map()
  let handler = null
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: { register(route) { handler = route.handler } },
    effect(fn, label) { effects.set(label, fn) },
  }
  const before = Date.now()
  plugin.apply(ctx, { home, enabled: true, intervalMinutes: 10, startupDelaySeconds: 3600 })
  const after = Date.now()
  effects.get('auto-archive-cleaner: settings api')()
  const call = async (url) => {
    let status = null
    let body = ''
    await handler({ method: 'GET', url: `/auto-archive-cleaner/api/${url}`, headers: {} }, { writeHead(code) { status = code }, end(payload) { body = payload } })
    assert.equal(status, 200)
    return JSON.parse(body)
  }
  const state = await call('state')
  const schedule = await call('schedule')
  assert.equal(state.schedule.enabled, true)
  assert.equal(state.schedule.windowValid, true)
  assert.equal(state.schedule.running, false)
  assert.deepEqual(schedule.schedule, state.schedule)
  assert.ok(state.schedule.nextRunAt >= before + 3600 * 1000, '下次运行应至少是启动延迟之后')
  assert.ok(state.schedule.nextRunAt <= after + 3600 * 1000 + 50, '下次运行应等于启动延迟附近')
  assert.ok(state.schedule.serverTime >= before && state.schedule.serverTime <= Date.now())
  const disposeTimer = effects.get('auto-archive-cleaner: timer')()
  disposeTimer()
  const stopped = await call('schedule')
  assert.equal(stopped.schedule.enabled, true)
  assert.equal(stopped.schedule.nextRunAt, null, '销毁定时器后不能再声称有下一次运行')

  // 总开关关闭：即使窗口合法也不能给出 nextRunAt。
  const offEffects = new Map()
  plugin.apply({ ...ctx, effect(fn, label) { offEffects.set(label, fn) }, webServer: { register(route) { handler = route.handler } } },
    { home, enabled: false, intervalMinutes: 10, startupDelaySeconds: 0 })
  offEffects.get('auto-archive-cleaner: settings api')()
  const off = await call('schedule')
  assert.equal(off.schedule.enabled, false)
  assert.equal(off.schedule.windowValid, true)
  assert.equal(off.schedule.nextRunAt, null)
  offEffects.get('auto-archive-cleaner: timer')()()
})

test('插件：非法窗口失败关闭、写入 configErrors、effectiveConfig 回退 -1,-1；手动路由不依赖窗口', async (t) => {
  const home = makeHome(t)
  const plugin = await import(PLUGIN_URL)
  const logs = []
  const effects = new Map()
  let handler = null
  const ctx = {
    logger: {
      info: (message) => logs.push({ level: 'info', message }),
      warn: (message) => logs.push({ level: 'warn', message }),
    },
    webServer: { register(route) { handler = route.handler } },
    effect(fn, label) { effects.set(label, fn) },
  }

  plugin.apply(ctx, { home, intervalMinutes: 60, startupDelaySeconds: 0, runHoursStart: 2 /* 半填，非法 */ })

  const warning = logs.find((entry) => entry.level === 'warn' && entry.message.includes('执行窗口配置无效'))
  assert.ok(warning, '应输出包含 runHoursStart/runHoursEnd 的清晰警告')
  assert.match(warning.message, /runHoursStart=2/)
  assert.match(warning.message, /runHoursEnd=未设置/)
  assert.match(warning.message, /自动清理已停用/)

  const registerSettings = effects.get('auto-archive-cleaner: settings api')
  assert.equal(typeof registerSettings, 'function')
  registerSettings()
  assert.equal(typeof handler, 'function')

  let status = null
  let body = ''
  await handler(
    { method: 'GET', url: '/auto-archive-cleaner/api/state', headers: {} },
    { writeHead(code) { status = code }, end(payload) { body = payload } },
  )
  assert.equal(status, 200)
  const payload = JSON.parse(body)
  assert.ok(Array.isArray(payload.configErrors))
  assert.ok(payload.configErrors.some((message) => message.includes('执行窗口配置无效')))
  assert.ok(payload.configErrors.some((message) => message.includes('自动清理已停用')))
  assert.equal(payload.config.runHoursStart, -1, '非法窗口的面板展示值回退全天，但自动调度已停用')
  assert.equal(payload.config.runHoursEnd, -1)
  assert.equal(payload.config.enabled, true)
  assert.equal(payload.schedule.enabled, true)
  assert.equal(payload.schedule.windowValid, false)
  assert.equal(payload.schedule.nextRunAt, null)

  const disposeTimer = effects.get('auto-archive-cleaner: timer')()
  assert.equal(typeof disposeTimer, 'function')
  disposeTimer()
})

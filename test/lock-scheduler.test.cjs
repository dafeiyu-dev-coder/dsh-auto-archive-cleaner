/**
 * 运行锁 v2 与执行窗口/下次运行时间计算回归。
 * 运行：node --test test/lock-scheduler.test.cjs
 *
 * 快：锁测试用注入时钟/PID 存活的 createLockKit，不等待真实的 15s/120s/30s；
 * 只有心跳周期刷新一条用 5ms 注入周期验证。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const LOCK_URL = pathToFileURL(path.resolve(__dirname, '..', 'lib', 'lock.js')).href
const SCHEDULE_URL = pathToFileURL(path.resolve(__dirname, '..', 'lib', 'schedule.js')).href
const PLUGIN_URL = pathToFileURL(path.resolve(__dirname, '..', 'index.js')).href

let lockModulePromise
let scheduleModulePromise
const loadLock = () => (lockModulePromise ||= import(LOCK_URL))
const loadSchedule = () => (scheduleModulePromise ||= import(SCHEDULE_URL))

function makeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cleaner-lock-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  return home
}

function makePaths(home) {
  return { stateFile: path.join(home, 'auto-archive-cleaner', 'state.json') }
}

function readOwner(lockDir) {
  return JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'))
}

function writeOwnerDir(lockDir, owner) {
  fs.mkdirSync(lockDir, { recursive: true })
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify(owner))
}

function setMtime(target, ms) {
  fs.utimesSync(target, new Date(ms), new Date(ms))
}

/** 注入时钟和存活 PID 集合的锁工具集；心跳周期设大，测试中不依赖真实计时器触发。 */
function makeKit(lock, clock, { pid = 1001, alivePids = [], heartbeatIntervalMs = 60_000 } = {}) {
  return lock.createLockKit({
    now: () => clock.t,
    pid,
    alive: (candidate) => alivePids.includes(candidate),
    heartbeatIntervalMs,
  })
}

test('锁 v2：acquire 建立 run.lock 目录与 owner.json，活锁不被抢占，release 幂等', async (t) => {
  const lock = await loadLock()
  const home = makeHome(t)
  const paths = makePaths(home)
  const clock = { t: Date.now() }
  const kit = makeKit(lock, clock, { pid: 111 })
  const other = makeKit(lock, clock, { pid: 222, alivePids: [111, 222] })
  const lockDir = lock.lockFilePath(paths)
  assert.equal(lockDir, path.join(home, 'auto-archive-cleaner', 'run.lock'))

  const release = kit.acquireLock(paths)
  assert.equal(typeof release, 'function')
  assert.ok(fs.statSync(lockDir).isDirectory(), 'run.lock 应为目录')
  const owner = readOwner(lockDir)
  assert.equal(owner.v, 2)
  assert.equal(owner.pid, 111)
  assert.equal(typeof owner.token, 'string')
  assert.ok(owner.token.length > 0)
  assert.equal(owner.acquiredAt, clock.t)
  assert.equal(owner.heartbeatAt, clock.t)
  assert.equal(kit.lockIsDead(lockDir), false)

  // 另一个进程看到心跳新鲜的锁：不抢占，acquire 返回 null。
  assert.equal(other.lockIsDead(lockDir), false)
  assert.equal(other.acquireLock(paths), null)
  assert.equal(readOwner(lockDir).token, owner.token)

  // 本进程仍登记持有该 token：acquiredAt 再旧、时钟推进再多，也不会被自己判死。
  clock.t += 10 * 60_000
  assert.equal(kit.lockIsDead(lockDir), false)

  release()
  assert.equal(fs.existsSync(lockDir), false)
  release()
  assert.equal(fs.existsSync(lockDir), false)
})

test('锁 v2：其他存活 PID 只按 120s 心跳租约判死，acquiredAt 旧不影响；旧持有者不能误删新锁', async (t) => {
  const lock = await loadLock()
  const home = makeHome(t)
  const paths = makePaths(home)
  const clock = { t: Date.now() }
  const ownerKit = makeKit(lock, clock, { pid: 555, alivePids: [555] })
  const reaperKit = makeKit(lock, clock, { pid: 424, alivePids: [555, 424] })
  const lockDir = lock.lockFilePath(paths)

  const oldRelease = ownerKit.acquireLock(paths)
  assert.equal(typeof oldRelease, 'function')
  const owner = readOwner(lockDir)
  // 模拟一个跑了很久但心跳仍然新鲜的存活持有者。
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
    ...owner,
    acquiredAt: clock.t - 10 * 86_400_000,
    heartbeatAt: clock.t,
  }))

  assert.equal(reaperKit.lockIsDead(lockDir), false)
  assert.equal(reaperKit.removeDeadLock(lockDir), false)
  assert.equal(reaperKit.acquireLock(paths), null)
  assert.ok(fs.existsSync(lockDir), '新鲜心跳的活锁绝不能被回收')
  assert.equal(readOwner(lockDir).token, owner.token)

  clock.t += 120_000
  assert.equal(reaperKit.lockIsDead(lockDir), false, '恰好 120s 还不算「超过」租约')
  clock.t += 1
  assert.equal(reaperKit.lockIsDead(lockDir), true, '心跳超过 120s 的存活 PID 锁可回收')

  const newRelease = reaperKit.acquireLock(paths)
  assert.equal(typeof newRelease, 'function')
  const newOwner = readOwner(lockDir)
  assert.equal(newOwner.pid, 424)
  assert.notEqual(newOwner.token, owner.token)

  // 旧持有者的释放回调（例如超时/热重载遗留）不能删除后来者的锁。
  oldRelease()
  assert.ok(fs.existsSync(lockDir))
  assert.equal(readOwner(lockDir).token, newOwner.token)
  newRelease()
  assert.equal(fs.existsSync(lockDir), false)
})

test('锁 v2：同 PID 但 token 不在本进程登记表即判死；本进程仍持有的 token 不因心跳旧被判死', async (t) => {
  const lock = await loadLock()
  const home = makeHome(t)
  const paths = makePaths(home)
  const clock = { t: Date.now() }
  const kit = makeKit(lock, clock, { pid: 4242 })
  const oldGeneration = makeKit(lock, clock, { pid: 4242 })
  const lockDir = lock.lockFilePath(paths)

  const release = kit.acquireLock(paths)
  assert.equal(typeof release, 'function')
  clock.t += 10 * 60_000
  assert.equal(kit.lockIsDead(lockDir), false, '本进程仍登记的 token 即使心跳过期也归自己所有')

  // 新模块实例/热重载后的同一 PID 没有这个 token 的登记，可立即回收旧代留下的锁。
  assert.equal(oldGeneration.lockIsDead(lockDir), true)
  assert.equal(oldGeneration.removeDeadLock(lockDir), true)
  assert.equal(fs.existsSync(lockDir), false)
  release() // 旧回调无锁可删，不抛错

  // 手动放一个同 PID、心跳新鲜但 token 未知的 owner：立即判死且 acquire 会回收。
  writeOwnerDir(lockDir, { v: 2, pid: 4242, token: 'old-generation-token', acquiredAt: clock.t, heartbeatAt: clock.t })
  assert.equal(kit.lockIsDead(lockDir), true)
  const reclaimed = kit.acquireLock(paths)
  assert.equal(typeof reclaimed, 'function')
  assert.notEqual(readOwner(lockDir).token, 'old-generation-token')
  reclaimed()
})

test('锁 v2：已退出 PID 的锁立即判死（即使心跳新鲜）', async (t) => {
  const lock = await loadLock()
  const home = makeHome(t)
  const paths = makePaths(home)
  const clock = { t: Date.now() }
  const kit = makeKit(lock, clock, { pid: 777, alivePids: [777] })
  const lockDir = lock.lockFilePath(paths)
  writeOwnerDir(lockDir, { v: 2, pid: 999999, token: 'dead-owner', acquiredAt: clock.t, heartbeatAt: clock.t })
  assert.equal(kit.lockIsDead(lockDir), true)
  assert.equal(kit.removeDeadLock(lockDir), true)
  assert.equal(fs.existsSync(lockDir), false)
  assert.equal(fs.existsSync(`${lockDir}.reap`), false, '守卫目录应已清理')
})

test('锁 v2：缺失/损坏 owner 与旧版普通文件都有 30s 宽限，新鲜时绝不抢占', async (t) => {
  const lock = await loadLock()
  const home = makeHome(t)
  const paths = makePaths(home)
  const clock = { t: Date.now() }
  const kit = makeKit(lock, clock, { pid: 888, alivePids: [888] })
  const lockDir = lock.lockFilePath(paths)

  // 1) 目录存在但 owner.json 尚未写入/缺失。
  fs.mkdirSync(lockDir, { recursive: true })
  setMtime(lockDir, clock.t)
  assert.equal(kit.lockIsDead(lockDir), false, '刚 mkdir、owner.json 尚未写完的目录不能抢')
  assert.equal(kit.removeDeadLock(lockDir), false)
  assert.ok(fs.existsSync(lockDir))
  clock.t += 30_001
  assert.equal(kit.lockIsDead(lockDir), true, '超过 30s 仍缺失 owner.json 才判死')
  assert.equal(kit.removeDeadLock(lockDir), true)
  assert.equal(fs.existsSync(lockDir), false)

  // 2) owner.json 损坏（半截 JSON / 版本不符）同样走 30s 宽限。
  clock.t = Date.now()
  fs.mkdirSync(lockDir, { recursive: true })
  fs.writeFileSync(path.join(lockDir, 'owner.json'), '{"v":2,"pid":')
  setMtime(lockDir, clock.t)
  assert.equal(kit.lockIsDead(lockDir), false)
  clock.t += 30_001
  assert.equal(kit.lockIsDead(lockDir), true)
  assert.equal(kit.removeDeadLock(lockDir), true)

  // 3) v1 旧版的普通 run.lock 文件：即使是已退出 PID 的有效旧记录，新鲜 mtime 也先保留 30s。
  clock.t = Date.now()
  fs.writeFileSync(lockDir, JSON.stringify({ pid: 999999, at: clock.t, token: 'legacy-owner' }))
  setMtime(lockDir, clock.t)
  assert.equal(kit.lockIsDead(lockDir), false, '新版本刚写入的旧格式文件不能被立刻当成死锁')
  assert.equal(kit.removeDeadLock(lockDir), false)
  assert.equal(kit.acquireLock(paths), null)
  assert.ok(fs.statSync(lockDir).isFile(), '新鲜旧版文件不应被移走')
  clock.t += 30_001
  assert.equal(kit.lockIsDead(lockDir), true)
  assert.equal(kit.removeDeadLock(lockDir), true)
  assert.equal(fs.existsSync(lockDir), false)
  assert.equal(fs.existsSync(`${lockDir}.reap`), false)
})

test('锁 v2：回收守卫串行化，新鲜守卫阻止回收，过期守卫可清理；活锁绝不被移走', async (t) => {
  const lock = await loadLock()
  const home = makeHome(t)
  const paths = makePaths(home)
  const clock = { t: Date.now() }
  const kit = makeKit(lock, clock, { pid: 333, alivePids: [555, 333] })
  const lockDir = lock.lockFilePath(paths)
  const guardDir = `${lockDir}.reap`

  // 死锁 + 新鲜的 .reap 守卫：另一个回收者正在进行，本次必须退让且不移动锁。
  writeOwnerDir(lockDir, { v: 2, pid: 999999, token: 'dead', acquiredAt: clock.t, heartbeatAt: clock.t })
  fs.mkdirSync(guardDir)
  setMtime(guardDir, clock.t)
  assert.equal(kit.lockIsDead(guardDir), false, '.reap 守卫永远不能作为僵尸锁上报')
  assert.equal(kit.removeDeadLock(lockDir), false)
  assert.ok(fs.existsSync(lockDir))
  assert.ok(fs.existsSync(guardDir))

  // 守卫超过 30s 视为遗留，可被改名清理后重新串行回收。
  setMtime(guardDir, clock.t - 30_001)
  assert.equal(kit.lockIsDead(guardDir), false, '过期守卫也不作为僵尸锁上报，只由回收流程清理')
  assert.equal(kit.removeDeadLock(lockDir), true)
  assert.equal(fs.existsSync(lockDir), false)
  const leftovers = fs.readdirSync(path.dirname(lockDir)).filter((name) => name.startsWith('run.lock.reap'))
  assert.deepEqual(leftovers, [], '回收后不应残留守卫/墓碑')

  // 活锁旁边即使有陈旧守卫，也绝不移动/删除活锁，也不误清它。
  const liveOwner = { v: 2, pid: 555, token: 'live', acquiredAt: clock.t - 86_400_000, heartbeatAt: clock.t }
  writeOwnerDir(lockDir, liveOwner)
  fs.mkdirSync(guardDir)
  setMtime(guardDir, clock.t - 60_000)
  assert.equal(kit.lockIsDead(lockDir), false)
  assert.equal(kit.removeDeadLock(lockDir), false)
  assert.equal(readOwner(lockDir).token, 'live')
  assert.ok(fs.existsSync(guardDir))
  fs.rmSync(guardDir, { recursive: true, force: true })
})

test('锁 v2：存活心跳每 5ms 刷新 heartbeatAt，release 后停止且不再重建目录', async (t) => {
  const lock = await loadLock()
  const home = makeHome(t)
  const paths = makePaths(home)
  const kit = lock.createLockKit({ pid: process.pid, heartbeatIntervalMs: 5 })
  const lockDir = lock.lockFilePath(paths)
  const release = kit.acquireLock(paths)
  assert.equal(typeof release, 'function')
  try {
    const first = readOwner(lockDir).heartbeatAt
    let latest = first
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      try { latest = readOwner(lockDir).heartbeatAt } catch {}
      if (latest > first) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(latest > first, `heartbeatAt 应被刷新（first=${first}, latest=${latest}）`)
    const owner = readOwner(lockDir)
    assert.equal(owner.v, 2)
    assert.equal(owner.pid, process.pid)
    assert.equal(owner.acquiredAt <= owner.heartbeatAt, true)
  } finally {
    release()
  }
  assert.equal(fs.existsSync(lockDir), false)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(fs.existsSync(lockDir), false, 'release 后心跳定时器必须停止，不能重建目录')
  assert.equal(fs.existsSync(`${lockDir}.reap`), false)
})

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

  const disposeTimer = effects.get('auto-archive-cleaner: timer')()
  assert.equal(typeof disposeTimer, 'function')
  disposeTimer()
})

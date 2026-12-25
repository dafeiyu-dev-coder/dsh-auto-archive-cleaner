/**
 * 2.19.0 后端回归：预测去重/宽限期、洞察阻塞错误、规则路径规范化、usageHistory 各正常轮次落盘、/insights 带 forecast。
 * 只用临时目录与本地随机端口 HTTP，不接触真实 DSH 数据。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { resolvePaths } = require('../lib/paths.js')
const { dirSizeDeep } = require('../lib/sessions.js')
const { normalizeWorkspaceRules, canonicalWorkspacePath, resolveRule } = require('../lib/rules.js')
const { validateConfigPatch } = require('../lib/config.js')
const { buildInsights, buildForecast } = require('../lib/insights.js')
const { cleanup } = require('../lib/cleanup.js')
const { upsertUsageSample, usageDayKey } = require('../lib/store.js')
const { registerApiRoutes } = require('../lib/http.js')

const DAY = 86_400_000
const HOUR = 3_600_000
const IS_WIN = process.platform === 'win32'
const quietLogger = { info() {}, warn() {}, error() {} }

/** 本地时间某天中午（避开午夜/时区边界）。 */
function localNoon(year, month, day) {
  return new Date(year, month - 1, day, 12, 0, 0, 0).getTime()
}

function fixture(opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aac-insights-v2-'))
  const paths = resolvePaths({ home })
  const root = path.join(paths.sessions, '--w--')
  fs.mkdirSync(root, { recursive: true })
  const dirs = {}
  for (const s of opts.sessions || []) {
    const dir = path.join(root, s.id)
    fs.mkdirSync(dir, { recursive: true })
    const log = path.join(dir, 'session.v4.jsonl.zstd')
    fs.writeFileSync(log, Buffer.alloc(s.size ?? 1000, 120))
    const t = new Date(s.mtime ?? Date.now())
    fs.utimesSync(log, t, t)
    dirs[s.id] = dir
  }
  fs.mkdirSync(path.dirname(paths.registry), { recursive: true })
  if (opts.registryRaw !== undefined) fs.writeFileSync(paths.registry, opts.registryRaw)
  else {
    const workspaces = opts.workspaces || [{ path: 'C:\\Work\\Demo', title: 'Demo', sessionIds: (opts.sessions || []).map((s) => s.id) }]
    fs.writeFileSync(paths.registry, JSON.stringify({ global: { archivedSessionIds: opts.archived || [] }, tables: { workspaces } }))
  }
  if (opts.stateRaw !== undefined || opts.state !== undefined) {
    fs.mkdirSync(path.dirname(paths.stateFile), { recursive: true })
    fs.writeFileSync(paths.stateFile, opts.stateRaw !== undefined ? opts.stateRaw : JSON.stringify(opts.state))
  }
  return { home, paths, root, dirs, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) }
}

const readStateFile = (f) => JSON.parse(fs.readFileSync(f.paths.stateFile, 'utf8'))
const baseConfig = (over = {}) => ({
  graceHours: 24, dryRun: false, idleDays: 0, idleIncludeActive: false, maxDeletesPerRun: 5, keepRecent: 0,
  protect: null, trashDays: 0, maxTotalMB: 0, maxTotalGB: 0, minFreeGB: 0, autoArchiveDays: 0,
  protectActiveMinutes: 0, restoreProtectHours: 24, workspaceRules: [], workspaceRulesInvalid: false, ...over,
})
const runCleanup = (f, over = {}, deps) => cleanup(quietLogger, baseConfig(over), f.paths, deps || { ctx: { get: () => undefined } })

test('规则：根路径保留、尾斜杠与重复、Windows 盘符大小写、POSIX 保留大小写、maxTotalMB 校验与继承', () => {
  // 根路径不能被去尾斜杠成空串
  assert.equal(canonicalWorkspacePath('/'), '/')
  assert.equal(canonicalWorkspacePath('/Work//Demo///'), '/Work/Demo')
  const posixRoot = normalizeWorkspaceRules([{ path: '/', never: true }])
  assert.deepEqual(posixRoot.errors, [])
  assert.equal(posixRoot.rules[0].path, '/')
  assert.equal(canonicalWorkspacePath(posixRoot.rules[0].path), '/')
  assert.equal(resolveRule({ graceHours: 24 }, posixRoot.rules, '/').never, true)

  const spaced = normalizeWorkspaceRules([{ path: '  /Work/Demo///  ', maxTotalMB: 256 }])
  assert.deepEqual(spaced.errors, [])
  assert.equal(spaced.rules[0].path, '/Work/Demo')

  if (IS_WIN) {
    assert.equal(canonicalWorkspacePath('C:\\'), 'c:/')
    assert.equal(canonicalWorkspacePath('C:'), 'c:/')
    const driveRoot = normalizeWorkspaceRules([{ path: 'C:\\', never: true }])
    assert.deepEqual(driveRoot.errors, [])
    assert.equal(canonicalWorkspacePath(driveRoot.rules[0].path), 'c:/')
    assert.equal(resolveRule({ graceHours: 24 }, driveRoot.rules, 'c:\\').never, true)
    // 裸盘符 C: 与 C:\ 是同一位置 → 重复
    assert.equal(normalizeWorkspaceRules([{ path: 'C:' }, { path: 'c:\\' }]).errors.length, 1)
    // 大小写 / 斜杠 / 尾斜杠 / 多余斜杠 / 空白不同但指向同一路径 → 重复
    assert.equal(normalizeWorkspaceRules([{ path: 'C:\\Work\\Demo\\' }, { path: ' c:/work/demo// ' }]).errors.length, 1)
    const rules = normalizeWorkspaceRules([{ path: 'C:\\Work\\Demo\\', never: true, maxTotalMB: 256 }]).rules
    assert.equal(resolveRule({ graceHours: 24 }, rules, 'c:\\WORK\\demo').never, true)
    assert.equal(resolveRule({ graceHours: 24 }, rules, 'c:\\WORK\\demo').maxTotalMB, 256)
  } else {
    // POSIX：只差大小写是不同工作区，不能合并/误判重复
    const distinct = normalizeWorkspaceRules([{ path: '/Work/Demo', never: true }, { path: '/work/demo', idleDays: 2 }])
    assert.deepEqual(distinct.errors, [])
    assert.equal(distinct.rules.length, 2)
    assert.equal(resolveRule({ graceHours: 24 }, distinct.rules, '/Work/Demo').never, true)
    const lower = resolveRule({ graceHours: 24 }, distinct.rules, '/work/demo')
    assert.equal(lower.never, false)
    assert.equal(lower.idleDays, 2)
    assert.equal(normalizeWorkspaceRules([{ path: '/Work/Demo/' }, { path: '/Work//Demo' }]).errors.length, 1)
  }

  // maxTotalMB：0 关闭（有效覆盖）、null/缺失继承、负数/字符串/越界拒绝
  const quota = normalizeWorkspaceRules([
    { path: '/w/a', maxTotalMB: 256 },
    { path: '/w/b', maxTotalMB: 0 },
    { path: '/w/c', maxTotalMB: null },
    { path: '/w/d' },
  ])
  assert.deepEqual(quota.errors, [])
  assert.equal(quota.rules[0].maxTotalMB, 256)
  assert.equal(quota.rules[1].maxTotalMB, 0)
  assert.equal(quota.rules[2].maxTotalMB, null)
  assert.equal(quota.rules[3].maxTotalMB, null)
  const base = { graceHours: 24, idleDays: 0, autoArchiveDays: 0, keepRecent: 0 }
  assert.equal(resolveRule(base, quota.rules, '/w/a').maxTotalMB, 256)
  assert.equal(resolveRule(base, quota.rules, '/w/b').maxTotalMB, 0)
  assert.equal(resolveRule(base, quota.rules, '/w/c').maxTotalMB, 0)
  assert.equal(resolveRule(base, quota.rules, '/w/outside').maxTotalMB, 0)
  assert.equal(normalizeWorkspaceRules([{ path: '/w/a', maxTotalMB: -1 }]).errors.length, 1)
  assert.equal(normalizeWorkspaceRules([{ path: '/w/a', maxTotalMB: '256' }]).errors.length, 1)
  assert.equal(normalizeWorkspaceRules([{ path: '/w/a', maxTotalMB: 1048577 }]).errors.length, 1)
  assert.equal(normalizeWorkspaceRules([{ path: '/w/a', maxTotalMB: 1048576 }]).errors.length, 0)
  assert.equal(validateConfigPatch({ workspaceRules: [{ path: 'C:\\A', maxTotalMB: 256 }] }, {}).ok, true)
  assert.equal(validateConfigPatch({ workspaceRules: [{ path: 'C:\\A', maxTotalMB: -1 }] }, {}).ok, false)
  assert.equal(validateConfigPatch({ workspaceRules: [{ path: 'C:\\A', maxTotalGB: 1 }] }, {}).ok, false)
})

test('预测：同一会话 7 天内只计一次，totals.bytes 为唯一会话合计，跨天按最早真实删除日分桶', () => {
  const now = localNoon(2026, 6, 10)
  const f = fixture({
    archived: ['a', 'b', 'c'],
    workspaces: [
      { path: 'C:\\Work\\One', title: 'One', sessionIds: ['a', 'b', 'd'] },
      { path: 'C:\\Work\\Two', title: 'Two', sessionIds: ['c'] },
    ],
    sessions: [
      { id: 'a', size: 1000, mtime: now - 5 * HOUR },
      { id: 'b', size: 2000, mtime: now - 5 * HOUR },
      { id: 'c', size: 3000, mtime: now - 5 * HOUR },
      { id: 'd', size: 4000, mtime: now - 100 * DAY },
    ],
    state: { seen: { a: now - 20 * HOUR, b: now - 1 * HOUR, c: now - 100 * DAY } },
  })
  try {
    const cfg = baseConfig({
      graceHours: 24, idleDays: 0, autoArchiveDays: 0,
      workspaceRules: [{ path: 'C:\\Work\\Two', never: true }],
    })
    const out = buildInsights(f.paths, cfg, 7, now)
    assert.equal(out.ok, true)
    assert.equal(out.days, 7)
    const forecast = out.forecast
    assert.equal(forecast.length, 7)
    assert.deepEqual(forecast.map((d) => d.date), Array.from({ length: 7 }, (_, i) => usageDayKey(new Date(now).setHours(0, 0, 0, 0) + i * DAY)))
    const all = forecast.flatMap((d) => d.items)
    assert.deepEqual(all.map((x) => x.id).sort(), ['a', 'b'], 'never 的 c 与未到期的 d 不应出现；同一会话不应出现在多天')
    for (const x of all) assert.equal(all.filter((y) => y.id === x.id).length, 1, `会话 ${x.id} 跨天重复出现`)
    const day0 = forecast[0], day1 = forecast[1]
    assert.deepEqual(day0.items.map((x) => x.id), ['a'])
    assert.deepEqual(day1.items.map((x) => x.id), ['b'])
    assert.equal(day0.items[0].dueAt, now - 20 * HOUR + 24 * HOUR)
    assert.equal(day0.items[0].reason, 'archived-grace')
    assert.equal(day1.items[0].dueAt, now - HOUR + 24 * HOUR)
    assert.equal(forecast.reduce((n, d) => n + d.count, 0), 2)
    assert.equal(forecast.reduce((n, d) => n + d.bytes, 0), 3000, '跨天字节合计不能把同一会话重复相加')
    assert.equal(out.totals.bytes, 10000, '总占用仍统计全部会话（1000+2000+3000+4000），与预测窗口去重无关')
    assert.equal(out.totals.cleanableBytes, 0, 'a 还有 4 小时才满宽限，此刻不应算可清理')
    assert.equal(out.totals.workspaces, 2)
    assert.equal(out.totals.sessions, 4)
    assert.equal(out.totals.archived, 3)
    // /forecast 兼容接口与 /insights.forecast 同口径（同一 now）
    const direct = buildForecast(f.paths, cfg, now)
    assert.equal(direct.ok, true)
    assert.deepEqual(direct.forecast, forecast)
    assert.deepEqual(direct.totals, { count: 2, bytes: 3000 })
  } finally { f.cleanup() }
})

test('预测：未归档取 idle 与 自动归档+宽限 的较早者；纯自动归档必须加上宽限期；闲置未启用不预测', () => {
  const now = localNoon(2026, 6, 10)
  const f = fixture({
    archived: [],
    workspaces: [
      { path: 'C:\\Work\\Auto', title: 'Auto', sessionIds: ['auto', 'both'] },
      { path: 'C:\\Work\\Idle', title: 'Idle', sessionIds: ['idle'] },
    ],
    sessions: [
      { id: 'idle', size: 1100, mtime: now - 10 * DAY },
      { id: 'auto', size: 1200, mtime: now - 3 * DAY },
      { id: 'both', size: 1300, mtime: now - 10 * DAY },
    ],
    state: {},
  })
  try {
    // 1) 纯自动归档（闲置删除关闭）：工作区规则 autoArchiveDays=1，到期归档时刻后还要再等 24h 宽限期
    const autoOnly = baseConfig({
      graceHours: 24, idleDays: 0, idleIncludeActive: false, autoArchiveDays: 0, keepRecent: 0,
      workspaceRules: [
        { path: 'C:\\Work\\Auto', autoArchiveDays: 1 },
        { path: 'C:\\Work\\Idle', autoArchiveDays: 1 },
      ],
    })
    const out1 = buildForecast(f.paths, autoOnly, now)
    assert.equal(out1.ok, true)
    assert.equal(out1.forecast.length, 7)
    const m1 = new Map(out1.forecast.flatMap((d) => d.items).map((x) => [x.id, x]))
    assert.equal(m1.size, 3)
    assert.equal(m1.get('auto').reason, 'auto-archive-grace')
    assert.equal(m1.get('auto').dueAt, now - 3 * DAY + 1 * DAY + 24 * HOUR, '自动归档后还要加上 graceHours')
    assert.equal(m1.get('auto').label, '自动归档后宽限 24 小时')
    assert.equal(m1.get('idle').reason, 'auto-archive-grace')
    assert.equal(m1.get('idle').dueAt, now - 10 * DAY + 1 * DAY + 24 * HOUR)
    assert.ok(m1.get('idle').dueAt < now, '已过自动归档+宽限的按过期归入今天')
    assert.equal(m1.get('auto').dueAt, now - DAY, 'auto：mtime now-3d + 自动归档 1d + 宽限 1d = now-1d，仍在今天')
    assert.deepEqual(out1.forecast[0].items.map((x) => x.id).sort(), ['auto', 'both', 'idle'])

    // 2) 闲置删除与自动归档同时生效：取较早者
    const mixed = baseConfig({
      graceHours: 24, idleDays: 3, idleIncludeActive: true, autoArchiveDays: 0, keepRecent: 0,
      workspaceRules: [
        { path: 'C:\\Work\\Auto', autoArchiveDays: 1 }, // 自动归档 1 天 + 宽限 1 天 = 2 天
        { path: 'C:\\Work\\Idle', autoArchiveDays: 0 }, // 仅闲置 3 天生效
      ],
    })
    const out2 = buildForecast(f.paths, mixed, now)
    const m2 = new Map(out2.forecast.flatMap((d) => d.items).map((x) => [x.id, x]))
    assert.equal(m2.get('idle').reason, 'idle')
    assert.equal(m2.get('idle').dueAt, now - 10 * DAY + 3 * DAY, '闲置到期时刻 = mtime + idleDays')
    // auto：闲置到期 now-3d+3d=now；自动归档+宽限 now-3d+1d+24h=now-1d（更早）→ 取 auto-archive-grace
    assert.equal(m2.get('auto').reason, 'auto-archive-grace')
    assert.equal(m2.get('auto').dueAt, now - 3 * DAY + 1 * DAY + 24 * HOUR)
    // both：闲置到期 now-7d；自动归档+宽限 now-8d（更早）→ 取 auto-archive-grace
    assert.equal(m2.get('both').reason, 'auto-archive-grace')
    assert.equal(m2.get('both').dueAt, now - 10 * DAY + 1 * DAY + 24 * HOUR)

    // 3) 关闭闲置删除后只剩自动归档+宽限；Idle 工作区规则 autoArchiveDays=0 且无闲置删除 → 无到期时间，不预测
    const noIdle = buildForecast(f.paths, { ...mixed, idleIncludeActive: false }, now)
    const autoItems = noIdle.forecast.flatMap((d) => d.items)
    assert.equal(autoItems.length, 2)
    assert.ok(autoItems.every((x) => x.reason === 'auto-archive-grace'))
    assert.deepEqual(autoItems.map((x) => x.id).sort(), ['auto', 'both'])
    assert.equal(noIdle.totals.count, 2)
    assert.equal(noIdle.forecast.flatMap((d) => d.items).find((x) => x.id === 'auto').dueAt, now - 3 * DAY + 1 * DAY + 24 * HOUR)
  } finally { f.cleanup() }
})

test('预测：已归档窗口取 seen+宽限；seen 缺省/非正/未来异常按 now 起算；旧 session- 键兼容；过期 overdue 归入今天；never 永不出现；全程只读', () => {
  const now = localNoon(2026, 6, 10)
  const f = fixture({
    archived: ['a', 'b', 'c', 'd', 'e', 'f'],
    workspaces: [
      { path: 'C:\\Work\\One', title: 'One', sessionIds: ['a', 'b', 'c', 'd', 'e'] },
      { path: 'C:\\Work\\Two', title: 'Two', sessionIds: ['f'] },
    ],
    sessions: [
      { id: 'a', size: 1000, mtime: now - 2 * DAY },
      { id: 'b', size: 2000, mtime: now - 2 * DAY },
      { id: 'c', size: 3000, mtime: now - 2 * DAY },
      { id: 'd', size: 4000, mtime: now - 2 * DAY },
      { id: 'e', size: 5000, mtime: now - 2 * DAY },
      { id: 'f', size: 6000, mtime: now - 2 * DAY },
    ],
    state: { seen: { a: now - 23 * HOUR, c: now - 25 * HOUR, d: now + 5 * DAY, f: now - 25 * HOUR, 'session-e': now - 25 * HOUR } },
  })
  try {
    const cfg = baseConfig({
      graceHours: 24,
      workspaceRules: [
        { path: 'C:\\Work\\One', graceHours: 24 },
        { path: 'C:\\Work\\Two', never: true, graceHours: 1 },
      ],
    })
    const rawBefore = fs.readFileSync(f.paths.stateFile, 'utf8')
    const out = buildInsights(f.paths, cfg, 7, now)
    const direct = buildForecast(f.paths, cfg, now)
    assert.equal(out.ok, true)
    assert.equal(direct.ok, true)
    for (const forecast of [out.forecast, direct.forecast]) {
      const items = forecast.flatMap((d) => d.items)
      const byId = new Map(items.map((x) => [x.id, x]))
      assert.deepEqual([...byId.keys()].sort(), ['a', 'b', 'c', 'd', 'e'], 'f 命中 never 不得出现；每个会话只出现一次')
      assert.equal(byId.get('a').dueAt, now - 23 * HOUR + 24 * HOUR)
      assert.equal(byId.get('b').dueAt, now + 24 * HOUR, 'seen 缺省按 now+grace')
      assert.equal(byId.get('c').dueAt, now - 25 * HOUR + 24 * HOUR, '已过期未清理的按原 seen+grace')
      assert.equal(byId.get('d').dueAt, now + 24 * HOUR, '未来异常 seen 按 now+grace')
      assert.equal(byId.get('e').dueAt, now - 25 * HOUR + 24 * HOUR, '兼容 state.seen["session-<id>"] 旧键')
      assert.ok(byId.get('c').dueAt < now && byId.get('e').dueAt < now)
      // a：now-23h+24h=now+1h 也在今天；c/e 已过期同样归入今天（不丢出 7 天窗口）
      assert.deepEqual(forecast[0].items.map((x) => x.id).sort(), ['a', 'c', 'e'])
      for (const x of forecast.flatMap((d) => d.items)) assert.equal(x.reason, 'archived-grace')
    }
    // c+e 已到真实可清理时间；a/b/d 尚在宽限
    assert.equal(out.totals.cleanableBytes, 3000 + 5000)
  } finally { f.cleanup() }
})

test('洞察：registry 缺失/损坏或 state.json 损坏都显式 blocked，不静默给出全空/失真数据，也不改写状态；state.json 缺失是正常空状态', () => {
  const now = localNoon(2026, 6, 10)
  const cfg = baseConfig({ graceHours: 24 })
  const baseSessions = [{ id: 'a', size: 1000, mtime: now - 3 * DAY }]

  const goodState = fixture({ sessions: baseSessions, archived: ['a'], state: { seen: { a: now - 25 * HOUR } } })
  try {
    const a = buildInsights(goodState.paths, cfg, 7, now)
    assert.equal(a.ok, true)
    assert.equal(a.totals.sessions, 1)
    // state.json 不存在（插件尚未跑过）→ 正常空状态，仍能展示占用
    fs.rmSync(goodState.paths.stateFile)
    const b = buildInsights(goodState.paths, cfg, 7, now)
    assert.equal(b.ok, true)
    assert.equal(b.totals.sessions, 1)
    assert.equal(b.totals.cleanableBytes, 0, '缺 seen 时按 now 起算宽限，不能当作已到期')
    // state.json 内容为合法 JSON 但不是对象 → blocked
    fs.writeFileSync(goodState.paths.stateFile, '[1,2]')
    const c = buildInsights(goodState.paths, cfg, 7, now)
    assert.equal(c.ok, false)
    assert.equal(c.blocked, true)
    assert.match(c.error, /state\.json/)
  } finally { goodState.cleanup() }

  // 损坏的 state：不能退化为空状态；不能覆盖文件
  const badState = fixture({ sessions: baseSessions, archived: ['a'], stateRaw: '{"seen": {"a": 123,,}' })
  try {
    const before = fs.readFileSync(badState.paths.stateFile, 'utf8')
    for (const out of [buildInsights(badState.paths, cfg, 7, now), buildForecast(badState.paths, cfg, now)]) {
      assert.equal(out.ok, false)
      assert.equal(out.blocked, true)
      assert.equal(out.complete, false)
      assert.match(out.error, /无法读取插件状态（state\.json）/)
      assert.match(out.error, /不是合法 JSON/)
      assert.equal(out.workspaces, undefined)
      assert.equal(out.forecast, undefined)
    }
    assert.equal(fs.readFileSync(badState.paths.stateFile, 'utf8'), before, '读取失败不得改写损坏的状态文件')
  } finally { badState.cleanup() }

  // registry 缺失
  const noRegistry = fixture({ sessions: baseSessions, state: { seen: {} } })
  try {
    fs.rmSync(noRegistry.paths.registry)
    const out = buildInsights(noRegistry.paths, cfg, 7, now)
    assert.equal(out.ok, false)
    assert.equal(out.blocked, true)
    assert.match(out.error, /workspace\.json/)
    const direct = buildForecast(noRegistry.paths, cfg, now)
    assert.equal(direct.ok, false)
    assert.equal(direct.blocked, true)
  } finally { noRegistry.cleanup() }

  // registry 损坏（非法 JSON）
  const badRegistry = fixture({ sessions: baseSessions, registryRaw: '{not json', state: { seen: {} } })
  try {
    const out = buildInsights(badRegistry.paths, cfg, 7, now)
    assert.equal(out.ok, false)
    assert.equal(out.blocked, true)
    assert.match(out.error, /workspace\.json/)
    assert.equal(buildForecast(badRegistry.paths, cfg, now).ok, false)
  } finally { badRegistry.cleanup() }
})

test('usageHistory：正常零目标轮次也在同一次状态写入里 upsert 当日样本，同日替换不重复、保留历史日', async () => {
  const now = Date.now()
  const today = usageDayKey(now)
  const f = fixture({
    sessions: [{ id: 'keep', size: 2048, mtime: now - 3 * DAY }],
    archived: [],
    state: {
      version: 1, seen: {}, retry: {},
      usageHistory: [
        { day: '2020-01-02', at: 1, totalBytes: 77, sessions: 2 },
        { day: today, at: now - HOUR, totalBytes: 42, sessions: 9 },
      ],
    },
  })
  try {
    const out = await runCleanup(f, { graceHours: 24 })
    assert.equal(out.ok, true)
    assert.equal(out.deleted, 0)
    const st = readStateFile(f)
    assert.equal(st.usageHistory.length, 2, '同日只保留一条，历史日不能丢')
    assert.equal(st.usageHistory[0].day, '2020-01-02')
    assert.deepEqual(st.usageHistory[0], { day: '2020-01-02', at: 1, totalBytes: 77, sessions: 2 })
    const last = st.usageHistory[1]
    assert.equal(last.day, today)
    assert.ok(Number.isFinite(last.at) && last.at >= now - 5000)
    assert.equal(last.totalBytes, dirSizeDeep(f.dirs.keep))
    assert.equal(last.sessions, 1)
    assert.ok(st.lastRun && Number.isFinite(st.lastRun.at), '同一次写入里 lastRun 也更新了')
    // upsert helper 保留最近 90 天
    let st2 = { usageHistory: [] }
    for (let i = 0; i < 100; i++) st2 = { usageHistory: upsertUsageSample(st2, { day: `2026-day-${String(i).padStart(3, '0')}`, totalBytes: i, sessions: 1 }) }
    assert.equal(st2.usageHistory.length, 90)
    assert.equal(st2.usageHistory[0].totalBytes, 10)
    assert.equal(st2.usageHistory[89].totalBytes, 99)
  } finally { f.cleanup() }
})

test('usageHistory：actionable=0（全部被保护跳过）与 maxDeletesPerRun=0 观察轮次都写入当日样本', async () => {
  const now = Date.now()
  // 已归档且已过宽限，但日志刚写入 → 活跃保护跳过 → actionable=0
  const busy = fixture({
    sessions: [{ id: 'busy', size: 1500, mtime: now - 1000 }],
    archived: ['busy'],
    state: { seen: { busy: now - 10 * HOUR } },
  })
  try {
    const out = await runCleanup(busy, { graceHours: 1, protectActiveMinutes: 5 })
    assert.equal(out.deleted, 0)
    assert.equal(out.summary.reasons.active, 1)
    assert.equal(fs.existsSync(busy.dirs.busy), true)
    const st = readStateFile(busy)
    assert.equal(st.usageHistory.length, 1)
    assert.equal(st.usageHistory[0].day, usageDayKey(now))
    assert.equal(st.usageHistory[0].sessions, 1)
    assert.equal(st.usageHistory[0].totalBytes, dirSizeDeep(busy.dirs.busy))
    assert.ok(Number.isFinite(st.usageHistory[0].at) && Number.isFinite(st.lastRun.at), '样本与 lastRun 在同一笔写入')
    assert.ok(Math.abs(st.usageHistory[0].at - st.lastRun.at) < 5000)
  } finally { busy.cleanup() }

  // maxDeletesPerRun=0：只观察不删，但仍属正常清理轮次
  const observe = fixture({
    sessions: [{ id: 'old', size: 1200, mtime: now - 10 * DAY }],
    archived: ['old'],
    state: { seen: { old: now - 10 * HOUR } },
  })
  try {
    const registry = { available: () => true, archivedSessionIds: ['old'], remove: async () => ({ ok: true, changed: true }) }
    const out = await runCleanup(observe, { graceHours: 1, maxDeletesPerRun: 0 }, { ctx: { get: () => undefined }, registry })
    assert.equal(out.deleted, 0)
    assert.equal(out.ok, true)
    assert.equal(fs.existsSync(observe.dirs.old), true, 'maxDeletesPerRun=0 不得删除')
    const st = readStateFile(observe)
    assert.equal(st.usageHistory.length, 1)
    assert.equal(st.usageHistory[0].day, usageDayKey(now))
    assert.equal(st.usageHistory[0].sessions, 1)
    assert.equal(st.usageHistory[0].totalBytes, dirSizeDeep(observe.dirs.old))
  } finally { observe.cleanup() }
})

test('usageHistory：真实删除轮次的最终写入记录删除后的用量；dryRun / blocked / aborted 不写样本', async () => {
  const now = Date.now()
  // 正常删除轮次（注入假 registry，避免接触真实宿主）
  const del = fixture({
    sessions: [{ id: 'gone', size: 4096, mtime: now - 2 * HOUR }],
    archived: ['session-gone'],
    state: { seen: { gone: now - 2 * HOUR } },
  })
  try {
    const removed = []
    const registry = {
      available: () => true,
      archivedSessionIds: ['session-gone'],
      remove: async (ids) => { removed.push(...ids); return { ok: true, changed: true } },
    }
    const out = await runCleanup(del, { graceHours: 1, maxDeletesPerRun: 5, protectActiveMinutes: 0 }, { ctx: { get: () => undefined }, registry })
    assert.equal(out.deleted, 1)
    assert.equal(fs.existsSync(del.dirs.gone), false)
    assert.deepEqual(removed, ['gone'])
    const st = readStateFile(del)
    assert.equal(st.usageHistory.length, 1)
    assert.equal(st.usageHistory[0].day, usageDayKey(now))
    assert.equal(st.usageHistory[0].sessions, 0, '删除后样本反映当前实际用量')
    assert.equal(st.usageHistory[0].totalBytes, 0)
    assert.equal(st.lastRun.deleted, 1)
    assert.equal(st.history.length, 1)
  } finally { del.cleanup() }

  // dryRun：不删也不写 usageHistory
  const dry = fixture({
    sessions: [{ id: 'x', size: 500, mtime: now - 2 * HOUR }],
    archived: ['x'],
    state: { seen: { x: now - 2 * HOUR }, usageHistory: [{ day: '2020-01-01', totalBytes: 9, sessions: 1 }], lastRun: { at: 1 } },
  })
  try {
    const before = fs.readFileSync(dry.paths.stateFile, 'utf8')
    const out = await runCleanup(dry, { graceHours: 1, dryRun: true })
    assert.equal(out.deleted, 0)
    assert.equal(fs.existsSync(dry.dirs.x), true)
    assert.equal(fs.readFileSync(dry.paths.stateFile, 'utf8'), before, 'dryRun 不得改状态文件')
  } finally { dry.cleanup() }

  // blocked（workspaceRulesInvalid）：保留 old lastRun 语义，但不写 usageHistory
  const blocked = fixture({
    sessions: [{ id: 'y', size: 500, mtime: now - 2 * HOUR }],
    archived: ['y'],
    state: { seen: { y: now - 2 * HOUR }, usageHistory: [{ day: '2020-01-01', totalBytes: 9, sessions: 1 }] },
  })
  try {
    const out = await runCleanup(blocked, { graceHours: 1, workspaceRulesInvalid: true })
    assert.equal(out.blocked, true)
    assert.equal(out.ok, false)
    const st = readStateFile(blocked)
    assert.deepEqual(st.usageHistory, [{ day: '2020-01-01', totalBytes: 9, sessions: 1 }], 'blocked 轮次不写样本')
    assert.equal(fs.existsSync(blocked.dirs.y), true)
  } finally { blocked.cleanup() }

  // aborted（运行锁刚失效）：直接中止，不写 usageHistory / lastRun
  const abort = fixture({
    sessions: [{ id: 'z', size: 500, mtime: now - 2 * HOUR }],
    archived: ['z'],
    state: { seen: { z: now - 2 * HOUR }, usageHistory: [{ day: '2020-01-01', totalBytes: 9, sessions: 1 }], lastRun: { at: 1 } },
  })
  try {
    const before = fs.readFileSync(abort.paths.stateFile, 'utf8')
    const lease = { assertHeld() { throw new Error('lock lost') } }
    const out = await runCleanup(abort, { graceHours: 1 }, { ctx: { get: () => undefined }, lease })
    assert.equal(out.aborted, true)
    assert.equal(fs.readFileSync(abort.paths.stateFile, 'utf8'), before, 'aborted 不得写样本')
  } finally { abort.cleanup() }
})

async function startApi(f, cfg) {
  let handler = null
  const ctx = { effect: (fn) => { const d = fn(); return d } }
  registerApiRoutes({
    ctx,
    webServer: { register: (registered) => { handler = registered.handler; return () => {} } },
    effectiveConfig: cfg,
    protectionErrors: [],
    paths: f.paths,
    logger: quietLogger,
  })
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/auto-archive-cleaner/api/`
  async function get(action) {
    const res = await fetch(base + action)
    const text = await res.text()
    let payload = null
    try { payload = text ? JSON.parse(text) : null } catch {}
    return { status: res.status, payload }
  }
  return { get, close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.() }) }
}

test('HTTP：GET /insights 增量返回 forecast（与 /forecast 同口径），且读取失败时显式 ok:false/blocked', async () => {
  const now = Date.now()
  const f = fixture({
    sessions: [{ id: 'a', size: 1024, mtime: now - 3 * DAY }],
    archived: ['a'],
    state: { seen: { a: now - 25 * HOUR } },
  })
  let api = await startApi(f, baseConfig({ graceHours: 24 }))
  try {
    const ins = await api.get('insights?days=14')
    assert.equal(ins.status, 200)
    assert.equal(ins.payload.ok, true)
    assert.equal(ins.payload.days, 14, 'buildInsights 应返回实际 days')
    assert.ok(Array.isArray(ins.payload.forecast), '/insights 必须带 forecast 数组')
    assert.equal(ins.payload.forecast.length, 7)
    assert.equal(ins.payload.forecast.reduce((n, d) => n + d.count, 0), 1)
    assert.ok(ins.payload.forecast[0].items.some((x) => x.id === 'a' && x.reason === 'archived-grace'))
    assert.ok(ins.payload.totals.cleanableBytes > 0)
    const fc = await api.get('forecast')
    assert.equal(fc.status, 200)
    assert.equal(fc.payload.ok, true)
    assert.deepEqual(fc.payload.forecast, ins.payload.forecast, '/forecast 兼容接口应与 /insights.forecast 一致')
    assert.deepEqual(fc.payload.totals, { count: 1, bytes: 1024 })
    // 无 days 时默认 7
    const def = await api.get('insights')
    assert.equal(def.payload.days, 7)

    // state.json 损坏 → 两个端点都显式 blocked，不再返回 ok:true 的假数据
    fs.writeFileSync(f.paths.stateFile, '{broken')
    for (const action of ['insights', 'forecast']) {
      const r = await api.get(action)
      assert.equal(r.payload.ok, false, `${action} 应报错`)
      assert.equal(r.payload.blocked, true, `${action} 应 blocked`)
      assert.match(r.payload.error, /state\.json/)
      assert.equal(r.payload.forecast, undefined)
    }
    assert.equal(fs.readFileSync(f.paths.stateFile, 'utf8'), '{broken', '读取失败不得覆盖状态文件')

    // registry 损坏 → 两个端点都显式 blocked
    fs.rmSync(f.paths.stateFile)
    fs.writeFileSync(f.paths.registry, 'not-json')
    for (const action of ['insights', 'forecast']) {
      const r = await api.get(action)
      assert.equal(r.payload.ok, false, `${action} 应报错`)
      assert.equal(r.payload.blocked, true)
      assert.match(r.payload.error, /workspace\.json/)
    }
  } finally {
    await api.close()
    f.cleanup()
  }
})

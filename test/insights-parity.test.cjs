'use strict'

/**
 * 预测必须等于“实际清理会删什么”：保护、keepRecent、退避、当前会话与预测共用同一口径。
 * 全部在 os.tmpdir 临时 DSH home 中执行，不触碰真实数据。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { resolvePaths } = require('../lib/paths.js')
const { buildInsights, buildForecast } = require('../lib/insights.js')
const { cleanup } = require('../lib/cleanup.js')

const DAY = 86_400_000
const quietLogger = { info() {}, warn() {}, error() {} }

function makeHome(spec) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aac-insights-parity-'))
  const paths = resolvePaths({ home })
  const workspaces = new Map()
  const dirs = new Map()
  for (const item of spec.sessions) {
    const ws = item.ws || { path: 'C:\\Work\\Keep', title: 'Keep' }
    const key = ws.path
    if (!workspaces.has(key)) workspaces.set(key, { ...ws, sessionIds: [] })
    workspaces.get(key).sessionIds.push(item.id)
    const dir = path.join(paths.sessions, '--w--', item.id)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'session.v4.jsonl.zstd')
    fs.writeFileSync(file, Buffer.alloc(item.size || 1000, 122))
    const t = new Date(spec.now + item.age)
    fs.utimesSync(file, t, t)
    dirs.set(item.id, dir)
  }
  fs.mkdirSync(path.dirname(paths.registry), { recursive: true })
  fs.writeFileSync(paths.registry, JSON.stringify({
    global: { archivedSessionIds: spec.archived || [] },
    tables: { workspaces: [...workspaces.values()] },
  }))
  if (spec.state) {
    fs.mkdirSync(path.dirname(paths.stateFile), { recursive: true })
    fs.writeFileSync(paths.stateFile, JSON.stringify(spec.state))
  }
  return { home, paths, dirs, remove: () => fs.rmSync(home, { recursive: true, force: true }) }
}

function config(over = {}) {
  return {
    enabled: true, graceHours: 24, dryRun: false, idleDays: 7, idleIncludeActive: true, maxDeletesPerRun: 50,
    keepRecent: 0, protect: null, trashDays: 0, maxTotalMB: 0, maxTotalGB: 0, minFreeGB: 0, autoArchiveDays: 0,
    protectActiveMinutes: 5, restoreProtectHours: 24, workspaceRules: [], workspaceRulesInvalid: false, ...over,
  }
}

function makeRegistry(f) {
  const load = () => JSON.parse(fs.readFileSync(f.paths.registry, 'utf8'))
  const save = (json) => fs.writeFileSync(f.paths.registry, JSON.stringify(json))
  const registry = {
    async list() {
      return load().tables.workspaces.map((ws) => ({
        id: ws.path,
        path: ws.path,
        title: ws.title,
        sessionIds: Array.isArray(ws.sessionIds) ? ws.sessionIds.slice() : [],
        async attachSession(raw) {
          const json = load()
          const row = json.tables.workspaces.find((item) => item.path === ws.path)
          if (!Array.isArray(row.sessionIds)) row.sessionIds = []
          if (!row.sessionIds.includes(raw)) row.sessionIds.unshift(raw)
          save(json)
        },
        async detachSession(raw) {
          const json = load()
          const row = json.tables.workspaces.find((item) => item.path === ws.path)
          row.sessionIds = (Array.isArray(row.sessionIds) ? row.sessionIds : []).filter((id) => id !== raw)
          save(json)
        },
      }))
    },
    async archiveSession(raw) {
      const json = load()
      if (!Array.isArray(json.global.archivedSessionIds)) json.global.archivedSessionIds = []
      if (!json.global.archivedSessionIds.includes(raw)) json.global.archivedSessionIds.push(raw)
      save(json)
    },
    async unarchiveSession(raw) {
      const json = load()
      json.global.archivedSessionIds = (json.global.archivedSessionIds || []).filter((id) => id !== raw)
      save(json)
    },
  }
  Object.defineProperty(registry, 'archivedSessionIds', {
    enumerable: true,
    get() { return (load().global.archivedSessionIds || []).slice() },
  })
  return registry
}

test('预测不把白名单、恢复保护、当前会话、活跃写入、退避中的会话算作可清理，且与实际删除一致', async () => {
  const now = Date.now()
  const keep = { path: 'C:\\Work\\Keep', title: 'Keep' }
  const f = makeHome({
    now,
    archived: ['ar'],
    sessions: [
      { id: 'allowed', age: -10 * DAY, ws: keep },
      { id: 'wl', age: -10 * DAY, ws: keep },
      { id: 'rest', age: -10 * DAY, ws: keep },
      { id: 'cur', age: -10 * DAY, ws: keep },
      { id: 'act', age: -60_000, ws: keep },
      { id: 'ar', age: -10 * DAY, ws: keep },
      { id: 'backoff', age: -10 * DAY, ws: keep },
      { id: 'titleProtected', age: -10 * DAY, ws: { path: 'C:\\Work\\Titled', title: 'ProtectedTitle' } },
      { id: 'pathProtected', age: -10 * DAY, ws: { path: 'C:\\Work\\PathProtected', title: 'P' } },
    ],
    state: {
      seen: { ar: now - 2 * DAY },
      restored: { rest: now - 3_600_000, ar: now - 3_600_000 },
      retry: { backoff: now + 3_600_000 },
    },
  })
  try {
    const cfg = config({
      idleDays: 7,
      protect: { ids: ['^wl$'], titles: ['^ProtectedTitle$'], workspaces: ['C:\\Work\\PathProtected'] },
      protectActiveMinutes: 5,
      restoreProtectHours: 24,
    })
    const registry = makeRegistry(f)
    const ctx = {
      get: (name) => name === 'sessions' ? { list: () => [{ id: 'cur' }] } : name === 'workspaceRegistry' ? registry : undefined,
    }
    const before = buildInsights(f.paths, cfg, 7, now, ctx)
    assert.equal(before.ok, true)
    assert.equal(before.totals.sessions, 9)
    assert.equal(before.totals.cleanableBytes, 1000, '只有 allowed 此刻可清理')
    assert.equal(before.forecast.reduce((n, d) => n + d.count, 0), 1, '7 天预测只应出现 allowed')
    const allItems = before.forecast.flatMap((d) => d.items.map((x) => x.id))
    assert.deepEqual(allItems, ['allowed'])
    const fc = buildForecast(f.paths, cfg, now, ctx)
    assert.deepEqual(fc.totals, { count: 1, bytes: 1000 })
    assert.equal(fc.forecast.reduce((n, d) => n + d.count, 0), 1, '预测与洞察必须同口径')

    const res = await cleanup(quietLogger, cfg, f.paths, { ctx })
    assert.equal(res.ok, true, `cleanup blocked: ${res.error || res.note || JSON.stringify(res.registry || {})}`)
    assert.deepEqual(res.deletedIds, ['allowed'], '实际清理也只应删除 allowed')
    for (const id of ['wl', 'rest', 'cur', 'act', 'ar', 'backoff', 'titleProtected', 'pathProtected']) {
      assert.equal(fs.existsSync(f.dirs.get(id)), true, `${id} 不应被删除`)
    }
    const after = buildInsights(f.paths, cfg, 7, Date.now(), ctx)
    assert.equal(after.totals.cleanableBytes, 0, '清理后不应仍显示剩余受保护会话可清理')
    assert.equal(after.forecast.reduce((n, d) => n + d.count, 0), 0)
  } finally { f.remove() }
})

test('keepRecent 取该工作区全部非归档会话的最近 N 个：未到期的更新会话也占名额', async () => {
  const now = Date.now()
  const f = makeHome({
    now,
    sessions: [
      { id: 'fresh', age: -3_600_000 },
      { id: 'mid', age: -10 * DAY },
      { id: 'old', age: -20 * DAY },
    ],
    state: { seen: {}, restored: {}, retry: {} },
  })
  try {
    const cfg = config({ idleDays: 7, idleIncludeActive: true, keepRecent: 1, protectActiveMinutes: 0 })
    const before = buildInsights(f.paths, cfg, 7, now)
    assert.equal(before.totals.cleanableBytes, 2000, '最近 1 个是 fresh；mid 与 old 都已到期，不该被误保留')
    assert.deepEqual(before.forecast.flatMap((d) => d.items.map((x) => x.id)).sort(), ['mid', 'old'])
    assert.equal(buildForecast(f.paths, cfg, now).totals.count, 2)

    const ctx = { get: (name) => name === 'workspaceRegistry' ? makeRegistry(f) : undefined }
    const res = await cleanup(quietLogger, cfg, f.paths, { ctx })
    assert.equal(res.ok, true, `cleanup blocked: ${res.error || res.note || JSON.stringify(res.registry || {})}`)
    assert.deepEqual([...res.deletedIds].sort(), ['mid', 'old'], '最近 1 个是 fresh，mid 与 old 都应删除')
    assert.equal(fs.existsSync(f.dirs.get('old')), false)
    assert.equal(fs.existsSync(f.dirs.get('mid')), false)
    assert.equal(fs.existsSync(f.dirs.get('fresh')), true)
    const after = buildInsights(f.paths, cfg, 7, Date.now())
    assert.equal(after.totals.cleanableBytes, 0, '只剩 fresh 且未到闲置期，清理后不应还有可清理字节')
    assert.equal(after.forecast.reduce((n, d) => n + d.count, 0), 0)
  } finally { f.remove() }
})

test('自动归档路径同样按全部会话计算 keepRecent，预测与实际归档集合一致', async () => {
  const now = Date.now()
  const ws = { path: 'C:\\Work\\Auto', title: 'Auto' }
  const f = makeHome({
    now,
    sessions: [
      { id: 'fresh', age: -3_600_000, ws },
      { id: 'mid', age: -5 * DAY, ws },
      { id: 'old', age: -10 * DAY, ws },
    ],
    state: { seen: {}, restored: {}, retry: {} },
  })
  try {
    const cfg = config({ idleDays: 0, idleIncludeActive: false, autoArchiveDays: 2, graceHours: 24, keepRecent: 1, protectActiveMinutes: 0 })
    const before = buildInsights(f.paths, cfg, 7, now)
    assert.equal(before.totals.cleanableBytes, 0, '自动归档先归档、再等宽限；此刻尚未归档的会话不算当前可清理字节')
    assert.deepEqual(before.forecast.flatMap((d) => d.items.map((x) => x.id)).sort(), ['mid', 'old'])
    assert.ok(before.forecast.every((d) => d.items.every((x) => x.dueAt >= now + 24 * 3_600_000 - 1000)), '最早删除应为首次归档成功后 + 宽限期')
    const ctx = { get: (name) => name === 'workspaceRegistry' ? makeRegistry(f) : undefined }
    const res = await cleanup(quietLogger, cfg, f.paths, { ctx })
    assert.equal(res.ok, true, `cleanup blocked: ${res.error || res.note || JSON.stringify(res.registry || {})}`)
    const registry = JSON.parse(fs.readFileSync(f.paths.registry, 'utf8'))
    const archived = (registry.global.archivedSessionIds || []).map((id) => String(id).replace(/^session-/, '')).sort()
    assert.deepEqual(archived, ['mid', 'old'], 'fresh 占唯一保留名额，mid 与 old 都应归档')
    for (const id of ['fresh', 'mid', 'old']) assert.equal(fs.existsSync(f.dirs.get(id)), true, '自动归档不删除文件')
    const after = buildInsights(f.paths, cfg, 7, Date.now())
    assert.equal(after.totals.cleanableBytes, 0, '刚归档还在宽限期，不能立刻显示可清理')
    assert.equal(after.forecast.reduce((n, d) => n + d.count, 0), 2, '宽限期满后 mid 与 old 才会被预测删除')
  } finally { f.remove() }
})

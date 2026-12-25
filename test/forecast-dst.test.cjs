'use strict'

// 美东 2026-03-08 02:00 进入夏令时；3 月 8 日只有 23 小时。
process.env.TZ = 'America/New_York'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { resolvePaths } = require('../lib/paths.js')
const { buildInsights, buildForecast } = require('../lib/insights.js')

test('预测按本地自然日分桶：DST 切换周不提前一天，也不越过 7 个本地日边界', () => {
  const now = Date.parse('2026-03-08T04:30:00.000Z') // 本地 2026-03-07 23:30 EST
  const sd = new Date(now)
  assert.equal(sd.getTimezoneOffset(), 300, '测试进程应运行在美东冬令时')
  assert.equal(sd.getDate(), 7)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aac-dst-forecast-'))
  const paths = resolvePaths({ home })
  const dir = path.join(paths.sessions, '--w--', 'dst')
  fs.mkdirSync(dir, { recursive: true })
  const log = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(log, Buffer.alloc(777, 117))
  const old = new Date(now - 2 * 86_400_000)
  fs.utimesSync(log, old, old)
  fs.mkdirSync(path.dirname(paths.registry), { recursive: true })
  fs.writeFileSync(paths.registry, JSON.stringify({
    global: { archivedSessionIds: ['dst'] },
    tables: { workspaces: [{ path: 'C:\\Work\\Dst', title: 'Dst', sessionIds: ['dst'] }] },
  }))
  fs.mkdirSync(path.dirname(paths.stateFile), { recursive: true })
  // seen = now，graceHours = 24 → 真实到期 = 2026-03-09T04:30Z（本地 3 月 9 日 00:30 EDT）
  fs.writeFileSync(paths.stateFile, JSON.stringify({ version: 1, seen: { dst: now }, restored: {}, retry: {}, pendingCleanup: [], history: [], usageHistory: [] }))
  try {
    const cfg = {
      enabled: true, graceHours: 24, dryRun: false, idleDays: 0, idleIncludeActive: false, maxDeletesPerRun: 5,
      keepRecent: 0, protect: null, trashDays: 0, maxTotalMB: 0, maxTotalGB: 0, minFreeGB: 0, autoArchiveDays: 0,
      protectActiveMinutes: 0, restoreProtectHours: 24, workspaceRules: [], workspaceRulesInvalid: false,
    }
    const out = buildForecast(paths, cfg, now)
    assert.equal(out.ok, true)
    assert.equal(out.forecast.length, 7)
    assert.deepEqual(out.forecast.map((d) => d.date), ['2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13'])
    assert.equal(out.forecast[0].endAt - out.forecast[0].startAt, 24 * 3_600_000)
    assert.equal(out.forecast[1].startAt, Date.parse('2026-03-08T05:00:00.000Z'), '3 月 8 日零点 EST')
    assert.equal(out.forecast[1].endAt, Date.parse('2026-03-09T04:00:00.000Z'), '3 月 9 日零点 EDT，切换日实长 23 小时')
    assert.equal(out.forecast[1].endAt - out.forecast[1].startAt, 23 * 3_600_000)
    assert.deepEqual(out.forecast.map((d) => d.count), [0, 0, 1, 0, 0, 0, 0], '3/9 00:30 到期的会话必须在 3/9 桶，不能提前到 3/8')
    assert.equal(out.forecast[2].items[0].id, 'dst')
    assert.equal(out.forecast[2].items[0].dueAt, now + 86_400_000)
    assert.equal(out.forecast[2].items[0].dueAt, Date.parse('2026-03-09T04:30:00.000Z'))
    // /insights 内嵌 forecast 必须同桶。
    const insights = buildInsights(paths, cfg, 7, now)
    assert.deepEqual(insights.forecast.map((d) => d.count), [0, 0, 1, 0, 0, 0, 0])
    assert.equal(insights.totals.cleanableBytes, 0, '尚未到期')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

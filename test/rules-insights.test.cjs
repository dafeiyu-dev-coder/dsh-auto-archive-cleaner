const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { normalizeWorkspaceRules, resolveRule } = require('../lib/rules.js')
const { buildInsights, buildForecast } = require('../lib/insights.js')
const { validateConfigPatch } = require('../lib/config.js')

const DAY = 86400000
function fixture(opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aac-rules-'))
  const sessions = path.join(home, 'sessions'), root = path.join(sessions, '--w--')
  fs.mkdirSync(root, { recursive: true })
  const add = (id, age, extra = '') => {
    const d = path.join(root, id); fs.mkdirSync(d, { recursive: true })
    const log = path.join(d, 'session.v4.jsonl.zstd'); fs.writeFileSync(log, Buffer.from('x'.repeat(1000 + (extra ? 1000 : 0))))
    const t = new Date(Date.now() - age); fs.utimesSync(log, t, t)
  }
  add('a', 2 * DAY); add('b', 2 * DAY, 'big'); add('c', 10 * DAY)
  const archives = opts.archived || []
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
  fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({ global: { archivedSessionIds: archives }, tables: { workspaces: [{ path: 'C:\\W', title: '工作区 W', sessionIds: ['a', 'b', 'c'] }] } }))
  if (opts.state) fs.mkdirSync(path.dirname(path.join(home, 'auto-archive-cleaner', 'state.json')), { recursive: true })
  if (opts.state) fs.writeFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), JSON.stringify(opts.state))
  return { paths: { home, sessions, registry: path.join(home, 'storages', 'workspace.json'), stateFile: path.join(home, 'auto-archive-cleaner', 'state.json') }, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) }
}

test('工作区规则：校验、继承全局与 never/路径大小写', () => {
  const duplicate = normalizeWorkspaceRules([{ path: 'C:\\Work\\Demo\\' }, { path: 'c:/work/demo' }])
  assert.equal(duplicate.errors.length, 1)
  assert.equal(duplicate.rules.length, 0)
  const { rules, errors } = normalizeWorkspaceRules([{ path: 'C:\\Work\\Demo\\', never: true, idleDays: 3 }])
  assert.equal(errors.length, 0)
  assert.equal(rules.length, 1)
  assert.equal(resolveRule({ graceHours: 24, idleDays: 7 }, rules, 'c:\\work\\demo').never, true)
  assert.equal(resolveRule({ graceHours: 24, idleDays: 7 }, rules, 'c:\\work\\demo').idleDays, 3)
  assert.equal(resolveRule({ graceHours: 24, idleDays: 7 }, rules, 'D:\\Other').graceHours, 24)
  assert.equal(validateConfigPatch({ workspaceRules: [{ path: 'C:\\A', autoArchiveDays: 2 }] }, {}).ok, true)
  assert.equal(validateConfigPatch({ workspaceRules: [{ path: 'C:\\A', wat: 1 }] }, {}).ok, false)
})

test('预测：归档宽限与工作区自动归档都只读，never 不出现', () => {
  const f = fixture({ archived: ['c'], state: { seen: { c: Date.now() - 3 * 3600000 } } })
  try {
    const cfg = { idleDays: 0, idleIncludeActive: false, autoArchiveDays: 0, graceHours: 24, workspaceRules: [{ path: 'C:\\W', autoArchiveDays: 1, never: false }], idleIncludeActive: false }
    const out = buildForecast(f.paths, cfg)
    assert.equal(out.ok, true); assert.equal(out.forecast.length, 7)
    assert.ok(out.forecast.some((d) => d.items.some((x) => x.id === 'c' && x.reason === 'archived-grace')))
    assert.ok(out.forecast.flatMap((d) => d.items).some((x) => x.id === 'c'))
    const never = buildForecast(f.paths, { ...cfg, workspaceRules: [{ path: 'C:\\W', never: true }] })
    assert.equal(never.ok, true)
    assert.equal(never.totals.count, 0)
    assert.equal(fs.readdirSync(path.dirname(f.paths.stateFile), { withFileTypes: true }).length, 1)
  } finally { f.cleanup() }
})

test('用量洞察：工作区排行、总量、可清理量与历史趋势', () => {
  const f = fixture({ archived: ['c'], state: { usageHistory: [{ day: '2026-01-01', totalBytes: 10, sessions: 1 }] } })
  try {
    const out = buildInsights(f.paths, { graceHours: 24, idleDays: 1, idleIncludeActive: true, workspaceRules: [] }, 7)
    assert.equal(out.ok, true)
    assert.equal(out.totals.sessions, 3)
    assert.equal(out.totals.workspaces, 1)
    assert.equal(out.workspaces[0].title, '工作区 W')
    assert.equal(out.workspaces[0].sessions, 3)
    assert.equal(out.workspaces[0].archivedSessions, 1)
    assert.ok(out.totals.bytes > 3000)
    assert.ok(out.totals.cleanableBytes > 0)
    assert.ok(out.history.length >= 1)
  } finally { f.cleanup() }
})

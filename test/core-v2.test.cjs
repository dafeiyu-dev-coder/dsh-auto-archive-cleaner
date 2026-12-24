/**
 * 核心数据安全 v2 回归：
 *  - 运行锁（lease）在 cleanup / manualDelete / restoreFromTrash / purgeTrash / emptyTrash 各步骤失效时的中止语义
 *  - 部分成功时的 deletedIds / ghostIdsRemoved / ghostIdsPending / toTrash / ok / partial / error 契约
 *  - pendingCleanup 不截断、注册表读失败失败关闭、webhook 只在完整成功的轮次发送
 * 运行：node --test test/core-v2.test.cjs
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { pathToFileURL } = require('node:url')

const LIB = (name) => pathToFileURL(path.resolve(__dirname, '..', 'lib', name)).href
const ABORT = '运行锁已失效，操作已中止'
const HOUR = 3_600_000

function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cleaner-v2-'))
}
function makePaths(home) {
  return {
    home,
    sessions: path.join(home, 'sessions'),
    registry: path.join(home, 'storages', 'workspace.json'),
    projcache: path.join(home, 'storages', 'session_projcache', 'sessions'),
    stateFile: path.join(home, 'auto-archive-cleaner', 'state.json'),
    trash: path.join(home, 'auto-archive-cleaner', 'trash'),
  }
}
function readRegistryFile(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8').replace(/^\uFEFF/, ''))
}
function writeRegistryFile(home, json) {
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
  fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify(json))
}
function writeRegistry(home, archivedIds, workspaces) {
  writeRegistryFile(home, {
    unit: { name: 'workspace', version: 2 },
    global: { archivedSessionIds: archivedIds },
    tables: { workspaces: workspaces || {} },
  })
}
function addSession(home, workspace, dirName, logName = 'session.v4.jsonl.zstd') {
  const dir = path.join(home, 'sessions', workspace, dirName)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, logName), Buffer.alloc(64))
  return dir
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}
/** 直接写 state.json（与宿主/旧测试的落盘格式一致）。 */
function seedState(paths, state) {
  fs.mkdirSync(path.dirname(paths.stateFile), { recursive: true })
  fs.writeFileSync(paths.stateFile, JSON.stringify({ version: 1, seen: {}, retry: {}, pendingCleanup: [], restored: {}, history: [], ...state }))
}
function readStateFile(paths) {
  return readJson(paths.stateFile)
}
function makeLogger() {
  const logs = []
  return { logs, info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)) }
}

/** 与 DSH 宿主同契约的 workspaceRegistry 假实现：所有写都落到 workspace.json。 */
function makeRegistry(home, options = {}) {
  const registry = {
    async list() {
      const json = readRegistryFile(home)
      const rows = (json.tables && json.tables.workspaces) || {}
      return Object.keys(rows).map((key) => ({
        id: key,
        path: rows[key].path,
        title: rows[key].title,
        sessionIds: Array.isArray(rows[key].sessionIds) ? rows[key].sessionIds.slice() : [],
        async attachSession(raw) {
          if (options.attachFails) throw new Error('attach rejected')
          const next = readRegistryFile(home)
          const row = next.tables.workspaces[key]
          if (!Array.isArray(row.sessionIds)) row.sessionIds = []
          if (!row.sessionIds.includes(raw)) row.sessionIds.unshift(raw)
          writeRegistryFile(home, next)
        },
        async detachSession(raw) {
          if (options.detachFails) throw new Error('detach rejected')
          const next = readRegistryFile(home)
          const row = next.tables.workspaces[key]
          row.sessionIds = (Array.isArray(row.sessionIds) ? row.sessionIds : []).filter((id) => id !== raw)
          writeRegistryFile(home, next)
        },
      }))
    },
    async archiveSession(raw) {
      if (options.archiveFails) throw new Error('archive rejected')
      const next = readRegistryFile(home)
      if (!next.global) next.global = {}
      if (!Array.isArray(next.global.archivedSessionIds)) next.global.archivedSessionIds = []
      if (!next.global.archivedSessionIds.includes(raw)) next.global.archivedSessionIds.push(raw)
      writeRegistryFile(home, next)
    },
    async unarchiveSession(raw) {
      if (options.unarchiveFails) throw new Error('unarchive rejected')
      const next = readRegistryFile(home)
      if (!next.global) next.global = {}
      if (!Array.isArray(next.global.archivedSessionIds)) next.global.archivedSessionIds = []
      next.global.archivedSessionIds = next.global.archivedSessionIds.filter((id) => id !== raw)
      writeRegistryFile(home, next)
    },
  }
  Object.defineProperty(registry, 'archivedSessionIds', {
    enumerable: true,
    get() {
      const json = readRegistryFile(home)
      return Array.isArray(json.global && json.global.archivedSessionIds) ? json.global.archivedSessionIds.slice() : []
    },
  })
  return registry
}
function makeCtx(registry) {
  return { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }
}

/** 可编程 lease：held=false 后 assertHeld 抛 LockLostError（与 lib/lock.js 的真实 lease 同一错误名）。 */
function makeLease(failAt = Infinity) {
  let calls = 0
  const lease = {
    held: true,
    get calls() { return calls },
    assertHeld() {
      calls += 1
      if (!lease.held || calls >= failAt) {
        const error = new Error('lock lost simulated')
        error.name = 'LockLostError'
        throw error
      }
    },
    async release() { lease.held = false },
    isHeld() { return lease.held && calls < failAt },
  }
  return lease
}

function baseOptions(overrides = {}) {
  return {
    graceHours: 0, dryRun: false, idleDays: 0, idleIncludeActive: false, maxDeletesPerRun: 50, keepRecent: 0,
    protect: null, trashDays: 0, maxTotalMB: 0, maxTotalGB: 0, minFreeGB: 0, autoArchiveDays: 0,
    protectActiveMinutes: 0, restoreProtectHours: 24, notifyWebhook: '', notifyWebhookIncludeIds: false,
    ...overrides,
  }
}
function seedSeen(paths, ids, ageMs = 1000) {
  const seen = {}
  const t = Date.now() - ageMs
  for (const id of ids) seen[id] = t
  seedState(paths, { seen })
}

function startWebhook() {
  const w = { count: 0, bodies: [], server: null, url: '' }
  w.server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => { w.count += 1; w.bodies.push(body); res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok') })
  })
  return new Promise((resolve) => {
    w.server.listen(0, '127.0.0.1', () => {
      w.url = `http://127.0.0.1:${w.server.address().port}/hook`
      resolve(w)
    })
  })
}
function closeWebhook(w) {
  return new Promise((resolve) => { try { w.server.close(() => resolve()) } catch { resolve() } })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------------------
// cleanup：lease
// ---------------------------------------------------------------------------

test('cleanup：进入时运行锁已失效 → 直接中止，不删目录、不改状态、不记 pending、不发 webhook', async () => {
  const home = makeHome()
  const webhook = await startWebhook()
  try {
    const { cleanup } = await import(LIB('cleanup.js'))
    const paths = makePaths(home)
    const dir = addSession(home, '--w--', 'session-l1')
    writeRegistry(home, ['session-l1'])
    seedSeen(paths, ['l1'], HOUR)
    const stateBefore = fs.readFileSync(paths.stateFile, 'utf8')
    const registryBefore = fs.readFileSync(paths.registry, 'utf8')
    const lease = makeLease()
    lease.held = false
    const registry = makeRegistry(home)
    const logger = makeLogger()
    const res = await cleanup(logger, baseOptions({ notifyWebhook: webhook.url, notifyWebhookIncludeIds: true }), paths, { ctx: makeCtx(registry), lease })
    assert.equal(res.ok, false)
    assert.equal(res.aborted, true)
    assert.equal(res.abortedReason, ABORT)
    assert.equal(res.error, ABORT)
    assert.equal(res.deleted, 0)
    assert.deepEqual(res.deletedIds, [])
    assert.equal(res.partial, false)
    assert.equal(fs.existsSync(dir), true, '会话目录不能被删除')
    assert.equal(fs.readFileSync(paths.stateFile, 'utf8'), stateBefore, '状态文件不能被改写')
    assert.equal(fs.readFileSync(paths.registry, 'utf8'), registryBefore, '注册表不能被改写')
    assert.equal(lease.calls, 1, '只做一次 fence 就返回，后续步骤不应被触发')
    await sleep(80)
    assert.equal(webhook.count, 0, '中止的轮次不能发 webhook')
  } finally {
    await closeWebhook(webhook)
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('cleanup：删除第一个会话后锁失效 → 只报告已删项，pending 只记已删项，后续目标不动、不发 webhook', async () => {
  const home = makeHome()
  const webhook = await startWebhook()
  try {
    const { cleanup } = await import(LIB('cleanup.js'))
    const paths = makePaths(home)
    const dir1 = addSession(home, '--w--', 'session-m1')
    const dir2 = addSession(home, '--w--', 'session-m2')
    writeRegistry(home, ['session-m1', 'session-m2'])
    seedSeen(paths, ['m1', 'm2'], HOUR)
    const registry = makeRegistry(home)
    const logger = makeLogger()
    // 调用序列：入口(1) / pending 前(2) / purge 前(3) / autoArchive 后(4) / m1 前(5) / m2 前(6)→失败
    const lease = makeLease(6)
    const res = await cleanup(logger, baseOptions({ notifyWebhook: webhook.url, notifyWebhookIncludeIds: true }), paths, { ctx: makeCtx(registry), lease })
    assert.equal(res.ok, false)
    assert.equal(res.aborted, true)
    assert.equal(res.abortedReason, ABORT)
    assert.equal(res.error, ABORT)
    assert.equal(res.deleted, 1)
    assert.deepEqual(res.deletedIds, ['m1'], '未删除的 m2 不能出现在 deletedIds')
    assert.equal(res.partial, true)
    assert.equal(fs.existsSync(dir1), false, 'm1 已实际删除')
    assert.equal(fs.existsSync(dir2), true, '锁失效后 m2 不得再删')
    const state = readStateFile(paths)
    assert.deepEqual(state.pendingCleanup, ['m1'], '已删但注册表未清的 m1 要记 pending；未删的 m2 不记')
    assert.equal(state.seen && state.seen.m1, undefined, '已删的 m1 从 seen 清掉')
    assert.equal(typeof state.lastRun?.at, 'number')
    assert.equal(state.lastRun.aborted, true)
    assert.deepEqual(readRegistryFile(home).global.archivedSessionIds, ['session-m1', 'session-m2'], '注册表未被触碰')
    await sleep(80)
    assert.equal(webhook.count, 0, '中止轮次不发 webhook')
  } finally {
    await closeWebhook(webhook)
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('cleanup：最后一个会话删完、注册表清理前锁失效 → 注册表不调用，已删 id 全部记 pending', async () => {
  const home = makeHome()
  try {
    const { cleanup } = await import(LIB('cleanup.js'))
    const paths = makePaths(home)
    const dir = addSession(home, '--w--', 'session-p1')
    writeRegistry(home, ['session-p1'])
    seedSeen(paths, ['p1'], HOUR)
    const registry = makeRegistry(home)
    const logger = makeLogger()
    // 入口(1) / pending 前(2) / purge 前(3) / autoArchive 后(4) / 目标前(5) / 删除循环后(6)→失败
    const lease = makeLease(6)
    const res = await cleanup(logger, baseOptions(), paths, { ctx: makeCtx(registry), lease })
    assert.equal(res.aborted, true)
    assert.equal(res.ok, false)
    assert.equal(res.deleted, 1)
    assert.deepEqual(res.deletedIds, ['p1'])
    assert.equal(res.partial, true)
    assert.equal(fs.existsSync(dir), false)
    assert.deepEqual(readRegistryFile(home).global.archivedSessionIds, ['session-p1'], '注册表必须保持原样')
    assert.deepEqual(readStateFile(paths).pendingCleanup, ['p1'])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('cleanup：registry.remove 抛 LOCK_LOST → 中止、保留 pending、deletedIds 仍含已删项', async () => {
  const home = makeHome()
  try {
    const { cleanup } = await import(LIB('cleanup.js'))
    const paths = makePaths(home)
    addSession(home, '--w--', 'session-r1')
    writeRegistry(home, ['session-r1'])
    seedSeen(paths, ['r1'], HOUR)
    let removeCalled = 0
    const registry = {
      available: () => true,
      async remove() {
        removeCalled += 1
        const error = new Error('lock lost during remove')
        error.name = 'LockLostError'
        throw error
      },
      async archive() { return { ok: true, changed: false, archived: [], failedIds: [] } },
      async reattach() { return { ok: true } },
    }
    const logger = makeLogger()
    const lease = makeLease()
    const res = await cleanup(logger, baseOptions(), paths, { ctx: { get: () => undefined }, registry, lease })
    assert.equal(removeCalled, 1)
    assert.equal(res.aborted, true)
    assert.equal(res.ok, false)
    assert.equal(res.deleted, 1)
    assert.deepEqual(res.deletedIds, ['r1'])
    assert.equal(res.partial, true)
    const state = readStateFile(paths)
    assert.deepEqual(state.pendingCleanup, ['r1'])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// cleanup：注册表损坏 / pending 不截断 / 部分失败 / deletedIds & toTrash / webhook
// ---------------------------------------------------------------------------

test('cleanup：workspace.json 存在但读不出来 → blocked ok:false + error，不删会话', async () => {
  const home = makeHome()
  try {
    const { cleanup } = await import(LIB('cleanup.js'))
    const paths = makePaths(home)
    const dir = addSession(home, '--w--', 'session-c1')
    fs.mkdirSync(path.dirname(paths.registry), { recursive: true })
    fs.writeFileSync(paths.registry, '{not valid json')
    seedSeen(paths, ['c1'], HOUR)
    const logger = makeLogger()
    const res = await cleanup(logger, baseOptions(), paths, { ctx: { get: () => undefined } })
    assert.equal(res.ok, false)
    assert.equal(res.blocked, true)
    assert.equal(res.partial, false)
    assert.match(String(res.error), /读不到 workspace\.json/)
    assert.match(res.warnings.join('\n'), /读不到 workspace\.json/)
    assert.equal(res.deleted, 0)
    assert.deepEqual(res.deletedIds, [])
    assert.equal(fs.existsSync(dir), true)
    assert.equal(res.summary.note ? String(res.summary.note).includes('读不到 workspace.json') : true, true)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('cleanup：pendingCleanup 超过 500 个不截断——成功时全部清掉，失败时全部保留', async () => {
  const home = makeHome()
  try {
    const { cleanup } = await import(LIB('cleanup.js'))
    const paths = makePaths(home)
    writeRegistry(home, [])
    const removedCalls = []
    let mode = 'ok'
    const registry = {
      available: () => true,
      async remove(ids) {
        removedCalls.push(ids.slice())
        if (mode === 'ok') return { ok: true, changed: true, removedKeys: ids.map((x) => x), errors: [] }
        return { ok: false, changed: false, reason: 'registry-busy', errors: ['busy'] }
      },
      async archive() { return { ok: true, changed: false, archived: [], failedIds: [] } },
      async reattach() { return { ok: true } },
    }
    const logger = makeLogger()
    // (a) 600 个 pending，注册表成功
    const many = Array.from({ length: 600 }, (_, i) => `pend${i}`)
    seedState(paths, { pendingCleanup: many.slice() })
    const res1 = await cleanup(logger, baseOptions(), paths, { ctx: { get: () => undefined }, registry })
    assert.equal(removedCalls.length, 1)
    assert.equal(removedCalls[0].length, 600, '600 个 pending 必须一次性全部补清，不能截到 500')
    assert.equal(res1.ok, true)
    assert.equal(readStateFile(paths).pendingCleanup.length, 0)

    // (b) 520 个 pending，注册表失败 → 520 个全部保留
    const many2 = Array.from({ length: 520 }, (_, i) => `stay${i}`)
    seedState(paths, { pendingCleanup: many2.slice() })
    mode = 'fail'
    const res2 = await cleanup(logger, baseOptions(), paths, { ctx: { get: () => undefined }, registry })
    assert.equal(removedCalls.length, 2)
    assert.equal(removedCalls[1].length, 520)
    assert.equal(res2.ok, false)
    assert.match(res2.warnings.join('\n'), /待补清/)
    assert.equal(readStateFile(paths).pendingCleanup.length, 520, '失败的 pending 不得被截断丢弃')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('cleanup：自动删除部分失败 → ok:false、partial:true、reasons.failed 计入，deletedIds 只含成功项，toTrash 反映配置', async () => {
  const home = makeHome()
  try {
    const { cleanup } = await import(LIB('cleanup.js'))
    const paths = makePaths(home)
    const dirGood = addSession(home, '--w--', 'session-good')
    const dirBad = addSession(home, '--w--', 'session-测试')
    writeRegistry(home, ['session-good', 'session-测试'])
    seedSeen(paths, ['good', '测试'], HOUR)
    const registry = makeRegistry(home)
    const logger = makeLogger()
    const res = await cleanup(logger, baseOptions({ trashDays: 1 }), paths, { ctx: makeCtx(registry) })
    assert.equal(res.deleted, 1)
    assert.deepEqual(res.deletedIds, ['good'], '只有成功移入隔离区的会话进 deletedIds')
    assert.deepEqual(res.summary.ids, ['good'])
    assert.equal(res.summary.toTrash, true)
    assert.equal(res.reasons.failed, 1)
    assert.equal(res.ok, false, '有删除失败时不能报告 ok:true')
    assert.equal(res.partial, true)
    assert.equal(fs.existsSync(dirGood), false)
    assert.equal(fs.existsSync(dirBad), true, '失败的目录必须原样保留')
    assert.deepEqual(readRegistryFile(home).global.archivedSessionIds, ['session-测试'], '成功项已从注册表清掉，失败项保留')
    const trashDirs = fs.readdirSync(paths.trash, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    assert.equal(trashDirs.length, 1)
    assert.ok(res.warnings.length > 0)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('cleanup：成功轮次返回 deletedIds、summary.ids、toTrash 与配置一致，且 webhook 正常发送一次', async () => {
  const home = makeHome()
  const webhook = await startWebhook()
  try {
    const { cleanup } = await import(LIB('cleanup.js'))
    const paths = makePaths(home)
    addSession(home, '--w--', 'session-ok1')
    writeRegistry(home, ['session-ok1'])
    seedSeen(paths, ['ok1'], HOUR)
    const registry = makeRegistry(home)
    const logger = makeLogger()
    const res = await cleanup(logger, baseOptions({ trashDays: 0, notifyWebhook: webhook.url }), paths, { ctx: makeCtx(registry) })
    assert.equal(res.ok, true)
    assert.equal(res.partial, false)
    assert.equal(res.deleted, 1)
    assert.deepEqual(res.deletedIds, ['ok1'])
    assert.deepEqual(res.summary.ids, ['ok1'])
    assert.equal(res.summary.toTrash, false)
    assert.equal(res.summary.ids.length <= 50, true)
    const state = readStateFile(paths)
    assert.deepEqual(state.pendingCleanup, [])
    assert.equal(state.history[state.history.length - 1].toTrash, false)
    assert.equal(state.history[state.history.length - 1].ids[0], 'ok1')
    for (let i = 0; i < 30 && webhook.count < 1; i += 1) await sleep(50)
    assert.equal(webhook.count, 1, '成功轮次仍应发 webhook')
    const payload = JSON.parse(webhook.bodies[0])
    assert.equal(payload.deleted, 1)
    assert.equal(payload.dryRun, false)
    assert.equal(payload.ids, undefined, '未开启 includeIds 时 payload 不带 ids')
  } finally {
    await closeWebhook(webhook)
    fs.rmSync(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// manualDelete
// ---------------------------------------------------------------------------

test('manualDelete：幽灵条目只把真实移除的计入 ghostIdsRemoved；注册表失败时进 ghostIdsPending', async () => {
  const home = makeHome()
  try {
    const { manualDelete } = await import(LIB('manual.js'))
    const paths = makePaths(home)
    writeRegistry(home, ['session-gone1'])
    seedState(paths, { pendingCleanup: [] })
    const logger = makeLogger()
    // (a) gone1 在归档表中真实存在；gone2 哪里都没有
    const res = await manualDelete(paths, ['gone1', 'gone2'], { trashDays: 0, protectActiveMinutes: 0 }, logger, { ctx: makeCtx(makeRegistry(home)) })
    assert.equal(res.ok, true)
    assert.equal(res.partial, false)
    assert.deepEqual(res.deletedIds, [])
    assert.deepEqual(res.ghostIds, ['gone1', 'gone2'])
    assert.equal(res.ghostsRemoved, 1)
    assert.deepEqual(res.ghostIdsRemoved, ['gone1'], '只有真实从注册表移除的幽灵才算 removed')
    assert.deepEqual(res.ghostIdsPending, [], '注册表清理成功时不应有 pending')
    assert.deepEqual(readRegistryFile(home).global.archivedSessionIds, [])

    // (b) 注册表失败：两个幽灵都留 pending，不能被报告为已移除
    writeRegistry(home, ['session-gone1'])
    const failing = makeRegistry(home, { unarchiveFails: true })
    const res2 = await manualDelete(paths, ['gone1', 'gone2'], { trashDays: 0, protectActiveMinutes: 0 }, logger, { ctx: makeCtx(failing) })
    assert.equal(res2.ok, false)
    assert.equal(res2.partial, false, '没有成功删除会话也没有成功清幽灵 → partial:false')
    assert.match(String(res2.error), /workspaceRegistry 清理未完成/)
    assert.equal(res2.ghostsRemoved, 0)
    assert.deepEqual(res2.ghostIdsRemoved, [])
    assert.deepEqual(res2.ghostIdsPending, ['gone1', 'gone2'])
    const state = readStateFile(paths)
    assert.ok(state.pendingCleanup.includes('gone1') && state.pendingCleanup.includes('gone2'))
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('manualDelete：全部删除失败 → ok:false、partial:false、error；部分成功 → partial:true', async () => {
  const home = makeHome()
  try {
    const { manualDelete } = await import(LIB('manual.js'))
    const paths = makePaths(home)
    const dirGood = addSession(home, '--w--', 'session-good')
    const dirBad = addSession(home, '--w--', 'session-测试')
    writeRegistry(home, ['session-good', 'session-测试'])
    seedState(paths, { pendingCleanup: [] })
    const logger = makeLogger()

    // (a) 只有一个无法移入隔离区的目录（目录名含非 ASCII 字符，moveToTrash 在动手前拒绝）
    const allFail = await manualDelete(paths, ['测试'], { trashDays: 1, protectActiveMinutes: 0 }, logger, { ctx: makeCtx(makeRegistry(home)) })
    assert.equal(allFail.ok, false, '全部失败不能是 ok:true')
    assert.equal(allFail.partial, false, '没有任何成功删除或幽灵清除时 partial 必须为 false')
    assert.equal(allFail.deleted, 0)
    assert.deepEqual(allFail.deletedIds, [])
    assert.equal(allFail.failed.length, 1)
    assert.match(String(allFail.error), /有 1 个会话删除失败/)
    assert.match(allFail.warnings.join('\n'), /有 1 个会话删除失败/)
    assert.equal(fs.existsSync(dirBad), true)

    // (b) good 成功移入隔离区，bad 失败
    const partial = await manualDelete(paths, ['good', '测试'], { trashDays: 1, protectActiveMinutes: 0 }, logger, { ctx: makeCtx(makeRegistry(home)) })
    assert.equal(partial.ok, false)
    assert.equal(partial.partial, true)
    assert.equal(partial.deleted, 1)
    assert.deepEqual(partial.deletedIds, ['good'])
    assert.equal(partial.failed.length, 1)
    assert.equal(fs.existsSync(dirGood), false)
    assert.equal(fs.existsSync(dirBad), true)
    assert.match(String(partial.error), /有 1 个会话删除失败/)
    assert.deepEqual(readRegistryFile(home).global.archivedSessionIds, ['session-测试'])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('manualDelete：逐目标 fence——第一个删完后锁失效 → 中止，只报告已删项，pending 只记已删项，未处理的不算 failed/skipped', async () => {
  const home = makeHome()
  try {
    const { manualDelete } = await import(LIB('manual.js'))
    const paths = makePaths(home)
    const dir1 = addSession(home, '--w--', 'session-a1')
    const dir2 = addSession(home, '--w--', 'session-a2')
    writeRegistry(home, ['session-a1', 'session-a2'])
    seedState(paths, { pendingCleanup: [] })
    const logger = makeLogger()
    // 入口(1) / a1 前(2) / a2 前(3)→失败
    const lease = makeLease(3)
    const res = await manualDelete(paths, ['a1', 'a2'], { trashDays: 0, protectActiveMinutes: 0 }, logger, { ctx: makeCtx(makeRegistry(home)), lease })
    assert.equal(res.ok, false)
    assert.equal(res.aborted, true)
    assert.equal(res.abortedReason, ABORT)
    assert.equal(res.error, ABORT)
    assert.equal(res.deleted, 1)
    assert.deepEqual(res.deletedIds, ['a1'])
    assert.equal(res.partial, true)
    assert.deepEqual(res.failed, [])
    assert.equal(fs.existsSync(dir1), false)
    assert.equal(fs.existsSync(dir2), true, '锁失效后第二个目标不得再删')
    assert.deepEqual(readRegistryFile(home).global.archivedSessionIds, ['session-a1', 'session-a2'], '注册表不应被触碰')
    const state = readStateFile(paths)
    assert.deepEqual(state.pendingCleanup, ['a1'], '只把已删的 a1 记 pending，a2 未处理不记')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// restoreFromTrash / purgeTrash / emptyTrash：lease
// ---------------------------------------------------------------------------

test('restoreFromTrash：rename 前锁失效 → aborted，文件原地不动、dest 不创建', async () => {
  const home = makeHome()
  try {
    const { moveToTrash, restoreFromTrash } = await import(LIB('trash.js'))
    const paths = makePaths(home)
    const dir = addSession(home, '--w--', 'session-rs1')
    const moved = moveToTrash(dir, paths.trash, 'session-rs1', null)
    const name = path.basename(moved)
    const lease = makeLease()
    lease.held = false
    const res = await restoreFromTrash(paths, name, 24, undefined, { ctx: makeCtx(makeRegistry(home)), logger: makeLogger(), lease })
    assert.equal(res.ok, false)
    assert.equal(res.aborted, true)
    assert.equal(res.abortedReason, ABORT)
    assert.equal(res.error, ABORT)
    assert.equal(fs.existsSync(moved), true, '隔离区条目必须保持原样')
    assert.equal(fs.existsSync(dir), false, 'dest 不得被创建')
    assert.equal(fs.existsSync(path.join(paths.trash, `${name}.json`)), true, 'sidecar 不得被删除')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('restoreFromTrash：rename 完成后、注册表前锁失效 → 撤销恢复（文件退回隔离区），返回 aborted + rolledBack', async () => {
  const home = makeHome()
  try {
    const { moveToTrash, restoreFromTrash } = await import(LIB('trash.js'))
    const paths = makePaths(home)
    const dir = addSession(home, '--w--', 'session-rs2')
    const moved = moveToTrash(dir, paths.trash, 'session-rs2', null)
    const name = path.basename(moved)
    // 入口(1) / rename 前(2) / rename 后、注册表前(3)→失败
    const lease = makeLease(3)
    let reattachCalls = 0
    const registry = {
      available: () => true,
      async reattach() { reattachCalls += 1; return { ok: true, reattached: true } },
    }
    const res = await restoreFromTrash(paths, name, 24, undefined, { ctx: makeCtx(registry), logger: makeLogger(), lease })
    assert.equal(res.ok, false)
    assert.equal(res.aborted, true)
    assert.equal(res.abortedReason, ABORT)
    assert.equal(res.rolledBack, true)
    assert.equal(reattachCalls, 0, '锁失效后不得调用注册表')
    assert.equal(fs.existsSync(moved), true, '文件必须退回隔离区原条目')
    assert.equal(fs.existsSync(dir), false, '原位置不能留下目录')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('restoreFromTrash：注册表 reattach 时锁失效 → 撤销恢复，返回 aborted + rolledBack，sidecar 保留', async () => {
  const home = makeHome()
  try {
    const { moveToTrash, restoreFromTrash } = await import(LIB('trash.js'))
    const paths = makePaths(home)
    const dir = addSession(home, '--w--', 'session-rs3')
    const moved = moveToTrash(dir, paths.trash, 'session-rs3', null)
    const name = path.basename(moved)
    const lease = makeLease(4)
    const registry = {
      available: () => true,
      async reattach() {
        lease.assertHeld() // 第4次调用（入口/rename前/rename后之后）→ 抛 LockLostError
        return { ok: true, reattached: true }
      },
    }
    const res = await restoreFromTrash(paths, name, 24, undefined, { registry, logger: makeLogger(), lease })
    assert.equal(res.ok, false)
    assert.equal(res.aborted, true)
    assert.equal(res.abortedReason, ABORT)
    assert.equal(res.rolledBack, true)
    assert.notEqual(res.compensated, false)
    assert.equal(fs.existsSync(moved), true)
    assert.equal(fs.existsSync(dir), false)
    assert.equal(fs.existsSync(path.join(paths.trash, `${name}.json`)), true)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('restoreFromTrash：恢复并挂回成功后状态写入遇锁失效 → aborted/restored，不回滚', async () => {
  const home = makeHome()
  try {
    const { moveToTrash, restoreFromTrash } = await import(LIB('trash.js'))
    const paths = makePaths(home)
    const dir = addSession(home, '--w--', 'session-rs-state')
    const moved = moveToTrash(dir, paths.trash, 'session-rs-state', null)
    const name = path.basename(moved)
    sessionDirsForever: for (let failAt = 4; failAt <= 8; failAt += 1) {
      // 只尝试尚未恢复的条目（每个 failAt 需要独立的隔离区条目）。
      const dirN = addSession(home, '--w--', `session-rs-state-${failAt}`)
      const movedN = moveToTrash(dirN, paths.trash, `session-rs-state-${failAt}`, null)
      const nameN = path.basename(movedN)
      const lease = makeLease(failAt)
      const registry = { available: () => true, async reattach() { return { ok: true, reattached: true } } }
      const res = await restoreFromTrash(paths, nameN, 24, undefined, { registry, logger: makeLogger(), lease })
      if (res.aborted && res.leaseLost) {
        assert.equal(res.ok, false)
        assert.equal(res.aborted, true)
        assert.equal(res.leaseLost, true)
        assert.equal(res.restored, true)
        assert.equal(res.rolledBack, false)
        assert.equal(res.preservedAt, dirN)
        assert.equal(fs.existsSync(dirN), true, '已恢复目录必须保留')
        assert.equal(fs.existsSync(path.join(paths.trash, `${nameN}.json`)), false, '已消费的隔离清单应清理')
        break sessionDirsForever
      }
      if (failAt === 8) assert.fail('没有命中最终状态写入的租约失效点')
    }
    // 清理最初未使用的一个隔离条目，避免干扰；本用例只断言上面的命中分支。
    assert.equal(fs.existsSync(moved), true)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

function seedLegacyTrash(paths, count) {
  const oldAt = Date.now() - 10 * 86_400_000
  fs.mkdirSync(paths.trash, { recursive: true })
  const names = []
  for (let i = 1; i <= count; i += 1) {
    const name = `${oldAt}__w__s${i}`
    const dir = path.join(paths.trash, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'log')
    const t = new Date(oldAt)
    fs.utimesSync(dir, t, t)
    names.push(name)
  }
  return names
}
function trashDirs(paths) {
  if (!fs.existsSync(paths.trash)) return []
  return fs.readdirSync(paths.trash, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
}

test('purgeTrash：第二个过期条目前锁失效 → 已删的保留、后续停止，返回 aborted 对象', async () => {
  const home = makeHome()
  try {
    const { purgeTrash } = await import(LIB('trash.js'))
    const paths = makePaths(home)
    seedLegacyTrash(paths, 3)
    const logger = makeLogger()
    const lease = makeLease(2)
    const res = await purgeTrash(paths, 7, logger, { lease })
    assert.equal(res.ok, false)
    assert.equal(res.aborted, true)
    assert.equal(res.abortedReason, ABORT)
    assert.equal(res.error, ABORT)
    assert.equal(res.removed, 1, '已完整删除的那个保留计数')
    assert.deepEqual(res.failed, [])
    assert.equal(trashDirs(paths).length, 2, '锁失效后剩下两个过期条目不得再删')
    assert.equal(lease.calls, 2)
    // 兼容旧调用：keepDays 非正 → 数字语义变为 {ok:true, removed:0}
    const zero = purgeTrash(paths, 0, logger)
    assert.equal(zero.ok, true)
    assert.equal(zero.removed, 0)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('emptyTrash：第二个条目前锁失效 → 返回 aborted，已删计入 removed，其余保留', async () => {
  const home = makeHome()
  try {
    const { emptyTrash } = await import(LIB('trash.js'))
    const paths = makePaths(home)
    seedLegacyTrash(paths, 3)
    const logger = makeLogger()
    const lease = makeLease(2)
    const res = emptyTrash(paths, { all: true }, logger, { lease })
    assert.equal(res.ok, false)
    assert.equal(res.aborted, true)
    assert.equal(res.abortedReason, ABORT)
    assert.equal(res.error, ABORT)
    assert.equal(res.removed, 1)
    assert.deepEqual(res.failed, [])
    assert.equal(trashDirs(paths).length, 2)
    // 无 lease 的旧调用仍然正常清空
    const all = emptyTrash(paths, { all: true }, logger)
    assert.equal(all.ok, true)
    assert.equal(all.removed, 2)
    assert.equal(trashDirs(paths).length, 0)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('doctorFix：注册表删除时锁失效 → aborted，不报成功', async () => {
  const home = makeHome()
  try {
    const { doctorFix } = await import(LIB('doctor.js'))
    const paths = makePaths(home)
    fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
    writeRegistry(home, ['ghost-a'])
    const lease = { assertHeld() {}, calls: 0 }
    const registry = { available: () => true, remove: async () => { const e = new Error('lost'); e.code = 'LOCK_LOST'; throw e } }
    const res = await doctorFix(paths, null, undefined, { lease, registry })
    assert.equal(res.ok, false)
    assert.equal(res.aborted, true)
    assert.equal(res.leaseLost, true)
    assert.equal(res.ghostsRemoved, 0)
    assert.equal(res.remainingGhosts, 1)
    assert.match(res.errors[0], /中止/)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('doctorFix：只按 removedKeys 的真实证据计 ghostsRemoved', async () => {
  const home = makeHome()
  try {
    const { doctorFix } = await import(LIB('doctor.js'))
    const paths = makePaths(home)
    fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
    writeRegistry(home, ['ghost-a', 'ghost-b'])
    const lease = { assertHeld() {} }
    const registry = { available: () => true, remove: async (ids) => ({ ok: true, removedKeys: [ids[0]] }) }
    const res = await doctorFix(paths, null, undefined, { lease, registry })
    assert.equal(res.ghostsRemoved, 1)
    assert.equal(res.remainingGhosts, 1)
    assert.equal(res.ok, false)
    assert.match(res.warnings.join('\n'), /1\/2/)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

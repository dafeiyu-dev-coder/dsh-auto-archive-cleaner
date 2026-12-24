/**
 * 会在临时目录里造一套假的 DSH 数据，然后导入插件跑一轮，断言结果。
 * 运行：node --test test/
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const INDEX = pathToFileURL(path.resolve(__dirname, '..', 'index.js')).href
let seq = 0
async function loadPlugin() {
  seq += 1
  return import(`${INDEX}?case=${seq}`)
}

function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cleaner-test-'))
}

function addSession(home, workspace, rawId, ageDays = 0, logName = 'session.v4.jsonl.zstd') {
  const dir = path.join(home, 'sessions', workspace, `session-${rawId}`)
  fs.mkdirSync(dir, { recursive: true })
  const log = path.join(dir, logName)
  fs.writeFileSync(log, Buffer.alloc(512))
  if (ageDays > 0) {
    const t = new Date(Date.now() - ageDays * 86_400_000)
    fs.utimesSync(log, t, t)
  }
  return dir
}

function writeRegistry(home, archivedIds) {
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
  fs.writeFileSync(
    path.join(home, 'storages', 'workspace.json'),
    JSON.stringify({ unit: { name: 'workspace', version: 2 }, global: { archivedSessionIds: archivedIds }, tables: { workspaces: {} } }),
  )
}

function writeState(home, seen, retry) {
  fs.mkdirSync(path.join(home, 'auto-archive-cleaner'), { recursive: true })
  fs.writeFileSync(
    path.join(home, 'auto-archive-cleaner', 'state.json'),
    JSON.stringify({ version: 1, seen, retry: retry || {} }),
  )
}

// 模拟 DSH 0.3 的 workspaceRegistry 服务：所有测试中的注册表写入都走这套异步接口，
// 与宿主一样先 unarchive/archive，再 attach/detach；文件内容始终是测试可读的 workspace.json。
function readRegistryFile(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8').replace(/^\uFEFF/, ''))
}

function writeRegistryFile(home, json) {
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
  fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify(json))
}

function makeRegistry(home, options = {}) {
  const registry = {
    async list() {
      const json = readRegistryFile(home)
      const rows = json.tables && json.tables.workspaces ? json.tables.workspaces : {}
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

function makeCtx(home, logs, options = {}) {
  const registry = options.registry || makeRegistry(home, options.registryOptions || {})
  return {
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    effect: () => {},
    get: (name) => {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessions') return options.sessionsStore
      return undefined
    },
  }
}

async function runOnce(home, config) {
  const logs = []
  const mod = await loadPlugin()
  const ctx = makeCtx(home, logs)
  // 老用例造的都是“刚写出来”的目录；活动保护默认 5 分钟会把它们全挡住，所以这里默认关掉，
  // 专门测保护的用例自己传 protectActiveMinutes。
  mod.apply(ctx, { home, startupDelaySeconds: 0, intervalMinutes: 600, protectActiveMinutes: 0, ...config })
  await new Promise((r) => setTimeout(r, 350))
  return logs
}

function cleanup(home) {
  fs.rmSync(home, { recursive: true, force: true })
}

test('归档会话第一次只登记，宽限期到后才删', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'a1')
    writeRegistry(home, ['session-a1'])
    await runOnce(home, { graceHours: 24 })
    assert.equal(fs.existsSync(dir), true, '第一次看到不应该删')
    const state = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    assert.equal(typeof state.seen.a1, 'number')

    writeState(home, { a1: Date.now() - 25 * 3_600_000 })
    await runOnce(home, { graceHours: 24 })
    assert.equal(fs.existsSync(dir), false, '超过宽限期应该删掉')
  } finally {
    cleanup(home)
  }
})

test('闲置删除需要 idleIncludeActive', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'old1', 30)
    writeRegistry(home, [])
    await runOnce(home, { idleDays: 7 })
    assert.equal(fs.existsSync(dir), true, '未开启 idleIncludeActive 时不应删')
    await runOnce(home, { idleDays: 7, idleIncludeActive: true })
    assert.equal(fs.existsSync(dir), false, '开启后应删掉')
  } finally {
    cleanup(home)
  }
})

test('闲置规则不碰归档会话，宽限期不被绕过', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'old2', 30)
    writeRegistry(home, ['session-old2'])
    await runOnce(home, { idleDays: 7, idleIncludeActive: true, graceHours: 24 })
    assert.equal(fs.existsSync(dir), true, '归档会话应等宽限期')
  } finally {
    cleanup(home)
  }
})

test('maxDeletesPerRun 限制单轮删除数量', async () => {
  const home = makeHome()
  try {
    const ids = []
    const dirs = []
    for (let i = 0; i < 20; i += 1) {
      const id = `cap${i}`
      ids.push(`session-${id}`)
      dirs.push(addSession(home, '--w--', id))
    }
    writeRegistry(home, ids)
    const seen = {}
    for (let i = 0; i < 20; i += 1) seen[`cap${i}`] = Date.now() - 3_600_000
    writeState(home, seen)
    await runOnce(home, { graceHours: 0, maxDeletesPerRun: 5 })
    const left = dirs.filter((d) => fs.existsSync(d)).length
    assert.equal(left, 15, '只应删 5 个')
  } finally {
    cleanup(home)
  }
})

test('maxDeletesPerRun=0 只观察不删除', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'obs1')
    writeRegistry(home, ['session-obs1'])
    writeState(home, { obs1: Date.now() - 3_600_000 })
    const logs = await runOnce(home, { graceHours: 0, maxDeletesPerRun: 0 })
    assert.equal(fs.existsSync(dir), true, '不应删除')
    assert.ok(logs.some((l) => l.includes('只观察')), '应有观察日志')
  } finally {
    cleanup(home)
  }
})

test('dryRun 不删文件、不写状态', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'dry1')
    writeRegistry(home, ['session-dry1'])
    await runOnce(home, { dryRun: true, graceHours: 0 })
    assert.equal(fs.existsSync(dir), true)
    assert.equal(fs.existsSync(path.join(home, 'auto-archive-cleaner', 'state.json')), false)
  } finally {
    cleanup(home)
  }
})

test('删除失败后进入退避，下一轮跳过', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'bk1')
    writeRegistry(home, ['session-bk1'])
    writeState(home, { bk1: Date.now() - 3_600_000 }, { bk1: Date.now() + 3_600_000 })
    const logs = await runOnce(home, { graceHours: 0 })
    assert.equal(fs.existsSync(dir), true, '退避期内不应重试')
    assert.ok(logs.some((l) => l.includes('退避')), '应有退避日志')
  } finally {
    cleanup(home)
  }
})

test('注册表缺 global 时自动补齐并清理', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'ng1', 30)
    fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: { name: 'workspace', version: 2 }, tables: { workspaces: {} } }))
    await runOnce(home, { idleDays: 7, idleIncludeActive: true })
    assert.equal(fs.existsSync(dir), false)
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.ok(reg.global && Array.isArray(reg.global.archivedSessionIds))
  } finally {
    cleanup(home)
  }
})

test('日志文件名变化也能识别', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'v5', 30, 'session.v5.jsonl.zstd')
    writeRegistry(home, [])
    await runOnce(home, { idleDays: 7, idleIncludeActive: true })
    assert.equal(fs.existsSync(dir), false)
  } finally {
    cleanup(home)
  }
})

test('只清理本次删空的目录，不碰别的空目录', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'pr1')
    fs.mkdirSync(path.join(home, 'sessions', '--other-empty--'), { recursive: true })
    writeRegistry(home, ['session-pr1'])
    writeState(home, { pr1: Date.now() - 3_600_000 })
    await runOnce(home, { graceHours: 0 })
    assert.equal(fs.existsSync(dir), false)
    assert.equal(fs.existsSync(path.join(home, 'sessions', '--other-empty--')), true)
  } finally {
    cleanup(home)
  }
})

test('非会话目录不会被误删', async () => {
  const home = makeHome()
  try {
    const odd = path.join(home, 'sessions', '--w--', 'session-odd1')
    fs.mkdirSync(odd, { recursive: true })
    fs.writeFileSync(path.join(odd, 'notes.txt'), 'x')
    writeRegistry(home, ['session-odd1'])
    writeState(home, { odd1: Date.now() - 3_600_000 })
    await runOnce(home, { graceHours: 0 })
    assert.equal(fs.existsSync(odd), true, '没有会话日志的目录不该删')
  } finally {
    cleanup(home)
  }
})

test('没有日志的会话目录会退避，不会每轮重试', async () => {
  const home = makeHome()
  try {
    const odd = path.join(home, 'sessions', '--w--', 'session-nolog')
    fs.mkdirSync(odd, { recursive: true })
    fs.writeFileSync(path.join(odd, 'notes.txt'), 'x')
    writeRegistry(home, ['session-nolog'])
    writeState(home, { nolog: Date.now() - 3_600_000 })
    const logs = await runOnce(home, { graceHours: 0 })
    assert.equal(fs.existsSync(odd), true)
    const state = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    assert.ok(Number(state.retry.nolog) > Date.now(), '应写入退避时间')
    assert.ok(logs.some((l) => l.includes('删除失败')), '应有一条合并的失败日志')
  } finally {
    cleanup(home)
  }
})

test('BOM 不会让注册表和状态读不出来', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'bom1')
    fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
    const body = JSON.stringify({ unit: { name: 'workspace', version: 2 }, global: { archivedSessionIds: ['session-bom1'] }, tables: { workspaces: {} } })
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), `\uFEFF${body}`, 'utf8')
    fs.mkdirSync(path.join(home, 'auto-archive-cleaner'), { recursive: true })
    const state = JSON.stringify({ version: 1, seen: { bom1: Date.now() - 3_600_000 }, retry: {}, pendingCleanup: [] })
    fs.writeFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), `\uFEFF${state}`, 'utf8')
    await runOnce(home, { graceHours: 0 })
    assert.equal(fs.existsSync(dir), false, '带 BOM 也应正常删除')
  } finally {
    cleanup(home)
  }
})

test('上一轮遗留的注册表条目会被补清', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, ['session-ghost'])
    writeState(home, {}, {})
    const st = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    st.pendingCleanup = ['ghost']
    fs.writeFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), JSON.stringify(st), 'utf8')
    const logs = await runOnce(home, { graceHours: 24 })
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, [])
    assert.ok(logs.some((l) => l.includes('补清')), '应记录补清日志')
  } finally {
    cleanup(home)
  }
})

test('容量上限按最旧的先删', async () => {
  const home = makeHome()
  try {
    function mk(id, mb, ageHours) {
      const dir = path.join(home, 'sessions', '--w--', 'session-' + id)
      fs.mkdirSync(dir, { recursive: true })
      const log = path.join(dir, 'session.v4.jsonl.zstd')
      fs.writeFileSync(log, Buffer.alloc(mb * 1048576))
      const t = new Date(Date.now() - ageHours * 3_600_000)
      fs.utimesSync(log, t, t)
      return dir
    }
    const old = mk('old', 2, 30)
    const mid = mk('mid', 2, 10)
    const fresh = mk('new', 2, 1)
    writeRegistry(home, [])
    await runOnce(home, { maxTotalMB: 4 })
    assert.equal(fs.existsSync(old), false, '最旧的应该先删')
    assert.equal(fs.existsSync(mid) && fs.existsSync(fresh), true, '剩下的会话保留')
  } finally {
    cleanup(home)
  }
})

test('执行窗口之外不跑定时清理', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'win1')
    writeRegistry(home, ['session-win1'])
    writeState(home, { win1: Date.now() - 3_600_000 })
    const hour = new Date().getHours()
    const start = (hour + 2) % 24
    const end = (hour + 3) % 24
    await runOnce(home, { graceHours: 0, runHoursStart: start, runHoursEnd: end })
    assert.equal(fs.existsSync(dir), true, '窗口外不应删除')
  } finally {
    cleanup(home)
  }
})

test('keepRecent 保护最近的会话', async () => {
  const home = makeHome()
  try {
    const dirs = []
    for (const [id, age] of [['k1', 30], ['k2', 20], ['k3', 10]]) {
      dirs.push(addSession(home, '--w--', id, age))
    }
    writeRegistry(home, [])
    await runOnce(home, { idleDays: 7, idleIncludeActive: true, keepRecent: 1 })
    assert.equal(fs.existsSync(dirs[2]), true, '最近的一个应保留')
    assert.equal(fs.existsSync(dirs[0]), false, '最旧的应删除')
  } finally {
    cleanup(home)
  }
})

test('跨进程锁生效时跳过本轮', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'lk1')
    writeRegistry(home, ['session-lk1'])
    writeState(home, { lk1: Date.now() - 3_600_000 })
    fs.mkdirSync(path.join(home, 'auto-archive-cleaner'), { recursive: true })
    fs.writeFileSync(path.join(home, 'auto-archive-cleaner', 'run.lock'), JSON.stringify({ pid: process.pid, at: Date.now() }))
    const logs = await runOnce(home, { graceHours: 0 })
    assert.equal(fs.existsSync(dir), true, '有锁时不应删除')
    assert.ok(logs.some((l) => l.includes('跳过')), '应说明原因')
  } finally {
    cleanup(home)
  }
})

test('未来时间戳按现在处理', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'fut1')
    writeRegistry(home, ['session-fut1'])
    writeState(home, { fut1: Date.now() + 30 * 86_400_000 })
    await runOnce(home, { graceHours: 24 })
    assert.equal(fs.existsSync(dir), true, '未来时间戳不应立刻删除')
    const st = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    assert.ok(Number(st.seen.fut1) <= Date.now() + 1000, '时间戳应被钳到现在')
  } finally {
    cleanup(home)
  }
})

test('白名单命中永不删除', async () => {
  const home = makeHome()
  try {
    const keep = addSession(home, '--w--', 'keep1')
    const drop = addSession(home, '--w--', 'drop1')
    writeRegistry(home, ['session-keep1', 'session-drop1'])
    writeState(home, { keep1: Date.now() - 3_600_000, drop1: Date.now() - 3_600_000 })
    await runOnce(home, { graceHours: 0, protect: { ids: ['keep'] } })
    assert.equal(fs.existsSync(keep), true)
    assert.equal(fs.existsSync(drop), false)
  } finally {
    cleanup(home)
  }
})

test('恢复会话会重新挂回工作区', async () => {
  const home = makeHome()
  try {
    const wsDir = '--D-~63D2~4EF6--'
    const dir = path.join(home, 'sessions', wsDir, 'session-rs1')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(64))
    fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { archivedSessionIds: [] },
      tables: { workspaces: { r1: { path: 'D:\\插件', title: '插件', sessionIds: [] } } },
    }))
    const mod = await loadPlugin()
    const { moveToTrash, restoreFromTrash, encodeWorkspaceDir } = mod.__test
    assert.equal(encodeWorkspaceDir('D:\\插件'), wsDir)
    const trash = path.join(home, 'auto-archive-cleaner', 'trash')
    const target = moveToTrash(dir, trash, 'rs1', {})
    const res = await restoreFromTrash({ sessions: path.join(home, 'sessions'), trash, registry: path.join(home, 'storages', 'workspace.json') }, path.basename(target), 24, undefined, { ctx: makeCtx(home, []) })
    assert.equal(res.ok, true)
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.tables.workspaces.r1.sessionIds, ['session-rs1'])
  } finally {
    cleanup(home)
  }
})

test('工作区路径白名单带反斜杠也能命中', async () => {
  const home = makeHome()
  try {
    const wsDir = '--D-~63D2~4EF6--'
    const dir = path.join(home, 'sessions', wsDir, 'session-wpath')
    fs.mkdirSync(dir, { recursive: true })
    const log = path.join(dir, 'session.v4.jsonl.zstd')
    fs.writeFileSync(log, Buffer.alloc(100))
    const old = new Date(Date.now() - 30 * 86_400_000)
    fs.utimesSync(log, old, old)
    fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { archivedSessionIds: [] },
      tables: { workspaces: { r1: { path: 'D:\\插件', title: '插件', sessionIds: ['session-wpath'] } } },
    }))
    await runOnce(home, { idleDays: 7, idleIncludeActive: true, protect: { workspaces: ['D:\\插件'] } })
    assert.equal(fs.existsSync(dir), true, '路径白名单应保护整个工作区')
  } finally {
    cleanup(home)
  }
})

test('补清遗留条目后即时落盘，不会每轮重做', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    writeState(home, {}, {})
    const statePath = path.join(home, 'auto-archive-cleaner', 'state.json')
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    st.pendingCleanup = ['ghost']
    fs.writeFileSync(statePath, JSON.stringify(st), 'utf8')
    // 第一轮：没有待删会话（targets 为空），但补清结果必须写回
    await runOnce(home, { graceHours: 24 })
    const after = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    assert.deepEqual(after.pendingCleanup, [], '补清后应为空')
  } finally {
    cleanup(home)
  }
})

test('自动归档把老会话移进归档列表但不删文件', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'aa1', 30)
    writeRegistry(home, [])
    await runOnce(home, { autoArchiveDays: 7, graceHours: 24 })
    assert.equal(fs.existsSync(dir), true, '文件不应删除')
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, ['session-aa1'])
  } finally {
    cleanup(home)
  }
})

test('自动归档不碰白名单里的会话', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'aa2', 30)
    writeRegistry(home, [])
    await runOnce(home, { autoArchiveDays: 7, protect: { ids: ['aa2'] } })
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, [])
    assert.equal(fs.existsSync(dir), true)
  } finally {
    cleanup(home)
  }
})

// ---------- HTTP 接口集成测试 ----------
function startHost(home, config, opts = {}) {
  let handler = null
  let route = null
  const logs = []
  const registry = opts.registry || makeRegistry(home, opts.registryOptions || {})
  const ctx = {
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    effect: (fn) => { fn(); return () => {} },
    // 与 DSH 0.3 的 WebServer 对齐：register 收完整路由对象（含 auth），准入由宿主完成，
    // 宿主放行后才会调用 handler。这里不提供 connection 服务。
    webServer: { register: (registered) => { route = registered; handler = registered.handler; return () => {} } },
    get: (name) => {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessions') return opts.sessionsStore
      if (name === 'configEditor') return opts.configEditor
      return undefined
    },
  }
  return loadPlugin().then((mod) => {
    mod.apply(ctx, { home, startupDelaySeconds: 600, intervalMinutes: 600, ...config })
    const call = async (method, path, body, headers, remoteAddress) => {
      const req = {
        method,
        url: path,
        headers: headers || { 'content-type': 'application/json' },
        socket: { remoteAddress: remoteAddress || opts.remoteAddress || '127.0.0.1' },
        async *[Symbol.asyncIterator]() {
          if (body !== undefined) yield Buffer.from(JSON.stringify(body))
        },
      }
      let status = 0
      let payload = null
      const res = {
        statusCode: 0,
        writeHead: (s) => { status = s },
        end: (b) => {
          if (!status) status = res.statusCode
          payload = b ? JSON.parse(b) : null
        },
      }
      await handler(req, res)
      return { status, payload, logs }
    }
    return { call, logs, route }
  })
}

test('接口：state 返回配置', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    const host = await startHost(home, {})
    const r = await host.call('GET', '/auto-archive-cleaner/api/state')
    assert.equal(r.status, 200)
    assert.equal(r.payload.ok, true)
    assert.equal(typeof r.payload.config.graceHours, 'number')
  } finally {
    cleanup(home)
  }
})

test('接口：POST 不带 JSON content-type 会被拒绝', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    const host = await startHost(home, {})
    const r = await host.call('POST', '/auto-archive-cleaner/api/delete', { ids: [] }, { 'content-type': 'text/plain' })
    assert.equal(r.status, 415)
  } finally {
    cleanup(home)
  }
})

test('接口：路由向宿主声明 auth: required，注册不依赖 connection 服务', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    const host = await startHost(home, {})
    assert.equal(host.route.kind, 'prefix')
    assert.equal(host.route.path, '/auto-archive-cleaner')
    assert.equal(host.route.auth, 'required', '必须让宿主在进入 handler 前强制认证')
    assert.equal(typeof host.route.handler, 'function')
    const r = await host.call('GET', '/auto-archive-cleaner/api/state')
    assert.equal(r.status, 200)
    assert.equal(r.payload.ok, true)
  } finally {
    cleanup(home)
  }
})

test('接口：不再自带回环兜底（请求来源由宿主鉴权决定，handler 不按 remoteAddress 拒绝）', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    const host = await startHost(home, {})
    // DSH 0.3 的准入是「已登录 Peer」而不是「回环地址」；handler 被调用即代表宿主已放行。
    // 这里验证插件没有残留的 remoteAddress 判断，避免以后又被恢复成伪鉴权旁路。
    const r = await host.call('GET', '/auto-archive-cleaner/api/state', undefined, undefined, '192.168.1.9')
    assert.equal(r.status, 200)
  } finally {
    cleanup(home)
  }
})

test('接口：没有 configEditor 时保存返回 400', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    const host = await startHost(home, {})
    const r = await host.call('POST', '/auto-archive-cleaner/api/config', { dryRun: true })
    assert.equal(r.status, 400)
    assert.equal(r.payload.ok, false)
  } finally {
    cleanup(home)
  }
})

test('接口：preview 不删除文件', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'pv1')
    writeRegistry(home, ['session-pv1'])
    writeState(home, { pv1: Date.now() - 3_600_000 })
    const host = await startHost(home, { graceHours: 0 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/preview', {})
    assert.equal(r.status, 200)
    assert.equal(fs.existsSync(dir), true)
  } finally {
    cleanup(home)
  }
})

test('接口：delete 真的删除选中会话', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'dl1')
    const logFile = path.join(dir, 'session.v4.jsonl.zstd')
    const old = new Date(Date.now() - 10 * 60_000)
    fs.utimesSync(logFile, old, old)
    writeRegistry(home, [])
    const host = await startHost(home, {})
    const r = await host.call('POST', '/auto-archive-cleaner/api/delete', { ids: ['dl1'] })
    assert.equal(r.status, 200)
    assert.equal(r.payload.deleted, 1)
    assert.equal(fs.existsSync(dir), false)
  } finally {
    cleanup(home)
  }
})

test('接口：trash 列表与 stats 可用', async () => {
  const home = makeHome()
  try {
    addSession(home, '--w--', 'st1')
    writeRegistry(home, [])
    const host = await startHost(home, {})
    const trash = await host.call('GET', '/auto-archive-cleaner/api/trash')
    assert.equal(trash.status, 200)
    assert.equal(Array.isArray(trash.payload.items), true)
    const stats = await host.call('GET', '/auto-archive-cleaner/api/stats')
    assert.equal(stats.status, 200)
    assert.equal(stats.payload.sessions >= 1, true)
  } finally {
    cleanup(home)
  }
})

test('体检能发现并修复孤儿缓存、幽灵归档和空工作区', async () => {
  const home = makeHome()
  try {
    // 一个真实会话
    addSession(home, '--live--', 'ok1')
    // 一个空工作区目录
    fs.mkdirSync(path.join(home, 'sessions', '--empty--'), { recursive: true })
    // 孤儿投影缓存
    const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(cacheDir, 'ghostcache.json'), '{}')
    fs.writeFileSync(path.join(cacheDir, 'session-ghostcache.json'), '{}')
    // 注册表里指向不存在会话
    writeRegistry(home, ['session-gone'])

    const host = await startHost(home, {})
    const scan = await host.call('GET', '/auto-archive-cleaner/api/doctor')
    assert.equal(scan.status, 200)
    assert.equal(scan.payload.report.orphanCache.length, 2)
    assert.deepEqual(scan.payload.report.ghostIds, ['gone'])
    assert.equal(scan.payload.report.emptyWorkspaces.length, 1)

    const fix = await host.call('POST', '/auto-archive-cleaner/api/fix', {})
    assert.equal(fix.status, 200)
    assert.equal(fix.payload.result.cacheRemoved, 2)
    assert.equal(fix.payload.result.ghostsRemoved, 1)
    assert.equal(fix.payload.result.dirsRemoved, 1)

    assert.equal(fs.existsSync(path.join(cacheDir, 'ghostcache.json')), false)
    assert.equal(fs.existsSync(path.join(cacheDir, 'session-ghostcache.json')), false)
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, [])
    assert.equal(fs.existsSync(path.join(home, 'sessions', '--empty--')), false)
  } finally {
    cleanup(home)
  }
})

test('容量规则不把非会话目录算进总量', async () => {
  const home = makeHome()
  try {
    const real = addSession(home, '--w--', 'real1') // 1 MB
    const junk = path.join(home, 'sessions', '--w--', 'session-junk')
    fs.mkdirSync(junk, { recursive: true })
    fs.writeFileSync(path.join(junk, 'big.bin'), Buffer.alloc(5 * 1048576))
    writeRegistry(home, [])
    await runOnce(home, { maxTotalMB: 2 }) // 真实会话只有 1MB，不应触发删除
    assert.equal(fs.existsSync(real), true, '真实会话不该被删')
    assert.equal(fs.existsSync(junk), true, '垃圾目录也不该被碰')
  } finally {
    cleanup(home)
  }
})

test('恢复接口拒绝非法条目名', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    const trash = path.join(home, 'auto-archive-cleaner', 'trash')
    fs.mkdirSync(trash, { recursive: true })
    const host = await startHost(home, {})
    const r = await host.call('POST', '/auto-archive-cleaner/api/restore', { name: '1__..__evil' })
    assert.equal(r.status, 400)
    assert.equal(r.payload.ok, false)
  } finally {
    cleanup(home)
  }
})

test('删除后不报内部错误，并把历史写进状态', async () => {
  const home = makeHome()
  try {
    addSession(home, '--w--', 'hist1')
    writeRegistry(home, ['session-hist1'])
    writeState(home, { hist1: Date.now() - 3_600_000 })
    const logs = await runOnce(home, { graceHours: 0 })
    assert.equal(logs.some((l) => l.includes('idleDeleted') || l.includes('Cannot access') || l.includes('is not defined')), false, '不应有内部错误')
    const st = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    assert.equal(st.history.length, 1)
    assert.equal(st.history[0].deleted, 1)
  } finally {
    cleanup(home)
  }
})

test('手动 run 也会执行自动归档', async () => {
  const home = makeHome()
  try {
    addSession(home, '--w--', 'aa9', 30)
    writeRegistry(home, [])
    const host = await startHost(home, { autoArchiveDays: 7, graceHours: 24 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r.status, 200)
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, ['session-aa9'])
  } finally {
    cleanup(home)
  }
})

test('隔离区列表按移动时间算天数', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'tr9', 30)
    writeRegistry(home, [])
    const mod = await loadPlugin()
    const { moveToTrash } = mod.__test
    moveToTrash(dir, path.join(home, 'auto-archive-cleaner', 'trash'), 'tr9', {})
    const host = await startHost(home, {})
    const r = await host.call('GET', '/auto-archive-cleaner/api/trash')
    assert.equal(r.status, 200)
    assert.equal(r.payload.items[0].ageDays, 0, '刚移进去应显示 0 天')
  } finally {
    cleanup(home)
  }
})

test('总开关关闭时设置接口仍然可用', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    const host = await startHost(home, { enabled: false })
    const r = await host.call('GET', '/auto-archive-cleaner/api/state')
    assert.equal(r.status, 200)
    assert.equal(r.payload.config.enabled, false)
  } finally {
    cleanup(home)
  }
})

test('执行窗口只有两端都为 -1 才表示全天，单端 -1 不放行', async () => {
  const mod = await loadPlugin()
  const { inRunWindow } = mod.__test
  assert.equal(inRunWindow(-1, -1, 3), true)
  assert.equal(inRunWindow(-1, 5, 3), false)
  assert.equal(inRunWindow(2, -1, 3), false)
  assert.equal(inRunWindow(8, 12, 9), true)
  assert.equal(inRunWindow(8, 12, 13), false)
  assert.equal(inRunWindow(22, 6, 2), true)
  assert.equal(inRunWindow(22, 6, 12), false)
})

test('归档会话也能用工作区白名单保护', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'archwl')
    fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
    // 注册表里该会话已不在任何行的 sessionIds 中（模拟归档后从行内移除）
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { archivedSessionIds: ['session-archwl'] },
      tables: { workspaces: { r1: { path: 'D:\\\\插件', title: '插件', sessionIds: [] } } },
    }))
    // projcache 里保留真实 cwd
    const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(cacheDir, 'archwl.json'), JSON.stringify({ version: 1, record: { identity: { cwd: 'D:\\\\插件' } } }))
    writeState(home, { archwl: Date.now() - 3_600_000 })
    await runOnce(home, { graceHours: 0, protect: { workspaces: ['D:\\\\插件'] } })
    assert.equal(fs.existsSync(dir), true, '应被工作区白名单保护')
  } finally {
    cleanup(home)
  }
})

test('手动删除会跳过正在写入的会话并报告 skipped', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'active1')
    writeRegistry(home, [])
    const host = await startHost(home, {})
    const r = await host.call('POST', '/auto-archive-cleaner/api/delete', { ids: ['active1'] })
    assert.equal(r.status, 200)
    assert.equal(r.payload.deleted, 0)
    assert.equal(r.payload.skipped, 1)
    assert.equal(fs.existsSync(dir), true)
  } finally {
    cleanup(home)
  }
})

test('自动归档在 dryRun 下不改注册表', async () => {
  const home = makeHome()
  try {
    addSession(home, '--w--', 'aadry', 30)
    writeRegistry(home, [])
    await runOnce(home, { autoArchiveDays: 7, dryRun: true })
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, [])
  } finally {
    cleanup(home)
  }
})

test('状态文件缺少 seen 时保留 retry 与历史', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    fs.mkdirSync(path.join(home, 'auto-archive-cleaner'), { recursive: true })
    fs.writeFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'),
      JSON.stringify({ retry: { keepme: Date.now() + 600_000 }, history: [{ at: Date.now(), deleted: 1, bytes: 10 }] }))
    await runOnce(home, { graceHours: 24 })
    const st = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    assert.equal(Number(st.retry.keepme) > Date.now(), true, 'retry 应保留')
    assert.equal(st.history.length, 1, '历史应保留')
  } finally {
    cleanup(home)
  }
})

test('隔离区过期清理能处理旧格式条目', async () => {
  const home = makeHome()
  try {
    const trash = path.join(home, 'auto-archive-cleaner', 'trash')
    const legacy = path.join(trash, '1700000000000-oldid')
    fs.mkdirSync(legacy, { recursive: true })
    const old = new Date(Date.now() - 30 * 86_400_000)
    fs.utimesSync(legacy, old, old)
    const mod = await loadPlugin()
    mod.__test.purgeTrash({ trash }, 7, {})
    assert.equal(fs.existsSync(legacy), false)
  } finally {
    cleanup(home)
  }
})

test('隔离区里有坏条目也不影响其他条目', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    const trash = path.join(home, 'auto-archive-cleaner', 'trash')
    fs.mkdirSync(trash, { recursive: true })
    // sidecar 文件（*.json）是 1.11.7 起的正常元数据，不是隔离区条目
    fs.writeFileSync(path.join(trash, 'weird-entry.json'), '{}')
    fs.mkdirSync(path.join(trash, 'weird-entry'), { recursive: true })
    fs.mkdirSync(path.join(trash, '1700000000000__h5a57a5__ok1'), { recursive: true })
    const host = await startHost(home, {})
    const r = await host.call('GET', '/auto-archive-cleaner/api/trash')
    assert.equal(r.status, 200)
    assert.equal(r.payload.items.length, 2)
    assert.equal(r.payload.items.some((x) => x.legacy === true), true)
  } finally {
    cleanup(home)
  }
})

test('候选列表在删除后立刻刷新，不返回已删会话', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'cand1')
    const log = path.join(dir, 'session.v4.jsonl.zstd')
    const old = new Date(Date.now() - 10 * 60_000)
    fs.utimesSync(log, old, old)
    writeRegistry(home, [])
    const host = await startHost(home, {})
    const before = await host.call('GET', '/auto-archive-cleaner/api/candidates')
    assert.equal(before.payload.items.some((x) => x.id === 'cand1'), true)
    await host.call('POST', '/auto-archive-cleaner/api/delete', { ids: ['cand1'] })
    const after = await host.call('GET', '/auto-archive-cleaner/api/candidates')
    assert.equal(after.payload.items.some((x) => x.id === 'cand1'), false)
  } finally {
    cleanup(home)
  }
})

test('候选排序纯函数：按原始字节跨 B/KB/MB/GB 比较，同体积稳定且不改原数组', async () => {
  const { sortCandidates } = await import(pathToFileURL(path.resolve(__dirname, '..', 'lib', 'candidates.js')).href)
  const items = [
    { id: 'mb', size: 2 * 1024 * 1024, ageDays: 3 },
    { id: 'gb', size: 3 * 1024 * 1024 * 1024, ageDays: 1 },
    { id: 'b', size: 512, ageDays: 10 },
    { id: 'kb', size: 900 * 1024, ageDays: 5 },
    { id: 'tie-new', size: 5 * 1024, ageDays: 2 },
    { id: 'tie-old-b', size: 5 * 1024, ageDays: 9 },
    { id: 'tie-old-a', size: 5 * 1024, ageDays: 9 },
    { id: 'bad', size: -1, ageDays: 1 },
    { id: 'missing', ageDays: 1 },
  ]
  const original = items.map((item) => item.id)
  assert.deepEqual(
    sortCandidates(items, 'size-desc').map((item) => item.id),
    ['gb', 'mb', 'kb', 'tie-old-a', 'tie-old-b', 'tie-new', 'b', 'bad', 'missing'],
  )
  assert.deepEqual(
    sortCandidates(items, 'size-asc').map((item) => item.id),
    ['bad', 'missing', 'b', 'tie-old-a', 'tie-old-b', 'tie-new', 'kb', 'mb', 'gb'],
  )
  // 默认序保持旧的 ageDays 降序与稳定相等的相对顺序；未知值也回退到默认序。
  const ageOrder = ['b', 'tie-old-b', 'tie-old-a', 'kb', 'mb', 'tie-new', 'gb', 'bad', 'missing']
  assert.deepEqual(sortCandidates(items, 'age-desc').map((item) => item.id), ageOrder)
  assert.deepEqual(sortCandidates(items, 'not-a-sort').map((item) => item.id), ageOrder)
  assert.deepEqual(sortCandidates(items).map((item) => item.id), ageOrder)
  assert.deepEqual(items.map((item) => item.id), original, '排序不能改动入参数组')
})

test('接口：候选按体积升/降序排序，默认与未知 sort 回退最旧在前', async () => {
  const home = makeHome()
  try {
    const specs = [
      ['alpha-small', 900, 1],
      ['beta-mb', 3 * 1024 * 1024, 5],
      ['gamma-kb', 200 * 1024, 10],
      ['delta-big', 2 * 1024 * 1024, 20],
    ]
    for (const [id, size, ageDays] of specs) {
      const dir = addSession(home, '--w--', id)
      const log = path.join(dir, 'session.v4.jsonl.zstd')
      fs.writeFileSync(log, Buffer.alloc(size))
      const t = new Date(Date.now() - ageDays * 86_400_000)
      fs.utimesSync(log, t, t)
    }
    writeRegistry(home, [])
    const host = await startHost(home, {})
    const get = async (query) => {
      const r = await host.call('GET', '/auto-archive-cleaner/api/candidates' + query)
      assert.equal(r.status, 200)
      assert.equal(r.payload.ok, true)
      return r.payload
    }
    const byAge = await get('')
    assert.equal(byAge.sort, 'age-desc')
    assert.deepEqual(byAge.items.map((x) => x.id), ['delta-big', 'gamma-kb', 'beta-mb', 'alpha-small'])
    const explicitAge = await get('?sort=age-desc')
    assert.equal(explicitAge.sort, 'age-desc')
    assert.deepEqual(explicitAge.items.map((x) => x.id), byAge.items.map((x) => x.id))
    const desc = await get('?sort=size-desc')
    assert.equal(desc.sort, 'size-desc')
    assert.deepEqual(desc.items.map((x) => x.id), ['beta-mb', 'delta-big', 'gamma-kb', 'alpha-small'])
    const asc = await get('?sort=size-asc')
    assert.equal(asc.sort, 'size-asc')
    assert.deepEqual(asc.items.map((x) => x.id), ['alpha-small', 'gamma-kb', 'delta-big', 'beta-mb'])
    const bogus = await get('?sort=largest-first')
    assert.equal(bogus.sort, 'age-desc')
    assert.deepEqual(bogus.items.map((x) => x.id), byAge.items.map((x) => x.id))
    assert.deepEqual(Object.keys(desc.items[0]).sort(), ['ageDays', 'archived', 'id', 'size', 'workspace'])
    assert.equal(desc.items[0].archived, false)
  } finally {
    cleanup(home)
  }
})

test('接口：体积排序作用于全量候选后再截取前 100 条', async () => {
  const home = makeHome()
  try {
    for (let i = 0; i < 102; i += 1) {
      const dir = addSession(home, '--w--', `old-${String(i).padStart(3, '0')}`, 30)
      const log = path.join(dir, 'session.v4.jsonl.zstd')
      fs.writeFileSync(log, Buffer.alloc(128 + i))
      const t = new Date(Date.now() - 30 * 86_400_000)
      fs.utimesSync(log, t, t)
    }
    // 最新的大文件不在“最旧的 100 个”里，但必须是全量体积降序的第一名。
    const dir = addSession(home, '--w--', 'fresh-big')
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(2 * 1024 * 1024))
    writeRegistry(home, [])
    const host = await startHost(home, {})
    const get = async (query) => {
      const r = await host.call('GET', '/auto-archive-cleaner/api/candidates' + query)
      assert.equal(r.status, 200)
      return r.payload
    }
    const byAge = await get('')
    assert.equal(byAge.items.length, 100)
    assert.equal(byAge.items.some((x) => x.id === 'fresh-big'), false, '默认最旧前 100 不应包含刚写入的大文件')
    const desc = await get('?sort=size-desc')
    assert.equal(desc.items.length, 100)
    assert.equal(desc.items[0].id, 'fresh-big')
    assert.equal(desc.items[0].size, 2 * 1024 * 1024)
    for (let i = 1; i < desc.items.length; i += 1) assert.ok(desc.items[i - 1].size >= desc.items[i].size)
    const asc = await get('?sort=size-asc')
    assert.equal(asc.items.length, 100)
    for (let i = 1; i < asc.items.length; i += 1) assert.ok(asc.items[i - 1].size <= asc.items[i].size)
    assert.equal(asc.items.some((x) => x.id === 'fresh-big'), false, '最小的 100 个不应包含 2 MB 大文件')
  } finally {
    cleanup(home)
  }
})

test('容量上限同样受单轮上限约束', async () => {
  const home = makeHome()
  try {
    const dirs = []
    for (let i = 0; i < 6; i += 1) {
      const dir = addSession(home, '--w--', 'q' + i)
      const log = path.join(dir, 'session.v4.jsonl.zstd')
      fs.writeFileSync(log, Buffer.alloc(1048576))
      const old = new Date(Date.now() - (30 - i) * 3_600_000)
      fs.utimesSync(log, old, old)
      dirs.push(dir)
    }
    writeRegistry(home, [])
    await runOnce(home, { maxTotalMB: 1, maxDeletesPerRun: 2 })
    const left = dirs.filter((d) => fs.existsSync(d)).length
    assert.equal(left, 4, '只应删 2 个')
  } finally {
    cleanup(home)
  }
})

test('maxDeletesPerRun=0 时自动归档也不动注册表', async () => {
  const home = makeHome()
  try {
    addSession(home, '--w--', 'obsaa', 30)
    writeRegistry(home, [])
    await runOnce(home, { autoArchiveDays: 7, maxDeletesPerRun: 0 })
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, [], '只观察模式不应自动归档')
  } finally {
    cleanup(home)
  }
})

test('只观察模式也不会清理过期隔离区', async () => {
  const home = makeHome()
  try {
    const trash = path.join(home, 'auto-archive-cleaner', 'trash')
    const oldEntry = path.join(trash, '1700000000000__h5a57a5__o1')
    fs.mkdirSync(oldEntry, { recursive: true })
    const old = new Date(Date.now() - 30 * 86_400_000)
    fs.utimesSync(oldEntry, old, old)
    writeRegistry(home, [])
    await runOnce(home, { trashDays: 7, maxDeletesPerRun: 0 })
    assert.equal(fs.existsSync(oldEntry), true, '只观察时不应删除过期条目')
  } finally {
    cleanup(home)
  }
})

// ---------- 删除双保险 / 原因计数 / 明细 / Webhook ----------
test('活动保护：5 分钟内有写入的会话本轮不删', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'act1')
    writeRegistry(home, ['session-act1'])
    writeState(home, { act1: Date.now() - 25 * 3_600_000 })
    const host = await startHost(home, { graceHours: 0, protectActiveMinutes: 5 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r.status, 200)
    assert.equal(fs.existsSync(dir), true, '刚写过的会话不应被删')
    assert.equal(r.payload.reasons.active, 1)
    assert.ok(r.payload.details.some((d) => d.id === 'act1' && d.action === 'skip'), JSON.stringify(r.payload.details))
  } finally {
    cleanup(home)
  }
})

test('活动保护可关闭：protectActiveMinutes=0 时照常删', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'act2')
    writeRegistry(home, ['session-act2'])
    writeState(home, { act2: Date.now() - 25 * 3_600_000 })
    const host = await startHost(home, { graceHours: 0, protectActiveMinutes: 0 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(fs.existsSync(dir), false)
    assert.equal(r.payload.reasons.active, 0)
  } finally {
    cleanup(home)
  }
})

test('白名单命中计入 reasons.whitelist', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'wl1')
    writeRegistry(home, ['session-wl1'])
    writeState(home, { wl1: Date.now() - 25 * 3_600_000 })
    const host = await startHost(home, { graceHours: 0, protectActiveMinutes: 0, protect: { ids: ['wl1'] } })
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(fs.existsSync(dir), true)
    assert.equal(r.payload.reasons.whitelist, 1)
  } finally {
    cleanup(home)
  }
})

test('history 记录 reasons 与 ids', async () => {
  const home = makeHome()
  try {
    addSession(home, '--w--', 'h1')
    writeRegistry(home, ['session-h1'])
    writeState(home, { h1: Date.now() - 25 * 3_600_000 })
    const host = await startHost(home, { graceHours: 0, protectActiveMinutes: 0 })
    await host.call('POST', '/auto-archive-cleaner/api/run', {})
    const st = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    const last = st.history[st.history.length - 1]
    assert.equal(last.deleted, 1)
    assert.deepEqual(last.ids, ['h1'])
    assert.equal(typeof last.reasons, 'object')
  } finally {
    cleanup(home)
  }
})

test('预览返回逐条明细', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'p1')
    writeRegistry(home, ['session-p1'])
    writeState(home, { p1: Date.now() - 25 * 3_600_000 })
    const host = await startHost(home, { graceHours: 0, protectActiveMinutes: 0 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/preview', {})
    assert.equal(r.payload.dryRun, true)
    assert.ok(r.payload.details.some((d) => d.id === 'p1' && d.action === 'delete'), JSON.stringify(r.payload.details))
    assert.ok(r.payload.details.every((d) => typeof d.reason === 'string'))
    assert.equal(fs.existsSync(dir), true, '预览不能真删')
  } finally {
    cleanup(home)
  }
})

test('Webhook 不可达不影响清理结果', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'wh1')
    writeRegistry(home, ['session-wh1'])
    writeState(home, { wh1: Date.now() - 25 * 3_600_000 })
    const host = await startHost(home, { graceHours: 0, protectActiveMinutes: 0, notifyWebhook: 'http://127.0.0.1:9/hook' })
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(fs.existsSync(dir), false, '清理必须照常完成')
    assert.equal(r.payload.reasons.failed, 0)
    assert.match(r.payload.logs.join('\n'), /Webhook/)
  } finally {
    cleanup(home)
  }
})

test('老存档没有 reasons/ids 字段也能跑', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'oldst')
    writeRegistry(home, ['session-oldst'])
    writeState(home, { oldst: Date.now() - 25 * 3_600_000 })
    const host = await startHost(home, { graceHours: 0, protectActiveMinutes: 0 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r.status, 200)
    assert.equal(fs.existsSync(dir), false)
  } finally {
    cleanup(home)
  }
})

// ---------- 审计修复回归（lastRun / kind / overLimit / currentSession / 手动保护 / webhook ids） ----------
const http = require('node:http')

test('只跳过不删除的一轮也会更新 lastRun 与 /state.lastSummary', async () => {
  const home = makeHome()
  try {
    addSession(home, '--w--', 'onlyskip')
    writeRegistry(home, ['session-onlyskip'])
    writeState(home, { onlyskip: Date.now() - 25 * 3_600_000 })
    const host = await startHost(home, { graceHours: 0, protectActiveMinutes: 5 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r.payload.reasons.active, 1)
    const st = await host.call('GET', '/auto-archive-cleaner/api/state')
    assert.ok(st.payload.lastSummary, '应该有 lastSummary')
    assert.equal(st.payload.lastSummary.deleted, 0)
    assert.equal(st.payload.lastSummary.reasons.active, 1)
  } finally {
    cleanup(home)
  }
})

test('手动删除不冒充自动结果', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'manual1')
    const log = path.join(dir, 'session.v4.jsonl.zstd')
    const old = new Date(Date.now() - 10 * 60_000)
    fs.utimesSync(log, old, old)
    writeRegistry(home, [])
    const host = await startHost(home, {})
    const del = await host.call('POST', '/auto-archive-cleaner/api/delete', { ids: ['manual1'] })
    assert.equal(del.payload.deleted, 1)
    const hist = await host.call('GET', '/auto-archive-cleaner/api/history')
    assert.equal(hist.payload.history[hist.payload.history.length - 1].kind, 'manual')
    const st = await host.call('GET', '/auto-archive-cleaner/api/state')
    assert.equal(st.payload.lastSummary, null, '手动删除不该出现在自动 lastSummary 里')
  } finally {
    cleanup(home)
  }
})

test('超过单轮上限的会话计入 overLimit 且有 defer 明细', async () => {
  const home = makeHome()
  try {
    for (const id of ['ov1', 'ov2', 'ov3']) addSession(home, '--w--', id)
    writeRegistry(home, ['session-ov1', 'session-ov2', 'session-ov3'])
    writeState(home, {
      ov1: Date.now() - 25 * 3_600_000,
      ov2: Date.now() - 25 * 3_600_000,
      ov3: Date.now() - 25 * 3_600_000,
    })
    const host = await startHost(home, { graceHours: 0, protectActiveMinutes: 0, maxDeletesPerRun: 1 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r.payload.reasons.overLimit, 2)
    assert.ok(r.payload.details.some((d) => d.action === 'defer'), JSON.stringify(r.payload.details))
  } finally {
    cleanup(home)
  }
})

test('当前会话与最近写入分开计数', async () => {
  const home = makeHome()
  try {
    addSession(home, '--w--', 'cs1', 1)
    writeRegistry(home, ['session-cs1'])
    writeState(home, { cs1: Date.now() - 25 * 3_600_000 })
    process.env.DSH_SESSION_ID = 'cs1'
    const host = await startHost(home, { graceHours: 0, protectActiveMinutes: 0 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r.payload.reasons.currentSession, 1, JSON.stringify(r))
    assert.equal(r.payload.reasons.active, 0, JSON.stringify(r))
    assert.equal(r.payload.deleted, 0, JSON.stringify(r))
  } finally {
    delete process.env.DSH_SESSION_ID
    cleanup(home)
  }
})

test('手动删除遵守 protectActiveMinutes', async () => {
  const home = makeHome()
  try {
    addSession(home, '--w--', 'mp1')
    writeRegistry(home, [])
    const host = await startHost(home, { protectActiveMinutes: 5 })
    const skipped = await host.call('POST', '/auto-archive-cleaner/api/delete', { ids: ['mp1'] })
    assert.equal(skipped.payload.deleted, 0)
    assert.equal(skipped.payload.skipped, 1)
    const host2 = await startHost(home, { protectActiveMinutes: 0 })
    const done = await host2.call('POST', '/auto-archive-cleaner/api/delete', { ids: ['mp1'] })
    assert.equal(done.payload.deleted, 1)
  } finally {
    cleanup(home)
  }
})

test('Webhook 默认不带 ids，打开开关才带', async () => {
  const home = makeHome()
  const bodies = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => { bodies.push(raw); res.end('ok') })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    addSession(home, '--w--', 'wh2')
    writeRegistry(home, ['session-wh2'])
    writeState(home, { wh2: Date.now() - 25 * 3_600_000 })
    const host = await startHost(home, {
      graceHours: 0, protectActiveMinutes: 0,
      notifyWebhook: `http://127.0.0.1:${port}/hook`,
    })
    await host.call('POST', '/auto-archive-cleaner/api/run', {})
    await new Promise((r) => setTimeout(r, 400))
    assert.equal(bodies.length, 1, '应该收到一次 webhook')
    const payload = JSON.parse(bodies[0])
    assert.equal('ids' in payload, false, '默认不该带 ids')
    assert.equal(payload.deleted, 1)

    addSession(home, '--w--', 'wh3')
    writeRegistry(home, ['session-wh3'])
    writeState(home, { wh3: Date.now() - 25 * 3_600_000 })
    const host2 = await startHost(home, {
      graceHours: 0, protectActiveMinutes: 0,
      notifyWebhook: `http://127.0.0.1:${port}/hook`,
      notifyWebhookIncludeIds: true,
    })
    await host2.call('POST', '/auto-archive-cleaner/api/run', {})
    await new Promise((r) => setTimeout(r, 400))
    assert.equal(bodies.length, 2)
    assert.deepEqual(JSON.parse(bodies[1]).ids, ['wh3'])
  } finally {
    await new Promise((resolve) => server.close(resolve))
    cleanup(home)
  }
})


test('maxTotalMB 支持小数（不会被 floor 成 0 而静默关闭）', async () => {
  const home = makeHome()
  try {
    const dirs = []
    for (let i = 0; i < 4; i += 1) {
      const dir = addSession(home, '--big--', `mb${i}`, i + 1)
      const log = path.join(dir, 'session.v4.jsonl.zstd')
      fs.writeFileSync(log, Buffer.alloc(200 * 1024))
      const t = new Date(Date.now() - (i + 1) * 86_400_000)
      fs.utimesSync(log, t, t)
      dirs.push(dir)
    }
    writeRegistry(home, [])
    const host = await startHost(home, { maxTotalMB: 0.3, protectActiveMinutes: 0, maxDeletesPerRun: 2 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    const left = dirs.filter((d) => fs.existsSync(d)).length
    assert.equal(r.payload.deleted, 2, JSON.stringify(r.payload))
    assert.equal(left, 2)
    assert.equal(r.payload.reasons.overLimit, 1, '超出单轮上限的应计入 overLimit')
  } finally {
    cleanup(home)
  }
})

// ---------- 1.11.5 回归：设置面板字段、白名单前缀、真实 DSH 会话 id 形态 ----------

test('state 暴露 notifyWebhookIncludeIds（面板开关不会被保存成关）', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    const on = await startHost(home, { notifyWebhookIncludeIds: true })
    const r = await on.call('GET', '/auto-archive-cleaner/api/state')
    assert.equal(r.status, 200)
    assert.equal(r.payload.config.notifyWebhookIncludeIds, true)
    const off = await startHost(home, {})
    const r2 = await off.call('GET', '/auto-archive-cleaner/api/state')
    assert.equal(r2.payload.config.notifyWebhookIncludeIds, false)
  } finally {
    cleanup(home)
  }
})

test('白名单 ids 支持带 ^session- 前缀的正则（README 示例）', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'wlp1', 30)
    writeRegistry(home, [])
    await runOnce(home, { idleDays: 7, idleIncludeActive: true, protect: { ids: ['^session-wlp1$'] } })
    assert.equal(fs.existsSync(dir), true, '^session-xxx 这种写法应该保护会话')
  } finally {
    cleanup(home)
  }
})

function addRawSession(home, workspace, dirName, ageDays = 0) {
  const dir = path.join(home, 'sessions', workspace, dirName)
  fs.mkdirSync(dir, { recursive: true })
  const log = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(log, Buffer.alloc(512))
  if (ageDays > 0) {
    const t = new Date(Date.now() - ageDays * 86_400_000)
    fs.utimesSync(log, t, t)
  }
  return dir
}

test('裸 UUID 老会话：自动归档写原始 id，隔离区保留原目录名，恢复后原样挂回', async () => {
  const home = makeHome()
  try {
    const mod = await loadPlugin()
    const wsPath = 'D:\\rawws'
    const wsDir = mod.__test.encodeWorkspaceDir(wsPath)
    const id = '22222222-2222-4222-8222-222222222222'
    const dir = addRawSession(home, wsDir, id, 30)
    fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { archivedSessionIds: [] },
      tables: { workspaces: { w1: { path: wsPath, title: 'rawws', sessionIds: [id] } } },
    }))
    await runOnce(home, { autoArchiveDays: 7 })
    let reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, [id], '应写裸 UUID，不能自行补 session-')

    fs.writeFileSync(
      path.join(home, 'auto-archive-cleaner', 'state.json'),
      JSON.stringify({ version: 1, seen: { [id]: Date.now() - 25 * 3_600_000 }, retry: {} }),
    )
    await runOnce(home, { graceHours: 24, trashDays: 7 })
    assert.equal(fs.existsSync(dir), false)
    const trash = path.join(home, 'auto-archive-cleaner', 'trash')
    const entries = fs.readdirSync(trash).filter((name) => !name.endsWith('.json'))
    assert.equal(entries.length, 1)
    const meta = JSON.parse(fs.readFileSync(path.join(trash, entries[0] + '.json'), 'utf8'))
    assert.equal(meta.id, id, 'sidecar 应保留原始目录名')
    assert.equal(meta.workspace, wsDir)

    const res = await mod.__test.restoreFromTrash({
      sessions: path.join(home, 'sessions'),
      trash,
      registry: path.join(home, 'storages', 'workspace.json'),
    }, entries[0], 24, undefined, { ctx: makeCtx(home, []) })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.id, id)
    assert.equal(fs.existsSync(path.join(dir, 'session.v4.jsonl.zstd')), true)
    reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.tables.workspaces.w1.sessionIds, [id])
  } finally {
    cleanup(home)
  }
})

test('旧版隔离区条目（id 被去掉 session- 前缀）恢复时按日志 header.id 还原', async () => {
  const home = makeHome()
  try {
    const zlib = require('node:zlib')
    if (typeof zlib.zstdCompressSync !== 'function') return
    const mod = await loadPlugin()
    const wsName = '--w--'
    fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { archivedSessionIds: [] },
      tables: { workspaces: { w1: { path: 'w', title: 'w', sessionIds: [] } } },
    }))
    const trash = path.join(home, 'auto-archive-cleaner', 'trash')
    const name = `1700000000000__h${Buffer.from(wsName).toString('hex')}__legacy1`
    const entry = path.join(trash, name)
    fs.mkdirSync(entry, { recursive: true })
    const header = { type: 'session', version: 4, id: 'session-legacy1', createdAt: Date.now(), cwd: 'D:\\legacy' }
    fs.writeFileSync(path.join(entry, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n')))
    const res = await mod.__test.restoreFromTrash({
      sessions: path.join(home, 'sessions'),
      trash,
      registry: path.join(home, 'storages', 'workspace.json'),
    }, name, 24, undefined, { ctx: makeCtx(home, []) })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.id, 'session-legacy1')
    assert.equal(fs.existsSync(path.join(home, 'sessions', wsName, 'session-legacy1', 'session.v4.jsonl.zstd')), true)
  } finally {
    cleanup(home)
  }
})

test('encodeWorkspaceDir 与 DSH projectKey 对齐（~、连续分隔符、非 BMP、截断）', async () => {
  const mod = await loadPlugin()
  const enc = mod.__test.encodeWorkspaceDir
  assert.equal(enc('D:\\插件'), '--D-~63D2~4EF6--')
  assert.equal(enc('C:\\a\\\\b'), '--C-a-b--')
  assert.equal(enc('C:\\a~b'), '--C-a~007Eb--')
  assert.equal(enc('C:\\-x'), '--C--x--')
  assert.equal(enc('C:\\😀'), '--C-~D83D~DE00--')
  assert.equal(enc('///abc'), '--abc--')
  assert.equal(enc('D:\\' + 'a'.repeat(300)), '--' + ('D-' + 'a'.repeat(249)) + '--')
  assert.throws(() => enc(''))
})

// ---------- 1.11.6 回归：投影缓存沿用真实目录名、宽限期反馈、手动当前会话保护、白名单推断 ----------

test('删除 session- 前缀会话会清掉同名投影缓存；缺目录时回退清两种历史文件名', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'pc1', 1)
    writeRegistry(home, ['session-pc1'])
    writeState(home, { pc1: Date.now() - 25 * 3_600_000 })
    const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(cacheDir, 'session-pc1.json'), '{}')
    fs.writeFileSync(path.join(cacheDir, 'pc1.json'), '{}') // 对照：不是这个会话的缓存
    const host = await startHost(home, { graceHours: 24, protectActiveMinutes: 0 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r.status, 200)
    assert.equal(r.payload.deleted, 1, JSON.stringify(r.payload))
    assert.equal(fs.existsSync(dir), false)
    assert.equal(fs.existsSync(path.join(cacheDir, 'session-pc1.json')), false, '应删掉真正的投影缓存')
    assert.equal(fs.existsSync(path.join(cacheDir, 'pc1.json')), true, '不能顺手删另一个会话的裸 UUID 缓存')

    // 目录已不在的归档会话（例如被宿主自己删掉）：两种历史文件名的缓存都要补清
    writeRegistry(home, ['session-ghostpc'])
    writeState(home, { ghostpc: Date.now() - 25 * 3_600_000 })
    fs.writeFileSync(path.join(cacheDir, 'ghostpc.json'), '{}')
    fs.writeFileSync(path.join(cacheDir, 'session-ghostpc.json'), '{}')
    const r2 = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r2.status, 200)
    assert.equal(fs.existsSync(path.join(cacheDir, 'ghostpc.json')), false)
    assert.equal(fs.existsSync(path.join(cacheDir, 'session-ghostpc.json')), false)
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, [])
  } finally {
    cleanup(home)
  }
})

test('手动删除也会按真实目录名清掉同名投影缓存', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'pcm1')
    const log = path.join(dir, 'session.v4.jsonl.zstd')
    const old = new Date(Date.now() - 10 * 60_000)
    fs.utimesSync(log, old, old)
    writeRegistry(home, [])
    const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(cacheDir, 'session-pcm1.json'), '{}')
    fs.writeFileSync(path.join(cacheDir, 'pcm1.json'), '{}')
    const host = await startHost(home, { protectActiveMinutes: 5 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/delete', { ids: ['session-pcm1'] })
    assert.equal(r.status, 200)
    assert.equal(r.payload.deleted, 1, JSON.stringify(r.payload))
    assert.equal(r.payload.skippedCurrent, 0)
    assert.equal(fs.existsSync(path.join(cacheDir, 'session-pcm1.json')), false)
    assert.equal(fs.existsSync(path.join(cacheDir, 'pcm1.json')), true)
  } finally {
    cleanup(home)
  }
})

test('手动删除跳过当前正在使用的会话并返回 skippedCurrent', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--cur--', 'curm1')
    writeRegistry(home, ['session-curm1'])
    const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(cacheDir, 'session-curm1.json'), '{}')
    process.env.DSH_SESSION_ID = 'curm1'
    const host = await startHost(home, { protectActiveMinutes: 0 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/delete', { ids: ['curm1'] })
    assert.equal(r.status, 200)
    assert.equal(r.payload.deleted, 0, JSON.stringify(r.payload))
    assert.equal(r.payload.skippedCurrent, 1)
    assert.equal(r.payload.skipped, 0)
    assert.equal(fs.existsSync(dir), true, '当前会话目录不能被手动删除')
    assert.equal(fs.existsSync(path.join(cacheDir, 'session-curm1.json')), true, '当前会话缓存也要保留')
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, ['session-curm1'], '注册表里的当前会话不能被移除')
    assert.ok(r.logs.some((line) => line.includes('当前正在使用')), JSON.stringify(r.logs))
  } finally {
    delete process.env.DSH_SESSION_ID
    cleanup(home)
  }
})

test('取消归档后旧 seen 会被清掉，重新归档从新计时宽限期', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'reseed1', 30)
    writeRegistry(home, [])
    writeState(home, { reseed1: Date.now() - 25 * 3_600_000 })
    await runOnce(home, { graceHours: 24 })
    let st = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    assert.equal(st.seen.reseed1, undefined, '取消归档后旧的宽限计时应被清掉')
    const before = Date.now()
    writeRegistry(home, ['session-reseed1'])
    await runOnce(home, { graceHours: 24 })
    assert.equal(fs.existsSync(dir), true, '重新归档应重新计宽限期，不能沿用旧时间立刻删除')
    st = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    assert.ok(st.seen.reseed1 >= before, `应重新登记 now，实际 ${st.seen.reseed1}`)
    assert.equal(st.lastRun.inGrace, 1)
    assert.equal(st.lastRun.nextDueAt, st.seen.reseed1 + 24 * 3_600_000)
  } finally {
    cleanup(home)
  }
})

test('没有删除时 /run 与 /preview 都返回宽限数与下次到期时间，日志说明原因', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'graceinfo1')
    writeRegistry(home, ['session-graceinfo1'])
    const first = Date.now() - 3_600_000
    const due = first + 24 * 3_600_000
    writeState(home, { graceinfo1: first })
    const host = await startHost(home, { graceHours: 24, protectActiveMinutes: 0 })
    const pre = await host.call('POST', '/auto-archive-cleaner/api/preview', {})
    assert.equal(pre.status, 200)
    assert.equal(pre.payload.deleted, 0)
    assert.equal(pre.payload.inGrace, 1, JSON.stringify(pre.payload))
    assert.equal(pre.payload.nextDueAt, due)

    const run = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(run.status, 200)
    assert.equal(run.payload.deleted, 0, JSON.stringify(run.payload))
    assert.equal(run.payload.inGrace, 1)
    assert.equal(run.payload.nextDueAt, due)
    assert.equal(fs.existsSync(dir), true)
    assert.ok(run.payload.logs.some((line) => line.includes('宽限期内') && line.includes('到期')), JSON.stringify(run.payload.logs))

    const st = await host.call('GET', '/auto-archive-cleaner/api/state')
    assert.equal(st.payload.lastSummary.inGrace, 1)
    assert.equal(st.payload.lastSummary.nextDueAt, due)
  } finally {
    cleanup(home)
  }
})

function writeProjcache(home, fileName, cwd) {
  const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.writeFileSync(path.join(cacheDir, fileName), JSON.stringify({ version: 1, record: { identity: { cwd } } }))
}

test('自动归档也会按前缀投影缓存识别工作区白名单', async () => {
  const home = makeHome()
  try {
    const wsPath = 'D:\\ProtectedAuto'
    const dir = addSession(home, '--other--', 'wsauto1', 30)
    writeRegistry(home, [])
    writeProjcache(home, 'session-wsauto1.json', wsPath)
    await runOnce(home, { autoArchiveDays: 7, protect: { workspaces: [wsPath] } })
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, [], '工作区白名单应阻止自动归档')
    assert.equal(fs.existsSync(dir), true)
  } finally {
    cleanup(home)
  }
})

// ---- 1.12.0 回归：恢复保护、预览契约、失败语义、隔离区清空、校验与锁 ----

function pathsOf(home) {
  return {
    home,
    registry: path.join(home, 'storages', 'workspace.json'),
    sessions: path.join(home, 'sessions'),
    projcache: path.join(home, 'storages', 'session_projcache', 'sessions'),
    stateFile: path.join(home, 'auto-archive-cleaner', 'state.json'),
    trash: path.join(home, 'auto-archive-cleaner', 'trash'),
  }
}

test('恢复保护期内闲置规则跳过；过期后自动清理 restored 记录', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'rp1', 30)
    writeRegistry(home, [])
    fs.mkdirSync(path.join(home, 'auto-archive-cleaner'), { recursive: true })
    fs.writeFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'),
      JSON.stringify({ version: 1, seen: {}, retry: {}, restored: { rp1: Date.now() } }))
    await runOnce(home, { idleDays: 7, idleIncludeActive: true, restoreProtectHours: 24 })
    assert.equal(fs.existsSync(dir), true, '保护期内不应被闲置规则删除')
    let state = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    assert.equal(typeof state.restored.rp1, 'number')
    fs.writeFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'),
      JSON.stringify({ version: 1, seen: {}, retry: {}, restored: { rp1: Date.now() - 25 * 3_600_000 } }))
    await runOnce(home, { idleDays: 7, idleIncludeActive: true, restoreProtectHours: 24 })
    assert.equal(fs.existsSync(dir), false, '保护期过期后应正常清理')
    state = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    assert.deepEqual(state.restored || {}, {}, '过期保护记录应被清理')
  } finally {
    cleanup(home)
  }
})

test('无效保护正则失败关闭：不删任何会话并在 /state 报告 configErrors', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'bp1')
    writeRegistry(home, ['session-bp1'])
    writeState(home, { bp1: Date.now() - 25 * 3_600_000 })
    const host = await startHost(home, { graceHours: 24, protect: { ids: ['['] } })
    const before = fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8')
    const st = await host.call('GET', '/auto-archive-cleaner/api/state')
    assert.ok(st.payload.configErrors.length > 0)
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r.payload.deleted, 0)
    assert.equal(fs.existsSync(dir), true)
    assert.equal(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'), before)
  } finally {
    cleanup(home)
  }
})

test('preview 返回 planned 对象且零副作用；上限截断标为 defer', async () => {
  const home = makeHome()
  try {
    const dirs = []
    for (let i = 0; i < 3; i += 1) dirs.push(addSession(home, '--w--', `pv${i}`))
    writeRegistry(home, ['session-pv0', 'session-pv1', 'session-pv2'])
    const seen = {}
    for (let i = 0; i < 3; i += 1) seen[`pv${i}`] = Date.now() - 25 * 3_600_000
    writeState(home, seen)
    const before = fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8')
    const host = await startHost(home, { graceHours: 24, maxDeletesPerRun: 1, trashDays: 7, protectActiveMinutes: 0 })
    const r = await host.call('POST', '/auto-archive-cleaner/api/preview', {})
    assert.equal(r.status, 200)
    assert.equal(r.payload.planned.count, 1)
    assert.ok(r.payload.planned.bytes > 0)
    assert.equal(r.payload.planned.toTrash, true)
    assert.equal(r.payload.deleted, 0)
    assert.equal(r.payload.details.filter((d) => d.action === 'delete').length, 1)
    assert.equal(r.payload.details.filter((d) => d.action === 'defer').length, 2)
    assert.equal(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'), before)
    assert.ok(dirs.every((d) => fs.existsSync(d)))
  } finally {
    cleanup(home)
  }
})

test('手动删除注册表失败时返回 partial，文件已移走且记 pendingCleanup', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'mp1')
    const prefix = path.join(home, 'storages')
    fs.mkdirSync(prefix, { recursive: true })
    fs.writeFileSync(path.join(prefix, 'workspace.json'), '{broken json')
    const mod = await loadPlugin()
    const res = await mod.__test.manualDelete(pathsOf(home), ['mp1'], { trashDays: 7, protectActiveMinutes: 0 }, null, { ctx: makeCtx(home, []) })
    assert.equal(res.deleted, 1)
    assert.equal(res.ok, false)
    assert.equal(res.partial, true)
    assert.ok(Array.isArray(res.warnings) && res.warnings.length > 0)
    assert.equal(fs.existsSync(dir), false)
    const state = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    assert.ok(state.pendingCleanup.includes('mp1'))
  } finally {
    cleanup(home)
  }
})

test('trash-purge：all 清掉全部直属残留（含损坏/临时），names 按名清理，非法入参 400', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    const p = pathsOf(home)
    const mod = await loadPlugin()
    const t = mod.__test
    const dir = addSession(home, '--w--', 'tp1')
    const first = path.basename(t.moveToTrash(dir, p.trash, 'session-tp1', null))
    assert.ok(first.length <= 50, '短条目标识不应拼接原路径')
    assert.ok(t.listTrashEntries(p.trash).some((e) => e.name === first && e.legacy === false && e.valid))
    const stale = path.join(p.trash, 'stray.tmp')
    fs.writeFileSync(stale, 'x')
    let bad = t.emptyTrash(p, { all: true, names: ['x'] }, null)
    assert.equal(bad.ok, false)
    bad = t.emptyTrash(p, { names: ['..'] }, null)
    assert.equal(bad.ok, false)
    let done = t.emptyTrash(p, { all: true }, null)
    assert.equal(done.ok, true)
    assert.equal(done.removed, 2)
    assert.equal(fs.existsSync(stale), false)
    assert.deepEqual(t.listTrashEntries(p.trash), [])

    const dir2 = addSession(home, '--w--', 'tp2')
    const second = path.basename(t.moveToTrash(dir2, p.trash, 'session-tp2', null))
    done = t.emptyTrash(p, { names: [second] }, null)
    assert.equal(done.ok, true)
    assert.equal(done.removed, 1)
    assert.deepEqual(t.listTrashEntries(p.trash), [])

    const host = await startHost(home, {})
    const r = await host.call('POST', '/auto-archive-cleaner/api/trash-purge', { names: ['a/b'] })
    assert.equal(r.status, 400)
    assert.equal(r.payload.ok, false)
  } finally {
    cleanup(home)
  }
})

test('锁：存活 PID 的 11 分钟旧锁仍 409；死锁可回收', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    fs.mkdirSync(path.join(home, 'auto-archive-cleaner'), { recursive: true })
    const lock = path.join(home, 'auto-archive-cleaner', 'run.lock')
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() - 11 * 60_000, token: 'live-owner' }))
    const host = await startHost(home, {})
    let r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r.status, 409)
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, 'live-owner')
    // v2 把旧的普通文件锁视作「无法确认持有者的遗留锁」：30 秒宽限内宁可 409，
    // 宽限过期后才回收。模拟一份已经过期很久的旧版死锁。
    fs.writeFileSync(lock, JSON.stringify({ pid: 2147483000, at: Date.now(), token: 'dead-owner' }))
    const old = new Date(Date.now() - 31_000)
    fs.utimesSync(lock, old, old)
    r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r.status, 200)
  } finally {
    cleanup(home)
  }
})

test('POST /config：未知键、只填一端窗口、无效正则、错类型均 400 且不调用保存', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    const host = await startHost(home, {})
    const cases = [
      { unknownKey: 1 },
      { runHoursStart: 3, runHoursEnd: -1 },
      { protect: { ids: ['['], workspaces: [] } },
      { graceHours: '24' },
      { notifyWebhook: 'ftp://example.com' },
      { __proto__: null, foo: 1 },
    ]
    for (const body of cases) {
      const r = await host.call('POST', '/auto-archive-cleaner/api/config', body)
      assert.equal(r.status, 400, JSON.stringify(body))
      assert.equal(r.payload.ok, false)
    }
  } finally {
    cleanup(home)
  }
})

test('白名单：titles 始终按正则匹配标题；workspaces 按字面量（含括号也不当正则）', async () => {
  const home = makeHome()
  try {
    const wsPath = 'D:\\插件(旧)[1]+x'
    const enc = (await loadPlugin()).__test.encodeWorkspaceDir(wsPath)
    const dirA = addSession(home, enc, 'tt1')
    const dirB = addSession(home, enc, 'tt2')
    fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 2 }, global: { archivedSessionIds: ['session-tt1', 'session-tt2'] },
      tables: { workspaces: { w: { path: wsPath, title: '重要项目 Alpha', sessionIds: ['session-tt1', 'session-tt2'] } } },
    }))
    writeState(home, { tt1: Date.now() - 25 * 3_600_000, tt2: Date.now() - 25 * 3_600_000 })
    await runOnce(home, { graceHours: 24, protect: { titles: ['^重要项目\\s+Alpha$'], workspaces: [] } })
    assert.equal(fs.existsSync(dirA), true, '标题正则命中应保护')
    assert.equal(fs.existsSync(dirB), true)
    await runOnce(home, { graceHours: 24, protect: { titles: [], workspaces: [wsPath] } })
    assert.equal(fs.existsSync(dirA), true, '含括号的路径按字面量命中应保护')
    await runOnce(home, { graceHours: 24, protect: { titles: [], workspaces: [] } })
    assert.equal(fs.existsSync(dirA), false, '去掉保护后应可清理')
  } finally {
    cleanup(home)
  }
})

test('已归档会话也能按前缀投影缓存被工作区白名单保护', async () => {
  const home = makeHome()
  try {
    const wsPath = 'D:\\ProtectedArch'
    const dir = addSession(home, '--other--', 'wsarch1')
    writeRegistry(home, ['session-wsarch1'])
    writeProjcache(home, 'session-wsarch1.json', wsPath)
    writeState(home, { wsarch1: Date.now() - 25 * 3_600_000 })
    await runOnce(home, { graceHours: 24, protect: { workspaces: [wsPath] } })
    assert.equal(fs.existsSync(dir), true, '宽限期到了也应被工作区白名单保护')
  } finally {
    cleanup(home)
  }
})

// ---------- 1.14.3 故障边界回归 ----------

test('宿主 Session Store 里仍然存活的会话受保护（不依赖环境变量）', async () => {
  const home = makeHome()
  try {
    const dirA = addSession(home, '--w--', 'live1', 30)
    const dirB = addSession(home, '--w--', 'live2', 30)
    const dirC = addSession(home, '--w--', 'live3', 30)
    writeRegistry(home, ['session-live1', 'session-live2', 'session-live3'])
    writeState(home, { live1: Date.now() - 25 * 3_600_000, live2: Date.now() - 25 * 3_600_000, live3: Date.now() - 25 * 3_600_000 })
    const store = { list: () => [{ header: { id: 'session-live1' } }, { id: 'session-live2' }] }
    const host = await startHost(home, { graceHours: 24, protectActiveMinutes: 0 }, { sessionsStore: store })
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r.status, 200)
    assert.equal(fs.existsSync(dirA), true, 'header.id 存活会话应受保护')
    assert.equal(fs.existsSync(dirB), true, '.id 存活会话应受保护')
    assert.equal(fs.existsSync(dirC), false, '非存活会话应可正常清理')
    assert.ok(r.payload.reasons.currentSession >= 2, JSON.stringify(r.payload.reasons))
  } finally {
    cleanup(home)
  }
})

test('自动归档写入注册表失败时不删除该会话，返回 ok:false 并计入 failed', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'arfail1', 30)
    writeRegistry(home, [])
    const host = await startHost(home, {
      autoArchiveDays: 7, idleDays: 7, idleIncludeActive: true, graceHours: 0, protectActiveMinutes: 0,
    }, { registryOptions: { archiveFails: true } })
    const r = await host.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r.status, 200)
    assert.equal(r.payload.deleted, 0, JSON.stringify(r.payload))
    assert.equal(r.payload.ok, false)
    assert.ok(r.payload.reasons.failed >= 1, JSON.stringify(r.payload.reasons))
    assert.equal(fs.existsSync(dir), true, '自动归档未成功时不能继续删除文件')
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, [])
    const st = await host.call('GET', '/auto-archive-cleaner/api/state')
    assert.ok(st.payload.lastSummary.reasons.failed >= 1)
  } finally {
    cleanup(home)
  }
})

test('删除后注册表清理失败：返回 partial，保留 pendingCleanup，下一轮服务恢复后补清', async () => {
  const home = makeHome()
  try {
    const dir = addSession(home, '--w--', 'pendfail1', 30)
    writeRegistry(home, ['session-pendfail1'])
    writeState(home, { pendfail1: Date.now() - 25 * 3_600_000 })
    const failedHost = await startHost(home, { graceHours: 24, protectActiveMinutes: 0, trashDays: 0 }, {
      registryOptions: { unarchiveFails: true, detachFails: true },
    })
    const r = await failedHost.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(r.status, 200)
    assert.equal(r.payload.deleted, 1, JSON.stringify(r.payload))
    assert.equal(r.payload.ok, false)
    assert.equal(r.payload.partial, true)
    assert.ok(Array.isArray(r.payload.warnings) && r.payload.warnings.length > 0)
    assert.equal(fs.existsSync(dir), false)
    let st = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    assert.ok(st.pendingCleanup.includes('pendfail1'), JSON.stringify(st.pendingCleanup))
    let reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, ['session-pendfail1'])

    // 新实例服务正常：下一轮先补清注册表，不再重复删除
    const healthyHost = await startHost(home, { graceHours: 24, protectActiveMinutes: 0, trashDays: 0 })
    const retry = await healthyHost.call('POST', '/auto-archive-cleaner/api/run', {})
    assert.equal(retry.status, 200)
    assert.equal(retry.payload.deleted, 0)
    assert.equal(retry.payload.ok, true, JSON.stringify(retry.payload.warnings))
    reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, [])
    st = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    assert.deepEqual(st.pendingCleanup, [])
  } finally {
    cleanup(home)
  }
})

test('恢复时取消归档失败：回滚已写入的工作区成员关系，文件回到隔离区且不丢隔离', async () => {
  const home = makeHome()
  try {
    const wsPath = 'D:\\rbws'
    const mod = await loadPlugin()
    const wsDir = mod.__test.encodeWorkspaceDir(wsPath)
    const dir = addRawSession(home, wsDir, 'session-rb1', 30)
    writeRegistryFile(home, {
      unit: { name: 'workspace', version: 2 },
      global: { archivedSessionIds: ['session-rb1'] },
      tables: { workspaces: { w1: { path: wsPath, title: 'rb', sessionIds: ['session-rb1'] } } },
    })
    writeState(home, { rb1: Date.now() - 25 * 3_600_000 })
    await runOnce(home, { graceHours: 24, trashDays: 7, protectActiveMinutes: 0 })
    assert.equal(fs.existsSync(dir), false, '会话应已移入隔离区')
    const trash = path.join(home, 'auto-archive-cleaner', 'trash')
    const entry = fs.readdirSync(trash).find((name) => !name.endsWith('.json'))
    assert.ok(entry, '应有隔离区条目')
    const res = await mod.__test.restoreFromTrash(pathsOf(home), entry, 24, undefined, {
      ctx: makeCtx(home, [], { registryOptions: { unarchiveFails: true } }),
    })
    assert.equal(res.ok, false, JSON.stringify(res))
    assert.equal(res.rolledBack, true, JSON.stringify(res))
    assert.equal(res.unavailable, false)
    assert.match(String(res.error), /取消归档|unarchive/i)
    assert.equal(fs.existsSync(dir), false, '失败的恢复不应把目录留在会话区')
    assert.equal(fs.existsSync(path.join(trash, entry, 'session.v4.jsonl.zstd')), true, '文件应完整回滚到隔离区等待重试')
    const regAfter = readRegistryFile(home)
    assert.deepEqual(regAfter.tables.workspaces.w1.sessionIds, [], '失败的恢复不能留下误挂载')
    assert.deepEqual(regAfter.global.archivedSessionIds, [], '失败的恢复不能篡改归档集合')
  } finally {
    cleanup(home)
  }
})

test('恢复时取消归档与补偿 detach 都失败：文件留在原位置，不制造悬空注册表条目', async () => {
  const home = makeHome()
  try {
    const wsPath = 'D:\\rbws2'
    const mod = await loadPlugin()
    const wsDir = mod.__test.encodeWorkspaceDir(wsPath)
    const dir = addRawSession(home, wsDir, 'session-rb2', 30)
    writeRegistryFile(home, {
      unit: { name: 'workspace', version: 2 },
      global: { archivedSessionIds: ['session-rb2'] },
      tables: { workspaces: { w1: { path: wsPath, title: 'rb2', sessionIds: ['session-rb2'] } } },
    })
    writeState(home, { rb2: Date.now() - 25 * 3_600_000 })
    await runOnce(home, { graceHours: 24, trashDays: 7, protectActiveMinutes: 0 })
    assert.equal(fs.existsSync(dir), false, '会话应已移入隔离区')
    const trash = path.join(home, 'auto-archive-cleaner', 'trash')
    const entry = fs.readdirSync(trash).find((name) => !name.endsWith('.json'))
    assert.ok(entry, '应有隔离区条目')
    const res = await mod.__test.restoreFromTrash(pathsOf(home), entry, 24, undefined, {
      ctx: makeCtx(home, [], { registryOptions: { unarchiveFails: true, detachFails: true } }),
    })
    assert.equal(res.ok, false, JSON.stringify(res))
    assert.equal(res.rolledBack, false, '补偿失败时不能假装已撤销恢复')
    assert.equal(res.compensated, false)
    assert.equal(res.preservedAt, dir)
    assert.equal(fs.existsSync(dir), true, '文件必须留在原位置，避免注册表指向不存在的目录')
    assert.equal(fs.existsSync(path.join(dir, 'session.v4.jsonl.zstd')), true, '完整日志不能丢')
    assert.equal(fs.existsSync(path.join(trash, entry)), false, '隔离区目录已移出')
    assert.equal(fs.existsSync(path.join(trash, entry + '.json')), false, '不再有用的隔离区清单不应残留')
    const regAfter = readRegistryFile(home)
    assert.deepEqual(regAfter.tables.workspaces.w1.sessionIds, ['session-rb2'], '注册表成员关系与目录位置一致')
    assert.match(String(res.error), /未能撤回|补偿|悬空/)
  } finally {
    cleanup(home)
  }
})

test('doctor 修复遇到注册表失败返回 ok:false，幽灵条目仍在', async () => {
  const home = makeHome()
  try {
    writeRegistryFile(home, {
      unit: { name: 'workspace', version: 2 },
      global: { archivedSessionIds: ['session-ghost1'] },
      tables: { workspaces: { w1: { path: 'D:\\ghost', title: 'ghost', sessionIds: ['session-ghost1'] } } },
    })
    const host = await startHost(home, {}, { registryOptions: { unarchiveFails: true, detachFails: true } })
    const before = await host.call('GET', '/auto-archive-cleaner/api/doctor')
    assert.ok(before.payload.report.ghostIds.includes('ghost1'), JSON.stringify(before.payload.report))
    const fix = await host.call('POST', '/auto-archive-cleaner/api/fix', {})
    assert.equal(fix.status, 500)
    assert.equal(fix.payload.ok, false)
    const after = await host.call('GET', '/auto-archive-cleaner/api/doctor')
    assert.ok(after.payload.report.ghostIds.includes('ghost1'), '修复失败不能谎称已清理')
  } finally {
    cleanup(home)
  }
})

test('candidates 返回排序后的 total（不是当前页条数）', async () => {
  const home = makeHome()
  try {
    for (let i = 0; i < 4; i += 1) addSession(home, '--w--', `cand${i}`, 30 + i)
    writeRegistry(home, [])
    const host = await startHost(home, {})
    const r = await host.call('GET', '/auto-archive-cleaner/api/candidates?sort=size-desc')
    assert.equal(r.status, 200)
    assert.equal(r.payload.total, 4)
    assert.equal(r.payload.items.length, 4)
    assert.equal(r.payload.sort, 'size-desc')
  } finally {
    cleanup(home)
  }
})

test('updateState 同一路径并发更新串行化且不丢字段', async () => {
  const home = makeHome()
  try {
    writeState(home, {})
    const store = await import(pathToFileURL(path.resolve(__dirname, '..', 'lib', 'store.js')).href)
    const paths = pathsOf(home)
    await Promise.all(Array.from({ length: 8 }, (_, i) => store.updateState(paths, (st) => ({ ...st, seen: { ...st.seen, [`conc${i}`]: i } }), null)))
    const st = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
    for (let i = 0; i < 8; i += 1) assert.equal(st.seen[`conc${i}`], i, `并发更新字段 conc${i} 不应丢失`)
  } finally {
    cleanup(home)
  }
})

test('扫描不完整（归一化碰撞）时自动清理、手动删除和体检修复全部失败关闭', async () => {
  const home = makeHome()
  try {
    const a = addSession(home, '--w--', 'dup1', 30)
    const b = path.join(home, 'sessions', '--other--', 'dup1')
    fs.mkdirSync(b, { recursive: true })
    const old = new Date(Date.now() - 30 * 86_400_000)
    fs.writeFileSync(path.join(b, 'session.v4.jsonl.zstd'), Buffer.alloc(512))
    fs.utimesSync(path.join(b, 'session.v4.jsonl.zstd'), old, old)
    writeRegistry(home, [])
    const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(cacheDir, 'dup1.json'), '{}')

    await runOnce(home, { idleDays: 7, idleIncludeActive: true })
    assert.equal(fs.existsSync(a), true, '目录碰撞时不能把任一会话当垃圾删除')
    assert.equal(fs.existsSync(b), true)
    assert.equal(fs.existsSync(path.join(cacheDir, 'dup1.json')), true, '扫描不完整时不能清投影缓存')

    const host = await startHost(home, {})
    const scan = await host.call('GET', '/auto-archive-cleaner/api/doctor')
    assert.equal(scan.payload.report.scanComplete, false)
    const fix = await host.call('POST', '/auto-archive-cleaner/api/fix', {})
    assert.equal(fix.payload.result.blocked, true)
    assert.equal(fix.payload.result.cacheRemoved, 0)
    assert.equal(fix.payload.result.dirsRemoved, 0)
    assert.equal(fs.existsSync(a), true)
    assert.equal(fs.existsSync(b), true)

    const del = await host.call('POST', '/auto-archive-cleaner/api/delete', { ids: ['dup1'] })
    assert.equal(del.payload.ok, false)
    assert.equal(del.payload.deleted, 0)
    assert.equal(fs.existsSync(a), true)
    assert.equal(fs.existsSync(b), true)
  } finally {
    cleanup(home)
  }
})

test('手动删除只把注册表中真实存在并被移除的引用计作幽灵清理', async () => {
  const home = makeHome()
  try {
    const gone = addSession(home, '--w--', 'absent-ghost', 1)
    fs.rmSync(gone, { recursive: true, force: true })
    writeRegistry(home, [])
    const host = await startHost(home, {})
    const empty = await host.call('POST', '/auto-archive-cleaner/api/delete', { ids: ['absent-ghost'] })
    assert.equal(empty.status, 200)
    assert.equal(empty.payload.ok, true)
    assert.equal(empty.payload.deleted, 0)
    assert.equal(empty.payload.ghostIds.includes('absent-ghost'), true, '仍要返回确认集合供已选对账')
    assert.equal(empty.payload.ghostsRemoved, 0, '注册表本来没有该引用时不能谎称清理了幽灵')
    const stateFile = path.join(home, 'auto-archive-cleaner', 'state.json')
    const afterEmpty = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {}
    assert.equal((afterEmpty.history || []).some((h) => h.kind === 'manual'), false)

    writeRegistry(home, ['session-real-ghost'])
    const real = await host.call('POST', '/auto-archive-cleaner/api/delete', { ids: ['real-ghost'] })
    assert.equal(real.status, 200)
    assert.equal(real.payload.deleted, 0)
    assert.equal(real.payload.ghostsRemoved, 1)
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(reg.global.archivedSessionIds, [])
    const afterReal = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.equal(afterReal.history.at(-1).ghosts, 1)
  } finally {
    cleanup(home)
  }
})

test('体检报告的 lockRemoved 只反映真实移除：回收守卫忙时不能虚报', async () => {
  const home = makeHome()
  try {
    writeRegistry(home, [])
    const stateDir = path.join(home, 'auto-archive-cleaner')
    fs.mkdirSync(stateDir, { recursive: true })
    const lockFile = path.join(stateDir, 'run.lock')
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, at: 0, token: 'dead' }))
    const old = new Date(Date.now() - 31_000)
    fs.utimesSync(lockFile, old, old)
    // 另一个实例刚拿到回收守卫：本轮不能移动旧锁，也不能报告已移除。
    fs.mkdirSync(`${lockFile}.reap`)

    const doctor = await import(pathToFileURL(path.resolve(__dirname, '..', 'lib', 'doctor.js')).href)
    const before = doctor.doctorScan(pathsOf(home))
    assert.equal(before.staleLock, true)
    assert.equal(before.scanComplete, true)
    const result = await doctor.doctorFix(pathsOf(home), null)
    assert.equal(result.ok, true)
    assert.equal(result.lockRemoved, false)
    assert.equal(fs.existsSync(lockFile), true)
  } finally {
    cleanup(home)
  }
})

test('手动删除历史记录真实 toTrash：永久删除为 false，移入隔离区为 true', async () => {
  for (const trashDays of [0, 3]) {
    const home = makeHome()
    try {
      const dir = addSession(home, '--w--', `mh${trashDays}`)
      const old = new Date(Date.now() - 20 * 60_000)
      const log = fs.readdirSync(dir).find((n) => n.startsWith('session.'))
      fs.utimesSync(path.join(dir, log), old, old)
      writeRegistry(home, [])
      const host = await startHost(home, { trashDays })
      const r = await host.call('POST', '/auto-archive-cleaner/api/delete', { ids: [`mh${trashDays}`] })
      assert.equal(r.status, 200)
      assert.equal(r.payload.deleted, 1)
      const hist = await host.call('GET', '/auto-archive-cleaner/api/history')
      const last = hist.payload.history[hist.payload.history.length - 1]
      assert.equal(last.kind, 'manual')
      assert.equal(last.toTrash, trashDays > 0)
      assert.equal(fs.existsSync(dir), false, '无论永久删除还是移入隔离区，原位置都不应再有目录')
    } finally { cleanup(home) }
  }
})

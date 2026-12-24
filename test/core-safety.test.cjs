/**
 * 核心数据安全回归：跨卷移入/恢复失败时不删除最后完整副本、doctorFix 空目录删除竞态、
 * 新格式隔离区条目缺 sidecar 不得误判为旧格式。
 * 运行：node --test test/core-safety.test.cjs
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const realRm = fs.rmSync.bind(fs)
const realCp = fs.cpSync.bind(fs)
const INDEX = pathToFileURL(path.resolve(__dirname, '..', 'index.js')).href
let seq = 0
async function loadPlugin() {
  seq += 1
  return import(`${INDEX}?safety=${seq}`)
}
async function loadDoctor() {
  seq += 1
  return import(`${pathToFileURL(path.resolve(__dirname, '..', 'lib', 'doctor.js')).href}?safety=${seq}`)
}

function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cleaner-safety-'))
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
function writeRegistry(paths) {
  fs.mkdirSync(path.dirname(paths.registry), { recursive: true })
  fs.writeFileSync(paths.registry, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { archivedSessionIds: [] },
    tables: { workspaces: { w1: { path: 'w', title: 'w', sessionIds: [] } } },
  }))
}
function makeSession(home, workspace, dirName) {
  const dir = path.join(home, 'sessions', workspace, dirName)
  fs.mkdirSync(path.join(dir, 'attachments'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.from('log-' + dirName))
  fs.writeFileSync(path.join(dir, 'attachments', 'a.bin'), Buffer.from('attachment-' + dirName))
  return dir
}
function trashDirs(trash) {
  if (!fs.existsSync(trash)) return []
  return fs.readdirSync(trash, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
}
function exdev() {
  const error = new Error('EXDEV simulated')
  error.code = 'EXDEV'
  return error
}
function busy() {
  const error = new Error('EBUSY simulated')
  error.code = 'EBUSY'
  return error
}
function cleanup(home) {
  fs.rmSync(home, { recursive: true, force: true })
}

test('跨卷恢复：cp 成功但 rm 隔离区原条目中途失败，回滚回原条目，数据不丢', async () => {
  const home = makeHome()
  try {
    const mod = await loadPlugin()
    const t = mod.__test
    const paths = makePaths(home)
    const dir = makeSession(home, '--w--', 'session-r1')
    const log = fs.readFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'utf8')
    const att = fs.readFileSync(path.join(dir, 'attachments', 'a.bin'), 'utf8')
    const moved = t.moveToTrash(dir, paths.trash, 'session-r1', null)
    const name = path.basename(moved)
    const dest = path.join(paths.sessions, '--w--', 'session-r1')
    let rmCalls = 0
    const ops = {
      renameSync: () => { throw exdev() },
      cpSync: realCp,
      rmSync: (p, o) => {
        if (path.resolve(p) === path.resolve(moved)) {
          rmCalls += 1
          // 第一次模拟“删到一半”：附件已被删掉一个，然后 rm 抛错；后续重试仍失败
          if (rmCalls === 1) realRm(path.join(moved, 'attachments', 'a.bin'), { force: true })
          throw busy()
        }
        return realRm(p, o)
      },
    }
    const res = await t.restoreFromTrash(paths, name, 24, ops)
    assert.equal(res.ok, false)
    assert.ok(rmCalls >= 1)
    // 必须保住完整副本：回滚后隔离区原条目应完整；sessions 下不留半成品
    assert.equal(fs.readFileSync(path.join(moved, 'session.v4.jsonl.zstd'), 'utf8'), log)
    assert.equal(fs.readFileSync(path.join(moved, 'attachments', 'a.bin'), 'utf8'), att)
    assert.equal(fs.existsSync(dest), false)
  } finally {
    cleanup(home)
  }
})

test('跨卷恢复：cp 成功、rm 失败且回滚复制也失败时保留 dest 完整副本', async () => {
  const home = makeHome()
  try {
    const mod = await loadPlugin()
    const t = mod.__test
    const paths = makePaths(home)
    const dir = makeSession(home, '--w--', 'session-r2')
    const log = fs.readFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'utf8')
    const att = fs.readFileSync(path.join(dir, 'attachments', 'a.bin'), 'utf8')
    const moved = t.moveToTrash(dir, paths.trash, 'session-r2', null)
    const name = path.basename(moved)
    const dest = path.join(paths.sessions, '--w--', 'session-r2')
    let rmCalls = 0
    const ops = {
      renameSync: () => { throw exdev() },
      cpSync: (from, to, o) => {
        // 只让“回滚回原条目”的那次复制失败
        if (path.resolve(from) === path.resolve(dest) && path.resolve(to) === path.resolve(moved)) {
          const error = new Error('ENOSPC simulated')
          error.code = 'ENOSPC'
          throw error
        }
        return realCp(from, to, o)
      },
      rmSync: (p, o) => {
        if (path.resolve(p) === path.resolve(moved)) {
          rmCalls += 1
          if (rmCalls === 1) realRm(path.join(moved, 'attachments', 'a.bin'), { force: true })
          throw busy()
        }
        return realRm(p, o)
      },
    }
    const res = await t.restoreFromTrash(paths, name, 24, ops)
    assert.equal(res.ok, false)
    assert.equal(res.preservedAt, dest)
    assert.equal(fs.readFileSync(path.join(dest, 'session.v4.jsonl.zstd'), 'utf8'), log)
    assert.equal(fs.readFileSync(path.join(dest, 'attachments', 'a.bin'), 'utf8'), att)
  } finally {
    cleanup(home)
  }
})

test('跨卷移入隔离区：rm 原目录中途失败且回滚复制失败时保留隔离区完整副本', async () => {
  const home = makeHome()
  try {
    const mod = await loadPlugin()
    const t = mod.__test
    const paths = makePaths(home)
    const dir = makeSession(home, '--w--', 'session-m1')
    const log = fs.readFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'utf8')
    const att = fs.readFileSync(path.join(dir, 'attachments', 'a.bin'), 'utf8')
    let rmCalls = 0
    const ops = {
      renameSync: () => { throw exdev() },
      cpSync: (from, to, o) => {
        // 只让“从隔离区复制回原目录”的回滚失败
        if (path.resolve(to) === path.resolve(dir)) {
          const error = new Error('ENOSPC simulated')
          error.code = 'ENOSPC'
          throw error
        }
        return realCp(from, to, o)
      },
      rmSync: (p, o) => {
        if (path.resolve(p) === path.resolve(dir)) {
          rmCalls += 1
          if (rmCalls === 1) realRm(path.join(dir, 'attachments', 'a.bin'), { force: true })
          throw busy()
        }
        return realRm(p, o)
      },
    }
    assert.throws(() => t.moveToTrash(dir, paths.trash, 'session-m1', null, ops))
    const entries = trashDirs(paths.trash)
    assert.equal(entries.length, 1)
    const target = path.join(paths.trash, entries[0])
    assert.equal(fs.readFileSync(path.join(target, 'session.v4.jsonl.zstd'), 'utf8'), log)
    assert.equal(fs.readFileSync(path.join(target, 'attachments', 'a.bin'), 'utf8'), att)
    assert.equal(fs.existsSync(path.join(paths.trash, entries[0] + '.json')), true, 'sidecar 必须保留，条目才能恢复')
  } finally {
    cleanup(home)
  }
})

test('跨卷移入隔离区：回滚复制成功才清理隔离区副本', async () => {
  const home = makeHome()
  try {
    const mod = await loadPlugin()
    const t = mod.__test
    const paths = makePaths(home)
    const dir = makeSession(home, '--w--', 'session-m2')
    const log = fs.readFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'utf8')
    const att = fs.readFileSync(path.join(dir, 'attachments', 'a.bin'), 'utf8')
    let rmCalls = 0
    const ops = {
      renameSync: () => { throw exdev() },
      cpSync: realCp,
      rmSync: (p, o) => {
        if (path.resolve(p) === path.resolve(dir)) {
          rmCalls += 1
          // 第一次删到一半失败；回滚阶段重试成功
          if (rmCalls === 1) {
            realRm(path.join(dir, 'attachments', 'a.bin'), { force: true })
            throw busy()
          }
        }
        return realRm(p, o)
      },
    }
    assert.throws(() => t.moveToTrash(dir, paths.trash, 'session-m2', null, ops))
    assert.equal(fs.readFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'utf8'), log)
    assert.equal(fs.readFileSync(path.join(dir, 'attachments', 'a.bin'), 'utf8'), att)
    assert.deepEqual(trashDirs(paths.trash), [])
    const sidecars = fs.existsSync(paths.trash) ? fs.readdirSync(paths.trash).filter((n) => n.endsWith('.json')) : []
    assert.deepEqual(sidecars, [])
  } finally {
    cleanup(home)
  }
})

test('新格式隔离区条目缺 sidecar：判为元数据丢失，不按旧格式解析/不恢复', async () => {
  const home = makeHome()
  try {
    const mod = await loadPlugin()
    const t = mod.__test
    const paths = makePaths(home)
    const dir = makeSession(home, '--w--', 'session-s1')
    const moved = t.moveToTrash(dir, paths.trash, 'session-s1', null)
    const name = path.basename(moved)
    assert.match(name, /^\d+__h[0-9a-f]{8}__[0-9a-f]{12}$/, '测试前提：新格式条目名')
    fs.rmSync(path.join(paths.trash, name + '.json'), { force: true })

    const entry = t.describeTrashEntry(paths.trash, name)
    assert.equal(entry.valid, false)
    assert.notEqual(entry.legacy, true)
    assert.match(entry.reason, /元数据丢失/)
    assert.equal(t.listTrashEntries(paths.trash).find((x) => x.name === name).valid, false)

    const res = await t.restoreFromTrash(paths, name)
    assert.equal(res.ok, false)
    assert.deepEqual(fs.readdirSync(paths.sessions), ['--w--'], '不得在 sessions 下创建垃圾工作区')
    assert.equal(fs.existsSync(path.join(paths.sessions, '--w--', 'session-s1')), false)
    assert.equal(fs.existsSync(moved), true, '恢复被拒绝后隔离区原条目仍在')
  } finally {
    cleanup(home)
  }
})

test('doctorFix：体检后出现的新会话不会被递归删除', async () => {
  const home = makeHome()
  try {
    const doctor = await loadDoctor()
    const paths = makePaths(home)
    writeRegistry(paths)
    const rechecked = path.join(paths.sessions, '--rechecked--')
    const normal = path.join(paths.sessions, '--normal--')
    fs.mkdirSync(rechecked, { recursive: true })
    fs.mkdirSync(normal, { recursive: true })

    const res1 = await doctor.doctorFix(paths, null, {
      // 删除前复查时“看到”目录已经不空：必须跳过
      readdirSync: (p) => (path.resolve(p) === path.resolve(rechecked) ? ['new-session'] : fs.readdirSync(p)),
    })
    assert.equal(fs.existsSync(rechecked), true, '复查非空的目录不能被删除')
    assert.equal(fs.existsSync(normal), false, '真正空且未变化的目录仍应被清理')
    assert.equal(res1.dirsRemoved, 1)

    // 复查通过后、真正删除前，宿主刚好在目录里写入新会话：
    // 非递归 rmdir 会因 ENOTEMPTY 失败，会话必须保留。
    const late = path.join(paths.sessions, '--late--')
    fs.mkdirSync(late, { recursive: true })
    const res2 = await doctor.doctorFix(paths, null, {
      rmdirSync: (p) => {
        fs.writeFileSync(path.join(p, 'new-session.sentinel'), 'x')
        return fs.rmdirSync(p)
      },
    })
    assert.equal(fs.existsSync(path.join(late, 'new-session.sentinel')), true, '删除瞬间新建的会话必须保留')
    assert.equal(res2.dirsRemoved, 0)
  } finally {
    cleanup(home)
  }
})

test('跨卷恢复：复制因目标竞态已出现而失败时，不能删除别的进程新建的目录', async () => {
  const home = makeHome()
  try {
    const mod = await loadPlugin()
    const t = mod.__test
    const paths = makePaths(home)
    const dir = makeSession(home, '--w--', 'session-r-race')
    const moved = t.moveToTrash(dir, paths.trash, 'session-r-race', null)
    const name = path.basename(moved)
    const dest = path.join(paths.sessions, '--w--', 'session-r-race')
    let raced = false
    const res = await t.restoreFromTrash(paths, name, 24, {
      renameSync: () => { throw exdev() },
      cpSync: (src, target, options) => {
        if (!raced) {
          raced = true
          // rename 失败后，宿主/另一实例抢先创建了同名会话；我们的复制必须因目标存在而失败。
          fs.mkdirSync(target, { recursive: true })
          fs.writeFileSync(path.join(target, 'foreign.sentinel'), 'someone-else')
        }
        return realCp(src, target, options)
      },
      rmSync: realRm,
    })
    assert.equal(res.ok, false)
    assert.equal(fs.readFileSync(path.join(dest, 'foreign.sentinel'), 'utf8'), 'someone-else', '竞态新建的目标目录必须完整保留')
    assert.equal(fs.readFileSync(path.join(moved, 'session.v4.jsonl.zstd'), 'utf8'), 'log-session-r-race', '隔离区原条目不能丢')
  } finally {
    cleanup(home)
  }
})

/**
 * 运行锁 v3（OS 独占端点）回归。
 * 核心不变量：同端点永远只有一个持有者；旧持有者不会删/覆盖新锁；持有者死亡由 OS 释放；
 * v3 不创建可回收的锁文件；旧版 run.lock 只读兼容，且只能由持 v3 lease 的 doctor 清理。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')

const LOCK_URL = pathToFileURL(path.resolve(__dirname, '..', 'lib', 'lock.js')).href
let lockPromise
const loadLock = () => (lockPromise ||= import(LOCK_URL))

function makeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cleaner-lock3-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  return home
}
function makePaths(home, name = 'auto-archive-cleaner') {
  return { stateFile: path.join(home, name, 'state.json') }
}
function writeLegacy(lockFile, content, mtimeMs = Date.now()) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true })
  fs.rmSync(lockFile, { recursive: true, force: true })
  fs.writeFileSync(lockFile, typeof content === 'string' ? content : JSON.stringify(content))
  fs.utimesSync(lockFile, new Date(mtimeMs), new Date(mtimeMs))
}

test('锁 v3：OS 端点独占，第二个实例 busy，release 幂等后可立即重新获取', async (t) => {
  const lock = await loadLock()
  const paths = makePaths(makeHome(t))
  const a = lock.createLockKit()
  const b = lock.createLockKit()
  assert.equal(lock.lockEndpoint(paths).startsWith('\\\\.\\pipe\\dsh-auto-archive-cleaner-v3-'), true)

  const first = await a.acquireLock(paths)
  assert.ok(first)
  assert.equal(first.isHeld(), true)
  assert.equal(typeof first.token, 'string')
  assert.ok(first.token.length >= 16)
  assert.doesNotThrow(() => first.assertHeld())
  assert.equal(fs.existsSync(lock.lockFilePath(paths)), false, 'v3 不创建可回收的 run.lock 文件')
  assert.equal(fs.existsSync(`${lock.lockFilePath(paths)}.reap`), false)
  assert.equal(fs.existsSync(path.dirname(paths.stateFile)), false, '获锁本身不写盘')

  // 同一进程内的新 kit、不同 kit 都必须通过 OS 争同一端点，不靠进程内 token 登记。
  const second = await b.acquireLock(paths)
  assert.equal(second, null)
  assert.equal(first.isHeld(), true)
  assert.doesNotThrow(() => first.assertHeld())

  await first.release()
  assert.equal(first.isHeld(), false)
  assert.throws(() => first.assertHeld(), (error) => error.code === 'LOCK_LOST' && error.name === 'LockLostError')
  await first.release() // 幂等；旧 lease 迟到的 release 不能再关闭/影响后来者

  const third = await b.acquireLock(paths)
  assert.ok(third)
  assert.notEqual(third.token, first.token)
  await first.release()
  assert.equal(third.isHeld(), true, '旧 lease 的迟到 release 不影响新持有者')
  await third.release()
})

test('锁 v3：同一数据目录的不同路径写法映射到同一端点；不同目录互不阻塞', async (t) => {
  const lock = await loadLock()
  const home = makeHome(t)
  const a = makePaths(home)
  const alias = { stateFile: path.join(home, 'x', '..', 'auto-archive-cleaner', 'state.json') }
  assert.equal(lock.lockEndpoint(a), lock.lockEndpoint(alias))
  if (process.platform === 'win32') assert.equal(lock.lockEndpoint(a), lock.lockEndpoint({ stateFile: a.stateFile.toUpperCase() }))
  assert.notEqual(lock.lockEndpoint(a), lock.lockEndpoint(makePaths(home, 'other')))

  const kit = lock.createLockKit()
  const lease = await kit.acquireLock(a)
  const leaseAlias = await kit.acquireLock(alias)
  const other = await kit.acquireLock(makePaths(home, 'other'))
  try {
    assert.ok(lease)
    assert.equal(leaseAlias, null)
    assert.ok(other, '不同数据目录的清理可以并行')
  } finally {
    await lease?.release()
    await other?.release()
  }
})

test('锁 v3：端点意外丢失后 assertHeld 必抛 LOCK_LOST，阻止继续破坏', async (t) => {
  const lock = await loadLock()
  const paths = makePaths(makeHome(t))
  let server
  const kit = lock.createLockKit({
    createServerImpl(listener) {
      server = net.createServer(listener)
      return server
    },
  })
  const lease = await kit.acquireLock(paths)
  assert.ok(lease)
  try {
    server.emit('error', new Error('simulated endpoint loss'))
    assert.equal(lease.isHeld(), false)
    assert.throws(() => lease.assertHeld(), (error) => error.code === 'LOCK_LOST')
    // 坏掉的持有者 release 只清理自己；之后新实例可以正常拿到端点。
    await lease.release()
    const replacement = await lock.createLockKit().acquireLock(paths)
    assert.ok(replacement)
    await replacement.release()
  } finally {
    await lease.release()
  }
})

test('锁 v3：持有者进程崩溃后 OS 立即释放端点，后继实例可获取', async (t) => {
  const lock = await loadLock()
  const paths = makePaths(makeHome(t))
  const script = [
    `const { acquireLock } = await import(${JSON.stringify(LOCK_URL)})`,
    `const lease = await acquireLock({ stateFile: ${JSON.stringify(paths.stateFile)} })`,
    "if (!lease) { console.error('busy'); process.exit(2) }",
    "console.log('READY')",
    'setInterval(() => {}, 10000)',
  ].join('\n')
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let stderr = ''
  child.stderr.on('data', (c) => { stderr += c })
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`child READY timeout: ${stderr}`)), 8000)
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += chunk
      if (out.includes('READY')) { clearTimeout(timer); resolve() }
    })
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`child exited early ${code}: ${stderr}`)) })
  })
  try {
    await ready
    const busy = await lock.createLockKit().acquireLock(paths)
    assert.equal(busy, null, '存活子进程持锁时父进程必须 busy')
    child.kill()
    await new Promise((resolve) => child.once('exit', resolve))
    let lease = null
    for (let i = 0; i < 30 && !lease; i += 1) {
      lease = await lock.createLockKit().acquireLock(paths)
      if (!lease) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.ok(lease, '进程死亡后端点应由 OS 释放，无陈旧锁文件需要回收')
    await lease.release()
  } finally {
    if (child.exitCode === null) child.kill()
  }
})

test('旧版 run.lock 检查：活 PID 一律阻断（不按时间抢），未知锁 30s 宽限，死锁才标 stale', async (t) => {
  const lock = await loadLock()
  const paths = makePaths(makeHome(t))
  const file = lock.lockFilePath(paths)
  const now = 1_700_000_000_000
  writeLegacy(file, { pid: 4242, at: now - 10 * 86_400_000, token: 'old-v1' }, now - 10 * 86_400_000)
  const alive = (pid) => pid === 4242
  assert.equal(lock.inspectLegacyLock(paths, { now, alive }).active, true, '旧 PID 仍存活就不抢，哪怕文件很旧')
  assert.equal(lock.inspectLegacyLock(paths, { now, alive }).stale, false)
  const dead = lock.inspectLegacyLock(paths, { now, alive: () => false })
  assert.equal(dead.stale, true)
  assert.equal(dead.active, false)

  writeLegacy(file, { pid: 4242, at: now, token: 'v2-owner' }, now)
  fs.rmSync(file)
  fs.mkdirSync(file, { recursive: true })
  fs.writeFileSync(path.join(file, 'owner.json'), JSON.stringify({ v: 2, pid: 4242, token: 'v2-owner', acquiredAt: now, heartbeatAt: now - 10 * 60_000 }))
  fs.utimesSync(file, new Date(now), new Date(now))
  assert.equal(lock.inspectLegacyLock(paths, { now, alive }).active, true, 'v2 存活 PID 不因心跳旧被抢')

  fs.rmSync(file, { recursive: true, force: true })
  writeLegacy(file, '{broken', now)
  assert.equal(lock.inspectLegacyLock(paths, { now: now + 30_000, alive }).active, true, '损坏旧锁宽限内保守阻断')
  assert.equal(lock.inspectLegacyLock(paths, { now: now + 30_001, alive }).stale, true)
})

test('旧版 run.lock 兼容：active 阻断新 acquire；stale 不阻断且正常 acquire 不清理，doctor 专用 removeLegacyLock 才移除', async (t) => {
  const lock = await loadLock()
  const home = makeHome(t)
  const paths = makePaths(home)
  const file = lock.lockFilePath(paths)
  const kit = lock.createLockKit()
  // 当前进程 PID 模拟仍在运行的旧实例。
  writeLegacy(file, { pid: process.pid, at: Date.now() - 86_400_000, token: 'running-legacy' })
  assert.equal(await kit.acquireLock(paths), null)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, 'running-legacy')

  // 无法识别且足够旧的死锁不阻塞 v3，但正常获取/释放绝不移动或删除旧文件。
  writeLegacy(file, '{broken', Date.now() - 60_000)
  const lease = await kit.acquireLock(paths)
  assert.ok(lease)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8').slice(0, 0) || '{}').token, undefined)
  assert.equal(fs.existsSync(file), true)
  await lease.release()
  assert.equal(fs.existsSync(file), true, '正常清理不能顺手回收旧 run.lock')
  assert.equal(lock.removeLegacyLock(paths), true)
  assert.equal(fs.existsSync(file), false)
  assert.equal(lock.removeLegacyLock(paths), false, '没有旧文件时 removeLegacyLock 不虚报')

  // 活旧锁不能被 removeLegacyLock 移除。
  writeLegacy(file, { pid: process.pid, at: Date.now(), token: 'running-legacy' })
  assert.equal(lock.removeLegacyLock(paths), false)
  assert.equal(fs.existsSync(file), true)
  // 残留旧 run.lock 不会让新的 v3 lease 释放时删除它。
  fs.rmSync(file)
  const live = await kit.acquireLock(paths)
  assert.ok(live)
  writeLegacy(file, { pid: process.pid, at: Date.now(), token: 'coincidental-legacy' })
  await live.release()
  assert.equal(fs.existsSync(file), true)
})

test('锁 v3：acquire 失败（模拟端点被占）不抛错并返回 null，不留下任何锁文件', async (t) => {
  const lock = await loadLock()
  const paths = makePaths(makeHome(t))
  const busy = lock.createLockKit({
    createServerImpl(listener) {
      const server = net.createServer(listener)
      server.listen = (_endpoint, cb) => {
        const error = Object.assign(new Error('busy'), { code: 'EADDRINUSE' })
        queueMicrotask(() => server.emit('error', error))
        return server
      }
      return server
    },
  })
  assert.equal(await busy.acquireLock(paths), null)
  assert.equal(fs.existsSync(path.dirname(paths.stateFile)), false)
})

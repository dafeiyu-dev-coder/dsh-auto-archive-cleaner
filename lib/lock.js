import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'

function lockFilePath(paths) {
  return join(dirname(paths.stateFile), 'run.lock')
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM 说明进程存在，只是当前用户无权给它发信号；不能当成死进程抢锁。
    return error?.code === 'EPERM'
  }
}

function readLock(lockFile) {
  try {
    const info = JSON.parse(readFileSync(lockFile, 'utf8').replace(/^\uFEFF/, ''))
    return info && typeof info === 'object' ? info : null
  } catch {
    return null
  }
}

const LOCK_CORRUPT_GRACE_MS = 30_000

/**
 * 只有能确认持有者进程已经不在时才回收锁；存活进程的锁不论多旧都不抢。
 * 空文件/半截 JSON 可能是另一个进程刚用 wx 建好、还没写完，给它一个宽限；
 * 超过宽限仍然损坏才当作死锁。
 */
function lockIsDead(lockFile) {
  if (!existsSync(lockFile)) return false
  const info = readLock(lockFile)
  if (info && Number.isInteger(info.pid) && info.pid > 0) return !pidAlive(info.pid)
  try {
    return Date.now() - statSync(lockFile).mtimeMs > LOCK_CORRUPT_GRACE_MS
  } catch {
    return false
  }
}

function removeDeadLock(lockFile) {
  if (!lockIsDead(lockFile)) return false
  // 用改名而不是直接 rm：rename 是原子的，把锁挪到唯一墓碑后再验一次内容。
  // 如果抢在别人换锁的瞬间误挪了活锁，墓碑里能看到新 PID，立刻把它放回去。
  const tomb = `${lockFile}.reap-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    renameSync(lockFile, tomb)
  } catch {
    return false
  }
  if (!lockIsDead(tomb)) {
    try { if (!existsSync(lockFile)) renameSync(tomb, lockFile) } catch {}
    return false
  }
  try { rmSync(tomb, { force: true }) } catch {}
  return true
}

/** 跨进程锁：多开或热重载时同一份数据只允许一轮清理，避免注册表互相覆盖。 */
function acquireLock(paths, logger) {
  const lockFile = lockFilePath(paths)
  let token = null
  const take = () => {
    token = randomBytes(12).toString('hex')
    try {
      mkdirSync(dirname(lockFile), { recursive: true })
      writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token }), { flag: 'wx' })
      return true
    } catch {
      token = null
      return false
    }
  }
  let got = take()
  for (let attempt = 0; !got && attempt < 2; attempt += 1) {
    if (!existsSync(lockFile)) { got = take(); continue }
    // 只回收「持有者 PID 已不存在」或超过宽限仍损坏的锁。存活进程即使跑了超过 10 分钟也不能抢。
    if (!lockIsDead(lockFile)) break
    removeDeadLock(lockFile)
    got = take()
  }
  if (!got) {
    logger?.info?.('auto-archive-cleaner: 另一个实例正在清理，本轮跳过')
    return null
  }
  let released = false
  return () => {
    if (released) return
    released = true
    try {
      const info = readLock(lockFile)
      // 只释放自己拿到的锁：超时释放回调不能把后来者新拿到的锁删掉。
      if (info && info.pid === process.pid && info.token === token) rmSync(lockFile, { force: true })
    } catch {}
  }
}

export { lockFilePath, lockIsDead, removeDeadLock, acquireLock }

/**
 * 跨进程运行锁（v2）。
 *
 * 锁本身是 run.lock 目录，原子性由 mkdir 保证；目录内的 owner.json 记录持有者身份和心跳。
 * 只有能确认持有者已经不存在、心跳租约确实过期，或无效锁超过宽限期时才回收；存活心跳的锁
 * 无论 acquiredAt 多旧都不抢。回收统一在 run.lock.reap 守卫目录内串行执行，且守卫内再次
 * 复核死锁条件后改名墓碑再删除，绝不移动/删除活锁。
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

const HEARTBEAT_INTERVAL_MS = 15_000
const LEASE_MS = 120_000
const OWNER_GRACE_MS = 30_000
const GUARD_STALE_MS = 30_000
const OWNER_FILE = 'owner.json'
const LOCK_VERSION = 2

function lockFilePath(paths) {
  return join(dirname(paths.stateFile), 'run.lock')
}

/** PID 存活判定；EPERM 说明进程存在，只是当前用户无权给它发信号，不能当成死进程抢锁。 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function isValidOwner(info) {
  return Boolean(
    info
    && typeof info === 'object'
    && info.v === LOCK_VERSION
    && Number.isInteger(info.pid)
    && info.pid > 0
    && typeof info.token === 'string'
    && info.token.length > 0
    && Number.isFinite(info.acquiredAt)
    && Number.isFinite(info.heartbeatAt),
  )
}

function readOwnerState(lockDir) {
  let raw
  try {
    raw = readFileSync(join(lockDir, OWNER_FILE), 'utf8')
  } catch (error) {
    return { state: error?.code === 'ENOENT' ? 'missing' : 'invalid', owner: null }
  }
  try {
    const info = JSON.parse(raw.replace(/^\uFEFF/, ''))
    return isValidOwner(info) ? { state: 'ok', owner: info } : { state: 'invalid', owner: null }
  } catch {
    return { state: 'invalid', owner: null }
  }
}

function statOrNull(target) {
  try {
    return statSync(target)
  } catch {
    return null
  }
}

function lstatOrNull(target) {
  try {
    return lstatSync(target)
  } catch {
    return null
  }
}

/**
 * 创建一个锁工具集。默认导出使用真实时钟/PID/文件系统；测试可注入 now、pid、alive 和周期。
 * activeTokens 是「本进程当前确实持有的锁」登记表：同一 PID 复用或热重载留下的旧 token
 * 不在表里，可立即判死；表里的 token 即使心跳暂时过期也不能被自己判死/回收。
 */
function createLockKit(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  const pid = Number.isInteger(options.pid) && options.pid > 0 ? options.pid : process.pid
  const alive = typeof options.alive === 'function' ? options.alive : pidAlive
  const heartbeatIntervalMs = Number.isFinite(options.heartbeatIntervalMs) && options.heartbeatIntervalMs > 0
    ? options.heartbeatIntervalMs
    : HEARTBEAT_INTERVAL_MS
  const leaseMs = Number.isFinite(options.leaseMs) && options.leaseMs >= 0 ? options.leaseMs : LEASE_MS
  const graceMs = Number.isFinite(options.graceMs) && options.graceMs >= 0 ? options.graceMs : OWNER_GRACE_MS
  const guardStaleMs = Number.isFinite(options.guardStaleMs) && options.guardStaleMs >= 0 ? options.guardStaleMs : GUARD_STALE_MS
  const randomToken = typeof options.randomToken === 'function'
    ? options.randomToken
    : () => randomBytes(12).toString('hex')
  const randomSuffix = () => randomBytes(6).toString('hex')
  const activeTokens = new Set()

  const isAlive = (candidate) => {
    try {
      return Boolean(alive(candidate))
    } catch {
      // 判定失败时保守地当成存活，绝不因为探测异常去抢锁。
      return true
    }
  }

  const lockIsDead = (lockFile) => {
    try {
      // .reap 是回收守卫（不是运行锁）。它有自己的 30s 过期清理规则，绝不能作为僵尸锁
      // 报给 doctor/设置面板。
      if (basename(lockFile).endsWith('.reap')) return false
      const st = lstatOrNull(lockFile)
      if (!st) return false
      const nowMs = now()
      if (!st.isDirectory()) {
        // v1 的 run.lock 是普通文件。无法确认它属于 v2 协议，按「无效记录」处理：
        // 30 秒内绝不抢占（可能是另一版本刚创建），超过宽限期才交给守卫回收。
        return nowMs - st.mtimeMs > graceMs
      }
      const { state, owner } = readOwnerState(lockFile)
      if (state !== 'ok' || !owner) return nowMs - st.mtimeMs > graceMs
      if (owner.pid === pid) return !activeTokens.has(owner.token)
      if (!isAlive(owner.pid)) return true
      // 其他存活进程：只认心跳租约，acquiredAt 再旧也不影响。
      return nowMs - owner.heartbeatAt > leaseMs
    } catch {
      return false
    }
  }

  /** 获取 .reap 守卫；拿不到就返回 false，不阻塞。过期守卫先改名再删除，避免两人同时清理同一守卫。 */
  const acquireGuard = (guardDir) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        mkdirSync(guardDir)
        return true
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        if (error?.code !== 'EEXIST') return false
        const st = statOrNull(guardDir)
        if (!st) continue
        if (!(now() - st.mtimeMs > guardStaleMs)) return false
        const staleTomb = `${guardDir}.stale-${pid}-${randomSuffix()}`
        try {
          renameSync(guardDir, staleTomb)
        } catch {
          // 另一个回收者先拿走了过期守卫：下一轮重新尝试 mkdir。
          continue
        }
        try { rmSync(staleTomb, { recursive: true, force: true }) } catch {}
      }
    }
    return false
  }

  const removeDeadLock = (lockFile) => {
    try {
      if (!existsSync(lockFile)) return false
      // 快速路径：活锁/新鲜无效锁不创建守卫，也不触碰它。
      if (!lockIsDead(lockFile)) return false
      const guardDir = `${lockFile}.reap`
      if (!acquireGuard(guardDir)) return false
      try {
        // 守卫内复核：拿到守卫期间锁可能已经被真正的持有者释放或被另一个回收者换掉。
        if (!lockIsDead(lockFile)) return false
        const tomb = `${lockFile}.reap-tomb-${pid}-${randomSuffix()}`
        try {
          renameSync(lockFile, tomb)
        } catch {
          return false
        }
        try {
          rmSync(tomb, { recursive: true, force: true })
        } catch {
          // 墓碑已经不在 run.lock 路径上，新的持有者可以安全创建自己的锁目录。
          try { rmSync(tomb, { recursive: true, force: true }) } catch {}
        }
        return true
      } finally {
        try { rmSync(guardDir, { recursive: true, force: true }) } catch {}
      }
    } catch {
      return false
    }
  }

  const acquireLock = (paths, logger) => {
    const lockDir = lockFilePath(paths)
    let token = null
    let heartbeat = null
    let released = false

    const ownerPath = join(lockDir, OWNER_FILE)

    const stopHeartbeat = () => {
      if (heartbeat !== null) {
        clearInterval(heartbeat)
        heartbeat = null
      }
    }

    const writeOwner = (owner) => {
      const tmp = join(lockDir, `.owner-${pid}-${randomSuffix()}.tmp`)
      try {
        writeFileSync(tmp, JSON.stringify(owner))
        renameSync(tmp, ownerPath)
      } catch (error) {
        try { rmSync(tmp, { force: true }) } catch {}
        throw error
      }
    }

    const startHeartbeat = (ownerToken) => {
      stopHeartbeat()
      heartbeat = setInterval(() => {
        try {
          const { state, owner } = readOwnerState(lockDir)
          if (state !== 'ok' || !owner) return
          if (owner.token !== ownerToken || owner.pid !== pid) {
            // 锁已经被旧代回收并被新持有者替换：立即停止心跳，绝不覆盖后来者的 owner.json。
            stopHeartbeat()
            activeTokens.delete(ownerToken)
            return
          }
          writeOwner({ ...owner, heartbeatAt: now() })
        } catch {
          // 单次心跳写失败（例如杀毒软件短暂占用）忽略，下一周期重试；租约到期前仍算存活。
        }
      }, heartbeatIntervalMs)
      heartbeat.unref?.()
    }

    const take = () => {
      const newToken = randomToken()
      try {
        mkdirSync(dirname(lockDir), { recursive: true })
        mkdirSync(lockDir)
      } catch {
        return false
      }
      token = newToken
      activeTokens.add(newToken)
      const acquiredAt = now()
      try {
        writeOwner({ v: LOCK_VERSION, pid, token: newToken, acquiredAt, heartbeatAt: acquiredAt })
      } catch {
        stopHeartbeat()
        activeTokens.delete(newToken)
        token = null
        try { rmSync(lockDir, { recursive: true, force: true }) } catch {}
        return false
      }
      startHeartbeat(newToken)
      return true
    }

    let got = take()
    for (let attempt = 0; !got && attempt < 4; attempt += 1) {
      if (!existsSync(lockDir)) {
        got = take()
        continue
      }
      if (!lockIsDead(lockDir)) break
      // 死锁/过期无效锁：在守卫内复核后回收，再原子抢锁。守卫被别的回收者占用时重试有限次。
      removeDeadLock(lockDir)
      got = take()
    }

    if (!got) {
      logger?.info?.('auto-archive-cleaner: 另一个实例正在清理，本轮跳过')
      return null
    }

    return () => {
      if (released) return
      released = true
      stopHeartbeat()
      try {
        const { state, owner } = readOwnerState(lockDir)
        // 只释放自己拿到的锁：超时释放回调或旧代回调不能把后来者新拿到的锁删掉。
        if (state === 'ok' && owner && owner.pid === pid && owner.token === token) {
          rmSync(lockDir, { recursive: true, force: true })
        }
      } catch {}
      activeTokens.delete(token)
    }
  }

  return { lockFilePath, lockIsDead, removeDeadLock, acquireLock, activeTokens }
}

const defaultKit = createLockKit()

const lockIsDead = (lockFile) => defaultKit.lockIsDead(lockFile)
const removeDeadLock = (lockFile) => defaultKit.removeDeadLock(lockFile)
const acquireLock = (paths, logger) => defaultKit.acquireLock(paths, logger)

export { lockFilePath, lockIsDead, removeDeadLock, acquireLock, createLockKit }

export const __test = {
  HEARTBEAT_INTERVAL_MS,
  LEASE_MS,
  OWNER_GRACE_MS,
  GUARD_STALE_MS,
  createLockKit,
  defaultKit,
}

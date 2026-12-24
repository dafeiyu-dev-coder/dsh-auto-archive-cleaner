/**
 * 跨进程运行锁（v3，OS 释放的本地独占端点）。
 *
 * v2 的 run.lock 文件 + 心跳租约需要回收死锁；任何“判断死亡 → 改名/删除 → 新建”的
 * 两阶段都可能把后来的活锁当成死锁，心跳/release 也会在旧持有者恢复后覆盖或删掉新锁。
 * v3 不再维护可被回收的租约文件：每个数据目录对应一个由操作系统管理的唯一端点
 * （Windows named pipe / Linux abstract Unix socket / 其他 POSIX loopback TCP）。
 * 同一时刻只可能有一个进程成功监听；进程退出（包括崩溃）由 OS 自动释放，因此：
 *   - 没有需要抢占的陈旧锁，也不会误删别人的锁；
 *   - 没有心跳，长时间运行的清理不会因为心跳落后被抢；
 *   - 旧模块实例仍监听自己的端点时，同进程的新实例也会得到 busy。
 * 拿到 lease 的破坏性操作必须在每个不可逆步骤前调用 assertHeld()；监听意外丢失就立即停止。
 */

import { createServer } from 'node:net'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, fstatSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const LOCK_PREFIX = 'dsh-auto-archive-cleaner-v3-'
const LEGACY_GRACE_MS = 30_000

/** 兼容 doctor 的旧锁路径（v3 正常流程不再创建它）。 */
function lockFilePath(paths) {
  return join(dirname(paths.stateFile), 'run.lock')
}

function endpointKey(paths) {
  // 同一路径的大小写/相对写法应映射到同一端点。resolve 之后在 Windows 上统一小写。
  let normalized = resolve(String(paths?.stateFile ?? ''))
  if (process.platform === 'win32') normalized = normalized.toLowerCase()
  return createHash('sha256').update(normalized).digest('hex').slice(0, 32)
}

/**
 * 由数据目录推导 OS 独占端点。Windows named pipe 不会在崩溃后留下文件；Linux abstract
 * socket 不落盘；其他 POSIX 走 loopback TCP（端口确定，被其他服务占用时只会 fail-closed）。
 */
function lockEndpoint(paths) {
  const key = endpointKey(paths)
  if (process.platform === 'win32') return `\\\\.\\pipe\\${LOCK_PREFIX}${key}`
  if (process.platform === 'linux') return `\0${LOCK_PREFIX}${key}`
  const port = 20000 + (Number.parseInt(key.slice(0, 8), 16) % 10000)
  return { host: '127.0.0.1', port, exclusive: true }
}

class LockLostError extends Error {
  constructor(message = '运行锁已失效，操作已安全中止') {
    super(message)
    this.name = 'LockLostError'
    this.code = 'LOCK_LOST'
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function readJsonPrefix(file, maxBytes = 65536) {
  let fd
  try {
    fd = openSync(file, 'r')
    const stat = fstatSync(fd)
    const len = Math.min(Math.max(0, Number(stat.size) || 0), maxBytes)
    const buffer = Buffer.alloc(len)
    if (len > 0) readSync(fd, buffer, 0, len, 0)
    return JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  } finally {
    try { if (fd !== undefined) closeSync(fd) } catch {}
  }
}

/**
 * 只读检查旧版 run.lock（v1 普通文件 / v2 目录）。
 * v3 正常清理不会创建它；它的作用是避免升级热重载时与仍在运行的旧实例并发。
 * active=true 表示应 fail-closed；stale=true 才允许 doctor 清理。
 */
function inspectLegacyLock(paths, options = {}) {
  const lockFile = lockFilePath(paths)
  const nowMs = Number.isFinite(options.now) ? options.now : Date.now()
  const graceMs = Number.isFinite(options.graceMs) && options.graceMs >= 0 ? options.graceMs : LEGACY_GRACE_MS
  const alive = typeof options.alive === 'function' ? options.alive : pidAlive
  let st
  try {
    st = statSync(lockFile)
  } catch (error) {
    if (error?.code === 'ENOENT') return { present: false, active: false, stale: false, reason: 'none' }
    // 无权判断就保守阻断，不能把它当成“不存在”。
    return { present: true, active: true, stale: false, reason: '旧锁状态无法读取：' + (error?.code || error?.message || error) }
  }
  try {
    if (!st.isDirectory()) {
      const info = readJsonPrefix(lockFile)
      if (info && Number.isInteger(info.pid) && info.pid > 0) {
        if (alive(info.pid)) return { present: true, active: true, stale: false, pid: info.pid, reason: '旧版清理进程仍在运行' }
        return { present: true, active: false, stale: true, pid: info.pid, reason: '旧版锁的进程已退出' }
      }
      if (nowMs - st.mtimeMs <= graceMs) return { present: true, active: true, stale: false, reason: '旧版锁刚出现，先等待确认' }
      return { present: true, active: false, stale: true, reason: '无法识别的陈旧旧版锁文件' }
    }
    const owner = readJsonPrefix(join(lockFile, 'owner.json'))
    if (owner && Number.isInteger(owner.pid) && owner.pid > 0) {
      if (alive(owner.pid)) return { present: true, active: true, stale: false, pid: owner.pid, reason: '旧版清理进程仍在运行' }
      return { present: true, active: false, stale: true, pid: owner.pid, reason: '旧版锁的进程已退出' }
    }
    if (nowMs - st.mtimeMs <= graceMs) return { present: true, active: true, stale: false, reason: '旧版锁目录刚出现，先等待确认' }
    return { present: true, active: false, stale: true, reason: '缺少有效持有者的陈旧旧版锁目录' }
  } catch (error) {
    return { present: true, active: true, stale: false, reason: '旧锁状态无法读取：' + (error?.message || error) }
  }
}

/**
 * 仅由 doctor 在取得 v3 独占 lease 后调用，回收已确认死掉的旧格式锁。
 * 正常 acquireLock 绝不调用它。只对旧 run.lock 路径操作，不触碰 v3 端点。
 */
function removeLegacyLock(paths) {
  const info = inspectLegacyLock(paths)
  if (!info.present || info.active || !info.stale) return false
  const lockFile = lockFilePath(paths)
  const tomb = `${lockFile}.legacy-stale-${process.pid}-${randomBytes(6).toString('hex')}`
  try {
    renameSync(lockFile, tomb)
  } catch {
    return false
  }
  try { rmSync(tomb, { recursive: true, force: true }) } catch {}
  return true
}

/**
 * 创建锁工具集。测试/嵌入可注入 createServerImpl 或 endpointFor。
 * acquireLock(paths, logger) 返回 Promise<lease|null>；null 表示另一实例持有或无法绑定。
 */
function createLockKit(options = {}) {
  const createServerImpl = typeof options.createServerImpl === 'function' ? options.createServerImpl : createServer
  const endpointFor = typeof options.endpointFor === 'function' ? options.endpointFor : lockEndpoint
  const tokenFactory = typeof options.tokenFactory === 'function' ? options.tokenFactory : () => randomBytes(16).toString('hex')
  const inspectLegacy = typeof options.inspectLegacy === 'function' ? options.inspectLegacy : inspectLegacyLock
  const activeTokens = new Set()

  const tryListen = (server, endpoint) => new Promise((resolveListen, rejectListen) => {
    const onError = (error) => {
      server.removeListener('listening', onListening)
      rejectListen(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolveListen()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    try {
      server.listen(endpoint)
    } catch (error) {
      server.removeListener('error', onError)
      server.removeListener('listening', onListening)
      rejectListen(error)
    }
  })

  const acquireLock = async (paths, logger) => {
    // 与仍在运行的旧版本实例保持互斥：只要旧 run.lock 是活的/不明的，就不连接新端点。
    if (inspectLegacy(paths)?.active) {
      logger?.info?.('auto-archive-cleaner: 旧版清理实例仍持有运行锁，本轮跳过')
      return null
    }
    const token = tokenFactory()
    let held = true
    let released = false
    let closing = null
    const sockets = new Set()
    const server = createServerImpl((socket) => {
      // 端点只用于独占绑定；意外连接立即关闭，不提供任何控制协议。
      sockets.add(socket)
      socket.on?.('close', () => sockets.delete(socket))
      socket.on?.('error', () => {})
      socket.destroy?.()
    })
    server.on('error', () => {
      // 监听成功后的运行时错误：所有权不再可信，后续 assertHeld 必须失败。
      held = false
      activeTokens.delete(token)
    })
    try {
      await tryListen(server, endpointFor(paths))
    } catch (error) {
      try { server.close?.() } catch {}
      if (error?.code === 'EADDRINUSE' || error?.code === 'EACCES' || error?.code === 'EPERM') {
        logger?.info?.('auto-archive-cleaner: 另一个实例正在清理，本轮跳过')
      } else {
        logger?.warn?.(`auto-archive-cleaner: 无法获取运行锁：${error?.message ?? error}`)
      }
      return null
    }
    server.unref?.()
    activeTokens.add(token)
    // 绑定后再次检查旧锁：缩小旧进程恰好在检查与绑定之间启动的窗口。
    if (inspectLegacy(paths)?.active) {
      held = false
      activeTokens.delete(token)
      await new Promise((resolveClose) => { try { server.close(() => resolveClose()) } catch { resolveClose() } })
      logger?.info?.('auto-archive-cleaner: 旧版清理实例仍持有运行锁，本轮跳过')
      return null
    }

    const assertHeld = () => {
      if (released || !held || server.listening === false) throw new LockLostError()
    }
    const release = async () => {
      if (released) return closing
      released = true
      held = false
      activeTokens.delete(token)
      closing = new Promise((resolveClose) => {
        for (const socket of sockets) { try { socket.destroy?.() } catch {} }
        try {
          if (!server.listening) { resolveClose(); return }
          server.close(() => resolveClose())
        } catch {
          resolveClose()
        }
      })
      return closing
    }
    return { token, assertHeld, release, isHeld: () => !released && held && server.listening !== false }
  }

  return { lockFilePath, lockEndpoint: endpointFor, acquireLock, inspectLegacyLock: inspectLegacy, activeTokens }
}

const defaultKit = createLockKit()

const acquireLock = (paths, logger) => defaultKit.acquireLock(paths, logger)

export { lockFilePath, lockEndpoint, acquireLock, createLockKit, inspectLegacyLock, removeLegacyLock, LockLostError, pidAlive }

export const __test = {
  LEGACY_GRACE_MS,
  LOCK_PREFIX,
  createLockKit,
  defaultKit,
  inspectLegacyLock,
  removeLegacyLock,
  LockLostError,
}

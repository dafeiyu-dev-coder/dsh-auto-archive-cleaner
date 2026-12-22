/**
 * dsh-auto-archive-cleaner
 *
 * 定时清理 DSH 会话：按「归档宽限期」和(可选的)「闲置天数」两条规则，
 *   1) 从磁盘删掉会话目录（sessions/<workspace>/<id>/）
 *   2) 从 workspace.json 的 global.archivedSessionIds 和各工作区 sessionIds 里移除
 *   3) 删掉对应的会话投影缓存
 *   4) 收走被清空的会话分组目录
 *
 * 安全设计：
 * - 归档规则只处理「归档集合」里的会话，绝不碰未归档的；宽限期默认 24 小时。
 * - 闲置规则只处理未归档会话（归档的走宽限期）；需要显式 idleIncludeActive: true 才生效。
 * - 单轮最多删 maxDeletesPerRun 个（默认 50），避免一次几千个把磁盘打满。
 * - dryRun 只写日志，不删文件、也不写宽限期状态。
 * - 注册表写入前做 mtime 守卫：宿主在读取后改过就跳过这一轮。
 * - 所有路径按实例计算，不用模块级可变状态，避免多实例/热重载串目录。
 * - 任何异常都吞掉并记日志，绝不让插件拖垮宿主。
 * - 没有第三方依赖，只用 node: 内置模块。
 */

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import * as nodeZlib from 'node:zlib'
import { normalize, formatSize, encodeWorkspaceDir, parseTrashName, currentSessionIds, fireWebhook } from './util.js'
import { validateConfigPatch } from './config.js'

export const name = 'auto-archive-cleaner'
export const inject = ['webServer']

/** 每台机器的 DSH 数据目录可能不同，按优先级探测。 */
function resolveHome() {
  const envHome = process.env.DSH_HOME
  if (typeof envHome === 'string' && envHome.trim() !== '') return envHome.trim()
  const profileDir = process.env.DSH_PROFILE_DIR
  if (typeof profileDir === 'string' && profileDir.trim() !== '') {
    // <home>/profiles/<name> → 去掉两级
    return dirname(dirname(profileDir.trim()))
  }
  return join(homedir(), '.dsh')
}

/** 为本实例解析出一套路径；config.home / config.sessionsRoot 可覆盖。 */
function resolvePaths(config) {
  let home = resolveHome()
  if (typeof config.home === 'string' && config.home.trim() !== '') home = config.home.trim()
  let sessions = join(home, 'sessions')
  if (typeof config.sessionsRoot === 'string' && config.sessionsRoot.trim() !== '') {
    sessions = config.sessionsRoot.trim()
  }
  return {
    home,
    registry: join(home, 'storages', 'workspace.json'),
    sessions,
    projcache: join(home, 'storages', 'session_projcache', 'sessions'),
    stateFile: join(home, 'auto-archive-cleaner', 'state.json'),
    trash: join(home, 'auto-archive-cleaner', 'trash'),
  }
}

function readRegistry(paths) {
  const text = readFileSync(paths.registry, 'utf8').replace(/^\uFEFF/, '')
  return { json: JSON.parse(text), mtimeMs: statSync(paths.registry).mtimeMs }
}

function readState(paths) {
  try {
    const text = readFileSync(paths.stateFile, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object') {
      const seen = parsed.seen && typeof parsed.seen === 'object' ? parsed.seen : {}
      const retry = parsed.retry && typeof parsed.retry === 'object' ? parsed.retry : {}
      const pendingCleanup = Array.isArray(parsed.pendingCleanup) ? parsed.pendingCleanup : []
      const history = Array.isArray(parsed.history) ? parsed.history : []
      const lastRun = parsed.lastRun && typeof parsed.lastRun === 'object' ? parsed.lastRun : null
      const restored = parsed.restored && typeof parsed.restored === 'object' && !Array.isArray(parsed.restored) ? parsed.restored : {}
      return { version: 1, seen, retry, pendingCleanup, history, lastRun, restored }
    }
  } catch {}
  return { version: 1, seen: {}, retry: {}, pendingCleanup: [], history: [], lastRun: null, restored: {} }
}

let stateWriteWarned = false
function writeState(paths, state, logger) {
  try {
    mkdirSync(dirname(paths.stateFile), { recursive: true })
    const tmp = `${paths.stateFile}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(state))
    renameSync(tmp, paths.stateFile)
    stateWriteWarned = false
    return true
  } catch (error) {
    // 写不进去意味着宽限期永远不会推进，必须让人看见（每个进程只提醒一次，避免刷屏）
    if (!stateWriteWarned) {
      stateWriteWarned = true
      logger?.warn?.(`auto-archive-cleaner: 写状态文件失败，宽限期不会推进：${error?.message ?? error}`)
    }
    return false
  }
}

/** 找到一个会话目录里的日志文件，兼容以后的命名变化。 */
function findSessionLog(dir) {
  const direct = join(dir, 'session.v4.jsonl.zstd')
  if (existsSync(direct)) return direct
  try {
    const name = readdirSync(dir).find((n) => /^session\..*\.jsonl(\.zstd)?$/i.test(n))
    return name ? join(dir, name) : null
  } catch {
    return null
  }
}

/** 扫描所有工作区目录，返回 normalized id -> 会话目录（只做目录遍历，不 stat 文件）。 */
function scanSessions(paths) {
  const dirs = new Map()
  let workspaces = []
  try {
    workspaces = readdirSync(paths.sessions, { withFileTypes: true }).filter((e) => e.isDirectory())
  } catch {
    return dirs
  }
  for (const ws of workspaces) {
    const wsPath = join(paths.sessions, ws.name)
    let children = []
    try {
      children = readdirSync(wsPath, { withFileTypes: true }).filter((e) => e.isDirectory())
    } catch {
      continue
    }
    for (const child of children) dirs.set(normalize(child.name), join(wsPath, child.name))
  }
  return dirs
}

/** 会话日志的 mtime；目录里没有日志文件时返回 null。 */
function sessionLogMtime(dir) {
  const log = findSessionLog(dir)
  if (!log) return null
  try { return statSync(log).mtimeMs } catch { return null }
}

/** 从注册表移除给定 id（只移除这些，保留其他归档项）。 */
function removeFromRegistry(paths, ids) {
  const idSet = new Set(ids.map(normalize))
  if (idSet.size === 0) return { changed: false, reason: 'none' }
  const { json, mtimeMs } = readRegistry(paths)
  if (!json.global || typeof json.global !== 'object') json.global = {}
  let removedIds = 0
  const archived = Array.isArray(json?.global?.archivedSessionIds) ? json.global.archivedSessionIds : []
  json.global.archivedSessionIds = archived.filter((id) => {
    const keep = !idSet.has(normalize(id))
    if (!keep) removedIds += 1
    return keep
  })
  let removedRefs = 0
  const tables = json?.tables?.workspaces
  if (tables && typeof tables === 'object') {
    for (const row of Object.values(tables)) {
      if (Array.isArray(row?.sessionIds)) {
        const len = row.sessionIds.length
        row.sessionIds = row.sessionIds.filter((id) => !idSet.has(normalize(id)))
        removedRefs += len - row.sessionIds.length
      }
    }
  }
  if (statSync(paths.registry).mtimeMs !== mtimeMs) return { changed: false, reason: 'registry-touched' }
  const tmp = `${paths.registry}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(json))
  // 写盘期间宿主可能又改了一次，落盘前再确认一次
  if (statSync(paths.registry).mtimeMs !== mtimeMs) {
    try { rmSync(tmp, { force: true }) } catch {}
    return { changed: false, reason: 'registry-touched' }
  }
  renameSync(tmp, paths.registry)
  return { changed: true, removedIds, removedRefs }
}

/** 目录全量大小（递归，含附件子目录），只给容量规则用。 */
function dirSizeDeep(root) {
  let total = 0
  const stack = [root]
  try {
    while (stack.length > 0) {
      const cur = stack.pop()
      for (const entry of readdirSync(cur, { withFileTypes: true })) {
        const full = join(cur, entry.name)
        if (entry.isDirectory()) { stack.push(full); continue }
        try { total += statSync(full).size } catch {}
      }
    }
  } catch {}
  return total
}

/** 会话目录顶层文件的总大小；只做一层 stat，避免大附件目录把主线程卡住。 */
function dirSize(root) {
  let total = 0
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      try { total += statSync(join(root, entry.name)).size } catch {}
    }
  } catch {}
  return total
}

function pruneEmptyWorkspaceDirs(paths, logger, onlyDirs) {
  let list
  try {
    if (onlyDirs && onlyDirs.size > 0) {
      list = [...onlyDirs]
    } else if (onlyDirs) {
      return
    } else {
      list = readdirSync(paths.sessions, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => join(paths.sessions, e.name))
    }
  } catch (error) {
    logger?.warn?.(`auto-archive-cleaner: 清理空分组失败：${error?.message ?? error}`)
    return
  }
  for (const wsDir of list) {
    try {
      if (existsSync(wsDir) && readdirSync(wsDir).length === 0) rmSync(wsDir, { recursive: true, force: true })
    } catch {}
  }
}

/** 执行窗口：start=end 视为全天；跨零点自动包一圈。 */
function inRunWindow(start, end, hour) {
  if (start < 0 || end < 0) return true
  if (start === end) return true
  if (start < end) return hour >= start && hour < end
  return hour >= start || hour < end
}

let snapshotCache = { key: '', at: 0, items: [] }

/** 面板用的会话快照（含大小），20 秒内复用，避免每次打开设置全盘 stat。 */
function cachedSnapshot(paths, ttlMs = 20_000) {
  if (snapshotCache.key === paths.sessions && Date.now() - snapshotCache.at < ttlMs) return snapshotCache.items
  const items = []
  for (const [id, dir] of scanSessions(paths)) {
    const mtime = sessionLogMtime(dir)
    if (!mtime) continue
    items.push({ id, dir, mtime, size: dirSize(dir) })
  }
  items.sort((a, b) => b.mtime - a.mtime)
  snapshotCache = { key: paths.sessions, at: Date.now(), items }
  return items
}

/** 体检：找出孤儿投影缓存、注册表幽灵条目、空工作区目录、旧隔离区条目、僵尸锁。 */
function doctorScan(paths) {
  const dirs = scanSessions(paths)
  const sessionIds = new Set(dirs.keys())
  const orphanCache = []
  try {
    for (const name of readdirSync(paths.projcache)) {
      if (!name.endsWith('.json')) continue
      const id = normalize(name.slice(0, -5))
      if (sessionIds.has(id)) continue
      const full = join(paths.projcache, name)
      let size = 0
      try { size = statSync(full).size } catch {}
      orphanCache.push({ id, file: name, size })
    }
  } catch {}
  let ghostIds = []
  try {
    const { json } = readRegistry(paths)
    const archived = Array.isArray(json?.global?.archivedSessionIds) ? json.global.archivedSessionIds : []
    ghostIds = archived.map(normalize).filter((id) => !sessionIds.has(id))
  } catch {}
  const emptyWorkspaces = []
  try {
    for (const entry of readdirSync(paths.sessions, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const full = join(paths.sessions, entry.name)
      try { if (readdirSync(full).length === 0) emptyWorkspaces.push(entry.name) } catch {}
    }
  } catch {}
  let legacyTrash = 0
  try { legacyTrash = listTrashEntries(paths.trash).filter((entry) => entry.valid && entry.legacy).length } catch {}
  const lockFile = lockFilePath(paths)
  const staleLock = lockIsDead(lockFile)
  return {
    orphanCache,
    ghostIds: [...new Set(ghostIds)],
    emptyWorkspaces,
    legacyTrash,
    staleLock,
  }
}

/** 修复体检发现的问题（只做可逆/安全的部分）。 */
function doctorFix(paths, logger) {
  const report = doctorScan(paths)
  let cacheRemoved = 0
  for (const item of report.orphanCache) {
    try {
      rmSync(join(paths.projcache, item.file), { force: true })
      if (!existsSync(join(paths.projcache, item.file))) cacheRemoved += 1
    } catch {}
  }
  let ghostsRemoved = 0
  if (report.ghostIds.length > 0) {
    try {
      const result = removeFromRegistry(paths, report.ghostIds)
      if (result.changed) ghostsRemoved = report.ghostIds.length
    } catch (error) {
      logger?.warn?.(`auto-archive-cleaner: 清理幽灵条目失败：${error?.message ?? error}`)
    }
  }
  let dirsRemoved = 0
  for (const name of report.emptyWorkspaces) {
    try { rmSync(join(paths.sessions, name), { recursive: true, force: true }); dirsRemoved += 1 } catch {}
  }
  if (report.staleLock) {
    removeDeadLock(lockFilePath(paths))
  }
  snapshotCache.at = 0
  return {
    cacheRemoved,
    ghostsRemoved,
    dirsRemoved,
    lockRemoved: report.staleLock,
    legacyTrash: report.legacyTrash,
  }
}

/** 手动删除指定会话（跳过规则，但保留隔离区与注册表清理）。 */
/** 把会话加进归档集合（不删文件）。 */
function addToRegistry(paths, ids) {
  // ids 是宿主的原始会话 id（真实数据里既有裸 UUID 也有 session- 前缀的），
  // 必须原样写回归档集合：DSH 用精确 id 匹配 header.id，随便补 session- 会让归档失效。
  const incoming = new Map()
  for (const raw of ids) {
    const key = normalize(raw)
    if (key !== '' && !incoming.has(key)) incoming.set(key, String(raw))
  }
  if (incoming.size === 0) return { changed: false, added: 0 }
  const { json, mtimeMs } = readRegistry(paths)
  if (!json.global || typeof json.global !== 'object') json.global = {}
  const archived = Array.isArray(json.global.archivedSessionIds) ? json.global.archivedSessionIds.slice() : []
  const have = new Set(archived.map(normalize))
  let added = 0
  for (const [key, rawId] of incoming) {
    if (have.has(key)) continue
    archived.push(rawId)
    have.add(key)
    added += 1
  }
  if (added === 0) return { changed: false, added: 0 }
  json.global.archivedSessionIds = archived
  if (statSync(paths.registry).mtimeMs !== mtimeMs) return { changed: false, added: 0 }
  const tmp = `${paths.registry}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(json))
  if (statSync(paths.registry).mtimeMs !== mtimeMs) {
    try { rmSync(tmp, { force: true }) } catch {}
    return { changed: false, added: 0 }
  }
  renameSync(tmp, paths.registry)
  return { changed: true, added }
}

/** 宿主若能给出当前会话 id（环境变量形式），删除时永不碰它；拿不到就返回空集合。 */
/** 把本轮摘要推到 Webhook；失败只记日志，绝不阻塞或影响清理结果。 */
function manualDelete(paths, ids, options, logger) {
  const { trashDays: manualTrashDays = 0, protectActiveMinutes: manualProtectMinutes = 5 } = options || {}
  const dirs = scanSessions(paths)
  const currentIds = currentSessionIds()
  const deletedIds = []
  const ghostIds = []
  const failed = []
  const deletedDirNames = new Map()
  const emptied = new Set()
  let deleted = 0
  let bytes = 0
  let skipped = 0
  let skippedCurrent = 0
  let orphan = 0
  for (const raw of ids) {
    const id = normalize(raw)
    if (id === '') continue
    // 当前会话永不动，即使界面传过来的 id 是它、或者它的日志刚好没有最近写入。
    if (currentIds.has(id)) {
      skippedCurrent += 1
      logger?.warn?.(`auto-archive-cleaner: 跳过当前正在使用的会话 ${id}`)
      continue
    }
    const dir = dirs.get(id)
    // 磁盘上已经没有这个会话：只清注册表里的幽灵引用，不算作删除了一个会话。
    if (!dir) { ghostIds.push(id); continue }
    const dirName = basename(dir)
    if (!findSessionLog(dir)) {
      orphan += 1
      logger?.warn?.(`auto-archive-cleaner: 跳过没有会话日志的目录 ${id}`)
      continue
    }
    const mtime = sessionLogMtime(dir) || 0
    if (manualProtectMinutes > 0 && mtime && Date.now() - mtime < manualProtectMinutes * 60_000) {
      skipped += 1
      logger?.warn?.(`auto-archive-cleaner: 跳过正在写入的会话 ${id}`)
      continue
    }
    try {
      const size = dirSize(dir)
      if (manualTrashDays > 0) moveToTrash(dir, paths.trash, basename(dir), logger)
      else rmSync(dir, { recursive: true, force: true })
      deleted += 1
      bytes += size
      deletedIds.push(id)
      deletedDirNames.set(id, dirName)
      emptied.add(dirname(dir))
    } catch (error) {
      failed.push({ id, reason: String(error?.message ?? error) })
      logger?.warn?.(`auto-archive-cleaner: 手动删除 ${id} 失败：${error?.message ?? error}`)
    }
  }
  const registryIds = [...deletedIds, ...ghostIds]
  let registry = { changed: false, reason: 'none' }
  if (registryIds.length > 0) {
    try { registry = removeFromRegistry(paths, registryIds) } catch (error) { registry = { changed: false, reason: String(error?.message ?? error) } }
  }
  let cached = 0
  for (const id of deletedIds) {
    cached += removeProjcache(paths, id, deletedDirNames.get(id) || null)
  }
  pruneEmptyWorkspaceDirs(paths, logger, emptied)
  snapshotCache.at = 0
  const needsPending = registryIds.length > 0 && !registry.changed
  let pendingSaved = true
  let pendingCount = 0
  try {
    const st = readState(paths)
    const keys = new Set(registryIds.map(normalize))
    const seen = { ...st.seen }
    const retry = { ...st.retry }
    const restored = { ...st.restored }
    for (const key of keys) { delete seen[key]; delete retry[key]; delete restored[key] }
    let pending = st.pendingCleanup.filter((id) => !keys.has(normalize(id)))
    // 目录已删/幽灵条目已处理但注册表没写成功：留下 pending，下一轮/下一次手动操作补清。
    if (needsPending) pending = [...new Set([...pending, ...registryIds.map(normalize)])].slice(0, 500)
    const history = Array.isArray(st.history) ? st.history.slice() : []
    if (deleted > 0 || ghostIds.length > 0) {
      history.push({ at: Date.now(), kind: 'manual', deleted, bytes, idle: 0, manual: true, reasons: { manual: deleted }, ids: deletedIds.slice(0, 50) })
    }
    if (deleted > 0 || ghostIds.length > 0 || needsPending) {
      pendingSaved = writeState(paths, { ...st, seen, retry, pendingCleanup: pending, history: history.slice(-20), restored }, logger)
    }
    pendingCount = pending.length
  } catch {
    pendingSaved = false
  }
  // 文件已处理但注册表没写成功时，绝不能报告完全成功：否则界面会以为清理闭环已经结束。
  const ok = !needsPending
  const warnings = []
  if (needsPending) {
    warnings.push('文件已处理，但注册表稍后重试')
    if (!pendingSaved) warnings.push('待补清记录保存失败，请检查数据目录权限；下一轮会自动重试清理注册表')
  }
  return {
    ok,
    partial: !ok,
    warnings,
    deleted, bytes, skipped, skippedCurrent, orphan, failed, cached, registry,
    ghostsRemoved: ghostIds.length,
    pendingCleanup: pendingCount,
  }
}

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

function regexTest(pattern, text) {
  try { return pattern.test(String(text)) } catch { return false }
}

/**
 * 把白名单编译成可复用结果：
 * - protect.ids 永远按正则处理；写错时记录错误，本轮由调用方失败关闭（暂停修改）。
 * - protect.workspaces 的路径按字面量、不区分大小写，并把 / 与 \、末尾分隔符统一。
 * - protect.titles 永远按标题正则处理，写错同样失败关闭。
 */
function compileProtection(protect) {
  const idPatterns = []
  const titlePatterns = []
  const wsPatterns = []
  const errors = []
  const ids = Array.isArray(protect?.ids) ? protect.ids : []
  for (const item of ids) {
    if (typeof item !== 'string' || item.trim() === '') continue
    const raw = item.trim()
    try { idPatterns.push(new RegExp(raw, 'i')) } catch (error) {
      errors.push(`protect.ids 正则不合法：${raw}（${error?.message ?? error}）`)
    }
  }
  const titles = Array.isArray(protect?.titles) ? protect.titles : []
  for (const item of titles) {
    if (typeof item !== 'string' || item.trim() === '') continue
    const raw = item.trim()
    try { titlePatterns.push(new RegExp(raw, 'i')) } catch (error) {
      errors.push(`protect.titles 正则不合法：${raw}（${error?.message ?? error}）`)
    }
  }
  const workspaces = Array.isArray(protect?.workspaces) ? protect.workspaces : []
  for (const item of workspaces) {
    if (typeof item !== 'string' || item.trim() === '') continue
    const raw = item.trim()
    let path = raw.replace(/\//g, '\\').toLowerCase()
    // 统一末尾分隔符，但保留 "d:\" 这种盘符根目录。
    if (!/^[a-z]:\\?$/.test(path)) path = path.replace(/\\+$/, '')
    if (path === '') continue
    wsPatterns.push(path)
  }
  return { idPatterns, titlePatterns, wsPatterns, errors }
}

/**
 * 投影缓存文件名跟着会话目录名（header.id）走：真实 DSH 里绝大多数是裸 UUID，
 * 少数是 session- 前缀，两种都可能存在。有原目录名时只认它；目录已经没了才回退尝试两种写法。
 */
function projcacheNames(id, dirName, allowFallback = false) {
  const names = []
  const add = (value) => {
    const name = typeof value === 'string' ? value.trim() : ''
    if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) return
    if (!names.includes(name)) names.push(name)
  }
  if (dirName) {
    add(basename(dirName))
    if (!allowFallback) return names
  }
  const raw = String(id ?? '')
  const norm = normalize(raw)
  add(raw)
  add(norm)
  if (norm !== '') add(`session-${norm}`)
  return names
}

/** 从 projcache 的 identity.cwd 兜底推断工作区路径。 */
function wsInfoFromProjcache(paths, id, dirName) {
  // 有真实目录名时先读同名文件，再兼容旧插件/迁移前留下的另一种写法（只读不删）。
  for (const name of projcacheNames(id, dirName, true)) {
    try {
      const file = join(paths.projcache, `${name}.json`)
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const cwd = parsed && parsed.record && parsed.record.identity && parsed.record.identity.cwd
      if (typeof cwd === 'string' && cwd !== '') return { path: cwd, title: '' }
    } catch {}
  }
  return null
}

/** 删除会话对应的投影缓存；返回真正删掉的文件数。 */
function removeProjcache(paths, id, dirName) {
  let removed = 0
  for (const name of projcacheNames(id, dirName)) {
    try {
      const file = join(paths.projcache, `${name}.json`)
      if (existsSync(file)) { rmSync(file, { force: true }); removed += 1 }
    } catch {}
  }
  return removed
}

function filterProtected(targets, protect, workspaceIndex, compiled) {
  const { idPatterns, titlePatterns, wsPatterns } = compiled || compileProtection(protect)
  if (idPatterns.length === 0 && titlePatterns.length === 0 && wsPatterns.length === 0) return targets
  return targets.filter((t) => {
    // 面板/状态里展示的是归一化 id，但用户常按宿主里的完整 id 写白名单（如 ^session-）。
    if (idPatterns.length > 0 && idPatterns.some((p) => regexTest(p, t.id) || regexTest(p, `session-${t.id}`))) return false
    const ws = workspaceIndex.get(t.id)
    if (ws) {
      let wsPath = typeof ws.path === 'string' ? ws.path.replace(/\//g, '\\').toLowerCase() : ''
      if (!/^[a-z]:\\?$/.test(wsPath)) wsPath = wsPath.replace(/\\+$/, '')
      const title = typeof ws.title === 'string' ? ws.title : ''
      if (titlePatterns.some((p) => regexTest(p, title))) return false
      if (wsPatterns.some((p) => wsPath !== '' && wsPath.includes(p))) return false
    }
    return true
  })
}

function validTrashSegment(value) {
  return typeof value === 'string' && value !== '' && value !== '.' && value !== '..'
    && /^[A-Za-z0-9._~-]+$/.test(value)
}

function trashMetaPath(trashRoot, name) {
  return join(trashRoot, `${name}.json`)
}

/**
 * 新隔离区条目：目录名只有时间、工作区短哈希和随机串（永远不会超长），
 * 真实的工作区目录名与原始会话 id 放在旁边的 <name>.json 里。旧版条目没有 sidecar。
 */
function readTrashMeta(trashRoot, name) {
  const metaFile = trashMetaPath(trashRoot, name)
  if (!existsSync(metaFile)) return { kind: 'none' }
  try {
    const raw = JSON.parse(readFileSync(metaFile, 'utf8').replace(/^\uFEFF/, ''))
    if (!raw || raw.version !== 1 || !Number.isFinite(raw.at) || raw.at <= 0) return { kind: 'invalid' }
    if (!validTrashSegment(raw.workspace) || !validTrashSegment(raw.id)) return { kind: 'invalid' }
    return { kind: 'new', at: raw.at, workspace: raw.workspace, id: raw.id }
  } catch {
    return { kind: 'invalid' }
  }
}

function describeTrashEntry(trashRoot, name) {
  if (name.endsWith('.json')) return null
  const dir = join(trashRoot, name)
  let st
  try { st = statSync(dir) } catch { return null }
  if (!st.isDirectory()) return null
  const meta = readTrashMeta(trashRoot, name)
  if (meta.kind === 'invalid') return { name, dir, valid: false, reason: '隔离区元数据损坏，无法自动恢复' }
  if (meta.kind === 'new') return { name, dir, valid: true, legacy: false, at: meta.at, workspace: meta.workspace, id: meta.id }
  const legacy = parseTrashName(name)
  if (!legacy) return { name, dir, valid: false, reason: '无法识别的隔离区条目名' }
  return { name, dir, valid: true, legacy: true, at: legacy.at, workspace: legacy.workspace, id: legacy.id }
}

function listTrashEntries(trashRoot) {
  let entries = []
  try { entries = readdirSync(trashRoot, { withFileTypes: true }) } catch { return [] }
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const info = describeTrashEntry(trashRoot, entry.name)
    if (info) out.push(info)
  }
  return out
}

/** 把会话目录挪进隔离区；跨盘时退化为复制再删，删原目录失败会回滚副本。 */
function moveToTrash(dir, trashRoot, id, logger) {
  mkdirSync(trashRoot, { recursive: true })
  const workspace = basename(dirname(dir))
  // 目录名就是 host 的 encodeSegment(sessionId)，也是恢复时唯一可靠的原始 id。
  const dirName = basename(dir)
  if (!validTrashSegment(workspace) || !validTrashSegment(dirName)) {
    throw new Error('工作区名或会话目录名不适合放进隔离区')
  }
  const at = Date.now()
  const wsHash = createHash('sha256').update(String(workspace)).digest('hex').slice(0, 8)
  let name = ''
  let target = ''
  let sidecar = ''
  for (let attempt = 0; attempt < 8; attempt += 1) {
    name = `${at}__h${wsHash}__${randomBytes(6).toString('hex')}`
    target = join(trashRoot, name)
    sidecar = trashMetaPath(trashRoot, name)
    if (!existsSync(target) && !existsSync(sidecar)) break
    target = ''
  }
  if (!target) throw new Error('无法生成唯一的隔离区条目名')
  try {
    const tmp = `${sidecar}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify({ version: 1, at, workspace, id: dirName }))
    renameSync(tmp, sidecar)
  } catch (error) {
    try { rmSync(sidecar, { force: true }) } catch {}
    throw error
  }
  try {
    renameSync(dir, target)
    return target
  } catch (error) {
    if (error?.code !== 'EXDEV') {
      // 有些跨卷/重定向文件系统会报别的错误：仍尝试复制，但只有复制成功才删原目录。
      logger?.info?.(`auto-archive-cleaner: 直接移动失败（${error?.message ?? error}），尝试复制到隔离区`)
    }
    let copied = false
    try {
      cpSync(dir, target, { recursive: true, errorOnExist: true, force: false })
      copied = true
      rmSync(dir, { recursive: true, force: true })
      return target
    } catch (copyError) {
      // 删除原目录到一半失败：把副本复制回去，保持会话仍可被宿主找到。
      if (copied) {
        try { rmSync(dir, { recursive: true, force: true }); cpSync(target, dir, { recursive: true }) } catch {}
      }
      try { rmSync(target, { recursive: true, force: true }) } catch {}
      try { rmSync(sidecar, { force: true }) } catch {}
      logger?.warn?.(`auto-archive-cleaner: 移入隔离区失败（${error?.message ?? error}）；${copyError?.message ?? copyError}`)
      throw copyError
    }
  }
}

/** 工作区路径 → sessions 目录名（与宿主一致：非 ASCII 逐字符转 ~XXXX~，路径分隔符变 -）。 */
/**
 * 恢复会话后，在同一次注册表写入里：把它重新挂回对应工作区的 sessionIds，
 * 并从 global.archivedSessionIds 取消归档。宿主并发改动导致 mtime 守卫失败时返回 false。
 */
function reattachSession(paths, workspaceDirName, id) {
  try {
    const { json: rawJson, mtimeMs } = readRegistry(paths)
    const json = rawJson && typeof rawJson === 'object' ? rawJson : {}
    const rows = json?.tables?.workspaces
    if (!rows) return false
    for (const row of Object.values(rows)) {
      if (!row || typeof row.path !== 'string') continue
      if (encodeWorkspaceDir(row.path) !== workspaceDirName) continue
      if (!Array.isArray(row.sessionIds)) row.sessionIds = []
      // 用与 header.id 一致的原始 id 回填（裸 UUID 老会话不能补 session- 前缀）。
      const sid = String(id)
      const key = normalize(sid)
      if (!row.sessionIds.some((x) => normalize(x) === key)) row.sessionIds.push(sid)
      if (!json.global || typeof json.global !== 'object') json.global = {}
      const archived = Array.isArray(json.global.archivedSessionIds) ? json.global.archivedSessionIds : []
      json.global.archivedSessionIds = archived.filter((x) => normalize(x) !== key)
      if (statSync(paths.registry).mtimeMs !== mtimeMs) return false
      const tmp = `${paths.registry}.tmp-${process.pid}`
      writeFileSync(tmp, JSON.stringify(json))
      if (statSync(paths.registry).mtimeMs !== mtimeMs) {
        try { rmSync(tmp, { force: true }) } catch {}
        return false
      }
      renameSync(tmp, paths.registry)
      return true
    }
  } catch {}
  return false
}

/** 解析隔离区条目名：time__workspace__id */
/**
 * 旧版本（<=1.11.4）进隔离区时把 id 去掉了 session- 前缀；新版本保留原始目录名。
 * 对没有前缀的条目读一下 zstd 日志首行的 header.id，就能分辨它原本是裸 UUID 还是 session-UUID。
 * 读不到（测试替身、超大文件、旧 Node 没有 zstd）时按条目里的 id 原样恢复。
 */
function canonicalTrashId(src, metaId) {
  if (metaId.startsWith('session-')) return metaId
  try {
    const log = findSessionLog(src)
    if (!log || typeof nodeZlib.zstdDecompressSync !== 'function') return metaId
    if (statSync(log).size > 8 * 1024 * 1024) return metaId
    const text = nodeZlib.zstdDecompressSync(readFileSync(log), { maxOutputLength: 256 * 1024 }).toString('utf8')
    const line = text.split('\n', 1)[0]
    const parsed = JSON.parse(line)
    const id = parsed && parsed.type === 'session' ? parsed.id : undefined
    if (typeof id === 'string' && normalize(id) === normalize(metaId) && /^[A-Za-z0-9._~-]+$/.test(id)) return id
  } catch {}
  return metaId
}

function removeTrashDir(trashRoot, name) {
  rmSync(join(trashRoot, name), { recursive: true, force: true })
  try { rmSync(trashMetaPath(trashRoot, name), { force: true }) } catch {}
}

function restoreRollback(dest, src) {
  try { renameSync(dest, src); return true } catch {}
  try {
    cpSync(dest, src, { recursive: true, errorOnExist: true, force: false })
    rmSync(dest, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

/** 把隔离区条目挪回原工作区；目标已存在则拒绝。 */
function restoreFromTrash(paths, name, restoreProtectHours = 24) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._~-]+$/.test(name) || name === '.' || name === '..') return { ok: false, error: '条目名不合法' }
  const entry = describeTrashEntry(paths.trash, name)
  if (!entry) return { ok: false, error: '条目不存在' }
  if (!entry.valid) return { ok: false, error: entry.reason }
  if (!validTrashSegment(entry.workspace)) return { ok: false, error: '工作区名不合法' }
  if (!validTrashSegment(entry.id)) return { ok: false, error: '会话 id 不合法' }
  const src = entry.dir
  // 新条目在 sidecar 里保存了原始 id；旧版条目才需要读日志 header 补回前缀。
  const id = entry.legacy ? canonicalTrashId(src, entry.id) : entry.id
  if (!validTrashSegment(id)) return { ok: false, error: '会话 id 不合法' }
  const dest = join(paths.sessions, entry.workspace, id)
  if (existsSync(dest)) return { ok: false, error: '原位置已有同名会话，未覆盖' }
  mkdirSync(dirname(dest), { recursive: true })
  let copied = false
  try {
    try { renameSync(src, dest) } catch (error) {
      copied = true
      cpSync(src, dest, { recursive: true, errorOnExist: true, force: false })
      rmSync(src, { recursive: true, force: true })
    }
  } catch (error) {
    if (copied) { try { rmSync(dest, { recursive: true, force: true }) } catch {} }
    return { ok: false, error: `移回原位置失败：${error?.message ?? error}` }
  }
  const reattached = reattachSession(paths, entry.workspace, id)
  if (!reattached) {
    const rolledBack = restoreRollback(dest, src)
    return {
      ok: false,
      rolledBack,
      error: rolledBack
        ? '已放回会话目录但没能挂回工作区（可能注册表正在写入或工作区已不存在），已撤销恢复，请稍后重试'
        : '已放回会话目录但没能挂回工作区，且撤销恢复失败；请检查原位置：' + dest,
    }
  }
  if (!entry.legacy) { try { rmSync(trashMetaPath(paths.trash, name), { force: true }) } catch {} }
  snapshotCache.at = 0
  let warning = null
  try {
    const st = readState(paths)
    const key = normalize(id)
    const seen = { ...st.seen }; delete seen[key]
    const retry = { ...st.retry }; delete retry[key]
    const pending = st.pendingCleanup.filter((x) => normalize(x) !== key)
    const restored = { ...st.restored }
    if (restoreProtectHours > 0) restored[key] = Date.now()
    else delete restored[key]
    const saved = writeState(paths, { ...st, seen, retry, pendingCleanup: pending, restored }, logger)
    if (!saved) warning = '会话已恢复并挂回工作区，但恢复保护期没能写入状态文件，请检查状态文件写入权限'
  } catch {
    warning = '会话已恢复并挂回工作区，但恢复保护期没能写入状态文件，请检查状态文件写入权限'
  }
  return { ok: true, dest, reattached, id, legacy: entry.legacy, warning: warning || undefined }
}

/** 清掉隔离区里超过 keepDays 的旧条目。 */
function purgeTrash(paths, keepDays, logger) {
  if (!(keepDays > 0)) return 0
  let removed = 0
  const cutoff = Date.now() - keepDays * 86_400_000
  for (const entry of listTrashEntries(paths.trash)) {
    try {
      const movedAt = Number.isFinite(entry.at) && entry.at > 0 ? entry.at : statSync(entry.dir).mtimeMs
      if (movedAt <= cutoff) { removeTrashDir(paths.trash, entry.name); removed += 1 }
    } catch {}
  }
  if (removed > 0) logger?.info?.(`auto-archive-cleaner: 隔离区清理 ${removed} 个过期条目（保留 ${keepDays} 天）`)
  return removed
}

/** 主动永久清空隔离区：all=true 清全部；names 只清指定条目。调用方负责持锁。 */
function emptyTrash(paths, options, logger) {
  const input = options && typeof options === 'object' ? options : {}
  const hasAll = Object.prototype.hasOwnProperty.call(input, 'all')
  const hasNames = Object.prototype.hasOwnProperty.call(input, 'names')
  if (hasAll === hasNames) return { ok: false, error: '必须且只能指定 all:true 或 names 其中一种' }
  const directNames = existsSync(paths.trash)
    ? readdirSync(paths.trash, { withFileTypes: true }).map((d) => d.name)
    : []
  let selected = []
  if (hasAll) {
    if (input.all !== true) return { ok: false, error: 'all 必须是 true' }
    // 清空隔离区 = 清理垃圾桶目录下的全部直属内容，包括旧格式、损坏残留、孤儿清单和临时文件。
    const directSet = new Set(directNames)
    selected = directNames
      // 条目旁的 .json 清单由 removeTrashDir 随目录一起删除，不重复计入条目数。
      .filter((name) => !(name.endsWith('.json') && directSet.has(name.slice(0, -5))))
      .map((name) => ({ name, dir: join(paths.trash, name) }))
  } else {
    if (!Array.isArray(input.names) || input.names.length === 0) return { ok: false, error: '需要指定要永久删除的隔离区条目' }
    if (input.names.length > 5000) return { ok: false, error: '一次最多清理 5000 个隔离区条目' }
    const wanted = new Set()
    for (const name of input.names) {
      if (typeof name !== 'string' || !/^[A-Za-z0-9._~-]+$/.test(name) || name === '.' || name === '..') return { ok: false, error: '条目名不合法' }
      wanted.add(name)
    }
    // 只允许删除隔离区直属、名称完全一致的已枚举目录；sidecar 清单一律不按名字删除。
    const entries = listTrashEntries(paths.trash)
    selected = entries.filter((e) => wanted.has(e.name))
  }
  let removed = 0
  let bytes = 0
  const failed = []
  for (const entry of selected) {
    let size = 0
    try {
      const st = lstatSync(entry.dir)
      size = st.isDirectory() ? dirSizeDeep(entry.dir) : (st.isSymbolicLink() ? 0 : st.size)
    } catch {}
    try {
      removeTrashDir(paths.trash, entry.name)
      if (existsSync(entry.dir)) throw new Error('条目仍存在')
      removed += 1
      bytes += size
    } catch (error) {
      failed.push({ name: entry.name, error: String(error?.message ?? error) })
    }
  }
  if (removed > 0) logger?.info?.(`auto-archive-cleaner: 手动永久删除隔离区 ${removed} 个条目，释放 ${formatSize(bytes)}`)
  return { ok: failed.length === 0, removed, bytes, failed, error: failed.length ? `${failed.length} 个隔离区条目删除失败` : undefined }
}

function cleanup(logger, options, paths) {
  const { graceHours, dryRun, idleDays, idleIncludeActive, maxDeletesPerRun, keepRecent, protect, trashDays, maxTotalMB, maxTotalGB, minFreeGB, autoArchiveDays, protectActiveMinutes = 5, restoreProtectHours = 24, notifyWebhook = '', notifyWebhookIncludeIds = false } = options
  // 每轮按原因记账：面板据此解释「为什么没删」
  const reasons = { active: 0, currentSession: 0, whitelist: 0, backoff: 0, orphan: 0, failed: 0, overLimit: 0, restored: 0 }
  const details = []
  const currentIds = currentSessionIds()
  let inGrace = 0
  let nextDueAt = null
  const pushDetail = (id, action, reason, size = 0) => {
    const info = workspaceIndex.get(id)
    details.push({ id, action, reason, size, workspace: info ? (info.title || info.path || '') : '' })
  }
  const runSummary = (extra = {}) => ({
    at: Date.now(), kind: 'auto', deleted: 0, bytes: 0, reasons: { ...reasons }, inGrace, nextDueAt, ...extra,
  })
  const persistLastRun = (summary) => {
    if (dryRun) return
    try { writeState(paths, { ...readState(paths), lastRun: summary }, logger) } catch {}
  }
  if (!existsSync(paths.registry)) {
    logger?.info?.(`auto-archive-cleaner: 本机没有 ${paths.registry}，跳过`)
    const run = runSummary({ note: 'registry 不存在' })
    persistLastRun(run)
    return { deleted: 0, bytes: 0, reasons, details, summary: run }
  }
  let ids = []
  let workspaceIndex = new Map()
  try {
    const { json } = readRegistry(paths)
    ids = Array.isArray(json?.global?.archivedSessionIds) ? json.global.archivedSessionIds.slice() : []
    const rows = json?.tables?.workspaces
    if (rows && typeof rows === 'object') {
      for (const row of Object.values(rows)) {
        if (!row || !Array.isArray(row.sessionIds)) continue
        for (const sid of row.sessionIds) {
          workspaceIndex.set(normalize(sid), { path: row.path || '', title: row.title || '' })
        }
      }
    }
  } catch (error) {
    logger?.warn?.(`auto-archive-cleaner: 读不到 workspace.json：${error?.message ?? error}`)
    const run = runSummary({ note: '读不到 workspace.json' })
    persistLastRun(run)
    return { deleted: 0, bytes: 0, reasons, details, summary: run }
  }

  const state = readState(paths)
  const dirs = scanSessions(paths)
  const restoreMs = Math.max(0, Number(restoreProtectHours) || 0) * 3_600_000
  const restored = state.restored && typeof state.restored === 'object' ? state.restored : {}
  const restoredActive = new Set()
  const isRestoreProtected = (id) => {
    const ts = Number(restored[normalize(id)])
    if (!(restoreMs > 0 && Number.isFinite(ts) && ts > 0)) return false
    if (Date.now() - ts >= restoreMs) return false
    restoredActive.add(normalize(id))
    return true
  }
  // 失败关闭：白名单里的 ids 是正则，写错了不能悄悄退化成子串匹配或忽略。
  // 在 pendingCleanup / 隔离区过期清理 / seen 写入之前拦下，本轮不删除也不改动任何会话。
  const protection = compileProtection(protect)
  if (protection.errors.length > 0) {
    const note = `白名单配置有误，本轮暂停所有清理：${protection.errors.join('；')}`
    logger?.warn?.(`auto-archive-cleaner: ${note}`)
    const run = runSummary({ note })
    persistLastRun(run)
    return { deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, note, configErrors: protection.errors, inGrace, nextDueAt }
  }
  // 上一轮删了目录但注册表没清干净（mtime 守卫命中）：优先补清，避免留下幽灵条目
  let pendingLeft = Array.isArray(state.pendingCleanup) ? state.pendingCleanup.slice() : []
  // 目录又出现了说明它已经被恢复/放回：绝不能再按旧 pending 把注册表条目删掉。
  pendingLeft = pendingLeft.filter((id) => !dirs.has(normalize(id)))
  if (pendingLeft.length > 0 && !dryRun) {
    try {
      const pendingResult = removeFromRegistry(paths, pendingLeft)
      if (pendingResult.changed) {
        logger?.info?.(`auto-archive-cleaner: 补清上一轮遗留的 ${pendingLeft.length} 个注册表条目`)
        pendingLeft = []
        // 立刻落盘：否则下面命中为空提前返回时，这轮结果会丢，下一轮重做
        writeState(paths, { ...state, pendingCleanup: [] }, logger)
      }
    } catch {}
  }
  const now = Date.now()
  // 隔离区过期清理与是否有删除无关，每轮都跑
  if (!dryRun && maxDeletesPerRun !== 0) purgeTrash(paths, trashDays, logger)
  const graceMs = graceHours * 3_600_000
  const seen = {}
  const eligible = []
  let newlySeen = 0
  for (const id of ids) {
    const key = normalize(id)
    let first = Number(state.seen[key])
    // 系统时间被改过时可能留下“未来时间戳”：当成现在重新计宽限期，避免永远不删或立刻删
    if (Number.isFinite(first) && first > now + 60_000) first = now
    if (!Number.isFinite(first) || first <= 0) {
      // 第一次看到：只登记，满宽限期才删
      seen[key] = now
      newlySeen += 1
      if (graceMs > 0) {
        inGrace += 1
        const due = now + graceMs
        if (nextDueAt === null || due < nextDueAt) nextDueAt = due
      }
      continue
    }
    seen[key] = first
    if (now - first >= graceMs) eligible.push(id)
    else if (graceMs > 0) {
      inGrace += 1
      const due = first + graceMs
      if (nextDueAt === null || due < nextDueAt) nextDueAt = due
    }
  }
  if (!dryRun) writeState(paths, { ...state, seen, retry: state.retry, pendingCleanup: pendingLeft }, logger)

  // 用真实目录名（header.id）查投影缓存；注册表里缺少该会话时也能靠 identity.cwd 还原工作区。
  const hydrateWorkspaceIndex = (list) => {
    const hasWs = Array.isArray(protect?.workspaces) && protect.workspaces.length > 0
    const hasTitles = Array.isArray(protect?.titles) && protect.titles.length > 0
    if (!protect || (!hasWs && !hasTitles)) return
    for (const id of list) {
      if (workspaceIndex.has(id)) continue
      const dir = dirs.get(id)
      const info = wsInfoFromProjcache(paths, id, dir ? basename(dir) : null)
      if (info) workspaceIndex.set(id, info)
    }
  }

  // 规则二：多久没动过就删（只处理非归档会话；归档的走上面的宽限期，避免绕过后悔期）
  // 非归档会话可能正被宿主打开（只是没发消息），所以默认不动，需显式开启 idleIncludeActive。
  const totalLimitBytes = maxTotalGB > 0 ? maxTotalGB * 1024 ** 3 : maxTotalMB * 1048576
  const idleEnabled = idleDays > 0 && idleIncludeActive
  const idle = []
  if (idleEnabled) {
    const idleMs = idleDays * 86_400_000
    const archivedKeys = new Set(ids.map(normalize))
    for (const [id, dir] of dirs) {
      if (archivedKeys.has(id)) continue
      const mtime = sessionLogMtime(dir)
      // 文件时间戳落在未来（时钟被改过）时按现在算，宁可晚删也不误删
      const effective = mtime && mtime > now ? now : mtime
      if (effective && now - effective >= idleMs) {
        if (isRestoreProtected(id)) continue
        idle.push({ id, mtime: effective })
      }
    }
  }
  // keepRecent：最近动过的 N 个会话永远不按闲置删，给“手滑把天数设太小”留条后路
  let idleKeep = idle.slice()
  if (keepRecent > 0 && idleKeep.length > 0) {
    idleKeep.sort((a, b) => b.mtime - a.mtime)
    idleKeep = idleKeep.slice(Math.min(keepRecent, idleKeep.length))
  }
  const idleIds = idleKeep.map((x) => x.id)

  // 容量规则：会话总量超过 maxTotalMB，或磁盘剩余低于 minFreeGB，就按最旧优先清
  const quotaTargets = []
  if ((totalLimitBytes > 0 || minFreeGB > 0) && dirs.size > 0) {
    const sessionDirs = new Map([...dirs].filter(([, d]) => findSessionLog(d)))
    const sizes = new Map()
    let totalBytes = 0
    for (const [id, dir] of sessionDirs) {
      const size = dirSizeDeep(dir)
      sizes.set(id, size)
      totalBytes += size
    }
    let freeBytes = null
    try {
      const st = statfsSync(paths.sessions)
      freeBytes = Number(st.bavail) * Number(st.bsize)
    } catch {}
    const overTotal = totalLimitBytes > 0 && totalBytes > totalLimitBytes
    const lowFree = minFreeGB > 0 && freeBytes !== null && freeBytes < minFreeGB * 1024 ** 3
    if (overTotal || lowFree) {
      let needBytes = 0
      if (overTotal) needBytes = Math.max(needBytes, totalBytes - totalLimitBytes)
      if (lowFree) needBytes = Math.max(needBytes, minFreeGB * 1024 ** 3 - freeBytes)
      const archivedAll = new Set(ids.map(normalize))
      let candidates = [...sessionDirs.entries()]
        .filter(([id]) => !archivedAll.has(id))
        .map(([id]) => ({ id, size: sizes.get(id) || 0, mtime: sessionLogMtime(dirs.get(id)) || 0 }))
        .filter((c) => c.size > 0)
        .sort((a, b) => b.mtime - a.mtime)
      if (keepRecent > 0) candidates = candidates.slice(keepRecent)
      candidates.sort((a, b) => a.mtime - b.mtime)
      // 容量规则按最旧优先逐个判断；白名单/恢复保护/退避/当前会话/刚写入/孤儿都先剔除，
      // 再按真正可删的会话累计释放量（不足时继续向后补位），避免受保护的最旧会话“占掉”配额。
      if (protect) hydrateWorkspaceIndex(candidates.map((c) => c.id))
      const allowed = protect
        ? new Set(filterProtected(candidates.map((c) => ({ id: c.id, label: '容量上限' })), protect, workspaceIndex, protection).map((x) => x.id))
        : null
      const quotaRetry = state.retry && typeof state.retry === 'object' ? state.retry : {}
      let freed = 0
      for (const c of candidates) {
        if (freed >= needBytes) break
        if (allowed && !allowed.has(c.id)) {
          reasons.whitelist += 1
          pushDetail(c.id, 'skip', '命中白名单')
          continue
        }
        if (isRestoreProtected(c.id)) {
          pushDetail(c.id, 'skip', '刚恢复，仍在恢复保护期内')
          continue
        }
        if (Number(quotaRetry[c.id]) > now) {
          reasons.backoff += 1
          pushDetail(c.id, 'skip', '上次删除失败，退避中')
          continue
        }
        if (currentIds.has(c.id)) {
          reasons.currentSession += 1
          pushDetail(c.id, 'skip', '当前正在使用的会话')
          continue
        }
        const quotaMtime = sessionLogMtime(dirs.get(c.id)) || 0
        if (protectActiveMinutes > 0 && quotaMtime > 0 && now - quotaMtime < protectActiveMinutes * 60_000) {
          reasons.active += 1
          pushDetail(c.id, 'skip', `最近 ${protectActiveMinutes} 分钟内有写入`)
          continue
        }
        quotaTargets.push({ id: c.id, label: '容量上限' })
        freed += c.size
      }
    }
  }

  // 自动归档：太久没动的会话先移进归档列表，让侧栏清爽；文件保留，之后按宽限期处理
  if (autoArchiveDays > 0 && maxDeletesPerRun !== 0) {
    const idleMs = autoArchiveDays * 86_400_000
    const archivedKeys = new Set(ids.map(normalize))
    let toArchive = []
    for (const [id, dir] of dirs) {
      if (archivedKeys.has(id)) continue
      const mtime = sessionLogMtime(dir)
      if (!mtime || mtime > now) continue
      if (now - mtime < idleMs) continue
      if (isRestoreProtected(id)) continue
      toArchive.push(id)
    }
    if (protect) {
      hydrateWorkspaceIndex(toArchive)
      toArchive = filterProtected(toArchive.map((id) => ({ id, label: '自动归档' })), protect, workspaceIndex, protection).map((x) => x.id)
    }
    const keep = keepRecent > 0 ? toArchive.sort((a, b) => (sessionLogMtime(dirs.get(b)) || 0) - (sessionLogMtime(dirs.get(a)) || 0)).slice(keepRecent) : toArchive
    if (keep.length > 0 && !dryRun) {
      try {
        // 写回归档集合的是原始目录名（header.id），不是归一化 key。
        const result = addToRegistry(paths, keep.map((id) => basename(dirs.get(id))))
        if (result.added > 0) {
          snapshotCache.at = 0
          logger?.info?.(`auto-archive-cleaner: 自动归档 ${result.added} 个超过 ${autoArchiveDays} 天没动的会话`)
        } else if (!result.changed) {
          logger?.warn?.('auto-archive-cleaner: 归档注册表刚被宿主改过，自动归档下一轮再试')
        }
      } catch (error) {
        logger?.warn?.(`auto-archive-cleaner: 自动归档失败：${error?.message ?? error}`)
      }
    } else if (keep.length > 0 && dryRun) {
      logger?.info?.(`auto-archive-cleaner: [dryRun] 将自动归档 ${keep.length} 个会话`)
    }
  }

  const eligibleKeys = new Set(eligible.map(normalize))
  const seenTargets = new Set()
  const allTargets = []
  for (const t of [
    ...eligible.map((id) => ({ id: normalize(id), label: `归档宽限 ${graceHours}h 已到` })),
    ...idleIds.filter((id) => !eligibleKeys.has(id)).map((id) => ({ id, label: `闲置 ${idleDays} 天` })),
    ...quotaTargets,
  ]) {
    if (seenTargets.has(t.id)) continue
    seenTargets.add(t.id)
    allTargets.push(t)
  }

  // 白名单：按会话 id 或所属工作区（路径/标题）保护，命中就永远不删
  hydrateWorkspaceIndex(allTargets.map((t) => t.id))
  const protectedTargets = protect ? filterProtected(allTargets, protect, workspaceIndex, protection) : allTargets
  const targets = protectedTargets
  const keptIds = new Set(protectedTargets.map((t) => t.id))
  for (const t of allTargets) {
    if (keptIds.has(t.id)) continue
    reasons.whitelist += 1
    pushDetail(t.id, 'skip', '命中白名单')
  }
  const skippedProtected = allTargets.length - protectedTargets.length
  if (skippedProtected > 0 && (targets.length > 0 || dryRun)) {
    logger?.info?.(`auto-archive-cleaner: ${skippedProtected} 个会话命中白名单，跳过`)
  }
  reasons.restored = restoredActive.size

  if (targets.length === 0) {
    if (ids.length > 0 && (newlySeen > 0 || inGrace > 0 || dryRun)) {
      const dueText = nextDueAt === null ? '—' : new Date(nextDueAt).toLocaleString()
      logger?.info?.(`auto-archive-cleaner: 新登记 ${newlySeen} 个，${inGrace} 个归档会话在宽限期内（${graceHours}h），最早 ${dueText} 到期，暂不处理`)
    }
    const run = runSummary()
    persistLastRun(run)
    return { deleted: 0, bytes: 0, reasons, details, summary: run, inGrace, nextDueAt }
  }

  // ---------- 只读规划：所有保护/退避/活跃/孤儿判断都在这里完成 ----------
  // 预览与真实执行共用这份判断；被保护的目标先剔除，不占单轮上限名额，
  // 后续真正可删的会话才能补位。这一步绝不写盘。
  const retryMap = { ...state.retry }
  const failed = []
  const actionable = []
  for (const t of targets) {
    if (isRestoreProtected(t.id)) {
      pushDetail(t.id, 'skip', '刚恢复，仍在恢复保护期内')
      continue
    }
    if (Number(retryMap[t.id]) > now) {
      reasons.backoff += 1
      pushDetail(t.id, 'skip', '上次删除失败，退避中')
      continue
    }
    const dir = dirs.get(t.id)
    if (dir) {
      // 双保险一：刚被写过的会话本轮不动，避免删到正在使用的那条
      const logMtime = sessionLogMtime(dir) || 0
      if (protectActiveMinutes > 0 && logMtime > 0 && now - logMtime < protectActiveMinutes * 60_000) {
        reasons.active += 1
        pushDetail(t.id, 'skip', `最近 ${protectActiveMinutes} 分钟内有写入`)
        continue
      }
      // 双保险二：宿主若能给出当前会话 id，就永不删它
      if (currentIds.has(normalize(t.id))) {
        reasons.currentSession += 1
        pushDetail(t.id, 'skip', '当前正在使用的会话')
        continue
      }
      // 目录在但里面没有会话日志：不是会话目录，不动它，但也不能每轮静默重试
      if (!findSessionLog(dir)) {
        reasons.orphan += 1
        retryMap[t.id] = now + 30 * 60_000
        failed.push({ id: t.id, reason: '目录存在但没有会话日志' })
        pushDetail(t.id, 'skip', '目录里没有会话日志')
        continue
      }
    }
    actionable.push(t)
  }
  reasons.restored = restoredActive.size
  if (actionable.length === 0) {
    if (reasons.backoff > 0) logger?.info?.(`auto-archive-cleaner: ${reasons.backoff} 个会话上次删除失败，正在退避重试，稍后再试`)
    if (failed.length > 0) {
      const sample = failed.slice(0, 5).map((f) => f.id).join(', ')
      logger?.warn?.(
        `auto-archive-cleaner: ${failed.length} 个删除失败，30 分钟后再试（示例 ${sample}${failed.length > 5 ? ' …' : ''}），原因：${failed[0].reason}`,
      )
    }
    // 本轮规划出的退避（例如孤儿目录）也要落盘，否则下一轮还会反复 stat/告警。
    if (!dryRun) {
      const nextRetry = {}
      for (const [id, ts] of Object.entries(retryMap)) {
        if (Number(ts) > now) nextRetry[id] = ts
      }
      writeState(paths, { ...readState(paths), retry: nextRetry }, logger)
    }
    const run = runSummary()
    persistLastRun(run)
    return { deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, inGrace, nextDueAt }
  }

  const limit = Number.isFinite(maxDeletesPerRun) && maxDeletesPerRun >= 0 ? Math.floor(maxDeletesPerRun) : 50
  if (limit === 0) {
    logger?.info?.(`auto-archive-cleaner: maxDeletesPerRun=0，本轮只观察，不删除（命中 ${actionable.length} 个）`)
    for (const t of actionable) {
      logger?.info?.(`auto-archive-cleaner: [观察] ${t.id}（${t.label}）`)
      pushDetail(t.id, 'skip', '只观察模式（maxDeletesPerRun=0）')
    }
    const run = runSummary()
    persistLastRun(run)
    return { deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, inGrace, nextDueAt }
  }
  const batch = actionable.slice(0, limit)
  if (actionable.length > batch.length) {
    reasons.overLimit = actionable.length - batch.length
    for (const t of actionable.slice(limit, limit + 50)) pushDetail(t.id, 'defer', '超过单轮上限，下一轮处理')
    logger?.info?.(`auto-archive-cleaner: 本轮命中 ${actionable.length} 个，按上限 ${limit} 个只处理前 ${batch.length} 个，剩下的下一轮继续`)
  }
  let deleted = 0
  let bytes = 0
  const planned = batch.filter((t) => dirs.has(t.id)).length
  const deletedIds = []
  const deletedDirNames = new Map()
  const emptiedParents = new Set()
  for (const target of batch) {
    const dir = dirs.get(target.id)
    if (!dir) {
      if (dryRun) { pushDetail(target.id, 'skip', '目录已不存在'); continue }
      deletedIds.push(target.id)
      continue
    }
    // 规划阶段已经通过同一套保护判断；这里只剩预览与真实落盘的分叉。
    if (dryRun) {
      const size = dirSize(dir)
      pushDetail(target.id, 'delete', target.label, size)
      logger?.info?.(`auto-archive-cleaner: [dryRun] 将删除 ${target.id}（${target.label}）${dir}`)
      continue
    }
    try {
      const size = dirSize(dir)
      if (trashDays > 0) moveToTrash(dir, paths.trash, basename(dir), logger)
      else rmSync(dir, { recursive: true, force: true })
      deleted += 1
      bytes += size
      deletedIds.push(target.id)
      deletedDirNames.set(target.id, basename(dir))
      emptiedParents.add(dirname(dir))
      delete retryMap[target.id]
      pushDetail(target.id, 'delete', target.label, size)
    } catch (error) {
      reasons.failed += 1
      retryMap[target.id] = now + 30 * 60_000
      failed.push({ id: target.id, reason: String(error?.message ?? error) })
      pushDetail(target.id, 'skip', '删除失败：' + String(error?.message ?? error))
    }
  }

  if (failed.length > 0) {
    const sample = failed.slice(0, 5).map((f) => f.id).join(', ')
    logger?.warn?.(
      `auto-archive-cleaner: ${failed.length} 个删除失败，30 分钟后再试（示例 ${sample}${failed.length > 5 ? ' …' : ''}），原因：${failed[0].reason}`,
    )
  }

  if (dryRun) return { deleted, bytes, planned: details.filter((d) => d.action === 'delete').length, reasons, details, inGrace, nextDueAt }

  let registry = { changed: false, reason: 'none' }
  try {
    registry = removeFromRegistry(paths, deletedIds)
  } catch (error) {
    registry = { changed: false, reason: String(error?.message ?? error) }
  }

  let cached = 0
  for (const id of deletedIds) cached += removeProjcache(paths, id, deletedDirNames.get(id) || null)

  pruneEmptyWorkspaceDirs(paths, logger, emptiedParents)
  snapshotCache.at = 0

  // 已删掉的 id 从状态表里移除；仍在归档集合里的保留它第一次出现的时间
  const deletedKeys = new Set(deletedIds.map(normalize))
  const nextSeen = {}
  for (const [key, ts] of Object.entries(seen)) {
    if (!deletedKeys.has(key)) nextSeen[key] = ts
  }
  const nextRetry = {}
  for (const [id, ts] of Object.entries(retryMap)) {
    if (Number(ts) > now) nextRetry[id] = ts
  }
  const nextRestored = {}
  for (const [key, ts] of Object.entries(restored)) {
    if (deletedKeys.has(key)) continue
    if (restoreMs > 0 && Number(ts) > 0 && now - Number(ts) < restoreMs) nextRestored[key] = Number(ts)
  }
  // 目录已删但注册表这轮没清成功：记下来，下一轮优先补清
  let nextPending = pendingLeft
  if (deletedIds.length > 0 && !registry.changed) {
    const set = new Set([...pendingLeft, ...deletedIds.map(normalize)])
    nextPending = [...set].slice(0, 500)
  }
  const labelById = new Map(targets.map((x) => [x.id, x.label]))
  const idleDeleted = deletedIds.filter((id) => String(labelById.get(id) || '').startsWith('闲置')).length
  const summary = {
    at: Date.now(),
    kind: 'auto',
    deleted,
    bytes,
    idle: idleDeleted,
    reasons: { ...reasons },
    ids: deletedIds.slice(0, 50),
    inGrace,
    nextDueAt,
  }
  let history = Array.isArray(state.history) ? state.history.slice() : []
  if (deleted > 0) {
    history.push(summary)
    history = history.slice(-20)
  }
  writeState(paths, { version: 1, seen: nextSeen, retry: nextRetry, pendingCleanup: nextPending, history, lastRun: summary, restored: nextRestored }, logger)
  const webhookPayload = { at: summary.at, deleted, bytes, reasons: summary.reasons, dryRun: false }
  if (notifyWebhookIncludeIds) webhookPayload.ids = summary.ids
  const webhook = deleted > 0 ? fireWebhook(notifyWebhook, webhookPayload, logger) : null
  logger?.info?.(
    `auto-archive-cleaner: 归档 ${ids.length} 个（宽限 ${graceHours}h）`
    + (idleEnabled ? ` + 闲置命中 ${idleIds.length} 个（${idleDays} 天）` : '，闲置关闭')
    + `，删除 ${deleted} 个（${formatSize(bytes)}，其中闲置 ${idleDeleted} 个），`
    + `跳过 白名单 ${reasons.whitelist} / 活跃 ${reasons.active} / 退避 ${reasons.backoff} / 孤儿 ${reasons.orphan} / 失败 ${reasons.failed}，`
    + (reasons.restored > 0 ? `恢复保护 ${reasons.restored}，` : '')
    + `注册表${registry.changed ? '已清理' : '未改动(' + registry.reason + ')'}，缓存 ${cached} 个`,
  )
  return { deleted, bytes, planned, reasons, details, summary, webhook, inGrace, nextDueAt }
}

export function apply(ctx, rawConfig) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const enabled = config.enabled !== false
  if (!enabled) ctx?.logger?.info?.('auto-archive-cleaner: 总开关关闭，定时清理停用（手动按钮仍可用）')
  const MAX_INTERVAL_MINUTES = 10_080 // 7 天：超过浏览器/Node 定时器 2^31-1ms 上限会被当成 1ms
  const MAX_STARTUP_SECONDS = 86_400
  let intervalMinutes = Number.isFinite(config.intervalMinutes) && config.intervalMinutes > 0
    ? config.intervalMinutes
    : 10
  if (intervalMinutes > MAX_INTERVAL_MINUTES) {
    ctx?.logger?.warn?.(`auto-archive-cleaner: intervalMinutes=${intervalMinutes} 超过上限，按 ${MAX_INTERVAL_MINUTES} 分钟处理`)
    intervalMinutes = MAX_INTERVAL_MINUTES
  }
  let startupDelaySeconds = Number.isFinite(config.startupDelaySeconds) && config.startupDelaySeconds >= 0
    ? config.startupDelaySeconds
    : 30
  if (startupDelaySeconds > MAX_STARTUP_SECONDS) {
    ctx?.logger?.warn?.(`auto-archive-cleaner: startupDelaySeconds=${startupDelaySeconds} 超过上限，按 ${MAX_STARTUP_SECONDS} 秒处理`)
    startupDelaySeconds = MAX_STARTUP_SECONDS
  }
  const graceHours = Number.isFinite(config.graceHours) && config.graceHours >= 0 ? config.graceHours : 24
  const idleDays = Number.isFinite(config.idleDays) && config.idleDays > 0 ? config.idleDays : 0
  const autoArchiveDays = Number.isFinite(config.autoArchiveDays) && config.autoArchiveDays > 0 ? Math.floor(config.autoArchiveDays) : 0
  const idleIncludeActive = config.idleIncludeActive === true
  const keepRecent = Number.isFinite(config.keepRecent) && config.keepRecent > 0 ? Math.floor(config.keepRecent) : 0
  const protect = config.protect && typeof config.protect === 'object' ? config.protect : null
  const trashDays = Number.isFinite(config.trashDays) && config.trashDays > 0 ? Math.floor(config.trashDays) : 0
  // 允许小数 MB（Math.floor 会把 0.3 变成 0，等于静默关闭容量上限）
  const maxTotalMB = Number.isFinite(config.maxTotalMB) && config.maxTotalMB > 0 ? Number(config.maxTotalMB) : 0
  const maxTotalGB = Number.isFinite(config.maxTotalGB) && config.maxTotalGB > 0 ? Number(config.maxTotalGB) : 0
  const minFreeGB = Number.isFinite(config.minFreeGB) && config.minFreeGB > 0 ? Number(config.minFreeGB) : 0
  const runHoursStart = Number.isInteger(config.runHoursStart) ? Math.min(23, Math.max(-1, config.runHoursStart)) : -1
  const runHoursEnd = Number.isInteger(config.runHoursEnd) ? Math.min(23, Math.max(-1, config.runHoursEnd)) : -1
  const maxDeletesPerRun = Number.isFinite(config.maxDeletesPerRun) && config.maxDeletesPerRun >= 0
    ? Math.floor(config.maxDeletesPerRun)
    : 50
  const dryRun = config.dryRun === true
  // 删除前双保险：N 分钟内有写入的会话本轮跳过；0 表示关闭
  const protectActiveMinutes = Number.isFinite(config.protectActiveMinutes) && config.protectActiveMinutes >= 0
    ? Math.min(1440, Math.floor(config.protectActiveMinutes))
    : 5
  const restoreProtectHours = Number.isFinite(config.restoreProtectHours) && config.restoreProtectHours >= 0
    ? Math.min(87600, Number(config.restoreProtectHours))
    : 24
  // 可选：每轮有删除时推一个 JSON 摘要到这个地址
  const notifyWebhook = typeof config.notifyWebhook === 'string' && /^https?:\/\//i.test(config.notifyWebhook.trim())
    ? config.notifyWebhook.trim()
    : ''
  const notifyWebhookIncludeIds = config.notifyWebhookIncludeIds === true
  const logger = ctx?.logger ?? console
  const paths = resolvePaths(config)

  const idleEnabled = idleDays > 0 && idleIncludeActive
  if (idleDays > 0 && !idleIncludeActive) {
    logger?.warn?.('auto-archive-cleaner: idleDays 已设置但 idleIncludeActive 未开启，闲置删除不生效')
  }
  logger?.info?.(
    `auto-archive-cleaner: 数据目录 ${paths.home}，归档宽限 ${graceHours}h，`
    + `闲置删除 ${idleEnabled ? `${idleDays} 天（仅未归档）` : '关闭'}`,
  )

  // ---------- 设置面板用的本地 JSON API ----------
  const effectiveConfig = {
    enabled,
    intervalMinutes,
    startupDelaySeconds,
    graceHours,
    idleDays,
    autoArchiveDays,
    idleIncludeActive,
    keepRecent,
    trashDays,
    maxTotalMB,
    maxTotalGB,
    minFreeGB,
    runHoursStart,
    runHoursEnd,
    maxDeletesPerRun,
    dryRun,
    protectActiveMinutes,
    restoreProtectHours,
    notifyWebhook,
    notifyWebhookIncludeIds,
    protect: protect && typeof protect === 'object'
      ? {
          ids: Array.isArray(protect.ids) ? protect.ids : [],
          titles: Array.isArray(protect.titles) ? protect.titles : [],
          workspaces: Array.isArray(protect.workspaces) ? protect.workspaces : [],
        }
      : { ids: [], titles: [], workspaces: [] },
  }
  const protectionErrors = compileProtection(protect).errors
  const sendJson = (res, status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(payload))
  }
  const readBody = async (req) => {
    const chunks = []
    let total = 0
    for await (const chunk of req) {
      total += chunk.length
      if (total > 1_048_576) {
        const error = new Error('请求体过大（上限 1 MB）')
        error.status = 413
        throw error
      }
      chunks.push(chunk)
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    if (!raw) return {}
    try { return JSON.parse(raw) } catch {
      const error = new Error('请求体不是合法的 JSON')
      error.status = 400
      throw error
    }
  }
  let webServer
  try { webServer = ctx?.webServer ?? (typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined) } catch { webServer = undefined }
  // 准入校验交给宿主：DSH 0.3 的 WebServer 在调用 handler 之前按路由的 auth 规则完成认证
  // （默认 required，要求存活的已登录 Peer；未认证请求由宿主直接拒绝，不会进到这里）。
  // 插件不再读 connection 服务，也不自行做回环地址兜底——那会在新宿主上变成绕过鉴权的旁路。
  if (webServer && typeof webServer.register === 'function') {
    const registerRoutes = () => {
      const handler = async (req, res) => {
        try {
          const action = String(req.url ?? '').split('?')[0].replace(/\/+$/, '').split('/').pop()
          if (req.method === 'POST') {
            const type = String(req.headers['content-type'] || '')
            if (!type.includes('application/json')) {
              sendJson(res, 415, { ok: false, error: 'content-type 必须是 application/json' })
              return
            }
          }
          if (req.method === 'GET' && action === 'state') {
            let lastSummary = null
            try {
              const st = readState(paths)
              if (st.lastRun && typeof st.lastRun === 'object') lastSummary = st.lastRun
              else if (Array.isArray(st.history) && st.history.length > 0) {
                const auto = st.history.filter((x) => !x || x.kind !== 'manual')
                lastSummary = auto.length > 0 ? auto[auto.length - 1] : null
              }
            } catch {}
            sendJson(res, 200, { ok: true, config: effectiveConfig, home: paths.home, lastSummary, configErrors: protectionErrors })
            return
          }
          if (req.method === 'POST' && (action === 'run' || action === 'preview')) {
            const lines = []
            const capture = { info: (m) => lines.push(m), warn: (m) => lines.push(m) }
            const release = acquireLock(paths, capture)
            if (!release) {
              sendJson(res, 409, { ok: false, error: '另一个实例正在清理，稍后再试' })
              return
            }
            let result
            try {
              result = cleanup(capture, {
                graceHours, dryRun: action === 'preview',
                idleDays, idleIncludeActive, maxDeletesPerRun, keepRecent, protect, trashDays, maxTotalMB, maxTotalGB, minFreeGB, autoArchiveDays,
                protectActiveMinutes, restoreProtectHours, notifyWebhook, notifyWebhookIncludeIds,
              }, paths)
            } finally {
              release()
            }
            if (result?.webhook) { try { await result.webhook } catch {} }
            if (lines.length === 0) lines.push('本轮没有需要清理的会话')
            const plannedDetails = Array.isArray(result?.details) ? result.details.filter((d) => d.action === 'delete') : []
            const plannedCount = plannedDetails.length
            sendJson(res, 200, {
              ok: true,
              logs: lines,
              dryRun: action === 'preview',
              deleted: result?.deleted ?? 0,
              planned: {
                count: plannedCount,
                bytes: plannedDetails.reduce((sum, d) => sum + (Number(d.size) || 0), 0),
                toTrash: trashDays > 0,
              },
              bytes: result?.bytes ?? 0,
              details: Array.isArray(result?.details) ? result.details : [],
              reasons: result?.reasons ?? {},
              inGrace: Number.isFinite(result?.inGrace) ? result.inGrace : (result?.summary?.inGrace ?? 0),
              nextDueAt: result?.nextDueAt ?? result?.summary?.nextDueAt ?? null,
            })
            return
          }
          if (req.method === 'POST' && action === 'notify-test') {
            if (!notifyWebhook) {
              sendJson(res, 400, { ok: false, error: '还没配置 notifyWebhook' })
              return
            }
            let status = 0
            let timer = null
            try {
              const controller = typeof AbortController === 'function' ? new AbortController() : null
              timer = controller ? setTimeout(() => controller.abort(), 5000) : null
              const res2 = await fetch(notifyWebhook, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ test: true, at: Date.now(), plugin: 'dsh-auto-archive-cleaner' }),
                ...(controller ? { signal: controller.signal } : {}),
              })
              status = res2.status
            } catch (error) {
              sendJson(res, 502, { ok: false, error: String(error?.message ?? error) })
              return
            } finally {
              if (timer) clearTimeout(timer)
            }
            sendJson(res, 200, { ok: true, status })
            return
          }
          if (req.method === 'POST' && action === 'config') {
            const raw = await readBody(req)
            const checked = validateConfigPatch(raw, effectiveConfig)
            if (!checked.ok) {
              sendJson(res, 400, { ok: false, error: checked.error, errors: checked.errors || [checked.error] })
              return
            }
            const patch = checked.patch
            const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
            const entry = ctx?.fiber?.entry
            if (!editor || entry === undefined) {
              sendJson(res, 400, { ok: false, error: '当前 profile 不支持从界面保存配置，请改插件配置文件' })
              return
            }
            await editor.edit(entry, (current) => ({ ...(current && typeof current === 'object' && !Array.isArray(current) ? current : {}), ...patch }))
            sendJson(res, 200, { ok: true })
            return
          }
          if (req.method === 'GET' && action === 'history') {
            let history = []
            try { history = readState(paths).history || [] } catch {}
            sendJson(res, 200, { ok: true, history })
            return
          }
          if (req.method === 'GET' && action === 'candidates') {
            let archivedSet = new Set()
            try {
              const { json } = readRegistry(paths)
              const list = Array.isArray(json?.global?.archivedSessionIds) ? json.global.archivedSessionIds : []
              archivedSet = new Set(list.map(normalize))
            } catch {}
            const nowTs = Date.now()
            const items = cachedSnapshot(paths).map((item) => ({
              id: item.id,
              workspace: dirname(item.dir).split(/[\\/]/).pop(),
              ageDays: Math.max(0, Math.floor((nowTs - item.mtime) / 86_400_000)),
              size: item.size,
              archived: archivedSet.has(item.id),
            }))
            items.sort((a, b) => b.ageDays - a.ageDays)
            sendJson(res, 200, { ok: true, items: items.slice(0, 100) })
            return
          }
          if (req.method === 'POST' && action === 'delete') {
            const body = await readBody(req)
            const ids = Array.isArray(body && body.ids) ? body.ids.filter((x) => typeof x === 'string') : []
            if (ids.length === 0) {
              sendJson(res, 400, { ok: false, error: '没有选中任何会话' })
              return
            }
            const release = acquireLock(paths, logger)
            if (!release) {
              sendJson(res, 409, { ok: false, error: '另一个实例正在清理，稍后再试' })
              return
            }
            let result
            try { result = manualDelete(paths, ids, { trashDays, protectActiveMinutes }, logger) } finally { release() }
            const manualLogs = [`手动删除 ${result.deleted} 个，${formatSize(result.bytes)}`]
            if (result.skipped > 0) manualLogs.push(`${result.skipped} 个最近有写入，已跳过`)
            if (result.skippedCurrent > 0) manualLogs.push(`${result.skippedCurrent} 个是当前正在使用的会话，已跳过`)
            if (result.orphan > 0) manualLogs.push(`${result.orphan} 个目录没有会话日志，已跳过`)
            if (result.failed.length > 0) manualLogs.push(`${result.failed.length} 个删除失败`)
            if (result.registry && result.registry.changed) manualLogs.push('注册表已同步清理')
            if (result.partial) manualLogs.push('部分会话已删除，但注册表/状态没写成功，已记录待补清；请稍后重试')
            // 请求本身已处理（可能部分成功）；部分失败用 HTTP 200 + ok:false/partial:true 明确告知面板，
            // 5xx 代表整个请求没有完成，容易让面板误以为一条都没删而重复提交。
            sendJson(res, 200, {
              ok: result.ok,
              partial: result.partial,
              deleted: result.deleted,
              skipped: result.skipped || 0,
              skippedCurrent: result.skippedCurrent || 0,
              orphan: result.orphan || 0,
              failed: result.failed || [],
              ghostsRemoved: result.ghostsRemoved || 0,
              bytes: result.bytes,
              cached: result.cached || 0,
              registry: result.registry,
              pendingCleanup: result.pendingCleanup || 0,
              warnings: result.warnings || [],
              logs: manualLogs,
              error: result.partial ? '部分会话已删除，但注册表或状态文件没写成功，已记录待补清' : undefined,
            })
            return
          }
          if (req.method === 'GET' && action === 'doctor') {
            sendJson(res, 200, { ok: true, report: doctorScan(paths) })
            return
          }
          if (req.method === 'POST' && action === 'fix') {
            const release = acquireLock(paths, logger)
            if (!release) {
              sendJson(res, 409, { ok: false, error: '另一个实例正在清理，稍后再试' })
              return
            }
            let result
            try { result = doctorFix(paths, logger) } finally { release() }
            sendJson(res, 200, { ok: true, result })
            return
          }
          if (req.method === 'GET' && action === 'stats') {
            const snap = cachedSnapshot(paths)
            let totalBytes = 0
            let oldest = 0
            let newest = 0
            const sessions = snap.length
            for (const item of snap) {
              totalBytes += item.size
              if (!oldest || item.mtime < oldest) oldest = item.mtime
              if (item.mtime > newest) newest = item.mtime
            }
            let archived = 0
            try {
              const { json } = readRegistry(paths)
              archived = Array.isArray(json?.global?.archivedSessionIds) ? json.global.archivedSessionIds.length : 0
            } catch {}
            let freeBytes = null
            try {
              const st = statfsSync(paths.sessions)
              freeBytes = Number(st.bavail) * Number(st.bsize)
            } catch {}
            let trashItems = 0
            let trashBytes = 0
            let invalidTrashItems = 0
            try {
              for (const entry of listTrashEntries(paths.trash)) {
                trashItems += 1
                if (!entry.valid) invalidTrashItems += 1
                trashBytes += dirSizeDeep(entry.dir)
              }
            } catch {}
            sendJson(res, 200, {
              ok: true, sessions, archived, totalBytes, oldest, newest, freeBytes, trashItems, trashBytes, invalidTrashItems,
            })
            return
          }
          if (req.method === 'GET' && action === 'trash') {
            const items = []
            let legacy = 0
            let totalBytes = 0
            for (const entry of listTrashEntries(paths.trash)) {
              try {
                const movedAt = Number.isFinite(entry.at) && entry.at > 0 ? entry.at : statSync(entry.dir).mtimeMs
                let ageDays = 0
                try { ageDays = Math.max(0, Math.floor((Date.now() - movedAt) / 86_400_000)) } catch {}
                const size = dirSizeDeep(entry.dir)
                totalBytes += size
                if (!entry.valid) {
                  items.push({ name: entry.name, id: '(损坏)', workspace: '无法识别', ageDays, at: movedAt, size, legacy: false, valid: false, reason: entry.reason })
                  continue
                }
                if (entry.legacy) legacy += 1
                items.push({ name: entry.name, id: entry.id, workspace: entry.workspace, ageDays, at: movedAt, size, legacy: entry.legacy, valid: true })
              } catch {}
            }
            items.sort((a, b) => (b.legacy === a.legacy ? String(b.name).localeCompare(String(a.name)) : (a.legacy ? -1 : 1)))
            sendJson(res, 200, { ok: true, items, totalItems: items.length, legacy, totalBytes })
            return
          }
          if (req.method === 'POST' && action === 'trash-purge') {
            const body = await readBody(req)
            const lines = []
            const capture = { info: (m) => lines.push(m), warn: (m) => lines.push(m) }
            const release = acquireLock(paths, capture)
            if (!release) {
              sendJson(res, 409, { ok: false, error: '另一个实例正在清理，稍后再试' })
              return
            }
            let result
            try { result = emptyTrash(paths, body, capture) } finally { release() }
            snapshotCache.at = 0
            if (result.error && lines.length === 0) lines.push(result.error)
            sendJson(res, result.ok ? 200 : (result.failed && result.failed.length > 0 ? 500 : 400), {
              ok: result.ok, removed: result.removed || 0, bytes: result.bytes || 0, failed: result.failed || [], logs: lines,
              error: result.error,
            })
            return
          }
          if (req.method === 'POST' && action === 'restore') {
            const body = await readBody(req)
            const release = acquireLock(paths, logger)
            if (!release) {
              sendJson(res, 409, { ok: false, error: '另一个实例正在清理，稍后再试' })
              return
            }
            let result
            try { result = restoreFromTrash(paths, String(body && body.name || ''), restoreProtectHours) } finally { release() }
            sendJson(res, result.ok ? 200 : 400, result)
            return
          }
          sendJson(res, 404, { ok: false, error: 'unknown endpoint' })
        } catch (error) {
          sendJson(res, Number.isInteger(error?.status) ? error.status : 500, { ok: false, error: String(error?.message ?? error) })
        }
      }
      return webServer.register({ kind: 'prefix', path: '/auto-archive-cleaner', auth: 'required', handler })
    }
    if (typeof ctx.effect === 'function') ctx.effect(registerRoutes, 'auto-archive-cleaner: settings api')
    else registerRoutes()
  }

  let disposed = false
  let timer

  let lastWindowLogHour = -1
  const run = () => {
    if (disposed) return
    if (!enabled) return
    const hour = new Date().getHours()
    if (!inRunWindow(runHoursStart, runHoursEnd, hour)) {
      if (lastWindowLogHour !== hour) {
        lastWindowLogHour = hour
        logger?.info?.(`auto-archive-cleaner: 当前 ${hour} 点不在执行窗口 ${runHoursStart}-${runHoursEnd}，本轮跳过`)
      }
      return
    }
    let release = null
    try {
      release = acquireLock(paths, logger)
      if (!release) return
      cleanup(logger, { graceHours, dryRun, idleDays, idleIncludeActive, maxDeletesPerRun, keepRecent, protect, trashDays, maxTotalMB, maxTotalGB, minFreeGB, autoArchiveDays, protectActiveMinutes, restoreProtectHours, notifyWebhook, notifyWebhookIncludeIds }, paths)
    } catch (error) {
      logger?.warn?.(`auto-archive-cleaner: ${error?.message ?? error}`)
    } finally {
      if (release) release()
    }
  }

  const boot = setTimeout(() => {
    run()
    timer = setInterval(run, intervalMinutes * 60_000)
    timer.unref?.()
  }, startupDelaySeconds * 1000)
  boot.unref?.()

  ctx?.effect?.(() => () => {
    disposed = true
    clearTimeout(boot)
    if (timer) clearInterval(timer)
  }, 'auto-archive-cleaner: timer')
}

export const __test = { moveToTrash, restoreFromTrash, parseTrashName, purgeTrash, emptyTrash, describeTrashEntry, listTrashEntries, validateConfigPatch, encodeWorkspaceDir, inRunWindow, doctorScan, manualDelete }

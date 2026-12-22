import { rmSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { normalize, currentSessionIds } from './util.js'
import { removeFromRegistry, readState, writeState } from './store.js'
import { scanSessions, findSessionLog, sessionLogMtime, dirSize, removeProjcache, pruneEmptyWorkspaceDirs, invalidateSnapshot } from './sessions.js'
import { moveToTrash } from './trash.js'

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
  invalidateSnapshot()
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

export { manualDelete }

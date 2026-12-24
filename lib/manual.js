import { rmSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { normalize, liveSessionIds } from './util.js'
import { readState, updateState, createRegistryClient } from './store.js'
import { scanSessions, findSessionLog, sessionLogMtime, dirSize, removeProjcache, pruneEmptyWorkspaceDirs, invalidateSnapshot } from './sessions.js'
import { moveToTrash } from './trash.js'

async function manualDelete(paths, ids, options, logger, deps = {}) {
  const { trashDays: manualTrashDays = 0, protectActiveMinutes: manualProtectMinutes = 5 } = options || {}
  const ctx = deps.ctx
  const registry = deps.registry || createRegistryClient(ctx, logger)
  const emptyResult = {
    ok: false, partial: false, warnings: [], deleted: 0, bytes: 0, skipped: 0, skippedCurrent: 0, orphan: 0,
    failed: [], cached: 0, registry: { changed: false, reason: 'none' }, ghostsRemoved: 0, pendingCleanup: 0,
    deletedIds: [], ghostIds: [],
  }
  // 手动清理同样不能绕过宿主服务直接删文件：否则注册表会留下无法自动修复的悬空引用。
  if (typeof registry.available === 'function' && !registry.available()) {
    return { ...emptyResult, unavailable: true, error: 'workspaceRegistry 服务不可用，未删除任何会话，请稍后重试' }
  }
  const dirs = scanSessions(paths)
  if (dirs.complete === false) {
    const error = `会话目录扫描不完整，未删除任何会话：${(dirs.errors || [])[0] || '部分目录不可读'}`
    logger?.warn?.(`auto-archive-cleaner: ${error}`)
    return { ...emptyResult, blocked: true, scanErrors: dirs.errors || [], error }
  }
  const currentIds = liveSessionIds(ctx)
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
    // 当前会话永不动：环境变量或宿主 Session Store 里仍然存活的都算。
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
  let registryResult = { changed: false, ok: true, reason: 'none' }
  if (registryIds.length > 0) {
    try {
      registryResult = await registry.remove(registryIds, deletedDirNames)
    } catch (error) {
      registryResult = { changed: false, ok: false, reason: String(error?.message ?? error) }
    }
  }
  let cached = 0
  for (const id of deletedIds) {
    cached += removeProjcache(paths, id, deletedDirNames.get(id) || null)
  }
  // ghostsRemoved 只能统计注册表里真实存在、这轮确实被移除的幽灵引用；目录已不在但注册表本来
  // 也没有该条目时，不夸大成「清理了幽灵」。旧注入对象没有 removedKeys 时按 changed 回退。
  const removedKeys = new Set(
    Array.isArray(registryResult.removedKeys)
      ? registryResult.removedKeys
      : (registryResult.ok === true && registryResult.changed === true ? ghostIds : []),
  )
  const ghostsActuallyRemoved = ghostIds.filter((id) => removedKeys.has(id))
  pruneEmptyWorkspaceDirs(paths, logger, emptied)
  invalidateSnapshot()
  const needsPending = registryIds.length > 0 && registryResult.ok !== true
  let pendingSaved = true
  let pendingCount = 0
  try {
    if (deleted > 0 || ghostsActuallyRemoved.length > 0 || needsPending) {
      const keys = new Set(registryIds.map(normalize))
      const res = await updateState(paths, (st) => {
        const seen = { ...st.seen }
        const retry = { ...st.retry }
        const restored = { ...st.restored }
        for (const key of keys) { delete seen[key]; delete retry[key]; delete restored[key] }
        let pending = st.pendingCleanup.filter((id) => !keys.has(normalize(id)))
        // 目录已删/幽灵条目已处理但注册表没写成功：留下 pending，下一轮/下一次手动操作补清。
        if (needsPending) pending = [...new Set([...pending, ...registryIds.map(normalize)])].slice(0, 500)
        const history = Array.isArray(st.history) ? st.history.slice() : []
        if (deleted > 0 || ghostsActuallyRemoved.length > 0) {
          history.push({ at: Date.now(), kind: 'manual', deleted, bytes, idle: 0, manual: true, reasons: { manual: deleted }, ids: deletedIds.slice(0, 50), ghosts: ghostsActuallyRemoved.length })
        }
        return { ...st, seen, retry, pendingCleanup: pending, history: history.slice(-20), restored }
      }, logger)
      pendingSaved = Boolean(res?.ok)
      pendingCount = res?.value?.pendingCleanup?.length ?? 0
    } else {
      pendingCount = readState(paths).pendingCleanup.length
    }
  } catch {
    pendingSaved = false
  }
  // 注册表失败、状态文件失败都不能报告完全成功：否则界面会以为清理闭环已经结束。
  const warnings = []
  if (needsPending) {
    warnings.push('文件已处理，但 workspaceRegistry 清理未完成，已记入待补清下一轮重试')
    if (!pendingSaved) warnings.push('待补清记录保存失败，请检查数据目录权限；下一轮会自动重试清理注册表')
  } else if (!pendingSaved) {
    warnings.push('文件已处理，但状态文件写入失败，建议检查数据目录权限')
  }
  const ok = !needsPending && pendingSaved
  const partial = !ok
  return {
    ok,
    partial,
    warnings,
    deleted, bytes, skipped, skippedCurrent, orphan, failed, cached, registry: registryResult,
    deletedIds: deletedIds.slice(), ghostIds: ghostIds.slice(),
    ghostsRemoved: ghostsActuallyRemoved.length,
    pendingCleanup: pendingCount,
    ...(needsPending ? { error: `workspaceRegistry 清理未完成：${registryResult.reason || '服务失败'}` } : {}),
  }
}

export { manualDelete }

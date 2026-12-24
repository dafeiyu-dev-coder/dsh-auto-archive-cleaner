import { rmSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { normalize, liveSessionIds } from './util.js'
import { readState, updateState, createRegistryClient } from './store.js'
import { scanSessions, findSessionLog, sessionLogMtime, dirSize, removeProjcache, pruneEmptyWorkspaceDirs, invalidateSnapshot } from './sessions.js'
import { moveToTrash } from './trash.js'

const ABORT_REASON = '运行锁已失效，操作已中止'

function isLeaseLost(error) {
  return Boolean(error && typeof error === 'object')
    && (error.lockLost === true || error.code === 'LOCK_LOST' || error.name === 'LockLostError')
}

function tagLeaseLost(error) {
  if (error && typeof error === 'object') {
    try { error.lockLost = true } catch {}
    try {
      if (error.code === undefined) error.code = 'LOCK_LOST'
      if (!error.name || error.name === 'Error') error.name = 'LockLostError'
    } catch {}
    return error
  }
  const wrapped = new Error(ABORT_REASON)
  wrapped.name = 'LockLostError'
  wrapped.code = 'LOCK_LOST'
  wrapped.lockLost = true
  return wrapped
}

function leaseGuardFor(lease) {
  if (!lease || typeof lease.assertHeld !== 'function') return null
  return () => {
    try { lease.assertHeld() } catch (error) { throw tagLeaseLost(error) }
  }
}

async function manualDelete(paths, ids, options, logger, deps = {}) {
  const { trashDays: manualTrashDays = 0, protectActiveMinutes: manualProtectMinutes = 5 } = options || {}
  const ctx = deps.ctx
  const lease = deps.lease || null
  const guard = leaseGuardFor(lease)
  const leaseLostNow = () => {
    if (!guard) return false
    try { guard(); return false } catch { return true }
  }
  const registry = deps.registry || createRegistryClient(ctx, logger, { lease })
  const emptyResult = {
    ok: false, partial: false, warnings: [], deleted: 0, bytes: 0, skipped: 0, skippedCurrent: 0, orphan: 0,
    failed: [], cached: 0, registry: { changed: false, reason: 'none' }, ghostsRemoved: 0, pendingCleanup: 0,
    deletedIds: [], ghostIds: [], ghostIdsRemoved: [], ghostIdsPending: [],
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
  let cached = 0
  let registryIds = []
  let registryAttempted = false
  let registryResult = { changed: false, ok: true, reason: 'none' }
  let removedKeys = new Set()
  let ghostsActuallyRemoved = []
  let sideEffects = false

  // 运行锁失效：立刻停止后续破坏性动作；已完成的删除/注册表变化如实汇报，尚未处理的勾选目标不记 pending。
  const finishAborted = async () => {
    const touched = [...new Set([...deletedIds, ...ghostIds].map(normalize))]
    // 注册表已尝试清理：本轮所有 registryIds 都可能是「文件已删但注册表未清干净」；否则只记已实际删除的。
    const pendingKeys = [...new Set((registryAttempted ? [...deletedIds, ...ghostIds] : [...deletedIds]).map(normalize))]
    let pendingSaved = false
    let pendingCount = 0
    try {
      const res = await updateState(paths, (st) => {
        const seen = { ...(st.seen || {}) }
        const retry = { ...(st.retry || {}) }
        const restored = { ...(st.restored || {}) }
        for (const key of touched) { delete seen[key]; delete retry[key]; delete restored[key] }
        const base = Array.isArray(st.pendingCleanup) ? st.pendingCleanup : []
        const pending = pendingKeys.length > 0 ? [...new Set([...base, ...pendingKeys])] : base.slice()
        const history = Array.isArray(st.history) ? st.history.slice() : []
        if (deleted > 0 || ghostsActuallyRemoved.length > 0) {
          history.push({ at: Date.now(), kind: 'manual', deleted, bytes, idle: 0, manual: true, toTrash: manualTrashDays > 0, reasons: { manual: deleted }, ids: deletedIds.slice(0, 50), ghosts: ghostsActuallyRemoved.length })
        }
        return { ...st, seen, retry, pendingCleanup: pending, history: history.slice(-20), restored }
      }, logger)
      pendingSaved = Boolean(res?.ok)
      pendingCount = res?.value?.pendingCleanup?.length ?? 0
    } catch {
      pendingSaved = false
    }
    const ghostsPending = pendingKeys.length > 0 ? ghostIds.filter((id) => !removedKeys.has(normalize(id))) : []
    logger?.warn?.(`auto-archive-cleaner: ${ABORT_REASON}，手动清理已中止（已删除 ${deleted} 个，待补清 ${pendingKeys.length} 个）`)
    return {
      ok: false, partial: Boolean(sideEffects || deleted > 0 || ghostsActuallyRemoved.length > 0),
      aborted: true, abortedReason: ABORT_REASON, error: ABORT_REASON,
      warnings: [ABORT_REASON],
      deleted, bytes, skipped, skippedCurrent, orphan, failed, cached, registry: registryResult,
      deletedIds: deletedIds.slice(), ghostIds: ghostIds.slice(),
      ghostIdsRemoved: ghostsActuallyRemoved.slice(), ghostIdsPending: ghostsPending,
      ghostsRemoved: ghostsActuallyRemoved.length, pendingCleanup: pendingCount, stateSaved: pendingSaved,
    }
  }

  if (leaseLostNow()) return await finishAborted()
  for (const raw of ids) {
    // 每个目标动手前确认运行锁仍然有效。
    if (leaseLostNow()) return await finishAborted()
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
      sideEffects = true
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
  registryIds = [...deletedIds, ...ghostIds]
  if (registryIds.length > 0) {
    // 注册表写入前：锁已失效则不触碰注册表，只把已删会话记入待补清。
    if (leaseLostNow()) return await finishAborted()
    registryAttempted = true
    try {
      const res = await registry.remove(registryIds, deletedDirNames)
      registryResult = res && typeof res === 'object' ? res : { changed: false, ok: false, reason: 'workspaceRegistry 返回了无效结果' }
      if (registryResult.changed) sideEffects = true
    } catch (error) {
      if (isLeaseLost(error)) {
        registryResult = { changed: false, ok: false, reason: ABORT_REASON, aborted: true }
        return await finishAborted()
      }
      registryResult = { changed: false, ok: false, reason: String(error?.message ?? error) }
    }
  }
  // ghostsRemoved 只能统计注册表里真实存在、这轮确实被移除的幽灵引用；目录已不在但注册表本来
  // 也没有该条目时，不夸大成「清理了幽灵」。旧注入对象没有 removedKeys 时按 changed 回退。
  removedKeys = new Set(
    Array.isArray(registryResult.removedKeys)
      ? registryResult.removedKeys.map(normalize)
      : (registryResult.ok === true && registryResult.changed === true ? ghostIds : []),
  )
  ghostsActuallyRemoved = ghostIds.filter((id) => removedKeys.has(id))
  for (const id of deletedIds) {
    if (leaseLostNow()) return await finishAborted()
    cached += removeProjcache(paths, id, deletedDirNames.get(id) || null)
  }
  if (leaseLostNow()) return await finishAborted()
  pruneEmptyWorkspaceDirs(paths, logger, emptied)
  invalidateSnapshot()
  const needsPending = registryIds.length > 0 && registryResult.ok !== true
  let pendingSaved = true
  let pendingCount = 0
  let leaseLostAtState = false
  try {
    if (deleted > 0 || ghostsActuallyRemoved.length > 0 || needsPending) {
      const keys = new Set(registryIds.map(normalize))
      const res = await updateState(paths, (st) => {
        const seen = { ...st.seen }
        const retry = { ...st.retry }
        const restored = { ...st.restored }
        for (const key of keys) { delete seen[key]; delete retry[key]; delete restored[key] }
        let pending = st.pendingCleanup.filter((id) => !keys.has(normalize(id)))
        // 目录已删/幽灵条目已处理但注册表没写成功：留下 pending，下一轮/下一次手动操作补清（不截断）。
        if (needsPending) pending = [...new Set([...pending, ...registryIds.map(normalize)])]
        const history = Array.isArray(st.history) ? st.history.slice() : []
        if (deleted > 0 || ghostsActuallyRemoved.length > 0) {
          history.push({ at: Date.now(), kind: 'manual', deleted, bytes, idle: 0, manual: true, toTrash: manualTrashDays > 0, reasons: { manual: deleted }, ids: deletedIds.slice(0, 50), ghosts: ghostsActuallyRemoved.length })
        }
        return { ...st, seen, retry, pendingCleanup: pending, history: history.slice(-20), restored }
      }, logger, guard)
      pendingSaved = Boolean(res?.ok)
      pendingCount = res?.value?.pendingCleanup?.length ?? 0
    } else {
      pendingCount = readState(paths).pendingCleanup.length
    }
  } catch (error) {
    if (isLeaseLost(error)) {
      leaseLostAtState = true
      // 状态未写入：回到中止路径，尽力把 pending 补记下来。
      const aborted = await finishAborted()
      return aborted
    }
    pendingSaved = false
  }
  // 注册表失败、删除失败、状态文件失败都不能报告完全成功：否则界面会以为清理闭环已经结束。
  const warnings = []
  if (failed.length > 0) warnings.push(`有 ${failed.length} 个会话删除失败`)
  if (needsPending) {
    warnings.push('文件已处理，但 workspaceRegistry 清理未完成，已记入待补清下一轮重试')
    if (!pendingSaved) warnings.push('待补清记录保存失败，请检查数据目录权限；下一轮会自动重试清理注册表')
  } else if (!pendingSaved) {
    warnings.push('文件已处理，但状态文件写入失败，建议检查数据目录权限')
  }
  const ok = !needsPending && pendingSaved && failed.length === 0
  const partial = !ok && (deleted > 0 || ghostsActuallyRemoved.length > 0)
  let error
  if (needsPending) error = `workspaceRegistry 清理未完成：${registryResult.reason || '服务失败'}`
  else if (failed.length > 0) error = `有 ${failed.length} 个会话删除失败`
  else if (!pendingSaved) error = leaseLostAtState ? ABORT_REASON : '状态文件写入失败，清理结果未能完整保存'
  return {
    ok,
    partial,
    warnings,
    deleted, bytes, skipped, skippedCurrent, orphan, failed, cached, registry: registryResult,
    deletedIds: deletedIds.slice(), ghostIds: ghostIds.slice(),
    ghostIdsRemoved: ghostsActuallyRemoved.slice(),
    ghostIdsPending: needsPending ? ghostIds.filter((id) => !removedKeys.has(id)) : [],
    ghostsRemoved: ghostsActuallyRemoved.length,
    pendingCleanup: pendingCount,
    ...(error ? { error } : {}),
    ...(leaseLostAtState ? { aborted: true, abortedReason: ABORT_REASON } : {}),
  }
}

export { manualDelete }

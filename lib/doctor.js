import { existsSync, readdirSync, rmdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { normalize } from './util.js'
import { readRegistry, createRegistryClient, isLeaseLost } from './store.js'
import { scanSessions, invalidateSnapshot } from './sessions.js'
import { inspectLegacyLock, removeLegacyLock } from './lock.js'
import { listTrashEntries } from './trash.js'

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
  const legacyLock = inspectLegacyLock(paths)
  const staleLock = legacyLock.present === true && legacyLock.stale === true
  return {
    orphanCache,
    ghostIds: [...new Set(ghostIds)],
    emptyWorkspaces,
    legacyTrash,
    staleLock,
    lockActive: legacyLock.active === true,
    legacyLock: { present: legacyLock.present === true, reason: legacyLock.reason || '' },
    scanComplete: dirs.complete !== false,
    scanErrors: dirs.errors || [],
  }
}

/**
 * 修复体检发现的问题（只做可逆/安全的部分）。
 * fsOps 仅用于测试注入 readdirSync/rmdirSync；省略时使用真实 fs。
 */
async function doctorFix(paths, logger, fsOps, deps = {}) {
  const ops = fsOps || {}
  const readDir = ops.readdirSync || readdirSync
  const removeEmptyDir = ops.rmdirSync || rmdirSync
  const report = doctorScan(paths)
  const registry = deps.registry || createRegistryClient(deps.ctx, logger, { lease: deps.lease ?? null })
  const warnings = []
  const assertHeld = () => {
    if (deps.lease && typeof deps.lease.assertHeld === 'function') deps.lease.assertHeld()
  }
  const abortedResult = (base = {}) => {
    const note = '运行锁已失效，体检修复已安全中止'
    return {
      ok: false, aborted: true, leaseLost: true, errors: [note], warnings: [note], ...base,
    }
  }
  let registryUnavailable = false
  let cacheRemoved = 0
  if (!report.scanComplete) {
    const note = `会话目录扫描不完整，已暂停体检修复：${report.scanErrors[0] || '部分目录不可读'}`
    return {
      ok: false, blocked: true, errors: [note], warnings: [note], registryUnavailable: false,
      remainingGhosts: report.ghostIds.length, cacheRemoved: 0, ghostsRemoved: 0, dirsRemoved: 0,
      lockRemoved: false, legacyTrash: report.legacyTrash, scanComplete: false,
    }
  }
  // 体检与修复之间目录可能变化：清理投影缓存/幽灵条目之前再做一次完整扫描，扫描失败或目标又出现就放弃。
  const fresh = scanSessions(paths)
  if (fresh.complete === false) {
    const note = `会话目录扫描不完整，已暂停体检修复：${(fresh.errors || [])[0] || '部分目录不可读'}`
    return {
      ok: false, blocked: true, errors: [note], warnings: [note], registryUnavailable: false,
      remainingGhosts: report.ghostIds.length, cacheRemoved: 0, ghostsRemoved: 0, dirsRemoved: 0,
      lockRemoved: false, legacyTrash: report.legacyTrash, scanComplete: false,
    }
  }
  const freshIds = new Set(fresh.keys())
  for (const item of report.orphanCache) {
    try { assertHeld() } catch { return abortedResult({ cacheRemoved, ghostsRemoved: 0, dirsRemoved: 0, lockRemoved: false, legacyTrash: report.legacyTrash }) }
    try {
      // 文件可能对应刚出现的新会话；只有再次完整确认没有该会话才删除。
      if (freshIds.has(normalize(item.file.slice(0, -5)))) continue
      rmSync(join(paths.projcache, item.file), { force: true })
      if (!existsSync(join(paths.projcache, item.file))) cacheRemoved += 1
    } catch {}
  }
  let ghostsRemoved = 0
  const ghostIdsNow = report.ghostIds.filter((id) => !freshIds.has(normalize(id)))
  if (ghostIdsNow.length > 0) {
    if (typeof registry.available === 'function' && !registry.available()) {
      registryUnavailable = true
      warnings.push('workspaceRegistry 服务不可用，幽灵归档条目未清理')
    } else {
      try { assertHeld() } catch { return abortedResult({ cacheRemoved, ghostsRemoved: 0, dirsRemoved: 0, lockRemoved: false, legacyTrash: report.legacyTrash }) }
      try {
        const result = await registry.remove(ghostIdsNow)
        const removed = new Set((Array.isArray(result.removedKeys) ? result.removedKeys : []).map(normalize))
        ghostsRemoved = ghostIdsNow.filter((id) => removed.has(normalize(id))).length
        if (result.aborted === true || isLeaseLost(result.error) || isLeaseLost(result)) {
          return abortedResult({
            cacheRemoved, ghostsRemoved, dirsRemoved: 0, lockRemoved: false, legacyTrash: report.legacyTrash,
            remainingGhosts: ghostIdsNow.length - ghostsRemoved,
          })
        }
        if (!result.ok) warnings.push(`清理幽灵条目未完成：${result.reason || 'workspaceRegistry 失败'}`)
        else if (ghostsRemoved !== ghostIdsNow.length) warnings.push(`幽灵条目仅确认移除 ${ghostsRemoved}/${ghostIdsNow.length} 个`)
      } catch (error) {
        if (isLeaseLost(error)) {
          return abortedResult({
            cacheRemoved, ghostsRemoved, dirsRemoved: 0, lockRemoved: false, legacyTrash: report.legacyTrash,
            remainingGhosts: ghostIdsNow.length - ghostsRemoved,
          })
        }
        warnings.push(`清理幽灵条目失败：${error?.message ?? error}`)
        logger?.warn?.(`auto-archive-cleaner: 清理幽灵条目失败：${error?.message ?? error}`)
      }
    }
  }
  let dirsRemoved = 0
  for (const name of report.emptyWorkspaces) {
    const full = join(paths.sessions, name)
    try { assertHeld() } catch { return abortedResult({ cacheRemoved, ghostsRemoved, dirsRemoved, lockRemoved: false, legacyTrash: report.legacyTrash }) }
    try {
      // 体检到修复之间宿主可能已经在工作区里新建了会话：删除前必须即时复查。
      if (readDir(full).length !== 0) continue
      // 非递归删除：即使复查后目录又被写入，rmdir 也会因非空而失败，不会连带删掉新会话。
      removeEmptyDir(full)
      dirsRemoved += 1
    } catch {}
  }
  // v3 运行锁由 OS 自动释放；这里只在持有 v3 lease 时顺手清理已确认死掉的旧格式 run.lock。
  // 没有 lease 就不宣称“已修锁”，也绝不对新协议端点做任何改名/删除。
  let lockRemoved = false
  if (report.staleLock && deps.lease) {
    try {
      assertHeld()
      lockRemoved = removeLegacyLock(paths) === true
    } catch {
      return abortedResult({ cacheRemoved, ghostsRemoved, dirsRemoved, lockRemoved: false, legacyTrash: report.legacyTrash })
    }
  }
  invalidateSnapshot()
  const ghostsFailed = ghostIdsNow.length > 0 && ghostsRemoved !== ghostIdsNow.length
  return {
    ok: !ghostsFailed,
    errors: warnings,
    warnings,
    registryUnavailable,
    remainingGhosts: ghostsFailed ? Math.max(0, ghostIdsNow.length - ghostsRemoved) : 0,
    cacheRemoved,
    ghostsRemoved,
    dirsRemoved,
    lockRemoved,
    legacyTrash: report.legacyTrash,
  }
}

export { doctorScan, doctorFix }

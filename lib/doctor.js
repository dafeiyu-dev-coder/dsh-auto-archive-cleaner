import { existsSync, readdirSync, rmdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { normalize } from './util.js'
import { readRegistry, removeFromRegistry } from './store.js'
import { scanSessions, invalidateSnapshot } from './sessions.js'
import { lockFilePath, lockIsDead, removeDeadLock } from './lock.js'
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

/**
 * 修复体检发现的问题（只做可逆/安全的部分）。
 * fsOps 仅用于测试注入 readdirSync/rmdirSync；省略时使用真实 fs。
 */
function doctorFix(paths, logger, fsOps) {
  const ops = fsOps || {}
  const readDir = ops.readdirSync || readdirSync
  const removeEmptyDir = ops.rmdirSync || rmdirSync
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
    const full = join(paths.sessions, name)
    try {
      // 体检到修复之间宿主可能已经在工作区里新建了会话：删除前必须即时复查。
      if (readDir(full).length !== 0) continue
      // 非递归删除：即使复查后目录又被写入，rmdir 也会因非空而失败，不会连带删掉新会话。
      removeEmptyDir(full)
      dirsRemoved += 1
    } catch {}
  }
  if (report.staleLock) {
    removeDeadLock(lockFilePath(paths))
  }
  invalidateSnapshot()
  return {
    cacheRemoved,
    ghostsRemoved,
    dirsRemoved,
    lockRemoved: report.staleLock,
    legacyTrash: report.legacyTrash,
  }
}

export { doctorScan, doctorFix }

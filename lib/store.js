import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { normalize, encodeWorkspaceDir } from './util.js'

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

export { readRegistry, readState, writeState, removeFromRegistry, addToRegistry, reattachSession }

import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { normalize } from './util.js'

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

/** 让面板快照立即失效；下一次读取会重新扫描。 */
function invalidateSnapshot() {
  snapshotCache.at = 0
}

export { findSessionLog, scanSessions, sessionLogMtime, dirSizeDeep, dirSize, pruneEmptyWorkspaceDirs, cachedSnapshot, invalidateSnapshot, projcacheNames, wsInfoFromProjcache, removeProjcache }

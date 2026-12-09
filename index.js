/**
 * dsh-auto-archive-cleaner
 *
 * 定时检查 DSH 工作区注册表里的「已归档会话」集合，把满足宽限期的每个归档会话：
 *   1) 从磁盘删掉会话目录（sessions/<workspace>/<id>/）
 *   2) 从 workspace.json 的 global.archivedSessionIds 和各工作区 sessionIds 里移除
 *   3) 删掉对应的会话投影缓存
 *   4) 收走被清空的会话分组目录
 *
 * 安全设计：
 * - 只处理「归档集合」里的会话，绝不碰正在使用或未归档的会话。
 * - 宽限期：第一次看到某个归档 id 时只记录时间，满 graceHours（默认 24 小时）才删，
 *   手滑归档还有后悔的时间。
 * - dryRun 只写日志不删文件，方便先观察一轮。
 * - 注册表写入前做 mtime 守卫：宿主在读取后改过就跳过这一轮，下一轮再来，
 *   不覆盖宿主自己的写入。
 * - 任何异常都吞掉并记日志，绝不让插件拖垮宿主。
 * - 没有第三方依赖，只用 node: 内置模块。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'auto-archive-cleaner'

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

let HOME = resolveHome()
let REGISTRY = join(HOME, 'storages', 'workspace.json')
let SESSIONS = join(HOME, 'sessions')
let PROJCACHE = join(HOME, 'storages', 'session_projcache', 'sessions')
let STATE_FILE = join(HOME, 'auto-archive-cleaner', 'state.json')

const normalize = (id) => String(id).replace(/^session-/, '')

function readRegistry() {
  const text = readFileSync(REGISTRY, 'utf8')
  return { json: JSON.parse(text), mtimeMs: statSync(REGISTRY).mtimeMs }
}

function readState() {
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.seen && typeof parsed.seen === 'object') {
      return { version: 1, seen: parsed.seen }
    }
  } catch {}
  return { version: 1, seen: {} }
}

function writeState(state) {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true })
    const tmp = `${STATE_FILE}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(state))
    renameSync(tmp, STATE_FILE)
  } catch {}
}

/** 扫描所有工作区目录，返回 normalized id -> { dir, mtime }（mtime 为会话日志最后写入时间）。 */
function collectSessionDirs() {
  const dirs = new Map()
  let workspaces = []
  try {
    workspaces = readdirSync(SESSIONS, { withFileTypes: true }).filter((e) => e.isDirectory())
  } catch {
    return dirs
  }
  for (const ws of workspaces) {
    const wsPath = join(SESSIONS, ws.name)
    let children = []
    try {
      children = readdirSync(wsPath, { withFileTypes: true }).filter((e) => e.isDirectory())
    } catch {
      continue
    }
    for (const child of children) {
      const dir = join(wsPath, child.name)
      const logFile = join(dir, 'session.v4.jsonl.zstd')
      if (!existsSync(logFile)) continue
      let mtime = 0
      try { mtime = statSync(logFile).mtimeMs } catch {}
      dirs.set(normalize(child.name), { dir, mtime })
    }
  }
  return dirs
}

/** 从注册表移除给定 id（只移除这些，保留其他归档项）。 */
function removeFromRegistry(ids) {
  const idSet = new Set(ids.map(normalize))
  if (idSet.size === 0) return { changed: false, reason: 'none' }
  const { json, mtimeMs } = readRegistry()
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
  if (statSync(REGISTRY).mtimeMs !== mtimeMs) return { changed: false, reason: 'registry-touched' }
  const tmp = `${REGISTRY}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(json))
  renameSync(tmp, REGISTRY)
  return { changed: true, removedIds, removedRefs }
}

/** 目录全量大小（含附件、资产等子目录）。 */
function dirSize(root) {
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

function pruneEmptyWorkspaceDirs(logger) {
  try {
    for (const entry of readdirSync(SESSIONS, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const wsDir = join(SESSIONS, entry.name)
      try {
        if (readdirSync(wsDir).length === 0) rmSync(wsDir, { recursive: true, force: true })
      } catch {}
    }
  } catch (error) {
    logger?.warn?.(`auto-archive-cleaner: 清理空分组失败：${error?.message ?? error}`)
  }
}

function cleanup(logger, options) {
  const { graceHours, dryRun, idleDays, idleIncludeActive, maxDeletesPerRun } = options
  if (!existsSync(REGISTRY)) {
    logger?.info?.(`auto-archive-cleaner: 本机没有 ${REGISTRY}，跳过`)
    return
  }
  let ids = []
  try {
    const { json } = readRegistry()
    ids = Array.isArray(json?.global?.archivedSessionIds) ? json.global.archivedSessionIds.slice() : []
  } catch (error) {
    logger?.warn?.(`auto-archive-cleaner: 读不到 workspace.json：${error?.message ?? error}`)
    return
  }

  const state = readState()
  const now = Date.now()
  const graceMs = graceHours * 3_600_000
  const seen = {}
  const eligible = []
  for (const id of ids) {
    const key = normalize(id)
    const first = Number(state.seen[key])
    if (!Number.isFinite(first) || first <= 0) {
      // 第一次看到：只登记，满宽限期才删
      seen[key] = now
      continue
    }
    seen[key] = first
    if (now - first >= graceMs) eligible.push(id)
  }
  if (!dryRun) writeState({ version: 1, seen })

  const dirs = collectSessionDirs()

  // 规则二：多久没动过就删（只处理非归档会话；归档的走上面的宽限期，避免绕过后悔期）
  // 非归档会话可能正被宿主打开（只是没发消息），所以默认不动，需显式开启 idleIncludeActive。
  const idle = []
  if (idleDays > 0 && idleIncludeActive) {
    const idleMs = idleDays * 86_400_000
    const archivedKeys = new Set(ids.map(normalize))
    for (const [id, info] of dirs) {
      if (archivedKeys.has(id)) continue
      if (info.mtime > 0 && now - info.mtime >= idleMs) idle.push(id)
    }
  }

  const eligibleKeys = new Set(eligible.map(normalize))
  const targets = [
    ...eligible.map((id) => ({ id: normalize(id), label: `归档宽限 ${graceHours}h 已到` })),
    ...idle.filter((id) => !eligibleKeys.has(id)).map((id) => ({ id, label: `闲置 ${idleDays} 天` })),
  ]

  if (targets.length === 0) {
    if (ids.length > 0) {
      logger?.info?.(`auto-archive-cleaner: ${ids.length - eligible.length} 个归档会话在宽限期内（${graceHours}h），暂不处理`)
    }
    return
  }

  const limit = Number.isFinite(maxDeletesPerRun) && maxDeletesPerRun > 0 ? Math.floor(maxDeletesPerRun) : 50
  const batch = targets.slice(0, limit)
  if (targets.length > batch.length) {
    logger?.info?.(`auto-archive-cleaner: 本轮命中 ${targets.length} 个，按上限 ${limit} 个只处理前 ${batch.length} 个，剩下的下一轮继续`)
  }

  let deleted = 0
  let bytes = 0
  const deletedIds = []
  for (const target of batch) {
    const info = dirs.get(target.id)
    if (dryRun) {
      logger?.info?.(`auto-archive-cleaner: [dryRun] 将删除 ${target.id}（${target.label}）${info ? ` ${info.dir}` : '（目录不存在）'}`)
      continue
    }
    if (!info) { deletedIds.push(target.id); continue }
    try {
      const size = dirSize(info.dir)
      rmSync(info.dir, { recursive: true, force: true })
      deleted += 1
      bytes += size
      deletedIds.push(target.id)
    } catch (error) {
      logger?.warn?.(`auto-archive-cleaner: 删除 ${target.id} 失败：${error?.message ?? error}`)
    }
  }

  if (dryRun) return

  let registry = { changed: false, reason: 'none' }
  try {
    registry = removeFromRegistry(deletedIds)
  } catch (error) {
    registry = { changed: false, reason: String(error?.message ?? error) }
  }

  let cached = 0
  for (const id of deletedIds) {
    const file = join(PROJCACHE, `${normalize(id)}.json`)
    try {
      if (existsSync(file)) { rmSync(file, { force: true }); cached += 1 }
    } catch {}
  }

  pruneEmptyWorkspaceDirs(logger)

  // 已删掉的 id 从状态表里移除；仍在归档集合里的保留它第一次出现的时间
  const deletedKeys = new Set(deletedIds.map(normalize))
  const nextSeen = {}
  for (const [key, ts] of Object.entries(seen)) {
    if (!deletedKeys.has(key)) nextSeen[key] = ts
  }
  for (const [key, ts] of Object.entries(readState().seen)) {
    if (!deletedKeys.has(key)) nextSeen[key] ??= ts
  }
  writeState({ version: 1, seen: nextSeen })

  const idleDeleted = targets.filter((t) => !eligibleKeys.has(t.id) && deletedKeys.has(t.id)).length
  logger?.info?.(
    `auto-archive-cleaner: 归档 ${ids.length} 个（宽限 ${graceHours}h）+ 闲置 ${idle.length} 个（${idleDays} 天），`
    + `删除 ${deleted} 个（${(bytes / 1048576).toFixed(1)}MB，其中闲置 ${idleDeleted} 个），`
    + `注册表${registry.changed ? '已清理' : '未改动(' + registry.reason + ')'}，缓存 ${cached} 个`,
  )
}

export function apply(ctx, rawConfig) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  if (config.enabled === false) {
    ctx?.logger?.info?.('auto-archive-cleaner: disabled by config')
    return
  }
  const intervalMinutes = Number.isFinite(config.intervalMinutes) && config.intervalMinutes > 0
    ? config.intervalMinutes
    : 10
  const startupDelaySeconds = Number.isFinite(config.startupDelaySeconds) && config.startupDelaySeconds >= 0
    ? config.startupDelaySeconds
    : 30
  const graceHours = Number.isFinite(config.graceHours) && config.graceHours >= 0 ? config.graceHours : 24
  const idleDays = Number.isFinite(config.idleDays) && config.idleDays > 0 ? config.idleDays : 0
  const idleIncludeActive = config.idleIncludeActive === true
  const maxDeletesPerRun = Number.isFinite(config.maxDeletesPerRun) && config.maxDeletesPerRun > 0
    ? Math.floor(config.maxDeletesPerRun)
    : 50
  const dryRun = config.dryRun === true
  const logger = ctx?.logger ?? console

  // 多台机器可能把 DSH 数据放在不同位置：允许配置里显式指定。
  if (typeof config.home === 'string' && config.home.trim() !== '') {
    HOME = config.home.trim()
    REGISTRY = join(HOME, 'storages', 'workspace.json')
    SESSIONS = join(HOME, 'sessions')
    PROJCACHE = join(HOME, 'storages', 'session_projcache', 'sessions')
    STATE_FILE = join(HOME, 'auto-archive-cleaner', 'state.json')
  }
  if (typeof config.sessionsRoot === 'string' && config.sessionsRoot.trim() !== '') {
    SESSIONS = config.sessionsRoot.trim()
  }
  logger?.info?.(
    `auto-archive-cleaner: 数据目录 ${HOME}，归档宽限 ${graceHours}h，`
    + `闲置删除 ${idleDays > 0 ? (idleIncludeActive ? `${idleDays} 天（含未归档）` : `${idleDays} 天（仅归档会话）`) : '关闭'}`,
  )

  let disposed = false
  let timer

  const run = () => {
    if (disposed) return
    try {
      cleanup(logger, { graceHours, dryRun, idleDays, idleIncludeActive, maxDeletesPerRun })
    } catch (error) {
      logger?.warn?.(`auto-archive-cleaner: ${error?.message ?? error}`)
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

import { basename } from 'node:path'
import { readRegistry, readStateStrict, usageDayKey } from './store.js'
import { scanSessions, sessionLogMtime, findSessionLog, dirSizeDeep, wsInfoFromProjcache } from './sessions.js'
import { normalize, liveSessionIds } from './util.js'
import { canonicalWorkspacePath, resolveRule } from './rules.js'
import { compileProtection, filterProtected } from './protection.js'

const DAY = 86_400_000
const HOUR = 3_600_000
const FORECAST_DAYS = 7

function blocked(error, scanErrors = []) {
  return { ok: false, blocked: true, complete: false, error, scanErrors: Array.isArray(scanErrors) ? scanErrors : [] }
}

function errorText(error) {
  if (!error) return '未知错误'
  if (error.code === 'ENOENT') return '文件不存在'
  const text = String(error.message ?? error)
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

/**
 * 只读加载一次扫描快照 + 注册表 + 状态，供洞察与预测共用。
 * registry 缺失/损坏、state.json 存在但损坏都显式失败（blocked），绝不退化成“全空但 ok:true”；
 * state.json 不存在是正常空状态（readStateStrict 处理）。
 */
function load(paths) {
  const scan = scanSessions(paths)
  if (scan.complete === false) return blocked('会话目录扫描不完整，读取失败', scan.errors || [])
  const scanErrors = Array.isArray(scan.errors) ? scan.errors : []
  let registry
  try {
    registry = readRegistry(paths)
  } catch (error) {
    return blocked(`无法读取工作区注册表（workspace.json）：${errorText(error)}`, scanErrors)
  }
  const json = registry && registry.json
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return blocked('工作区注册表（workspace.json）结构无效', scanErrors)
  }
  let state
  try {
    state = readStateStrict(paths)
  } catch (error) {
    return blocked(`无法读取插件状态（state.json）：${errorText(error)}`, scanErrors)
  }
  const archived = new Set((Array.isArray(json?.global?.archivedSessionIds) ? json.global.archivedSessionIds : []).map(normalize))
  const wsBySession = new Map()
  const rows = json?.tables?.workspaces
  if (rows && typeof rows === 'object') {
    for (const row of (Array.isArray(rows) ? rows : Object.values(rows))) {
      if (!row || !Array.isArray(row.sessionIds)) continue
      const info = { path: canonicalWorkspacePath(row.path || ''), title: row.title || '' }
      for (const sid of row.sessionIds) wsBySession.set(normalize(sid), info)
    }
  }
  return { ok: true, scan, archived, wsBySession, state, paths }
}

const workspaceInfo = (id, wsBySession) => {
  const w = wsBySession.get(id)
  const path = w?.path || ''
  return { path, title: w?.title || (path ? basename(path) : '未分组') }
}

function seenOf(state, id) {
  return Number(state?.seen?.[id]) || Number(state?.seen?.[`session-${id}`]) || 0
}

/**
 * 按当前规则估算某会话最早的“真实删除”时间（只读，不参与实际清理）：
 * - 已归档：seenAt + graceHours；seen 缺失/异常时按 now 计（cleanup 首次登记也是 now）。
 * - 未归档：闲置到期（直接删除，需 idleIncludeActive）与 自动归档到期 + graceHours 取较早者。
 * - never：不参与任何自动清理，返回 null。
 */
function earliestDeletion({ archived, rule, mtime, seenAt, idleActive, now }) {
  if (!rule || rule.never) return null
  const graceHours = Math.max(0, Number(rule.graceHours) || 0)
  const graceMs = graceHours * HOUR
  if (archived) {
    let first = Number(seenAt)
    if (!Number.isFinite(first) || first <= 0 || first > now + 60_000) first = now
    return { at: first + graceMs, reason: 'archived-grace', label: `归档宽限 ${graceHours} 小时` }
  }
  let best = null
  const mt = Number(mtime)
  if (Number.isFinite(mt) && mt > 0) {
    if (idleActive && rule.idleDays > 0) {
      // cleanup 对“未来 mtime”的闲置计时从 now 起算
      const effective = mt > now ? now : mt
      best = { at: effective + rule.idleDays * DAY, reason: 'idle', label: `闲置 ${rule.idleDays} 天` }
    }
    if (rule.autoArchiveDays > 0 && mt <= now) {
      // 自动归档只做归档，真正删除还要再等满宽限期。若“应归档时刻”已经过去，实际清理也只能从
      // 下一轮（最早 now）才归档，所以最早删除是 now + grace，而不是早已过去的 mtime + N 天 + grace。
      // 否则尚未归档的会话会被显示成“今天已可清理”，与实际清理的删除阶段不符。
      const archiveDue = mt + rule.autoArchiveDays * DAY
      const at = Math.max(now, archiveDue) + graceMs
      if (!best || at < best.at) best = { at, reason: 'auto-archive-grace', label: `自动归档后宽限 ${graceHours} 小时` }
    }
  }
  return best
}

/** 同一份扫描快照里收集每个会话的占用与最早删除计划，洞察与预测共用，避免重复扫描/重复计价。 */
function collectSessions(data, effectiveConfig, now, ctx) {
  const { scan, archived, wsBySession, state, paths } = data
  const dirs = scan.dirs || scan
  const workspaceRules = Array.isArray(effectiveConfig?.workspaceRules) ? effectiveConfig.workspaceRules : []
  const idleActive = effectiveConfig?.idleIncludeActive === true
  const protect = effectiveConfig?.protect
  const protection = compileProtection(protect)
  const keepRecentGlobal = Math.max(0, Number(effectiveConfig?.keepRecent) || 0)
  const needsWorkspaceLookup = workspaceRules.length > 0 || keepRecentGlobal > 0
    || (Array.isArray(protect?.workspaces) && protect.workspaces.length > 0)
    || (Array.isArray(protect?.titles) && protect.titles.length > 0)
  const rows = []
  for (const [id, dir] of dirs) {
    if (!findSessionLog(dir)) continue
    let info = workspaceInfo(id, wsBySession)
    // 与 cleanup 一致：注册表里缺失时可用 projcache 的 identity.cwd 补出工作区，规则与白名单才能按真实路径生效。
    if (!info.path && needsWorkspaceLookup) {
      const fromCache = wsInfoFromProjcache(paths, id, basename(dir))
      if (fromCache && fromCache.path) info = { path: canonicalWorkspacePath(fromCache.path), title: info.title || fromCache.title || '' }
    }
    const rule = resolveRule(effectiveConfig, workspaceRules, info.path)
    const isArchived = archived.has(id)
    const mtime = sessionLogMtime(dir) || 0
    const plan = earliestDeletion({
      archived: isArchived,
      rule,
      mtime,
      seenAt: seenOf(state, id),
      idleActive,
      now,
    })
    rows.push({ id, info, size: dirSizeDeep(dir), archived: isArchived, rule, plan, mtime })
  }

  // 以下保护与 cleanup 的最终删除判定同口径；任何一项配置坏了都按“不预测删除”失败关闭，
  // 而不是忽略保护继续显示可清理。这样 cleanableBytes 与未来 7 天预测不会把受保护会话算进去。
  const fatal = protection.errors.length > 0 || effectiveConfig?.workspaceRulesInvalid === true
  if (fatal) {
    for (const row of rows) row.plan = null
    return rows
  }
  const workspaceIndex = new Map(rows.map((row) => [row.id, row.info]))
  const hasProtectionPatterns = protection.idPatterns.length > 0 || protection.titlePatterns.length > 0 || protection.wsPatterns.length > 0
  const allowed = hasProtectionPatterns
    ? new Set(filterProtected(rows.map((row) => ({ id: row.id })), protect, workspaceIndex, protection).map((row) => row.id))
    : null
  const restored = state.restored && typeof state.restored === 'object' ? state.restored : {}
  const retry = state.retry && typeof state.retry === 'object' ? state.retry : {}
  const restoreMs = Math.max(0, Number(effectiveConfig?.restoreProtectHours ?? 24) || 0) * HOUR
  const activeMinutes = Number.isFinite(Number(effectiveConfig?.protectActiveMinutes)) ? Math.max(0, Number(effectiveConfig.protectActiveMinutes)) : 5
  const currentIds = liveSessionIds(ctx)

  // keepRecent：每个工作区全部未归档会话里按 mtime 最近 N 个；只保护未归档路径（归档会话走宽限期）。
  const recentByWorkspace = new Map()
  for (const row of rows) {
    if (row.archived) continue
    const key = canonicalWorkspacePath(row.info.path) || ''
    if (!recentByWorkspace.has(key)) recentByWorkspace.set(key, [])
    recentByWorkspace.get(key).push(row)
  }
  const keepRecentKept = new Set()
  for (const group of recentByWorkspace.values()) {
    const n = Number(group[0].rule?.keepRecent) || 0
    if (n > 0) group.slice().sort((a, b) => b.mtime - a.mtime).slice(0, n).forEach((row) => keepRecentKept.add(row.id))
  }

  for (const row of rows) {
    if (!row.plan) continue
    if (allowed && !allowed.has(row.id)) { row.plan = null; continue }
    const ts = Number(restored[normalize(row.id)])
    if (restoreMs > 0 && Number.isFinite(ts) && ts > 0 && now - ts < restoreMs) { row.plan = null; continue }
    if (currentIds.has(normalize(row.id))) { row.plan = null; continue }
    if (activeMinutes > 0 && row.mtime > 0 && now - row.mtime < activeMinutes * 60_000) { row.plan = null; continue }
    if (!row.archived && keepRecentKept.has(row.id)) { row.plan = null; continue }
    if (Number(retry[row.id]) > now || Number(retry[normalize(row.id)]) > now) { row.plan = null; continue }
  }
  return rows
}

/** 未来 7 天预测：每个会话只在最早真实删除日出现一次，7 天合计按唯一会话计 bytes。 */
function forecastFromRows(rows, now) {
  const days = []
  const startDay = new Date(now)
  const year = startDay.getFullYear()
  const month = startDay.getMonth()
  const date = startDay.getDate()
  for (let i = 0; i < FORECAST_DAYS; i++) {
    // 按本地自然日推进：夏令时切换日可能是 23/25 小时，不能用 startAt + i*86400000。
    const from = new Date(year, month, date + i, 0, 0, 0, 0)
    const to = new Date(year, month, date + i + 1, 0, 0, 0, 0)
    days.push({ date: usageDayKey(from.getTime()), startAt: from.getTime(), endAt: to.getTime(), count: 0, bytes: 0, items: [] })
  }
  const horizon = days[days.length - 1].endAt
  for (const row of rows) {
    const plan = row.plan
    if (!plan) continue
    if (!(plan.at >= 0) || plan.at >= horizon) continue
    // 过去已到期仍未删的归入今天；其余按真实本地桶的 endAt 定位，DST 日也不会跨桶。
    const bucket = days.find((day) => plan.at < day.endAt)
    if (!bucket) continue
    bucket.items.push({
      id: row.id,
      size: row.size,
      dueAt: plan.at,
      reason: plan.reason,
      label: plan.label,
      workspace: row.info.title,
      workspacePath: row.info.path,
    })
  }
  const unique = new Map()
  for (const day of days) {
    const byId = new Map()
    for (const x of day.items) if (!byId.has(x.id)) byId.set(x.id, x)
    day.items = [...byId.values()].sort((a, b) => a.dueAt - b.dueAt)
    day.count = day.items.length
    day.bytes = day.items.reduce((n, x) => n + x.size, 0)
    for (const x of day.items) if (!unique.has(x.id)) unique.set(x.id, x)
  }
  let bytes = 0
  for (const x of unique.values()) bytes += x.size
  return { forecast: days, totals: { count: unique.size, bytes } }
}

export function buildInsights(paths, effectiveConfig, days = 7, now = Date.now(), ctx) {
  const data = load(paths)
  if (!data.ok) return data
  const { scan, state } = data
  const requested = Number(days)
  const limit = Number.isFinite(requested) && requested > 0 ? Math.max(1, Math.min(90, Math.floor(requested))) : 7
  const rows = collectSessions(data, effectiveConfig, now, ctx)
  let totalBytes = 0
  const workspaces = new Map()
  let archivedCount = 0
  for (const row of rows) {
    totalBytes += row.size
    const key = row.info.path || ''
    if (!workspaces.has(key)) workspaces.set(key, { path: row.info.path, title: row.info.title, sessions: 0, bytes: 0, archivedSessions: 0, cleanableBytes: 0 })
    const ws = workspaces.get(key)
    ws.sessions += 1
    ws.bytes += row.size
    if (row.archived) { ws.archivedSessions += 1; archivedCount += 1 }
    // 与预测同一口径：只有最早真实删除时间已经到来（含归档已满宽限）的会话才算“当前可清理”；
    // 刚到自动归档期但尚未满宽限期的会话不计入。
    if (row.plan && row.plan.at <= now) ws.cleanableBytes += row.size
  }
  const byDay = new Map()
  const histRaw = Array.isArray(state.usageHistory) ? state.usageHistory : []
  for (const p of histRaw) if (p && typeof p.day === 'string' && Number.isFinite(p.totalBytes)) byDay.set(p.day, p)
  const today = usageDayKey(now)
  byDay.set(today, { day: today, at: now, totalBytes, sessions: rows.length })
  const history = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-limit)
  const forecast = forecastFromRows(rows, now)
  return {
    ok: true,
    generatedAt: now,
    days: limit,
    totals: {
      sessions: rows.length,
      bytes: totalBytes,
      archived: archivedCount,
      cleanableBytes: [...workspaces.values()].reduce((n, w) => n + w.cleanableBytes, 0),
      workspaces: workspaces.size,
    },
    workspaces: [...workspaces.values()].sort((a, b) => b.bytes - a.bytes),
    history,
    // 增量字段：ForecastCard 直接读 ctrl.insights.data.forecast；与 /forecast 使用同一快照与算法。
    forecast: forecast.forecast,
  }
}

export function buildForecast(paths, effectiveConfig, now = Date.now(), ctx) {
  const data = load(paths)
  if (!data.ok) return data
  const built = forecastFromRows(collectSessions(data, effectiveConfig, now, ctx), now)
  return { ok: true, generatedAt: now, days: FORECAST_DAYS, forecast: built.forecast, totals: built.totals }
}

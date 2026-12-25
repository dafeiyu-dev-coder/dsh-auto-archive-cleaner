import { basename } from 'node:path'
import { readRegistry, readStateStrict, usageDayKey } from './store.js'
import { scanSessions, sessionLogMtime, findSessionLog, dirSizeDeep } from './sessions.js'
import { normalize } from './util.js'
import { canonicalWorkspacePath, resolveRule } from './rules.js'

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
  return { ok: true, scan, archived, wsBySession, state }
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
      // 自动归档只做归档，真正删除还要再等满宽限期
      const at = mt + rule.autoArchiveDays * DAY + graceMs
      if (!best || at < best.at) best = { at, reason: 'auto-archive-grace', label: `自动归档后宽限 ${graceHours} 小时` }
    }
  }
  return best
}

/** 同一份扫描快照里收集每个会话的占用与最早删除计划，洞察与预测共用，避免重复扫描/重复计价。 */
function collectSessions(data, effectiveConfig, now) {
  const { scan, archived, wsBySession, state } = data
  const dirs = scan.dirs || scan
  const workspaceRules = Array.isArray(effectiveConfig?.workspaceRules) ? effectiveConfig.workspaceRules : []
  const idleActive = effectiveConfig?.idleIncludeActive === true
  const rows = []
  for (const [id, dir] of dirs) {
    if (!findSessionLog(dir)) continue
    const info = workspaceInfo(id, wsBySession)
    const rule = resolveRule(effectiveConfig, workspaceRules, info.path)
    const isArchived = archived.has(id)
    const plan = earliestDeletion({
      archived: isArchived,
      rule,
      mtime: sessionLogMtime(dir),
      seenAt: seenOf(state, id),
      idleActive,
      now,
    })
    rows.push({ id, info, size: dirSizeDeep(dir), archived: isArchived, rule, plan })
  }
  return rows
}

/** 未来 7 天预测：每个会话只在最早真实删除日出现一次，7 天合计按唯一会话计 bytes。 */
function forecastFromRows(rows, now) {
  const days = []
  const startDay = new Date(now)
  startDay.setHours(0, 0, 0, 0)
  const startAt = startDay.getTime()
  for (let i = 0; i < FORECAST_DAYS; i++) {
    const at = startAt + i * DAY
    days.push({ date: usageDayKey(at), startAt: at, endAt: at + DAY, count: 0, bytes: 0, items: [] })
  }
  const horizon = startAt + FORECAST_DAYS * DAY
  for (const row of rows) {
    const plan = row.plan
    if (!plan) continue
    if (!(plan.at >= 0) || plan.at >= horizon) continue
    const bucket = days[Math.max(0, Math.floor((plan.at - startAt) / DAY))]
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

export function buildInsights(paths, effectiveConfig, days = 7, now = Date.now()) {
  const data = load(paths)
  if (!data.ok) return data
  const { scan, state } = data
  const requested = Number(days)
  const limit = Number.isFinite(requested) && requested > 0 ? Math.max(1, Math.min(90, Math.floor(requested))) : 7
  const rows = collectSessions(data, effectiveConfig, now)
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

export function buildForecast(paths, effectiveConfig, now = Date.now()) {
  const data = load(paths)
  if (!data.ok) return data
  const built = forecastFromRows(collectSessions(data, effectiveConfig, now), now)
  return { ok: true, generatedAt: now, days: FORECAST_DAYS, forecast: built.forecast, totals: built.totals }
}

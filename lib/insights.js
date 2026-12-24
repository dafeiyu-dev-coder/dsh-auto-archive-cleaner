import { basename } from 'node:path'
import { readRegistry, readState } from './store.js'
import { scanSessions, sessionLogMtime, findSessionLog, dirSizeDeep } from './sessions.js'
import { normalize } from './util.js'
import { canonicalWorkspacePath, resolveRule } from './rules.js'

const DAY = 86_400_000
const dayKey = (ms) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function load(paths) {
  const scan = scanSessions(paths)
  if (scan.complete === false) return { ok: false, scan }
  let json = {}
  try { json = readRegistry(paths).json || {} } catch {}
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
  let state = {}
  try { state = readState(paths) } catch {}
  return { ok: true, scan, archived, wsBySession, state }
}

const workspaceInfo = (id, wsBySession) => {
  const w = wsBySession.get(id)
  const path = w?.path || ''
  return { path, title: w?.title || (path ? basename(path) : '未分组') }
}

export function buildInsights(paths, effectiveConfig, days = 7) {
  const data = load(paths)
  if (!data.ok) return { ok: false, blocked: true, complete: false, scanErrors: data.scan.errors || [], error: '会话目录扫描不完整，读取失败' }
  const { scan, archived, wsBySession, state } = data
  const dirs = scan.dirs || scan
  const now = Date.now()
  let totalBytes = 0
  const workspaces = new Map()
  let archivedCount = 0
  for (const [id, dir] of dirs) {
    if (!findSessionLog(dir)) continue
    const info = workspaceInfo(id, wsBySession)
    const key = info.path || ''
    const size = dirSizeDeep(dir)
    totalBytes += size
    if (!workspaces.has(key)) workspaces.set(key, { path: info.path, title: info.title, sessions: 0, bytes: 0, archivedSessions: 0, cleanableBytes: 0 })
    const row = workspaces.get(key)
    row.sessions += 1
    row.bytes += size
    if (archived.has(id)) { row.archivedSessions += 1; archivedCount += 1 }
    else {
      const rule = resolveRule(effectiveConfig, effectiveConfig.workspaceRules || [], info.path)
      const mtime = sessionLogMtime(dir) || 0
      const age = Math.max(0, now - (mtime > now ? now : mtime))
      const autoDue = rule.autoArchiveDays > 0 ? age >= rule.autoArchiveDays * DAY : false
      const idleDue = effectiveConfig.idleIncludeActive && rule.idleDays > 0 ? age >= rule.idleDays * DAY : false
      if (!rule.never && (autoDue || idleDue)) row.cleanableBytes += size
    }
  }
  const histRaw = Array.isArray(state.usageHistory) ? state.usageHistory : []
  const byDay = new Map()
  for (const p of histRaw) if (p && typeof p.day === 'string' && Number.isFinite(p.totalBytes)) byDay.set(p.day, p)
  byDay.set(dayKey(now), { day: dayKey(now), at: now, totalBytes, sessions: [...dirs.values()].filter((d) => findSessionLog(d)).length })
  const history = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-Math.max(1, Math.min(90, Number(days) || 7)))
  return {
    ok: true, generatedAt: now, days: 7,
    totals: { sessions: [...dirs.values()].filter((d) => findSessionLog(d)).length, bytes: totalBytes, archived: archivedCount, cleanableBytes: [...workspaces.values()].reduce((n, w) => n + w.cleanableBytes, 0), workspaces: workspaces.size },
    workspaces: [...workspaces.values()].sort((a, b) => b.bytes - a.bytes),
    history,
  }
}

export function buildForecast(paths, effectiveConfig, now = Date.now()) {
  const data = load(paths)
  if (!data.ok) return { ok: false, blocked: true, complete: false, scanErrors: data.scan.errors || [], error: '会话目录扫描不完整，读取失败' }
  const { scan, archived, wsBySession, state } = data
  const dirs = scan.dirs || scan
  const days = []
  const startDay = new Date(now); startDay.setHours(0, 0, 0, 0)
  for (let i = 0; i < 7; i++) {
    const at = startDay.getTime() + i * DAY
    days.push({ date: dayKey(at), startAt: at, endAt: at + DAY, count: 0, bytes: 0, items: [] })
  }
  const horizon = startDay.getTime() + 7 * DAY
  const counts = new Map()
  for (const [id, dir] of dirs) {
    if (!findSessionLog(dir)) continue
    counts.set(id, (counts.get(id) || 0) + 1)
    const info = workspaceInfo(id, wsBySession)
    const rule = resolveRule(effectiveConfig, effectiveConfig.workspaceRules || [], info.path)
    if (rule.never) continue
    const mtime = sessionLogMtime(dir) || 0
    const size = dirSizeDeep(dir)
    const due = []
    if (archived.has(id)) {
      const seenAt = Number(state.seen?.[id]) || Number(state.seen?.[`session-${id}`]) || 0
      due.push({ at: (seenAt || now) + rule.graceHours * 3_600_000, reason: 'archived-grace', label: `归档宽限 ${rule.graceHours} 小时` })
    } else {
      if (rule.idleDays > 0 && effectiveConfig.idleIncludeActive) due.push({ at: mtime + rule.idleDays * DAY, reason: 'idle', label: `闲置 ${rule.idleDays} 天` })
      if (rule.autoArchiveDays > 0) due.push({ at: mtime + rule.autoArchiveDays * DAY, reason: 'auto-archive', label: `自动归档 ${rule.autoArchiveDays} 天` })
    }
    for (const d of due) {
      if (!(d.at >= 0) || d.at >= horizon) continue
      const bucket = days[Math.max(0, Math.floor((d.at - startDay.getTime()) / DAY))]
      if (!bucket) continue
      bucket.items.push({ id, size, dueAt: d.at, reason: d.reason, label: d.label, workspace: info.title, workspacePath: info.path })
    }
  }
  for (const day of days) {
    const unique = new Map()
    for (const x of day.items) if (!unique.has(x.id)) unique.set(x.id, x)
    day.items = [...unique.values()].sort((a, b) => a.dueAt - b.dueAt)
    day.count = day.items.length
    day.bytes = day.items.reduce((n, x) => n + x.size, 0)
  }
  return { ok: true, generatedAt: now, days: 7, forecast: days, totals: { count: new Set(days.flatMap((d) => d.items.map((x) => x.id))).size, bytes: days.reduce((n, d) => n + d.bytes, 0) } }
}

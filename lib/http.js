import { statSync, statfsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { normalize, formatSize } from './util.js'
import { validateConfigPatch } from './config.js'
import { readState, readRegistry } from './store.js'
import { cachedSnapshot, invalidateSnapshot, dirSizeDeep, scanSessions } from './sessions.js'
import { acquireLock } from './lock.js'
import { cleanup } from './cleanup.js'
import { manualDelete } from './manual.js'
import { doctorScan, doctorFix } from './doctor.js'
import { listTrashEntries, emptyTrash, restoreFromTrash } from './trash.js'
import { normalizeCandidateSort, sortCandidates } from './candidates.js'
import { buildInsights, buildForecast } from './insights.js'
import { createScheduleSnapshot } from './schedule.js'

const API_PREFIX = '/auto-archive-cleaner/api/'
const GET_ACTIONS = new Set(['state', 'schedule', 'history', 'candidates', 'doctor', 'stats', 'trash', 'insights', 'forecast'])
const POST_ACTIONS = new Set(['run', 'preview', 'notify-test', 'config', 'delete', 'fix', 'trash-purge', 'restore'])

/**
 * 只接受规范挂载点下的精确单段 action：可带一个结尾斜杠与查询串，
 * 查询串之外不做 URL 规范化或解码，多段路径、重复斜杠、编码绕过一律视为未知操作。
 */
function parseAction(rawUrl) {
  let pathname = String(rawUrl ?? '')
  const queryAt = pathname.indexOf('?')
  if (queryAt >= 0) pathname = pathname.slice(0, queryAt)
  const hashAt = pathname.indexOf('#')
  if (hashAt >= 0) pathname = pathname.slice(0, hashAt)
  if (!pathname.startsWith(API_PREFIX)) return null
  let action = pathname.slice(API_PREFIX.length)
  if (action.endsWith('/')) action = action.slice(0, -1)
  if (action === '' || action.includes('/')) return null
  return GET_ACTIONS.has(action) || POST_ACTIONS.has(action) ? action : null
}

export function createApiHandler({ ctx, effectiveConfig, protectionErrors, paths, logger, scheduleState }) {
  const {
    graceHours, idleDays, idleIncludeActive, maxDeletesPerRun, keepRecent, protect, trashDays,
    maxTotalMB, maxTotalGB, minFreeGB, autoArchiveDays, protectActiveMinutes, restoreProtectHours,
    notifyWebhook, notifyWebhookIncludeIds, workspaceRules = [], workspaceRulesInvalid = false,
  } = effectiveConfig
  const sendJson = (res, status, payload, extraHeaders = {}) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders })
    res.end(JSON.stringify(payload))
  }
  const readBody = async (req) => {
    const chunks = []
    let total = 0
    for await (const chunk of req) {
      total += chunk.length
      if (total > 1_048_576) {
        const error = new Error('请求体过大（上限 1 MB）')
        error.status = 413
        throw error
      }
      chunks.push(chunk)
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    if (!raw) return {}
    try { return JSON.parse(raw) } catch {
      const error = new Error('请求体不是合法的 JSON')
      error.status = 400
      throw error
    }
  }

  return async (req, res) => {
        try {
          const action = parseAction(req.url)
          if (!action) {
            sendJson(res, 404, { ok: false, error: '未知操作' })
            return
          }
          const allowedMethod = POST_ACTIONS.has(action) ? 'POST' : 'GET'
          if (req.method !== allowedMethod) {
            sendJson(res, 405, { ok: false, error: '不支持的请求方法' }, { allow: allowedMethod })
            return
          }
          let body = {}
          if (allowedMethod === 'POST') {
            const type = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
            if (type !== 'application/json') {
              sendJson(res, 415, { ok: false, error: 'content-type 必须是 application/json' })
              return
            }
            body = await readBody(req)
          }
          if (req.method === 'GET' && action === 'state') {
            let lastSummary = null
            try {
              const st = readState(paths)
              if (st.lastRun && typeof st.lastRun === 'object') lastSummary = st.lastRun
              else if (Array.isArray(st.history) && st.history.length > 0) {
                const auto = st.history.filter((x) => !x || x.kind !== 'manual')
                lastSummary = auto.length > 0 ? auto[auto.length - 1] : null
              }
            } catch {}
            const schedule = createScheduleSnapshot(scheduleState)
            sendJson(res, 200, { ok: true, config: effectiveConfig, home: paths.home, lastSummary, configErrors: protectionErrors, schedule })
            return
          }
          if (req.method === 'GET' && action === 'schedule') {
            sendJson(res, 200, { ok: true, schedule: createScheduleSnapshot(scheduleState) })
            return
          }
          if (req.method === 'POST' && (action === 'run' || action === 'preview')) {
            const lines = []
            const capture = { info: (m) => lines.push(m), warn: (m) => lines.push(m) }
            const lease = await acquireLock(paths, capture)
            if (!lease) {
              sendJson(res, 409, { ok: false, error: '另一个实例正在清理，稍后再试' })
              return
            }
            let result
            try {
              result = await cleanup(capture, {
                graceHours, dryRun: action === 'preview',
                idleDays, idleIncludeActive, maxDeletesPerRun, keepRecent, protect, trashDays, maxTotalMB, maxTotalGB, minFreeGB, autoArchiveDays,
                protectActiveMinutes, restoreProtectHours, notifyWebhook, notifyWebhookIncludeIds, workspaceRules, workspaceRulesInvalid,
              }, paths, { ctx, lease })
            } finally {
              await lease.release()
            }
            if (result?.webhook) { try { await result.webhook } catch {} }
            if (lines.length === 0) lines.push('本轮没有需要清理的会话')
            const plannedDetails = Array.isArray(result?.details) ? result.details.filter((d) => d.action === 'delete') : []
            const plannedCount = plannedDetails.length
            const ok = result?.ok !== false
            const failedCount = Number(result?.reasons?.failed) || 0
            const deletedIds = Array.isArray(result?.deletedIds)
              ? result.deletedIds
              : (Array.isArray(result?.summary?.ids) ? result.summary.ids : plannedDetails.map((d) => d.id))
            sendJson(res, 200, {
              ok,
              partial: Boolean(result?.partial),
              blocked: Boolean(result?.blocked),
              aborted: Boolean(result?.aborted),
              error: ok ? undefined : (result?.error || result?.warnings?.[0] || result?.note || result?.summary?.note || '清理未完成'),
              warnings: Array.isArray(result?.warnings) ? result.warnings : [],
              note: result?.note || result?.summary?.note || undefined,
              logs: lines,
              dryRun: action === 'preview',
              deleted: result?.deleted ?? 0,
              deletedIds,
              toTrash: result?.toTrash ?? result?.summary?.toTrash ?? trashDays > 0,
              planned: {
                count: plannedCount,
                bytes: plannedDetails.reduce((sum, d) => sum + (Number(d.size) || 0), 0),
                toTrash: trashDays > 0,
              },
              bytes: result?.bytes ?? 0,
              details: Array.isArray(result?.details) ? result.details : [],
              reasons: result?.reasons ?? {},
              inGrace: Number.isFinite(result?.inGrace) ? result.inGrace : (result?.summary?.inGrace ?? 0),
              nextDueAt: result?.nextDueAt ?? result?.summary?.nextDueAt ?? null,
            })
            return
          }
          if (req.method === 'POST' && action === 'notify-test') {
            if (!notifyWebhook) {
              sendJson(res, 400, { ok: false, error: '还没配置 notifyWebhook' })
              return
            }
            let status = 0
            let timer = null
            try {
              const controller = typeof AbortController === 'function' ? new AbortController() : null
              timer = controller ? setTimeout(() => controller.abort(), 5000) : null
              const res2 = await fetch(notifyWebhook, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ test: true, at: Date.now(), plugin: 'dsh-auto-archive-cleaner' }),
                ...(controller ? { signal: controller.signal } : {}),
              })
              status = res2.status
              try { await res2.body?.cancel?.() } catch {}
              if (!res2.ok) {
                sendJson(res, 502, { ok: false, status, error: `Webhook 返回 HTTP ${status}` })
                return
              }
            } catch (error) {
              sendJson(res, 502, { ok: false, error: String(error?.message ?? error) })
              return
            } finally {
              if (timer) clearTimeout(timer)
            }
            sendJson(res, 200, { ok: true, status })
            return
          }
          if (req.method === 'POST' && action === 'config') {
            const checked = validateConfigPatch(body, effectiveConfig)
            if (!checked.ok) {
              sendJson(res, 400, { ok: false, error: checked.error, errors: checked.errors || [checked.error] })
              return
            }
            const patch = checked.patch
            const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
            const entry = ctx?.fiber?.entry
            if (!editor || entry === undefined) {
              sendJson(res, 400, { ok: false, error: '当前 profile 不支持从界面保存配置，请改插件配置文件' })
              return
            }
            await editor.edit(entry, (current) => ({ ...(current && typeof current === 'object' && !Array.isArray(current) ? current : {}), ...patch }))
            sendJson(res, 200, { ok: true })
            return
          }
          if (req.method === 'GET' && action === 'history') {
            let history = []
            try { history = readState(paths).history || [] } catch {}
            sendJson(res, 200, { ok: true, history })
            return
          }
          if (req.method === 'GET' && action === 'candidates') {
            const scan = scanSessions(paths)
            if (scan.complete === false) {
              sendJson(res, 200, {
                ok: false,
                blocked: true,
                complete: false,
                scanErrors: scan.errors || [],
                error: '会话目录扫描不完整，读取失败，已保留现有列表',
              })
              return
            }
            let archivedSet = new Set()
            try {
              const { json } = readRegistry(paths)
              const list = Array.isArray(json?.global?.archivedSessionIds) ? json.global.archivedSessionIds : []
              archivedSet = new Set(list.map(normalize))
            } catch {}
            const nowTs = Date.now()
            const items = cachedSnapshot(paths).map((item) => ({
              id: item.id,
              workspace: dirname(item.dir).split(/[\\/]/).pop(),
              ageDays: Math.max(0, Math.floor((nowTs - item.mtime) / 86_400_000)),
              size: item.size,
              archived: archivedSet.has(item.id),
            }))
            const query = String(req.url ?? '').split('?').slice(1).join('?')
            const sort = normalizeCandidateSort(new URLSearchParams(query).get('sort'))
            const sortedItems = sortCandidates(items, sort)
            sendJson(res, 200, {
              ok: true,
              sort,
              total: sortedItems.length,
              items: sortedItems.slice(0, 100),
              allIds: sortedItems.map((item) => item.id),
            })
            return
          }
          if (req.method === 'POST' && action === 'delete') {
            const ids = Array.isArray(body && body.ids) ? body.ids.filter((x) => typeof x === 'string') : []
            if (ids.length === 0) {
              sendJson(res, 400, { ok: false, error: '没有选中任何会话' })
              return
            }
            const lease = await acquireLock(paths, logger)
            if (!lease) {
              sendJson(res, 409, { ok: false, error: '另一个实例正在清理，稍后再试' })
              return
            }
            let result
            try { result = await manualDelete(paths, ids, { trashDays, protectActiveMinutes, lease }, logger, { ctx, lease }) } finally { await lease.release() }
            if (result.unavailable) {
              sendJson(res, 503, { ok: false, unavailable: true, error: result.error, warnings: result.warnings || [] })
              return
            }
            const manualLogs = [`手动删除 ${result.deleted} 个，${formatSize(result.bytes)}`]
            if (result.skipped > 0) manualLogs.push(`${result.skipped} 个最近有写入，已跳过`)
            if (result.skippedCurrent > 0) manualLogs.push(`${result.skippedCurrent} 个是当前正在使用的会话，已跳过`)
            if (result.orphan > 0) manualLogs.push(`${result.orphan} 个目录没有会话日志，已跳过`)
            if (result.failed.length > 0) manualLogs.push(`${result.failed.length} 个删除失败`)
            if (result.registry && result.registry.changed) manualLogs.push('注册表已同步清理')
            if (result.partial) manualLogs.push('部分会话已删除，但注册表/状态没写成功，已记录待补清；请稍后重试')
            // 请求本身已处理（可能部分成功）；部分失败用 HTTP 200 + ok:false/partial:true 明确告知面板，
            // 5xx 代表整个请求没有完成，容易让面板误以为一条都没删而重复提交。
            for (const warning of result.warnings || []) manualLogs.push(`警告：${warning}`)
            sendJson(res, 200, {
              ok: result.ok,
              partial: result.partial,
              deleted: result.deleted,
              skipped: result.skipped || 0,
              skippedCurrent: result.skippedCurrent || 0,
              orphan: result.orphan || 0,
              failed: result.failed || [],
              ghostsRemoved: result.ghostsRemoved || 0,
              deletedIds: Array.isArray(result.deletedIds) ? result.deletedIds : [],
              ghostIds: Array.isArray(result.ghostIds) ? result.ghostIds : [],
              ghostIdsRemoved: Array.isArray(result.ghostIdsRemoved) ? result.ghostIdsRemoved : [],
              ghostIdsPending: Array.isArray(result.ghostIdsPending) ? result.ghostIdsPending : [],
              bytes: result.bytes,
              cached: result.cached || 0,
              registry: result.registry,
              pendingCleanup: result.pendingCleanup || 0,
              warnings: result.warnings || [],
              logs: manualLogs,
              aborted: Boolean(result.aborted),
              error: result.ok ? undefined : (result.error || (result.partial ? '部分会话已删除，但注册表或状态文件没写成功，已记录待补清' : (result.failed && result.failed.length > 0 ? `有 ${result.failed.length} 个会话删除失败` : '删除未完成'))),
            })
            return
          }
          if (req.method === 'GET' && action === 'doctor') {
            sendJson(res, 200, { ok: true, report: doctorScan(paths) })
            return
          }
          if (req.method === 'GET' && (action === 'insights' || action === 'forecast')) {
            let days = 7
            try { days = Number(new URL(req.url, 'http://localhost').searchParams.get('days') || 7) } catch {}
            days = Number.isInteger(days) && days >= 1 && days <= 90 ? days : 7
            const payload = action === 'insights'
              ? buildInsights(paths, { ...effectiveConfig, workspaceRules }, days, Date.now(), ctx)
              : buildForecast(paths, { ...effectiveConfig, workspaceRules }, Date.now(), ctx)
            sendJson(res, payload.ok ? 200 : 200, payload)
            return
          }
          if (req.method === 'POST' && action === 'fix') {
            const lease = await acquireLock(paths, logger)
            if (!lease) {
              sendJson(res, 409, { ok: false, error: '另一个实例正在清理，稍后再试' })
              return
            }
            let result
            try { result = await doctorFix(paths, logger, undefined, { ctx, lease }) } finally { await lease.release() }
            sendJson(res, result.aborted ? 409 : (result.registryUnavailable ? 503 : (result.ok ? 200 : 500)), {
              ok: Boolean(result.ok),
              partial: Boolean(result.registryUnavailable || result.remainingGhosts > 0 || (!result.ok && (result.cacheRemoved > 0 || result.dirsRemoved > 0 || result.ghostsRemoved > 0))),
              aborted: Boolean(result.aborted),
              error: result.ok ? undefined : (result.errors?.[0] || result.error || '体检修复未完全成功'),
              warnings: result.warnings || [],
              result,
            })
            return
          }
          if (req.method === 'GET' && action === 'stats') {
            const scan = scanSessions(paths)
            if (scan.complete === false) {
              sendJson(res, 200, {
                ok: false,
                blocked: true,
                complete: false,
                scanErrors: scan.errors || [],
                error: '会话目录扫描不完整，读取失败',
              })
              return
            }
            const snap = cachedSnapshot(paths)
            let totalBytes = 0
            let oldest = 0
            let newest = 0
            const sessions = snap.length
            for (const item of snap) {
              totalBytes += item.size
              if (!oldest || item.mtime < oldest) oldest = item.mtime
              if (item.mtime > newest) newest = item.mtime
            }
            let archived = 0
            try {
              const { json } = readRegistry(paths)
              archived = Array.isArray(json?.global?.archivedSessionIds) ? json.global.archivedSessionIds.length : 0
            } catch {}
            let freeBytes = null
            try {
              const st = statfsSync(paths.sessions)
              freeBytes = Number(st.bavail) * Number(st.bsize)
            } catch {}
            let trashItems = 0
            let trashBytes = 0
            let invalidTrashItems = 0
            try {
              for (const entry of listTrashEntries(paths.trash)) {
                trashItems += 1
                if (!entry.valid) invalidTrashItems += 1
                trashBytes += dirSizeDeep(entry.dir)
              }
            } catch {}
            sendJson(res, 200, {
              ok: true, sessions, archived, totalBytes, oldest, newest, freeBytes, trashItems, trashBytes, invalidTrashItems,
            })
            return
          }
          if (req.method === 'GET' && action === 'trash') {
            const items = []
            let legacy = 0
            let totalBytes = 0
            for (const entry of listTrashEntries(paths.trash)) {
              try {
                const movedAt = Number.isFinite(entry.at) && entry.at > 0 ? entry.at : statSync(entry.dir).mtimeMs
                let ageDays = 0
                try { ageDays = Math.max(0, Math.floor((Date.now() - movedAt) / 86_400_000)) } catch {}
                const size = dirSizeDeep(entry.dir)
                totalBytes += size
                if (!entry.valid) {
                  items.push({ name: entry.name, id: '(损坏)', workspace: '无法识别', ageDays, at: movedAt, size, legacy: false, valid: false, reason: entry.reason })
                  continue
                }
                if (entry.legacy) legacy += 1
                items.push({ name: entry.name, id: entry.id, workspace: entry.workspace, ageDays, at: movedAt, size, legacy: entry.legacy, valid: true })
              } catch {}
            }
            items.sort((a, b) => (b.legacy === a.legacy ? String(b.name).localeCompare(String(a.name)) : (a.legacy ? -1 : 1)))
            sendJson(res, 200, { ok: true, items, totalItems: items.length, legacy, totalBytes })
            return
          }
          if (req.method === 'POST' && action === 'trash-purge') {
            const lines = []
            const capture = { info: (m) => lines.push(m), warn: (m) => lines.push(m) }
            const lease = await acquireLock(paths, capture)
            if (!lease) {
              sendJson(res, 409, { ok: false, error: '另一个实例正在清理，稍后再试' })
              return
            }
            let result
            try { result = await emptyTrash(paths, body, capture, { lease }) } finally { await lease.release() }
            invalidateSnapshot()
            if ((result.error || result.abortedReason) && lines.length === 0) lines.push(result.error || result.abortedReason)
            sendJson(res, result.ok ? 200 : (result.aborted ? 409 : (result.failed && result.failed.length > 0 ? 500 : 400)), {
              ok: result.ok, removed: result.removed || 0, bytes: result.bytes || 0, failed: result.failed || [], logs: lines,
              aborted: Boolean(result.aborted),
              error: result.ok ? undefined : (result.error || result.abortedReason || '隔离区清理未完成'),
            })
            return
          }
          if (req.method === 'POST' && action === 'restore') {
            const lease = await acquireLock(paths, logger)
            if (!lease) {
              sendJson(res, 409, { ok: false, error: '另一个实例正在清理，稍后再试' })
              return
            }
            let result
            try { result = await restoreFromTrash(paths, String(body && body.name || ''), restoreProtectHours, undefined, { ctx, logger, lease }) } finally { await lease.release() }
            sendJson(res, result.ok ? 200 : (result.invalid ? 400 : (result.unavailable ? 503 : (result.aborted ? 409 : (result.rolledBack === false ? 500 : 409)))), result.ok || result.error ? result : { ...result, error: '恢复未完成' })
            return
          }
          sendJson(res, 404, { ok: false, error: '未知操作' })
        } catch (error) {
          sendJson(res, Number.isInteger(error?.status) ? error.status : 500, { ok: false, error: String(error?.message ?? error) })
        }
  }
}

/** 向宿主注册需要登录的设置面板 API；鉴权交给 DSH 的路由准入。 */
export function registerApiRoutes({ ctx, webServer, effectiveConfig, protectionErrors, paths, logger, scheduleState }) {
  const handler = createApiHandler({ ctx, effectiveConfig, protectionErrors, paths, logger, scheduleState })
  const registerRoutes = () => webServer.register({
    kind: 'prefix',
    path: '/auto-archive-cleaner',
    auth: 'required',
    handler,
  })
  if (typeof ctx.effect === 'function') ctx.effect(registerRoutes, 'auto-archive-cleaner: settings api')
  else registerRoutes()
}

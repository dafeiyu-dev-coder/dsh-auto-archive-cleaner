import { existsSync, rmSync, statfsSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { normalize, formatSize, liveSessionIds, fireWebhook } from './util.js'
import { readRegistry, readState, updateState, getWorkspaceRegistry, createRegistryClient, usageDayKey, upsertUsageSample } from './store.js'
import { scanSessions, sessionLogMtime, findSessionLog, dirSizeDeep, dirSize, wsInfoFromProjcache, removeProjcache, pruneEmptyWorkspaceDirs, invalidateSnapshot } from './sessions.js'
import { compileProtection, filterProtected } from './protection.js'
import { purgeTrash, moveToTrash } from './trash.js'
import { resolveRule, canonicalWorkspacePath } from './rules.js'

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

/** lease 存在时返回一个在锁失效时抛出 LOCK_LOST 的 guard；否则返回 null。 */
function leaseGuardFor(lease) {
  if (!lease || typeof lease.assertHeld !== 'function') return null
  return () => {
    try { lease.assertHeld() } catch (error) { throw tagLeaseLost(error) }
  }
}

async function cleanup(logger, options, paths, deps = {}) {
  const { graceHours, dryRun, idleDays, idleIncludeActive, maxDeletesPerRun, keepRecent, protect, trashDays, maxTotalMB, maxTotalGB, minFreeGB, autoArchiveDays, protectActiveMinutes = 5, restoreProtectHours = 24, notifyWebhook = '', notifyWebhookIncludeIds = false, workspaceRules = [], workspaceRulesInvalid = false } = options
  const ctx = deps.ctx
  const lease = deps.lease || null
  const guard = leaseGuardFor(lease)
  const leaseLostNow = () => {
    if (!guard) return false
    try { guard(); return false } catch { return true }
  }
  const toTrash = trashDays > 0
  const registry = deps.registry || createRegistryClient(ctx, logger, { lease })
  const registryReady = typeof registry.available === 'function' ? registry.available() : Boolean(getWorkspaceRegistry(ctx))
  // 每轮按原因记账：面板据此解释「为什么没删」
  const reasons = { active: 0, currentSession: 0, whitelist: 0, backoff: 0, orphan: 0, failed: 0, overLimit: 0, restored: 0, workspaceRule: 0 }
  const details = []
  const warnings = []
  const currentIds = liveSessionIds(ctx)
  let inGrace = 0
  let nextDueAt = null
  const pushDetail = (id, action, reason, size = 0) => {
    const info = workspaceIndex.get(id)
    details.push({ id, action, reason, size, workspace: info ? (info.title || info.path || '') : '' })
  }
  const runSummary = (extra = {}) => ({
    at: Date.now(), kind: 'auto', deleted: 0, bytes: 0, reasons: { ...reasons }, inGrace, nextDueAt, toTrash, ...extra,
  })
  // 当前所有会话的总占用/数量，用于当日 usageHistory 样本（实时统计，删除后的最终写入也能拿到最新值）。
  // 注意：dirs 在运行锁/规则/注册表等前置检查之后才初始化；只有 normal 轮次（传了 usageAtMs）才会调用到这里。
  const usagePointAt = (atMs) => {
    let totalBytes = 0
    let sessions = 0
    for (const dir of dirs.values()) {
      if (existsSync(dir) && findSessionLog(dir)) {
        sessions += 1
        totalBytes += dirSizeDeep(dir)
      }
    }
    return { day: usageDayKey(atMs), at: atMs, totalBytes, sessions }
  }
  // usageAtMs 只在“非 dryRun、扫描完整、未被拦下”的正常轮次里传入：
  // 此时在同一笔状态写入里同时保存 lastRun 与当日 usageHistory 样本（同一天替换不重复）。
  const persistLastRun = async (summary, usageAtMs = null) => {
    if (dryRun) return
    try {
      await updateState(paths, (st) => {
        const next = { ...st, lastRun: summary }
        if (Number.isFinite(usageAtMs)) next.usageHistory = upsertUsageSample(st, usagePointAt(usageAtMs))
        return next
      }, logger)
    } catch {}
  }
  // 运行锁在进入时已失效：不做任何读取/写入/通知，直接按约定中止。
  if (guard) {
    try { guard() } catch {
      const run = { at: Date.now(), kind: 'auto', deleted: 0, bytes: 0, reasons: { ...reasons }, inGrace, nextDueAt, toTrash, note: ABORT_REASON, aborted: true }
      return {
        ok: false, partial: false, aborted: true, abortedReason: ABORT_REASON, error: ABORT_REASON,
        deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, webhook: null,
        inGrace, nextDueAt, cached: 0, registry: { changed: false, ok: false, reason: 'aborted', available: registryReady },
        warnings: [ABORT_REASON], stateSaved: false, deletedIds: [],
      }
    }
  }
  if (workspaceRulesInvalid) {
    const note = '工作区规则配置无效，自动清理已停用'
    const run = runSummary({ note })
    if (!dryRun) await persistLastRun(run)
    return { deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, note, inGrace, nextDueAt, warnings: [note], ok: false, partial: false, blocked: true, error: note, deletedIds: [] }
  }
  const service = getWorkspaceRegistry(ctx)
  if (!existsSync(paths.registry) && !service) {
    logger?.info?.(`auto-archive-cleaner: 本机没有 ${paths.registry}，跳过`)
    const run = runSummary({ note: 'registry 不存在' })
    await persistLastRun(run)
    return { deleted: 0, bytes: 0, reasons, details, summary: run, warnings, ok: true, partial: false, deletedIds: [] }
  }
  let ids = []
  const workspaceIndex = new Map()
  let loaded = false
  // 运行中的状态以宿主服务为准；服务不可用时读取磁盘快照做展示/预览（不做任何直接写入）。
  if (service && typeof service.list === 'function') {
    try {
      const archived = service.archivedSessionIds
      const rows = await Promise.resolve(service.list())
      if (Array.isArray(rows)) {
        ids = Array.isArray(archived) ? archived.slice() : []
        for (const row of rows) {
          if (!row || !Array.isArray(row.sessionIds)) continue
          for (const sid of row.sessionIds) workspaceIndex.set(normalize(sid), { path: row.path || '', title: row.title || '' })
        }
        loaded = true
      }
    } catch (error) {
      logger?.warn?.(`auto-archive-cleaner: 读取 workspaceRegistry 失败，尝试读快照：${error?.message ?? error}`)
    }
  }
  if (!loaded) {
    try {
      const { json } = readRegistry(paths)
      ids = Array.isArray(json?.global?.archivedSessionIds) ? json.global.archivedSessionIds.slice() : []
      const rows = json?.tables?.workspaces
      if (rows && typeof rows === 'object') {
        for (const row of Object.values(rows)) {
          if (!row || !Array.isArray(row.sessionIds)) continue
          for (const sid of row.sessionIds) workspaceIndex.set(normalize(sid), { path: row.path || '', title: row.title || '' })
        }
      }
      loaded = true
    } catch (error) {
      // 注册表文件存在却读不出来：不能当作「没有归档会话」静默成功，必须让调用方知道本轮被拦下。
      const note = `读不到 workspace.json：${error?.message ?? error}`
      logger?.warn?.(`auto-archive-cleaner: ${note}`)
      warnings.push(note)
      const run = runSummary({ note })
      await persistLastRun(run)
      return { deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, note, inGrace, nextDueAt, warnings, ok: false, partial: false, blocked: true, error: note, deletedIds: [] }
    }
  }

  const state = readState(paths)
  const dirs = scanSessions(paths)
  if (dirs.complete === false) {
    const note = `会话目录扫描不完整，本轮暂停所有清理：${(dirs.errors || [])[0] || '部分目录不可读'}`
    warnings.push(note)
    logger?.warn?.(`auto-archive-cleaner: ${note}`)
    const run = runSummary({ note })
    await persistLastRun(run)
    return { deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, note, scanErrors: dirs.errors || [], inGrace, nextDueAt, warnings, ok: false, partial: false, blocked: true, error: note, deletedIds: [] }
  }
  // 以下状态跨越多个破坏性步骤，便于在中止时如实汇报「已经完成的部分」。
  let pendingLeft = Array.isArray(state.pendingCleanup) ? state.pendingCleanup.slice() : []
  let deleted = 0
  let bytes = 0
  let planned = 0
  let deletedIds = []
  const deletedDirNames = new Map()
  let sideEffects = false
  let registryResult = { changed: false, reason: 'none', ok: true }
  let cached = 0
  let webhookResult = null
  // 运行锁在任意步骤失效：停止后续一切破坏性动作，只尽力保存已完成的真实副作用并返回 aborted。
  const finishAborted = async (reason) => {
    const keys = deletedIds.map(normalize).filter(Boolean)
    const nextPending = [...new Set([...pendingLeft, ...keys])]
    let stateSaved = false
    try {
      const res = await updateState(paths, (st) => {
        const nextSeen = { ...(st.seen || {}) }
        const nextRetry = { ...(st.retry || {}) }
        const nextRestored = { ...(st.restored || {}) }
        for (const key of keys) {
          delete nextSeen[key]
          delete nextRetry[key]
          delete nextRestored[key]
        }
        return { ...st, seen: nextSeen, retry: nextRetry, restored: nextRestored, pendingCleanup: nextPending }
      }, logger)
      stateSaved = Boolean(res?.ok)
    } catch {
      stateSaved = false
    }
    warnings.push(reason)
    if (!stateSaved) warnings.push('运行中止后的待补清记录未能写入状态文件，请检查状态文件写入权限')
    const run = {
      at: Date.now(), kind: 'auto', deleted, bytes, reasons: { ...reasons }, inGrace, nextDueAt, toTrash, note: reason, aborted: true,
    }
    if (!dryRun) {
      try { await updateState(paths, (st) => ({ ...st, lastRun: run }), logger) } catch {}
    }
    logger?.warn?.(`auto-archive-cleaner: ${reason}，本轮已中止（已删除 ${deleted} 个会话，待补清 ${nextPending.length} 个）`)
    return {
      ok: false, partial: Boolean(sideEffects || deleted > 0), aborted: true, abortedReason: reason, error: reason,
      deleted, bytes, planned, reasons, details, summary: run, webhook: null,
      inGrace, nextDueAt, cached, registry: registryResult, warnings, stateSaved, deletedIds: deletedIds.slice(),
    }
  }
  const restoreMs = Math.max(0, Number(restoreProtectHours) || 0) * 3_600_000
  const restored = state.restored && typeof state.restored === 'object' ? state.restored : {}
  const restoredActive = new Set()
  const isRestoreProtected = (id) => {
    const ts = Number(restored[normalize(id)])
    if (!(restoreMs > 0 && Number.isFinite(ts) && ts > 0)) return false
    if (Date.now() - ts >= restoreMs) return false
    restoredActive.add(normalize(id))
    return true
  }
  // 失败关闭：白名单里的 ids 是正则，写错了不能悄悄退化成子串匹配或忽略。
  // 在 pendingCleanup / 隔离区过期清理 / seen 写入之前拦下，本轮不删除也不改动任何会话。
  const protection = compileProtection(protect)
  if (protection.errors.length > 0) {
    const note = `白名单配置有误，本轮暂停所有清理：${protection.errors.join('；')}`
    logger?.warn?.(`auto-archive-cleaner: ${note}`)
    const run = runSummary({ note })
    await persistLastRun(run)
    return { deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, note, configErrors: protection.errors, inGrace, nextDueAt, warnings, ok: false, partial: false, blocked: true, error: note, deletedIds: [] }
  }
  // 上一轮删了目录但注册表没来得及清：优先通过宿主服务补清，避免留下幽灵条目
  // 目录又出现了说明它已经被恢复/放回：绝不能再按旧 pending 把注册表条目删掉。
  pendingLeft = pendingLeft.filter((id) => !dirs.has(normalize(id)))
  if (leaseLostNow()) return await finishAborted(ABORT_REASON)
  if (pendingLeft.length > 0 && !dryRun) {
    if (!registryReady) {
      warnings.push('workspaceRegistry 服务不可用，上一轮待补清条目本轮跳过')
    } else {
      try {
        const pendingResult = await registry.remove(pendingLeft)
        if (pendingResult.ok) {
          if (pendingResult.changed) {
            sideEffects = true
            logger?.info?.(`auto-archive-cleaner: 补清上一轮遗留的 ${pendingLeft.length} 个注册表条目`)
          }
          const cleared = await updateState(paths, (st) => ({ ...st, pendingCleanup: [] }), logger, guard)
          if (cleared?.ok) {
            pendingLeft = []
            state.pendingCleanup = []
          } else {
            warnings.push('上一轮待补清记录已清理，但清空待补清列表未能写入状态文件，下一轮会重试')
          }
        } else {
          warnings.push(`上一轮待补清条目未完成：${pendingResult.reason || 'workspaceRegistry 忙或失败'}`)
        }
      } catch (error) {
        if (isLeaseLost(error)) return await finishAborted(ABORT_REASON)
        warnings.push(`上一轮待补清条目未完成：${error?.message ?? error}`)
      }
    }
  }
  const now = Date.now()
  // 隔离区过期清理与是否有删除无关，每轮都跑（只涉及插件自己的隔离区，不经工作区注册表）
  if (!dryRun && maxDeletesPerRun !== 0) {
    if (leaseLostNow()) return await finishAborted(ABORT_REASON)
    const purged = await purgeTrash(paths, trashDays, logger, { lease })
    if (purged && typeof purged === 'object') {
      if (purged.removed > 0) sideEffects = true
      if (purged.aborted) return await finishAborted(ABORT_REASON)
      if (Array.isArray(purged.failed) && purged.failed.length > 0) {
        warnings.push(`隔离区过期清理有 ${purged.failed.length} 个条目失败`)
      }
    }
  }
  // 工作区归属与有效规则（只读、按会话缓存）。没有配置工作区规则时完全沿用全局参数。
  const ruleCache = new Map()
  const infoOf = (id) => {
    let info = workspaceIndex.get(id)
    if ((!info || !info.path) && dirs.has(id)) {
      const fromCache = wsInfoFromProjcache(paths, id, basename(dirs.get(id)))
      if (fromCache && fromCache.path) {
        info = { path: fromCache.path, title: info?.title || fromCache.title || '' }
        workspaceIndex.set(id, info)
      }
    }
    return info || { path: '', title: '' }
  }
  const workspaceKeyOf = (id) => canonicalWorkspacePath(infoOf(id).path) || ''
  const ruleOf = (id) => {
    if (ruleCache.has(id)) return ruleCache.get(id)
    const rule = resolveRule({ graceHours, idleDays, autoArchiveDays, keepRecent }, workspaceRules, infoOf(id).path)
    ruleCache.set(id, rule)
    return rule
  }
  const graceMs = graceHours * 3_600_000
  let seen = {}
  const eligible = []
  let newlySeen = 0
  const computeSeen = (baseSeen) => {
    let nextNew = 0
    let nextGrace = 0
    let nextDue = null
    const computed = {}
    for (const id of ids) {
      const key = normalize(id)
      let first = Number(baseSeen[key])
      // 系统时间被改过时可能留下“未来时间戳”：当成现在重新计宽限期，避免永远不删或立刻删
      if (Number.isFinite(first) && first > now + 60_000) first = now
      const rule = workspaceRules.length ? ruleOf(key) : { never: false, graceHours }
      const itemGraceMs = rule.graceHours * 3_600_000
      if (rule.never) {
        computed[key] = Number.isFinite(first) && first > 0 && first <= now + 60_000 ? first : now
        continue
      }
      if (!Number.isFinite(first) || first <= 0) {
        // 第一次看到：只登记，满宽限期才删
        computed[key] = now
        nextNew += 1
        if (itemGraceMs > 0) {
          nextGrace += 1
          const due = now + itemGraceMs
          if (nextDue === null || due < nextDue) nextDue = due
        }
        continue
      }
      computed[key] = first
      if (now - first >= itemGraceMs) eligible.push(id)
      else if (itemGraceMs > 0) {
        nextGrace += 1
        const due = first + itemGraceMs
        if (nextDue === null || due < nextDue) nextDue = due
      }
    }
    newlySeen = nextNew
    inGrace = nextGrace
    nextDueAt = nextDue
    return computed
  }
  if (!dryRun) {
    await updateState(paths, (st) => {
      seen = computeSeen(st.seen || {})
      // 与旧版一致：seen 只保留当前仍在归档集合里的会话，取消归档/被删除后旧宽限计时立即失效。
      return { ...st, seen }
    }, logger)
  } else {
    seen = computeSeen(state.seen || {})
  }

  // 用真实目录名（header.id）查投影缓存；注册表里缺少该会话时也能靠 identity.cwd 还原工作区。
  const hydrateWorkspaceIndex = (list) => {
    const hasWs = Array.isArray(protect?.workspaces) && protect.workspaces.length > 0
    const hasTitles = Array.isArray(protect?.titles) && protect.titles.length > 0
    if (!protect || (!hasWs && !hasTitles)) return
    for (const id of list) {
      if (workspaceIndex.has(id)) continue
      const dir = dirs.get(id)
      const info = wsInfoFromProjcache(paths, id, dir ? basename(dir) : null)
      if (info) workspaceIndex.set(id, info)
    }
  }

  // 规则二：多久没动过就删（只处理非归档会话；归档的走上面的宽限期）
  const totalLimitBytes = maxTotalGB > 0 ? maxTotalGB * 1024 ** 2 * 1024 : maxTotalMB * 1048576
  const idleEnabled = idleIncludeActive && (idleDays > 0 || workspaceRules.some((r) => r.idleDays > 0))
  // keepRecent 是“该工作区最近写入的 N 个会话”，不是“本轮已到期候选里的最近 N 个”。
  // 先把工作区全部仍未归档且有日志的会话按 mtime 排序取出保留集，再由闲置/容量/自动归档三条路径共用，
  // 这样较早但未到期的活跃会话也占保留名额，既与文档一致，也避免预测与实际清理口径漂移。
  const archivedForKeep = new Set(ids.map(normalize))
  const recentByWorkspace = new Map()
  for (const [id, dir] of dirs) {
    if (archivedForKeep.has(id) || !findSessionLog(dir)) continue
    const key = workspaceKeyOf(id)
    if (!recentByWorkspace.has(key)) recentByWorkspace.set(key, [])
    recentByWorkspace.get(key).push({ id, mtime: sessionLogMtime(dir) || 0 })
  }
  const keepRecentKept = new Set()
  for (const group of recentByWorkspace.values()) {
    const n = ruleOf(group[0].id).keepRecent
    if (n > 0) group.slice().sort((x, y) => y.mtime - x.mtime).slice(0, n).forEach((x) => keepRecentKept.add(x.id))
  }
  const applyKeepRecent = (list) => list.filter((item) => !keepRecentKept.has(item.id))
  const idle = []
  if (idleEnabled) {
    const archivedKeys = new Set(ids.map(normalize))
    for (const [id, dir] of dirs) {
      if (archivedKeys.has(id)) continue
      const rule = ruleOf(id)
      if (rule.never || !(rule.idleDays > 0)) continue
      const mtime = sessionLogMtime(dir)
      const effective = mtime && mtime > now ? now : mtime
      if (effective && now - effective >= rule.idleDays * 86_400_000) {
        if (isRestoreProtected(id)) continue
        idle.push({ id, mtime: effective })
      }
    }
  }
  const idleIds = applyKeepRecent(idle).map((x) => x.id)

  // 容量规则：全局 + 工作区独立上限，按最旧优先逐个判断。
  const quotaTargets = []
  if ((totalLimitBytes > 0 || minFreeGB > 0 || workspaceRules.some((r) => r.maxTotalMB > 0)) && dirs.size > 0) {
    const sessionDirs = new Map([...dirs].filter(([, d]) => findSessionLog(d)))
    const sizes = new Map(); let totalBytes = 0; const wsBytes = new Map()
    for (const [id, dir] of sessionDirs) {
      const size = dirSizeDeep(dir); sizes.set(id, size); totalBytes += size
      const key = workspaceKeyOf(id); wsBytes.set(key, (wsBytes.get(key) || 0) + size)
    }
    let freeBytes = null
    try { const st = statfsSync(paths.sessions); freeBytes = Number(st.bavail) * Number(st.bsize) } catch {}
    const overTotal = totalLimitBytes > 0 && totalBytes > totalLimitBytes
    const lowFree = minFreeGB > 0 && freeBytes !== null && freeBytes < minFreeGB * 1024 ** 3
    const needBytes = Math.max(overTotal ? totalBytes - totalLimitBytes : 0, lowFree ? minFreeGB * 1024 ** 3 - freeBytes : 0)
    const workspaceNeeds = []
    for (const [key, bytes] of wsBytes) {
      const sample = [...sessionDirs.keys()].find((id) => workspaceKeyOf(id) === key)
      const rule = sample ? ruleOf(sample) : null
      if (rule && rule.maxTotalMB > 0 && bytes > rule.maxTotalMB * 1048576) workspaceNeeds.push({ key, needBytes: bytes - rule.maxTotalMB * 1048576, label: '工作区容量上限' })
    }
    if (needBytes > 0 || workspaceNeeds.length > 0) {
      const archivedAll = new Set(ids.map(normalize))
      let candidates = [...sessionDirs.entries()].filter(([id]) => !archivedAll.has(id))
        .map(([id]) => ({ id, size: sizes.get(id) || 0, mtime: sessionLogMtime(dirs.get(id)) || 0 })).filter((c) => c.size > 0)
      candidates = applyKeepRecent(candidates)
      if (protect) hydrateWorkspaceIndex(candidates.map((c) => c.id))
      const allowed = protect ? new Set(filterProtected(candidates.map((c) => ({ id: c.id, label: '容量上限' })), protect, workspaceIndex, protection).map((x) => x.id)) : null
      const quotaRetry = state.retry && typeof state.retry === 'object' ? state.retry : {}
      const evaluated = new Set(); const picked = new Map()
      const consider = (list, need, label) => {
        let freed = 0
        for (const c of list.slice().sort((x, y) => x.mtime - y.mtime)) {
          if (freed >= need) break
          if (evaluated.has(c.id)) continue
          evaluated.add(c.id)
          if (ruleOf(c.id).never) { reasons.workspaceRule += 1; pushDetail(c.id, 'skip', '工作区规则禁止自动清理'); continue }
          if (allowed && !allowed.has(c.id)) { reasons.whitelist += 1; pushDetail(c.id, 'skip', '命中白名单'); continue }
          if (isRestoreProtected(c.id)) { pushDetail(c.id, 'skip', '刚恢复，仍在恢复保护期内'); continue }
          if (Number(quotaRetry[c.id]) > now) { reasons.backoff += 1; pushDetail(c.id, 'skip', '上次删除失败，退避中'); continue }
          if (currentIds.has(c.id)) { reasons.currentSession += 1; pushDetail(c.id, 'skip', '当前正在使用的会话'); continue }
          const mt = sessionLogMtime(dirs.get(c.id)) || 0
          if (protectActiveMinutes > 0 && mt > 0 && now - mt < protectActiveMinutes * 60_000) { reasons.active += 1; pushDetail(c.id, 'skip', '最近有写入'); continue }
          quotaTargets.push({ id: c.id, label }); picked.set(c.id, c.size); freed += c.size
        }
      }
      if (needBytes > 0) consider(candidates, needBytes, '容量上限')
      for (const ws of workspaceNeeds) {
        let already = 0
        for (const [id, size] of picked) if (workspaceKeyOf(id) === ws.key) already += size
        if (already < ws.needBytes) consider(candidates.filter((c) => workspaceKeyOf(c.id) === ws.key), ws.needBytes - already, ws.label)
      }
    }
  }

  // 自动归档：太久没动的会话先移进归档列表，让侧栏清爽；文件保留，之后按宽限期处理
  const autoArchivedKeys = new Set()
  const autoArchiveFailedKeys = new Set()
  if (maxDeletesPerRun !== 0 && (autoArchiveDays > 0 || workspaceRules.some((r) => r.autoArchiveDays > 0))) {
    const archivedKeys = new Set(ids.map(normalize))
    let toArchive = []
    for (const [id, dir] of dirs) {
      if (archivedKeys.has(id)) continue
      const rule = ruleOf(id)
      if (rule.never || !(rule.autoArchiveDays > 0)) continue
      const mtime = sessionLogMtime(dir)
      if (!mtime || mtime > now) continue
      if (now - mtime < rule.autoArchiveDays * 86_400_000) continue
      if (isRestoreProtected(id)) continue
      toArchive.push(id)
    }
    toArchive = applyKeepRecent(toArchive.map((id) => ({ id, mtime: sessionLogMtime(dirs.get(id)) || 0 }))).map((x) => x.id)
    if (protect) {
      hydrateWorkspaceIndex(toArchive)
      toArchive = filterProtected(toArchive.map((id) => ({ id, label: '自动归档' })), protect, workspaceIndex, protection).map((x) => x.id)
    }
    const keep = toArchive
    if (keep.length > 0 && dryRun) {
      logger?.info?.(`auto-archive-cleaner: [dryRun] 将自动归档 ${keep.length} 个会话`)
    } else if (keep.length > 0 && !registryReady) {
      const note = 'workspaceRegistry 服务不可用，本轮跳过自动归档与删除'
      warnings.push(note)
      logger?.warn?.(`auto-archive-cleaner: ${note}`)
    } else if (keep.length > 0) {
      try {
        if (leaseLostNow()) return await finishAborted(ABORT_REASON)
        // 写回归档集合的是原始目录名（header.id），不是归一化 key。
        const result = await registry.archive(keep.map((id) => basename(dirs.get(id))))
        if (result.archived && result.archived.length > 0) {
          sideEffects = true
          invalidateSnapshot()
          const stamp = Date.now()
          const archivedKeysNow = result.archived.map(normalize)
          for (const key of archivedKeysNow) autoArchivedKeys.add(key)
          try {
            await updateState(paths, (st) => {
              const nextSeen = { ...st.seen }
              for (const key of archivedKeysNow) {
                const old = Number(nextSeen[key])
                if (!Number.isFinite(old) || old <= 0 || old > stamp + 60_000) nextSeen[key] = stamp
              }
              return { ...st, seen: nextSeen }
            }, logger, guard)
          } catch (error) {
            if (isLeaseLost(error)) return await finishAborted(ABORT_REASON)
            warnings.push(`自动归档后的状态写入失败：${error?.message ?? error}`)
          }
          logger?.info?.(`auto-archive-cleaner: 自动归档 ${result.added} 个超过设定天数没动的会话`)
        }
        const failedIds = Array.isArray(result.failedIds) ? result.failedIds : []
        if (failedIds.length > 0) {
          reasons.failed += failedIds.length
          for (const raw of failedIds) {
            autoArchiveFailedKeys.add(normalize(raw))
            pushDetail(normalize(raw), 'skip', '自动归档失败，下一轮重试')
          }
          warnings.push(`自动归档失败 ${failedIds.length} 个：${(result.errors || [])[0] || 'workspaceRegistry 拒绝'}`)
        } else if (!result.ok && !result.changed) {
          warnings.push(`自动归档未完成：${result.reason || 'workspaceRegistry 失败'}`)
        }
      } catch (error) {
        if (isLeaseLost(error)) return await finishAborted(ABORT_REASON)
        warnings.push(`自动归档失败：${error?.message ?? error}`)
        logger?.warn?.(`auto-archive-cleaner: 自动归档失败：${error?.message ?? error}`)
      }
    }
  }
  if (leaseLostNow()) return await finishAborted(ABORT_REASON)

  const eligibleKeys = new Set(eligible.map(normalize))
  const seenTargets = new Set()
  const allTargets = []
  for (const t of [
    ...eligible.map((id) => ({ id: normalize(id), label: `归档宽限 ${workspaceRules.length ? ruleOf(normalize(id)).graceHours : graceHours}h 已到` })),
    ...idleIds.filter((id) => !eligibleKeys.has(id)).map((id) => ({ id, label: `闲置 ${ruleOf(id).idleDays} 天` })),
    ...quotaTargets,
  ]) {
    if (autoArchivedKeys.has(t.id) || autoArchiveFailedKeys.has(t.id)) continue
    if (seenTargets.has(t.id)) continue
    seenTargets.add(t.id)
    allTargets.push(t)
  }

  // 白名单：按会话 id 或所属工作区（路径/标题）保护，命中就永远不删
  hydrateWorkspaceIndex(allTargets.map((t) => t.id))
  const protectedTargets = protect ? filterProtected(allTargets, protect, workspaceIndex, protection) : allTargets
  const targets = protectedTargets
  const keptIds = new Set(protectedTargets.map((t) => t.id))
  for (const t of allTargets) {
    if (keptIds.has(t.id)) continue
    reasons.whitelist += 1
    pushDetail(t.id, 'skip', '命中白名单')
  }
  const skippedProtected = allTargets.length - protectedTargets.length
  if (skippedProtected > 0 && (targets.length > 0 || dryRun)) {
    logger?.info?.(`auto-archive-cleaner: ${skippedProtected} 个会话命中白名单，跳过`)
  }
  reasons.restored = restoredActive.size

  if (targets.length === 0) {
    if (ids.length > 0 && (newlySeen > 0 || inGrace > 0 || dryRun)) {
      const dueText = nextDueAt === null ? '—' : new Date(nextDueAt).toLocaleString()
  logger?.info?.(`auto-archive-cleaner: 新登记 ${newlySeen} 个，${inGrace} 个归档会话在宽限期内，最早 ${dueText} 到期，暂不处理`)
    }
    const run = runSummary()
    await persistLastRun(run, now)
    return { deleted: 0, bytes: 0, reasons, details, summary: run, inGrace, nextDueAt, warnings, ok: warnings.length === 0, partial: false, deletedIds: [] }
  }

  // ---------- 只读规划：所有保护/退避/活跃/孤儿判断都在这里完成 ----------
  // 预览与真实执行共用这份判断；被保护的目标先剔除，不占单轮上限名额，
  // 后续真正可删的会话才能补位。这一步绝不写盘。
  const retryMap = { ...state.retry }
  const failed = []
  const actionable = []
  for (const t of targets) {
    if (isRestoreProtected(t.id)) {
      pushDetail(t.id, 'skip', '刚恢复，仍在恢复保护期内')
      continue
    }
    if (Number(retryMap[t.id]) > now) {
      reasons.backoff += 1
      pushDetail(t.id, 'skip', '上次删除失败，退避中')
      continue
    }
    const dir = dirs.get(t.id)
    if (dir) {
      // 双保险一：刚被写过的会话本轮不动，避免删到正在使用的那条
      const logMtime = sessionLogMtime(dir) || 0
      if (protectActiveMinutes > 0 && logMtime > 0 && now - logMtime < protectActiveMinutes * 60_000) {
        reasons.active += 1
        pushDetail(t.id, 'skip', `最近 ${protectActiveMinutes} 分钟内有写入`)
        continue
      }
      // 双保险二：宿主 Session Store 里仍存活的会话 / 环境变量给出的当前会话，永不删
      if (currentIds.has(t.id)) {
        reasons.currentSession += 1
        pushDetail(t.id, 'skip', '当前正在使用的会话')
        continue
      }
      // 目录在但里面没有会话日志：不是会话目录，不动它，但也不能每轮静默重试
      if (!findSessionLog(dir)) {
        reasons.orphan += 1
        retryMap[t.id] = now + 30 * 60_000
        failed.push({ id: t.id, reason: '目录存在但没有会话日志' })
        pushDetail(t.id, 'skip', '目录里没有会话日志')
        continue
      }
    }
    actionable.push(t)
  }
  reasons.restored = restoredActive.size
  if (actionable.length === 0) {
    if (reasons.backoff > 0) logger?.info?.(`auto-archive-cleaner: ${reasons.backoff} 个会话上次删除失败，正在退避重试，稍后再试`)
    if (failed.length > 0) {
      const sample = failed.slice(0, 5).map((f) => f.id).join(', ')
      logger?.warn?.(
        `auto-archive-cleaner: ${failed.length} 个删除失败，30 分钟后再试（示例 ${sample}${failed.length > 5 ? ' …' : ''}），原因：${failed[0].reason}`,
      )
    }
    // 本轮规划出的退避（例如孤儿目录）也要落盘，否则下一轮还会反复 stat/告警。
    // lastRun 与当日 usage 样本与退避合并进同一次状态写入。
    const run = runSummary()
    if (!dryRun) {
      const plannedRetry = {}
      for (const [id, ts] of Object.entries(retryMap)) if (Number(ts) > now) plannedRetry[id] = ts
      await updateState(paths, (st) => {
        const nextRetry = {}
        for (const [id, ts] of Object.entries(plannedRetry)) if (Number(ts) > now) nextRetry[id] = ts
        for (const [id, ts] of Object.entries(st.retry || {})) if (!(id in retryMap) && Number(ts) > now) nextRetry[id] = ts
        return { ...st, retry: nextRetry, lastRun: run, usageHistory: upsertUsageSample(st, usagePointAt(now)) }
      }, logger)
    }
    return { deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, inGrace, nextDueAt, warnings, ok: warnings.length === 0, partial: false, deletedIds: [] }
  }

  // 注册表服务不可用：绝不先删文件留下无法自愈的悬空状态；dryRun 仍可正常预览。
  if (!dryRun && !registryReady) {
    const note = 'workspaceRegistry 服务不可用，本轮不删除任何会话'
    warnings.push(note)
    logger?.warn?.(`auto-archive-cleaner: ${note}`)
    for (const t of actionable) pushDetail(t.id, 'skip', 'workspaceRegistry 服务不可用')
    const run = runSummary({ note })
    await persistLastRun(run)
    return { deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, inGrace, nextDueAt, note, warnings, ok: false, partial: false, blocked: true, error: note, deletedIds: [] }
  }

  const limit = Number.isFinite(maxDeletesPerRun) && maxDeletesPerRun >= 0 ? Math.floor(maxDeletesPerRun) : 50
  if (limit === 0) {
    logger?.info?.(`auto-archive-cleaner: maxDeletesPerRun=0，本轮只观察，不删除（命中 ${actionable.length} 个）`)
    for (const t of actionable) {
      logger?.info?.(`auto-archive-cleaner: [观察] ${t.id}（${t.label}）`)
      pushDetail(t.id, 'skip', '只观察模式（maxDeletesPerRun=0）')
    }
    const run = runSummary()
    await persistLastRun(run, now)
    return { deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, inGrace, nextDueAt, warnings, ok: warnings.length === 0, partial: false, deletedIds: [] }
  }
  const batch = actionable.slice(0, limit)
  if (actionable.length > batch.length) {
    reasons.overLimit = actionable.length - batch.length
    for (const t of actionable.slice(limit, limit + 50)) pushDetail(t.id, 'defer', '超过单轮上限，下一轮处理')
    logger?.info?.(`auto-archive-cleaner: 本轮命中 ${actionable.length} 个，按上限 ${limit} 个只处理前 ${batch.length} 个，剩下的下一轮继续`)
  }
  planned = batch.filter((t) => dirs.has(t.id)).length
  const emptiedParents = new Set()
  for (const target of batch) {
    // 每个目标（以及其后的注册表/状态写入）动手前都确认运行锁仍然有效。
    if (leaseLostNow()) return await finishAborted(ABORT_REASON)
    const dir = dirs.get(target.id)
    if (!dir) {
      if (dryRun) { pushDetail(target.id, 'skip', '目录已不存在'); continue }
      deletedIds.push(target.id)
      continue
    }
    // 规划阶段已经通过同一套保护判断；这里只剩预览与真实落盘的分叉。
    if (dryRun) {
      const size = dirSize(dir)
      pushDetail(target.id, 'delete', target.label, size)
      logger?.info?.(`auto-archive-cleaner: [dryRun] 将删除 ${target.id}（${target.label}）${dir}`)
      continue
    }
    try {
      const size = dirSize(dir)
      if (trashDays > 0) moveToTrash(dir, paths.trash, basename(dir), logger)
      else rmSync(dir, { recursive: true, force: true })
      sideEffects = true
      deleted += 1
      bytes += size
      deletedIds.push(target.id)
      deletedDirNames.set(target.id, basename(dir))
      emptiedParents.add(dirname(dir))
      delete retryMap[target.id]
      pushDetail(target.id, 'delete', target.label, size)
    } catch (error) {
      reasons.failed += 1
      retryMap[target.id] = now + 30 * 60_000
      failed.push({ id: target.id, reason: String(error?.message ?? error) })
      pushDetail(target.id, 'skip', '删除失败：' + String(error?.message ?? error))
    }
  }

  if (failed.length > 0) {
    const sample = failed.slice(0, 5).map((f) => f.id).join(', ')
    logger?.warn?.(
      `auto-archive-cleaner: ${failed.length} 个删除失败，30 分钟后再试（示例 ${sample}${failed.length > 5 ? ' …' : ''}），原因：${failed[0].reason}`,
    )
  }
  // 有会话删除失败时本轮不是完整成功：把失败原因放进 warnings，API 调用方才能看到原因而不只是 ok:false。
  if (reasons.failed > 0) {
    const sample = failed.slice(0, 5).map((f) => f.id).join(', ')
    warnings.push(`${reasons.failed} 个会话删除失败（示例 ${sample}${reasons.failed > 5 ? ' …' : ''}），原因：${failed[0]?.reason ?? '未知'}`)
  }

  if (dryRun) return { deleted, bytes, planned: details.filter((d) => d.action === 'delete').length, reasons, details, summary: runSummary(), inGrace, nextDueAt, warnings, ok: true, partial: false, deletedIds: [] }

  if (leaseLostNow()) return await finishAborted(ABORT_REASON)
  if (deletedIds.length > 0) {
    try {
      const removed = await registry.remove(deletedIds, deletedDirNames)
      registryResult = removed && typeof removed === 'object' ? removed : { changed: false, ok: false, reason: 'workspaceRegistry 返回了无效结果' }
      if (registryResult.changed) sideEffects = true
    } catch (error) {
      if (isLeaseLost(error)) {
        registryResult = { changed: false, ok: false, reason: ABORT_REASON, aborted: true }
        return await finishAborted(ABORT_REASON)
      }
      registryResult = { changed: false, ok: false, reason: String(error?.message ?? error) }
    }
  }

  for (const id of deletedIds) {
    if (leaseLostNow()) return await finishAborted(ABORT_REASON)
    cached += removeProjcache(paths, id, deletedDirNames.get(id) || null)
  }

  if (leaseLostNow()) return await finishAborted(ABORT_REASON)
  pruneEmptyWorkspaceDirs(paths, logger, emptiedParents)
  invalidateSnapshot()

  const deletedKeys = new Set(deletedIds.map(normalize))
  const nextRetryPlanned = {}
  for (const [id, ts] of Object.entries(retryMap)) if (Number(ts) > now) nextRetryPlanned[id] = ts
  // 目录已删但注册表这轮没清成功：记下来，下一轮优先补清
  let nextPending = pendingLeft
  if (deletedIds.length > 0 && !registryResult.ok) {
    // 不截断：每一个已删但注册表未清干净的会话都必须保留待补清，否则其归档/工作区引用永远悬空。
    nextPending = [...new Set([...pendingLeft, ...deletedIds.map(normalize)])]
  }
  const labelById = new Map(targets.map((x) => [x.id, x.label]))
  const idleDeleted = deletedIds.filter((id) => String(labelById.get(id) || '').startsWith('闲置')).length
  const summary = {
    at: Date.now(),
    kind: 'auto',
    deleted,
    bytes,
    idle: idleDeleted,
    reasons: { ...reasons },
    ids: deletedIds.slice(0, 50),
    inGrace,
    nextDueAt,
    toTrash,
  }
  let stateSaved = false
  let stateResult = null
  try {
    stateResult = await updateState(paths, (st) => {
      const nextSeen = { ...st.seen }
      for (const key of deletedKeys) delete nextSeen[key]
      // 保留本轮之外刚由宿主事件登记的新 seen；同时清掉恢复保护已过期的条目
      const nextRetry = { ...st.retry }
      for (const id of deletedIds) delete nextRetry[id]
      for (const [id, ts] of Object.entries(nextRetryPlanned)) if (Number(ts) > now) nextRetry[id] = ts
      const nextRestored = {}
      for (const [key, ts] of Object.entries(st.restored || {})) {
        if (deletedKeys.has(key)) continue
        if (restoreMs > 0 && Number(ts) > 0 && now - Number(ts) < restoreMs) nextRestored[key] = Number(ts)
      }
      const usageHistory = upsertUsageSample(st, usagePointAt(now))
      let history = Array.isArray(st.history) ? st.history.slice() : []
      if (deleted > 0) {
        history.push(summary)
        history = history.slice(-20)
      }
      return { ...st, seen: nextSeen, retry: nextRetry, pendingCleanup: nextPending, history, usageHistory, lastRun: summary, restored: nextRestored }
    }, logger, guard)
    stateSaved = Boolean(stateResult?.ok)
  } catch (error) {
    // 最后写状态前锁失效：此前已完成的删除/注册表清理仍然有效，走中止路径尽力记录待补清。
    if (isLeaseLost(error)) return await finishAborted(ABORT_REASON)
    stateSaved = false
  }
  if (!stateSaved) warnings.push('状态文件写入失败：下次运行可能重复提示宽限期/退避')
  if (deletedIds.length > 0 && !registryResult.ok) {
    warnings.push(`已删文件但 workspaceRegistry 清理未完成（${registryResult.reason || '服务失败'}），已记入待补清下一轮重试`)
  }
  const webhookPayload = { at: summary.at, deleted, bytes, reasons: summary.reasons, dryRun: false }
  if (notifyWebhookIncludeIds) webhookPayload.ids = summary.ids
  const ok = stateSaved && warnings.length === 0 && reasons.failed === 0
  // 只有完整成功的轮次才发 webhook：部分成功/中止时副作用尚未收敛，避免下游据此误以为清理已完成。
  let webhook = null
  if (deleted > 0 && ok) {
    webhook = fireWebhook(notifyWebhook, webhookPayload, logger)
  }
  logger?.info?.(
    `auto-archive-cleaner: 归档 ${ids.length} 个`
    + (idleEnabled ? ` + 闲置命中 ${idleIds.length} 个` : '，闲置关闭')
    + `，删除 ${deleted} 个（${formatSize(bytes)}，其中闲置 ${idleDeleted} 个），`
    + `跳过 白名单 ${reasons.whitelist} / 活跃 ${reasons.active} / 退避 ${reasons.backoff} / 孤儿 ${reasons.orphan} / 失败 ${reasons.failed}，`
    + (reasons.restored > 0 ? `恢复保护 ${reasons.restored}，` : '')
    + `注册表${registryResult.ok ? (registryResult.changed ? '已清理' : '无残留') : '未完成(' + (registryResult.reason || 'pending') + ')'}，缓存 ${cached} 个`,
  )
  const partial = !ok && Boolean(deleted > 0 || sideEffects)
  return { ok, partial, deleted, bytes, planned, reasons, details, summary, webhook, inGrace, nextDueAt, cached, registry: registryResult, warnings, stateSaved, deletedIds: deletedIds.slice() }
}

export { cleanup }

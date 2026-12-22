import { existsSync, rmSync, statfsSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { normalize, formatSize, currentSessionIds, fireWebhook } from './util.js'
import { readRegistry, readState, writeState, removeFromRegistry, addToRegistry } from './store.js'
import { scanSessions, sessionLogMtime, findSessionLog, dirSizeDeep, dirSize, wsInfoFromProjcache, removeProjcache, pruneEmptyWorkspaceDirs, invalidateSnapshot } from './sessions.js'
import { compileProtection, filterProtected } from './protection.js'
import { purgeTrash, moveToTrash } from './trash.js'

function cleanup(logger, options, paths) {
  const { graceHours, dryRun, idleDays, idleIncludeActive, maxDeletesPerRun, keepRecent, protect, trashDays, maxTotalMB, maxTotalGB, minFreeGB, autoArchiveDays, protectActiveMinutes = 5, restoreProtectHours = 24, notifyWebhook = '', notifyWebhookIncludeIds = false } = options
  // 每轮按原因记账：面板据此解释「为什么没删」
  const reasons = { active: 0, currentSession: 0, whitelist: 0, backoff: 0, orphan: 0, failed: 0, overLimit: 0, restored: 0 }
  const details = []
  const currentIds = currentSessionIds()
  let inGrace = 0
  let nextDueAt = null
  const pushDetail = (id, action, reason, size = 0) => {
    const info = workspaceIndex.get(id)
    details.push({ id, action, reason, size, workspace: info ? (info.title || info.path || '') : '' })
  }
  const runSummary = (extra = {}) => ({
    at: Date.now(), kind: 'auto', deleted: 0, bytes: 0, reasons: { ...reasons }, inGrace, nextDueAt, ...extra,
  })
  const persistLastRun = (summary) => {
    if (dryRun) return
    try { writeState(paths, { ...readState(paths), lastRun: summary }, logger) } catch {}
  }
  if (!existsSync(paths.registry)) {
    logger?.info?.(`auto-archive-cleaner: 本机没有 ${paths.registry}，跳过`)
    const run = runSummary({ note: 'registry 不存在' })
    persistLastRun(run)
    return { deleted: 0, bytes: 0, reasons, details, summary: run }
  }
  let ids = []
  let workspaceIndex = new Map()
  try {
    const { json } = readRegistry(paths)
    ids = Array.isArray(json?.global?.archivedSessionIds) ? json.global.archivedSessionIds.slice() : []
    const rows = json?.tables?.workspaces
    if (rows && typeof rows === 'object') {
      for (const row of Object.values(rows)) {
        if (!row || !Array.isArray(row.sessionIds)) continue
        for (const sid of row.sessionIds) {
          workspaceIndex.set(normalize(sid), { path: row.path || '', title: row.title || '' })
        }
      }
    }
  } catch (error) {
    logger?.warn?.(`auto-archive-cleaner: 读不到 workspace.json：${error?.message ?? error}`)
    const run = runSummary({ note: '读不到 workspace.json' })
    persistLastRun(run)
    return { deleted: 0, bytes: 0, reasons, details, summary: run }
  }

  const state = readState(paths)
  const dirs = scanSessions(paths)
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
    persistLastRun(run)
    return { deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, note, configErrors: protection.errors, inGrace, nextDueAt }
  }
  // 上一轮删了目录但注册表没清干净（mtime 守卫命中）：优先补清，避免留下幽灵条目
  let pendingLeft = Array.isArray(state.pendingCleanup) ? state.pendingCleanup.slice() : []
  // 目录又出现了说明它已经被恢复/放回：绝不能再按旧 pending 把注册表条目删掉。
  pendingLeft = pendingLeft.filter((id) => !dirs.has(normalize(id)))
  if (pendingLeft.length > 0 && !dryRun) {
    try {
      const pendingResult = removeFromRegistry(paths, pendingLeft)
      if (pendingResult.changed) {
        logger?.info?.(`auto-archive-cleaner: 补清上一轮遗留的 ${pendingLeft.length} 个注册表条目`)
        pendingLeft = []
        // 立刻落盘：否则下面命中为空提前返回时，这轮结果会丢，下一轮重做
        writeState(paths, { ...state, pendingCleanup: [] }, logger)
      }
    } catch {}
  }
  const now = Date.now()
  // 隔离区过期清理与是否有删除无关，每轮都跑
  if (!dryRun && maxDeletesPerRun !== 0) purgeTrash(paths, trashDays, logger)
  const graceMs = graceHours * 3_600_000
  const seen = {}
  const eligible = []
  let newlySeen = 0
  for (const id of ids) {
    const key = normalize(id)
    let first = Number(state.seen[key])
    // 系统时间被改过时可能留下“未来时间戳”：当成现在重新计宽限期，避免永远不删或立刻删
    if (Number.isFinite(first) && first > now + 60_000) first = now
    if (!Number.isFinite(first) || first <= 0) {
      // 第一次看到：只登记，满宽限期才删
      seen[key] = now
      newlySeen += 1
      if (graceMs > 0) {
        inGrace += 1
        const due = now + graceMs
        if (nextDueAt === null || due < nextDueAt) nextDueAt = due
      }
      continue
    }
    seen[key] = first
    if (now - first >= graceMs) eligible.push(id)
    else if (graceMs > 0) {
      inGrace += 1
      const due = first + graceMs
      if (nextDueAt === null || due < nextDueAt) nextDueAt = due
    }
  }
  if (!dryRun) writeState(paths, { ...state, seen, retry: state.retry, pendingCleanup: pendingLeft }, logger)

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

  // 规则二：多久没动过就删（只处理非归档会话；归档的走上面的宽限期，避免绕过后悔期）
  // 非归档会话可能正被宿主打开（只是没发消息），所以默认不动，需显式开启 idleIncludeActive。
  const totalLimitBytes = maxTotalGB > 0 ? maxTotalGB * 1024 ** 3 : maxTotalMB * 1048576
  const idleEnabled = idleDays > 0 && idleIncludeActive
  const idle = []
  if (idleEnabled) {
    const idleMs = idleDays * 86_400_000
    const archivedKeys = new Set(ids.map(normalize))
    for (const [id, dir] of dirs) {
      if (archivedKeys.has(id)) continue
      const mtime = sessionLogMtime(dir)
      // 文件时间戳落在未来（时钟被改过）时按现在算，宁可晚删也不误删
      const effective = mtime && mtime > now ? now : mtime
      if (effective && now - effective >= idleMs) {
        if (isRestoreProtected(id)) continue
        idle.push({ id, mtime: effective })
      }
    }
  }
  // keepRecent：最近动过的 N 个会话永远不按闲置删，给“手滑把天数设太小”留条后路
  let idleKeep = idle.slice()
  if (keepRecent > 0 && idleKeep.length > 0) {
    idleKeep.sort((a, b) => b.mtime - a.mtime)
    idleKeep = idleKeep.slice(Math.min(keepRecent, idleKeep.length))
  }
  const idleIds = idleKeep.map((x) => x.id)

  // 容量规则：会话总量超过 maxTotalMB，或磁盘剩余低于 minFreeGB，就按最旧优先清
  const quotaTargets = []
  if ((totalLimitBytes > 0 || minFreeGB > 0) && dirs.size > 0) {
    const sessionDirs = new Map([...dirs].filter(([, d]) => findSessionLog(d)))
    const sizes = new Map()
    let totalBytes = 0
    for (const [id, dir] of sessionDirs) {
      const size = dirSizeDeep(dir)
      sizes.set(id, size)
      totalBytes += size
    }
    let freeBytes = null
    try {
      const st = statfsSync(paths.sessions)
      freeBytes = Number(st.bavail) * Number(st.bsize)
    } catch {}
    const overTotal = totalLimitBytes > 0 && totalBytes > totalLimitBytes
    const lowFree = minFreeGB > 0 && freeBytes !== null && freeBytes < minFreeGB * 1024 ** 3
    if (overTotal || lowFree) {
      let needBytes = 0
      if (overTotal) needBytes = Math.max(needBytes, totalBytes - totalLimitBytes)
      if (lowFree) needBytes = Math.max(needBytes, minFreeGB * 1024 ** 3 - freeBytes)
      const archivedAll = new Set(ids.map(normalize))
      let candidates = [...sessionDirs.entries()]
        .filter(([id]) => !archivedAll.has(id))
        .map(([id]) => ({ id, size: sizes.get(id) || 0, mtime: sessionLogMtime(dirs.get(id)) || 0 }))
        .filter((c) => c.size > 0)
        .sort((a, b) => b.mtime - a.mtime)
      if (keepRecent > 0) candidates = candidates.slice(keepRecent)
      candidates.sort((a, b) => a.mtime - b.mtime)
      // 容量规则按最旧优先逐个判断；白名单/恢复保护/退避/当前会话/刚写入/孤儿都先剔除，
      // 再按真正可删的会话累计释放量（不足时继续向后补位），避免受保护的最旧会话“占掉”配额。
      if (protect) hydrateWorkspaceIndex(candidates.map((c) => c.id))
      const allowed = protect
        ? new Set(filterProtected(candidates.map((c) => ({ id: c.id, label: '容量上限' })), protect, workspaceIndex, protection).map((x) => x.id))
        : null
      const quotaRetry = state.retry && typeof state.retry === 'object' ? state.retry : {}
      let freed = 0
      for (const c of candidates) {
        if (freed >= needBytes) break
        if (allowed && !allowed.has(c.id)) {
          reasons.whitelist += 1
          pushDetail(c.id, 'skip', '命中白名单')
          continue
        }
        if (isRestoreProtected(c.id)) {
          pushDetail(c.id, 'skip', '刚恢复，仍在恢复保护期内')
          continue
        }
        if (Number(quotaRetry[c.id]) > now) {
          reasons.backoff += 1
          pushDetail(c.id, 'skip', '上次删除失败，退避中')
          continue
        }
        if (currentIds.has(c.id)) {
          reasons.currentSession += 1
          pushDetail(c.id, 'skip', '当前正在使用的会话')
          continue
        }
        const quotaMtime = sessionLogMtime(dirs.get(c.id)) || 0
        if (protectActiveMinutes > 0 && quotaMtime > 0 && now - quotaMtime < protectActiveMinutes * 60_000) {
          reasons.active += 1
          pushDetail(c.id, 'skip', `最近 ${protectActiveMinutes} 分钟内有写入`)
          continue
        }
        quotaTargets.push({ id: c.id, label: '容量上限' })
        freed += c.size
      }
    }
  }

  // 自动归档：太久没动的会话先移进归档列表，让侧栏清爽；文件保留，之后按宽限期处理
  if (autoArchiveDays > 0 && maxDeletesPerRun !== 0) {
    const idleMs = autoArchiveDays * 86_400_000
    const archivedKeys = new Set(ids.map(normalize))
    let toArchive = []
    for (const [id, dir] of dirs) {
      if (archivedKeys.has(id)) continue
      const mtime = sessionLogMtime(dir)
      if (!mtime || mtime > now) continue
      if (now - mtime < idleMs) continue
      if (isRestoreProtected(id)) continue
      toArchive.push(id)
    }
    if (protect) {
      hydrateWorkspaceIndex(toArchive)
      toArchive = filterProtected(toArchive.map((id) => ({ id, label: '自动归档' })), protect, workspaceIndex, protection).map((x) => x.id)
    }
    const keep = keepRecent > 0 ? toArchive.sort((a, b) => (sessionLogMtime(dirs.get(b)) || 0) - (sessionLogMtime(dirs.get(a)) || 0)).slice(keepRecent) : toArchive
    if (keep.length > 0 && !dryRun) {
      try {
        // 写回归档集合的是原始目录名（header.id），不是归一化 key。
        const result = addToRegistry(paths, keep.map((id) => basename(dirs.get(id))))
        if (result.added > 0) {
          invalidateSnapshot()
          logger?.info?.(`auto-archive-cleaner: 自动归档 ${result.added} 个超过 ${autoArchiveDays} 天没动的会话`)
        } else if (!result.changed) {
          logger?.warn?.('auto-archive-cleaner: 归档注册表刚被宿主改过，自动归档下一轮再试')
        }
      } catch (error) {
        logger?.warn?.(`auto-archive-cleaner: 自动归档失败：${error?.message ?? error}`)
      }
    } else if (keep.length > 0 && dryRun) {
      logger?.info?.(`auto-archive-cleaner: [dryRun] 将自动归档 ${keep.length} 个会话`)
    }
  }

  const eligibleKeys = new Set(eligible.map(normalize))
  const seenTargets = new Set()
  const allTargets = []
  for (const t of [
    ...eligible.map((id) => ({ id: normalize(id), label: `归档宽限 ${graceHours}h 已到` })),
    ...idleIds.filter((id) => !eligibleKeys.has(id)).map((id) => ({ id, label: `闲置 ${idleDays} 天` })),
    ...quotaTargets,
  ]) {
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
      logger?.info?.(`auto-archive-cleaner: 新登记 ${newlySeen} 个，${inGrace} 个归档会话在宽限期内（${graceHours}h），最早 ${dueText} 到期，暂不处理`)
    }
    const run = runSummary()
    persistLastRun(run)
    return { deleted: 0, bytes: 0, reasons, details, summary: run, inGrace, nextDueAt }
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
      // 双保险二：宿主若能给出当前会话 id，就永不删它
      if (currentIds.has(normalize(t.id))) {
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
    if (!dryRun) {
      const nextRetry = {}
      for (const [id, ts] of Object.entries(retryMap)) {
        if (Number(ts) > now) nextRetry[id] = ts
      }
      writeState(paths, { ...readState(paths), retry: nextRetry }, logger)
    }
    const run = runSummary()
    persistLastRun(run)
    return { deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, inGrace, nextDueAt }
  }

  const limit = Number.isFinite(maxDeletesPerRun) && maxDeletesPerRun >= 0 ? Math.floor(maxDeletesPerRun) : 50
  if (limit === 0) {
    logger?.info?.(`auto-archive-cleaner: maxDeletesPerRun=0，本轮只观察，不删除（命中 ${actionable.length} 个）`)
    for (const t of actionable) {
      logger?.info?.(`auto-archive-cleaner: [观察] ${t.id}（${t.label}）`)
      pushDetail(t.id, 'skip', '只观察模式（maxDeletesPerRun=0）')
    }
    const run = runSummary()
    persistLastRun(run)
    return { deleted: 0, bytes: 0, planned: 0, reasons, details, summary: run, inGrace, nextDueAt }
  }
  const batch = actionable.slice(0, limit)
  if (actionable.length > batch.length) {
    reasons.overLimit = actionable.length - batch.length
    for (const t of actionable.slice(limit, limit + 50)) pushDetail(t.id, 'defer', '超过单轮上限，下一轮处理')
    logger?.info?.(`auto-archive-cleaner: 本轮命中 ${actionable.length} 个，按上限 ${limit} 个只处理前 ${batch.length} 个，剩下的下一轮继续`)
  }
  let deleted = 0
  let bytes = 0
  const planned = batch.filter((t) => dirs.has(t.id)).length
  const deletedIds = []
  const deletedDirNames = new Map()
  const emptiedParents = new Set()
  for (const target of batch) {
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

  if (dryRun) return { deleted, bytes, planned: details.filter((d) => d.action === 'delete').length, reasons, details, inGrace, nextDueAt }

  let registry = { changed: false, reason: 'none' }
  try {
    registry = removeFromRegistry(paths, deletedIds)
  } catch (error) {
    registry = { changed: false, reason: String(error?.message ?? error) }
  }

  let cached = 0
  for (const id of deletedIds) cached += removeProjcache(paths, id, deletedDirNames.get(id) || null)

  pruneEmptyWorkspaceDirs(paths, logger, emptiedParents)
  invalidateSnapshot()

  // 已删掉的 id 从状态表里移除；仍在归档集合里的保留它第一次出现的时间
  const deletedKeys = new Set(deletedIds.map(normalize))
  const nextSeen = {}
  for (const [key, ts] of Object.entries(seen)) {
    if (!deletedKeys.has(key)) nextSeen[key] = ts
  }
  const nextRetry = {}
  for (const [id, ts] of Object.entries(retryMap)) {
    if (Number(ts) > now) nextRetry[id] = ts
  }
  const nextRestored = {}
  for (const [key, ts] of Object.entries(restored)) {
    if (deletedKeys.has(key)) continue
    if (restoreMs > 0 && Number(ts) > 0 && now - Number(ts) < restoreMs) nextRestored[key] = Number(ts)
  }
  // 目录已删但注册表这轮没清成功：记下来，下一轮优先补清
  let nextPending = pendingLeft
  if (deletedIds.length > 0 && !registry.changed) {
    const set = new Set([...pendingLeft, ...deletedIds.map(normalize)])
    nextPending = [...set].slice(0, 500)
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
  }
  let history = Array.isArray(state.history) ? state.history.slice() : []
  if (deleted > 0) {
    history.push(summary)
    history = history.slice(-20)
  }
  writeState(paths, { version: 1, seen: nextSeen, retry: nextRetry, pendingCleanup: nextPending, history, lastRun: summary, restored: nextRestored }, logger)
  const webhookPayload = { at: summary.at, deleted, bytes, reasons: summary.reasons, dryRun: false }
  if (notifyWebhookIncludeIds) webhookPayload.ids = summary.ids
  const webhook = deleted > 0 ? fireWebhook(notifyWebhook, webhookPayload, logger) : null
  logger?.info?.(
    `auto-archive-cleaner: 归档 ${ids.length} 个（宽限 ${graceHours}h）`
    + (idleEnabled ? ` + 闲置命中 ${idleIds.length} 个（${idleDays} 天）` : '，闲置关闭')
    + `，删除 ${deleted} 个（${formatSize(bytes)}，其中闲置 ${idleDeleted} 个），`
    + `跳过 白名单 ${reasons.whitelist} / 活跃 ${reasons.active} / 退避 ${reasons.backoff} / 孤儿 ${reasons.orphan} / 失败 ${reasons.failed}，`
    + (reasons.restored > 0 ? `恢复保护 ${reasons.restored}，` : '')
    + `注册表${registry.changed ? '已清理' : '未改动(' + registry.reason + ')'}，缓存 ${cached} 个`,
  )
  return { deleted, bytes, planned, reasons, details, summary, webhook, inGrace, nextDueAt }
}

export { cleanup }

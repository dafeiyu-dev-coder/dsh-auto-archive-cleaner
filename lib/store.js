import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { normalize, encodeWorkspaceDir } from './util.js'

const ABORT_REASON = '运行锁已失效，操作已中止'

function isLeaseLost(error) {
  return Boolean(error && typeof error === 'object')
    && (error.lockLost === true || error.code === 'LOCK_LOST' || error.name === 'LockLostError')
}

/** 把 lease.assertHeld 抛出的错误变成带 LOCK_LOST 标记的错误（保留原错误对象）。 */
function leaseLostError(error) {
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

/** 返回一个在锁失效时抛出 LOCK_LOST 的 fence 函数；没有 lease 时为 null（不做额外约束）。 */
function leaseFence(lease) {
  if (!lease || typeof lease.assertHeld !== 'function') return null
  return () => {
    try {
      lease.assertHeld()
    } catch (error) {
      throw leaseLostError(error)
    }
  }
}

// 只读快照：用于诊断、概览和测试。任何 workspace.json 写入都必须经过宿主 workspaceRegistry 服务。
function readRegistry(paths) {
  const text = readFileSync(paths.registry, 'utf8').replace(/^\uFEFF/, '')
  return { json: JSON.parse(text), mtimeMs: statSync(paths.registry).mtimeMs }
}

function emptyState() {
  return { version: 1, seen: {}, retry: {}, pendingCleanup: [], history: [], lastRun: null, restored: {}, usageHistory: [] }
}

function normalizeStateShape(parsed) {
  const seen = parsed.seen && typeof parsed.seen === 'object' ? parsed.seen : {}
  const retry = parsed.retry && typeof parsed.retry === 'object' ? parsed.retry : {}
  const pendingCleanup = Array.isArray(parsed.pendingCleanup) ? parsed.pendingCleanup : []
  const history = Array.isArray(parsed.history) ? parsed.history : []
  const lastRun = parsed.lastRun && typeof parsed.lastRun === 'object' ? parsed.lastRun : null
  const restored = parsed.restored && typeof parsed.restored === 'object' && !Array.isArray(parsed.restored) ? parsed.restored : {}
  const usageHistory = Array.isArray(parsed.usageHistory) ? parsed.usageHistory : []
  return { version: 1, seen, retry, pendingCleanup, history, lastRun, restored, usageHistory }
}

function readState(paths) {
  try {
    const text = readFileSync(paths.stateFile, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object') return normalizeStateShape(parsed)
  } catch {}
  return emptyState()
}

/**
 * 诊断读取（只读洞察用）：不存在视为正常空状态；存在但不可读、不是合法 JSON 或结构不是对象时抛错，
 * 让调用方显式报 blocked，而不是把损坏状态当成“全新安装”。旧的 readState 默认行为保持不变。
 */
function readStateStrict(paths) {
  let text
  try {
    text = readFileSync(paths.stateFile, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyState()
    throw new Error(`状态文件无法读取：${error?.message ?? error}`)
  }
  let parsed
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`状态文件不是合法 JSON：${error?.message ?? error}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('状态文件结构无效（应为 JSON 对象）')
  return normalizeStateShape(parsed)
}

/** usageHistory 的日期键（本地时区 YYYY-MM-DD），清理轮次与洞察读数共用同一格式。 */
function usageDayKey(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 把当日样本 upsert 进 usageHistory：同一天只保留最新一条，最多保留 90 天。 */
function upsertUsageSample(state, point) {
  const list = (Array.isArray(state?.usageHistory) ? state.usageHistory : []).filter((p) => p && p.day !== point.day)
  list.push(point)
  return list.slice(-90)
}

let stateWriteWarned = false
/**
 * guard（可选）：在临时文件写完后、rename 提交前调用；若它抛出（例如运行锁已失效），
 * 本次写入不会提交，错误原样上抛给 updateState 的调用方（区别于普通 IO 失败返回 false）。
 */
function writeState(paths, state, logger, guard) {
  let leaseError = null
  try {
    mkdirSync(dirname(paths.stateFile), { recursive: true })
    const tmp = `${paths.stateFile}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(state))
    if (typeof guard === 'function') {
      try {
        guard()
      } catch (error) {
        leaseError = leaseLostError(error)
        try { rmSync(tmp, { force: true }) } catch {}
        throw leaseError
      }
    }
    renameSync(tmp, paths.stateFile)
    stateWriteWarned = false
    return true
  } catch (error) {
    // 运行锁已失效：不是磁盘写失败，必须让调用方立刻中止而不是误报「写状态失败」。
    if (leaseError && error === leaseError) throw leaseError
    // 写不进去意味着宽限期永远不会推进，必须让人看见（每个进程只提醒一次，避免刷屏）
    if (!stateWriteWarned) {
      stateWriteWarned = true
      logger?.warn?.(`auto-archive-cleaner: 写状态文件失败，宽限期不会推进：${error?.message ?? error}`)
    }
    return false
  }
}

const stateQueues = new Map()
/**
 * 串行执行「读最新 state → 修改 → 写回」，避免 cleanup / 手动删除 / 恢复 / 宿主归档事件互相覆盖。
 * updater 必须是同步函数并返回完整 state 对象（或 null 表示不写）。返回 { ok, skipped, value }。
 */
function updateState(paths, updater, logger, guard) {
  const key = paths.stateFile
  const previous = stateQueues.get(key) || Promise.resolve()
  const next = previous.catch(() => {}).then(() => {
    const current = readState(paths)
    const updated = updater(current)
    if (!updated) return { ok: true, skipped: true }
    const ok = writeState(paths, updated, logger, guard)
    return { ok, skipped: false, value: updated }
  })
  stateQueues.set(key, next.catch(() => {}))
  return next
}

function getWorkspaceRegistry(ctx) {
  try {
    if (typeof ctx?.get === 'function') return ctx.get('workspaceRegistry') || null
  } catch {}
  return null
}

function unavailable() {
  return {
    changed: false,
    ok: false,
    available: false,
    reason: 'workspaceRegistry 服务不可用',
    removedIds: 0,
    removedRefs: 0,
    added: 0,
    archived: [],
    failedIds: [],
    errors: ['workspaceRegistry 服务不可用'],
  }
}

function rawIdList(value) {
  const seen = new Set()
  const out = []
  try {
    for (const item of value || []) {
      if (typeof item === 'string' && item && !seen.has(item)) {
        seen.add(item)
        out.push(item)
      }
    }
  } catch {}
  return out
}

/**
 * 从宿主工作区注册表移除会话：取消归档 + 从每个工作区 detach。所有写入经由 workspaceRegistry 服务。
 * 返回 changed 为 true 当且仅当目标 ID 没有失败；失败时调用方保留 pendingCleanup 下轮重试。
 */
async function removeFromRegistry(ctx, ids, dirNames = null, logger = null, lease = null) {
  const targets = new Set((ids || []).map(normalize).filter(Boolean))
  if (targets.size === 0) return { changed: false, ok: true, available: true, reason: 'none', removedIds: 0, removedRefs: 0, errors: [] }
  const service = getWorkspaceRegistry(ctx)
  if (!service || typeof service.unarchiveSession !== 'function' || typeof service.list !== 'function') return unavailable()
  const fence = leaseFence(lease)
  const errors = []
  let archivedBefore = []
  try { archivedBefore = rawIdList(service.archivedSessionIds) } catch (error) { errors.push(`archivedSessionIds: ${error?.message ?? error}`) }
  let workspaces = []
  try {
    workspaces = await Promise.resolve(service.list())
  } catch (error) {
    errors.push(`list(): ${error?.message ?? error}`)
  }
  if (!Array.isArray(workspaces)) {
    if (workspaces !== undefined && workspaces !== null) errors.push('workspaceRegistry.list() 未返回工作区数组')
    if (errors.length > 0) return { changed: false, ok: false, available: true, reason: 'registry-failed', removedIds: 0, removedRefs: 0, errors: errors.slice(0, 10) }
    workspaces = []
  }
  // 只对注册表中真实存在的原始 id 执行操作，并只解绑确实含有该原始 id 的工作区。
  // 绝不再猜测裸 UUID/session- 两种形态遍删：那会把同归一 key 的另一个真实会话一起解绑。
  const archivedSet = new Set(archivedBefore)
  const wsRaw = new Map()
  const present = new Set()
  for (const ws of Array.isArray(workspaces) ? workspaces : []) {
    if (!ws) continue
    const members = new Set(rawIdList(ws.sessionIds).filter((raw) => targets.has(normalize(raw))))
    wsRaw.set(ws, members)
    for (const raw of members) present.add(raw)
  }
  const archivedTargets = new Set(archivedBefore.filter((raw) => targets.has(normalize(raw))))
  for (const raw of archivedTargets) present.add(raw)
  // self-heal：旧注册表缺少 global.archivedSessionIds 时，getter 读出来是空数组，上面找不到
  // 任何真实 raw id。此时只对「完全没有真实引用」的目标用规范化 key 调一次 unarchiveSession，
  // 让宿主补齐/写回注册表结构；不猜测 session- 别名，避免误删另一个归一化后同名的真实会话。
  const coveredTargets = new Set([...present].map(normalize))
  if (errors.length === 0) {
    for (const key of targets) {
      if (coveredTargets.has(key)) continue
      // 每个注册表写操作前确认仍然持锁；锁失效时抛 LOCK_LOST，由调用方中止并保留待补清。
      if (fence) fence()
      try {
        await service.unarchiveSession(key)
      } catch (error) {
        errors.push(`unarchiveSession(${key}): ${error?.message ?? error}`)
      }
    }
  }
  if (fence) fence()
  for (const raw of present) {
    if (!archivedSet.has(raw)) continue
    try {
      await service.unarchiveSession(raw)
    } catch (error) {
      errors.push(`unarchiveSession(${raw}): ${error?.message ?? error}`)
    }
  }
  if (fence) fence()
  for (const [ws, members] of wsRaw.entries()) {
    if (typeof ws.detachSession !== 'function') {
      if (members.size > 0) errors.push('工作区缺少 detachSession')
      continue
    }
    for (const raw of members) {
      try { await ws.detachSession(raw) } catch (error) { errors.push(`detachSession(${raw}): ${error?.message ?? error}`) }
    }
  }
  // 重新读取宿主状态，按前后差量报告 changed/removedRefs；方法静默无操作不能算成功。
  let archivedAfter = []
  let workspacesAfter = []
  try { archivedAfter = rawIdList(service.archivedSessionIds) } catch (error) { errors.push(`archivedSessionIds(after): ${error?.message ?? error}`) }
  try { workspacesAfter = await Promise.resolve(service.list()) } catch (error) { errors.push(`list(after): ${error?.message ?? error}`); workspacesAfter = [] }
  let remaining = 0
  if (Array.isArray(workspacesAfter)) {
    for (const ws of workspacesAfter) {
      if (!ws) continue
      remaining += rawIdList(ws.sessionIds).filter((raw) => targets.has(normalize(raw))).length
    }
  }
  const remainingArchived = rawIdList(archivedAfter).filter((raw) => targets.has(normalize(raw))).length
  remaining += remainingArchived
  if (remaining > 0 && errors.length === 0) errors.push(`注册表仍有 ${remaining} 个目标引用未移除`)
  const ok = errors.length === 0
  if (!ok) logger?.warn?.(`auto-archive-cleaner: workspaceRegistry 清理失败，将保留待补清记录：${errors.slice(0, 3).join('; ')}`)
  const removedRefs = ok ? (present.size + [...wsRaw.values()].reduce((sum, set) => sum + set.size, 0) - remaining) : 0
  return {
    changed: ok && (archivedTargets.size > 0 || [...wsRaw.values()].some((set) => set.size > 0)),
    ok,
    available: true,
    reason: ok ? (archivedTargets.size > 0 || [...wsRaw.values()].some((set) => set.size > 0) ? 'ok' : 'none') : 'registry-failed',
    removedIds: ok ? archivedTargets.size : 0,
    removedRefs: ok ? Math.max(0, removedRefs) : 0,
    // 本次真正从 archived 或工作区成员表中移除的规范化目标 key（只含可确认存在的引用）。
    removedKeys: ok ? [...new Set([...present].map(normalize))] : [],
    errors: errors.slice(0, 10),
  }
}

/**
 * 归档一组会话（自动归档时保留最近 N 个）。ids 必须是宿主的原始 catalog id（保留裸 UUID / session- 前缀差异）。
 * 失败返回 ok:false 及未处理 id；调用方据此决定是否继续/保留待补记录。
 */
async function addToRegistry(ctx, ids, logger = null, lease = null) {
  const incoming = new Map()
  for (const raw of ids || []) {
    const key = String(raw)
    if (key !== '' && !incoming.has(key)) incoming.set(key, key)
  }
  if (incoming.size === 0) return { changed: false, ok: true, available: true, reason: 'none', added: 0, errors: [] }
  const service = getWorkspaceRegistry(ctx)
  if (!service || typeof service.archiveSession !== 'function') return unavailable()
  const fence = leaseFence(lease)
  const errors = []
  const failedIds = []
  let have = new Set()
  try {
    have = new Set(rawIdList(service.archivedSessionIds))
  } catch (error) {
    errors.push(`archivedSessionIds: ${error?.message ?? error}`)
  }
  let added = 0
  const archived = []
  for (const [key, rawId] of incoming) {
    if (have.has(key)) continue
    if (fence) fence()
    try {
      await service.archiveSession(rawId)
      have.add(key)
      added += 1
      archived.push(rawId)
    } catch (error) {
      failedIds.push(rawId)
      errors.push(`archiveSession(${rawId}): ${error?.message ?? error}`)
    }
  }
  const ok = errors.length === 0 && failedIds.length === 0
  if (!ok) logger?.warn?.(`auto-archive-cleaner: workspaceRegistry 归档失败（${failedIds.length} 个）：${errors.slice(0, 3).join('; ')}`)
  return { changed: added > 0 && ok, ok, available: true, reason: ok ? 'ok' : 'registry-failed', added, archived, failedIds, errors: errors.slice(0, 10) }
}

/**
 * 从隔离区恢复后：先 attachSession 回原工作区，再 unarchiveSession；第二步失败则补偿 detach（仅当本次新增了成员）。
 * 注意 DSH 的 attachSession 会从会话日志校验 cwd，故不能拿注册表里临时伪造的路径来替代真实恢复。
 */
async function reattachSession(ctx, workspaceDirName, id, logger = null, lease = null) {
  const sid = String(id)
  const key = normalize(sid)
  const service = getWorkspaceRegistry(ctx)
  if (!service || typeof service.list !== 'function' || typeof service.unarchiveSession !== 'function') {
    return { ok: false, available: false, reattached: false, reason: 'workspaceRegistry 服务不可用' }
  }
  let workspaces = []
  try {
    workspaces = await Promise.resolve(service.list())
  } catch (error) {
    return { ok: false, available: true, reattached: false, reason: `读取工作区失败：${error?.message ?? error}` }
  }
  const ws = Array.isArray(workspaces) ? workspaces.find((w) => w && typeof w.path === 'string' && encodeWorkspaceDir(w.path) === workspaceDirName) : null
  if (!ws || typeof ws.attachSession !== 'function') return { ok: false, available: true, reattached: false, reason: '找不到对应工作区或 attachSession 不可用' }
  const fence = leaseFence(lease)
  const abortedResult = (compensated) => ({
    ok: false, available: true, reattached: false, compensated,
    aborted: true, leaseLost: true, abortedReason: ABORT_REASON, reason: ABORT_REASON, error: ABORT_REASON,
  })
  const hadMembership = Array.isArray(ws.sessionIds) && ws.sessionIds.some((x) => x === sid)
  // attachSession 前：锁已失效则不改动工作区成员表。
  if (fence) {
    try { fence() } catch { return abortedResult(true) }
  }
  try {
    await ws.attachSession(sid)
  } catch (error) {
    return { ok: false, available: true, reattached: false, reason: `attachSession 失败：${error?.message ?? error}` }
  }
  // unarchiveSession 前：锁已失效则先撤回本次新增的成员挂载，再报告中止。
  if (fence) {
    try { fence() } catch {
      let compensated = hadMembership
      if (!hadMembership) {
        if (typeof ws.detachSession === 'function') {
          try { await ws.detachSession(sid); compensated = true } catch { compensated = false }
        } else {
          compensated = false
        }
      }
      logger?.warn?.(`auto-archive-cleaner: ${ABORT_REASON}（恢复后挂回工作区已中止）`)
      return abortedResult(compensated)
    }
  }
  try {
    await service.unarchiveSession(sid)
  } catch (error) {
    let compensated = hadMembership
    if (!hadMembership) {
      if (typeof ws.detachSession === 'function') {
        try { await ws.detachSession(sid); compensated = true } catch { compensated = false }
      } else {
        compensated = false
      }
    }
    logger?.warn?.(`auto-archive-cleaner: 恢复后 unarchiveSession 失败：${error?.message ?? error}`)
    return { ok: false, available: true, reattached: false, compensated, reason: `unarchiveSession 失败：${error?.message ?? error}` }
  }
  return { ok: true, available: true, reattached: true, reason: 'ok' }
}

function createRegistryClient(ctx, logger = null, hooks = {}) {
  const lease = hooks && hooks.lease ? hooks.lease : null
  return {
    available: () => Boolean(getWorkspaceRegistry(ctx)),
    remove: (ids, dirNames) => removeFromRegistry(ctx, ids, dirNames, logger, lease),
    archive: (ids) => addToRegistry(ctx, ids, logger, lease),
    reattach: (workspaceDirName, id) => reattachSession(ctx, workspaceDirName, id, logger, lease),
  }
}

export { readRegistry, readState, readStateStrict, usageDayKey, upsertUsageSample, writeState, updateState, getWorkspaceRegistry, removeFromRegistry, addToRegistry, reattachSession, createRegistryClient, isLeaseLost }

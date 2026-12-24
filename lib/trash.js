import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import * as nodeZlib from 'node:zlib'
import { normalize, formatSize, parseTrashName } from './util.js'
import { updateState, createRegistryClient } from './store.js'
import { findSessionLog, dirSizeDeep, invalidateSnapshot } from './sessions.js'

const ABORT_REASON = '运行锁已失效，操作已中止'

function isLeaseLost(error) {
  return Boolean(error && typeof error === 'object')
    && (error.lockLost === true || error.code === 'LOCK_LOST' || error.name === 'LockLostError')
}

/** 给来自外部 lease 的错误打上可识别的标记，便于上层区分「锁失效」与普通 IO 错误。 */
function markLeaseLost(error) {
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

function lockLost(lease) {
  if (!lease || typeof lease.assertHeld !== 'function') return null
  try {
    lease.assertHeld()
    return null
  } catch (error) {
    return markLeaseLost(error)
  }
}

function makeLeaseGuard(lease) {
  if (!lease || typeof lease.assertHeld !== 'function') return undefined
  return () => {
    try {
      lease.assertHeld()
    } catch (error) {
      throw markLeaseLost(error)
    }
  }
}

function validTrashSegment(value) {
  return typeof value === 'string' && value !== '' && value !== '.' && value !== '..'
    && /^[A-Za-z0-9._~-]+$/.test(value)
}

function trashMetaPath(trashRoot, name) {
  return join(trashRoot, `${name}.json`)
}

/**
 * 新隔离区条目：目录名只有时间、工作区短哈希和随机串（永远不会超长），
 * 真实的工作区目录名与原始会话 id 放在旁边的 <name>.json 里。旧版条目没有 sidecar。
 */
function readTrashMeta(trashRoot, name) {
  const metaFile = trashMetaPath(trashRoot, name)
  if (!existsSync(metaFile)) return { kind: 'none' }
  try {
    const raw = JSON.parse(readFileSync(metaFile, 'utf8').replace(/^\uFEFF/, ''))
    if (!raw || raw.version !== 1 || !Number.isFinite(raw.at) || raw.at <= 0) return { kind: 'invalid' }
    if (!validTrashSegment(raw.workspace) || !validTrashSegment(raw.id)) return { kind: 'invalid' }
    return { kind: 'new', at: raw.at, workspace: raw.workspace, id: raw.id }
  } catch {
    return { kind: 'invalid' }
  }
}

function describeTrashEntry(trashRoot, name) {
  if (name.endsWith('.json')) return null
  const dir = join(trashRoot, name)
  let st
  try { st = statSync(dir) } catch { return null }
  if (!st.isDirectory()) return null
  const meta = readTrashMeta(trashRoot, name)
  if (meta.kind === 'invalid') return { name, dir, valid: false, reason: '隔离区元数据损坏，无法自动恢复' }
  if (meta.kind === 'new') return { name, dir, valid: true, legacy: false, at: meta.at, workspace: meta.workspace, id: meta.id }
  // 新格式条目（时间__h+8位工作区哈希__12位随机串）的真实 id 只在 sidecar 里。
  // sidecar 丢失时绝不能回退成旧格式解析：那会把哈希当成十六进制工作区名、把随机串当成会话 id，
  // 产出一个看起来“有效”的错误条目。直接标记为元数据丢失。
  if (NEW_TRASH_NAME_RE.test(name)) return { name, dir, valid: false, reason: '隔离区元数据丢失，无法自动恢复' }
  const legacy = parseTrashName(name)
  if (!legacy) return { name, dir, valid: false, reason: '无法识别的隔离区条目名' }
  return { name, dir, valid: true, legacy: true, at: legacy.at, workspace: legacy.workspace, id: legacy.id }
}

const NEW_TRASH_NAME_RE = /^\d+__h[0-9a-f]{8}__[0-9a-f]{12}$/

function listTrashEntries(trashRoot) {
  let entries = []
  try { entries = readdirSync(trashRoot, { withFileTypes: true }) } catch { return [] }
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const info = describeTrashEntry(trashRoot, entry.name)
    if (info) out.push(info)
  }
  return out
}

/**
 * 把会话目录挪进隔离区；跨盘时退化为复制再删，删原目录失败会回滚副本。
 * fsOps 仅用于测试注入 cpSync/rmSync/renameSync；省略时使用真实 fs，行为不变。
 */
function moveToTrash(dir, trashRoot, id, logger, fsOps) {
  const ops = fsOps || {}
  const doCp = ops.cpSync || cpSync
  const doRm = ops.rmSync || rmSync
  const doRename = ops.renameSync || renameSync
  mkdirSync(trashRoot, { recursive: true })
  const workspace = basename(dirname(dir))
  // 目录名就是 host 的 encodeSegment(sessionId)，也是恢复时唯一可靠的原始 id。
  const dirName = basename(dir)
  if (!validTrashSegment(workspace) || !validTrashSegment(dirName)) {
    throw new Error('工作区名或会话目录名不适合放进隔离区')
  }
  const at = Date.now()
  const wsHash = createHash('sha256').update(String(workspace)).digest('hex').slice(0, 8)
  let name = ''
  let target = ''
  let sidecar = ''
  for (let attempt = 0; attempt < 8; attempt += 1) {
    name = `${at}__h${wsHash}__${randomBytes(6).toString('hex')}`
    target = join(trashRoot, name)
    sidecar = trashMetaPath(trashRoot, name)
    if (!existsSync(target) && !existsSync(sidecar)) break
    target = ''
  }
  if (!target) throw new Error('无法生成唯一的隔离区条目名')
  try {
    const tmp = `${sidecar}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify({ version: 1, at, workspace, id: dirName }))
    renameSync(tmp, sidecar)
  } catch (error) {
    try { rmSync(sidecar, { force: true }) } catch {}
    throw error
  }
  try {
    doRename(dir, target)
    return target
  } catch (error) {
    if (error?.code !== 'EXDEV') {
      // 有些跨卷/重定向文件系统会报别的错误：仍尝试复制，但只有复制成功才删原目录。
      logger?.info?.(`auto-archive-cleaner: 直接移动失败（${error?.message ?? error}），尝试复制到隔离区`)
    }
    let copied = false
    try {
      doCp(dir, target, { recursive: true, errorOnExist: true, force: false })
      copied = true
      doRm(dir, { recursive: true, force: true })
      return target
    } catch (copyError) {
      // 复制没完成时原目录未被碰过，清掉半成品即可；
      // 复制已完成但删除原目录到一半失败时，target 可能是唯一完整副本：
      // 只有确认 dir 已完整恢复才允许删除 target，否则保留 target + sidecar 供恢复。
      let preserved = false
      if (copied) {
        let recovered = false
        try { doRm(dir, { recursive: true, force: true }) } catch {}
        try { doCp(target, dir, { recursive: true, force: true }); recovered = true } catch {}
        if (recovered) {
          let removedTarget = false
          try { doRm(target, { recursive: true, force: true }); removedTarget = !existsSync(target) } catch {}
          if (removedTarget) {
            try { rmSync(sidecar, { force: true }) } catch {}
          } else {
            preserved = true
          }
        } else {
          preserved = true
        }
      } else {
        try { doRm(target, { recursive: true, force: true }) } catch {}
        try { rmSync(sidecar, { force: true }) } catch {}
      }
      logger?.warn?.(`auto-archive-cleaner: 移入隔离区失败（${error?.message ?? error}）；${copyError?.message ?? copyError}`
        + (preserved ? `；完整副本保留在隔离区 ${target}` : ''))
      throw copyError
    }
  }
}


/** 解析隔离区条目名：time__workspace__id */
/**
 * 旧版本（<=1.11.4）进隔离区时把 id 去掉了 session- 前缀；新版本保留原始目录名。
 * 对没有前缀的条目读一下 zstd 日志首行的 header.id，就能分辨它原本是裸 UUID 还是 session-UUID。
 * 读不到（测试替身、超大文件、旧 Node 没有 zstd）时按条目里的 id 原样恢复。
 */
async function canonicalTrashId(src, metaId) {
  if (metaId.startsWith('session-')) return metaId
  let stream = null
  try {
    const log = findSessionLog(src)
    if (!log || typeof nodeZlib.createZstdDecompress !== 'function') return metaId
    if (statSync(log).size > 8 * 1024 * 1024) return metaId
    // 只解压到第一行结束：早期整份解压并限制 256KiB，日志大于 256KiB 时会失败并回退成缺前缀的 id。
    stream = nodeZlib.createZstdDecompress()
    stream.end(readFileSync(log))
    let buffered = Buffer.alloc(0)
    let lineBuffer = null
    for await (const chunk of stream) {
      buffered = Buffer.concat([buffered, Buffer.from(chunk)])
      const nl = buffered.indexOf(0x0a)
      if (nl >= 0) { lineBuffer = buffered.subarray(0, nl); break }
      if (buffered.length > 1024 * 1024) break
    }
    if (!lineBuffer || lineBuffer.length === 0) { try { stream.destroy() } catch {} ; return metaId }
    const line = lineBuffer.toString('utf8').replace(/\r$/, '')
    const parsed = JSON.parse(line)
    const id = parsed && parsed.type === 'session' ? parsed.id : undefined
    if (typeof id === 'string' && normalize(id) === normalize(metaId) && /^[A-Za-z0-9._~-]+$/.test(id)) return id
  } catch {}
  finally { try { stream?.destroy?.() } catch {} }
  return metaId
}

function removeTrashDir(trashRoot, name) {
  rmSync(join(trashRoot, name), { recursive: true, force: true })
  try { rmSync(trashMetaPath(trashRoot, name), { force: true }) } catch {}
}

function restoreRollback(dest, src) {
  try { renameSync(dest, src); return true } catch {}
  try {
    cpSync(dest, src, { recursive: true, errorOnExist: true, force: false })
    rmSync(dest, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

/**
 * 把隔离区条目挪回原工作区；目标已存在则拒绝。
 * fsOps 仅用于测试注入 cpSync/rmSync/renameSync；省略时使用真实 fs。
 */
async function restoreFromTrash(paths, name, restoreProtectHours = 24, fsOps, deps = {}) {
  const ops = fsOps || {}
  const doCp = ops.cpSync || cpSync
  const doRm = ops.rmSync || rmSync
  const doRename = ops.renameSync || renameSync
  const lease = deps.lease || null
  // 开始前：锁已失效时连源条目都不碰。
  if (lockLost(lease)) return { ok: false, aborted: true, abortedReason: ABORT_REASON, error: ABORT_REASON }
  if (typeof name !== 'string' || !/^[A-Za-z0-9._~-]+$/.test(name) || name === '.' || name === '..') return { ok: false, invalid: true, error: '条目名不合法' }
  const entry = describeTrashEntry(paths.trash, name)
  if (!entry) return { ok: false, invalid: true, error: '条目不存在' }
  if (!entry.valid) return { ok: false, invalid: true, error: entry.reason }
  if (!validTrashSegment(entry.workspace)) return { ok: false, invalid: true, error: '工作区名不合法' }
  if (!validTrashSegment(entry.id)) return { ok: false, invalid: true, error: '会话 id 不合法' }
  const src = entry.dir
  // 新条目在 sidecar 里保存了原始 id；旧版条目才需要读日志 header 补回前缀。
  const id = entry.legacy ? await canonicalTrashId(src, entry.id) : entry.id
  if (!validTrashSegment(id)) return { ok: false, invalid: true, error: '会话 id 不合法' }
  const dest = join(paths.sessions, entry.workspace, id)
  if (existsSync(dest)) return { ok: false, error: '原位置已有同名会话，未覆盖' }
  mkdirSync(dirname(dest), { recursive: true })
  let touchedDest = false
  let preserveDest = false
  try {
    try {
      // commit 前最后一刻：失去锁就不 rename，源条目保持原样。
      if (lockLost(lease)) return { ok: false, aborted: true, abortedReason: ABORT_REASON, error: ABORT_REASON }
      doRename(src, dest)
    } catch (renameError) {
      // 失败后原位置可能已经被别的进程创建（例如宿主恢复了同一会话）：绝不能把别人新建的目录当成半成品删掉。
      if (existsSync(dest)) {
        return { ok: false, error: '原位置已有同名会话，未覆盖（移动失败后目标已出现，未删除目标）' }
      }
      // 跨卷复制前：锁已失效则不创建 dest，源条目保持原样。
      if (lockLost(lease)) return { ok: false, aborted: true, abortedReason: ABORT_REASON, error: ABORT_REASON }
      doCp(src, dest, { recursive: true, errorOnExist: true, force: false })
      // 只有复制调用成功返回后 dest 才是我们确认写出的副本；若复制在竞态下因目标已出现而抛出，
      // 后续清理绝不能删除那个由别的进程创建的目录。
      touchedDest = true
      try {
        doRm(src, { recursive: true, force: true })
      } catch (rmError) {
        // 完整副本已经写进 dest，但删隔离区原条目中途失败：先尝试把 dest 完整复制回 src。
        // 只有确认 src 已恢复完整才删除 dest；否则 dest 是唯一完整副本，必须保留。
        let recovered = false
        try {
          try { doRm(src, { recursive: true, force: true }) } catch {}
          doCp(dest, src, { recursive: true, force: true })
          recovered = true
        } catch {}
        if (recovered) {
          let removedDest = false
          try { doRm(dest, { recursive: true, force: true }); removedDest = !existsSync(dest) } catch {}
          if (!removedDest) preserveDest = true
        } else {
          preserveDest = true
        }
        throw rmError
      }
    }
  } catch (error) {
    // exec 半成品：只有没标记保留时才清理 dest；preserveDest 时它是唯一完整副本。
    if (touchedDest && !preserveDest) { try { doRm(dest, { recursive: true, force: true }) } catch {} }
    return {
      ok: false,
      ...(preserveDest ? { preservedAt: dest } : {}),
      error: `移回原位置失败：${error?.message ?? error}`
        + (preserveDest ? `；完整副本保留在 ${dest}` : ''),
    }
  }
  // 文件已经回到原位置（commit 之后）才发现锁失效：尽量撤销恢复，退回隔离区；撤销失败则如实报告文件位置。
  if (lockLost(lease)) {
    const rolledBack = restoreRollback(dest, src)
    return {
      ok: false,
      aborted: true,
      abortedReason: ABORT_REASON,
      rolledBack,
      ...(rolledBack ? {} : { preservedAt: dest }),
      error: rolledBack
        ? `${ABORT_REASON}；已撤销恢复，文件退回隔离区，请稍后重试`
        : `${ABORT_REASON}；撤销恢复失败，文件仍留在原位置 ${dest}，工作区挂载尚未更新，请刷新后确认`,
    }
  }
  const log = deps.logger || null
  const registry = deps.registry || createRegistryClient(deps.ctx, log, { lease })
  let reattachResult
  try {
    reattachResult = await registry.reattach(entry.workspace, id)
  } catch (error) {
    reattachResult = { ok: false, reason: String(error?.message ?? error), compensated: true, ...(isLeaseLost(error) ? { aborted: true, leaseLost: true } : {}) }
  }
  if (!reattachResult || !reattachResult.ok) {
    const aborted = reattachResult?.aborted === true || reattachResult?.leaseLost === true
    const abortedFields = aborted ? { aborted: true, abortedReason: ABORT_REASON } : {}
    if (reattachResult && reattachResult.compensated === false) {
      // 文件已经回到原位置，但恢复时新增的工作区成员关系没能撤回。
      // 此时若再把目录移回隔离区，注册表就会指向一个不存在的会话；保留在 dest 才是唯一一致的副本。
      invalidateSnapshot()
      if (!entry.legacy) { try { rmSync(trashMetaPath(paths.trash, name), { force: true }) } catch {} }
      const reason = reattachResult.reason || 'workspaceRegistry 服务不可用'
      return {
        ok: false,
        rolledBack: false,
        compensated: false,
        preservedAt: dest,
        unavailable: reattachResult.available === false,
        ...abortedFields,
        error: `已放回会话目录，但取消归档失败（${reason}），且本次新增的工作区挂载也未能撤回；`
          + `为避免留下悬空注册表条目，文件保留在原位置 ${dest}。未删除任何会话数据，请先恢复 workspaceRegistry 服务，再在面板刷新确认会话状态`,
      }
    }
    const rolledBack = restoreRollback(dest, src)
    const reason = reattachResult && reattachResult.reason ? reattachResult.reason : 'workspaceRegistry 服务不可用'
    return {
      ok: false,
      rolledBack,
      unavailable: reattachResult?.available === false,
      ...abortedFields,
      error: rolledBack
        ? `已放回会话目录但没能挂回工作区（${reason}），已撤销恢复，请稍后重试`
        : '已放回会话目录但没能挂回工作区，且撤销恢复失败；请检查原位置：' + dest,
    }
  }
  invalidateSnapshot()
  let warning
  let saved = false
  let leaseLostAtState = false
  try {
    const key = normalize(id)
    const res = await updateState(paths, (st) => {
      const seen = { ...st.seen }; delete seen[key]
      const retry = { ...st.retry }; delete retry[key]
      const pending = st.pendingCleanup.filter((x) => normalize(x) !== key)
      const restored = { ...st.restored }
      if (restoreProtectHours > 0) restored[key] = Date.now()
      else delete restored[key]
      return { ...st, seen, retry, pendingCleanup: pending, restored }
    }, log, makeLeaseGuard(lease))
    saved = Boolean(res?.ok)
  } catch (error) {
    saved = false
    if (isLeaseLost(error)) leaseLostAtState = true
  }
  if (!saved) {
    warning = leaseLostAtState
      ? '会话已恢复并挂回工作区，但恢复保护期没能写入状态文件（运行锁已失效），请刷新后确认并检查状态文件'
      : '会话已恢复并挂回工作区，但恢复保护期没能写入状态文件，请检查状态文件写入权限'
  }
  if (!entry.legacy) { try { rmSync(trashMetaPath(paths.trash, name), { force: true }) } catch {} }
  if (leaseLostAtState) {
    return {
      ok: false, aborted: true, leaseLost: true, rolledBack: false, restored: true, preservedAt: dest,
      dest, reattached: true, id, legacy: entry.legacy, abortedReason: ABORT_REASON, warning, error: warning,
    }
  }
  return { ok: true, dest, reattached: true, id, legacy: entry.legacy, warning: warning || undefined, ...(leaseLostAtState ? { leaseLost: true, abortedReason: ABORT_REASON } : {}) }
}

/**
 * 清掉隔离区里超过 keepDays 的旧条目。
 * options.lease：每个条目删除前 fence；锁失效时停止后续清理并返回 { ok:false, aborted:true, ... }。
 */
function purgeTrash(paths, keepDays, logger, options = {}) {
  const lease = options && options.lease ? options.lease : null
  const failed = []
  let removed = 0
  let aborted = false
  if (!(keepDays > 0)) return { ok: true, removed, failed }
  const cutoff = Date.now() - keepDays * 86_400_000
  for (const entry of listTrashEntries(paths.trash)) {
    try {
      const movedAt = Number.isFinite(entry.at) && entry.at > 0 ? entry.at : statSync(entry.dir).mtimeMs
      if (movedAt > cutoff) continue
      if (lockLost(lease)) { aborted = true; break }
      removeTrashDir(paths.trash, entry.name)
      removed += 1
    } catch (error) {
      failed.push({ name: entry.name, error: String(error?.message ?? error) })
    }
  }
  if (removed > 0) logger?.info?.(`auto-archive-cleaner: 隔离区清理 ${removed} 个过期条目（保留 ${keepDays} 天）`)
  return {
    ok: !aborted && failed.length === 0,
    removed,
    failed,
    ...(aborted ? { aborted: true, abortedReason: ABORT_REASON, error: ABORT_REASON } : {}),
  }
}

/** 主动永久清空隔离区：all=true 清全部；names 只清指定条目。调用方负责持锁。 */
function emptyTrash(paths, options, logger, hooks = {}) {
  const lease = hooks && hooks.lease ? hooks.lease : null
  const input = options && typeof options === 'object' ? options : {}
  const hasAll = Object.prototype.hasOwnProperty.call(input, 'all')
  const hasNames = Object.prototype.hasOwnProperty.call(input, 'names')
  if (hasAll === hasNames) return { ok: false, error: '必须且只能指定 all:true 或 names 其中一种' }
  const directNames = existsSync(paths.trash)
    ? readdirSync(paths.trash, { withFileTypes: true }).map((d) => d.name)
    : []
  let selected = []
  if (hasAll) {
    if (input.all !== true) return { ok: false, error: 'all 必须是 true' }
    // 清空隔离区 = 清理垃圾桶目录下的全部直属内容，包括旧格式、损坏残留、孤儿清单和临时文件。
    const directSet = new Set(directNames)
    selected = directNames
      // 条目旁的 .json 清单由 removeTrashDir 随目录一起删除，不重复计入条目数。
      .filter((name) => !(name.endsWith('.json') && directSet.has(name.slice(0, -5))))
      .map((name) => ({ name, dir: join(paths.trash, name) }))
  } else {
    if (!Array.isArray(input.names) || input.names.length === 0) return { ok: false, error: '需要指定要永久删除的隔离区条目' }
    if (input.names.length > 5000) return { ok: false, error: '一次最多清理 5000 个隔离区条目' }
    const wanted = new Set()
    for (const name of input.names) {
      if (typeof name !== 'string' || !/^[A-Za-z0-9._~-]+$/.test(name) || name === '.' || name === '..') return { ok: false, error: '条目名不合法' }
      wanted.add(name)
    }
    // 只允许删除隔离区直属、名称完全一致的已枚举目录；sidecar 清单一律不按名字删除。
    const entries = listTrashEntries(paths.trash)
    selected = entries.filter((e) => wanted.has(e.name))
  }
  let removed = 0
  let bytes = 0
  const failed = []
  let aborted = false
  for (const entry of selected) {
    if (lockLost(lease)) { aborted = true; break }
    let size = 0
    try {
      const st = lstatSync(entry.dir)
      size = st.isDirectory() ? dirSizeDeep(entry.dir) : (st.isSymbolicLink() ? 0 : st.size)
    } catch {}
    try {
      removeTrashDir(paths.trash, entry.name)
      if (existsSync(entry.dir)) throw new Error('条目仍存在')
      removed += 1
      bytes += size
    } catch (error) {
      failed.push({ name: entry.name, error: String(error?.message ?? error) })
    }
  }
  if (removed > 0) logger?.info?.(`auto-archive-cleaner: 手动永久删除隔离区 ${removed} 个条目，释放 ${formatSize(bytes)}`)
  if (aborted) {
    return { ok: false, aborted: true, abortedReason: ABORT_REASON, removed, bytes, failed, error: ABORT_REASON }
  }
  return { ok: failed.length === 0, removed, bytes, failed, error: failed.length ? `${failed.length} 个隔离区条目删除失败` : undefined }
}

export { moveToTrash, restoreFromTrash, purgeTrash, emptyTrash, describeTrashEntry, listTrashEntries }

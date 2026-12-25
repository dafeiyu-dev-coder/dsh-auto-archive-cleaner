/**
 * dsh-auto-archive-cleaner
 *
 * 插件组合根：归一化配置、装配各职责模块、注册设置 API 与定时器。
 * 具体清理/隔离/体检逻辑在各自的模块里；本文件不直接操作会话文件。
 */

import { validateConfigPatch } from './config.js'
import { normalizeWorkspaceRules } from './rules.js'
import { encodeWorkspaceDir, parseTrashName, validWebhookUrl } from './util.js'
import { parseRunWindow, computeNextRunAt, inRunWindow } from './schedule.js'
import { resolvePaths } from './paths.js'
import { compileProtection } from './protection.js'
import { acquireLock } from './lock.js'
import { registerApiRoutes } from './http.js'
import { cleanup } from './cleanup.js'
import { doctorScan } from './doctor.js'
import { manualDelete } from './manual.js'
import { moveToTrash, restoreFromTrash, purgeTrash, emptyTrash, describeTrashEntry, listTrashEntries } from './trash.js'

export const name = 'auto-archive-cleaner'
export const inject = ['webServer']

export function apply(ctx, rawConfig) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const enabled = config.enabled !== false
  if (!enabled) ctx?.logger?.info?.('auto-archive-cleaner: 总开关关闭，定时清理停用（手动按钮仍可用）')
  const MAX_INTERVAL_MINUTES = 10_080 // 7 天：超过浏览器/Node 定时器 2^31-1ms 上限会被当成 1ms
  const MAX_STARTUP_SECONDS = 86_400
  let intervalMinutes = Number.isFinite(config.intervalMinutes) && config.intervalMinutes > 0
    ? config.intervalMinutes
    : 10
  if (intervalMinutes > MAX_INTERVAL_MINUTES) {
    ctx?.logger?.warn?.(`auto-archive-cleaner: intervalMinutes=${intervalMinutes} 超过上限，按 ${MAX_INTERVAL_MINUTES} 分钟处理`)
    intervalMinutes = MAX_INTERVAL_MINUTES
  }
  let startupDelaySeconds = Number.isFinite(config.startupDelaySeconds) && config.startupDelaySeconds >= 0
    ? config.startupDelaySeconds
    : 30
  if (startupDelaySeconds > MAX_STARTUP_SECONDS) {
    ctx?.logger?.warn?.(`auto-archive-cleaner: startupDelaySeconds=${startupDelaySeconds} 超过上限，按 ${MAX_STARTUP_SECONDS} 秒处理`)
    startupDelaySeconds = MAX_STARTUP_SECONDS
  }
  const graceHours = Number.isFinite(config.graceHours) && config.graceHours >= 0 ? config.graceHours : 24
  const idleDays = Number.isFinite(config.idleDays) && config.idleDays > 0 ? config.idleDays : 0
  const autoArchiveDays = Number.isFinite(config.autoArchiveDays) && config.autoArchiveDays > 0 ? Math.floor(config.autoArchiveDays) : 0
  const idleIncludeActive = config.idleIncludeActive === true
  const keepRecent = Number.isFinite(config.keepRecent) && config.keepRecent > 0 ? Math.floor(config.keepRecent) : 0
  const protect = config.protect && typeof config.protect === 'object' ? config.protect : null
  const trashDays = Number.isFinite(config.trashDays) && config.trashDays > 0 ? Math.floor(config.trashDays) : 0
  // 允许小数 MB（Math.floor 会把 0.3 变成 0，等于静默关闭容量上限）
  const maxTotalMB = Number.isFinite(config.maxTotalMB) && config.maxTotalMB > 0 ? Number(config.maxTotalMB) : 0
  const maxTotalGB = Number.isFinite(config.maxTotalGB) && config.maxTotalGB > 0 ? Number(config.maxTotalGB) : 0
  const minFreeGB = Number.isFinite(config.minFreeGB) && config.minFreeGB > 0 ? Number(config.minFreeGB) : 0
  // 执行窗口按严格解析结果处理：非法 / 半填窗口失败关闭（停用自动清理），绝不钳制成全天。
  // effectiveConfig 里的 -1,-1 只是给设置面板展示的安全值；自动调度始终以 windowValid 为准。
  const windowConfig = parseRunWindow(config)
  const windowValid = windowConfig.valid
  const runHoursStart = windowValid ? windowConfig.start : -1
  const runHoursEnd = windowValid ? windowConfig.end : -1
  const describeWindowValue = (value) => {
    if (value === undefined) return '未设置'
    if (typeof value === 'string') return JSON.stringify(value)
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value)
    try { return JSON.stringify(value) ?? String(value) } catch { return String(value) }
  }
  const windowError = windowValid
    ? null
    : `执行窗口配置无效（runHoursStart=${describeWindowValue(config.runHoursStart)}，runHoursEnd=${describeWindowValue(config.runHoursEnd)}）：两端必须同时留空/为 -1（全天），或均为 0-23 的整数；自动清理已停用（手动清理不受影响）`
  const maxDeletesPerRun = Number.isFinite(config.maxDeletesPerRun) && config.maxDeletesPerRun >= 0
    ? Math.floor(config.maxDeletesPerRun)
    : 50
  const dryRun = config.dryRun === true
  // 删除前双保险：N 分钟内有写入的会话本轮跳过；0 表示关闭
  const protectActiveMinutes = Number.isFinite(config.protectActiveMinutes) && config.protectActiveMinutes >= 0
    ? Math.min(1440, Math.floor(config.protectActiveMinutes))
    : 5
  const restoreProtectHours = Number.isFinite(config.restoreProtectHours) && config.restoreProtectHours >= 0
    ? Math.min(87600, Number(config.restoreProtectHours))
    : 24
  // 可选：每轮有删除时推一个 JSON 摘要到这个地址
  const notifyWebhook = typeof config.notifyWebhook === 'string' && validWebhookUrl(config.notifyWebhook)
    ? config.notifyWebhook.trim()
    : ''
  const notifyWebhookIncludeIds = config.notifyWebhookIncludeIds === true
  const parsedRules = normalizeWorkspaceRules(config.workspaceRules)
  const workspaceRules = parsedRules.rules
  const workspaceRulesInvalid = parsedRules.errors.length > 0
  const logger = ctx?.logger ?? console
  if (workspaceRulesInvalid) logger?.warn?.(`auto-archive-cleaner: 工作区规则配置无效，自动清理已停用：${parsedRules.errors[0]}`)
  const paths = resolvePaths(config)

  if (windowError) logger?.warn?.(`auto-archive-cleaner: ${windowError}`)

  const idleEnabled = idleDays > 0 && idleIncludeActive
  if (idleDays > 0 && !idleIncludeActive) {
    logger?.warn?.('auto-archive-cleaner: idleDays 已设置但 idleIncludeActive 未开启，闲置删除不生效')
  }
  logger?.info?.(
    `auto-archive-cleaner: 数据目录 ${paths.home}，归档宽限 ${graceHours}h，`
    + `闲置删除 ${idleEnabled ? `${idleDays} 天（仅未归档）` : '关闭'}`,
  )

  // ---------- 设置面板用的本地 JSON API ----------
  const effectiveConfig = {
    enabled,
    intervalMinutes,
    startupDelaySeconds,
    graceHours,
    idleDays,
    autoArchiveDays,
    idleIncludeActive,
    keepRecent,
    trashDays,
    maxTotalMB,
    maxTotalGB,
    minFreeGB,
    runHoursStart,
    runHoursEnd,
    maxDeletesPerRun,
    dryRun,
    protectActiveMinutes,
    restoreProtectHours,
    notifyWebhook,
    notifyWebhookIncludeIds,
    workspaceRules,
    workspaceRulesInvalid,
    protect: protect && typeof protect === 'object'
      ? {
          ids: Array.isArray(protect.ids) ? protect.ids : [],
          titles: Array.isArray(protect.titles) ? protect.titles : [],
          workspaces: Array.isArray(protect.workspaces) ? protect.workspaces : [],
        }
      : { ids: [], titles: [], workspaces: [] },
  }
  const protectionErrors = compileProtection(protect).errors
  // 传给设置 API 的 configErrors：保护规则错误 + 执行窗口错误（窗口无效时自动清理已停用）。
  const configErrors = [...(windowError ? [...protectionErrors, windowError] : protectionErrors), ...(workspaceRulesInvalid ? parsedRules.errors.map((e) => `工作区规则无效：${e}`) : [])]
  // 调度器只读观测面：HTTP /state 与 /schedule 通过快照读取，绝不直接暴露内部可变对象。
  const schedulerState = { enabled, windowValid, running: false, nextRunAt: null }

  let webServer
  try { webServer = ctx?.webServer ?? (typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined) } catch { webServer = undefined }
  // 准入校验交给宿主：路由带 auth: required，由 DSH 的 WebServer 在调用 handler 前完成认证。
  if (webServer && typeof webServer.register === 'function') {
    registerApiRoutes({ ctx, webServer, effectiveConfig, protectionErrors: configErrors, paths, logger, scheduleState: schedulerState })
  }

  let disposed = false
  let timer = null
  let running = false

  let lastWindowLogHour = -1
  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const run = async () => {
    if (disposed || running) return
    if (!enabled || !windowValid) return
    const hour = new Date().getHours()
    if (!inRunWindow(runHoursStart, runHoursEnd, hour)) {
      if (lastWindowLogHour !== hour) {
        lastWindowLogHour = hour
        logger?.info?.(`auto-archive-cleaner: 当前 ${hour} 点不在执行窗口 ${runHoursStart}-${runHoursEnd}，本轮跳过`)
      }
      return
    }
    running = true
    schedulerState.running = true
    let lease = null
    try {
      lease = await acquireLock(paths, logger)
      if (!lease) return
      await cleanup(logger, effectiveConfig, paths, { ctx, lease })
    } catch (error) {
      logger?.warn?.(`auto-archive-cleaner: ${error?.message ?? error}`)
    } finally {
      if (lease) await lease.release()
      running = false
      schedulerState.running = false
    }
  }

  // 单次、可重排的定时器：每次触发先执行一轮（防重入），结束后再按 now + interval 计算下一个
  // 窗口内时刻。窗口无效 / 总开关关闭时完全不排定时器；手动 HTTP 路径不经过这里。
  const scheduleNext = (first) => {
    clearTimer()
    schedulerState.nextRunAt = null
    if (disposed || !enabled || !windowValid) return
    const nowMs = Date.now()
    const next = computeNextRunAt(nowMs, {
      intervalMinutes,
      start: runHoursStart,
      end: runHoursEnd,
      startupDelaySeconds,
      first,
    })
    schedulerState.nextRunAt = next ? next.getTime() : null
    if (!next) return
    const delay = Math.max(0, next.getTime() - nowMs)
    if (!inRunWindow(runHoursStart, runHoursEnd, new Date(nowMs).getHours())) {
      logger?.info?.(`auto-archive-cleaner: 当前不在执行窗口 ${runHoursStart}-${runHoursEnd}，下次运行 ${next.toLocaleString()}`)
    }
    timer = setTimeout(() => {
      timer = null
      schedulerState.nextRunAt = null
      if (disposed) return
      Promise.resolve()
        .then(run)
        .catch((error) => logger?.warn?.(`auto-archive-cleaner: ${error?.message ?? error}`))
        .finally(() => {
          if (!disposed) scheduleNext(false)
        })
    }, delay)
    timer.unref?.()
  }
  scheduleNext(true)

  ctx?.effect?.(() => () => {
    disposed = true
    schedulerState.nextRunAt = null
    clearTimer()
  }, 'auto-archive-cleaner: timer')
}

export const __test = { moveToTrash, restoreFromTrash, parseTrashName, purgeTrash, emptyTrash, describeTrashEntry, listTrashEntries, validateConfigPatch, encodeWorkspaceDir, inRunWindow, parseRunWindow, computeNextRunAt, nextRunAt: computeNextRunAt, doctorScan, manualDelete }

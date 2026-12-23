/**
 * dsh-auto-archive-cleaner
 *
 * 插件组合根：归一化配置、装配各职责模块、注册设置 API 与定时器。
 * 具体清理/隔离/体检逻辑在各自的模块里；本文件不直接操作会话文件。
 */

import { validateConfigPatch } from './config.js'
import { encodeWorkspaceDir, parseTrashName, inRunWindow } from './util.js'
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
  const runHoursStart = Number.isInteger(config.runHoursStart) ? Math.min(23, Math.max(-1, config.runHoursStart)) : -1
  const runHoursEnd = Number.isInteger(config.runHoursEnd) ? Math.min(23, Math.max(-1, config.runHoursEnd)) : -1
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
  const notifyWebhook = typeof config.notifyWebhook === 'string' && /^https?:\/\//i.test(config.notifyWebhook.trim())
    ? config.notifyWebhook.trim()
    : ''
  const notifyWebhookIncludeIds = config.notifyWebhookIncludeIds === true
  const logger = ctx?.logger ?? console
  const paths = resolvePaths(config)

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
    protect: protect && typeof protect === 'object'
      ? {
          ids: Array.isArray(protect.ids) ? protect.ids : [],
          titles: Array.isArray(protect.titles) ? protect.titles : [],
          workspaces: Array.isArray(protect.workspaces) ? protect.workspaces : [],
        }
      : { ids: [], titles: [], workspaces: [] },
  }
  const protectionErrors = compileProtection(protect).errors

  let webServer
  try { webServer = ctx?.webServer ?? (typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined) } catch { webServer = undefined }
  // 准入校验交给宿主：路由带 auth: required，由 DSH 的 WebServer 在调用 handler 前完成认证。
  if (webServer && typeof webServer.register === 'function') {
    registerApiRoutes({ ctx, webServer, effectiveConfig, protectionErrors, paths, logger })
  }

  let disposed = false
  let timer
  let running = false

  let lastWindowLogHour = -1
  const run = async () => {
    if (disposed || running) return
    if (!enabled) return
    const hour = new Date().getHours()
    if (!inRunWindow(runHoursStart, runHoursEnd, hour)) {
      if (lastWindowLogHour !== hour) {
        lastWindowLogHour = hour
        logger?.info?.(`auto-archive-cleaner: 当前 ${hour} 点不在执行窗口 ${runHoursStart}-${runHoursEnd}，本轮跳过`)
      }
      return
    }
    let release = null
    try {
      release = acquireLock(paths, logger)
      if (!release) return
      running = true
      await cleanup(logger, effectiveConfig, paths, { ctx })
    } catch (error) {
      logger?.warn?.(`auto-archive-cleaner: ${error?.message ?? error}`)
    } finally {
      if (release) release()
      running = false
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

export const __test = { moveToTrash, restoreFromTrash, parseTrashName, purgeTrash, emptyTrash, describeTrashEntry, listTrashEntries, validateConfigPatch, encodeWorkspaceDir, inRunWindow, doctorScan, manualDelete }

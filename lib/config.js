/**
 * 设置接口的配置校验。面板保存和直接调用 POST /config 共用这一份规则，
 * 避免 API 能把数组、字符串数字、半天执行窗口或不存在的键写进插件配置。
 */

import { validWebhookUrl } from './util.js'
import { normalizeWorkspaceRules } from './rules.js'

const NUMERIC = {
  intervalMinutes: [1, 10080, false],
  startupDelaySeconds: [0, 86400, false],
  graceHours: [0, 87600, false],
  idleDays: [0, 3650, false],
  autoArchiveDays: [0, 3650, true],
  keepRecent: [0, 1000, true],
  trashDays: [0, 3650, true],
  maxTotalMB: [0, 1048576, false],
  maxTotalGB: [0, 1024, false],
  minFreeGB: [0, 1024, false],
  runHoursStart: [-1, 23, true],
  runHoursEnd: [-1, 23, true],
  maxDeletesPerRun: [0, 100000, true],
  protectActiveMinutes: [0, 1440, true],
  restoreProtectHours: [0, 87600, false],
}

const BOOLEAN = ['enabled', 'dryRun', 'idleIncludeActive', 'notifyWebhookIncludeIds']
export const CONFIG_KEYS = [...Object.keys(NUMERIC).filter((k) => NUMERIC[k]), ...BOOLEAN, 'notifyWebhook', 'protect', 'workspaceRules']

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function validateConfigPatch(raw, current = {}) {
  if (!plainObject(raw)) return { ok: false, error: '配置必须是 JSON 对象' }
  const errors = []
  const patch = {}
  const keys = Object.keys(raw)
  if (keys.length === 0) return { ok: false, error: '没有需要保存的设置' }
  for (const key of keys) {
    if (!CONFIG_KEYS.includes(key)) {
      errors.push(`未知配置项：${key}`)
      continue
    }
    const value = raw[key]
    if (BOOLEAN.includes(key)) {
      if (typeof value !== 'boolean') errors.push(`${key} 必须是 true 或 false`)
      else patch[key] = value
      continue
    }
    if (NUMERIC[key]) {
      const [min, max, integer] = NUMERIC[key]
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push(`${key} 必须是数字`)
      } else if (value < min || value > max) {
        errors.push(`${key} 必须在 ${min}～${max} 之间`)
      } else if (integer && !Number.isInteger(value)) {
        errors.push(`${key} 必须是整数`)
      } else {
        patch[key] = value
      }
      continue
    }
    if (key === 'notifyWebhook') {
      if (typeof value !== 'string') { errors.push('notifyWebhook 必须是字符串'); continue }
      const url = value.trim()
      if (url.length > 2048) { errors.push('notifyWebhook 过长'); continue }
      if (url !== '') {
        if (/\s/.test(url)) { errors.push('notifyWebhook 不能包含空白字符'); continue }
        if (!validWebhookUrl(url)) errors.push('notifyWebhook 必须是以 http:// 或 https:// 开头、带有效主机名的地址')
        else patch.notifyWebhook = url
      } else patch.notifyWebhook = ''
      continue
    }
    if (key === 'protect') {
      if (!plainObject(value)) { errors.push('protect 必须是 { ids, titles, workspaces } 对象'); continue }
      const unknown = Object.keys(value).filter((k) => k !== 'ids' && k !== 'titles' && k !== 'workspaces')
      if (unknown.length > 0) { errors.push(`protect 包含未知字段：${unknown.join(', ')}`); continue }
      const next = {}
      for (const field of ['ids', 'titles', 'workspaces']) {
        const list = value[field] === undefined && field === 'titles' ? [] : value[field]
        if (!Array.isArray(list)) { errors.push(`protect.${field} 必须是字符串数组`); continue }
        const out = []
        for (const item of list) {
          if (typeof item !== 'string' || item.trim() === '') { errors.push(`protect.${field} 不能包含空白项`); break }
          const text = item.trim()
          if (text.length > 512 || text.includes('\0')) { errors.push(`protect.${field} 的条目过长或含控制字符`); break }
          if (field === 'ids' || field === 'titles') {
            try { new RegExp(text, 'i') } catch { errors.push(`protect.${field} 里的正则不合法：${text}`); break }
          }
          out.push(text)
        }
        next[field] = out
      }
      if (!errors.length) patch.protect = next
    }
    if (key === 'workspaceRules') {
      const normalized = normalizeWorkspaceRules(value)
      if (normalized.errors.length) errors.push(...normalized.errors.map((e) => `工作区规则无效：${e}`))
      else patch.workspaceRules = normalized.rules
      continue
    }
  }
  // 执行窗口只能是「全天」或「两端都在 0～23」，半开窗口会悄悄变成全天，必须拒绝。
  const hasStart = Object.prototype.hasOwnProperty.call(patch, 'runHoursStart')
  const hasEnd = Object.prototype.hasOwnProperty.call(patch, 'runHoursEnd')
  if (hasStart || hasEnd) {
    const start = hasStart ? patch.runHoursStart : Number(current.runHoursStart)
    const end = hasEnd ? patch.runHoursEnd : Number(current.runHoursEnd)
    const allDay = start === -1 && end === -1
    const range = Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= 23 && end >= 0 && end <= 23
    if (!allDay && !range) errors.push('执行窗口需要两端都留空（全天），或两端都填 0～23 的整点')
  }
  if (errors.length > 0) return { ok: false, error: errors[0], errors }
  return { ok: true, patch }
}

/**
 * 执行窗口与下一次运行时间的纯计算模块（不读写文件、不创建定时器）。
 *
 * 窗口合法形式只有两种：
 *   - 两端都缺省（undefined）或两端都为 -1：全天；
 *   - 两端都是 0..23 的整数：按 [start, end) 的整点区间判断；start === end 仍表示全天；
 * 跨零点（start > end）表示 [start, 24) ∪ [0, end)。
 * 其他任何写法（只填一端、小数、字符串、越界、null 等）都判为无效，绝不钳制/回退成另一个
 * 合法窗口；调用方应在无效时停用自动调度。手动清理不经过这里。
 *
 * 判定复用 util.inRunWindow，保证调度器与运行前检查逐字一致（结束小时不含）。
 */

import { inRunWindow } from './util.js'

export { inRunWindow }

export const WINDOW_ERROR_MESSAGE = '执行窗口无效：runHoursStart 与 runHoursEnd 必须同时缺省或均为 -1（全天），或均为 0-23 的整数'

function invalidWindow() {
  return { valid: false, allDay: false, start: null, end: null, error: WINDOW_ERROR_MESSAGE }
}

/**
 * 严格解析原始配置里的执行窗口。
 * @param {object} [config] 原始配置；字段缺省（undefined）视为未填写。
 * @returns {{valid:boolean, allDay:boolean, start:number|null, end:number|null, error:string|null}}
 */
export function parseRunWindow(config) {
  const source = config && typeof config === 'object' ? config : {}
  const start = source.runHoursStart
  const end = source.runHoursEnd
  const startAbsent = start === undefined
  const endAbsent = end === undefined
  if (startAbsent && endAbsent) return { valid: true, allDay: true, start: -1, end: -1, error: null }
  if (startAbsent || endAbsent) return invalidWindow()
  if (start === -1 && end === -1) return { valid: true, allDay: true, start: -1, end: -1, error: null }
  const inRange = Number.isInteger(start) && Number.isInteger(end)
    && start >= 0 && start <= 23 && end >= 0 && end <= 23
  if (!inRange) return invalidWindow()
  return { valid: true, allDay: start === end, start, end, error: null }
}

/**
 * 计算下一次自动清理时间。
 *
 * now 之后的第一个候选点 = now + startupDelaySeconds（首次启动）或 now + intervalMinutes（一轮结束后）。
 * 候选点落在窗口内则原样返回（保留分钟/秒）；否则从候选点之后的本地整点边界开始逐小时查找，
 * 返回第一个小时允许的本地整点（分/秒/毫秒归零）。跨零点、夏令时跳过/重复的小时都由真实
 * Date 运算推进，最多检查 30 个小时边界；找不到（或窗口无效）返回 null，由调用方停用自动调度。
 *
 * @param {Date|number} now
 * @param {{intervalMinutes?:number, start?:number, end?:number, startupDelaySeconds?:number, first?:boolean}} options
 * @returns {Date|null}
 */
export function computeNextRunAt(now, options = {}) {
  const baseMs = now instanceof Date ? now.getTime() : Number(now)
  if (!Number.isFinite(baseMs)) return null
  const intervalMinutes = options.intervalMinutes
  if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0) return null
  const parsed = parseRunWindow({ runHoursStart: options.start, runHoursEnd: options.end })
  if (!parsed.valid) return null
  const first = options.first === true
  const delaySeconds = first && Number.isFinite(options.startupDelaySeconds) && options.startupDelaySeconds >= 0
    ? options.startupDelaySeconds
    : 0
  const dueMs = baseMs + (first ? delaySeconds * 1000 : intervalMinutes * 60_000)
  const due = new Date(dueMs)
  if (parsed.allDay || inRunWindow(parsed.start, parsed.end, due.getHours())) return due

  let cursor = new Date(dueMs)
  for (let step = 0; step < 30; step += 1) {
    // 从候选点之后的下一个本地整点开始；setHours 走真实本地时间，自动处理跨日/夏令时。
    cursor = new Date(cursor.getTime())
    cursor.setHours(cursor.getHours() + 1, 0, 0, 0)
    if (inRunWindow(parsed.start, parsed.end, cursor.getHours())) return cursor
  }
  return null
}

export const nextRunAt = computeNextRunAt

/**
 * 把插件里实时维护的调度器状态克隆成可安全 JSON 化的快照。
 * HTTP 层绝不直接暴露可变内部对象；非法/未知字段一律收敛为安全值。
 *
 * @param {object|null|undefined} state
 * @param {number} [now]
 * @returns {{enabled:boolean, windowValid:boolean, running:boolean, nextRunAt:number|null, serverTime:number}}
 */
export function createScheduleSnapshot(state, now = Date.now()) {
  const source = state && typeof state === 'object' ? state : {}
  const next = source.nextRunAt
  const serverTime = Number.isFinite(now) ? Number(now) : Date.now()
  return {
    enabled: source.enabled === true,
    windowValid: source.windowValid === true,
    running: source.running === true,
    nextRunAt: Number.isFinite(next) && next > 0 ? Number(next) : null,
    serverTime,
  }
}

// 纯格式化/文案工具；不依赖 React 或 DOM。
const fmtSize = (bytes) => {
  const n = Number(bytes) || 0
  if (n < 1024) return n + ' B'
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1 }
  return v.toFixed(1) + ' ' + units[i]
}

const fmtWhen = (ts) => {
  const n = Number(ts)
  return Number.isFinite(n) && n > 0 ? new Date(n).toLocaleString() : ''
}

const REASON_LABELS = {
  whitelist: '白名单', active: '最近有写入', currentSession: '当前正在使用',
  backoff: '退避重试中', orphan: '目录里没有会话日志', failed: '删除失败',
  overLimit: '超过单轮上限', restored: '恢复保护期',
  'archived-grace': '归档宽限到期', 'auto-archive-grace': '自动归档后宽限到期',
  idle: '闲置到期', 'auto-archive': '自动归档到期',
}

const reasonEntries = (reasons) => {
  const keys = Object.keys(REASON_LABELS)
  if (reasons && typeof reasons === 'object') {
    for (const key of Object.keys(reasons)) {
      if (!keys.includes(key)) keys.push(key)
    }
  }
  return keys
    .filter((key) => reasons && Number(reasons[key]) > 0)
    .map((key) => ({ key, count: Number(reasons[key]), label: REASON_LABELS[key] || key }))
}

const describeReasons = (reasons) => reasonEntries(reasons)
  .map((entry) => `${entry.label} ${entry.count} 个`)
  .join('、')

const errText = (error) => String((error && error.message) || error || '未知错误')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 调度状态只用于展示：以服务端快照时间为基准，不依赖浏览器时钟与服务器时钟一致。
// 返回 null 表示旧后端没有提供调度信息，此时面板不显示这一枚状态，不冒充“已暂停”。
const formatScheduleStatus = (schedule, now = Date.now()) => {
  if (!schedule || typeof schedule !== 'object') return null
  if (schedule.enabled !== true) {
    return { tone: 'neutral', label: '自动清理已暂停', title: '总开关关闭：不再定时清理，手动按钮仍可用。' }
  }
  if (schedule.windowValid !== true) {
    return { tone: 'warn', label: '自动清理已停用 · 执行窗口无效', title: '执行窗口配置无效：自动调度已停用，请修正规则并保存。' }
  }
  if (schedule.running === true) {
    return { tone: 'accent', label: '自动清理运行中…', title: '正在执行一轮自动清理；本轮结束后会安排下一次检查。' }
  }
  const next = Number(schedule.nextRunAt)
  if (!Number.isFinite(next) || next <= 0 || next > 8.64e15) {
    return { tone: 'neutral', label: '下一次自动清理待安排', title: '调度器当前没有排定的自动清理时间（插件可能正在重载或尚未启动定时器）。' }
  }
  const serverTime = Number(schedule.serverTime)
  const candidateReference = Number.isFinite(serverTime) && serverTime > 0 ? serverTime : Number(now)
  const reference = Number.isFinite(candidateReference) && candidateReference > 0 && candidateReference <= 8.64e15 ? candidateReference : NaN
  const when = new Date(next).toLocaleString()
  const title = `下次自动清理：${when}`
  if (!Number.isFinite(reference)) return { tone: 'accent', label: '已安排自动清理', title }
  const diff = next - reference
  if (diff <= 60_000) return { tone: 'success', label: '不到 1 分钟后自动清理', title }
  if (diff < 3_600_000) return { tone: 'accent', label: `约 ${Math.ceil(diff / 60_000)} 分钟后自动清理`, title }
  const refDate = new Date(reference)
  const nextDate = new Date(next)
  const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((dayStart(nextDate) - dayStart(refDate)) / 86_400_000)
  const hhmm = `${String(nextDate.getHours()).padStart(2, '0')}:${String(nextDate.getMinutes()).padStart(2, '0')}`
  const label = days === 0 ? `今天 ${hhmm} 自动清理`
    : days === 1 ? `明天 ${hhmm} 自动清理`
      : `${nextDate.getMonth() + 1}/${nextDate.getDate()} ${hhmm} 自动清理`
  return { tone: 'accent', label, title }
}

const formatFailureList = (failed) => {
  if (!Array.isArray(failed) || failed.length === 0) return ''
  const parts = failed.slice(0, 4).map((item) => {
    if (typeof item === 'string') return item
    if (item && typeof item === 'object') {
      const name = item.name || item.id || ''
      const why = item.error || item.reason || ''
      if (name && why) return `${name}：${why}`
      return String(name || why || '未知失败项')
    }
    return String(item)
  })
  return '（' + parts.join('；') + (failed.length > 4 ? '…' : '') + '）'
}

// 扫描诊断兼容旧后的 string、对象以及混合数组；展示前做有上限的摘要，避免错误面板被长路径刷满。
const normalizeScanErrors = (value) => {
  const raw = Array.isArray(value) ? value : (value == null || value === '' ? [] : [value])
  const lines = []
  for (const item of raw) {
    let text = ''
    if (typeof item === 'string') {
      text = item.trim()
    } else if (item && typeof item === 'object') {
      const detail = item.error || item.message || item.reason || ''
      const path = item.path || item.dir || item.workspace || ''
      if (detail && path) text = `${path}：${detail}`
      else if (detail || path) text = String(detail || path)
      else {
        try { text = JSON.stringify(item) } catch (error) { text = String(item) }
      }
    } else if (item != null) {
      text = String(item)
    }
    text = String(text || '').trim()
    if (text && !lines.includes(text)) lines.push(text)
  }
  return lines
}

const scanErrorSummary = (value) => {
  const lines = normalizeScanErrors(value)
  if (lines.length === 0) return ''
  const shown = lines.slice(0, 3).join('；')
  return lines.length > 3 ? `${shown}；等 ${lines.length} 项` : shown
}

// 业务失败仍可能带 HTTP 200；优先保留服务端的 error，再附上扫描明细摘要。
const scanFailureMessage = (j, fallback) => {
  const data = j && typeof j === 'object' ? j : {}
  const base = data.error ? String(data.error) : String(fallback || '服务端未能完成读取')
  const scan = scanErrorSummary(data.scanErrors)
  if (!scan || base.includes(scan)) return base
  return `${base}；扫描错误：${scan}`
}

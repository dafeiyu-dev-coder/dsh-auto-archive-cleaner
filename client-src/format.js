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

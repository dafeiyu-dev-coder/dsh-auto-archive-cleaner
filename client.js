// 由 scripts/build-client.cjs 生成，请勿手改。
// 修改请编辑 client-src/ 下的源文件，然后运行：node scripts/build-client.cjs
window.__ModuleLoader__.load({
  id: 'dsh-auto-archive-cleaner',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
// ---- client-src/format.js ----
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

// ---- client-src/api.js ----
// 宿主 API 访问；网络错误、非 JSON 响应和 HTTP 错误都在这里归一为可读文案。
const API = '/auto-archive-cleaner/api'

async function request(path, init) {
  let res
  try {
    res = await fetch(API + path, Object.assign({ credentials: 'same-origin' }, init || {}))
  } catch (error) {
    throw new Error('网络请求失败：' + errText(error))
  }
  let text = ''
  try {
    text = await res.text()
  } catch (error) {
    throw new Error(`读取响应失败（HTTP ${res.status}）：` + errText(error))
  }
  let data = null
  if (text) {
    try { data = JSON.parse(text) } catch (error) { data = null }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    data = {
      ok: false,
      error: res.status === 401
        ? '未授权或登录已失效，请重新登录后再试'
        : `服务器返回了无法解析的内容（HTTP ${res.status}）`,
    }
  }
  return { status: res.status, httpOk: res.ok, data }
}

function httpError(result) {
  const data = (result && result.data) || {}
  if (data.error) return String(data.error)
  if (result && result.status === 401) return '未授权或登录已失效，请重新登录后再试'
  if (result && result.status === 409) return '另一个实例正在清理，稍后再试'
  return `请求失败（HTTP ${result ? result.status : '?'}）`
}

async function getJson(path) {
  const result = await request(path, { method: 'GET' })
  // 个别只读接口（候选/概况/洞察）需要读取 HTTP 200 的业务失败体里的 scanErrors 或 blocked；
  // 只对这些接口放行带 scanErrors（或 blocked:true）的 ok:false 响应，其他接口仍统一抛错。
  const data = result.data
  const readOnlyDiagnostic = path === '/stats' || path.indexOf('/candidates?') === 0
  const businessScanFailure = readOnlyDiagnostic && data.ok === false
    && Object.prototype.hasOwnProperty.call(data, 'scanErrors')
  const insightsBlocked = path.indexOf('/insights?') === 0 && data.ok === false
    && (data.blocked === true || Object.prototype.hasOwnProperty.call(data, 'scanErrors'))
  if (!result.httpOk || (data.ok !== true && !businessScanFailure && !insightsBlocked)) {
    throw new Error(httpError(result))
  }
  return data
}

function postJson(path, body) {
  return request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body === undefined ? {} : body),
  })
}

// ---- client-src/form-model.js ----
// 表单模型：与 lib/config.js 的规则对齐；不静默 clamp，任何字段错误都阻止请求。
const LIMITS = {
  intervalMinutes: [1, 10080],
  startupDelaySeconds: [0, 86400],
  graceHours: [0, 87600],
  maxDeletesPerRun: [0, 100000, true],
  idleDays: [0, 3650],
  autoArchiveDays: [0, 3650, true],
  keepRecent: [0, 1000, true],
  trashDays: [0, 3650, true],
  maxTotalMB: [0, 1048576],
  maxTotalGB: [0, 1024],
  minFreeGB: [0, 1024],
  runHoursStart: [-1, 23, true],
  runHoursEnd: [-1, 23, true],
  protectActiveMinutes: [0, 1440, true],
  restoreProtectHours: [0, 87600],
}

const NUMBERS = [
  ['intervalMinutes', '检查间隔（分钟）', ''],
  ['startupDelaySeconds', '启动后延迟（秒）', ''],
  ['graceHours', '归档宽限期（小时）', '归档后至少等待这么久才允许被清理；立即清理也不会绕过宽限期。'],
  ['maxDeletesPerRun', '单轮最多删（0=只看不删）', ''],
  ['autoArchiveDays', '自动归档：多少天没动（只能填整数，0=关闭）', '只能填整数；服务端按整天生效，不支持小数。'],
  ['idleDays', '闲置天数（0=关闭，需先开上面的开关）', ''],
  ['keepRecent', '保留最近 N 个会话（0=关闭）', '不被闲置、容量、自动归档规则选中的最近 N 个会话（0=关闭）。'],
  ['trashDays', '隔离区保留天数（只能填整数，0=直接永久删除）', '只能填整数。大于 0：清理的会话先移入隔离区，保留 N 天后永久删除；0=不隔离，手动删除会直接永久删除。手动清空隔离区不受此天数限制。'],
  ['maxTotalMB', '会话总量上限（MB，0=关闭）', ''],
  ['maxTotalGB', '会话总量上限（GB，0=关闭，优先于 MB）', ''],
  ['minFreeGB', '磁盘剩余下限（GB，0=关闭）', ''],
  ['runHoursStart', '执行窗口开始小时（-1=全天，需和结束小时成对）', '两端都为 -1 表示全天；或两端都填 0～23 的整点。开始等于结束也表示全天；只填一端会保存失败。'],
  ['runHoursEnd', '执行窗口结束小时（-1=全天，需和开始小时成对）', '两端都为 -1 表示全天；或两端都填 0～23 的整点。开始等于结束也表示全天；只填一端会保存失败。'],
  ['protectActiveMinutes', '删除前保护：最近 N 分钟有写入就跳过（只能填整数，0=关闭）', '只能填整数；不支持小数分钟，0 表示关闭该保护。'],
  ['restoreProtectHours', '恢复保护期（小时，0=关闭）', '恢复后的会话在 N 小时内不参与自动/闲置/容量清理（0=关闭；手动删除仍可用）。'],
]

const NUM_DEFAULTS = {
  intervalMinutes: 10,
  startupDelaySeconds: 30,
  graceHours: 24,
  maxDeletesPerRun: 50,
  idleDays: 0,
  autoArchiveDays: 0,
  keepRecent: 0,
  trashDays: 0,
  maxTotalMB: 0,
  maxTotalGB: 0,
  minFreeGB: 0,
  runHoursStart: -1,
  runHoursEnd: -1,
  protectActiveMinutes: 5,
  restoreProtectHours: 24,
}

const SWITCHES = [
  ['enabled', '总开关（关闭后不再定时清理，手动按钮仍可用）', 'primary'],
  ['dryRun', 'dryRun（定时清理只看不删；立即清理不受此项限制）', 'warn'],
  ['idleIncludeActive', '启用闲置删除（只作用于未归档会话）', 'danger'],
  ['notifyWebhookIncludeIds', 'Webhook 摘要里附带被删会话 id（默认关，注意隐私）', 'warn'],
]

const SWITCH_DEFS = Object.fromEntries(SWITCHES.map(([key, label, tone]) => [key, { key, label, tone }]))
const NUMBER_DEFS = Object.fromEntries(NUMBERS.map(([key, label, hint]) => [key, { key, label, hint }]))

const RULE_GROUPS = [
  {
    id: 'cadence',
    step: '01',
    title: '运行节奏',
    description: '多久检查一次、启动后何时开始，以及每轮最多处理多少。',
    switches: ['enabled', 'dryRun'],
    numbers: ['intervalMinutes', 'startupDelaySeconds', 'maxDeletesPerRun'],
  },
  {
    id: 'archive',
    step: '02',
    title: '归档与闲置',
    description: '自动归档、闲置删除与最近会话保护共同决定候选范围。',
    switches: ['idleIncludeActive'],
    numbers: ['autoArchiveDays', 'idleDays', 'keepRecent', 'graceHours'],
    note: '必须打开「启用闲置删除」，「闲置天数」才会生效；归档会话不走这条，仍由宽限期负责。',
  },
  {
    id: 'capacity',
    step: '03',
    title: '容量与隔离',
    description: '总量与磁盘阈值、隔离区保留时间，以及删除前的活跃与恢复保护。',
    switches: [],
    numbers: ['maxTotalMB', 'maxTotalGB', 'minFreeGB', 'trashDays', 'protectActiveMinutes', 'restoreProtectHours'],
  },
  {
    id: 'window',
    step: '04',
    title: '时间窗口',
    description: '定时清理只在允许的整点范围内执行；立即清理会忽略此窗口。',
    switches: [],
    numbers: ['runHoursStart', 'runHoursEnd'],
  },
]

function lineToArray(text) {
  return String(text || '').split('\n').map((s) => s.trim()).filter(Boolean)
}

// 工作区级规则覆盖：表单草稿里只保存文本（空串=继承全局），保存前统一归一化为 number|null。
// never=true 仅禁止自动清理，手动删除仍可用；没有任何覆盖且 never=false 的工作区不写入。
const WORKSPACE_RULE_FIELDS = [
  ['graceHours', '归档宽限期（小时）'],
  ['idleDays', '闲置天数'],
  ['autoArchiveDays', '自动归档天数'],
  ['keepRecent', '保留最近会话数'],
  ['maxTotalMB', '会话总量上限（MB）'],
]

function workspaceRuleText(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
}

// 与 lib/rules.js 的 canonicalWorkspacePath 同口径：Windows 盘符路径大小写/斜杠/尾斜杠
// 都只是写法差异。浏览器端不知道宿主平台，但盘符路径必然是 Windows；其它路径保留大小写。
function canonicalWorkspaceKey(value) {
  let p = String(value == null ? '' : value).trim().replace(/\\/g, '/').replace(/\/+/g, '/')
  if (p.length > 1) p = p.replace(/\/+$/, '')
  if (/^[A-Za-z]:\//.test(p)) p = p.toLowerCase()
  return p
}

function workspaceRuleDraft(rule) {
  const r = rule && typeof rule === 'object' && !Array.isArray(rule) ? rule : {}
  const next = { path: typeof r.path === 'string' ? r.path.trim() : '', never: r.never === true }
  for (const [key] of WORKSPACE_RULE_FIELDS) next[key] = workspaceRuleText(r[key])
  return next
}

function workspaceRulesFromConfig(config) {
  const c = config && typeof config === 'object' ? config : {}
  const raw = Array.isArray(c.workspaceRules) ? c.workspaceRules : []
  const seen = new Set()
  const list = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || typeof item.path !== 'string') continue
    const path = item.path.trim()
    const key = canonicalWorkspaceKey(path)
    if (!path || seen.has(key)) continue
    seen.add(key)
    list.push({ ...workspaceRuleDraft(item), path })
  }
  return list
}

// 一行草稿是否为空规则：never 关闭且所有覆盖字段都是空串时，不视为一条规则。
function isWorkspaceRuleDraftEmpty(rule) {
  if (!rule || rule.never === true) return false
  for (const [key] of WORKSPACE_RULE_FIELDS) {
    if (String(rule[key] == null ? '' : rule[key]).trim() !== '') return false
  }
  return true
}

function normalizeWorkspaceRules(rules) {
  const errors = []
  const list = []
  const raw = Array.isArray(rules) ? rules : []
  if (raw.length > 100) return { errors: ['workspaceRules 最多 100 条'], list }
  const seen = new Set()
  for (const rule of raw) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      errors.push('工作区规则格式不合法')
      continue
    }
    const path = String(rule.path == null ? '' : rule.path).trim()
    if (!path) {
      errors.push('工作区规则缺少工作区路径')
      continue
    }
    if (path.length > 1024 || path.includes('\0')) {
      errors.push(`工作区规则「${path.slice(0, 40)}${path.length > 40 ? '…' : ''}」的路径过长或含控制字符`)
      continue
    }
    const key = canonicalWorkspaceKey(path)
    if (seen.has(key)) {
      errors.push(`工作区规则存在重复的工作区：${path}`)
      continue
    }
    seen.add(key)
    const values = {}
    let hasOverride = rule.never === true
    for (const [key, label] of WORKSPACE_RULE_FIELDS) {
      const prefix = `工作区规则「${path}」的${label}`
      const rawValue = rule[key]
      let value = null
      if (rawValue === null || rawValue === undefined) {
        value = null
      } else if (typeof rawValue === 'number') {
        if (!Number.isFinite(rawValue)) { errors.push(`${prefix}必须是有限数字`); continue }
        value = rawValue
      } else {
        const text = String(rawValue).trim()
        if (text === '') {
          value = null
        } else {
          const parsed = Number(text)
          if (!Number.isFinite(parsed)) { errors.push(`${prefix}必须是数字`); continue }
          value = parsed
        }
      }
      if (value === null) {
        values[key] = null
        continue
      }
      const [lo, hi, integer] = LIMITS[key] || [0, Infinity]
      if (value < lo) {
        errors.push(value < 0 ? `${prefix}不能为负数` : `${prefix}必须在 ${lo}～${hi} 之间`)
        continue
      }
      if (value > hi) {
        errors.push(`${prefix}必须在 ${lo}～${hi} 之间`)
        continue
      }
      if (integer && !Number.isInteger(value)) {
        errors.push(`${prefix}必须是整数`)
        continue
      }
      values[key] = value
      hasOverride = true
    }
    if (hasOverride) {
      // 后端按整份替换保存；未覆盖的字段显式写 null，表示继承全局；字段顺序固定，便于比较/审计。
      const entry = { path, never: rule.never === true }
      for (const [key] of WORKSPACE_RULE_FIELDS) {
        entry[key] = Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null
      }
      list.push(entry)
    }
  }
  return { errors, list }
}

function formFromConfig(config) {
  const c = config && typeof config === 'object' ? config : {}
  const next = {}
  for (const [key] of SWITCHES) next[key] = c[key] === true
  for (const [key] of NUMBERS) {
    const value = c[key]
    next[key] = typeof value === 'number' && Number.isFinite(value)
      ? value
      : (Object.prototype.hasOwnProperty.call(NUM_DEFAULTS, key) ? NUM_DEFAULTS[key] : 0)
  }
  const protect = c.protect && typeof c.protect === 'object' ? c.protect : {}
  next.protectIds = Array.isArray(protect.ids) ? protect.ids.map(String).join('\n') : ''
  next.protectTitles = Array.isArray(protect.titles) ? protect.titles.map(String).join('\n') : ''
  next.protectWorkspaces = Array.isArray(protect.workspaces) ? protect.workspaces.map(String).join('\n') : ''
  next.notifyWebhook = typeof c.notifyWebhook === 'string' ? c.notifyWebhook : ''
  next.workspaceRules = workspaceRulesFromConfig(c)
  return next
}

function validateForm(form) {
  const errors = []
  const patch = {}
  for (const [key] of SWITCHES) patch[key] = form[key] === true
  for (const [key, label] of NUMBERS) {
    const [lo, hi, integer] = LIMITS[key] || [0, Infinity]
    const value = form[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push(`${label} 必须是有限数字`)
      continue
    }
    if (value < lo || value > hi) {
      errors.push(`${label} 必须在 ${lo}～${hi} 之间`)
      continue
    }
    if (integer && !Number.isInteger(value)) {
      errors.push(`${label} 必须是整数`)
      continue
    }
    patch[key] = value
  }

  const ids = lineToArray(form.protectIds)
  const titles = lineToArray(form.protectTitles)
  const workspaces = lineToArray(form.protectWorkspaces)
  for (const text of ids) {
    if (text.length > 512 || text.includes('\0')) {
      errors.push('白名单 · 会话 ID 的条目过长或含控制字符')
      continue
    }
    try {
      new RegExp(text, 'i')
    } catch (error) {
      errors.push(`白名单 · 会话 ID 的正则不合法：${text}`)
    }
  }
  for (const text of titles) {
    if (text.length > 512 || text.includes('\0')) {
      errors.push('白名单 · 工作区标题的条目过长或含控制字符')
      continue
    }
    try {
      new RegExp(text, 'i')
    } catch (error) {
      errors.push(`白名单 · 工作区标题的正则不合法：${text}`)
    }
  }
  for (const text of workspaces) {
    if (text.length > 512 || text.includes('\0')) {
      errors.push('白名单 · 工作区路径的条目过长或含控制字符')
    }
  }
  patch.protect = { ids, titles, workspaces }

  const hook = String(form.notifyWebhook == null ? '' : form.notifyWebhook).trim()
  if (hook.length > 2048) {
    errors.push('Webhook 地址过长（最多 2048 个字符）')
  } else if (hook) {
    if (/\s/.test(hook)) {
      errors.push('Webhook 不能包含空白字符')
    } else if (hook.includes('\\') || !/^(?:https?):\/\/[^/?#]+/i.test(hook)) {
      // new URL('http:example.com') 会把缺斜杠的写法归一成合法 URL，但插件的
      // 通知器只识别字面量 http:// 或 https:// 前缀；反斜杠、缺主机名（https:///x）
      // 等写法会在后端被拒，必须在前端同一口径失败，不能显示“可保存”。
      errors.push('Webhook 只支持 http:// 或 https:// 地址')
    } else {
      try {
        const parsed = new URL(hook)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          errors.push('Webhook 只支持 http:// 或 https:// 地址')
        } else if (!parsed.hostname) {
          errors.push('Webhook 缺少主机名')
        }
      } catch (error) {
        errors.push('Webhook 必须是空或合法的 http(s) URL')
      }
    }
  }
  patch.notifyWebhook = hook

  const s = form.runHoursStart
  const e = form.runHoursEnd
  if (typeof s === 'number' && typeof e === 'number' && Number.isFinite(s) && Number.isFinite(e)) {
    const allDay = s === -1 && e === -1
    const range = s >= 0 && s <= 23 && e >= 0 && e <= 23 && Number.isInteger(s) && Number.isInteger(e)
    if (!allDay && !range) {
      errors.push('执行窗口需要两端都为 -1（全天），或两端都为 0～23 的整数')
    }
  }

  const ruleCheck = normalizeWorkspaceRules(form.workspaceRules)
  for (const text of ruleCheck.errors) errors.push(text)
  if (ruleCheck.errors.length === 0) patch.workspaceRules = ruleCheck.list

  const nextForm = {
    ...form,
    protectIds: ids.join('\n'),
    protectTitles: titles.join('\n'),
    protectWorkspaces: workspaces.join('\n'),
    notifyWebhook: hook,
    workspaceRules: Array.isArray(form.workspaceRules) ? form.workspaceRules : [],
  }
  return { errors, patch, form: nextForm }
}

function readPlanned(j, details, trashDays) {
  const list = Array.isArray(details) ? details : []
  let fallbackCount = 0
  let fallbackBytes = 0
  for (const d of list) {
    if (d && d.action === 'delete') {
      fallbackCount += 1
      fallbackBytes += Number(d.size) || 0
    }
  }
  const raw = j && j.planned
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { count: raw, bytes: fallbackBytes, trashCount: trashDays > 0 ? raw : 0 }
  }
  if (raw && typeof raw === 'object') {
    const count = Number.isFinite(Number(raw.count)) ? Number(raw.count) : fallbackCount
    const bytes = Number.isFinite(Number(raw.bytes)) ? Number(raw.bytes) : fallbackBytes
    let trashCount = null
    if (typeof raw.toTrash === 'number' && Number.isFinite(raw.toTrash) && raw.toTrash >= 0 && raw.toTrash <= count) {
      trashCount = raw.toTrash
    } else if (typeof raw.toTrash === 'boolean') {
      trashCount = raw.toTrash ? count : 0
    }
    if (trashCount === null) trashCount = trashDays > 0 ? count : 0
    return { count, bytes, trashCount }
  }
  return { count: fallbackCount, bytes: fallbackBytes, trashCount: trashDays > 0 ? fallbackCount : 0 }
}

// ---- client-src/appearance.js ----
// 面板外观偏好：只影响 .aac-panel 自身，不修改宿主主题。
// 纯函数负责解析/持久化；useAppearance 负责 React 状态与系统配色订阅。
const APPEARANCE_KEY = 'aac.appearance.v1'
const APPEARANCE_MODES = ['system', 'light', 'dark']
const APPEARANCE_QUERY = '(prefers-color-scheme: dark)'

function normalizeAppearance(value) {
  return APPEARANCE_MODES.includes(value) ? value : 'system'
}

function panelStorage(win) {
  try { return win && win.localStorage } catch { return undefined }
}

function readAppearance(storage) {
  try { return normalizeAppearance(storage && storage.getItem ? storage.getItem(APPEARANCE_KEY) : null) } catch { return 'system' }
}

function writeAppearance(mode, storage) {
  try {
    if (storage && typeof storage.setItem === 'function') {
      storage.setItem(APPEARANCE_KEY, normalizeAppearance(mode))
      return true
    }
  } catch { /* 隐私模式或存储被禁用：仅在当前会话生效 */ }
  return false
}

function systemPrefersDark(win) {
  try {
    return typeof win?.matchMedia === 'function' ? win.matchMedia(APPEARANCE_QUERY).matches === true : false
  } catch { return false }
}

function resolveColorMode(mode, systemDark) {
  const normalized = normalizeAppearance(mode)
  if (normalized === 'light' || normalized === 'dark') return normalized
  return systemDark ? 'dark' : 'light'
}

function watchSystemDark(win, onChange) {
  if (!win || typeof win.matchMedia !== 'function') return () => {}
  let query = null
  try { query = win.matchMedia(APPEARANCE_QUERY) } catch { return () => {} }
  if (!query) return () => {}
  const listener = () => { try { onChange(query.matches === true) } catch { /* 忽略订阅回调异常 */ } }
  listener()
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', listener)
    return () => { try { query.removeEventListener('change', listener) } catch { /* 已卸载 */ } }
  }
  if (typeof query.addListener === 'function') {
    query.addListener(listener)
    return () => { try { if (typeof query.removeListener === 'function') query.removeListener(listener) } catch { /* 已卸载 */ } }
  }
  return () => {}
}

function useAppearance() {
  const win = typeof window !== 'undefined' ? window : undefined
  const [mode, setModeState] = React.useState(() => readAppearance(panelStorage(win)))
  const [systemDark, setSystemDark] = React.useState(() => systemPrefersDark(win))

  React.useEffect(() => watchSystemDark(win, setSystemDark), [])
  React.useEffect(() => {
    if (!win || typeof win.addEventListener !== 'function') return undefined
    const onStorage = (event) => {
      if (!event || (event.key !== APPEARANCE_KEY && event.key !== null)) return
      setModeState(normalizeAppearance(event.newValue))
    }
    win.addEventListener('storage', onStorage)
    return () => { try { win.removeEventListener('storage', onStorage) } catch { /* 已卸载 */ } }
  }, [])

  const setMode = (next) => {
    const normalized = normalizeAppearance(next)
    setModeState(normalized)
    writeAppearance(normalized, panelStorage(win))
  }
  return { mode, resolved: resolveColorMode(mode, systemDark), setMode }
}

// ---- client-src/theme.js ----
// 「雾青极光」主题：所有颜色都收敛在 .aac-panel 的语义变量里。
// 默认值是当前暗色（DSH obsidian）兜底；支持 light-dark() 时跟随宿主 color-scheme。
const STYLE = `
      .aac-panel {
        --aac-text: #e8f2f4;
        --aac-muted: #93aab5;
        --aac-card: #0f1822;
        --aac-elevated: #142331;
        --aac-border: #25394a;
        --aac-border-strong: #3b5367;
        --aac-accent-a: #5eead4;
        --aac-accent-b: #7dd3fc;
        --aac-accent: #7dd3fc;
        --aac-button-ink: #042f2e;
        --aac-success: #86efac;
        --aac-warning: #fcd34d;
        --aac-danger: #fda4af;
        --aac-warning-ink: #3b2500;
        --aac-danger-ink: #3d0b16;
        --aac-focus: #7dd3fc;
        --aac-input-bg: #08131d;
        --aac-code-bg: #08111a;
        --aac-overlay: rgba(8, 17, 26, 0.7);
        --aac-shadow-color: rgba(0, 0, 0, 0.5);
        --aac-soft-shadow: rgba(0, 0, 0, 0.22);
        --aac-inner-highlight: rgba(255, 255, 255, 0.06);
        --aac-mono: ui-monospace, "SFMono-Regular", "Cascadia Code", Consolas, "Liberation Mono", monospace;
        position: relative;
        display: grid;
        gap: 18px;
        width: 100%;
        max-width: 1120px;
        min-width: 0;
        container-type: inline-size;
        container-name: aac;
        margin: 0 auto;
        padding: 2px 0 28px;
        color: var(--aac-text);
        font-family: inherit;
        font-size: 14px;
        line-height: 1.5;
        text-align: left;
        -webkit-font-smoothing: antialiased;
        isolation: isolate;
      }
      /* 外观三态：data-color-mode 由客户端按“跟随系统 / 白天 / 夜晚”解析。
         color-scheme 决定 light-dark() 的取值；下面的显式浅色变量同时作为旧引擎的白天兜底。 */
      .aac-panel[data-color-mode="light"] {
        color-scheme: light;
        --aac-text: #132a33;
        --aac-muted: #56707b;
        --aac-card: #ffffff;
        --aac-elevated: #f1f6f8;
        --aac-border: #d7e3e8;
        --aac-border-strong: #a4bdc7;
        --aac-accent-a: #0f766e;
        --aac-accent-b: #0369a1;
        --aac-accent: #0f766e;
        --aac-button-ink: #ffffff;
        --aac-success: #15803d;
        --aac-warning: #92400e;
        --aac-danger: #be123c;
        --aac-warning-ink: #ffffff;
        --aac-danger-ink: #ffffff;
        --aac-focus: #0f766e;
        --aac-input-bg: #f8fbfc;
        --aac-code-bg: #f1f6f8;
        --aac-overlay: rgba(255, 255, 255, 0.72);
        --aac-shadow-color: rgba(21, 58, 69, 0.16);
        --aac-soft-shadow: rgba(21, 58, 69, 0.08);
        --aac-inner-highlight: rgba(255, 255, 255, 0.9);
      }
      .aac-panel[data-color-mode="dark"] { color-scheme: dark; }
      /* 各功能区的语义色：不支持的宿主先用完整的暗色兜底，下面再切换为明暗自适应。 */
      .aac-panel [data-tone="ocean"] { --aac-tone: #93c5fd; --aac-tone-b: #60a5fa; }
      .aac-panel [data-tone="violet"] { --aac-tone: #c4b5fd; --aac-tone-b: #a78bfa; }
      .aac-panel [data-tone="emerald"] { --aac-tone: #6ee7b7; --aac-tone-b: #34d399; }
      .aac-panel [data-tone="amber"] { --aac-tone: #fbbf24; --aac-tone-b: #f59e0b; }
      .aac-panel [data-tone="sky"] { --aac-tone: #67e8f9; --aac-tone-b: #22d3ee; }
      .aac-panel [data-tone="rose"] { --aac-tone: #fda4af; --aac-tone-b: #fb7185; }
      .aac-panel [data-tone="teal"] { --aac-tone: #5eead4; --aac-tone-b: #2dd4bf; }
      .aac-panel[data-color-mode="light"] [data-tone="ocean"] { --aac-tone: #1d4ed8; --aac-tone-b: #2563eb; }
      .aac-panel[data-color-mode="light"] [data-tone="violet"] { --aac-tone: #6d28d9; --aac-tone-b: #7c3aed; }
      .aac-panel[data-color-mode="light"] [data-tone="emerald"] { --aac-tone: #047857; --aac-tone-b: #059669; }
      .aac-panel[data-color-mode="light"] [data-tone="amber"] { --aac-tone: #b45309; --aac-tone-b: #d97706; }
      .aac-panel[data-color-mode="light"] [data-tone="sky"] { --aac-tone: #0e7490; --aac-tone-b: #0891b2; }
      .aac-panel[data-color-mode="light"] [data-tone="rose"] { --aac-tone: #be123c; --aac-tone-b: #e11d48; }
      .aac-panel[data-color-mode="light"] [data-tone="teal"] { --aac-tone: #0f766e; --aac-tone-b: #0d9488; }
      @supports (color: light-dark(#000, #fff)) {
        .aac-panel {
          --aac-text: light-dark(#132a33, #e8f2f4);
          --aac-muted: light-dark(#56707b, #93aab5);
          --aac-card: light-dark(#ffffff, #0f1822);
          --aac-elevated: light-dark(#f1f6f8, #142331);
          --aac-border: light-dark(#d7e3e8, #25394a);
          --aac-border-strong: light-dark(#a4bdc7, #3b5367);
          --aac-accent-a: light-dark(#0f766e, #5eead4);
          --aac-accent-b: light-dark(#0369a1, #7dd3fc);
          --aac-accent: light-dark(#0f766e, #7dd3fc);
          --aac-button-ink: light-dark(#ffffff, #042f2e);
          --aac-success: light-dark(#15803d, #86efac);
          --aac-warning: light-dark(#92400e, #fcd34d);
          --aac-danger: light-dark(#be123c, #fda4af);
          --aac-warning-ink: light-dark(#ffffff, #3b2500);
          --aac-danger-ink: light-dark(#ffffff, #3d0b16);
          --aac-focus: light-dark(#0f766e, #7dd3fc);
          --aac-input-bg: light-dark(#f8fbfc, #08131d);
          --aac-code-bg: light-dark(#f1f6f8, #08111a);
          --aac-overlay: light-dark(rgba(255, 255, 255, 0.72), rgba(8, 17, 26, 0.7));
          --aac-shadow-color: light-dark(rgba(21, 58, 69, 0.16), rgba(0, 0, 0, 0.5));
          --aac-soft-shadow: light-dark(rgba(21, 58, 69, 0.08), rgba(0, 0, 0, 0.22));
          --aac-inner-highlight: light-dark(rgba(255, 255, 255, 0.9), rgba(255, 255, 255, 0.06));
        }
        .aac-panel [data-tone="ocean"] { --aac-tone: light-dark(#1d4ed8, #93c5fd); --aac-tone-b: light-dark(#2563eb, #60a5fa); }
        .aac-panel [data-tone="violet"] { --aac-tone: light-dark(#6d28d9, #c4b5fd); --aac-tone-b: light-dark(#7c3aed, #a78bfa); }
        .aac-panel [data-tone="emerald"] { --aac-tone: light-dark(#047857, #6ee7b7); --aac-tone-b: light-dark(#059669, #34d399); }
        .aac-panel [data-tone="amber"] { --aac-tone: light-dark(#b45309, #fbbf24); --aac-tone-b: light-dark(#d97706, #f59e0b); }
        .aac-panel [data-tone="sky"] { --aac-tone: light-dark(#0e7490, #67e8f9); --aac-tone-b: light-dark(#0891b2, #22d3ee); }
        .aac-panel [data-tone="rose"] { --aac-tone: light-dark(#be123c, #fda4af); --aac-tone-b: light-dark(#e11d48, #fb7185); }
        .aac-panel [data-tone="teal"] { --aac-tone: light-dark(#0f766e, #5eead4); --aac-tone-b: light-dark(#0d9488, #2dd4bf); }
      }
      .aac-panel, .aac-panel *, .aac-panel *::before, .aac-panel *::after { box-sizing: border-box; }
      .aac-panel h1, .aac-panel h2, .aac-panel h3, .aac-panel p { margin: 0; font-family: inherit; }
      .aac-panel [hidden] { display: none !important; }

      .aac-panel .aac-hero {
        position: relative;
        display: grid;
        gap: 18px;
        min-width: 0;
        padding: 24px;
        overflow: hidden;
        border: 1px solid var(--aac-border);
        border-radius: 22px;
        background-color: var(--aac-card);
        background-image:
          radial-gradient(560px 220px at 6% -30%, color-mix(in srgb, var(--aac-accent-a) 26%, transparent), transparent 70%),
          radial-gradient(520px 260px at 94% 0%, color-mix(in srgb, var(--aac-accent-b) 22%, transparent), transparent 72%);
        box-shadow: inset 0 1px 0 var(--aac-inner-highlight), 0 24px 64px -42px var(--aac-shadow-color), 0 2px 6px -4px var(--aac-soft-shadow);
      }
      .aac-panel .aac-hero__main {
        position: relative;
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 14px;
        min-width: 0;
      }
      .aac-panel .aac-hero__mark {
        display: grid;
        place-items: center;
        flex: none;
        width: 48px;
        height: 48px;
        border-radius: 14px;
        color: var(--aac-button-ink);
        background: linear-gradient(135deg, var(--aac-accent-a), var(--aac-accent-b));
        box-shadow: 0 12px 30px -12px color-mix(in srgb, var(--aac-accent-b) 70%, transparent);
      }
      .aac-panel .aac-hero__mark .aac-icon { width: 26px; height: 26px; }
      .aac-panel .aac-hero__copy { display: grid; gap: 3px; min-width: 0; flex: 1 1 260px; }
      .aac-panel .aac-eyebrow, .aac-panel .aac-kicker {
        font-family: var(--aac-mono);
        font-size: 11px;
        font-weight: 700;
        line-height: 1.4;
        letter-spacing: 0.13em;
        text-transform: uppercase;
        color: var(--aac-muted);
      }
      .aac-panel .aac-hero__title {
        color: var(--aac-text);
        font-size: clamp(25px, 3vw, 34px);
        font-weight: 720;
        line-height: 1.16;
        letter-spacing: -0.025em;
      }
      .aac-panel .aac-hero__subtitle {
        max-width: 640px;
        color: var(--aac-muted);
        font-size: 13px;
        line-height: 1.65;
      }
      .aac-panel .aac-hero__meta {
        position: relative;
        display: grid;
        gap: 12px;
        min-width: 0;
      }
      .aac-panel .aac-appearance {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 8px 12px;
        min-width: 0;
      }
      .aac-panel .aac-appearance__head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; min-width: 0; }
      .aac-panel .aac-appearance__caption {
        color: var(--aac-text);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.08em;
        line-height: 1.5;
      }
      .aac-panel .aac-appearance__hint { color: var(--aac-muted); font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; }
      .aac-panel .aac-appearance__options {
        display: inline-flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 2px;
        max-width: 100%;
        min-width: 0;
        padding: 3px;
        border: 1px solid var(--aac-border);
        border-radius: 999px;
        background: color-mix(in srgb, var(--aac-elevated) 88%, var(--aac-card));
      }
      .aac-panel .aac-appearance__btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        min-height: 32px;
        padding: 0 10px;
        border: 1px solid transparent;
        border-radius: 999px;
        background: transparent;
        color: var(--aac-muted);
        font: inherit;
        font-size: 12px;
        font-weight: 650;
        line-height: 1.2;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease;
      }
      .aac-panel .aac-appearance__btn .aac-icon { width: 15px; height: 15px; }
      .aac-panel .aac-appearance__btn:hover { color: var(--aac-text); background: color-mix(in srgb, var(--aac-accent-a) 10%, transparent); }
      .aac-panel .aac-appearance__btn.is-active {
        border-color: color-mix(in srgb, var(--aac-accent) 44%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-accent-a) 16%, var(--aac-card));
        color: var(--aac-accent);
      }
      .aac-panel .aac-appearance__btn:focus-visible {
        outline: 3px solid var(--aac-focus);
        outline-offset: 2px;
      }
      .aac-panel .aac-pill-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
      .aac-panel .aac-schedule { display: inline-flex; max-width: 100%; min-width: 0; }
      .aac-panel .aac-schedule .aac-pill { max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
      .aac-panel .aac-pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        max-width: 100%;
        padding: 5px 10px;
        border: 1px solid var(--aac-border);
        border-radius: 999px;
        background: color-mix(in srgb, var(--aac-elevated) 72%, var(--aac-card));
        color: var(--aac-muted);
        font-size: 12px;
        font-weight: 600;
        line-height: 1.4;
        white-space: nowrap;
      }
      .aac-panel .aac-pill .aac-icon { width: 14px; height: 14px; }
      .aac-panel .aac-pill--accent {
        border-color: color-mix(in srgb, var(--aac-accent-b) 34%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-accent-b) 9%, var(--aac-card));
        color: var(--aac-accent);
      }
      .aac-panel .aac-pill--warn {
        border-color: color-mix(in srgb, var(--aac-warning) 36%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-warning) 10%, var(--aac-card));
        color: var(--aac-warning);
      }
      .aac-panel .aac-pill--success {
        border-color: color-mix(in srgb, var(--aac-success) 36%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-success) 10%, var(--aac-card));
        color: var(--aac-success);
      }
      .aac-panel .aac-pill--neutral { color: var(--aac-muted); }
      .aac-panel .aac-pill__dot {
        flex: none;
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: currentColor;
        box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 18%, transparent);
      }
      .aac-panel .aac-path {
        display: flex;
        align-items: baseline;
        flex-wrap: wrap;
        gap: 4px 8px;
        min-width: 0;
        padding: 8px 10px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 80%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-code-bg) 72%, transparent);
        color: var(--aac-muted);
        font-size: 12px;
        line-height: 1.5;
      }
      .aac-panel .aac-path__label { flex: none; }
      .aac-panel .aac-path__value {
        min-width: 0;
        color: var(--aac-text);
        font-family: var(--aac-mono);
        font-size: 12px;
        overflow-wrap: anywhere;
        word-break: break-all;
      }

      .aac-panel .aac-stats { display: grid; gap: 10px; min-width: 0; }
      .aac-panel .aac-stats__grid {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: 12px;
        min-width: 0;
      }
      .aac-panel .aac-stat {
        display: grid;
        gap: 6px;
        min-width: 0;
        padding: 16px;
        border: 1px solid var(--aac-border);
        border-radius: 16px;
        background: var(--aac-card);
        box-shadow: inset 0 1px 0 var(--aac-inner-highlight), 0 16px 40px -32px var(--aac-shadow-color), 0 1px 2px var(--aac-soft-shadow);
      }
      .aac-panel .aac-stat__label {
        display: flex;
        align-items: center;
        gap: 6px;
        color: var(--aac-muted);
        font-size: 12px;
        font-weight: 600;
        line-height: 1.4;
        letter-spacing: 0.02em;
      }
      .aac-panel .aac-stat__label::before {
        content: "";
        flex: none;
        width: 5px;
        height: 5px;
        border-radius: 50%;
        background: var(--aac-accent);
      }
      .aac-panel .aac-stat__value {
        display: flex;
        align-items: baseline;
        flex-wrap: wrap;
        gap: 4px;
        min-width: 0;
        color: var(--aac-text);
        font-family: var(--aac-mono);
        font-size: clamp(21px, 2.4vw, 28px);
        font-weight: 650;
        font-variant-numeric: tabular-nums;
        line-height: 1.15;
        letter-spacing: -0.03em;
        overflow-wrap: anywhere;
      }
      .aac-panel .aac-stat__unit {
        color: var(--aac-muted);
        font-family: inherit;
        font-size: 12px;
        font-weight: 500;
        letter-spacing: 0;
      }
      .aac-panel .aac-stat__hint { color: var(--aac-muted); font-size: 12px; line-height: 1.45; }
      .aac-panel .aac-stats__notice { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
      .aac-panel .aac-stat--loading .aac-stat__value { color: var(--aac-muted); }

      .aac-panel .aac-dashboard {
        display: grid;
        grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr);
        gap: 16px;
        align-items: start;
        min-width: 0;
      }
      .aac-panel .aac-column { display: grid; gap: 16px; min-width: 0; align-content: start; }
      .aac-panel .aac-card {
        position: relative;
        display: grid;
        gap: 16px;
        min-width: 0;
        padding: 20px;
        border: 1px solid var(--aac-border);
        border-radius: 16px;
        background: var(--aac-card);
        box-shadow: inset 0 1px 0 var(--aac-inner-highlight), 0 18px 48px -36px var(--aac-shadow-color), 0 1px 2px var(--aac-soft-shadow);
      }
      .aac-panel .aac-section-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 10px 14px;
        min-width: 0;
      }
      .aac-panel .aac-section-heading { display: grid; gap: 4px; min-width: 0; flex: 1 1 180px; }
      .aac-panel .aac-card-title {
        color: var(--aac-text);
        font-size: 17px;
        font-weight: 700;
        line-height: 1.3;
        letter-spacing: -0.01em;
      }
      .aac-panel .aac-card-desc { color: var(--aac-muted); font-size: 12px; line-height: 1.65; }
      .aac-panel .aac-section-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; min-width: 0; }

      .aac-panel .aac-rule-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 12px;
        min-width: 0;
      }
      .aac-panel .aac-rule-group {
        display: grid;
        gap: 14px;
        align-content: start;
        min-width: 0;
        padding: 16px;
        border: 1px solid var(--aac-border);
        border-radius: 16px;
        background: color-mix(in srgb, var(--aac-elevated) 34%, var(--aac-card));
        box-shadow: inset 0 1px 0 var(--aac-inner-highlight);
      }
      .aac-panel .aac-rule-group__head { display: grid; gap: 4px; min-width: 0; }
      .aac-panel .aac-rule-group__title {
        display: flex;
        align-items: baseline;
        gap: 8px;
        color: var(--aac-text);
        font-size: 16px;
        font-weight: 680;
        line-height: 1.35;
      }
      .aac-panel .aac-rule-group__step { color: var(--aac-accent); font-family: var(--aac-mono); font-size: 11px; letter-spacing: 0.04em; }
      .aac-panel .aac-rule-group__desc { color: var(--aac-muted); font-size: 12px; line-height: 1.6; }
      .aac-panel .aac-switch-list { display: grid; gap: 8px; min-width: 0; }
      .aac-panel .aac-numbers {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
        gap: 14px 12px;
        align-items: start;
        min-width: 0;
      }
      .aac-panel .aac-note {
        display: flex;
        gap: 8px;
        align-items: flex-start;
        padding: 9px 10px;
        border-left: 2px solid var(--aac-accent);
        border-radius: 0 10px 10px 0;
        background: color-mix(in srgb, var(--aac-accent-b) 6%, transparent);
        color: var(--aac-muted);
        font-size: 12px;
        line-height: 1.6;
      }

      .aac-panel .aac-field { display: grid; gap: 7px; min-width: 0; }
      .aac-panel .aac-field__label {
        display: block;
        color: var(--aac-text);
        font-size: 13px;
        font-weight: 550;
        line-height: 1.55;
        overflow-wrap: anywhere;
      }
      .aac-panel .aac-field__hint { color: var(--aac-muted); font-size: 12px; line-height: 1.6; }
      .aac-panel .aac-number { display: grid; gap: 6px; min-width: 0; }
      .aac-panel .aac-number__control { display: flex; align-items: stretch; gap: 6px; min-width: 0; }

      .aac-panel input.aac-input, .aac-panel textarea.aac-textarea {
        display: block;
        width: 100%;
        min-width: 0;
        margin: 0;
        border: 1px solid var(--aac-border);
        border-radius: 12px;
        background: var(--aac-input-bg);
        color: var(--aac-text);
        font-family: inherit;
        font-size: 13px;
        line-height: 1.45;
        box-shadow: inset 0 1px 2px color-mix(in srgb, var(--aac-shadow-color) 30%, transparent);
        transition: border-color 0.16s ease, box-shadow 0.16s ease, background 0.16s ease;
        outline: none;
      }
      .aac-panel input.aac-input { height: 38px; padding: 0 11px; }
      .aac-panel textarea.aac-textarea {
        min-height: 94px;
        padding: 10px 12px;
        line-height: 1.65;
        resize: vertical;
      }
      .aac-panel input.aac-input::placeholder, .aac-panel textarea.aac-textarea::placeholder {
        color: var(--aac-muted);
        opacity: 1;
      }
      .aac-panel input.aac-input.aac-number__input {
        flex: 1 1 0;
        text-align: center;
        font-family: var(--aac-mono);
        font-size: 14px;
        font-variant-numeric: tabular-nums;
      }
      .aac-panel input.aac-input:disabled, .aac-panel textarea.aac-textarea:disabled {
        opacity: 0.52;
        cursor: not-allowed;
      }
      .aac-panel input.aac-input[type="number"]::-webkit-outer-spin-button,
      .aac-panel input.aac-input[type="number"]::-webkit-inner-spin-button {
        -webkit-appearance: none;
        margin: 0;
      }
      .aac-panel input.aac-input[type="number"] { -moz-appearance: textfield; appearance: textfield; }
      .aac-panel input.aac-input:not(:disabled):hover, .aac-panel textarea.aac-textarea:not(:disabled):hover {
        border-color: color-mix(in srgb, var(--aac-accent) 44%, var(--aac-border));
      }
      .aac-panel input.aac-input:focus, .aac-panel textarea.aac-textarea:focus {
        border-color: var(--aac-accent);
        outline: 3px solid var(--aac-focus);
        outline-offset: 2px;
        box-shadow: 0 0 0 6px color-mix(in srgb, var(--aac-focus) 16%, transparent);
      }

      .aac-panel button.aac-step {
        display: inline-grid;
        place-items: center;
        flex: none;
        width: 36px;
        min-width: 36px;
        height: 38px;
        margin: 0;
        padding: 0;
        border: 1px solid var(--aac-border-strong);
        border-radius: 12px;
        background: var(--aac-elevated);
        color: var(--aac-text);
        font-family: inherit;
        font-size: 18px;
        font-weight: 600;
        line-height: 1;
        cursor: pointer;
        appearance: none;
        transition: background 0.16s ease, border-color 0.16s ease, color 0.16s ease, transform 0.12s ease;
      }
      .aac-panel button.aac-step:hover:not(:disabled) {
        border-color: var(--aac-accent);
        background: color-mix(in srgb, var(--aac-accent-b) 12%, var(--aac-elevated));
        color: var(--aac-accent);
      }
      .aac-panel button.aac-step:active:not(:disabled) { transform: scale(0.95); }
      .aac-panel button.aac-step:disabled { opacity: 0.45; cursor: not-allowed; }

      .aac-panel .aac-toggle {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 10px 12px;
        min-width: 0;
        padding: 10px 12px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 38%, transparent);
        transition: border-color 0.16s ease, background 0.16s ease;
      }
      .aac-panel .aac-toggle:hover {
        border-color: color-mix(in srgb, var(--aac-accent) 38%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-accent-b) 5%, var(--aac-elevated));
      }
      .aac-panel .aac-toggle__text { flex: 1 1 190px; min-width: 0; }
      .aac-panel .aac-toggle__control { display: flex; align-items: center; gap: 8px; flex: none; }
      .aac-panel .aac-switch-state {
        min-width: 20px;
        color: var(--aac-muted);
        font-family: var(--aac-mono);
        font-size: 11px;
        line-height: 1;
        text-align: right;
        transition: color 0.16s ease;
      }
      .aac-panel .aac-switch-state.is-on { color: var(--aac-accent); }
      .aac-panel input.aac-switch {
        position: relative;
        display: inline-block;
        flex: none;
        width: 42px;
        height: 24px;
        margin: 0;
        padding: 0;
        border: 1px solid var(--aac-border-strong);
        border-radius: 999px;
        background: var(--aac-elevated);
        box-shadow: none;
        cursor: pointer;
        appearance: none;
        -webkit-appearance: none;
        vertical-align: middle;
        transition: background 0.2s ease, border-color 0.2s ease;
      }
      .aac-panel input.aac-switch::after {
        content: "";
        position: absolute;
        top: 3px;
        left: 3px;
        width: 16px;
        height: 16px;
        border-radius: 50%;
        background: var(--aac-muted);
        transition: transform 0.2s cubic-bezier(0.2, 0.7, 0.2, 1), background 0.2s ease;
      }
      .aac-panel input.aac-switch:checked {
        border-color: transparent;
        background: linear-gradient(135deg, var(--aac-accent-a), var(--aac-accent-b));
      }
      .aac-panel input.aac-switch:checked::after {
        transform: translateX(18px);
        background: var(--aac-button-ink);
      }
      .aac-panel input.aac-switch.aac-switch--warn:checked { background: var(--aac-warning); }
      .aac-panel input.aac-switch.aac-switch--warn:checked::after { background: var(--aac-warning-ink); }
      .aac-panel input.aac-switch.aac-switch--danger:checked { background: var(--aac-danger); }
      .aac-panel input.aac-switch.aac-switch--danger:checked::after { background: var(--aac-danger-ink); }
      .aac-panel input.aac-switch:disabled { opacity: 0.48; cursor: not-allowed; }
      .aac-panel input.aac-switch:focus { outline: none; }

      .aac-panel input.aac-checkbox {
        position: relative;
        display: inline-grid;
        place-content: center;
        flex: none;
        width: 18px;
        height: 18px;
        margin: 2px 0 0;
        padding: 0;
        border: 1px solid var(--aac-border-strong);
        border-radius: 6px;
        background: var(--aac-input-bg);
        box-shadow: none;
        cursor: pointer;
        appearance: none;
        -webkit-appearance: none;
        transition: background 0.16s ease, border-color 0.16s ease;
      }
      .aac-panel input.aac-checkbox::after {
        content: "";
        width: 9px;
        height: 5px;
        border-left: 2px solid var(--aac-button-ink);
        border-bottom: 2px solid var(--aac-button-ink);
        transform: translateY(-1px) rotate(-45deg) scale(0);
        transition: transform 0.14s ease;
      }
      .aac-panel input.aac-checkbox:checked {
        border-color: transparent;
        background: var(--aac-accent);
      }
      .aac-panel input.aac-checkbox:checked::after { transform: translateY(-1px) rotate(-45deg) scale(1); }

      .aac-panel button.aac-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        flex-shrink: 0;
        min-height: 38px;
        max-width: 100%;
        margin: 0;
        padding: 8px 14px;
        border: 1px solid transparent;
        border-radius: 12px;
        background: transparent;
        color: var(--aac-text);
        font-family: inherit;
        font-size: 13px;
        font-weight: 650;
        line-height: 1.25;
        letter-spacing: 0;
        white-space: nowrap;
        cursor: pointer;
        appearance: none;
        box-shadow: none;
        text-decoration: none;
        transition: transform 0.15s ease, background 0.16s ease, border-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease, opacity 0.16s ease, filter 0.16s ease;
      }
      .aac-panel button.aac-btn:hover:not(:disabled) { transform: translateY(-1px); }
      .aac-panel button.aac-btn:active:not(:disabled) { transform: translateY(0) scale(0.985); }
      .aac-panel button.aac-btn:disabled { opacity: 0.48; cursor: not-allowed; transform: none; box-shadow: none; filter: none; }
      .aac-panel button.aac-btn--primary {
        border-color: transparent;
        background: linear-gradient(135deg, var(--aac-accent-a), var(--aac-accent-b));
        color: var(--aac-button-ink);
        box-shadow: 0 12px 26px -15px color-mix(in srgb, var(--aac-accent-b) 70%, transparent), inset 0 1px 0 var(--aac-inner-highlight);
      }
      .aac-panel button.aac-btn--primary:hover:not(:disabled) { filter: brightness(1.05); box-shadow: 0 14px 30px -15px color-mix(in srgb, var(--aac-accent-b) 78%, transparent), inset 0 1px 0 var(--aac-inner-highlight); }
      .aac-panel button.aac-btn--secondary {
        border-color: color-mix(in srgb, var(--aac-accent-b) 38%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-accent-b) 8%, var(--aac-card));
        color: var(--aac-accent);
      }
      .aac-panel button.aac-btn--secondary:hover:not(:disabled) {
        border-color: var(--aac-accent);
        background: color-mix(in srgb, var(--aac-accent-b) 13%, var(--aac-card));
      }
      .aac-panel button.aac-btn--ghost {
        border-color: var(--aac-border);
        background: color-mix(in srgb, var(--aac-elevated) 42%, transparent);
        color: var(--aac-text);
      }
      .aac-panel button.aac-btn--ghost:hover:not(:disabled) {
        border-color: var(--aac-border-strong);
        background: color-mix(in srgb, var(--aac-elevated) 78%, transparent);
      }
      .aac-panel button.aac-btn--warning {
        border-color: color-mix(in srgb, var(--aac-warning) 44%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-warning) 11%, var(--aac-card));
        color: var(--aac-warning);
      }
      .aac-panel button.aac-btn--warning:hover:not(:disabled) {
        border-color: var(--aac-warning);
        background: color-mix(in srgb, var(--aac-warning) 17%, var(--aac-card));
      }
      .aac-panel button.aac-btn--danger {
        border-color: color-mix(in srgb, var(--aac-danger) 44%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-danger) 11%, var(--aac-card));
        color: var(--aac-danger);
      }
      .aac-panel button.aac-btn--danger:hover:not(:disabled) {
        border-color: var(--aac-danger);
        background: color-mix(in srgb, var(--aac-danger) 17%, var(--aac-card));
      }
      .aac-panel button.aac-btn--danger-strong {
        border-color: transparent;
        background: var(--aac-danger);
        color: var(--aac-danger-ink);
      }
      .aac-panel button.aac-btn--danger-strong:hover:not(:disabled) {
        background: color-mix(in srgb, var(--aac-danger) 86%, var(--aac-card));
      }

      .aac-panel .aac-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
      .aac-panel .aac-sort { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
      .aac-panel .aac-sort__label { color: var(--aac-muted); font-size: 11px; font-weight: 700; letter-spacing: 0.08em; white-space: nowrap; }
      .aac-panel .aac-action-group {
        display: grid;
        gap: 10px;
        min-width: 0;
        padding: 14px;
        border: 1px solid var(--aac-border);
        border-radius: 16px;
        background: color-mix(in srgb, var(--aac-elevated) 26%, var(--aac-card));
      }
      .aac-panel .aac-action-group__head { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px 10px; }
      .aac-panel .aac-action-group__title { color: var(--aac-text); font-size: 13px; font-weight: 650; line-height: 1.4; }
      .aac-panel .aac-notes { display: grid; gap: 6px; min-width: 0; }
      .aac-panel .aac-dirty-note {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 9px 11px;
        border: 1px solid color-mix(in srgb, var(--aac-warning) 34%, var(--aac-border));
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-warning) 8%, var(--aac-card));
        color: var(--aac-text);
        font-size: 12px;
        line-height: 1.6;
      }
      .aac-panel .aac-dirty-note .aac-icon { width: 16px; height: 16px; margin-top: 2px; color: var(--aac-warning); }
      .aac-panel .aac-hint { color: var(--aac-muted); font-size: 12px; line-height: 1.65; overflow-wrap: anywhere; }
      .aac-panel .aac-hint--accent { color: var(--aac-accent); }
      .aac-panel .aac-empty {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 12px;
        border: 1px dashed color-mix(in srgb, var(--aac-border-strong) 76%, transparent);
        border-radius: 12px;
        color: var(--aac-muted);
        font-size: 12px;
        line-height: 1.6;
      }

      .aac-panel .aac-callout {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr);
        gap: 9px;
        align-items: start;
        min-width: 0;
        padding: 10px 12px;
        border: 1px solid var(--aac-border);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 55%, var(--aac-card));
        color: var(--aac-text);
        font-size: 13px;
        line-height: 1.6;
        box-shadow: inset 0 1px 0 var(--aac-inner-highlight);
      }
      .aac-panel .aac-callout__icon {
        display: grid;
        place-items: center;
        width: 24px;
        height: 24px;
        border-radius: 8px;
        background: color-mix(in srgb, var(--aac-elevated) 80%, transparent);
        color: var(--aac-accent);
      }
      .aac-panel .aac-callout__icon .aac-icon { width: 15px; height: 15px; }
      .aac-panel .aac-callout__body { display: grid; gap: 5px; min-width: 0; overflow-wrap: anywhere; }
      .aac-panel .aac-callout__title { color: var(--aac-text); font-weight: 650; }
      .aac-panel .aac-callout__actions { display: flex; flex-wrap: wrap; gap: 8px; }
      .aac-panel .aac-callout--info {
        border-color: color-mix(in srgb, var(--aac-accent-b) 28%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-accent-b) 6%, var(--aac-card));
      }
      .aac-panel .aac-callout--info .aac-callout__icon { color: var(--aac-accent); background: color-mix(in srgb, var(--aac-accent-b) 13%, transparent); }
      .aac-panel .aac-callout--ok {
        border-color: color-mix(in srgb, var(--aac-success) 32%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-success) 7%, var(--aac-card));
      }
      .aac-panel .aac-callout--ok .aac-callout__icon { color: var(--aac-success); background: color-mix(in srgb, var(--aac-success) 13%, transparent); }
      .aac-panel .aac-callout--warn {
        border-color: color-mix(in srgb, var(--aac-warning) 36%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-warning) 7%, var(--aac-card));
      }
      .aac-panel .aac-callout--warn .aac-callout__icon { color: var(--aac-warning); background: color-mix(in srgb, var(--aac-warning) 13%, transparent); }
      .aac-panel .aac-callout--error, .aac-panel .aac-callout--danger {
        border-color: color-mix(in srgb, var(--aac-danger) 38%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-danger) 7%, var(--aac-card));
      }
      .aac-panel .aac-callout--error .aac-callout__icon, .aac-panel .aac-callout--danger .aac-callout__icon {
        color: var(--aac-danger);
        background: color-mix(in srgb, var(--aac-danger) 13%, transparent);
      }
      .aac-panel .aac-callout--danger { border-width: 2px; font-weight: 650; }
      .aac-panel .aac-callout--danger .aac-callout__body { color: var(--aac-danger); }
      .aac-panel .aac-status-region { display: grid; min-width: 0; }
      .aac-panel .aac-status-region:empty { display: none; }
      .aac-panel .aac-status { animation: aac-fade 0.24s ease both; }
      .aac-panel .aac-text-danger { color: var(--aac-danger); font-size: 12px; line-height: 1.6; font-weight: 600; }
      .aac-panel .aac-text-warning { color: var(--aac-warning); font-size: 12px; line-height: 1.6; }

      .aac-panel .aac-list { display: grid; gap: 8px; min-width: 0; }
      .aac-panel .aac-list-row {
        display: flex;
        align-items: baseline;
        flex-wrap: wrap;
        gap: 4px 8px;
        min-width: 0;
        padding: 10px 12px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 34%, transparent);
        color: var(--aac-muted);
        font-size: 12px;
        line-height: 1.6;
        overflow-wrap: anywhere;
      }
      .aac-panel .aac-list-row strong { color: var(--aac-text); font-weight: 600; }
      .aac-panel .aac-list-number {
        color: var(--aac-text);
        font-family: var(--aac-mono);
        font-variant-numeric: tabular-nums;
      }
      .aac-panel .aac-result-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; color: var(--aac-muted); font-size: 12px; }
      .aac-panel .aac-result__body { display: grid; gap: 10px; min-width: 0; }
      .aac-panel .aac-result-meta .aac-icon { width: 14px; height: 14px; }
      .aac-panel .aac-result-outcome { margin: 0; color: var(--aac-text); font-size: 16px; font-weight: 650; line-height: 1.6; letter-spacing: 0.01em; }
      .aac-panel .aac-result-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; min-width: 0; }
      .aac-panel .aac-result-grid--single { grid-template-columns: minmax(0, 1fr); }
      .aac-panel .aac-result-grid .aac-stat { padding: 11px 12px; border-radius: 12px; background: color-mix(in srgb, var(--aac-elevated) 38%, var(--aac-card)); box-shadow: none; }
      .aac-panel .aac-result-grid .aac-stat__label { font-size: 11px; }
      .aac-panel .aac-result-grid .aac-stat__label::before { display: none; }
      .aac-panel .aac-result-grid .aac-stat__value { font-size: 19px; }
      .aac-panel .aac-tag-row { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
      .aac-panel .aac-tag {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        max-width: 100%;
        padding: 3px 8px;
        border: 1px solid color-mix(in srgb, var(--aac-border-strong) 70%, var(--aac-border));
        border-radius: 999px;
        background: color-mix(in srgb, var(--aac-elevated) 54%, transparent);
        color: var(--aac-muted);
        font-size: 11px;
        font-weight: 600;
        line-height: 1.45;
        overflow-wrap: anywhere;
      }
      .aac-panel .aac-tag--accent {
        border-color: color-mix(in srgb, var(--aac-accent-b) 30%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-accent-b) 7%, transparent);
        color: var(--aac-accent);
      }
      .aac-panel .aac-tag--warn {
        border-color: color-mix(in srgb, var(--aac-warning) 32%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-warning) 8%, transparent);
        color: var(--aac-warning);
      }

      .aac-panel .aac-candidate {
        display: flex;
        align-items: flex-start;
        gap: 10px;
        min-width: 0;
        padding: 10px 12px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 34%, transparent);
        color: var(--aac-text);
        font-size: 13px;
        line-height: 1.55;
        cursor: pointer;
        transition: border-color 0.16s ease, background 0.16s ease;
      }
      .aac-panel .aac-candidate:hover { border-color: color-mix(in srgb, var(--aac-accent) 42%, var(--aac-border)); background: color-mix(in srgb, var(--aac-accent-b) 5%, var(--aac-elevated)); }
      .aac-panel .aac-candidate.is-picked { border-color: color-mix(in srgb, var(--aac-accent) 58%, var(--aac-border)); background: color-mix(in srgb, var(--aac-accent-b) 8%, var(--aac-card)); }
      .aac-panel .aac-candidate__text { min-width: 0; overflow-wrap: anywhere; }

      .aac-panel .aac-log { display: grid; gap: 6px; min-width: 0; }
      .aac-panel .aac-log__label { color: var(--aac-muted); font-size: 11px; font-weight: 700; letter-spacing: 0.08em; }
      .aac-panel .aac-log__pre {
        max-height: 200px;
        margin: 0;
        padding: 11px 12px;
        overflow: auto;
        border: 1px solid var(--aac-border);
        border-radius: 12px;
        background: var(--aac-code-bg);
        color: var(--aac-text);
        font-family: var(--aac-mono);
        font-size: 12px;
        line-height: 1.65;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        word-break: break-word;
      }
      .aac-panel .aac-details {
        display: grid;
        gap: 6px;
        max-height: 240px;
        overflow: auto;
        min-width: 0;
      }
      .aac-panel .aac-detail-row {
        padding: 7px 9px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 72%, transparent);
        border-radius: 10px;
        color: var(--aac-muted);
        font-size: 12px;
        line-height: 1.6;
        overflow-wrap: anywhere;
      }

      .aac-panel .aac-trash-list { display: grid; gap: 8px; min-width: 0; }
      .aac-panel .aac-trash-item {
        display: grid;
        gap: 10px;
        min-width: 0;
        padding: 12px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 28%, transparent);
      }
      .aac-panel .aac-trash-item__main { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 10px; min-width: 0; }
      .aac-panel .aac-trash-item__copy { display: grid; gap: 5px; flex: 1 1 190px; min-width: 0; }
      .aac-panel .aac-trash-item__title { color: var(--aac-text); font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; word-break: break-word; }
      .aac-panel .aac-trash-item__actions { display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; }
      .aac-panel .aac-health {
        display: grid;
        gap: 14px;
      }
      .aac-panel .aac-health__list { display: flex; flex-wrap: wrap; gap: 6px; }

      .aac-panel .aac-icon { display: block; flex: none; width: 18px; height: 18px; }
      .aac-panel .aac-spinner {
        flex: none;
        width: 16px;
        height: 16px;
        border: 2px solid color-mix(in srgb, var(--aac-accent) 22%, transparent);
        border-top-color: var(--aac-accent);
        border-radius: 50%;
        animation: aac-spin 0.8s linear infinite;
      }
      .aac-panel .aac-loading { display: flex; align-items: center; gap: 10px; color: var(--aac-muted); }
      .aac-panel.aac-panel--standalone { padding-top: 8px; }

      /* 工作区规则：行卡片 + 开关 + 五个覆盖输入，全宽自适应、窄屏自动换行。 */
      .aac-panel .aac-ws-rule-list { display: grid; gap: 10px; min-width: 0; }
      .aac-panel .aac-ws-rule-group { display: grid; gap: 8px; min-width: 0; margin-top: 4px; }
      .aac-panel .aac-ws-rule-group__title { color: var(--aac-muted); font-size: 11px; font-weight: 700; letter-spacing: 0.06em; line-height: 1.5; }
      .aac-panel .aac-ws-rule {
        display: grid;
        gap: 10px;
        min-width: 0;
        padding: 12px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 34%, transparent);
      }
      .aac-panel .aac-ws-rule.is-set { border-color: color-mix(in srgb, var(--aac-accent) 40%, var(--aac-border)); }
      .aac-panel .aac-ws-rule__head { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; min-width: 0; }
      .aac-panel .aac-ws-rule__copy { display: grid; gap: 3px; flex: 1 1 190px; min-width: 0; }
      .aac-panel .aac-ws-rule__title { color: var(--aac-text); font-size: 13px; font-weight: 650; line-height: 1.5; overflow-wrap: anywhere; word-break: break-word; }
      .aac-panel .aac-ws-rule__path { color: var(--aac-muted); font-family: var(--aac-mono); font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; word-break: break-word; }
      .aac-panel .aac-ws-rule__meta { color: var(--aac-muted); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
      .aac-panel .aac-ws-rule__switch { display: flex; align-items: center; gap: 8px; flex: none; min-width: 0; cursor: pointer; }
      .aac-panel .aac-ws-rule__switch-label { color: var(--aac-muted); font-size: 12px; font-weight: 600; line-height: 1.5; white-space: nowrap; }
      .aac-panel .aac-ws-rule__switch-label.is-on { color: var(--aac-danger); }
      .aac-panel .aac-ws-rule__grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(128px, 1fr)); gap: 8px 10px; min-width: 0; }
      .aac-panel .aac-ws-rule__field { display: grid; gap: 4px; min-width: 0; }
      .aac-panel .aac-ws-rule__field-label { color: var(--aac-muted); font-size: 11px; font-weight: 600; line-height: 1.45; overflow-wrap: anywhere; }
      .aac-panel input.aac-input.aac-ws-rule__input { width: 100%; height: 34px; padding: 0 9px; font-size: 12px; }
      .aac-panel .aac-ws-rule__foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
      .aac-panel .aac-ws-rule__foot .aac-hint { flex: 1 1 180px; min-width: 0; }
      .aac-panel .aac-ws-rule-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; min-width: 0; }
      .aac-panel .aac-ws-rule-actions .aac-btn { flex: none; }

      /* 未来 7 天清理预测：纯 CSS 柱，点击某天展开明细。 */
      .aac-panel .aac-forecast__days { display: grid; gap: 8px; min-width: 0; }
      .aac-panel .aac-forecast__day { display: grid; gap: 6px; min-width: 0; }
      .aac-panel .aac-forecast__day-btn {
        display: grid;
        gap: 7px;
        width: 100%;
        min-width: 0;
        padding: 8px 10px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 10px;
        background: color-mix(in srgb, var(--aac-elevated) 30%, transparent);
        color: var(--aac-text);
        font: inherit;
        text-align: left;
      }
      .aac-panel button.aac-forecast__day-btn { cursor: pointer; }
      .aac-panel button.aac-forecast__day-btn:hover { border-color: color-mix(in srgb, var(--aac-accent) 42%, var(--aac-border)); background: color-mix(in srgb, var(--aac-accent-b) 6%, var(--aac-elevated)); }
      .aac-panel button.aac-forecast__day-btn:focus-visible { outline: 3px solid var(--aac-focus); outline-offset: 2px; }
      .aac-panel .aac-forecast__day.is-open .aac-forecast__day-btn { border-color: color-mix(in srgb, var(--aac-accent) 52%, var(--aac-border)); }
      .aac-panel .aac-forecast__day-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; min-width: 0; }
      .aac-panel .aac-forecast__label { color: var(--aac-text); font-size: 12px; font-weight: 650; line-height: 1.5; min-width: 2.5em; }
      .aac-panel .aac-forecast__count { color: var(--aac-muted); font-size: 12px; line-height: 1.5; }
      .aac-panel .aac-forecast__bytes { color: var(--aac-accent); font-family: var(--aac-mono); font-size: 12px; line-height: 1.5; margin-left: auto; font-variant-numeric: tabular-nums; }
      .aac-panel .aac-forecast__track { display: block; height: 8px; border-radius: 999px; background: color-mix(in srgb, var(--aac-border) 55%, transparent); overflow: hidden; }
      .aac-panel .aac-forecast__fill { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--aac-accent-a), var(--aac-accent-b)); transition: width 0.25s ease; }
      .aac-panel .aac-forecast__day.is-empty .aac-forecast__fill { background: color-mix(in srgb, var(--aac-muted) 45%, transparent); }
      .aac-panel .aac-forecast__items {
        display: grid;
        gap: 6px;
        margin: 0 0 2px 10px;
        padding: 8px 10px;
        border-left: 2px solid color-mix(in srgb, var(--aac-accent) 55%, var(--aac-border));
        border-radius: 0 10px 10px 0;
        background: color-mix(in srgb, var(--aac-code-bg) 55%, transparent);
        min-width: 0;
      }
      .aac-panel .aac-forecast__item { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; min-width: 0; color: var(--aac-muted); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
      .aac-panel .aac-forecast__reason { color: var(--aac-text); font-weight: 600; }
      .aac-panel .aac-forecast__where { flex: 1 1 120px; min-width: 0; font-family: var(--aac-mono); font-size: 11px; overflow-wrap: anywhere; word-break: break-word; }
      .aac-panel .aac-forecast__item .aac-forecast__size { margin-left: auto; color: var(--aac-muted); font-family: var(--aac-mono); font-size: 11px; font-variant-numeric: tabular-nums; }

      /* 占用与趋势：总量、内联 SVG 折线、工作区排行条。 */
      .aac-panel .aac-trend__body { display: grid; gap: 14px; min-width: 0; }
      .aac-panel .aac-trend__total { display: grid; gap: 2px; min-width: 0; }
      .aac-panel .aac-trend__total-label { color: var(--aac-muted); font-size: 11px; font-weight: 700; letter-spacing: 0.08em; line-height: 1.5; }
      .aac-panel .aac-trend__total-value { color: var(--aac-text); font-size: 24px; font-weight: 700; line-height: 1.25; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
      .aac-panel .aac-trend__total-hint { color: var(--aac-muted); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
      .aac-panel .aac-trend__chart-wrap {
        display: grid;
        gap: 6px;
        min-width: 0;
        padding: 10px 10px 8px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 30%, transparent);
      }
      .aac-panel .aac-trend__chart { display: block; width: 100%; height: 88px; overflow: visible; }
      .aac-panel .aac-trend__line { fill: none; stroke: var(--aac-accent); stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
      .aac-panel .aac-trend__gap-line { stroke: color-mix(in srgb, var(--aac-border) 65%, transparent); stroke-width: 1; vector-effect: non-scaling-stroke; }
      .aac-panel .aac-trend__dot { fill: var(--aac-accent); }
      .aac-panel .aac-trend__axis { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 10px; color: var(--aac-muted); font-size: 11px; line-height: 1.5; min-width: 0; overflow-wrap: anywhere; }
      .aac-panel .aac-trend__need-more { color: var(--aac-muted); font-size: 11px; line-height: 1.55; padding-top: 2px; }
      .aac-panel .aac-rank { display: grid; gap: 10px; min-width: 0; }
      .aac-panel .aac-rank__title-row { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 4px 8px; min-width: 0; }
      .aac-panel .aac-rank__heading { color: var(--aac-muted); font-size: 11px; font-weight: 700; letter-spacing: 0.08em; line-height: 1.5; }
      .aac-panel .aac-rank__row { display: grid; gap: 5px; min-width: 0; }
      .aac-panel .aac-rank__head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 3px 8px; min-width: 0; }
      .aac-panel .aac-rank__name { color: var(--aac-text); font-size: 12px; font-weight: 650; line-height: 1.5; flex: 1 1 120px; min-width: 0; overflow-wrap: anywhere; word-break: break-word; }
      .aac-panel .aac-rank__size { color: var(--aac-accent); font-family: var(--aac-mono); font-size: 12px; line-height: 1.5; font-variant-numeric: tabular-nums; }
      .aac-panel .aac-rank__pct { color: var(--aac-muted); font-family: var(--aac-mono); font-size: 11px; line-height: 1.5; font-variant-numeric: tabular-nums; }
      .aac-panel .aac-rank__track { height: 6px; border-radius: 999px; background: color-mix(in srgb, var(--aac-border) 50%, transparent); overflow: hidden; }
      .aac-panel .aac-rank__fill { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--aac-accent-a), var(--aac-accent-b)); }
      .aac-panel .aac-rank__meta { display: flex; flex-wrap: wrap; gap: 2px 10px; color: var(--aac-muted); font-size: 11px; line-height: 1.55; min-width: 0; overflow-wrap: anywhere; }

      /* 分区配色：功能区各有一种语义色，只染边线、图标底、标题与进度条；正文仍用高对比文字色。 */
      .aac-panel .aac-card[data-tone] {
        border-color: color-mix(in srgb, var(--aac-tone) 24%, var(--aac-border));
        background-image: linear-gradient(135deg, color-mix(in srgb, var(--aac-tone) 5%, transparent), transparent 44%);
        background-color: var(--aac-card);
      }
      .aac-panel .aac-card[data-tone]::before {
        content: "";
        position: absolute;
        left: -1px;
        top: 22px;
        bottom: 22px;
        width: 3px;
        border-radius: 0 3px 3px 0;
        background: linear-gradient(180deg, var(--aac-tone), var(--aac-tone-b));
        pointer-events: none;
      }
      .aac-panel [data-tone] .aac-kicker { color: var(--aac-tone); }
      .aac-panel .aac-stat[data-tone] {
        border-color: color-mix(in srgb, var(--aac-tone) 26%, var(--aac-border));
        background-color: var(--aac-card);
        background-image: linear-gradient(145deg, color-mix(in srgb, var(--aac-tone) 6%, transparent), transparent 64%);
      }
      .aac-panel .aac-stat[data-tone] .aac-stat__label { color: var(--aac-tone); }
      .aac-panel .aac-stat[data-tone] .aac-stat__label::before {
        background: var(--aac-tone);
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--aac-tone) 16%, transparent);
      }
      .aac-panel .aac-rule-group[data-tone] {
        border-color: color-mix(in srgb, var(--aac-tone) 24%, var(--aac-border));
        background: linear-gradient(155deg, color-mix(in srgb, var(--aac-tone) 6%, var(--aac-elevated)), color-mix(in srgb, var(--aac-elevated) 30%, var(--aac-card)));
      }
      .aac-panel .aac-rule-group[data-tone] .aac-rule-group__step { color: var(--aac-tone); }
      .aac-panel .aac-rule-group[data-tone] .aac-note {
        border-left: 3px solid var(--aac-tone);
        background: color-mix(in srgb, var(--aac-tone) 6%, transparent);
      }
      .aac-panel [data-tone] .aac-ws-rule.is-set {
        border-color: color-mix(in srgb, var(--aac-tone) 42%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-tone) 6%, var(--aac-elevated));
      }
      .aac-panel [data-tone] .aac-candidate.is-picked {
        border-color: color-mix(in srgb, var(--aac-tone) 52%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-tone) 7%, var(--aac-card));
        box-shadow: inset 3px 0 0 var(--aac-tone);
      }
      .aac-panel [data-tone] .aac-forecast__bytes { color: var(--aac-tone); }
      .aac-panel [data-tone] .aac-forecast__fill { background: linear-gradient(90deg, var(--aac-tone), var(--aac-tone-b)); }
      .aac-panel [data-tone] .aac-forecast__items { border-left-color: color-mix(in srgb, var(--aac-tone) 58%, var(--aac-border)); }
      .aac-panel [data-tone] .aac-trend__line { stroke: var(--aac-tone); }
      .aac-panel [data-tone] .aac-trend__dot { fill: var(--aac-tone); }
      .aac-panel [data-tone] .aac-rank__fill { background: linear-gradient(90deg, var(--aac-tone), var(--aac-tone-b)); }
      .aac-panel [data-tone] .aac-rank__size { color: var(--aac-tone); }

      .aac-panel button.aac-btn:focus-visible,
      .aac-panel button.aac-step:focus-visible,
      .aac-panel input.aac-switch:focus-visible,
      .aac-panel input.aac-checkbox:focus-visible {
        outline: 3px solid var(--aac-focus);
        outline-offset: 2px;
        box-shadow: 0 0 0 6px color-mix(in srgb, var(--aac-focus) 18%, transparent);
      }
      .aac-panel input.aac-input:focus-visible,
      .aac-panel textarea.aac-textarea:focus-visible {
        outline: 3px solid var(--aac-focus);
        outline-offset: 2px;
      }
      .aac-panel a:focus-visible { outline: 3px solid var(--aac-focus); outline-offset: 2px; }

      @keyframes aac-fade {
        from { opacity: 0; transform: translateY(-4px); }
        to { opacity: 1; transform: none; }
      }
      @keyframes aac-spin { to { transform: rotate(360deg); } }

      /* 面板嵌在宿主设置弹窗里，宽度远小于 viewport，必须按自身容器宽度响应。 */
      @container aac (max-width: 900px) {
        .aac-panel .aac-dashboard { grid-template-columns: minmax(0, 1fr); }
      }
      @container aac (max-width: 680px) {
        .aac-panel .aac-rule-grid { grid-template-columns: minmax(0, 1fr); }
        .aac-panel .aac-stats__grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .aac-panel .aac-hero { padding: 20px; border-radius: 20px; }
        .aac-panel .aac-card { padding: 18px; }
      }
      @container aac (max-width: 480px) {
        .aac-panel .aac-stats__grid { grid-template-columns: minmax(0, 1fr); }
        .aac-panel .aac-numbers { grid-template-columns: minmax(0, 1fr); }
        .aac-panel .aac-result-grid { grid-template-columns: minmax(0, 1fr); }
        .aac-panel .aac-card, .aac-panel .aac-rule-group, .aac-panel .aac-action-group { padding: 14px; }
        .aac-panel .aac-actions .aac-btn, .aac-panel .aac-trash-item__actions .aac-btn { flex: 1 1 auto; }
        .aac-panel .aac-ws-rule { padding: 10px; }
        .aac-panel .aac-ws-rule__grid { grid-template-columns: repeat(auto-fit, minmax(112px, 1fr)); }
        .aac-panel .aac-ws-rule-actions .aac-btn { flex: 1 1 auto; }
        .aac-panel .aac-rank__name { flex-basis: 100%; }
        .aac-panel .aac-forecast__items { margin-left: 4px; padding: 8px; }
      }
      @media (prefers-reduced-motion: reduce) {
        .aac-panel *, .aac-panel *::before, .aac-panel *::after {
          animation: none !important;
          transition: none !important;
          scroll-behavior: auto !important;
        }
      }
    `

// ---- client-src/ui-kit.js ----
// 展示组件：只负责结构、类名和可访问性属性，不持有业务状态，不写内联颜色。
const ICON_PATHS = {
  archive: [
    'M4 7.5h16v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z',
    'M3 4.5h18v3H3z',
    'M9.5 12h5',
  ],
  shield: [
    'M12 3l7 3v5c0 4.5-2.8 8.1-7 10-4.2-1.9-7-5.5-7-10V6z',
    'm9 12 2 2 4-4',
  ],
  alert: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
  check: ['M5 12.5l4.5 4.5L19 7'],
  info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 11v5', 'M12 8h.01'],
  clock: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 7v5l3 2'],
  trash: ['M4 7h16', 'M9 7V4h6v3', 'M6 7l1 13h10l1-13', 'M10 11v5', 'M14 11v5'],
  sun: [
    'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
    'M12 2v2', 'M12 20v2', 'M4.9 4.9l1.4 1.4', 'M17.7 17.7l1.4 1.4',
    'M2 12h2', 'M20 12h2', 'M4.9 19.1l1.4-1.4', 'M17.7 6.3l1.4-1.4',
  ],
  moon: ['M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5 8.5 8.5 0 1 0 20.5 14.2z'],
  system: ['M3 5h18v11H3z', 'M8 20h8', 'M12 16v4'],
}

function Icon({ name }) {
  const paths = ICON_PATHS[name] || ICON_PATHS.info
  return h('svg', {
    className: 'aac-icon aac-icon--' + name,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  }, paths.map((d, index) => h('path', { key: index, d })))
}

function Card({ className = '', tone = '', children, ...rest }) {
  return h('section', {
    ...rest,
    className: 'aac-card' + (className ? ' ' + className : ''),
    ...(tone ? { 'data-tone': tone } : {}),
  }, children)
}

function SectionHeader({ eyebrow, title, description, actions, level = 2 }) {
  return h('div', { className: 'aac-section-header' },
    h('div', { className: 'aac-section-heading' },
      eyebrow ? h('div', { className: 'aac-kicker' }, eyebrow) : null,
      h('h' + level, { className: 'aac-card-title' }, title),
      description ? h('p', { className: 'aac-card-desc' }, description) : null),
    actions ? h('div', { className: 'aac-section-actions' }, actions) : null)
}

function Button({ tone = 'ghost', className = '', children, type = 'button', ...rest }) {
  return h('button', {
    ...rest,
    type,
    className: 'aac-btn aac-btn--' + tone + (className ? ' ' + className : ''),
  }, children)
}

function Pill({ tone = 'neutral', icon, dot, children }) {
  return h('span', { className: 'aac-pill aac-pill--' + tone },
    dot ? h('span', { className: 'aac-pill__dot', 'aria-hidden': 'true' }) : null,
    icon ? h(Icon, { name: icon }) : null,
    children)
}

function StatBlock({ label, value, unit, hint, loading, tone = '' }) {
  return h('div', { className: 'aac-stat' + (loading ? ' aac-stat--loading' : ''), ...(tone ? { 'data-tone': tone } : {}) },
    h('div', { className: 'aac-stat__label' }, label),
    h('div', { className: 'aac-stat__value' },
      value,
      unit ? h('span', { className: 'aac-stat__unit' }, unit) : null),
    hint ? h('div', { className: 'aac-stat__hint' }, hint) : null)
}

function Tag({ tone = 'neutral', children }) {
  return h('span', { className: 'aac-tag' + (tone === 'neutral' ? '' : ' aac-tag--' + tone) }, children)
}

const CALLOUT_ICONS = { info: 'info', ok: 'check', warn: 'alert', error: 'alert', danger: 'alert' }

function Callout({ tone = 'info', role, live, className = '', children }) {
  return h('div', {
    className: 'aac-callout aac-callout--' + tone + (className ? ' ' + className : ''),
    role,
    'aria-live': live,
  },
  h('span', { className: 'aac-callout__icon', 'aria-hidden': 'true' }, h(Icon, { name: CALLOUT_ICONS[tone] || 'info' })),
  h('div', { className: 'aac-callout__body' }, children))
}

function EmptyState({ children }) {
  return h('div', { className: 'aac-empty' }, h(Icon, { name: 'info' }), h('span', null, children))
}

function Spinner() {
  return h('span', { className: 'aac-spinner', 'aria-hidden': 'true' })
}

// ---- client-src/controller.js ----
// 设置面板的唯一有状态 hook：配置加载/保存、独立读取通道、二次确认与所有动作。
// 请求顺序、轮询、竞态保护与确认文案均沿用原实现。
// 手动清理候选的排序方式：值会原样作为 /candidates?sort= 的参数，默认保持旧的“最旧在前”。
const CAND_SORT_OPTIONS = [
  ['age-desc', '最旧在前'],
  ['size-desc', '体积从大到小'],
  ['size-asc', '体积从小到大'],
]

function useCleanerController() {
  const [state, setState] = React.useState({ loading: true, config: null, home: '', error: '', configErrors: [], schedule: null })
  const [form, setForm] = React.useState(null)
  const [savedForm, setSavedForm] = React.useState(null)
  // 外部整体替换表单（丢弃修改、服务端回填、保存归一化）时递增，让数字框即使数值没变也重置草稿。
  const [formEpoch, setFormEpoch] = React.useState(0)
  const [status, setStatus] = React.useState(null)
  const [fieldErrors, setFieldErrors] = React.useState([])
  const [busy, setBusyState] = React.useState(null)
  const [confirm, setConfirm] = React.useState(null)
  const [logs, setLogs] = React.useState([])
  const [details, setDetails] = React.useState([])
  const [reasons, setReasons] = React.useState({})
  const [resultMeta, setResultMeta] = React.useState({ preview: false, trashDays: 0 })
  const [summary, setSummary] = React.useState(null)
  const [picked, setPicked] = React.useState({})
  const [showAllTrash, setShowAllTrash] = React.useState(false)
  const [showAllCands, setShowAllCands] = React.useState(false)
  const [candSort, setCandSort] = React.useState('age-desc')
  const [trash, setTrash] = React.useState({ loading: true, error: '', data: null })
  const [stats, setStats] = React.useState({ loading: true, error: '', scanErrors: [], data: null })
  const [history, setHistory] = React.useState({ loading: true, error: '', data: null })
  const [cands, setCands] = React.useState({ loading: true, error: '', scanErrors: [], data: null, total: null })
  // 洞察（工作区占用/趋势/未来 7 天预测）：独立通道，失败只影响洞察卡片，不触碰其他状态。
  const [insights, setInsights] = React.useState({ loading: true, error: '', data: null, blocked: false, warnings: [], scanErrors: [] })

  const formRef = React.useRef(null)
  const savedFormRef = React.useRef(null)
  const busyRef = React.useRef(null)
  // 每个读取通道独立递增；旧响应到达时发现编号已变就直接丢弃。
  const seq = React.useRef({ state: 0, trash: 0, stats: 0, history: 0, cands: 0, insights: 0, schedule: 0 })
  const anyBusy = busy !== null
  // 同步记录忙碌状态，避免同一渲染帧里的旧回调在 React 重渲染前绕过禁用态。
  const setBusy = (value) => {
    busyRef.current = value
    setBusyState(value)
  }

  const putForm = (value) => {
    const next = typeof value === 'function' ? value(formRef.current) : value
    formRef.current = next
    setForm(next)
  }
  const putSavedForm = (value) => {
    savedFormRef.current = value
    setSavedForm(value)
  }
  const dismissConfirm = () => {
    setConfirm(null)
    setStatus((prev) => (prev && /再点一次/.test(prev.text) ? null : prev))
  }

  const applyServerState = (j, forceForm) => {
    const cfg = j && j.config && typeof j.config === 'object' ? j.config : null
    if (!cfg) throw new Error('服务端状态缺少配置')
    setState({
      loading: false,
      config: cfg,
      home: typeof j.home === 'string' ? j.home : '',
      error: '',
      configErrors: Array.isArray(j.configErrors) ? j.configErrors.map(String) : [],
      schedule: j.schedule && typeof j.schedule === 'object' ? j.schedule : null,
    })
    setSummary(j.lastSummary || null)
    const noLocalEdits = !formRef.current || !savedFormRef.current
      || JSON.stringify(formRef.current) === JSON.stringify(savedFormRef.current)
    const nextForm = formFromConfig(cfg)
    // 服务端已接受的新配置始终是新的保存/丢弃基线；本地有未保存修改时只更新基线，
    // 不覆盖用户正在编辑的表单，避免“放弃修改”退回旧配置。
    savedFormRef.current = nextForm
    setSavedForm(nextForm)
    if (forceForm || noLocalEdits) {
      formRef.current = nextForm
      setForm(nextForm)
      setFormEpoch((n) => n + 1)
      setFieldErrors([])
    }
  }

  const loadTrash = async () => {
    const mine = ++seq.current.trash
    setTrash((prev) => ({ ...prev, loading: true, error: '' }))
    try {
      const j = await getJson('/trash')
      if (mine !== seq.current.trash) return
      const items = Array.isArray(j.items) ? j.items : []
      const totalItems = typeof j.totalItems === 'number' && Number.isFinite(j.totalItems) ? j.totalItems : items.length
      const totalBytes = typeof j.totalBytes === 'number' && Number.isFinite(j.totalBytes)
        ? j.totalBytes
        : items.reduce((sum, item) => sum + (Number(item && item.size) || 0), 0)
      setTrash({ loading: false, error: '', data: { items, totalItems, totalBytes } })
    } catch (error) {
      if (mine !== seq.current.trash) return
      setTrash((prev) => ({ ...prev, loading: false, error: errText(error) }))
    }
  }

  const loadStats = async () => {
    const mine = ++seq.current.stats
    setStats((prev) => ({ ...prev, loading: true, error: '', scanErrors: [] }))
    try {
      const j = await getJson('/stats')
      if (mine !== seq.current.stats) return
      if (j && j.ok === false) {
        // 扫描不完整时服务端不返回可信统计；保留上一份统计供用户参考，但明确标注已过期/不可用。
        setStats((prev) => ({
          ...prev,
          loading: false,
          error: scanFailureMessage(j, '服务端未能返回概况'),
          scanErrors: normalizeScanErrors(j.scanErrors),
        }))
        return
      }
      setStats({ loading: false, error: '', scanErrors: [], data: j })
    } catch (error) {
      if (mine !== seq.current.stats) return
      setStats((prev) => ({ ...prev, loading: false, error: errText(error), scanErrors: [] }))
    }
  }

  const loadHistory = async () => {
    const mine = ++seq.current.history
    setHistory((prev) => ({ ...prev, loading: true, error: '' }))
    try {
      const j = await getJson('/history')
      if (mine !== seq.current.history) return
      setHistory({ loading: false, error: '', data: Array.isArray(j.history) ? j.history : [] })
    } catch (error) {
      if (mine !== seq.current.history) return
      setHistory((prev) => ({ ...prev, loading: false, error: errText(error) }))
    }
  }

  // /insights 是只读估算：失败/blocked 时保留上一次成功的数据但把错误显式暴露给洞察卡片。
  const loadInsights = async () => {
    const mine = ++seq.current.insights
    setInsights((prev) => ({ ...prev, loading: true, error: '' }))
    try {
      const j = await getJson('/insights?days=7')
      if (mine !== seq.current.insights) return
      if (!j || j.ok === false) {
        setInsights((prev) => ({
          ...prev,
          loading: false,
          error: scanFailureMessage(j || {}, '服务端未能返回洞察数据'),
          blocked: !!(j && j.blocked),
          warnings: Array.isArray(j && j.warnings) ? j.warnings.map(String) : [],
          scanErrors: normalizeScanErrors(j && j.scanErrors),
        }))
        return
      }
      setInsights({ loading: false, error: '', data: j, blocked: false, warnings: Array.isArray(j.warnings) ? j.warnings.map(String) : [], scanErrors: [] })
    } catch (error) {
      if (mine !== seq.current.insights) return
      setInsights((prev) => ({ ...prev, loading: false, error: errText(error), blocked: false, scanErrors: [] }))
    }
  }

  // /candidates 的 items 只返回当前排序的前 100 条；新后端用 allIds 给出全部当前合格 id。
  // 有 allIds 时按全量 id 对账（隐藏仍合格的勾选保留，失效/被外部清理的移除）；
  // 旧后端缺 allIds 时，只有确认返回列表完整（items.length === total）才裁剪。
  const loadCands = async (sort, keepPicked = true) => {
    const wanted = CAND_SORT_OPTIONS.some(([value]) => value === sort) ? sort : candSort
    const mine = ++seq.current.cands
    setCands((prev) => ({ ...prev, loading: true, error: '', scanErrors: [] }))
    try {
      const j = await getJson('/candidates?sort=' + encodeURIComponent(wanted))
      if (mine !== seq.current.cands) return
      if (j && j.ok === false) {
        // 业务失败（典型是扫描不完整）：保留旧候选、旧总数与全部勾选，也不切换排序高亮。
        // 不能把缺失的 items 当成“0 个候选”覆盖现有列表。
        setCands((prev) => ({
          ...prev,
          loading: false,
          error: scanFailureMessage(j, '服务端未能返回候选列表'),
          scanErrors: normalizeScanErrors(j.scanErrors),
        }))
        return
      }
      const items = Array.isArray(j.items) ? j.items : []
      // 新后端会返回截断前的总候选数 total；旧后端没有该字段时退回已返回条数，不能把它当总数展示。
      const totalRaw = Number(j.total)
      const totalKnown = j.total != null && Number.isFinite(totalRaw) && totalRaw >= items.length
      const total = totalKnown ? Math.floor(totalRaw) : items.length
      setCands({ loading: false, error: '', scanErrors: [], data: items, total })
      // 只有服务端确认了这次请求，才切换高亮：失败时旧列表仍对应旧的排序方式。
      setCandSort(wanted)
      // 读取失败时不动已有勾选。allIds 是服务端当前全部合格候选的精确 id 集合，
      // 不受前 100 条截断影响，也不论调用方是否要求保留，都必须与它求交。
      if (Array.isArray(j.allIds)) {
        const alive = new Set(j.allIds.filter((id) => typeof id === 'string'))
        setPicked((prev) => {
          const next = {}
          for (const [id, on] of Object.entries(prev)) {
            if (on && alive.has(id)) next[id] = true
          }
          return next
        })
      } else if (!keepPicked) setPicked((prev) => {
        const alive = new Set(items.map((item) => item && item.id))
        const next = {}
        for (const [id, on] of Object.entries(prev)) {
          if (on && alive.has(id)) next[id] = true
        }
        return next
      })
      // 旧后端未提供 allIds：仅当明确知道列表未截断时才能安全裁剪；缺 total 或已截断都保留隐藏勾选。
      else if (totalKnown && total === items.length) setPicked((prev) => {
        const alive = new Set(items.map((item) => item && item.id))
        const next = {}
        for (const [id, on] of Object.entries(prev)) {
          if (on && alive.has(id)) next[id] = true
        }
        return next
      })
    } catch (error) {
      if (mine !== seq.current.cands) return
      setCands((prev) => ({ ...prev, loading: false, error: errText(error), scanErrors: [] }))
    }
  }

  // 调度倒计时 / 运行态只读轮询：只更新 state.schedule，不碰配置、表单、摘要或任何卡片。
  // 旧后端没有 /schedule 时静默忽略；轮询失败保留上一次快照，等下一次成功覆盖。
  const loadSchedule = async () => {
    const mine = ++seq.current.schedule
    try {
      const j = await getJson('/schedule')
      if (mine !== seq.current.schedule) return
      if (!j || j.ok !== true || !j.schedule || typeof j.schedule !== 'object') return
      setState((prev) => ({ ...prev, schedule: j.schedule }))
    } catch (error) { /* 旧后端/临时不可用：保留已显示的状态，不把轮询噪音当业务错误 */ }
  }

  const refreshAll = async () => {
    dismissConfirm()
    const mine = ++seq.current.state
    setState((prev) => ({ ...prev, loading: !prev.config, error: '' }))
    try {
      const j = await getJson('/state')
      if (mine !== seq.current.state) return
      applyServerState(j, false)
      // /state 成功后必须并行重拉全部动态卡片，不能用旧缓存或空数组代替。
      await Promise.all([loadTrash(), loadStats(), loadHistory(), loadCands(), loadInsights()])
    } catch (error) {
      if (mine !== seq.current.state) return
      setState((prev) => ({ ...prev, loading: false, error: errText(error) }))
    }
  }

  // 动作后的刷新更新动态数据与上一轮摘要；/state 中已接受的新配置也更新基线，
  // 但 applyServerState(false) 会保留本地未保存的表单修改。
  const refreshAfterAction = async () => {
    const mine = ++seq.current.state
    const summaryTask = (async () => {
      try {
        const j = await getJson('/state')
        if (mine !== seq.current.state) return
        if (j && j.config && typeof j.config === 'object') applyServerState(j, false)
        else {
          setSummary(j.lastSummary || null)
          setState((prev) => (prev.error ? { ...prev, error: '' } : prev))
        }
      } catch (error) {
        if (mine !== seq.current.state) return
        setState((prev) => ({ ...prev, error: '刷新摘要失败：' + errText(error) }))
      }
    })()
    await Promise.all([loadTrash(), loadStats(), loadHistory(), loadCands(), loadInsights(), summaryTask])
  }

  const updateForm = (updater) => {
    dismissConfirm()
    setFieldErrors([])
    putForm((prev) => {
      const base = prev || {}
      return typeof updater === 'function' ? updater(base) : { ...base, ...updater }
    })
  }

  // 工作区规则编辑：把改动写进 form.workspaceRules 草稿（组件只读草稿，不在 render 里重置输入）。
  // 某行变成空规则（never=false 且全部覆盖为空串）时立即从草稿移除；保存前由 validateForm 统一归一化。
  const updateWorkspaceRule = (path, patch) => {
    const target = String(path == null ? '' : path)
    const targetKey = canonicalWorkspaceKey(target)
    if (!targetKey) return
    updateForm((prev) => {
      const list = Array.isArray(prev.workspaceRules) ? prev.workspaceRules : []
      let found = false
      const next = list.map((rule) => {
        if (!rule || canonicalWorkspaceKey(rule.path) !== targetKey) return rule
        found = true
        return { ...rule, ...(patch && typeof patch === 'object' ? patch : {}) }
      })
      if (!found) next.push({ ...workspaceRuleDraft({ path: target }), ...(patch && typeof patch === 'object' ? patch : {}) })
      return { ...prev, workspaceRules: next.filter((rule) => !isWorkspaceRuleDraftEmpty(rule)) }
    })
  }

  const removeWorkspaceRule = (path) => {
    const targetKey = canonicalWorkspaceKey(String(path == null ? '' : path))
    updateForm((prev) => ({
      ...prev,
      workspaceRules: (Array.isArray(prev.workspaceRules) ? prev.workspaceRules : []).filter((rule) => !rule || canonicalWorkspaceKey(rule.path) !== targetKey),
    }))
  }

  const discardChanges = () => {
    setConfirm(null)
    if (!savedFormRef.current) return
    putForm(savedFormRef.current)
    setFormEpoch((n) => n + 1)
    setFieldErrors([])
    setStatus({ tone: 'info', text: '已放弃未保存的修改，表单已恢复为最近一次服务端配置。' })
  }

  const save = async () => {
    setConfirm(null)
    if (!form) return
    const checked = validateForm(form)
    setFieldErrors(checked.errors)
    if (checked.errors.length > 0) {
      setStatus({ tone: 'error', text: `无法保存：还有 ${checked.errors.length} 项字段错误，请修正后再试。` })
      return
    }
    // 让保存开始前发出的 /state 读取失效，避免旧响应在保存成功后把表单回填成旧配置。
    seq.current.state += 1
    setBusy('save')
    setStatus({ tone: 'info', text: '正在保存配置…' })
    try {
      const result = await postJson('/config', checked.patch)
      const j = result.data
      if (!result.httpOk || !j.ok) {
        const errors = Array.isArray(j.errors) && j.errors.length ? j.errors.map(String) : [httpError(result)]
        setFieldErrors(errors)
        setStatus({ tone: 'error', text: `保存失败：${errors[0]}` })
        return
      }
      // 新后端会回传已接受并归一化后的 patch（saved）。优先采用它：本地 config、保存基线与
      // 后续危险操作提示都以服务端确认值为准，避免把前端提交值当成已生效配置。
      // 旧后端没有 saved 时退回使用刚提交并校验过的 checked.patch。
      const savedPatch = j.saved && typeof j.saved === 'object' && !Array.isArray(j.saved) ? j.saved : null
      // 旧后端的 saved 回执可能不含 workspaceRules（新增字段），此时沿用刚提交并校验过的规则，
      // 避免把本地规则基线错误清空；新后端回传了 workspaceRules 时以服务端确认值为准。
      const acceptedPatch = savedPatch
        ? (Array.isArray(savedPatch.workspaceRules)
            ? savedPatch
            : { ...savedPatch, workspaceRules: Array.isArray(checked.patch.workspaceRules) ? checked.patch.workspaceRules : [] })
        : checked.patch
      const baseConfig = state.config && typeof state.config === 'object' ? state.config : {}
      const nextConfig = { ...baseConfig, ...acceptedPatch }
      const nextForm = formFromConfig(nextConfig)
      // 后端已接受：先把确认值作为新基线，并立即让 state.config 反映已保存配置。
      // 这样即使随后 /state 热重载轮询失败，隔离区天数等提示文案也与实际保存值一致；
      // /state 轮询只用于确认服务端归一化配置并刷新 lastSummary。
      putSavedForm(nextForm)
      putForm(nextForm)
      setFormEpoch((n) => n + 1)
      setFieldErrors([])
      setState((prev) => ({
        ...prev,
        config: { ...(prev.config && typeof prev.config === 'object' ? prev.config : {}), ...acceptedPatch },
        error: '',
      }))
      const expected = JSON.stringify(nextForm)
      let applied = false
      // 保存会触发热重载；/state 可能短暂仍返回旧配置或暂时不可用，因此做几次有上限的短轮询。
      for (let attempt = 0; attempt < 6 && !applied; attempt += 1) {
        if (attempt > 0) await delay(300 * attempt)
        try {
          const stateResult = await getJson('/state')
          if (stateResult && stateResult.config) {
            const normalized = formFromConfig(stateResult.config)
            if (JSON.stringify(normalized) === expected) {
              applyServerState(stateResult, true)
              applied = true
            }
          }
        } catch (error) {
          // 配置可能刚保存、插件正在重载：后面继续短轮询，最后有明确提示。
        }
      }
      if (applied || savedPatch) {
        // applied 只表示 /state 已读到保存后的配置；只有 saved 回执时配置虽已写入，
        // 但插件可能仍在热重载，不能仅凭保存成功就宣称已经生效。
        setStatus({
          tone: 'ok',
          text: applied
            ? '已保存，服务端已确认配置生效。'
            : '已保存，服务端已确认保存值；待插件重新加载后生效，稍后可刷新概况查看。',
        })
      } else {
        setStatus({ tone: 'warn', text: '配置已保存，但暂时没有读到刷新后的服务端配置；当前显示刚保存的值，稍后可重试读取。' })
      }
      // 保存成功后规则/预测/占用可能已变化：异步重拉洞察，不阻塞保存状态收尾，也不影响保存结果。
      loadInsights()
    } catch (error) {
      setStatus({ tone: 'error', text: `保存失败：${errText(error)}` })
    } finally {
      setBusy(null)
    }
  }

  const savedTrashDays = Number(state.config && state.config.trashDays) || 0
  const removePickedIds = (ids) => {
    const drop = new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string'))
    if (drop.size === 0) return
    setPicked((prev) => {
      const next = {}
      for (const [id, on] of Object.entries(prev)) {
        if (on && !drop.has(id)) next[id] = true
      }
      return next
    })
  }
  const warningSuffix = (warnings) => {
    const lines = Array.isArray(warnings) ? warnings.map(String).filter(Boolean) : []
    return lines.length > 0 ? `；警告：${lines.join('；')}` : ''
  }

  const doClean = async (action) => {
    setConfirm(null)
    setBusy(action)
    setStatus({
      tone: 'info',
      text: action === 'preview' ? '正在按已保存配置预览（不包含未保存修改）…' : '正在按已保存配置清理…',
    })
    try {
      const result = await postJson('/' + action, {})
      const j = result.data && typeof result.data === 'object' ? result.data : {}
      if (!result.httpOk) {
        // 纯传输/网关失败：没有可展示的本轮实际结果，保留上一轮的日志、明细与勾选。
        setStatus({ tone: 'error', text: (action === 'preview' ? '预览失败：' : '清理失败：') + httpError(result) })
        return
      }
      // HTTP 可达后 ok:false 可能是“部分完成/已阻止”，不是请求失败。先展示服务端实际
      // 返回的日志、明细、跳过原因与元数据，再根据 deleted/blocked/partial 生成如实文案。
      const list = Array.isArray(j.details) ? j.details : []
      setLogs(Array.isArray(j.logs) ? j.logs : [])
      setDetails(list)
      setReasons(j.reasons && typeof j.reasons === 'object' ? j.reasons : {})
      setResultMeta({ preview: action === 'preview', trashDays: savedTrashDays })
      const deleted = Number(j.deleted) || 0
      const bytes = Number(j.bytes) || 0
      const inGrace = Number(j.inGrace) || 0
      const dueText = j.nextDueAt ? `，最早 ${fmtWhen(j.nextDueAt)} 到期` : ''
      const skipped = describeReasons(j.reasons)
      const blocked = j.blocked === true
      const businessFailed = j.ok === false
      const partial = j.partial === true || blocked || (businessFailed && deleted > 0)
      const warnings = warningSuffix(j.warnings)
      const note = j.note ? String(j.note) : ''
      const scanSummary = scanErrorSummary(j.scanErrors)
      const issueParts = []
      if (j.error) issueParts.push(String(j.error))
      if (note && note !== String(j.error || '')) issueParts.push(note)
      if (scanSummary && !issueParts.join('；').includes(scanSummary)) issueParts.push(`扫描错误：${scanSummary}`)
      const issue = issueParts.join('；')

      if (action === 'preview') {
        if (blocked) {
          setStatus({
            tone: 'error',
            text: `预览已阻止（按已保存配置，不包含未保存修改）：${issue || '会话目录扫描不完整，暂不能生成预览'}${warnings}。`,
          })
        } else {
          const planned = readPlanned(j, list, savedTrashDays)
          const prefix = '已预览（按已保存配置，不包含未保存修改）：'
          if (planned.count > 0) {
            const permanent = Math.max(0, planned.count - planned.trashCount)
            let msg = `${prefix}计划处理 ${planned.count} 个（共 ${fmtSize(planned.bytes)}）；其中移入隔离区 ${planned.trashCount} 个（暂不释放空间），永久删除 ${permanent} 个（立即释放空间）。移入隔离区的会话过期或手动清空后不可恢复。`
            if (inGrace > 0) msg += `另有 ${inGrace} 个仍在宽限期内${dueText}。`
            if (businessFailed) msg += `服务端提示：${issue || '本次预览未完全成功'}${warnings}。`
            else if (warnings) msg += warnings + '。'
            setStatus({ tone: businessFailed ? 'warn' : 'info', text: msg })
          } else {
            let msg = `${prefix}没有计划清理的会话`
            if (inGrace > 0) msg += `；${inGrace} 个归档会话仍在宽限期内${dueText}`
            else if (skipped) msg += `；跳过：${skipped}`
            msg += '。本轮没有删除。'
            if (businessFailed) msg += `服务端提示：${issue || '本次预览未完全成功'}${warnings}。`
            else if (warnings) msg += warnings + '。'
            setStatus({ tone: businessFailed ? 'warn' : 'info', text: msg })
          }
        }
      } else {
        if (blocked && deleted === 0) {
          setStatus({
            tone: 'error',
            text: `清理已阻止（按已保存配置），没有删除任何会话：${issue || '服务端安全机制阻止了本轮清理'}${warnings}。`,
          })
        } else if (deleted > 0) {
          let msg = savedTrashDays > 0
            ? `${partial ? '清理部分完成' : '已清理完成'}（按已保存配置）：${deleted} 个会话已移入隔离区（${fmtSize(bytes)}），暂未释放空间；隔离区保留 ${savedTrashDays} 天，过期或手动清空后不可恢复。`
            : `${partial ? '清理部分完成' : '已清理完成'}（按已保存配置）：已永久删除 ${deleted} 个会话（${fmtSize(bytes)}），空间已立即释放，无法恢复。`
          if (inGrace > 0) msg += `另有 ${inGrace} 个仍在宽限期内${dueText}。`
          if (partial || businessFailed) {
            const issueText = issue || (businessFailed ? '服务端未提供详细错误' : '')
            msg += `本轮为部分完成，其余未处理项将留待后续检查${issueText ? '；' + issueText : ''}${warnings}。`
          }
          else if (warnings) msg += warnings + '。'
          setStatus({ tone: blocked ? 'error' : (partial ? 'warn' : 'ok'), text: msg })
        } else {
          const firstLog = Array.isArray(j.logs) && j.logs.length ? String(j.logs[0]) : ''
          let msg
          if (inGrace > 0) {
            msg = `本次没有删除会话（按已保存配置）：${inGrace} 个归档会话仍在宽限期内${dueText}`
            if (skipped) msg += `；其他跳过：${skipped}`
          } else {
            msg = `本次没有删除会话（按已保存配置）：${skipped || firstLog || (businessFailed || partial ? '本轮未完成，未处理项将留待后续检查' : '当前没有满足清理条件的会话')}`
          }
          const failed = j.reasons && Number(j.reasons.failed) > 0
          if (partial) msg += `；本轮部分完成，未处理项将留待后续检查${note && !msg.includes(note) ? '；' + note : ''}`
          if (businessFailed && issue && !msg.includes(issue)) msg += `；服务端提示：${issue}`
          if (warnings) msg += warnings
          setStatus({ tone: blocked ? 'error' : (businessFailed && !partial ? 'error' : (failed || partial ? 'warn' : 'info')), text: msg + '。' })
        }
        // dryRun 预览永不在此分支；真实 run 已确认删除（包括 ok:false/partial 但 deleted>0）
        // 时只移除服务端明确报告已删除的 id，skipped/defer 及其余勾选保留待重试。
        if (action === 'run' && deleted > 0) {
          const removedIds = []
          for (const d of list) {
            if (d && d.action === 'delete' && typeof d.id === 'string') removedIds.push(d.id)
          }
          if (Array.isArray(j.deletedIds)) {
            for (const id of j.deletedIds) if (typeof id === 'string') removedIds.push(id)
          }
          removePickedIds(removedIds)
        }
      }
      await refreshAfterAction()
    } catch (error) {
      setStatus({ tone: 'error', text: (action === 'preview' ? '预览失败：' : '清理失败：') + errText(error) })
    } finally {
      setBusy(null)
    }
  }

  const doDelete = async (ids) => {
    setConfirm(null)
    setBusy('delete')
    // 快照请求 id；忙碌期间控件禁用，且在途请求的结果只按这份快照对应的服务端确认项对账。
    const requestedIds = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string').slice() : []
    try {
      const result = await postJson('/delete', { ids: requestedIds })
      const j = result.data
      const deleted = Number(j.deleted) || 0
      const bytes = Number(j.bytes) || 0
      const skipped = Number(j.skipped) || 0
      const skippedCurrent = Number(j.skippedCurrent) || 0
      const orphan = Number(j.orphan) || 0
      const failed = Array.isArray(j.failed) ? j.failed : []
      const pendingCleanup = Number(j.pendingCleanup) || 0
      const ghostIdsRemoved = Array.isArray(j.ghostIdsRemoved) ? j.ghostIdsRemoved.filter((id) => typeof id === 'string') : null
      const ghostIdsPending = Array.isArray(j.ghostIdsPending) ? j.ghostIdsPending.filter((id) => typeof id === 'string') : null
      const hasGhostDisposition = ghostIdsRemoved !== null || ghostIdsPending !== null
      const ghostsRemovedRaw = Number(j.ghostsRemoved)
      const ghostsRemoved = Number.isFinite(ghostsRemovedRaw) && ghostsRemovedRaw > 0
        ? ghostsRemovedRaw
        : (ghostIdsRemoved ? ghostIdsRemoved.length : 0)
      const partial = j.partial === true
      const warnings = warningSuffix(j.warnings)
      const succeeded = result.httpOk && j.ok === true && !partial
      const skipParts = []
      if (skipped > 0) skipParts.push(`${skipped} 个最近有写入，已跳过`)
      if (skippedCurrent > 0) skipParts.push(`${skippedCurrent} 个当前正在使用，已跳过`)
      if (orphan > 0) skipParts.push(`${orphan} 个目录没有会话日志，已跳过`)
      if (failed.length > 0) skipParts.push(`${failed.length} 个删除失败${formatFailureList(failed)}`)
      if (pendingCleanup > 0) skipParts.push(`待稍后清理注册表 ${pendingCleanup} 个`)
      const pendingGhostCount = ghostIdsPending ? ghostIdsPending.length : 0
      if (pendingGhostCount > 0) skipParts.push(`仍待清理仅存在于注册表的幽灵条目 ${pendingGhostCount} 个`)
      if (succeeded) {
        const parts = []
        let msg
        if (deleted > 0) {
          msg = savedTrashDays > 0
            ? `已处理 ${deleted} 个会话（${fmtSize(bytes)}），已移入隔离区；隔离区保留 ${savedTrashDays} 天，过期或清空后不可恢复`
            : `已永久删除 ${deleted} 个会话（${fmtSize(bytes)}），空间已立即释放，无法恢复`
          if (ghostsRemoved > 0) parts.push(`另清理 ${ghostsRemoved} 个仅存在于注册表的幽灵条目（没有删除会话文件）`)
        } else if (ghostsRemoved > 0) {
          msg = `没有删除任何会话文件：仅清理了 ${ghostsRemoved} 个仅存在于注册表的幽灵条目`
        } else {
          msg = '没有删除会话'
        }
        parts.push(...skipParts)
        if (parts.length > 0) msg += (deleted > 0 || ghostsRemoved > 0 ? '；' : '：') + parts.join('；')
        else if (deleted === 0 && ghostsRemoved === 0) msg += '（服务端未返回已删除会话或需要清理的注册表幽灵条目）'
        msg += warnings
        setStatus({ tone: failed.length > 0 ? 'warn' : 'ok', text: msg + '。' })
      } else if (j && (partial || deleted > 0 || ghostsRemoved > 0)) {
        let msg
        if (deleted > 0) {
          msg = savedTrashDays > 0
            ? `清理部分完成：已处理 ${deleted} 个会话（${fmtSize(bytes)}），已移入隔离区`
            : `清理部分完成：已永久删除 ${deleted} 个会话（${fmtSize(bytes)}）`
          if (ghostsRemoved > 0) msg += `；另清理 ${ghostsRemoved} 个仅存在于注册表的幽灵条目（没有删除会话文件）`
        } else if (ghostsRemoved > 0) {
          msg = `清理部分完成：已清理 ${ghostsRemoved} 个仅存在于注册表的幽灵条目，没有删除会话文件`
        } else {
          msg = '没有删除会话：清理未完成'
        }
        const remaining = [...skipParts]
        if (remaining.length > 0) msg += `；未删除或未完成：${remaining.join('；')}`
        if (j.error) msg += `；错误：${j.error}`
        msg += warnings
        setStatus({ tone: result.httpOk && j.ok === true ? 'warn' : 'error', text: msg + '。' })
      } else {
        let msg = `删除失败：${httpError(result)}`
        if (skipParts.length > 0) msg += `；未删除或未完成：${skipParts.join('；')}`
        msg += warnings
        setStatus({ tone: 'error', text: msg })
      }
      if (Array.isArray(j.logs) && j.logs.length > 0) setLogs(j.logs)
      // 绝不在拿到响应前清空。新后端返回实际删除与成功清理幽灵条目的精确 id：只移除
      // deletedIds + ghostIdsRemoved；ghostIdsPending（以及旧回执里的 ghostIds）只要仍待处理就保留。
      // 旧后端没有两个新字段时，沿用旧语义 ghostIds 就是本轮已移除的幽灵条目。
      const legacyGhostIds = Array.isArray(j.ghostIds) ? j.ghostIds.filter((id) => typeof id === 'string') : []
      if (Array.isArray(j.deletedIds) || legacyGhostIds.length > 0 || hasGhostDisposition) {
        removePickedIds([
          ...(Array.isArray(j.deletedIds) ? j.deletedIds.filter((id) => typeof id === 'string') : []),
          ...(hasGhostDisposition ? (ghostIdsRemoved || []) : legacyGhostIds),
        ])
      } else if (succeeded && skipParts.length === 0) {
        setPicked({})
      }
      await refreshAfterAction()
    } catch (error) {
      // 没拿到服务端响应（网络/读取失败）时保留勾选，方便直接重试。
      setStatus({ tone: 'error', text: `删除失败：${errText(error)}` })
    } finally {
      setBusy(null)
    }
  }

  const doRestore = async (item) => {
    setConfirm(null)
    setBusy('restore:' + item.name)
    try {
      const result = await postJson('/restore', { name: item.name })
      const j = result.data
      if (result.httpOk && j.ok) {
        let msg = `已恢复会话 ${j.id || item.id || item.name}`
        if (j.dest) msg += ` 到 ${j.dest}`
        if (j.legacy) msg += '（旧格式）'
        if (j.warning) msg += `；提示：${j.warning}`
        setStatus({ tone: j.warning ? 'warn' : 'ok', text: msg + '。' })
      } else if (j && j.aborted === true && j.restored === true) {
        setStatus({ tone: 'warn', text: `会话已恢复${j.preservedAt ? '到 ' + j.preservedAt : ''}，但恢复保护记录没有保存（运行锁已失效）；会话文件未丢失，请刷新后确认并留意自动清理。` })
      } else {
        let msg = `恢复失败：${httpError(result)}`
        if (j && j.rolledBack === true) msg += '（已回滚：会话文件已放回隔离区原条目，未丢失）'
        setStatus({ tone: 'error', text: msg })
      }
      await refreshAfterAction()
    } catch (error) {
      setStatus({ tone: 'error', text: `恢复失败：${errText(error)}` })
    } finally {
      setBusy(null)
    }
  }

  const doPurgeOne = async (item) => {
    setConfirm(null)
    setBusy('purge-one:' + item.name)
    try {
      const result = await postJson('/trash-purge', { names: [item.name] })
      const j = result.data
      const removed = Number(j.removed) || 0
      const bytes = Number(j.bytes) || 0
      const failed = Array.isArray(j.failed) ? j.failed : []
      const label = item.id && item.id !== '(损坏)' ? item.id : item.name
      if (result.httpOk && j.ok) {
        if (removed > 0) {
          setStatus({ tone: 'ok', text: `已永久删除隔离区条目 ${label}（${fmtSize(bytes)}），不可恢复。` })
        } else {
          setStatus({ tone: 'info', text: `隔离区中没有可删除的条目 ${label}（可能已被删除或已过期清理）；本次没有永久删除任何条目。` })
        }
      } else if (j && (removed > 0 || failed.length > 0)) {
        let msg = `隔离区条目 ${label} 删除部分失败：已永久删除 ${removed} 个（${fmtSize(bytes)}）`
        if (failed.length > 0) msg += `；${failed.length} 个失败${formatFailureList(failed)}`
        if (j.error) msg += `。${j.error}`
        setStatus({ tone: 'error', text: msg + '。' })
      } else {
        setStatus({ tone: 'error', text: `永久删除失败：${httpError(result)}` })
      }
      await refreshAfterAction()
    } catch (error) {
      setStatus({ tone: 'error', text: `永久删除失败：${errText(error)}` })
    } finally {
      setBusy(null)
    }
  }

  const doPurgeAll = async () => {
    setConfirm(null)
    setBusy('purge-all')
    try {
      const result = await postJson('/trash-purge', { all: true })
      const j = result.data
      const removed = Number(j.removed) || 0
      const bytes = Number(j.bytes) || 0
      const failed = Array.isArray(j.failed) ? j.failed : []
      if (result.httpOk && j.ok) {
        if (removed > 0) {
          setStatus({ tone: 'ok', text: `隔离区已清空：永久删除 ${removed} 个条目（${fmtSize(bytes)}），不可恢复。` })
        } else {
          setStatus({ tone: 'info', text: '隔离区已经是空的（或条目已被删除/过期清理）；本次没有需要永久删除的条目。' })
        }
      } else if (j && (removed > 0 || failed.length > 0)) {
        let msg = `清空隔离区部分失败：已永久删除 ${removed} 个（${fmtSize(bytes)}）`
        if (failed.length > 0) msg += `；${failed.length} 个失败${formatFailureList(failed)}`
        msg += '。剩余条目仍保留在隔离区'
        if (j.error) msg += `；${j.error}`
        setStatus({ tone: 'error', text: msg + '。' })
      } else {
        setStatus({ tone: 'error', text: `清空隔离区失败：${httpError(result)}` })
      }
      if (Array.isArray(j.logs) && j.logs.length > 0) setLogs(j.logs)
      await refreshAfterAction()
    } catch (error) {
      setStatus({ tone: 'error', text: `清空隔离区失败：${errText(error)}` })
    } finally {
      setBusy(null)
    }
  }

  const doNotifyTest = async () => {
    dismissConfirm()
    setBusy('notify')
    try {
      const result = await postJson('/notify-test', {})
      const j = result.data
      if (result.httpOk && j.ok) {
        setStatus({ tone: 'ok', text: `测试通知已发送（Webhook 返回 HTTP ${j.status == null ? '—' : j.status}）。` })
        await refreshAfterAction()
      } else {
        setStatus({ tone: 'error', text: `测试通知失败：${httpError(result)}` })
      }
    } catch (error) {
      setStatus({ tone: 'error', text: `测试通知失败：${errText(error)}` })
    } finally {
      setBusy(null)
    }
  }

  const doFix = async () => {
    dismissConfirm()
    setBusy('fix')
    try {
      let result = await postJson('/fix', {})
      // 兼容把修复路由暴露为 POST /doctor 的后端。
      if (result.status === 404) result = await postJson('/doctor', {})
      const j = result.data && typeof result.data === 'object' ? result.data : {}
      const fix = j.result && typeof j.result === 'object' ? j.result : null
      const fixLines = []
      let completed = []
      let remainingGhosts = 0
      if (fix) {
        const cacheRemoved = Number(fix.cacheRemoved) || 0
        const ghostsRemoved = Number(fix.ghostsRemoved) || 0
        const dirsRemoved = Number(fix.dirsRemoved) || 0
        const lockRemoved = fix.lockRemoved === true
        const remainingGhostsRaw = Number(fix.remainingGhosts)
        remainingGhosts = Number.isFinite(remainingGhostsRaw) && remainingGhostsRaw > 0 ? remainingGhostsRaw : 0
        completed = []
        if (cacheRemoved > 0) completed.push(`孤立投影缓存 ${cacheRemoved} 个`)
        if (ghostsRemoved > 0) completed.push(`幽灵归档条目 ${ghostsRemoved} 个`)
        if (dirsRemoved > 0) completed.push(`空工作区目录 ${dirsRemoved} 个`)
        if (lockRemoved) completed.push('旧运行锁')
        fixLines.push(completed.length > 0 ? `本轮已完成：${completed.join('、')}` : '本轮没有可完成的修复项')
        if (remainingGhosts > 0) fixLines.push(`仍待处理幽灵条目 ${remainingGhosts} 个`)
      }
      const warnings = Array.isArray(j.warnings) ? j.warnings.map(String).filter(Boolean) : []
      const errorList = Array.isArray(j.errors) && j.errors.length
        ? j.errors.map(String).filter(Boolean)
        : (j.error ? [String(j.error)] : [])
      if (result.httpOk && j.ok) {
        const lines = Array.isArray(j.logs) ? j.logs.map(String) : []
        lines.push(...fixLines)
        if (warnings.length > 0) lines.push(`警告：${warnings.join('；')}`)
        if (j.report) lines.push(typeof j.report === 'string' ? j.report : JSON.stringify(j.report))
        setLogs(lines.length > 0 ? lines : ['修复完成'])
        setDetails([])
        setReasons({})
        setStatus({ tone: 'ok', text: '修复完成。' })
        await refreshAfterAction()
      } else if (fix) {
        // 修复可能已经清掉了部分缓存/幽灵/空目录，只因仍有幽灵或运行锁失效而返回 500/503。
        // 这不是“什么都没做”：展示已完成项、警告与待处理数量，并刷新相关卡片。
        const lines = Array.isArray(j.logs) ? j.logs.map(String) : []
        lines.push(...fixLines)
        for (const warning of warnings) lines.push(`警告：${warning}`)
        if (j.report) lines.push(typeof j.report === 'string' ? j.report : JSON.stringify(j.report))
        setLogs(lines.length > 0 ? lines : ['修复未完全成功'])
        setDetails([])
        setReasons({})
        let msg = completed.length > 0 ? `修复部分完成：已完成 ${completed.join('、')}` : '修复未完成：没有可完成的修复项'
        if (j.error) msg += `；${j.error}`
        if (remainingGhosts > 0) msg += `；仍待处理幽灵条目 ${remainingGhosts} 个`
        if (warnings.length > 0) msg += `；警告：${warnings.join('；')}`
        setStatus({ tone: completed.length > 0 ? 'warn' : 'error', text: msg + '。' })
        await refreshAfterAction()
      } else {
        let msg = `修复失败：${httpError(result)}`
        if (errorList.length > 0 && !msg.includes(errorList[0])) msg += `；${errorList.join('；')}`
        if (warnings.length > 0) msg += `；警告：${warnings.join('；')}`
        setStatus({ tone: 'error', text: msg })
      }
    } catch (error) {
      setStatus({ tone: 'error', text: `修复失败：${errText(error)}` })
    } finally {
      setBusy(null)
    }
  }

  const selectedIds = Object.keys(picked).filter((id) => picked[id])
  const confirmRun = !!(confirm && confirm.kind === 'run')
  const confirmDelete = !!(confirm && confirm.kind === 'delete')
  const confirmEmpty = !!(confirm && confirm.kind === 'empty')

  const onRunClick = () => {
    if (anyBusy) return
    if (confirm && confirm.kind === 'run') {
      setConfirm(null)
      doClean('run')
      return
    }
    setConfirm({ kind: 'run' })
    setStatus({ tone: 'info', text: '再点一次确认清理（按已保存配置执行，忽略 dryRun 与执行窗口）。' })
  }

  const onDeleteClick = () => {
    if (anyBusy) return
    if (selectedIds.length === 0) {
      dismissConfirm()
      setStatus({ tone: 'error', text: '先勾选要删除的会话。' })
      return
    }
    if (confirm && confirm.kind === 'delete') {
      setConfirm(null)
      doDelete(selectedIds)
      return
    }
    setConfirm({ kind: 'delete' })
    setStatus({
      tone: 'info',
      text: savedTrashDays === 0
        ? `再点一次确认删除所选（${selectedIds.length} 个；已保存的隔离区保留天数为 0，会直接永久删除，不可恢复）。`
        : `再点一次确认删除所选（${selectedIds.length} 个；按已保存配置处理，删除会先移入隔离区）。`,
    })
  }

  const onRestoreClick = (item) => {
    if (anyBusy) return
    if (confirm && confirm.kind === 'restore' && confirm.name === item.name) {
      doRestore(item)
      return
    }
    setConfirm({ kind: 'restore', name: item.name })
    setStatus({ tone: 'info', text: `再点一次确认恢复：${item.id || item.name}` })
  }

  const onPurgeOneClick = (item) => {
    if (anyBusy) return
    if (confirm && confirm.kind === 'purge-one' && confirm.name === item.name) {
      doPurgeOne(item)
      return
    }
    setConfirm({ kind: 'purge-one', name: item.name })
    setStatus({ tone: 'info', text: `再点一次确认永久删除隔离区条目 ${item.name}（${fmtSize(item.size)}）。` })
  }

  const onEmptyTrashClick = () => {
    if (anyBusy) return
    const data = trash.data
    if (!data || data.totalItems <= 0) return
    if (confirm && confirm.kind === 'empty') {
      doPurgeAll()
      return
    }
    setConfirm({ kind: 'empty' })
    setStatus({ tone: 'info', text: '再点一次「确认清空隔离区」执行永久删除（不可恢复）。' })
  }

  // 4 秒后不仅隐藏提示：把 confirm 本身清成 null，并把确认提示文案一起收掉。
  React.useEffect(() => {
    if (!confirm) return
    const timer = setTimeout(() => {
      setConfirm(null)
      setStatus((prev) => (prev && /再点一次/.test(prev.text) ? null : prev))
    }, 4000)
    return () => clearTimeout(timer)
  }, [confirm])

  React.useEffect(() => {
    refreshAll()
    let scheduleTicker = null
    // 只在真实浏览器（存在 setInterval）里定时读只读调度快照；测试 VM / 极简环境跳过。
    if (typeof setInterval === 'function') {
      scheduleTicker = setInterval(() => { loadSchedule() }, 15_000)
      scheduleTicker?.unref?.()
    }
    return () => {
      if (scheduleTicker !== null) clearInterval(scheduleTicker)
      const current = seq.current
      for (const key of Object.keys(current)) current[key] += 1
    }
  }, [])

  const toggleCandidate = (item, checked) => {
    if (anyBusy || busyRef.current) return
    dismissConfirm()
    setPicked((prev) => {
      const next = { ...prev }
      if (checked) next[item.id] = true
      else delete next[item.id]
      return next
    })
  }

  const preview = () => {
    if (anyBusy || busyRef.current) return
    dismissConfirm()
    doClean('preview')
  }

  const refreshCands = () => {
    if (anyBusy || busyRef.current) return
    dismissConfirm()
    loadCands()
  }

  const refreshStats = () => {
    if (anyBusy || busyRef.current) return
    dismissConfirm()
    refreshAfterAction()
  }

  const toggleShowAllCands = () => {
    if (anyBusy || busyRef.current) return
    dismissConfirm()
    setShowAllCands((v) => !v)
  }

  const changeCandSort = (sort) => {
    if (anyBusy || sort === candSort || !CAND_SORT_OPTIONS.some(([value]) => value === sort)) return
    dismissConfirm()
    loadCands(sort, true)
  }

  const toggleShowAllTrash = () => {
    dismissConfirm()
    setShowAllTrash((v) => !v)
  }

  const applyObserveMode = () => {
    if (anyBusy || busyRef.current) return
    updateForm({ enabled: true, dryRun: true })
    setStatus({ tone: 'warn', text: '已填入“总开关开 + dryRun”，尚未保存；点保存后才会生效。' })
  }

  const resultActionLabel = (action) => {
    if (action === 'skip') return '跳过'
    if (action === 'defer') return '延后'
    if (action === 'delete') {
      if (resultMeta.preview) return resultMeta.trashDays > 0 ? '计划移入隔离区' : '计划删除（永久释放空间）'
      return resultMeta.trashDays > 0 ? '已移入隔离区' : '已永久删除'
    }
    return String(action || '—')
  }

  const dirty = !!(form && savedForm && JSON.stringify(form) !== JSON.stringify(savedForm))
  const formLocked = busy === 'save'

  return {
    state, form, savedForm, status, fieldErrors, busy, confirm, logs, details, reasons, resultMeta, summary,
    picked, showAllTrash, showAllCands, candSort, trash, stats, history, cands, formEpoch, insights,
    dirty, anyBusy, savedTrashDays, selectedIds, confirmRun, confirmDelete, confirmEmpty, formLocked,
    refreshAll, loadTrash, loadStats, loadHistory, loadCands, loadInsights, loadSchedule, refreshAfterAction,
    updateForm, discardChanges, save, doClean, doDelete, doRestore, doPurgeOne, doPurgeAll, doNotifyTest, doFix,
    onRunClick, onDeleteClick, onRestoreClick, onPurgeOneClick, onEmptyTrashClick,
    dismissConfirm, toggleCandidate, toggleShowAllCands, toggleShowAllTrash, changeCandSort,
    preview, refreshCands, refreshStats, applyObserveMode, resultActionLabel,
    updateWorkspaceRule, removeWorkspaceRule,
  }
}

// ---- client-src/views.js ----
// 纯展示视图：状态、请求与确认逻辑全部来自 controller；这里只组合卡片与文案。
function RetryCallout({ message, onRetry, retryLabel, disabled }) {
  return h(Callout, { tone: 'error', role: 'alert' },
    h('div', null, message),
    onRetry ? h('div', { className: 'aac-callout__actions' },
      h(Button, { tone: 'ghost', disabled, onClick: onRetry }, retryLabel || '重试')) : null)
}

function LoadingScreen({ appearance }) {
  return h('div', { className: 'aac-panel aac-panel--standalone', 'data-appearance': appearance.mode, 'data-color-mode': appearance.resolved },
    h('style', null, STYLE),
    h('div', { className: 'aac-card aac-loading', role: 'status', 'aria-live': 'polite' },
      h(Spinner),
      h('span', null, '正在读取配置…')))
}

function LoadErrorScreen({ message, onRetry, appearance }) {
  return h('div', { className: 'aac-panel aac-panel--standalone', 'data-appearance': appearance.mode, 'data-color-mode': appearance.resolved },
    h('style', null, STYLE),
    h('div', { className: 'aac-card' },
      h(Callout, { tone: 'error', role: 'alert' }, message),
      h('div', { className: 'aac-actions' },
        h(Button, { tone: 'ghost', onClick: onRetry }, '重试读取'))))
}

const APPEARANCE_OPTIONS = [
  { value: 'system', label: '跟随系统', icon: 'system', title: '跟随系统外观' },
  { value: 'light', label: '白天', icon: 'sun', title: '白天模式（浅色）' },
  { value: 'dark', label: '夜晚', icon: 'moon', title: '夜晚模式（深色）' },
]

function AppearanceSwitcher({ appearance }) {
  const resolvedLabel = appearance.resolved === 'dark' ? '深色' : '浅色'
  const hint = appearance.mode === 'system'
    ? `跟随系统 · 当前${resolvedLabel}`
    : appearance.mode === 'light' ? '白天模式' : '夜晚模式'
  return h('div', { className: 'aac-appearance' },
    h('div', { className: 'aac-appearance__head' },
      h('span', { className: 'aac-appearance__caption' }, '外观'),
      h('span', { className: 'aac-appearance__hint', 'aria-live': 'polite' }, hint)),
    h('div', { className: 'aac-appearance__options', role: 'group', 'aria-label': '外观主题' },
      APPEARANCE_OPTIONS.map((option) => {
        const active = appearance.mode === option.value
        return h('button', {
          key: option.value,
          type: 'button',
          className: 'aac-appearance__btn' + (active ? ' is-active' : ''),
          'aria-pressed': active,
          title: option.value === 'system' ? `${option.title}（当前为${resolvedLabel}）` : option.title,
          onClick: () => appearance.setMode(option.value),
        }, h(Icon, { name: option.icon }), h('span', null, option.label))
      })))
}

// 调度状态可见但不夸大：只展示服务端真实给出的下次运行时间/运行态，旧后端无该字段时不显示。
function SchedulePill({ ctrl }) {
  const view = formatScheduleStatus(ctrl.state.schedule)
  if (!view) return null
  return h('span', {
    className: 'aac-schedule',
    title: view.title,
  }, h(Pill, { tone: view.tone, icon: 'clock' }, view.label))
}

function Hero({ ctrl, appearance }) {
  const cfg = ctrl.state.config || {}
  const enabled = cfg.enabled === true
  const dryRun = cfg.dryRun === true
  const restoreHours = Number(cfg.restoreProtectHours) || 0
  const home = ctrl.state.home || '(未知)'
  return h('header', { className: 'aac-hero' },
    h('div', { className: 'aac-hero__main' },
      h('div', { className: 'aac-hero__mark', 'aria-hidden': 'true' }, h(Icon, { name: 'archive' })),
      h('div', { className: 'aac-hero__copy' },
        h('div', { className: 'aac-eyebrow' }, 'AUTO ARCHIVE CLEANER'),
        h('h1', { className: 'aac-hero__title' }, '自动归档清理'),
        h('p', { className: 'aac-hero__subtitle' }, '按已保存配置定时检查已归档会话，保留宽限期与恢复保护，清理前先预览。'))),
    h('div', { className: 'aac-hero__meta' },
      h(AppearanceSwitcher, { appearance }),
      h('div', { className: 'aac-pill-row' },
        h(SchedulePill, { ctrl }),
        h(Pill, {
          tone: enabled ? 'success' : 'neutral',
          dot: true,
        }, enabled ? '已启用' : '已暂停'),
        h(Pill, {
          tone: dryRun ? 'accent' : 'neutral',
          icon: dryRun ? 'shield' : 'info',
        }, dryRun ? 'dryRun 开启' : 'dryRun 关闭'),
        h(Pill, {
          tone: restoreHours > 0 ? 'success' : 'neutral',
          icon: 'shield',
        }, restoreHours > 0 ? `恢复保护 ${restoreHours} 小时` : '恢复保护关闭')),
      h('div', { className: 'aac-path', title: home },
        h('span', { className: 'aac-path__label' }, '数据目录：'),
        h('code', { className: 'aac-path__value' }, home))))
}

function StatsStrip({ ctrl }) {
  const stats = ctrl.stats
  const data = stats.data
  const loadingNoData = stats.loading && !data
  const metrics = data ? [
    { label: '会话总数', value: String(Number(data.sessions) || 0), unit: '个', hint: '当前工作区全部会话', tone: 'ocean' },
    { label: '已归档', value: String(Number(data.archived) || 0), unit: '个', hint: '已进入归档区', tone: 'violet' },
    { label: '占用空间', value: fmtSize(data.totalBytes), hint: '全部会话占用约', tone: 'amber' },
    { label: '隔离区', value: String(Number(data.trashItems) || 0), unit: '个', hint: fmtSize(data.trashBytes), tone: 'rose' },
  ] : [
    { label: '会话总数', value: '—', unit: loadingNoData ? '' : '个', tone: 'ocean' },
    { label: '已归档', value: '—', unit: loadingNoData ? '' : '个', tone: 'violet' },
    { label: '占用空间', value: '—', tone: 'amber' },
    { label: '隔离区', value: '—', unit: loadingNoData ? '' : '个', tone: 'rose' },
  ]
  return h('section', { className: 'aac-stats', 'aria-label': '会话概况指标', 'aria-busy': stats.loading ? 'true' : undefined },
    h('div', { className: 'aac-stats__grid' },
      metrics.map((metric) => h(StatBlock, {
        key: metric.label,
        label: metric.label,
        value: metric.value,
        unit: metric.unit,
        hint: metric.hint,
        loading: loadingNoData,
        tone: metric.tone,
      }))),
    loadingNoData ? h('div', { className: 'aac-stats__notice', role: 'status' },
      h(Spinner), h('span', { className: 'aac-hint' }, '正在读取当前概况…')) : null,
    stats.loading && data ? h('div', { className: 'aac-stats__notice', role: 'status' },
      h(Spinner), h('span', { className: 'aac-hint' }, '刷新中…')) : null,
    stats.error ? h(RetryCallout, {
      message: `读取概况失败：${stats.error}`,
      onRetry: () => { ctrl.dismissConfirm(); ctrl.loadStats() },
      retryLabel: '重试读取概况',
      disabled: ctrl.anyBusy,
    }) : null)
}

// 数字输入草稿分类：只有完整且有限的数字写法才写回表单。
// "0."、"1."、""、"-"、"." 等仍是可继续输入的中间态，保留在草稿里，不触发数值归一化。
const NUMBER_COMPLETE_RE = /^-?(?:\d+|\d*\.\d+)(?:[eE][+-]?\d+)?$/
function classifyNumberDraft(text) {
  const s = String(text == null ? '' : text).trim()
  if (s === '' || s === '-' || s === '+' || s === '.' || s === '-.' || s === '+.') {
    return { kind: 'partial', text: s }
  }
  if (NUMBER_COMPLETE_RE.test(s)) {
    const value = Number(s)
    if (Number.isFinite(value)) return { kind: 'number', value, text: s }
    return { kind: 'invalid', text: s }
  }
  if (/^-?\d+\.$/.test(s) || /[eE][+-]?$/.test(s)) return { kind: 'partial', text: s }
  return { kind: 'invalid', text: s }
}

function NumberField({ ctrl, fieldKey, label, hint }) {
  const limit = LIMITS[fieldKey] || [0, Infinity]
  const integer = limit[2] === true
  const value = ctrl.form[fieldKey]
  const shown = value === undefined || value === null ? '' : String(value)
  const [draft, setDraft] = React.useState(shown)
  // 外部改动（步进、放弃修改、服务端回填、保存归一化）后同步草稿；
  // formEpoch 在外部整体替换表单时递增，即使数值没变（例如草稿是 "5." 时丢弃修改）也会重置草稿。
  // 编辑中的中间态不会改表单，所以不会被此 effect 覆盖。
  React.useEffect(() => { setDraft(shown) }, [shown, ctrl.formEpoch])
  const adjust = (delta) => {
    ctrl.updateForm((prev) => {
      const cur = typeof prev[fieldKey] === 'number' && Number.isFinite(prev[fieldKey]) ? prev[fieldKey] : 0
      return { ...prev, [fieldKey]: cur + delta }
    })
  }
  const onChange = (e) => {
    const text = e.target.value
    setDraft(text)
    const parsed = classifyNumberDraft(text)
    if (parsed.kind === 'number') ctrl.updateForm({ [fieldKey]: parsed.value })
  }
  const onBlur = () => {
    const parsed = classifyNumberDraft(draft)
    if (parsed.kind === 'number') {
      if (value !== parsed.value) ctrl.updateForm({ [fieldKey]: parsed.value })
      setDraft(String(parsed.value))
    } else if (/^-?\d+\.$/.test(draft.trim())) {
      // "2." 输入到一半时保留尾点；失焦时按完整数字归一化为 "2"。
      const loose = Number(draft.trim())
      if (value !== loose) ctrl.updateForm({ [fieldKey]: loose })
      setDraft(String(loose))
    } else if (parsed.kind === 'partial') {
      // 空、负号、小数点等未完成输入：失焦后恢复为最近一次已提交的值。
      setDraft(shown)
    } else {
      // 明显非法的文本交给表单校验报错（整数字段/范围/有限数字语义与之前一致）。
      ctrl.updateForm({ [fieldKey]: parsed.text })
      setDraft(parsed.text)
    }
  }
  return h('div', { className: 'aac-field aac-number', key: fieldKey },
    h('span', { className: 'aac-field__label' }, label),
    h('div', { className: 'aac-number__control' },
      h('button', {
        className: 'aac-step', type: 'button', 'aria-label': `${label} 减少`,
        disabled: ctrl.formLocked, onClick: () => adjust(-1),
      }, '−'),
      h('input', {
        className: 'aac-input aac-number__input', type: 'text',
        inputMode: integer ? 'numeric' : 'decimal', autoComplete: 'off',
        'aria-label': label, disabled: ctrl.formLocked,
        value: draft,
        onChange,
        onBlur,
      }),
      h('button', {
        className: 'aac-step', type: 'button', 'aria-label': `${label} 增加`,
        disabled: ctrl.formLocked, onClick: () => adjust(1),
      }, '+')),
    hint ? h('div', { className: 'aac-field__hint' }, hint) : null)
}

function ToggleField({ ctrl, fieldKey, label, tone }) {
  const on = ctrl.form[fieldKey] === true
  return h('div', { className: 'aac-toggle' },
    h('div', { className: 'aac-toggle__text' },
      h('span', { className: 'aac-field__label' }, label)),
    h('div', { className: 'aac-toggle__control' },
      h('input', {
        type: 'checkbox',
        role: 'switch',
        'aria-checked': on,
        'aria-label': label,
        className: 'aac-switch' + (tone ? ' aac-switch--' + tone : ''),
        checked: on,
        disabled: ctrl.formLocked,
        onChange: (e) => ctrl.updateForm({ [fieldKey]: e.target.checked }),
      }),
      h('span', { className: 'aac-switch-state' + (on ? ' is-on' : ''), 'aria-hidden': 'true' }, on ? '开' : '关')))
}

function RuleGroup({ ctrl, group }) {
  const tones = ['ocean', 'violet', 'emerald', 'rose']
  return h('div', { className: 'aac-rule-group', 'data-tone': tones[Number(group.step) - 1] || 'ocean' },
    h('div', { className: 'aac-rule-group__head' },
      h('div', { className: 'aac-kicker' }, 'RULE ' + group.step),
      h('h3', { className: 'aac-rule-group__title' }, group.title),
      h('p', { className: 'aac-rule-group__desc' }, group.description)),
    group.switches.length > 0 ? h('div', { className: 'aac-switch-list' },
      group.switches.map((key) => {
        const def = SWITCH_DEFS[key]
        return h(ToggleField, { key, ctrl, fieldKey: key, label: def.label, tone: def.tone })
      })) : null,
    group.numbers.length > 0 ? h('div', { className: 'aac-numbers' },
      group.numbers.map((key) => {
        const def = NUMBER_DEFS[key]
        return h(NumberField, { key, ctrl, fieldKey: key, label: def.label, hint: def.hint })
      })) : null,
    group.note ? h('div', { className: 'aac-note' }, group.note) : null)
}

function RulesCard({ ctrl }) {
  const state = ctrl.state
  return h(Card, { className: 'aac-rules', tone: 'ocean' },
    h(SectionHeader, {
      eyebrow: 'CLEANUP RULES',
      title: '清理规则',
      description: '所有字段都按原校验规则处理；有错误时不会发出保存请求，也不会静默改写数值。',
    }),
    state.error ? h(RetryCallout, {
      message: `读取配置失败：${state.error}`,
      onRetry: () => ctrl.refreshAll(),
      retryLabel: '重试读取',
      disabled: ctrl.anyBusy,
    }) : null,
    state.configErrors.length > 0 ? h(Callout, { tone: 'warn', role: 'alert' },
      h('div', { className: 'aac-callout__title' }, '配置里的保护项有错误，自动清理会失败关闭：'),
      ...state.configErrors.map((err, index) => h('div', { key: index }, '• ' + err))) : null,
    h('div', { className: 'aac-rule-grid' },
      RULE_GROUPS.map((group) => h(RuleGroup, { key: group.id, ctrl, group }))))
}

// 工作区级规则的输入定义（仅展示用；校验/归一化在 form-model.js 的 normalizeWorkspaceRules）。
const WORKSPACE_RULE_INPUTS = [
  { key: 'graceHours', label: '归档宽限期（小时）', integer: false },
  { key: 'idleDays', label: '闲置天数', integer: false },
  { key: 'autoArchiveDays', label: '自动归档天数', integer: true },
  { key: 'keepRecent', label: '保留最近会话数', integer: true },
  { key: 'maxTotalMB', label: '会话总量上限（MB）', integer: false },
]

function workspaceRuleName(ws, fallbackPath) {
  const path = ws && typeof ws.path === 'string' ? ws.path : String(fallbackPath || '')
  const title = ws && typeof ws.title === 'string' && ws.title.trim() ? ws.title.trim() : ''
  return { path, title: title || path }
}

// 单行工作区规则：所有输入值都来自 ctrl.form.workspaceRules 里的文本草稿，组件自身不保存输入副本，
// 因此父级任何状态变化触发的重渲染都不会重置正在输入的内容。
function WorkspaceRuleRow({ ctrl, ws, rule, locked }) {
  const name = workspaceRuleName(ws, rule && rule.path)
  const path = name.path
  const never = !!(rule && rule.never === true)
  const active = !!rule
  return h('div', { className: 'aac-ws-rule' + (active ? ' is-set' : '') },
    h('div', { className: 'aac-ws-rule__head' },
      h('div', { className: 'aac-ws-rule__copy' },
        h('div', { className: 'aac-ws-rule__title', title: name.title }, name.title),
        h('div', { className: 'aac-ws-rule__path', title: path }, path),
        ws
          ? h('div', { className: 'aac-ws-rule__meta' },
              `会话 ${Number(ws.sessions) || 0} 个 · 占用 ${fmtSize(ws.bytes)} · 可清理估算 ${fmtSize(ws.cleanableBytes)}`)
          : h('div', { className: 'aac-ws-rule__meta' }, '当前工作区列表里没有它，但已保存的规则仍会显示并随配置一起保存。')),
      h('label', { className: 'aac-ws-rule__switch' },
        h('input', {
          type: 'checkbox',
          role: 'switch',
          className: 'aac-switch',
          'aria-checked': never,
          'aria-label': `${name.title}：永不自动清理`,
          checked: never,
          disabled: locked,
          onChange: (event) => ctrl.updateWorkspaceRule(path, { never: event.target.checked }),
        }),
        h('span', { className: 'aac-ws-rule__switch-label' + (never ? ' is-on' : '') }, '永不自动清理'))),
    h('div', { className: 'aac-ws-rule__grid' },
      WORKSPACE_RULE_INPUTS.map((def) => {
        const text = rule && rule[def.key] != null ? String(rule[def.key]) : ''
        return h('label', { className: 'aac-ws-rule__field', key: def.key },
          h('span', { className: 'aac-ws-rule__field-label' }, def.label),
          h('input', {
            type: 'text',
            inputMode: def.integer ? 'numeric' : 'decimal',
            autoComplete: 'off',
            spellCheck: false,
            className: 'aac-input aac-ws-rule__input',
            placeholder: '继承全局',
            'aria-label': `${name.title}：${def.label}`,
            disabled: locked,
            value: text,
            onChange: (event) => ctrl.updateWorkspaceRule(path, { [def.key]: event.target.value }),
          }))
      })),
    active
      ? h('div', { className: 'aac-ws-rule__foot' },
          h('span', { className: 'aac-hint' }, never ? '永不自动清理：仅禁止自动清理，手动删除仍可用。' : '留空的字段继承全局规则；全部留空且关闭开关即移除这条规则。'),
          h(Button, {
            tone: 'ghost',
            className: 'aac-ws-rule__remove',
            disabled: locked,
            'aria-label': `移除 ${name.title} 的工作区规则`,
            onClick: () => ctrl.removeWorkspaceRule(path),
          }, '移除规则'))
      : null)
}

function WorkspaceRulesCard({ ctrl }) {
  const ins = ctrl.insights || {}
  const draft = Array.isArray(ctrl.form.workspaceRules) ? ctrl.form.workspaceRules : []
  const draftByPath = {}
  for (const rule of draft) {
    if (rule && typeof rule.path === 'string' && rule.path) draftByPath[canonicalWorkspaceKey(rule.path)] = rule
  }
  // 工作区列表以最近一次成功的洞察为准；读取失败时仍保留上一次成功列表（错误在卡片内单独提示）。
  const insightsData = ins.data && ins.data.ok !== false ? ins.data : null
  const listed = []
  const listedPaths = {}
  if (insightsData && Array.isArray(insightsData.workspaces)) {
    for (const ws of insightsData.workspaces) {
      if (!ws || typeof ws.path !== 'string' || !ws.path || listedPaths[canonicalWorkspaceKey(ws.path)]) continue
      listedPaths[canonicalWorkspaceKey(ws.path)] = true
      listed.push(ws)
    }
  }
  const extraRules = draft.filter((rule) => rule && rule.path && !listedPaths[canonicalWorkspaceKey(rule.path)])
  const locked = ctrl.anyBusy || ctrl.formLocked
  return h(Card, { className: 'aac-workspace-rules', tone: 'violet' },
    h(SectionHeader, {
      eyebrow: 'WORKSPACE RULES',
      title: '工作区规则',
      description: '按工作区覆盖全局规则；数字留空即继承全局，保存时只提交有覆盖的工作区。',
    }),
    ins.error ? h(RetryCallout, {
      message: `读取工作区/洞察失败：${ins.error}。下方已保存的规则仍可编辑，其余卡片不受影响。`,
      onRetry: () => ctrl.loadInsights(),
      retryLabel: '重试读取洞察',
      disabled: locked,
    }) : null,
    insightWarnings(ins).length > 0 ? h(Callout, { tone: 'warn', role: 'status' },
      ...insightWarnings(ins).map((line, index) => h('div', { key: index }, '• ' + line))) : null,
    ins.loading && !insightsData ? h('p', { className: 'aac-hint', role: 'status' }, '正在读取工作区列表…') : null,
    ins.loading && insightsData ? h('p', { className: 'aac-hint' }, '正在刷新工作区列表…') : null,
    listed.length === 0 && extraRules.length === 0 && !ins.loading && !ins.error
      ? h(EmptyState, null, '还没有发现工作区；配置生效并扫描后这里会列出可设规则的工作区。')
      : null,
    listed.length > 0
      ? h('div', { className: 'aac-ws-rule-list' },
          listed.map((ws) => h(WorkspaceRuleRow, {
            key: ws.path, ctrl, ws, rule: draftByPath[canonicalWorkspaceKey(ws.path)] || null, locked,
          })))
      : null,
    extraRules.length > 0
      ? h('div', { className: 'aac-ws-rule-group' },
          h('div', { className: 'aac-ws-rule-group__title' }, '已配置、但不在当前工作区列表中的规则'),
          h('div', { className: 'aac-ws-rule-list' },
            extraRules.map((rule) => h(WorkspaceRuleRow, {
              key: rule.path, ctrl, ws: null, rule, locked,
            }))))
      : null,
    h('div', { className: 'aac-ws-rule-actions' },
      h(Button, {
        tone: 'primary',
        disabled: locked || !ctrl.dirty,
        onClick: () => ctrl.save(),
      }, ctrl.busy === 'save' ? '保存中…' : '保存工作区规则'),
      h('span', { className: 'aac-hint' }, ctrl.dirty
        ? '工作区规则与全局配置一起保存；没有覆盖的工作区不会写入。'
        : '切换「永不自动清理」或填写任一数字即可为工作区建立覆盖；「永不自动清理」只禁止自动清理，手动删除仍可用。')))
}

function ProtectionCard({ ctrl }) {
  const form = ctrl.form
  const areas = [
    {
      key: 'protectIds',
      label: '白名单 · 会话 ID（正则，始终按正则处理；一行一个，命中就不会被自动清理）',
      ariaLabel: '白名单 · 会话 ID（正则）',
    },
    {
      key: 'protectTitles',
      label: '白名单 · 工作区标题（正则，一行一个，命中就不会被自动清理）',
      ariaLabel: '白名单 · 工作区标题（正则）',
    },
    {
      key: 'protectWorkspaces',
      label: '白名单 · 工作区路径（一行一个；按字面量、不区分大小写，统一斜杠与末尾分隔符）',
      ariaLabel: '白名单 · 工作区路径（字面量）',
    },
  ]
  const includeIds = SWITCH_DEFS.notifyWebhookIncludeIds
  return h(Card, { className: 'aac-protection', tone: 'emerald' },
    h(SectionHeader, {
      eyebrow: 'GUARDRAILS',
      title: '保护名单与 Webhook',
      description: '命中白名单的会话不会被自动清理；每个正则单独一行。Webhook 留空即关闭摘要通知。',
    }),
    ...areas.map((area) => h('div', { className: 'aac-field', key: area.key },
      h('span', { className: 'aac-field__label' }, area.label),
      h('textarea', {
        className: 'aac-textarea',
        value: form[area.key] || '',
        'aria-label': area.ariaLabel,
        disabled: ctrl.formLocked,
        onChange: (e) => ctrl.updateForm({ [area.key]: e.target.value }),
      }))),
    h('div', { className: 'aac-field' },
      h('span', { className: 'aac-field__label' }, 'Webhook（可选：每轮有删除就 POST 一段 JSON 摘要，留空关闭）'),
      h('input', {
        className: 'aac-input',
        placeholder: 'https://example.com/hook',
        value: form.notifyWebhook || '',
        'aria-label': 'Webhook 地址',
        disabled: ctrl.formLocked,
        onChange: (e) => ctrl.updateForm({ notifyWebhook: e.target.value }),
      })),
    h('div', { className: 'aac-switch-list' },
      h(ToggleField, {
        ctrl,
        fieldKey: includeIds.key,
        label: includeIds.label,
        tone: includeIds.tone,
      })))
}

function OperationsCard({ ctrl }) {
  const status = ctrl.status
  return h(Card, { className: 'aac-operations', tone: 'amber' },
    h(SectionHeader, {
      eyebrow: 'ACTIONS',
      title: '保存与执行',
      description: '预览、清理和测试通知使用已保存配置；保存后会在有限次数内轮询，确认服务端是否已经读到新配置。',
    }),
    // 常驻的 status live region：节点始终挂载，只更新文本，保证读屏器能播报后续状态变化。
    h('div', {
      className: 'aac-status-region',
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'true',
    }, status ? h(Callout, {
      tone: status.tone || 'info',
      className: 'aac-status',
    }, status.text) : null),
    ctrl.fieldErrors.length > 0 ? h(Callout, { tone: 'error', role: 'alert' },
      h('div', { className: 'aac-callout__title' }, '请修正以下字段错误后再保存：'),
      ...ctrl.fieldErrors.map((err, index) => h('div', { key: index }, '• ' + err))) : null,
    h('div', { className: 'aac-action-group' },
      h('div', { className: 'aac-action-group__head' },
        h('span', { className: 'aac-kicker' }, 'CONFIG'),
        h('h3', { className: 'aac-action-group__title' }, '保存修改')),
      h('div', { className: 'aac-actions' },
        h(Button, {
          tone: 'primary', disabled: ctrl.anyBusy || !ctrl.dirty, onClick: ctrl.save,
        }, ctrl.busy === 'save' ? '保存中…' : '保存'),
        h(Button, {
          tone: 'ghost', disabled: ctrl.anyBusy || !ctrl.dirty, onClick: ctrl.discardChanges,
        }, '放弃修改'),
        h(Button, {
          tone: 'secondary', disabled: ctrl.anyBusy, onClick: ctrl.applyObserveMode,
        }, '只观察模式')),
      ctrl.dirty ? h('div', { className: 'aac-dirty-note' },
        h(Icon, { name: 'alert' }),
        h('span', null, '有未保存的修改：预览/执行按已保存配置，不包含未保存修改')) : null),
    h('div', { className: 'aac-action-group' },
      h('div', { className: 'aac-action-group__head' },
        h('span', { className: 'aac-kicker' }, 'RUN'),
        h('h3', { className: 'aac-action-group__title' }, '预览与处理')),
      h('div', { className: 'aac-actions' },
        h(Button, {
          tone: 'secondary', disabled: ctrl.anyBusy, onClick: ctrl.preview,
        }, ctrl.busy === 'preview' ? '预览中…' : '预览一次'),
        h(Button, {
          tone: ctrl.confirmRun ? 'danger-strong' : 'warning',
          disabled: ctrl.anyBusy,
          onClick: ctrl.onRunClick,
        }, ctrl.busy === 'run' ? '清理中…' : ctrl.confirmRun ? '确认清理' : '立即清理'),
        h(Button, {
          tone: 'ghost', disabled: ctrl.anyBusy, onClick: ctrl.doNotifyTest,
        }, ctrl.busy === 'notify' ? '发送中…' : '测试通知')),
      h('div', { className: 'aac-notes' },
        h('p', { className: 'aac-hint' }, '「预览一次」按已保存配置且永远不删，不包含未保存修改。'),
        h('p', { className: 'aac-hint' }, '「立即清理」按已保存配置执行：忽略 dryRun 与执行窗口，但仍遵守白名单、宽限期、keepRecent、恢复保护期、活跃/当前会话保护及单轮上限。'),
        h('p', { className: 'aac-hint' }, '「移入隔离区」暂不释放空间，隔离区过期或手动清空后不可恢复；「永久删除」立即释放空间。只有隔离区保留天数为 0 或手动永久删除时才立即删除。'),
        h('p', { className: 'aac-hint' }, '「测试通知」使用已保存的 Webhook 配置，不包含未保存修改。'))),
    ctrl.logs.length > 0 ? h('div', { className: 'aac-log' },
      h('div', { className: 'aac-log__label' }, '执行日志'),
      h('pre', { className: 'aac-log__pre' }, ctrl.logs.join('\n'))) : null,
    ctrl.details.length > 0 ? h('div', { className: 'aac-details' },
      ...ctrl.details.map((d, i) => h('div', {
        className: 'aac-detail-row',
        key: String(d.id) + '-' + i,
      }, `${ctrl.resultActionLabel(d.action)} · ${d.id || '—'} · ${d.workspace || '—'}${d.size !== undefined ? ' · ' + fmtSize(d.size) : ''} · ${d.reason || '—'}`))) : null)
}

// 清理结果文案统一由 toTrash 决定：移入隔离区只占用空间，永久删除才释放空间。
// 旧历史记录缺少 toTrash 时保持中性，不把无法确认的模式说成永久删除。
function describeCleanOutcome(item) {
  const n = Number(item && item.deleted) || 0
  const size = fmtSize(item && item.bytes)
  const manual = item && item.kind === 'manual'
  if (item && item.toTrash === true) return `移入隔离区 ${n} 个 · 占用 ${size}`
  if (item && item.toTrash === false) {
    return manual ? `已永久删除 ${n} 个 · 释放 ${size}` : `已删除 ${n} 个 · 释放 ${size}`
  }
  return `处理 ${n} 个 · 涉及空间 ${size}`
}

function ResultCard({ ctrl }) {
  const summary = ctrl.summary
  const reasonItems = summary ? reasonEntries(summary.reasons) : []
  return h(Card, { className: 'aac-result', tone: 'teal' },
    h(SectionHeader, { eyebrow: 'LAST RUN', title: '上一轮结果' }),
    summary ? h('div', { className: 'aac-result__body' },
      h('div', { className: 'aac-result-meta' },
        h(Icon, { name: 'clock' }),
        h('span', null, fmtWhen(summary.at) || '—')),
      h('p', { className: 'aac-result-outcome' }, describeCleanOutcome(summary)),
      h('div', { className: 'aac-result-grid aac-result-grid--single' },
        h(StatBlock, { label: '宽限期内', value: String(Number(summary.inGrace) || 0), unit: '个' })),
      summary.inGrace > 0 ? h('p', { className: 'aac-hint' },
        `宽限期内 ${summary.inGrace} 个${summary.nextDueAt ? ` · 最早 ${fmtWhen(summary.nextDueAt)} 到期` : ''}（宽限期是安全机制，立即清理不会绕过）`) : null,
      reasonItems.length > 0 ? h('div', { className: 'aac-tag-row' },
        ...reasonItems.map((entry) => h(Tag, { key: entry.key, tone: 'accent' }, `${entry.label} ${entry.count} 个`))) : null,
      summary.reasons && describeReasons(summary.reasons) ? h('p', { className: 'aac-hint' },
        '跳过/未处理：' + describeReasons(summary.reasons)) : null) : h(EmptyState, null, '还没有清理结果。'))
}

function OverviewCard({ ctrl }) {
  const statsData = ctrl.stats.data
  return h(Card, { className: 'aac-overview', tone: 'sky' },
    h(SectionHeader, {
      eyebrow: 'OVERVIEW',
      title: '当前概况',
      actions: h(Button, {
        tone: 'ghost', disabled: ctrl.anyBusy || ctrl.stats.loading, onClick: ctrl.refreshStats,
      }, ctrl.stats.loading ? '刷新中…' : '刷新概况'),
    }),
    !statsData && ctrl.stats.loading ? h('p', { className: 'aac-hint' }, '正在读取当前概况…') : null,
    statsData ? h('div', { className: 'aac-list' },
      h('div', { className: 'aac-list-row' },
        `会话 ${Number(statsData.sessions) || 0} 个 · 已归档 ${Number(statsData.archived) || 0} 个 · 占用约 ${fmtSize(statsData.totalBytes)}`),
      h('div', { className: 'aac-list-row' },
        `最早 ${statsData.oldest ? fmtWhen(statsData.oldest) : '—'} · 最近 ${statsData.newest ? fmtWhen(statsData.newest) : '—'}`),
      h('div', { className: 'aac-list-row' },
        `磁盘剩余 ${statsData.freeBytes == null ? '未知' : fmtSize(statsData.freeBytes)} · 隔离区 ${Number(statsData.trashItems) || 0} 个 / ${fmtSize(statsData.trashBytes)}`),
      Number(statsData.invalidTrashItems) > 0 ? h(Callout, { tone: 'warn' },
        `其中损坏的隔离区条目 ${Number(statsData.invalidTrashItems)} 个（不可恢复，可永久删除）。`) : null) : null,
    !statsData && !ctrl.stats.loading && !ctrl.stats.error ? h(EmptyState, null, '暂无概况数据。') : null)
}

function insightNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

// 洞察卡片的告警行：warnings 与 scanErrors 合并去重；没有时返回空数组。
function insightWarnings(ins) {
  const lines = []
  const push = (value) => {
    const text = typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim()
    if (text && lines.indexOf(text) === -1) lines.push(text)
  }
  if (ins && Array.isArray(ins.scanErrors)) for (const line of ins.scanErrors) push(line)
  if (ins && Array.isArray(ins.warnings)) for (const line of ins.warnings) push(line)
  return lines
}

function ForecastItemRow({ item }) {
  const rawReason = item && item.reason != null ? String(item.reason) : ''
  const providedLabel = item && item.label != null ? String(item.label).trim() : ''
  const reason = providedLabel || (rawReason ? (REASON_LABELS[rawReason] || rawReason) : '—')
  const workspaceText = item && item.workspace != null ? String(item.workspace).trim() : ''
  const id = item && item.id != null ? String(item.id) : ''
  const where = workspaceText || (id ? id.slice(0, 8) : '—')
  const whereTitle = item && item.workspacePath ? String(item.workspacePath) : (workspaceText || id)
  return h('div', { className: 'aac-forecast__item' },
    h('span', { className: 'aac-forecast__reason' }, reason),
    h('span', { className: 'aac-forecast__where', title: whereTitle }, where),
    h('span', { className: 'aac-forecast__size' }, fmtSize(insightNumber(item && item.size))))
}

// 未来 7 天清理预测：总量只做保守估算展示，不参与任何实际清理判断。
function ForecastCard({ ctrl }) {
  const ins = ctrl.insights || {}
  const [openKey, setOpenKey] = React.useState(null)
  // 出错/blocked 时不显示旧的预测结果，避免把过期估算当成当前预测；其他卡片各自读自己的状态，不受影响。
  const data = ins.error ? null : (ins.data && ins.data.ok !== false ? ins.data : null)
  const forecast = data && Array.isArray(data.forecast)
    ? data.forecast.filter((day) => day && typeof day === 'object')
    : []
  const dayMetrics = forecast.map((day, index) => {
    const bytes = Math.max(0, insightNumber(day.bytes))
    const count = Math.max(0, insightNumber(day.count))
    const items = Array.isArray(day.items) ? day.items.filter((item) => item && typeof item === 'object') : []
    return {
      key: `${day.date || day.label || 'day'}-${index}`,
      label: String(day.label || day.date || '—'),
      date: String(day.date || ''),
      count, bytes, items,
    }
  })
  const totalCount = dayMetrics.reduce((sum, day) => sum + day.count, 0)
  const totalBytes = dayMetrics.reduce((sum, day) => sum + day.bytes, 0)
  const maxBytes = dayMetrics.reduce((max, day) => Math.max(max, day.bytes), 0)
  const warnings = insightWarnings(ins)
  const generated = data && Number.isFinite(Number(data.generatedAt)) ? fmtWhen(Number(data.generatedAt)) : ''
  return h(Card, { className: 'aac-forecast', tone: 'amber' },
    h(SectionHeader, {
      eyebrow: 'FORECAST',
      title: '未来 7 天清理预测',
      description: '按当前规则估算，不含未来新写入/执行窗口/单轮上限',
      actions: generated ? h('span', { className: 'aac-hint' }, `生成于 ${generated}`) : null,
    }),
    ins.error ? h(RetryCallout, {
      message: `读取清理预测失败：${ins.error}`,
      onRetry: () => ctrl.loadInsights(),
      retryLabel: '重试读取洞察',
      disabled: !!ctrl.anyBusy,
    }) : null,
    !ins.error && warnings.length > 0 ? h(Callout, { tone: 'warn', role: 'status' },
      ...warnings.map((line, index) => h('div', { key: index }, '• ' + line))) : null,
    !ins.error && !data && ins.loading ? h('p', { className: 'aac-hint', role: 'status' }, '正在估算未来 7 天清理预测…') : null,
    !ins.error && data && ins.loading ? h('p', { className: 'aac-hint' }, '正在刷新清理预测…') : null,
    !ins.error && data
      ? (forecast.length === 0 || (totalCount === 0 && totalBytes === 0)
          ? h(EmptyState, null, '未来7天无到期会话')
          : h('div', { className: 'aac-forecast__days' },
              dayMetrics.map((day) => {
                const open = openKey === day.key && day.items.length > 0
                const interactive = day.items.length > 0
                const width = maxBytes > 0 ? Math.max(0, Math.min(100, (day.bytes / maxBytes) * 100)) : 0
                const toggle = () => setOpenKey((prev) => (prev === day.key ? null : day.key))
                const bar = [
                  h('span', { className: 'aac-forecast__day-head', key: 'head' },
                    h('span', { className: 'aac-forecast__label' }, day.label),
                    h('span', { className: 'aac-forecast__count' }, `${day.count} 个`),
                    h('span', { className: 'aac-forecast__bytes' }, fmtSize(day.bytes))),
                  h('span', { className: 'aac-forecast__track', key: 'track', 'aria-hidden': 'true' },
                    h('span', { className: 'aac-forecast__fill', style: { width: width.toFixed(1) + '%' } })),
                ]
                return h('div', {
                  className: 'aac-forecast__day' + (open ? ' is-open' : '') + (interactive ? ' is-clickable' : ' is-empty'),
                  key: day.key,
                },
                  interactive
                    ? h('button', {
                        type: 'button',
                        className: 'aac-forecast__day-btn',
                        'aria-expanded': open,
                        'aria-label': `${day.label}：${day.count} 个到期会话，共 ${fmtSize(day.bytes)}，${open ? '收起' : '展开'}明细`,
                        title: open ? '点击收起明细' : '点击查看明细',
                        onClick: toggle,
                      }, ...bar)
                    : h('div', { className: 'aac-forecast__day-btn' }, ...bar),
                  open
                    ? h('div', { className: 'aac-forecast__items' },
                        day.items.map((item, index) => h(ForecastItemRow, {
                          key: `${item.id || 'item'}-${index}`, item,
                        })))
                    : null)
              })))
      : null,
    !ins.error && !data && !ins.loading ? h(EmptyState, null, '暂无清理预测数据。') : null)
}

// 占用与趋势：总量、最近样本折线（纯内联 SVG，0/1 个样本都安全）与工作区占用排行。
function TrendCard({ ctrl }) {
  const ins = ctrl.insights || {}
  const raw = ins.data && ins.data.ok !== false ? ins.data : null
  const data = ins.error ? null : raw
  const totals = data && data.totals && typeof data.totals === 'object' ? data.totals : {}
  const totalBytes = Math.max(0, insightNumber(totals.bytes))
  const sessions = Math.max(0, insightNumber(totals.sessions))
  const archived = Math.max(0, insightNumber(totals.archived))
  const cleanableBytes = Math.max(0, insightNumber(totals.cleanableBytes))
  const workspaces = data && Array.isArray(data.workspaces)
    ? data.workspaces.filter((ws) => ws && typeof ws === 'object')
    : []
  const wsCount = data
    ? (Array.isArray(data.workspaces) ? data.workspaces.length : Math.max(0, insightNumber(totals.workspaces)))
    : 0
  const ranking = workspaces.map((ws, index) => {
    const name = workspaceRuleName(ws, ws.path)
    const bytes = Math.max(0, insightNumber(ws.bytes))
    return {
      key: `${name.path || 'ws'}-${index}`,
      title: name.title,
      path: name.path,
      bytes,
      sessions: Math.max(0, insightNumber(ws.sessions)),
      archived: Math.max(0, insightNumber(ws.archivedSessions)),
      cleanable: Math.max(0, insightNumber(ws.cleanableBytes)),
      pct: totalBytes > 0 ? Math.max(0, Math.min(100, (bytes / totalBytes) * 100)) : 0,
    }
  }).sort((a, b) => b.bytes - a.bytes)
  const samples = (data && Array.isArray(data.history) ? data.history : [])
    .filter((s) => s && typeof s === 'object' && Number.isFinite(Number(s.at)) && Number.isFinite(Number(s.totalBytes)))
    .slice(-24)
    .map((s) => ({ at: Number(s.at), day: s.day ? String(s.day) : '', bytes: Math.max(0, Number(s.totalBytes)) }))
  const maxSample = samples.reduce((max, s) => Math.max(max, s.bytes), 0)
  const plotW = 300
  const plotH = 80
  const yTop = 8
  const yBottom = 70
  const points = samples.map((s, index) => {
    const x = samples.length === 1 ? plotW / 2 : (index / (samples.length - 1)) * plotW
    const y = maxSample > 0 ? yBottom - (s.bytes / maxSample) * (yBottom - yTop) : yBottom
    return { x: Number(x.toFixed(2)), y: Number(y.toFixed(2)), bytes: s.bytes, at: s.at, day: s.day }
  })
  const latest = samples.length > 0 ? samples[samples.length - 1] : null
  const warnings = insightWarnings(ins)
  return h(Card, { className: 'aac-trend', tone: 'sky' },
    h(SectionHeader, {
      eyebrow: 'STORAGE & TREND',
      title: '占用与趋势',
      description: '总量、最近真实清理轮次的样本，以及各工作区占用排行与可清理估算。',
      actions: h(Button, {
        tone: 'ghost',
        disabled: !!ctrl.anyBusy || !!ins.loading,
        onClick: () => ctrl.loadInsights(),
      }, ins.loading ? '刷新中…' : '刷新洞察'),
    }),
    ins.error ? h(RetryCallout, {
      message: `读取占用与趋势失败：${ins.error}`,
      onRetry: () => ctrl.loadInsights(),
      retryLabel: '重试读取洞察',
      disabled: !!ctrl.anyBusy,
    }) : null,
    !ins.error && warnings.length > 0 ? h(Callout, { tone: 'warn', role: 'status' },
      ...warnings.map((line, index) => h('div', { key: index }, '• ' + line))) : null,
    !ins.error && !data && ins.loading ? h('p', { className: 'aac-hint', role: 'status' }, '正在读取占用与趋势…') : null,
    !ins.error && data && ins.loading ? h('p', { className: 'aac-hint' }, '正在刷新占用与趋势…') : null,
    !ins.error && data
      ? h('div', { className: 'aac-trend__body' },
          h('div', { className: 'aac-trend__total' },
            h('div', { className: 'aac-trend__total-label' }, '总量 totalBytes'),
            h('div', { className: 'aac-trend__total-value' }, fmtSize(totalBytes)),
            h('div', { className: 'aac-trend__total-hint' },
              `会话 ${sessions} 个 · 已归档 ${archived} 个 · 工作区 ${wsCount} 个 · 可清理估算 ${fmtSize(cleanableBytes)}`)),
          h('div', { className: 'aac-trend__chart-wrap' },
            samples.length > 0
              ? h('svg', {
                  className: 'aac-trend__chart',
                  viewBox: `0 0 ${plotW} ${plotH}`,
                  preserveAspectRatio: 'none',
                  role: 'img',
                  'aria-label': `占用趋势：${samples.length} 个样本，最新 ${fmtSize(latest.bytes)}`,
                },
                h('line', { className: 'aac-trend__gap-line', x1: 0, y1: yBottom, x2: plotW, y2: yBottom }),
                points.length > 1
                  ? h('polyline', { className: 'aac-trend__line', points: points.map((p) => `${p.x},${p.y}`).join(' ') })
                  : null,
                points.length === 1
                  ? h('circle', { className: 'aac-trend__dot', cx: points[0].x, cy: points[0].y, r: 3.4 })
                  : h('circle', { className: 'aac-trend__dot', cx: points[points.length - 1].x, cy: points[points.length - 1].y, r: 2.8 }))
              : h('div', { className: 'aac-hint' }, '暂无历史样本，第一次真实清理后开始记录趋势。'),
            h('div', { className: 'aac-trend__axis' },
              h('span', null, samples.length > 0 ? `最近 ${samples.length} 个样本` : '历史样本 0 个'),
              h('span', null, latest ? `最新 ${latest.day || fmtWhen(latest.at)} · ${fmtSize(latest.bytes)}` : '—')),
            samples.length <= 1
              ? h('div', { className: 'aac-trend__need-more' }, '还需更多真实清理轮次')
              : null),
          h('div', { className: 'aac-rank' },
            h('div', { className: 'aac-rank__title-row' },
              h('span', { className: 'aac-rank__heading' }, '工作区占用排行'),
              h('span', { className: 'aac-hint' }, `共 ${ranking.length} 个工作区，按占用从高到低`)),
            ranking.length === 0
              ? h(EmptyState, null, '还没有工作区占用数据。')
              : ranking.map((row) => h('div', { className: 'aac-rank__row', key: row.key },
                  h('div', { className: 'aac-rank__head' },
                    h('span', { className: 'aac-rank__name', title: row.path }, row.title),
                    h('span', { className: 'aac-rank__size' }, fmtSize(row.bytes)),
                    h('span', { className: 'aac-rank__pct' }, row.pct.toFixed(1) + '%')),
                  h('div', { className: 'aac-rank__track', 'aria-hidden': 'true' },
                    h('div', { className: 'aac-rank__fill', style: { width: row.pct.toFixed(1) + '%' } })),
                  h('div', { className: 'aac-rank__meta' },
                    h('span', null, `会话 ${row.sessions} 个`),
                    h('span', null, `可清理估算 ${fmtSize(row.cleanable)}`),
                    h('span', null, `已归档 ${row.archived} 个`))))))
      : null,
    !ins.error && !data && !ins.loading ? h(EmptyState, null, '暂无占用与趋势数据。') : null)
}

function HistoryCard({ ctrl }) {
  const historyData = ctrl.history.data
  return h(Card, { className: 'aac-history', tone: 'rose' },
    h(SectionHeader, { eyebrow: 'HISTORY', title: '最近清理' }),
    ctrl.history.error ? h(RetryCallout, {
      message: `读取清理历史失败：${ctrl.history.error}`,
      onRetry: () => { ctrl.dismissConfirm(); ctrl.loadHistory() },
      retryLabel: '重试读取历史',
      disabled: ctrl.anyBusy,
    }) : null,
    !historyData && ctrl.history.loading ? h('p', { className: 'aac-hint' }, '正在读取清理历史…') : null,
    ctrl.history.loading && historyData ? h('p', { className: 'aac-hint' }, '刷新中…') : null,
    !ctrl.history.error && historyData && historyData.length === 0 ? h(EmptyState, null, '还没有清理历史记录。') : null,
    historyData && historyData.length > 0 ? h('div', { className: 'aac-list' },
      ...historyData.slice(-5).reverse().map((item, i) => h('div', {
        className: 'aac-list-row', key: String(item.at) + '-' + i,
      }, `${fmtWhen(item.at) || '—'} · ${describeCleanOutcome(item)}${item.idle ? `（闲置 ${item.idle}）` : ''}`))) : null)
}

function ManualCleanupCard({ ctrl }) {
  const candsData = ctrl.cands.data
  const listedCands = Array.isArray(candsData) ? candsData : []
  // 提示按用户当前实际看得到的行统计：折叠时只显示前 20 条，展开后也只到已获取的条目。
  const shownCands = ctrl.showAllCands ? listedCands : listedCands.slice(0, 20)
  const visibleIds = new Set(shownCands.map((c) => c && c.id))
  const hiddenSelectedCount = ctrl.selectedIds.filter((id) => !visibleIds.has(id)).length
  // 服务端按排序只返回前 100 条时，列表长度不等于候选总数；优先使用服务端给出的 total。
  const candsTotal = candsData
    ? (typeof ctrl.cands.total === 'number' && Number.isFinite(ctrl.cands.total) && ctrl.cands.total >= candsData.length
      ? ctrl.cands.total
      : candsData.length)
    : 0
  const candsCountText = candsData
    ? (candsTotal > candsData.length ? `前 ${candsData.length} 条 / 共 ${candsTotal} 个候选` : `共 ${candsTotal} 个候选`)
    : ''
  return h(Card, { className: 'aac-manual', tone: 'rose' },
    h(SectionHeader, {
      eyebrow: 'MANUAL',
      title: '手动清理',
      actions: candsData ? h('span', { className: 'aac-hint' },
        `${candsCountText}${candsData.length > 20 ? (ctrl.showAllCands ? '；已展开全部已获取条目' : '；默认显示前 20 条') : ''}`) : null,
    }),
    h('p', { className: 'aac-hint' }, '勾选后点「删除所选」：按已保存配置执行，绕过白名单 / keepRecent / 单轮上限 / 执行窗口，但仍保护当前会话和最近写入的会话，并遵守隔离规则。'),
    candsData && candsData.length > 0 ? h('div', {
      className: 'aac-sort', role: 'group', 'aria-label': '手动清理排序方式',
    },
    h('span', { className: 'aac-sort__label' }, '排序'),
    ...CAND_SORT_OPTIONS.map(([value, label]) => h(Button, {
      key: value,
      tone: ctrl.candSort === value ? 'primary' : 'ghost',
      className: 'aac-sort__btn',
      'aria-pressed': ctrl.candSort === value,
      disabled: ctrl.anyBusy,
      onClick: () => ctrl.changeCandSort(value),
    }, label))) : null,
    ctrl.savedTrashDays === 0 ? h(Callout, { tone: 'warn' },
      '当前已保存的隔离区保留天数为 0：手动删除会直接永久删除，不走隔离区，无法恢复。') : null,
    ctrl.cands.error ? h(RetryCallout, {
      message: `读取候选失败：${ctrl.cands.error}`,
      onRetry: () => { ctrl.dismissConfirm(); ctrl.loadCands() },
      retryLabel: '重试读取候选',
      disabled: ctrl.anyBusy,
    }) : null,
    !candsData && ctrl.cands.loading ? h('p', { className: 'aac-hint' }, '正在读取候选会话…') : null,
    ctrl.cands.loading && candsData ? h('p', { className: 'aac-hint' }, '刷新中…') : null,
    !ctrl.cands.error && candsData && candsData.length === 0 ? h(EmptyState, null, '没有可手动清理的会话。') : null,
    candsData && candsData.length > 0 ? h('div', { className: 'aac-list' },
      ...shownCands.map((c) => h('label', {
        className: 'aac-candidate' + (ctrl.picked[c.id] === true ? ' is-picked' : ''),
        key: c.id,
      },
      h('input', {
        type: 'checkbox',
        className: 'aac-checkbox',
        checked: ctrl.picked[c.id] === true,
        disabled: ctrl.anyBusy,
        'aria-label': `选择会话 ${c.id}`,
        onChange: (e) => ctrl.toggleCandidate(c, e.target.checked),
      }),
      h('span', { className: 'aac-candidate__text' },
        `${c.id} · ${c.workspace || '—'} · ${Number.isFinite(Number(c.ageDays)) ? Number(c.ageDays) : '—'} 天没动 · ${fmtSize(c.size)}${c.archived ? ' · 已归档' : ''}`)))) : null,
    candsData && candsData.length > 20 ? h('div', null,
      h(Button, {
        tone: 'ghost', disabled: ctrl.anyBusy, onClick: ctrl.toggleShowAllCands,
      }, ctrl.showAllCands ? '收起（仅显示前 20 条）' : `显示全部（已获取 ${candsData.length} 条）`)) : null,
    hiddenSelectedCount > 0 ? h(Callout, { tone: 'info' },
      `已选 ${ctrl.selectedIds.length} 个，其中 ${hiddenSelectedCount} 个当前未显示（已选但不在当前显示列表）；这些勾选仍保留，点「删除所选」会一起处理。`) : null,
    h('div', { className: 'aac-actions' },
      h(Button, {
        tone: ctrl.confirmDelete ? 'danger-strong' : 'danger',
        disabled: ctrl.anyBusy,
        onClick: ctrl.onDeleteClick,
      }, ctrl.busy === 'delete' ? '删除中…' : ctrl.confirmDelete ? '确认删除所选' : '删除所选'),
      h('span', { className: 'aac-hint' }, ctrl.selectedIds.length > 0 ? `已选 ${ctrl.selectedIds.length} 个` : '未选择'),
      h(Button, {
        tone: 'ghost', disabled: ctrl.anyBusy, onClick: ctrl.refreshCands,
      }, '刷新候选')))
}

function QuarantineCard({ ctrl }) {
  const trash = ctrl.trash
  const trashData = trash.data
  return h(Card, { className: 'aac-quarantine', tone: 'rose' },
    h(SectionHeader, {
      eyebrow: 'QUARANTINE',
      title: '隔离区',
      description: trashData
        ? `共 ${trashData.totalItems} 条，占用 ${fmtSize(trashData.totalBytes)}${trashData.totalItems > 20 ? (ctrl.showAllTrash ? '；已展开全部' : '；默认显示前 20 条') : ''}`
        : null,
      actions: h('div', { className: 'aac-actions' },
        trash.loading && trashData ? h('span', { className: 'aac-hint' }, '刷新中…') : null,
        h(Button, {
          tone: ctrl.confirmEmpty ? 'danger-strong' : 'danger',
          disabled: ctrl.anyBusy || !trashData || trashData.totalItems === 0,
          'aria-label': ctrl.confirmEmpty ? '确认清空隔离区' : '清空隔离区',
          onClick: ctrl.onEmptyTrashClick,
        }, ctrl.busy === 'purge-all' ? '清空中…' : ctrl.confirmEmpty ? '确认清空隔离区' : '清空隔离区')),
    }),
    trash.error ? h(RetryCallout, {
      message: `读取隔离区失败：${trash.error}`,
      onRetry: () => { ctrl.dismissConfirm(); ctrl.loadTrash() },
      retryLabel: '重试读取隔离区',
      disabled: ctrl.anyBusy,
    }) : null,
    ctrl.confirmEmpty && trashData ? h(Callout, { tone: 'danger', role: 'alert', live: 'assertive' },
      `危险：将永久删除全部 ${trashData.totalItems} 个条目，共 ${fmtSize(trashData.totalBytes)}，不可恢复，也无法从系统回收站找回。再点一次「确认清空隔离区」执行。`) : null,
    !trashData && trash.loading ? h('p', { className: 'aac-hint' }, '正在读取隔离区…') : null,
    !trash.error && trashData && trashData.items.length === 0 ? h(EmptyState, null,
      '隔离区是空的。把「隔离区保留天数」设成大于 0，删除的会话会先放这里，过期才真删。') : null,
    trashData && trashData.items.length > 0 ? h('div', { className: 'aac-trash-list' },
      ...(ctrl.showAllTrash ? trashData.items : trashData.items.slice(0, 20)).map((item) => {
        const name = String(item.name || '')
        const isConfirmRestore = !!(ctrl.confirm && ctrl.confirm.kind === 'restore' && ctrl.confirm.name === name)
        const isConfirmPurge = !!(ctrl.confirm && ctrl.confirm.kind === 'purge-one' && ctrl.confirm.name === name)
        const heading = item.valid === false ? `损坏条目 ${name}` : (item.id || name)
        return h('div', { key: name, className: 'aac-trash-item' },
          h('div', { className: 'aac-trash-item__main' },
            h('div', { className: 'aac-trash-item__copy' },
              h('div', { className: 'aac-trash-item__title' },
                `${heading} · ${item.workspace || '—'} · ${Number.isFinite(Number(item.ageDays)) ? Number(item.ageDays) : '—'} 天前 · ${fmtSize(item.size)}`),
              item.valid === false ? h('div', { className: 'aac-text-danger' },
                `不可恢复：${item.reason || '隔离区条目损坏'}`) : null,
              item.valid !== false && item.legacy ? h('span', { className: 'aac-tag' }, '旧格式') : null),
            h('div', { className: 'aac-trash-item__actions' },
              item.valid !== false ? h(Button, {
                tone: 'secondary', disabled: ctrl.anyBusy,
                'aria-label': isConfirmRestore ? `确认恢复 ${heading}` : `恢复 ${heading}`,
                onClick: () => ctrl.onRestoreClick(item),
              }, ctrl.busy === 'restore:' + name ? '恢复中…' : isConfirmRestore ? '确认恢复' : '恢复') : null,
              h(Button, {
                tone: isConfirmPurge ? 'danger-strong' : 'danger', disabled: ctrl.anyBusy,
                'aria-label': isConfirmPurge ? `确认永久删除 ${name}` : `永久删除 ${name}`,
                onClick: () => ctrl.onPurgeOneClick(item),
              }, ctrl.busy === 'purge-one:' + name ? '删除中…' : isConfirmPurge ? '确认永久删除' : '永久删除'))),
          isConfirmPurge ? h(Callout, { tone: 'error', role: 'alert' },
            `确认永久删除 ${name}（${item.valid === false ? '损坏条目' : (item.id || name)}，${fmtSize(item.size)}）？不可恢复，也无法从系统回收站找回。`) : null)
      })) : null,
    trashData && trashData.totalItems > 20 ? h('div', null,
      h(Button, {
        tone: 'ghost', disabled: ctrl.anyBusy, onClick: ctrl.toggleShowAllTrash,
      }, ctrl.showAllTrash ? '收起（仅显示前 20 条）' : `共 ${trashData.totalItems} 条，显示全部`)) : null)
}

function HealthCard({ ctrl }) {
  return h(Card, { className: 'aac-health', tone: 'sky' },
    h(SectionHeader, {
      eyebrow: 'HEALTH CHECK',
      title: '体检与修复',
      description: '检查并修复孤儿投影缓存、注册表幽灵条目、空工作区目录与失效锁；不会删除会话文件或隔离区条目。',
    }),
    h('div', { className: 'aac-health__list' },
      h(Tag, null, '孤儿投影缓存'),
      h(Tag, null, '注册表幽灵条目'),
      h(Tag, null, '空工作区目录'),
      h(Tag, null, '失效锁')),
    h('div', { className: 'aac-actions' },
      h(Button, {
        tone: 'secondary', disabled: ctrl.anyBusy, onClick: ctrl.doFix,
      }, ctrl.busy === 'fix' ? '修复中…' : '修复')),
    h('p', { className: 'aac-hint' }, '修复报告与执行日志显示在「保存与执行」操作区。'))
}

function SettingsView() {
  const ctrl = useCleanerController()
  const appearance = useAppearance()
  if (ctrl.state.loading && !ctrl.form) {
    return h(LoadingScreen, { appearance })
  }
  if (ctrl.state.error && !ctrl.form) {
    return h(LoadErrorScreen, {
      message: `读取配置失败：${ctrl.state.error}`,
      onRetry: () => ctrl.refreshAll(),
      appearance,
    })
  }
  if (!ctrl.form) return null
  return h('div', { className: 'aac-panel', 'data-appearance': appearance.mode, 'data-color-mode': appearance.resolved },
    h('style', null, STYLE),
    h(Hero, { ctrl, appearance }),
    h(StatsStrip, { ctrl }),
    h('div', { className: 'aac-dashboard' },
      h('div', { className: 'aac-column' },
        h(RulesCard, { ctrl }),
        h(WorkspaceRulesCard, { ctrl }),
        h(ProtectionCard, { ctrl }),
        h(OperationsCard, { ctrl })),
      h('div', { className: 'aac-column' },
        h(ResultCard, { ctrl }),
        h(OverviewCard, { ctrl }),
        h(TrendCard, { ctrl }),
        h(ForecastCard, { ctrl }),
        h(HistoryCard, { ctrl }),
        h(ManualCleanupCard, { ctrl }),
        h(QuarantineCard, { ctrl }),
        h(HealthCard, { ctrl }))))
}

// ---- client-src/entry.js ----
// 入口：错误边界与 settings.section 注册；不在此处调用任何 hooks 或宿主 API。
class SettingsBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error: String((error && error.message) || error) }
  }

  render() {
    if (this.state.error) {
      return h('div', { className: 'aac-panel aac-panel--standalone' },
        h('style', null, STYLE),
        h('div', { className: 'aac-card' },
          h(Callout, { tone: 'error', role: 'alert' }, '设置面板出错了：' + this.state.error)))
    }
    return this.props.children
  }
}

function Wrapped() {
  return h(SettingsBoundary, null, h(SettingsView))
}

function createClientPlugin() {
  return {
    inject: ['slots'],
    apply(ctx) {
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'auto-archive-cleaner',
        order: 460,
        label: '自动归档清理',
      }, Wrapped))
    },
  }
}
    return createClientPlugin();
  },
});

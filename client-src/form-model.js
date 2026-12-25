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

/**
 * 按工作区覆盖自动清理规则。规则只影响自动归档/自动清理，不影响用户主动的手动删除。
 * path 为工作区绝对路径（统一斜杠；Windows 盘符路径大小写不敏感，POSIX 路径保留大小写），null/缺失的字段继承全局。
 */
const RULE_FIELDS = ['path', 'never', 'graceHours', 'idleDays', 'autoArchiveDays', 'keepRecent', 'maxTotalMB']
const NUM = {
  graceHours: [0, 87600, false],
  idleDays: [0, 3650, false],
  autoArchiveDays: [0, 3650, true],
  keepRecent: [0, 1000, true],
  maxTotalMB: [0, 1048576, false],
}

export function canonicalWorkspacePath(value) {
  let p = String(value ?? '').trim().replace(/\\/g, '/').replace(/\/+/g, '/')
  // Windows 裸盘符 "C:" 视为该盘根目录；仅在 win32 下处理，POSIX 上不改写也不改大小写。
  if (process.platform === 'win32' && /^[A-Za-z]:$/.test(p)) p += '/'
  // 根路径 "/" 与盘符根 "C:/" 必须保留结尾斜杠；其余路径去掉尾斜杠。
  if (p.length > 1 && p.endsWith('/') && !/^[A-Za-z]:\/$/.test(p)) p = p.slice(0, -1)
  if (process.platform === 'win32' && /^[A-Za-z]:\//.test(p)) p = p.toLowerCase()
  return p
}

export function normalizeWorkspaceRules(raw) {
  if (raw === undefined) return { rules: [], errors: [] }
  if (!Array.isArray(raw)) return { rules: [], errors: ['workspaceRules 必须是数组'] }
  if (raw.length > 100) return { rules: [], errors: ['workspaceRules 最多 100 条'] }
  const errors = []
  const rules = []
  const seen = new Set()
  raw.forEach((item, index) => {
    const label = `workspaceRules[${index}]`
    if (!item || typeof item !== 'object' || Array.isArray(item)) { errors.push(`${label} 必须是对象`); return }
    const unknown = Object.keys(item).filter((k) => !RULE_FIELDS.includes(k))
    if (unknown.length) { errors.push(`${label} 包含未知字段：${unknown.join(', ')}`); return }
    if (typeof item.path !== 'string' || item.path.trim() === '') { errors.push(`${label}.path 必须是非空字符串`); return }
    const collapsed = item.path.trim().replace(/\\/g, '/').replace(/\/+/g, '/')
    // 不能把根路径去尾斜杠："/" 与 "C:/" 本身必须保持完整，否则会变成空串或相对盘符。
    let path = collapsed
    if (collapsed.length > 1 && collapsed.endsWith('/') && !/^[A-Za-z]:\/$/.test(collapsed)) path = collapsed.slice(0, -1)
    if (process.platform === 'win32' && /^[A-Za-z]:$/.test(path)) path += '/'
    if (path.length > 1024 || path.includes('\0')) { errors.push(`${label}.path 过长或含控制字符`); return }
    const key = canonicalWorkspacePath(path)
    if (seen.has(key)) { errors.push(`${label}.path 重复：${path}`); return }
    seen.add(key)
    if (item.never !== undefined && typeof item.never !== 'boolean') { errors.push(`${label}.never 必须是布尔值`); return }
    const out = { path, never: item.never === true }
    for (const field of Object.keys(NUM)) {
      const value = item[field]
      if (value === undefined || value === null) { out[field] = null; continue }
      const [min, max, integer] = NUM[field]
      if (typeof value !== 'number' || !Number.isFinite(value)) { errors.push(`${label}.${field} 必须是数字或 null`); return }
      if (value < min || value > max) { errors.push(`${label}.${field} 必须在 ${min}～${max} 之间`); return }
      if (integer && !Number.isInteger(value)) { errors.push(`${label}.${field} 必须是整数`); return }
      out[field] = value
    }
    rules.push(out)
  })
  return errors.length ? { rules: [], errors } : { rules, errors }
}

/** 返回某工作区的基线设置合并覆盖后的有效值。 */
export function resolveRule(globalConfig, workspaceRules, workspacePath) {
  const base = {
    never: false,
    graceHours: Number(globalConfig.graceHours) || 0,
    idleDays: Number(globalConfig.idleDays) || 0,
    autoArchiveDays: Number(globalConfig.autoArchiveDays) || 0,
    keepRecent: Number(globalConfig.keepRecent) || 0,
    maxTotalMB: 0,
  }
  const rules = Array.isArray(workspaceRules) ? workspaceRules : []
  if (!rules.length || !workspacePath) return base
  const key = canonicalWorkspacePath(workspacePath)
  const rule = rules.find((r) => canonicalWorkspacePath(r.path) === key)
  if (!rule) return base
  const pick = (field) => (rule[field] === null || rule[field] === undefined ? base[field] : rule[field])
  return { never: rule.never === true, graceHours: pick('graceHours'), idleDays: pick('idleDays'), autoArchiveDays: pick('autoArchiveDays'), keepRecent: pick('keepRecent'), maxTotalMB: pick('maxTotalMB'), rulePath: rule.path }
}

export { RULE_FIELDS, NUM as RULE_NUMERIC }

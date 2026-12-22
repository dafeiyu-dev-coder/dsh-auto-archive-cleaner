/**
 * 无依赖的小工具：格式化、id 归一、工作区目录编码、隔离区命名解析、当前会话、Webhook 推送。
 * 由 lib/plugin.js 引用；这里不碰任何 DSH 状态。
 */

export const normalize = (id) => String(id).replace(/^session-/, '')

export function formatSize(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return n + ' B'
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = n / 1024
  let i = 0
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1 }
  return value.toFixed(1) + ' ' + units[i]
}

export function encodeWorkspaceDir(workspacePath) {
  // 与 DSH @deepseek-ai/dsh-session-persistence-jsonl 的 projectKey(cwd) 保持一致：
  // 逐个 UTF-16 code unit（非 BMP 字符会被拆成两段转义）、~ 也转义、连续分隔符折叠、
  // 去掉开头的 '-'、最长 251 字符。任何偏差都会让恢复后的会话找不到原工作区。
  let readable = ''
  let separatorRun = false
  const cwd = String(workspacePath)
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

export function parseTrashName(name) {
  const parts = String(name).split('__')
  if (parts.length < 3) return null
  let workspace = parts[1]
  if (/^h[0-9a-f]*$/i.test(workspace)) {
    try { workspace = Buffer.from(workspace.slice(1), 'hex').toString('utf8') } catch {}
  } else {
    try { workspace = decodeURIComponent(workspace) } catch {}
  }
  return { at: Number(parts[0]), workspace, id: parts.slice(2).join('__') }
}

/** 执行窗口：start=end 视为全天；跨零点自动包一圈。 */
export function inRunWindow(start, end, hour) {
  if (start < 0 || end < 0) return true
  if (start === end) return true
  if (start < end) return hour >= start && hour < end
  return hour >= start || hour < end
}

export function currentSessionIds() {
  const out = new Set()
  for (const key of ['DSH_SESSION_ID', 'DSH_CURRENT_SESSION', 'DSH_ACTIVE_SESSION']) {
    const value = process.env[key]
    if (typeof value === 'string' && value.trim() !== '') out.add(normalize(value.trim()))
  }
  return out
}

export function fireWebhook(url, payload, logger) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) return null
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), 5000) : null
  return Promise.resolve()
    .then(() => fetch(url.trim(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      ...(controller ? { signal: controller.signal } : {}),
    }))
    .then((res) => {
      if (!res.ok) logger?.warn?.(`auto-archive-cleaner: Webhook 返回 ${res.status}`)
    })
    .catch((error) => logger?.warn?.(`auto-archive-cleaner: Webhook 推送失败：${error?.message ?? error}`))
    .finally(() => { if (timer) clearTimeout(timer) })
}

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
  let out = ''
  for (const ch of String(workspacePath)) {
    const code = ch.codePointAt(0)
    if (ch === ':' || ch === '\\' || ch === '/') {
      if (!out.endsWith('-')) out += '-'
    } else if (code > 0x7e) {
      out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
    } else {
      out += ch
    }
  }
  return `--${out}--`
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


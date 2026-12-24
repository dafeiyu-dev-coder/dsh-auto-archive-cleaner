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

/** 执行窗口：只有 (-1,-1) 是全天；start=end 视为全天；跨零点自动包一圈；非法组合不放行。 */
export function inRunWindow(start, end, hour) {
  const s = Number(start)
  const e = Number(end)
  if (s === -1 && e === -1) return true
  if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || s > 23 || e < 0 || e > 23) return false
  if (s === e) return true
  if (s < e) return hour >= s && hour < e
  return hour >= s || hour < e
}

export function currentSessionIds() {
  const out = new Set()
  for (const key of ['DSH_SESSION_ID', 'DSH_CURRENT_SESSION', 'DSH_ACTIVE_SESSION']) {
    const value = process.env[key]
    if (typeof value === 'string' && value.trim() !== '') out.add(normalize(value.trim()))
  }
  return out
}

/** 当前会话保护集合：环境变量 + 宿主 Session Store 里仍然存活的会话（ctx.sessions.list()）。 */
export function liveSessionIds(ctx) {
  const out = currentSessionIds()
  try {
    const store = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : null
    if (store && typeof store.list === 'function') {
      for (const item of store.list()) {
        // 宿主 Session 对象以 header.id 为准；测试替身/旧版也可能直接给字符串或 .id。
        const id = typeof item === 'string' ? item : item && (item.id ?? item.header?.id)
        if (typeof id === 'string' && id !== '') out.add(normalize(id))
      }
    }
  } catch {}
  return out
}

/**
 * 前后端与运行时共用的严格 Webhook 地址判断：必须字面以 http:// 或 https:// 开头，
 * 不能含空白或反斜杠，并且 WHATWG URL 能解析出主机名。WHATWG 单独会把
 * `http:example.com`、`http:/example.com`、`https:\\example.com` 规范化为合法地址，
 * 但运行时的字面协议判断不会接受它们，所以配置校验必须先按同一规则拒绝。
 */
export function validWebhookUrl(value) {
  if (typeof value !== 'string') return false
  const url = value.trim()
  if (url === '') return true
  if (url.length > 2048 || /\s/.test(url) || url.includes('\\')) return false
  if (!/^(?:https?):\/\/[^/?#]+/i.test(url)) return false
  try {
    const parsed = new URL(url)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname)
  } catch {
    return false
  }
}

export function fireWebhook(url, payload, logger) {
  if (!validWebhookUrl(url) || String(url).trim() === '') return null
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), 5000) : null
  return Promise.resolve()
    .then(() => fetch(url.trim(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      ...(controller ? { signal: controller.signal } : {}),
    }))
    .then(async (res) => {
      if (!res.ok) logger?.warn?.(`auto-archive-cleaner: Webhook 返回 ${res.status}`)
      // 只需要状态码；不消费响应体会让底层连接一直占着，直到垃圾回收/超时。
      try { await res.body?.cancel?.() } catch {}
    })
    .catch((error) => logger?.warn?.(`auto-archive-cleaner: Webhook 推送失败：${error?.message ?? error}`))
    .finally(() => { if (timer) clearTimeout(timer) })
}

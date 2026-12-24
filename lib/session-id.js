/**
 * DSH 会话目录名编码（逐 UTF-16 code unit，可逆）。
 * 与宿主 @deepseek-ai/dsh-session-persistence-jsonl 的 encodeSegment 保持一致：
 * 安全 ASCII 原样保留，其余（含 ~、.、..、分隔符、非 ASCII、孤立代理项）转成 ~XXXX。
 * 这里不做任何前缀归一化：session-abc 与 abc 是两个不同的会话 id。
 */
export function encodeSegment(raw) {
  const value = String(raw)
  if (value.length === 0) throw new Error('cannot encode an empty path segment')
  if (value === '.') return '~002E'
  if (value === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

export function decodeSegment(raw) {
  const value = String(raw)
  if (value.length === 0) return { ok: false, error: '空目录名' }
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (ch !== '~') { out += ch; continue }
    const hex = value.slice(i + 1, i + 5)
    if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return { ok: false, error: '非法的 ~XXXX 转义' }
    out += String.fromCharCode(parseInt(hex, 16))
    i += 4
  }
  if (encodeSegment(out) !== value) return { ok: false, error: '目录名不是规范编码' }
  return { ok: true, id: out }
}

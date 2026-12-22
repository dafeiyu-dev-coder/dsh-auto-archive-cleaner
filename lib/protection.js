function regexTest(pattern, text) {
  try { return pattern.test(String(text)) } catch { return false }
}

/**
 * 把白名单编译成可复用结果：
 * - protect.ids 永远按正则处理；写错时记录错误，本轮由调用方失败关闭（暂停修改）。
 * - protect.workspaces 的路径按字面量、不区分大小写，并把 / 与 \、末尾分隔符统一。
 * - protect.titles 永远按标题正则处理，写错同样失败关闭。
 */
function compileProtection(protect) {
  const idPatterns = []
  const titlePatterns = []
  const wsPatterns = []
  const errors = []
  const ids = Array.isArray(protect?.ids) ? protect.ids : []
  for (const item of ids) {
    if (typeof item !== 'string' || item.trim() === '') continue
    const raw = item.trim()
    try { idPatterns.push(new RegExp(raw, 'i')) } catch (error) {
      errors.push(`protect.ids 正则不合法：${raw}（${error?.message ?? error}）`)
    }
  }
  const titles = Array.isArray(protect?.titles) ? protect.titles : []
  for (const item of titles) {
    if (typeof item !== 'string' || item.trim() === '') continue
    const raw = item.trim()
    try { titlePatterns.push(new RegExp(raw, 'i')) } catch (error) {
      errors.push(`protect.titles 正则不合法：${raw}（${error?.message ?? error}）`)
    }
  }
  const workspaces = Array.isArray(protect?.workspaces) ? protect.workspaces : []
  for (const item of workspaces) {
    if (typeof item !== 'string' || item.trim() === '') continue
    const raw = item.trim()
    let path = raw.replace(/\//g, '\\').toLowerCase()
    // 统一末尾分隔符，但保留 "d:\" 这种盘符根目录。
    if (!/^[a-z]:\\?$/.test(path)) path = path.replace(/\\+$/, '')
    if (path === '') continue
    wsPatterns.push(path)
  }
  return { idPatterns, titlePatterns, wsPatterns, errors }
}

function filterProtected(targets, protect, workspaceIndex, compiled) {
  const { idPatterns, titlePatterns, wsPatterns } = compiled || compileProtection(protect)
  if (idPatterns.length === 0 && titlePatterns.length === 0 && wsPatterns.length === 0) return targets
  return targets.filter((t) => {
    // 面板/状态里展示的是归一化 id，但用户常按宿主里的完整 id 写白名单（如 ^session-）。
    if (idPatterns.length > 0 && idPatterns.some((p) => regexTest(p, t.id) || regexTest(p, `session-${t.id}`))) return false
    const ws = workspaceIndex.get(t.id)
    if (ws) {
      let wsPath = typeof ws.path === 'string' ? ws.path.replace(/\//g, '\\').toLowerCase() : ''
      if (!/^[a-z]:\\?$/.test(wsPath)) wsPath = wsPath.replace(/\\+$/, '')
      const title = typeof ws.title === 'string' ? ws.title : ''
      if (titlePatterns.some((p) => regexTest(p, title))) return false
      if (wsPatterns.some((p) => wsPath !== '' && wsPath.includes(p))) return false
    }
    return true
  })
}

export { regexTest, compileProtection, filterProtected }

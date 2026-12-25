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

/**
 * dsh-auto-archive-cleaner 的设置面板（浏览器侧）。
 * 在「设置」里加一节，读 / 写宿主的插件配置。
 */
window.__ModuleLoader__.load({
  id: 'dsh-auto-archive-cleaner',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const API = '/auto-archive-cleaner/api'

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
    }
    const describeReasons = (reasons) => {
      const keys = Object.keys(REASON_LABELS)
      if (reasons && typeof reasons === 'object') {
        for (const key of Object.keys(reasons)) {
          if (!keys.includes(key)) keys.push(key)
        }
      }
      return keys
        .filter((key) => reasons && Number(reasons[key]) > 0)
        .map((key) => `${REASON_LABELS[key] || key} ${Number(reasons[key])} 个`)
        .join('、')
    }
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

    // 安全解析 JSON：不要因为 401/404 的 HTML、空响应或 5xx 页面让面板崩溃。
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
      if (!result.httpOk || result.data.ok !== true) throw new Error(httpError(result))
      return result.data
    }

    function postJson(path, body) {
      return request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body === undefined ? {} : body),
      })
    }

    const C = {
      card: { border: '1px solid var(--dsh-border, rgba(127,127,127,.25))', borderRadius: 10, padding: 16, display: 'grid', gap: 14,
        background: 'color-mix(in srgb, Canvas 94%, transparent)', backdropFilter: 'blur(8px)' },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
      label: { fontWeight: 500 },
      hint: { fontSize: 12, opacity: 0.65, lineHeight: 1.5 },
      num: { width: 110, padding: '6px 8px', borderRadius: 8, border: '1px solid var(--dsh-border, rgba(127,127,127,.35))', background: 'transparent', color: 'inherit' },
      area: { width: '100%', minHeight: 60, padding: 8, borderRadius: 8, border: '1px solid var(--dsh-border, rgba(127,127,127,.35))', background: 'transparent', color: 'inherit', fontFamily: 'inherit', boxSizing: 'border-box' },
      btn: { padding: '7px 14px', borderRadius: 8, border: 'none', cursor: 'pointer', background: 'var(--dsh-accent, #4c8dff)', color: '#fff', whiteSpace: 'nowrap', flexShrink: 0 },
      btnSecondary: { padding: '7px 14px', borderRadius: 8, cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0,
        background: 'color-mix(in srgb, var(--dsh-accent, #4c8dff) 14%, transparent)', color: 'var(--dsh-accent, #4c8dff)',
        border: '1px solid color-mix(in srgb, var(--dsh-accent, #4c8dff) 40%, transparent)' },
      btnInfo: { padding: '7px 14px', borderRadius: 8, cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0,
        background: 'color-mix(in srgb, #2e9e5b 14%, transparent)', color: '#2e9e5b',
        border: '1px solid color-mix(in srgb, #2e9e5b 40%, transparent)' },
      btnDanger: { padding: '7px 14px', borderRadius: 8, cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0,
        background: 'color-mix(in srgb, #d9534f 16%, transparent)', color: '#d9534f',
        border: '1px solid color-mix(in srgb, #d9534f 45%, transparent)' },
      btnGhost: { padding: '7px 14px', borderRadius: 8, cursor: 'pointer', background: 'transparent', color: 'inherit', border: '1px solid var(--dsh-border, rgba(127,127,127,.35))', whiteSpace: 'nowrap', flexShrink: 0 },
      ok: { color: '#2e9e5b', fontSize: 13, lineHeight: 1.5 },
      bad: { color: '#d9534f', fontSize: 13, lineHeight: 1.5 },
      warn: { color: '#d89a2a', fontSize: 13, lineHeight: 1.5 },
      info: { color: 'var(--dsh-accent, #4c8dff)', fontSize: 13, lineHeight: 1.5 },
      errorBox: { border: '1px solid color-mix(in srgb, #d9534f 45%, transparent)', borderRadius: 8, padding: '8px 10px',
        background: 'color-mix(in srgb, #d9534f 8%, transparent)', color: '#d9534f', fontSize: 12, lineHeight: 1.5, display: 'grid', gap: 6 },
      warnBox: { border: '1px solid color-mix(in srgb, #d89a2a 55%, transparent)', borderRadius: 8, padding: '8px 10px',
        background: 'color-mix(in srgb, #d89a2a 10%, transparent)', color: '#d89a2a', fontSize: 12, lineHeight: 1.5, display: 'grid', gap: 4 },
      dangerBox: { border: '2px solid #d9534f', borderRadius: 10, padding: '12px 14px',
        background: 'color-mix(in srgb, #d9534f 10%, transparent)', color: '#d9534f', fontSize: 16, fontWeight: 700, lineHeight: 1.6 },
      section: { fontWeight: 600, marginTop: 4 },
    }

    const LIMITS = {
      intervalMinutes: [1, 10080],
      startupDelaySeconds: [0, 86400],
      graceHours: [0, 87600],
      maxDeletesPerRun: [0, 100000, true],
      idleDays: [0, 3650],
      autoArchiveDays: [0, 3650],
      keepRecent: [0, 1000, true],
      trashDays: [0, 3650],
      maxTotalMB: [0, 1048576],
      maxTotalGB: [0, 1024],
      minFreeGB: [0, 1024],
      runHoursStart: [-1, 23, true],
      runHoursEnd: [-1, 23, true],
      protectActiveMinutes: [0, 1440],
      restoreProtectHours: [0, 87600],
    }

    const NUMBERS = [
      ['intervalMinutes', '检查间隔（分钟）', ''],
      ['startupDelaySeconds', '启动后延迟（秒）', ''],
      ['graceHours', '归档宽限期（小时）', '归档后至少等待这么久才允许被清理；立即清理也不会绕过宽限期。'],
      ['maxDeletesPerRun', '单轮最多删（0=只看不删）', ''],
      ['autoArchiveDays', '自动归档：多少天没动（0=关闭）', ''],
      ['idleDays', '闲置天数（0=关闭，需先开上面的开关）', ''],
      ['keepRecent', '保留最近 N 个会话（0=关闭）', '不被闲置、容量、自动归档规则选中的最近 N 个会话（0=关闭）。'],
      ['trashDays', '隔离区保留天数（0=直接永久删除）', '大于 0：清理的会话先移入隔离区，保留 N 天后永久删除；0=不隔离，手动删除会直接永久删除。手动清空隔离区不受此天数限制。'],
      ['maxTotalMB', '会话总量上限（MB，0=关闭）', ''],
      ['maxTotalGB', '会话总量上限（GB，0=关闭，优先于 MB）', ''],
      ['minFreeGB', '磁盘剩余下限（GB，0=关闭）', ''],
      ['runHoursStart', '执行窗口开始小时（-1=全天，需和结束小时成对）', '两端都为 -1 表示全天；或两端都填 0～23 的整点。开始等于结束也表示全天；只填一端会保存失败。'],
      ['runHoursEnd', '执行窗口结束小时（-1=全天，需和开始小时成对）', '两端都为 -1 表示全天；或两端都填 0～23 的整点。开始等于结束也表示全天；只填一端会保存失败。'],
      ['protectActiveMinutes', '删除前保护：最近 N 分钟有写入就跳过（0=关闭）', ''],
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

    function lineToArray(text) {
      return String(text || '').split('\n').map((s) => s.trim()).filter(Boolean)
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
      return next
    }

    // 与 lib/config.js 的规则对齐；不静默 clamp，任何字段错误都阻止请求。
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

      const nextForm = {
        ...form,
        protectIds: ids.join('\n'),
        protectTitles: titles.join('\n'),
        protectWorkspaces: workspaces.join('\n'),
        notifyWebhook: hook,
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

    const STYLE = `
      .aac-panel input[type="checkbox"]{ width:36px; height:20px; appearance:none; border-radius:10px;
        border:1px solid var(--dsh-border, rgba(127,127,127,.4)); background:transparent; position:relative;
        cursor:pointer; transition: background .18s ease, border-color .18s ease; }
      .aac-panel input.aac-switch:not(:checked){ background: transparent !important; border-color: var(--dsh-border, rgba(127,127,127,.4)) !important; }
      .aac-panel input.aac-switch:focus{ box-shadow:none !important; }
      .aac-panel input.aac-switch:focus-visible{ box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsh-accent, #4c8dff) 28%, transparent) !important; }
      .aac-panel input.aac-switch:not(:checked)::after{ background: var(--dsh-fg, #888) !important; transform: translateX(0) !important; }
      .aac-panel input[type="checkbox"]::after{ content:''; position:absolute; top:2px; left:2px; width:14px; height:14px;
        border-radius:50%; background:var(--dsh-fg, #888); transition: transform .18s ease, background .18s ease; }
      .aac-panel input[type="checkbox"]:checked{ background:var(--dsh-accent, #4c8dff); border-color:transparent; }
      .aac-panel input.aac-switch--warn:checked{ background:#d89a2a; }
      .aac-panel input.aac-switch--danger:checked{ background:#d9534f; }
      .aac-panel input.aac-switch--primary:checked{ background:var(--dsh-accent, #4c8dff); }
      .aac-panel input[type="checkbox"]:checked::after{ transform: translateX(16px); background:#fff; }
      .aac-panel .aac-row{ transition: background .18s ease, transform .18s ease, box-shadow .18s ease; border-radius:8px; padding:4px 8px; margin:0 -8px; }
      .aac-panel .aac-row:hover{ background: color-mix(in srgb, var(--dsh-accent, #4c8dff) 9%, transparent); transform: translateX(3px); box-shadow: inset 2px 0 0 var(--dsh-accent, #4c8dff); }
      .aac-panel .aac-row:active{ transform: translateX(3px) scale(.995); }
      .aac-panel input, .aac-panel textarea{ transition: border-color .15s ease, box-shadow .15s ease, background .15s ease; }
      .aac-panel input[type="number"]{ text-align:center; font-variant-numeric: tabular-nums; padding-left:6px; padding-right:6px; }
      .aac-panel input[type="number"]::-webkit-outer-spin-button,
      .aac-panel input[type="number"]::-webkit-inner-spin-button{ -webkit-appearance:none; margin:0; }
      .aac-panel input[type="number"]:hover, .aac-panel textarea:hover{ border-color: color-mix(in srgb, var(--dsh-accent, #4c8dff) 45%, var(--dsh-border, rgba(127,127,127,.35))); }
      .aac-panel input:focus, .aac-panel textarea:focus{ outline:none;
        border-color:var(--dsh-accent, #4c8dff); box-shadow:0 0 0 3px color-mix(in srgb, var(--dsh-accent, #4c8dff) 22%, transparent); }
      .aac-panel button{ transition: transform .12s ease, opacity .15s ease, background .18s ease, box-shadow .18s ease, filter .18s ease; }
      .aac-panel button:hover{ filter: brightness(1.12); transform: translateY(-1px); box-shadow: 0 2px 10px rgba(0,0,0,.12); }
      .aac-panel button:focus-visible{ outline:none; box-shadow:0 0 0 3px color-mix(in srgb, var(--dsh-accent, #4c8dff) 30%, transparent); }
      .aac-panel button:active{ transform: scale(.96); }
      .aac-panel button:disabled{ opacity:.55; cursor:default; }
      .aac-panel .aac-status{ animation: aac-fade .25s ease; }
      .aac-panel .aac-step{ width:26px; height:28px; padding:0; line-height:1; border-radius:7px; cursor:pointer;
        background:transparent; color:inherit; border:1px solid var(--dsh-border, rgba(127,127,127,.35));
        transition: background .15s ease, transform .08s ease; }
      .aac-panel .aac-step:hover{ background: color-mix(in srgb, var(--dsh-accent, #4c8dff) 14%, transparent); }
      @keyframes aac-fade{ from{ opacity:0; transform: translateY(-3px); } to{ opacity:1; transform:none; } }
      @media (prefers-reduced-motion: reduce){ .aac-panel *{ transition:none !important; animation:none !important; } }
    `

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
          return h('div', { style: { border: '1px solid #d9534f', borderRadius: 10, padding: 14, color: '#d9534f' } },
            '设置面板出错了：', this.state.error)
        }
        return this.props.children
      }
    }

    function SettingsSection() {
      const [state, setState] = React.useState({ loading: true, config: null, home: '', error: '', configErrors: [] })
      const [form, setForm] = React.useState(null)
      const [savedForm, setSavedForm] = React.useState(null)
      const [status, setStatus] = React.useState(null)
      const [fieldErrors, setFieldErrors] = React.useState([])
      const [busy, setBusy] = React.useState(null)
      const [confirm, setConfirm] = React.useState(null)
      const [logs, setLogs] = React.useState([])
      const [details, setDetails] = React.useState([])
      const [reasons, setReasons] = React.useState({})
      const [resultMeta, setResultMeta] = React.useState({ preview: false, trashDays: 0 })
      const [summary, setSummary] = React.useState(null)
      const [picked, setPicked] = React.useState({})
      const [showAllTrash, setShowAllTrash] = React.useState(false)
      const [showAllCands, setShowAllCands] = React.useState(false)
      const [trash, setTrash] = React.useState({ loading: true, error: '', data: null })
      const [stats, setStats] = React.useState({ loading: true, error: '', data: null })
      const [history, setHistory] = React.useState({ loading: true, error: '', data: null })
      const [cands, setCands] = React.useState({ loading: true, error: '', data: null })

      const formRef = React.useRef(null)
      const savedFormRef = React.useRef(null)
      // 每个读取通道独立递增；旧响应到达时发现编号已变就直接丢弃。
      const seq = React.useRef({ state: 0, trash: 0, stats: 0, history: 0, cands: 0 })
      const anyBusy = busy !== null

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
        })
        setSummary(j.lastSummary || null)
        const noLocalEdits = !formRef.current || !savedFormRef.current
          || JSON.stringify(formRef.current) === JSON.stringify(savedFormRef.current)
        if (forceForm || noLocalEdits) {
          const nextForm = formFromConfig(cfg)
          formRef.current = nextForm
          savedFormRef.current = nextForm
          setForm(nextForm)
          setSavedForm(nextForm)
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
        setStats((prev) => ({ ...prev, loading: true, error: '' }))
        try {
          const j = await getJson('/stats')
          if (mine !== seq.current.stats) return
          setStats({ loading: false, error: '', data: j })
        } catch (error) {
          if (mine !== seq.current.stats) return
          setStats((prev) => ({ ...prev, loading: false, error: errText(error) }))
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

      const loadCands = async () => {
        const mine = ++seq.current.cands
        setCands((prev) => ({ ...prev, loading: true, error: '' }))
        try {
          const j = await getJson('/candidates')
          if (mine !== seq.current.cands) return
          const items = Array.isArray(j.items) ? j.items : []
          setCands({ loading: false, error: '', data: items })
          // 只保留仍然存在的 id；读取失败时不动已有勾选。
          setPicked((prev) => {
            const alive = new Set(items.map((item) => item && item.id))
            const next = {}
            for (const [id, on] of Object.entries(prev)) {
              if (on && alive.has(id)) next[id] = true
            }
            return next
          })
        } catch (error) {
          if (mine !== seq.current.cands) return
          setCands((prev) => ({ ...prev, loading: false, error: errText(error) }))
        }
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
          await Promise.all([loadTrash(), loadStats(), loadHistory(), loadCands()])
        } catch (error) {
          if (mine !== seq.current.state) return
          setState((prev) => ({ ...prev, loading: false, error: errText(error) }))
        }
      }

      // 动作后的刷新只更新动态数据与上一轮摘要，绝不调用 applyServerState 回填表单。
      const refreshAfterAction = async () => {
        const mine = ++seq.current.state
        const summaryTask = (async () => {
          try {
            const j = await getJson('/state')
            if (mine !== seq.current.state) return
            setSummary(j.lastSummary || null)
            setState((prev) => (prev.error ? { ...prev, error: '' } : prev))
          } catch (error) {
            if (mine !== seq.current.state) return
            setState((prev) => ({ ...prev, error: '刷新摘要失败：' + errText(error) }))
          }
        })()
        await Promise.all([loadTrash(), loadStats(), loadHistory(), loadCands(), summaryTask])
      }

      const updateForm = (updater) => {
        dismissConfirm()
        setFieldErrors([])
        putForm((prev) => {
          const base = prev || {}
          return typeof updater === 'function' ? updater(base) : { ...base, ...updater }
        })
      }

      const discardChanges = () => {
        setConfirm(null)
        if (!savedFormRef.current) return
        putForm(savedFormRef.current)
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
          // 后端已接受：先把提交的规范化值作为新基线，再尝试用服务端重新回填。
          putSavedForm(checked.form)
          putForm(checked.form)
          setFieldErrors([])
          const expected = JSON.stringify(checked.form)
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
          if (applied) setStatus({ tone: 'ok', text: '已保存，插件会重新加载生效。' })
          else setStatus({ tone: 'warn', text: '配置已保存，但暂时没有读到刷新后的服务端配置；当前显示刚保存的值，稍后可重试读取。' })
        } catch (error) {
          setStatus({ tone: 'error', text: `保存失败：${errText(error)}` })
        } finally {
          setBusy(null)
        }
      }

      const savedTrashDays = Number(state.config && state.config.trashDays) || 0

      const doClean = async (action) => {
        setConfirm(null)
        setBusy(action)
        setStatus({
          tone: 'info',
          text: action === 'preview' ? '正在按已保存配置预览（不包含未保存修改）…' : '正在按已保存配置清理…',
        })
        try {
          const result = await postJson('/' + action, {})
          const j = result.data
          if (!result.httpOk || !j.ok) {
            setStatus({ tone: 'error', text: (action === 'preview' ? '预览失败：' : '清理失败：') + httpError(result) })
            return
          }
          const list = Array.isArray(j.details) ? j.details : []
          setLogs(Array.isArray(j.logs) ? j.logs : [])
          setDetails(list)
          setReasons(j.reasons && typeof j.reasons === 'object' ? j.reasons : {})
          setResultMeta({ preview: action === 'preview', trashDays: savedTrashDays })
          const inGrace = Number(j.inGrace) || 0
          const dueText = j.nextDueAt ? `，最早 ${fmtWhen(j.nextDueAt)} 到期` : ''
          const skipped = describeReasons(j.reasons)

          if (action === 'preview') {
            const planned = readPlanned(j, list, savedTrashDays)
            const prefix = '已预览（按已保存配置，不包含未保存修改）：'
            if (planned.count > 0) {
              const permanent = Math.max(0, planned.count - planned.trashCount)
              let msg = `${prefix}计划处理 ${planned.count} 个（共 ${fmtSize(planned.bytes)}）；其中移入隔离区 ${planned.trashCount} 个（暂不释放空间），永久删除 ${permanent} 个（立即释放空间）。移入隔离区的会话过期或手动清空后不可恢复。`
              if (inGrace > 0) msg += `另有 ${inGrace} 个仍在宽限期内${dueText}。`
              setStatus({ tone: 'info', text: msg })
            } else {
              let msg = `${prefix}没有计划清理的会话`
              if (inGrace > 0) msg += `；${inGrace} 个归档会话仍在宽限期内${dueText}`
              else if (skipped) msg += `；跳过：${skipped}`
              setStatus({ tone: 'info', text: msg + '。本轮没有删除。' })
            }
          } else {
            const deleted = Number(j.deleted) || 0
            const bytes = Number(j.bytes) || 0
            if (deleted > 0) {
              let msg = savedTrashDays > 0
                ? `已清理完成（按已保存配置）：${deleted} 个会话已移入隔离区（${fmtSize(bytes)}），暂未释放空间；隔离区保留 ${savedTrashDays} 天，过期或手动清空后不可恢复。`
                : `已清理完成（按已保存配置）：已永久删除 ${deleted} 个会话（${fmtSize(bytes)}），空间已立即释放，无法恢复。`
              if (inGrace > 0) msg += `另有 ${inGrace} 个仍在宽限期内${dueText}。`
              setStatus({ tone: 'ok', text: msg })
            } else {
              const firstLog = Array.isArray(j.logs) && j.logs.length ? String(j.logs[0]) : ''
              let msg
              if (inGrace > 0) {
                msg = `本次没有处理（按已保存配置）：${inGrace} 个归档会话仍在宽限期内${dueText}`
                if (skipped) msg += `；其他跳过：${skipped}`
              } else {
                msg = `本次没有处理（按已保存配置）：${skipped || firstLog || '当前没有满足清理条件的会话'}`
              }
              const failed = j.reasons && Number(j.reasons.failed) > 0
              setStatus({ tone: failed ? 'warn' : 'info', text: msg })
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
        try {
          const result = await postJson('/delete', { ids })
          const j = result.data
          const deleted = Number(j.deleted) || 0
          const bytes = Number(j.bytes) || 0
          const skipped = Number(j.skipped) || 0
          const skippedCurrent = Number(j.skippedCurrent) || 0
          const orphan = Number(j.orphan) || 0
          const failed = Array.isArray(j.failed) ? j.failed : []
          const pendingCleanup = Number(j.pendingCleanup) || 0
          if (result.httpOk && j.ok && j.partial !== true) {
            let msg = savedTrashDays > 0
              ? `已处理 ${deleted} 个会话（${fmtSize(bytes)}），已移入隔离区；隔离区保留 ${savedTrashDays} 天，过期或清空后不可恢复。`
              : `已永久删除 ${deleted} 个会话（${fmtSize(bytes)}），空间已立即释放，无法恢复。`
            const parts = []
            if (skipped > 0) parts.push(`${skipped} 个最近有写入，已跳过`)
            if (skippedCurrent > 0) parts.push(`${skippedCurrent} 个当前正在使用，已跳过`)
            if (orphan > 0) parts.push(`${orphan} 个目录没有会话日志，已跳过`)
            if (failed.length > 0) parts.push(`${failed.length} 个删除失败${formatFailureList(failed)}`)
            if (pendingCleanup > 0) parts.push(`待稍后清理注册表 ${pendingCleanup} 个`)
            if (parts.length > 0) msg += '；' + parts.join('；')
            setStatus({ tone: failed.length > 0 ? 'warn' : 'ok', text: msg + '。' })
          } else if (j && (j.partial === true || deleted > 0)) {
            const parts = []
            if (pendingCleanup > 0) parts.push(`待清理 ${pendingCleanup} 个`)
            if (failed.length > 0) parts.push(`${failed.length} 个失败`)
            let msg = `文件已处理，但注册表稍后重试：已处理 ${deleted} 个会话（${fmtSize(bytes)}）`
            if (parts.length > 0) msg += `，${parts.join('，')}`
            if (j.error) msg += `。${j.error}`
            setStatus({ tone: j.partial === true ? 'warn' : 'error', text: msg + '。' })
          } else {
            let msg = `删除失败：${httpError(result)}`
            if (deleted > 0) msg += `（已处理 ${deleted} 个，${fmtSize(bytes)}）`
            setStatus({ tone: 'error', text: msg })
          }
          if (Array.isArray(j.logs) && j.logs.length > 0) setLogs(j.logs)
          setPicked({})
          await refreshAfterAction()
        } catch (error) {
          setPicked({})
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
            setStatus({ tone: 'ok', text: `已永久删除隔离区条目 ${label}（${fmtSize(bytes)}），不可恢复。` })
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
            setStatus({ tone: 'ok', text: `隔离区已清空：永久删除 ${removed} 个条目（${fmtSize(bytes)}），不可恢复。` })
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
          const j = result.data
          if (result.httpOk && j.ok) {
            const lines = Array.isArray(j.logs) ? j.logs.map(String) : []
            if (j.report) lines.push(typeof j.report === 'string' ? j.report : JSON.stringify(j.report))
            if (j.result) lines.push(typeof j.result === 'string' ? j.result : JSON.stringify(j.result))
            setLogs(lines.length > 0 ? lines : ['修复完成'])
            setDetails([])
            setReasons({})
            setStatus({ tone: 'ok', text: '修复完成。' })
            await refreshAfterAction()
          } else {
            setStatus({ tone: 'error', text: `修复失败：${httpError(result)}` })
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
        return () => {
          const current = seq.current
          for (const key of Object.keys(current)) current[key] += 1
        }
      }, [])

      if (state.loading && !form) {
        return h('div', { className: 'aac-panel', style: { display: 'grid', gap: 16 } },
          h('style', null, STYLE),
          h('div', { style: C.card }, h('div', null, '正在读取配置…')))
      }
      if (state.error && !form) {
        return h('div', { className: 'aac-panel', style: { display: 'grid', gap: 16 } },
          h('style', null, STYLE),
          h('div', { style: C.card, display: 'grid', gap: 10 },
            h('div', { style: C.bad, role: 'alert' }, `读取配置失败：${state.error}`),
            h('button', { type: 'button', style: C.btnGhost, onClick: () => refreshAll() }, '重试读取')))
      }
      if (!form) return null

      const dirty = !!(form && savedForm && JSON.stringify(form) !== JSON.stringify(savedForm))
      const formLocked = busy === 'save'
      const trashData = trash.data
      const statsData = stats.data
      const historyData = history.data
      const candsData = cands.data

      const num = (key, label, hint) => {
        const limit = LIMITS[key] || [0, Infinity]
        const lo = limit[0]
        const hi = limit[1]
        const integer = limit[2] === true
        const adjust = (delta) => {
          updateForm((prev) => {
            const cur = typeof prev[key] === 'number' && Number.isFinite(prev[key]) ? prev[key] : 0
            return { [key]: cur + delta }
          })
        }
        return h('div', { key, style: { display: 'grid', gap: 4 } },
          h('div', { className: 'aac-row', style: C.row },
            h('span', { style: C.label }, label),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
              h('button', {
                className: 'aac-step', type: 'button', 'aria-label': `${label} 减少`,
                disabled: formLocked, onClick: () => adjust(-1),
              }, '−'),
              h('input', {
                style: C.num, type: 'number', min: lo, max: hi, step: integer ? 1 : 'any',
                'aria-label': label, disabled: formLocked,
                value: form[key] === undefined || form[key] === null ? '' : form[key],
                onChange: (e) => {
                  const text = e.target.value
                  if (text === '' || text === '-' || text === '.') {
                    updateForm({ [key]: text })
                    return
                  }
                  const raw = Number(text)
                  updateForm({ [key]: Number.isFinite(raw) ? raw : text })
                },
              }),
              h('button', {
                className: 'aac-step', type: 'button', 'aria-label': `${label} 增加`,
                disabled: formLocked, onClick: () => adjust(1),
              }, '+'))),
          hint ? h('div', { style: { ...C.hint, paddingLeft: 8 } }, hint) : null)
      }

      const toggle = (key, label, tone) => h('div', { className: 'aac-row', style: C.row, key },
        h('span', { style: C.label }, label),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('input', {
            type: 'checkbox',
            role: 'switch',
            'aria-checked': form[key] === true,
            'aria-label': label,
            className: 'aac-switch' + (tone ? ' aac-switch--' + tone : ''),
            checked: form[key] === true,
            disabled: formLocked,
            onChange: (e) => updateForm({ [key]: e.target.checked }),
          }),
          h('span', { style: { fontSize: 12, opacity: 0.7, minWidth: 24, textAlign: 'right' } },
            form[key] === true ? '开' : '关')))

      const errorBox = (message, retryFn, label) => h('div', { role: 'alert', style: C.errorBox },
        h('div', null, message),
        retryFn ? h('button', {
          type: 'button', style: { ...C.btnGhost, justifySelf: 'start' }, disabled: anyBusy,
          onClick: () => { dismissConfirm(); retryFn() },
        }, label || '重试') : null)

      const resultActionLabel = (action) => {
        if (action === 'skip') return '跳过'
        if (action === 'defer') return '延后'
        if (action === 'delete') {
          if (resultMeta.preview) return resultMeta.trashDays > 0 ? '计划移入隔离区' : '计划删除（永久释放空间）'
          return resultMeta.trashDays > 0 ? '已移入隔离区' : '已永久删除'
        }
        return String(action || '—')
      }

      return h('div', { className: 'aac-panel', style: { display: 'grid', gap: 16 } },
        h('style', null, STYLE),
        h('div', { style: C.card },
          h('div', { style: { display: 'grid', gap: 12 } },
            h('div', { style: { ...C.row, flexWrap: 'wrap', alignItems: 'flex-start' } },
              h('div', { style: C.section }, '自动归档清理'),
              h('div', { style: C.hint }, `数据目录：${state.home || '(未知)'}`)),
            state.error ? errorBox(`读取配置失败：${state.error}`, refreshAll, '重试读取') : null,
            state.configErrors.length > 0 ? h('div', { role: 'alert', style: C.warnBox },
              h('div', { style: { fontWeight: 600 } }, '配置里的保护项有错误，自动清理会失败关闭：'),
              ...state.configErrors.map((err, index) => h('div', { key: index, style: { wordBreak: 'break-word' } }, '• ' + err))) : null,
            ...SWITCHES.map(([k, label, tone]) => toggle(k, label, tone)),
            h('div', { style: C.hint }, '必须打开「启用闲置删除」，「闲置天数」才会生效；归档会话不走这条，仍由宽限期负责。'),
            ...NUMBERS.map(([k, label, hint]) => num(k, label, hint)),
            h('div', { style: { display: 'grid', gap: 6 } },
              h('span', { style: C.label }, '白名单 · 会话 ID（正则，始终按正则处理；一行一个，命中就不会被自动清理）'),
              h('textarea', {
                style: C.area, value: form.protectIds || '', 'aria-label': '白名单 · 会话 ID（正则）',
                disabled: formLocked,
                onChange: (e) => updateForm({ protectIds: e.target.value }),
              })),
            h('div', { style: { display: 'grid', gap: 6 } },
              h('span', { style: C.label }, '白名单 · 工作区标题（正则，一行一个，命中就不会被自动清理）'),
              h('textarea', {
                style: C.area, value: form.protectTitles || '', 'aria-label': '白名单 · 工作区标题（正则）',
                disabled: formLocked,
                onChange: (e) => updateForm({ protectTitles: e.target.value }),
              })),
            h('div', { style: { display: 'grid', gap: 6 } },
              h('span', { style: C.label }, '白名单 · 工作区路径（一行一个；按字面量、不区分大小写，统一斜杠与末尾分隔符）'),
              h('textarea', {
                style: C.area, value: form.protectWorkspaces || '', 'aria-label': '白名单 · 工作区路径（字面量）',
                disabled: formLocked,
                onChange: (e) => updateForm({ protectWorkspaces: e.target.value }),
              })),
            h('div', { style: { display: 'grid', gap: 6 } },
              h('span', { style: C.label }, 'Webhook（可选：每轮有删除就 POST 一段 JSON 摘要，留空关闭）'),
              h('input', {
                style: { ...C.area, minHeight: 0, height: 34 }, placeholder: 'https://example.com/hook',
                value: form.notifyWebhook || '', 'aria-label': 'Webhook 地址',
                disabled: formLocked,
                onChange: (e) => updateForm({ notifyWebhook: e.target.value }),
              })),
            h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
              h('button', { type: 'button', style: C.btn, disabled: anyBusy, onClick: save }, busy === 'save' ? '保存中…' : '保存'),
              dirty ? h('span', { style: C.warn }, '有未保存的修改：预览/执行按已保存配置，不包含未保存修改') : null,
              h('button', { type: 'button', style: C.btnGhost, disabled: anyBusy || !dirty, onClick: discardChanges }, '放弃修改'),
              h('button', {
                type: 'button', style: C.btnSecondary, disabled: anyBusy,
                onClick: () => {
                  updateForm({ enabled: true, dryRun: true })
                  setStatus({ tone: 'warn', text: '已填入“总开关开 + dryRun”，尚未保存；点保存后才会生效。' })
                },
              }, '只观察模式')),
            h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
              h('button', {
                type: 'button', style: C.btnInfo, disabled: anyBusy,
                onClick: () => { dismissConfirm(); doClean('preview') },
              }, busy === 'preview' ? '预览中…' : '预览一次'),
              h('button', { type: 'button', style: C.btnDanger, disabled: anyBusy, onClick: onRunClick },
                busy === 'run' ? '清理中…' : confirmRun ? '确认清理' : '立即清理'),
              h('button', {
                type: 'button', style: C.btnGhost, disabled: anyBusy,
                onClick: doNotifyTest,
              }, busy === 'notify' ? '发送中…' : '测试通知'),
              h('button', {
                type: 'button', style: C.btnGhost, disabled: anyBusy,
                onClick: doFix,
              }, busy === 'fix' ? '修复中…' : '修复')),
            h('div', { style: C.hint }, '「预览一次」按已保存配置且永远不删，不包含未保存修改。'),
            h('div', { style: C.hint }, '「立即清理」按已保存配置执行：忽略 dryRun 与执行窗口，但仍遵守白名单、宽限期、keepRecent、恢复保护期、活跃/当前会话保护及单轮上限。'),
            h('div', { style: C.hint }, '「移入隔离区」暂不释放空间，隔离区过期或手动清空后不可恢复；「永久删除」立即释放空间。只有隔离区保留天数为 0 或手动永久删除时才立即删除。'),
            h('div', { style: C.hint }, '「测试通知」使用已保存的 Webhook 配置，不包含未保存修改。'),
            fieldErrors.length > 0 ? h('div', { role: 'alert', style: C.errorBox },
              h('div', { style: { fontWeight: 600 } }, '请修正以下字段错误后再保存：'),
              ...fieldErrors.map((err, index) => h('div', { key: index, style: { wordBreak: 'break-word' } }, '• ' + err))) : null,
            status ? h('div', {
              className: 'aac-status',
              role: status.tone === 'error' ? 'alert' : 'status',
              'aria-live': status.tone === 'error' ? 'assertive' : 'polite',
              style: status.tone === 'error' ? C.bad : C[status.tone] || C.hint,
            }, status.text) : null,
            logs.length > 0 ? h('pre', {
              style: { maxHeight: 180, overflow: 'auto', fontSize: 12, lineHeight: 1.5, margin: 0, padding: 10,
                borderRadius: 8, background: 'color-mix(in srgb, currentColor 6%, transparent)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
            }, logs.join('\n')) : null,
            details.length > 0 ? h('div', { style: { display: 'grid', gap: 4, maxHeight: 220, overflow: 'auto', fontSize: 12 } },
              ...details.map((d, i) => h('div', { style: { ...C.hint, wordBreak: 'break-word' }, key: String(d.id) + '-' + i },
                `${resultActionLabel(d.action)} · ${d.id || '—'} · ${d.workspace || '—'}${d.size !== undefined ? ' · ' + fmtSize(d.size) : ''} · ${d.reason || '—'}`))) : null))

        , h('div', { style: C.card },
          h('div', { style: { display: 'grid', gap: 8 } },
            h('div', { style: C.section }, '上一轮结果'),
            summary ? h('div', { style: { display: 'grid', gap: 6 } },
              h('div', { style: C.hint },
                `${fmtWhen(summary.at) || '—'} · 删除 ${Number(summary.deleted) || 0} 个 · ${fmtSize(summary.bytes)}`),
              summary.inGrace > 0 ? h('div', { style: C.hint },
                `宽限期内 ${summary.inGrace} 个${summary.nextDueAt ? ` · 最早 ${fmtWhen(summary.nextDueAt)} 到期` : ''}（宽限期是安全机制，立即清理不会绕过）`) : null,
              summary.reasons && describeReasons(summary.reasons) ? h('div', { style: C.hint },
                '跳过/未处理：' + describeReasons(summary.reasons)) : null)
              : h('div', { style: C.hint }, '还没有清理结果。')))

        , h('div', { style: C.card },
          h('div', { style: { display: 'grid', gap: 8 } },
            h('div', { style: C.section }, '最近清理'),
            history.error ? errorBox(`读取清理历史失败：${history.error}`, loadHistory, '重试读取历史') : null,
            !historyData && history.loading ? h('div', { style: C.hint }, '正在读取清理历史…') : null,
            history.loading && historyData ? h('div', { style: C.hint }, '刷新中…') : null,
            !history.error && historyData && historyData.length === 0 ? h('div', { style: C.hint }, '还没有清理历史记录。') : null,
            historyData && historyData.length > 0 ? h('div', { style: { display: 'grid', gap: 4 } },
              ...historyData.slice(-5).reverse().map((item, i) => h('div', { style: C.hint, key: String(item.at) + '-' + i },
                `${fmtWhen(item.at) || '—'} · 删 ${Number(item.deleted) || 0} 个 · ${fmtSize(item.bytes)}${item.idle ? `（闲置 ${item.idle}）` : ''}`))) : null))

        , h('div', { style: C.card },
          h('div', { style: { display: 'grid', gap: 8 } },
            h('div', { style: { ...C.row, flexWrap: 'wrap', alignItems: 'flex-start' } },
              h('div', { style: C.section }, '手动清理（最旧的在前）'),
              candsData ? h('div', { style: C.hint },
                `共 ${candsData.length} 个候选${candsData.length > 20 ? (showAllCands ? '；已展开全部' : '；默认显示前 20 条') : ''}`) : null),
            h('div', { style: C.hint }, '勾选后点「删除所选」：按已保存配置执行，绕过白名单 / keepRecent / 单轮上限 / 执行窗口，但仍保护当前会话和最近写入的会话，并遵守隔离规则。'),
            savedTrashDays === 0 ? h('div', { style: C.warn }, '当前已保存的隔离区保留天数为 0：手动删除会直接永久删除，不走隔离区，无法恢复。') : null,
            cands.error ? errorBox(`读取候选失败：${cands.error}`, loadCands, '重试读取候选') : null,
            !candsData && cands.loading ? h('div', { style: C.hint }, '正在读取候选会话…') : null,
            cands.loading && candsData ? h('div', { style: C.hint }, '刷新中…') : null,
            !cands.error && candsData && candsData.length === 0 ? h('div', { style: C.hint }, '没有可手动清理的会话。') : null,
            candsData && candsData.length > 0 ? h('div', { style: { display: 'grid', gap: 4 } },
              ...(showAllCands ? candsData : candsData.slice(0, 20)).map((c) => h('label', {
                className: 'aac-row', style: { ...C.row, justifyContent: 'flex-start', gap: 8, cursor: 'pointer' }, key: c.id,
              },
                h('input', {
                  type: 'checkbox', checked: picked[c.id] === true, 'aria-label': `选择会话 ${c.id}`,
                  onChange: (e) => {
                    dismissConfirm()
                    setPicked((prev) => {
                      const next = { ...prev }
                      if (e.target.checked) next[c.id] = true
                      else delete next[c.id]
                      return next
                    })
                  },
                }),
                h('span', { style: { fontSize: 13, wordBreak: 'break-word' } },
                  `${c.id} · ${c.workspace || '—'} · ${Number.isFinite(Number(c.ageDays)) ? Number(c.ageDays) : '—'} 天没动 · ${fmtSize(c.size)}${c.archived ? ' · 已归档' : ''}`)))) : null,
            candsData && candsData.length > 20 ? h('div', null,
              h('button', {
                type: 'button', style: C.btnGhost, disabled: anyBusy,
                onClick: () => { dismissConfirm(); setShowAllCands((v) => !v) },
              }, showAllCands ? '收起（仅显示前 20 条）' : `共 ${candsData.length} 条，显示全部`)) : null,
            h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
              h('button', { type: 'button', style: C.btnDanger, disabled: anyBusy, onClick: onDeleteClick },
                busy === 'delete' ? '删除中…' : confirmDelete ? '确认删除所选' : '删除所选'),
              h('span', { style: C.hint }, selectedIds.length > 0 ? `已选 ${selectedIds.length} 个` : '未选择'),
              h('button', {
                type: 'button', style: C.btnGhost, disabled: anyBusy,
                onClick: () => { dismissConfirm(); loadCands() },
              }, '刷新候选'))))

        , h('div', { style: C.card },
          h('div', { style: { display: 'grid', gap: 8 } },
            h('div', { style: { ...C.row, flexWrap: 'wrap' } },
              h('div', { style: C.section }, '当前概况'),
              h('button', {
                type: 'button', style: C.btnGhost, disabled: anyBusy || stats.loading,
                onClick: () => { dismissConfirm(); refreshAfterAction() },
              }, stats.loading ? '刷新中…' : '刷新概况')),
            stats.error ? errorBox(`读取概况失败：${stats.error}`, loadStats, '重试读取概况') : null,
            !statsData && stats.loading ? h('div', { style: C.hint }, '正在读取当前概况…') : null,
            statsData ? h('div', { style: { display: 'grid', gap: 6 } },
              h('div', { style: C.hint },
                `会话 ${Number(statsData.sessions) || 0} 个 · 已归档 ${Number(statsData.archived) || 0} 个 · 占用约 ${fmtSize(statsData.totalBytes)}`),
              h('div', { style: C.hint },
                `最早 ${statsData.oldest ? fmtWhen(statsData.oldest) : '—'} · 最近 ${statsData.newest ? fmtWhen(statsData.newest) : '—'}`),
              h('div', { style: C.hint },
                `磁盘剩余 ${statsData.freeBytes == null ? '未知' : fmtSize(statsData.freeBytes)} · 隔离区 ${Number(statsData.trashItems) || 0} 个 / ${fmtSize(statsData.trashBytes)}`),
              Number(statsData.invalidTrashItems) > 0 ? h('div', { style: C.warn },
                `其中损坏的隔离区条目 ${Number(statsData.invalidTrashItems)} 个（不可恢复，可永久删除）。`) : null) : null,
            !statsData && !stats.loading && !stats.error ? h('div', { style: C.hint }, '暂无概况数据。') : null))

        , h('div', { style: C.card },
          h('div', { style: { display: 'grid', gap: 10 } },
            h('div', { style: { ...C.row, flexWrap: 'wrap', alignItems: 'flex-start' } },
              h('div', { style: { display: 'grid', gap: 4 } },
                h('div', { style: C.section }, '隔离区'),
                trashData ? h('div', { style: C.hint },
                  `共 ${trashData.totalItems} 条，占用 ${fmtSize(trashData.totalBytes)}${trashData.totalItems > 20 ? (showAllTrash ? '；已展开全部' : '；默认显示前 20 条') : ''}`) : null),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                trash.loading && trashData ? h('span', { style: C.hint }, '刷新中…') : null,
                h('button', {
                  type: 'button', style: C.btnDanger,
                  disabled: anyBusy || !trashData || trashData.totalItems === 0,
                  'aria-label': confirmEmpty ? '确认清空隔离区' : '清空隔离区',
                  onClick: onEmptyTrashClick,
                }, busy === 'purge-all' ? '清空中…' : confirmEmpty ? '确认清空隔离区' : '清空隔离区'))),
            trash.error ? errorBox(`读取隔离区失败：${trash.error}`, loadTrash, '重试读取隔离区') : null,
            confirmEmpty && trashData ? h('div', { role: 'alert', 'aria-live': 'assertive', style: C.dangerBox },
              `危险：将永久删除全部 ${trashData.totalItems} 个条目，共 ${fmtSize(trashData.totalBytes)}，不可恢复，也无法从系统回收站找回。再点一次「确认清空隔离区」执行。`) : null,
            !trashData && trash.loading ? h('div', { style: C.hint }, '正在读取隔离区…') : null,
            !trash.error && trashData && trashData.items.length === 0 ? h('div', { style: C.hint },
              '隔离区是空的。把「隔离区保留天数」设成大于 0，删除的会话会先放这里，过期才真删。') : null,
            trashData && trashData.items.length > 0 ? h('div', { style: { display: 'grid', gap: 6 } },
              ...(showAllTrash ? trashData.items : trashData.items.slice(0, 20)).map((item) => {
                const name = String(item.name || '')
                const isConfirmRestore = !!(confirm && confirm.kind === 'restore' && confirm.name === name)
                const isConfirmPurge = !!(confirm && confirm.kind === 'purge-one' && confirm.name === name)
                const heading = item.valid === false ? `损坏条目 ${name}` : (item.id || name)
                return h('div', { key: name, className: 'aac-row', style: { display: 'grid', gap: 6, padding: '8px 10px' } },
                  h('div', { style: { ...C.row, alignItems: 'flex-start', flexWrap: 'wrap' } },
                    h('div', { style: { display: 'grid', gap: 3, minWidth: 0 } },
                      h('div', { style: { fontSize: 13, wordBreak: 'break-word' } },
                        `${heading} · ${item.workspace || '—'} · ${Number.isFinite(Number(item.ageDays)) ? Number(item.ageDays) : '—'} 天前 · ${fmtSize(item.size)}`),
                      item.valid === false ? h('div', { style: C.bad }, `不可恢复：${item.reason || '隔离区条目损坏'}`) : null,
                      item.valid !== false && item.legacy ? h('span', {
                        style: { ...C.hint, alignSelf: 'start', border: '1px solid var(--dsh-border, rgba(127,127,127,.35))', borderRadius: 6, padding: '1px 6px' },
                      }, '旧格式') : null),
                    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                      item.valid !== false ? h('button', {
                        type: 'button', style: C.btnGhost, disabled: anyBusy,
                        'aria-label': isConfirmRestore ? `确认恢复 ${heading}` : `恢复 ${heading}`,
                        onClick: () => onRestoreClick(item),
                      }, busy === 'restore:' + name ? '恢复中…' : isConfirmRestore ? '确认恢复' : '恢复') : null,
                      h('button', {
                        type: 'button', style: C.btnDanger, disabled: anyBusy,
                        'aria-label': isConfirmPurge ? `确认永久删除 ${name}` : `永久删除 ${name}`,
                        onClick: () => onPurgeOneClick(item),
                      }, busy === 'purge-one:' + name ? '删除中…' : isConfirmPurge ? '确认永久删除' : '永久删除'))),
                  isConfirmPurge ? h('div', { role: 'alert', style: C.errorBox },
                    `确认永久删除 ${name}（${item.valid === false ? '损坏条目' : (item.id || name)}，${fmtSize(item.size)}）？不可恢复，也无法从系统回收站找回。`) : null)
              })) : null,
            trashData && trashData.totalItems > 20 ? h('div', null,
              h('button', {
                type: 'button', style: C.btnGhost, disabled: anyBusy,
                onClick: () => { dismissConfirm(); setShowAllTrash((v) => !v) },
              }, showAllTrash ? '收起（仅显示前 20 条）' : `共 ${trashData.totalItems} 条，显示全部`)) : null)))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'auto-archive-cleaner', order: 460, label: '自动归档清理',
        }, function Wrapped() { return h(SettingsBoundary, null, h(SettingsSection)) }))
      },
    }
  },
})

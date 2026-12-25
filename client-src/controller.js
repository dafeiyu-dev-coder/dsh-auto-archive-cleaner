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

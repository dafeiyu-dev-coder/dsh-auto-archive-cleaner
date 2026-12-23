// 设置面板的唯一有状态 hook：配置加载/保存、独立读取通道、二次确认与所有动作。
// 请求顺序、轮询、竞态保护与确认文案均沿用原实现。
// 手动清理候选的排序方式：值会原样作为 /candidates?sort= 的参数，默认保持旧的“最旧在前”。
const CAND_SORT_OPTIONS = [
  ['age-desc', '最旧在前'],
  ['size-desc', '体积从大到小'],
  ['size-asc', '体积从小到大'],
]

function useCleanerController() {
  const [state, setState] = React.useState({ loading: true, config: null, home: '', error: '', configErrors: [] })
  const [form, setForm] = React.useState(null)
  const [savedForm, setSavedForm] = React.useState(null)
  // 外部整体替换表单（丢弃修改、服务端回填、保存归一化）时递增，让数字框即使数值没变也重置草稿。
  const [formEpoch, setFormEpoch] = React.useState(0)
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
  const [candSort, setCandSort] = React.useState('age-desc')
  const [trash, setTrash] = React.useState({ loading: true, error: '', data: null })
  const [stats, setStats] = React.useState({ loading: true, error: '', data: null })
  const [history, setHistory] = React.useState({ loading: true, error: '', data: null })
  const [cands, setCands] = React.useState({ loading: true, error: '', data: null, total: null })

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

  // /candidates 只返回当前排序的前 100 条，不能拿返回列表判断勾选是否仍然存在。
  // 因此所有刷新（排序切换、刷新候选、动作后的 refreshAfterAction）默认保留全部已选 id，
  // 包括不在前 100 条内的隐藏勾选；失效 id 由删除接口兜底，删除完成后再清理勾选。
  const loadCands = async (sort, keepPicked = true) => {
    const wanted = CAND_SORT_OPTIONS.some(([value]) => value === sort) ? sort : candSort
    const mine = ++seq.current.cands
    setCands((prev) => ({ ...prev, loading: true, error: '' }))
    try {
      const j = await getJson('/candidates?sort=' + encodeURIComponent(wanted))
      if (mine !== seq.current.cands) return
      const items = Array.isArray(j.items) ? j.items : []
      // 新后端会返回截断前的总候选数 total；旧后端没有该字段时退回已返回条数，不能把它当总数展示。
      const totalRaw = Number(j.total)
      const total = j.total != null && Number.isFinite(totalRaw) && totalRaw >= items.length ? Math.floor(totalRaw) : items.length
      setCands({ loading: false, error: '', data: items, total })
      // 只有服务端确认了这次请求，才切换高亮：失败时旧列表仍对应旧的排序方式。
      setCandSort(wanted)
      // 读取失败时不动已有勾选。只有调用方显式传 keepPicked=false 时才按返回列表裁剪勾选；
      // 默认（含普通刷新与动作后刷新）保留全部勾选，避免截断后的前 100 条误删隐藏选项。
      if (!keepPicked) setPicked((prev) => {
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
      const acceptedPatch = savedPatch || checked.patch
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
        // 服务端已回传确认值（saved）时，即使 /state 尚未读到一致配置也不算未生效：
        // 本地已采用确认值，等热重载完成后刷新概况即可。
        setStatus({
          tone: 'ok',
          text: applied ? '已保存，插件会重新加载生效。' : '已保存，插件会重新加载生效；服务端确认值已采用，稍后可刷新查看。',
        })
      } else {
        setStatus({ tone: 'warn', text: '配置已保存，但暂时没有读到刷新后的服务端配置；当前显示刚保存的值，稍后可重试读取。' })
      }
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
      // 没拿到服务端响应（网络/读取失败）时保留勾选，方便直接重试；
      // 成功或收到明确失败响应时已在上面清理勾选。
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

  const toggleCandidate = (item, checked) => {
    dismissConfirm()
    setPicked((prev) => {
      const next = { ...prev }
      if (checked) next[item.id] = true
      else delete next[item.id]
      return next
    })
  }

  const preview = () => {
    dismissConfirm()
    doClean('preview')
  }

  const refreshCands = () => {
    dismissConfirm()
    loadCands()
  }

  const refreshStats = () => {
    dismissConfirm()
    refreshAfterAction()
  }

  const toggleShowAllCands = () => {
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
    picked, showAllTrash, showAllCands, candSort, trash, stats, history, cands, formEpoch,
    dirty, anyBusy, savedTrashDays, selectedIds, confirmRun, confirmDelete, confirmEmpty, formLocked,
    refreshAll, loadTrash, loadStats, loadHistory, loadCands, refreshAfterAction,
    updateForm, discardChanges, save, doClean, doDelete, doRestore, doPurgeOne, doPurgeAll, doNotifyTest, doFix,
    onRunClick, onDeleteClick, onRestoreClick, onPurgeOneClick, onEmptyTrashClick,
    dismissConfirm, toggleCandidate, toggleShowAllCands, toggleShowAllTrash, changeCandSort,
    preview, refreshCands, refreshStats, applyObserveMode, resultActionLabel,
  }
}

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
      backoff: '退避重试中', orphan: '目录里没有会话日志', failed: '删除失败', overLimit: '超过单轮上限',
    }
    const describeReasons = (reasons) => Object.keys(REASON_LABELS)
      .filter((key) => reasons && Number(reasons[key]) > 0)
      .map((key) => `${REASON_LABELS[key]} ${Number(reasons[key])} 个`)
      .join('、')

    const C = {
      card: { border: '1px solid var(--dsh-border, rgba(127,127,127,.25))', borderRadius: 10, padding: 16, display: 'grid', gap: 14,
        background: 'color-mix(in srgb, Canvas 94%, transparent)', backdropFilter: 'blur(8px)' },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
      label: { fontWeight: 500 },
      hint: { fontSize: 12, opacity: 0.65, lineHeight: 1.5 },
      num: { width: 110, padding: '6px 8px', borderRadius: 8, border: '1px solid var(--dsh-border, rgba(127,127,127,.35))', background: 'transparent', color: 'inherit' },
      area: { width: '100%', minHeight: 60, padding: 8, borderRadius: 8, border: '1px solid var(--dsh-border, rgba(127,127,127,.35))', background: 'transparent', color: 'inherit', fontFamily: 'inherit' },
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
      ok: { color: '#2e9e5b', fontSize: 13 },
      bad: { color: '#d9534f', fontSize: 13 },
      section: { fontWeight: 600, marginTop: 4 },
    }

    const LIMITS = {
      intervalMinutes: [1, 10080],
      startupDelaySeconds: [0, 86400],
      graceHours: [0, 87600],
      maxDeletesPerRun: [0, 100000],
      idleDays: [0, 3650],
      autoArchiveDays: [0, 3650],
      keepRecent: [0, 1000],
      trashDays: [0, 3650],
      maxTotalMB: [0, 1048576],
      maxTotalGB: [0, 1024],
      minFreeGB: [0, 1024],
      runHoursStart: [-1, 23],
      runHoursEnd: [-1, 23],
      protectActiveMinutes: [0, 1440],
    }

    const NUMBERS = [
      ['intervalMinutes', '检查间隔（分钟）'],
      ['startupDelaySeconds', '启动后延迟（秒）'],
      ['graceHours', '归档宽限期（小时）'],
      ['maxDeletesPerRun', '单轮最多删（0=只看不删）'],
      ['autoArchiveDays', '自动归档：多少天没动（0=关闭）'],
      ['idleDays', '闲置天数（0=关闭，需先开上面的开关）'],
      ['keepRecent', '最近 N 个会话不按闲置规则删'],
      ['trashDays', '隔离区保留天数（0=直接删除，不隔离）'],
      ['maxTotalMB', '会话总量上限（MB，0=关闭）'],
      ['maxTotalGB', '会话总量上限（GB，0=关闭，优先于 MB）'],
      ['minFreeGB', '磁盘剩余下限（GB，0=关闭）'],
      ['runHoursStart', '执行窗口开始小时（-1=全天，需和结束小时都填）'],
      ['runHoursEnd', '执行窗口结束小时（-1=全天，需和开始小时都填）'],
      ['protectActiveMinutes', '删除前保护：最近 N 分钟有写入就跳过（0=关闭）'],
    ]

    const SWITCHES = [
      ['enabled', '总开关（关闭后不再定时清理，手动按钮仍可用）', 'primary'],
      ['dryRun', 'dryRun（定时清理只看不删）', 'warn'],
      ['idleIncludeActive', '启用闲置删除（只作用于未归档会话）', 'danger'],
      ['notifyWebhookIncludeIds', 'Webhook 摘要里附带被删会话 id（默认关，注意隐私）', 'warn'],
    ]

    function lineToArray(text) {
      return String(text || '').split('\n').map((s) => s.trim()).filter(Boolean)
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
      const [state, setState] = React.useState({ loading: true, config: null, home: '', error: '' })
      const [form, setForm] = React.useState(null)
      const [status, setStatus] = React.useState('')
      const [logs, setLogs] = React.useState([])
      const [trash, setTrash] = React.useState([])
      const [stats, setStats] = React.useState(null)
      const [history, setHistory] = React.useState([])
      const [cands, setCands] = React.useState([])
      const [picked, setPicked] = React.useState({})
      const [busy, setBusy] = React.useState(false)
      const [confirmRun, setConfirmRun] = React.useState(false)
      const [confirmDelete, setConfirmDelete] = React.useState(false)
      const [details, setDetails] = React.useState([])
      const [reasons, setReasons] = React.useState({})
      const [summary, setSummary] = React.useState(null)

      React.useEffect(() => {
        if (!confirmRun && !confirmDelete) return
        const timer = setTimeout(() => { setConfirmRun(false); setConfirmDelete(false) }, 4000)
        return () => clearTimeout(timer)
      }, [confirmRun, confirmDelete])

      const reloadState = (attempt = 0) => {
        fetch(`${API}/state`, { credentials: 'same-origin' })
          .then((r) => r.json())
          .then((j) => {
            if (!j || !j.ok) throw new Error('state unavailable')
            goApply(j)
          })
          .catch(() => {
            // 插件重载瞬间可能 404，稍后再试几次
            if (attempt < 2) {
              setTimeout(() => reloadState(attempt + 1), 1500)
              return
            }
            setState({ loading: false, config: null, home: '', error: '无法读取插件状态（已自动重试）' })
          })
      }

      const goApply = (j) => {
        setState({ loading: false, config: j.config, home: j.home || '', error: '' })
        setSummary(j.lastSummary || null)
        setForm({
          ...j.config,
          protectIds: (j.config.protect && j.config.protect.ids ? j.config.protect.ids : []).join('\n'),
          protectWorkspaces: (j.config.protect && j.config.protect.workspaces ? j.config.protect.workspaces : []).join('\n'),
        })
      }

      const loadTrash = () => {
        fetch(`${API}/trash`, { credentials: 'same-origin' })
          .then((r) => r.json())
          .then((j) => { if (j && j.ok) setTrash(j.items || []) })
          .catch(() => {})
      }

      const loadStats = () => {
        fetch(`${API}/stats`, { credentials: 'same-origin' })
          .then((r) => r.json())
          .then((j) => { if (j && j.ok) setStats(j) })
          .catch(() => {})
      }

      const loadHistory = () => {
        fetch(`${API}/history`, { credentials: 'same-origin' })
          .then((r) => r.json())
          .then((j) => { if (j && j.ok) setHistory(j.history || []) })
          .catch(() => {})
      }

      const loadCands = () => {
        fetch(`${API}/candidates`, { credentials: 'same-origin' })
          .then((r) => r.json())
          .then((j) => {
          if (!j || !j.ok) return
          const items = j.items || []
          setCands(items)
          setPicked((prev) => {
            const alive = new Set(items.map((x) => x.id))
            const next = {}
            for (const [id, on] of Object.entries(prev)) if (on && alive.has(id)) next[id] = true
            return next
          })
        })
          .catch(() => {})
      }

      const deletePicked = () => {
        setConfirmDelete(false)
        const ids = Object.keys(picked).filter((id) => picked[id])
        if (ids.length === 0) { setStatus('先勾选要删的会话'); return }
        setBusy(true)
        fetch(`${API}/delete`, {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids }),
        })
          .then((r) => r.json())
          .then((j) => {
            setBusy(false)
            if (j && j.ok) {
              let msg = `已删除 ${j.deleted} 个`
              if (j.skipped) msg += `（${j.skipped} 个最近有写入，已跳过）`
              if (j.skippedCurrent) msg += `（${j.skippedCurrent} 个是当前正在使用的会话，已跳过）`
              setStatus(msg)
              setPicked({}); setLogs(j.logs || [])
            }
            else setStatus(`删除失败：${(j && j.error) || '未知错误'}`)
            loadCands(); loadStats(); loadTrash(); loadHistory()
          })
          .catch((e) => { setBusy(false); setStatus(`删除失败：${String(e && e.message || e)}`) })
      }

      const restore = (name) => {
        setBusy(true)
        fetch(`${API}/restore`, {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name }),
        })
          .then((r) => r.json())
          .then((j) => {
            setBusy(false)
            setStatus(j && j.ok ? '已恢复' : `恢复失败：${(j && j.error) || '未知错误'}`)
            loadTrash(); loadStats(); loadCands(); loadHistory()
          })
          .catch((e) => { setBusy(false); setStatus(`恢复失败：${String(e && e.message || e)}`) })
      }

      React.useEffect(() => {
        reloadState()
        loadTrash()
        loadStats()
        loadHistory()
        loadCands()
      }, [])

      if (state.loading) return h('div', { style: C.card }, h('div', null, '正在读取配置…'))
      if (state.error) {
        return h('div', { style: C.card, display: 'grid', gap: 10 },
          h('div', { style: C.bad }, `读取失败：${state.error}`),
          h('button', { style: C.btnGhost, onClick: () => window.location.reload() }, '重新加载页面'))
      }
      if (!form) return null

      const set = (key, value) => setForm((prev) => ({ ...prev, [key]: value }))

      const save = () => {
        setBusy(true)
        setStatus('')
        const hook = String(form.notifyWebhook || '').trim()
        if (hook && !/^https?:\/\//i.test(hook)) { setBusy(false); setStatus('Webhook 必须以 http:// 或 https:// 开头'); return }
        const patch = {
          enabled: form.enabled === true,
          dryRun: form.dryRun === true,
          idleIncludeActive: form.idleIncludeActive === true,
          notifyWebhookIncludeIds: form.notifyWebhookIncludeIds === true,
          protect: {
            ids: lineToArray(form.protectIds),
            workspaces: lineToArray(form.protectWorkspaces),
          },
          notifyWebhook: hook,
        }
        for (const [key] of NUMBERS) {
          const [lo, hi] = LIMITS[key] || [0, Infinity]
          const n = Number(form[key])
          patch[key] = Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : 0))
        }
        fetch(`${API}/config`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        })
          .then((r) => r.json())
          .then((j) => {
            setBusy(false)
            if (j && j.ok) { setStatus('已保存，插件会重新加载生效'); setTimeout(reloadState, 1200) }
            else setStatus(`保存失败：${(j && j.error) || '未知错误'}`)
          })
          .catch((e) => { setBusy(false); setStatus(`保存失败：${String(e && e.message || e)}`) })
      }

      const act = (action) => {
        setBusy(true)
        setStatus('')
        fetch(`${API}/${action}`, {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
          .then((r) => r.json())
          .then((j) => {
            setBusy(false)
            if (j && j.ok) {
              setLogs(j.logs || []); setDetails(j.details || []); setReasons(j.reasons || {})
              const inGrace = Number(j.inGrace) || 0
              const dueText = j.nextDueAt ? `，最早 ${fmtWhen(j.nextDueAt)} 到期` : ''
              if (action === 'preview') {
                const wouldDelete = (j.details || []).filter((d) => d.action === 'delete').length
                if (wouldDelete > 0) setStatus(`已预览：${wouldDelete} 个会话满足清理条件${inGrace > 0 ? `，另有 ${inGrace} 个仍在宽限期内` : ''}；本轮没有删除`)
                else if (inGrace > 0) setStatus(`已预览（没有删除）：${inGrace} 个归档会话仍在宽限期内${dueText}`)
                else setStatus('已预览（没有删除）')
              } else if ((Number(j.deleted) || 0) > 0) {
                setStatus(`已清理完成：删除 ${j.deleted} 个（${fmtSize(j.bytes)}）`)
              } else if (inGrace > 0) {
                setStatus(`本次没有删除：${inGrace} 个归档会话仍在宽限期内${dueText}`)
              } else {
                const skipped = describeReasons(j.reasons)
                setStatus(`本次没有删除：${skipped || (j.logs && j.logs[0]) || '当前没有满足清理条件的会话'}`)
              }
              loadStats(); loadTrash(); loadCands(); loadHistory(); setTimeout(reloadState, 400)
            }
            else setStatus(`失败：${(j && j.error) || '未知错误'}`)
          })
          .catch((e) => { setBusy(false); setStatus(`失败：${String(e && e.message || e)}`) })
      }

      const num = (key, label) => h('div', { className: 'aac-row', style: C.row, key },
        h('span', { style: C.label }, label),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          h('button', {
            className: 'aac-step', type: 'button',
            onClick: () => {
              const [lo] = LIMITS[key] || [0, Infinity]
              set(key, Math.max(lo, (Number(form[key]) || 0) - 1))
            },
          }, '−'),
          h('input', {
            style: C.num, type: 'number',
            min: LIMITS[key] ? LIMITS[key][0] : 0,
            max: LIMITS[key] ? LIMITS[key][1] : undefined,
            value: form[key] ?? 0,
            onChange: (e) => {
              const text = e.target.value
              if (text === '' || text === '-') { set(key, text); return }
              const raw = Number(text)
              set(key, Number.isFinite(raw) ? raw : text)
            },
            onBlur: (e) => {
              const [lo, hi] = LIMITS[key] || [0, Infinity]
              const raw = Number(e.target.value)
              set(key, Math.min(hi, Math.max(lo, Number.isFinite(raw) ? raw : 0)))
            },
          }),
          h('button', {
            className: 'aac-step', type: 'button',
            onClick: () => {
              const [, hi] = LIMITS[key] || [0, Infinity]
              set(key, Math.min(hi, (Number(form[key]) || 0) + 1))
            },
          }, '+'),
        ))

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
            onChange: (e) => set(key, e.target.checked),
          }),
          h('span', { style: { fontSize: 12, opacity: 0.7, minWidth: 24, textAlign: 'right' } },
            form[key] === true ? '开' : '关')))

      return h('div', { className: 'aac-panel', style: { display: 'grid', gap: 16 } },
        h('style', null, STYLE),
        h('div', { style: C.card },
          h('div', { style: { display: 'grid', gap: 12 } },
            h('div', { style: C.section }, '自动归档清理'),
            h('div', { style: C.hint }, `数据目录：${state.home || '(未知)'}`),
            ...SWITCHES.map(([k, label, tone]) => toggle(k, label, tone)),
            h('div', { style: C.hint }, '必须打开「启用闲置删除」，「闲置天数」才会生效；归档会话不走这条，仍由宽限期负责。手动「立即清理」不受白名单限制。'),
            ...NUMBERS.map(([k, label]) => num(k, label)),
            h('div', { style: { display: 'grid', gap: 6 } },
              h('span', { style: C.label }, '白名单 · 会话 ID（正则，一行一个，命中就不会被自动删除）'),
              h('textarea', { style: C.area, value: form.protectIds, onChange: (e) => set('protectIds', e.target.value) })),
            h('div', { style: { display: 'grid', gap: 6 } },
              h('span', { style: C.label }, '白名单 · 工作区路径或标题（一行一个；路径按字面量、不区分大小写，标题可用正则）'),
              h('textarea', { style: C.area, value: form.protectWorkspaces, onChange: (e) => set('protectWorkspaces', e.target.value) })),
            h('div', { style: { display: 'grid', gap: 6 } },
              h('span', { style: C.label }, 'Webhook（可选：每轮有删除就 POST 一段 JSON 摘要，留空关闭）'),
              h('input', { style: { ...C.area, minHeight: 0, height: 34 }, placeholder: 'https://example.com/hook', value: form.notifyWebhook || '', onChange: (e) => set('notifyWebhook', e.target.value) })),
            h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
              h('button', { style: C.btn, disabled: busy, onClick: save }, busy ? '保存中…' : '保存'),
              h('button', {
                style: C.btnSecondary, disabled: busy,
                onClick: () => {
                  set('enabled', true); set('dryRun', true)
                  setStatus('已填入“总开关开 + dryRun”，点保存后生效')
                },
              }, '只观察模式'),
              h('button', { style: C.btnInfo, disabled: busy, onClick: () => act('preview') }, '预览一次'),
              h('button', {
                style: C.btnDanger, disabled: busy,
                onClick: () => {
                  if (!confirmRun) { setConfirmRun(true); setStatus('再点一次确认清理'); return }
                  setConfirmRun(false)
                  act('run')
                },
              }, confirmRun ? '确认清理' : '立即清理')),
            h('div', { style: C.hint }, '「预览一次」永远不删；「立即清理」无视 dryRun 直接删；手动删除不看白名单。'),
            status ? h('div', { className: 'aac-status', style: status.startsWith('已') || status.startsWith('本次没有删除') ? C.ok : C.bad }, status) : null,
            logs.length > 0 ? h('pre', {
              style: { maxHeight: 180, overflow: 'auto', fontSize: 12, lineHeight: 1.5, margin: 0, padding: 10,
                borderRadius: 8, background: 'color-mix(in srgb, currentColor 6%, transparent)' },
            }, logs.join('\n')) : null,
            details.length > 0 ? h('div', { style: { display: 'grid', gap: 4, maxHeight: 180, overflow: 'auto', fontSize: 12 } },
              ...details.slice(0, 30).map((d, i) => h('div', { style: C.hint, key: String(d.id) + '-' + i },
                (d.action === 'delete' ? '删 · ' : '跳过 · ') + d.id + ' · ' + (d.workspace || '—') + (d.action === 'delete' ? ' · ' + fmtSize(d.size) : '') + ' · ' + d.reason))) : null,
          )),
        summary ? h('div', { style: C.card },
          h('div', { style: { display: 'grid', gap: 8 } },
            h('div', { style: C.section }, '上一轮结果'),
            h('div', { style: C.hint }, new Date(summary.at).toLocaleString() + ' · 删除 ' + summary.deleted + ' 个 · ' + fmtSize(summary.bytes)),
            summary.inGrace > 0 ? h('div', { style: C.hint },
              `宽限期内 ${summary.inGrace} 个${summary.nextDueAt ? ` · 最早 ${fmtWhen(summary.nextDueAt)} 到期` : ''}（宽限期是安全机制，立即清理不会绕过）`) : null,
            summary.reasons ? h('div', { style: C.hint }, '跳过：白名单 ' + (summary.reasons.whitelist || 0) + ' · 活跃 ' + (summary.reasons.active || 0) + ' · 当前会话 ' + (summary.reasons.currentSession || 0) + ' · 超限 ' + (summary.reasons.overLimit || 0) + ' · 退避 ' + (summary.reasons.backoff || 0) + ' · 孤儿 ' + (summary.reasons.orphan || 0) + ' · 失败 ' + (summary.reasons.failed || 0)) : null,
          )) : null,
        history.length > 0 ? h('div', { style: C.card },
          h('div', { style: { display: 'grid', gap: 8 } },
            h('div', { style: C.section }, '最近清理'),
            ...history.slice(-5).reverse().map((item, i) => h('div', { style: C.hint, key: String(item.at) + i },
              `${new Date(item.at).toLocaleString()} · 删 ${item.deleted} 个 · ${fmtSize(item.bytes)}${item.idle ? `（闲置 ${item.idle}）` : ''}`)),
          )) : null,
        cands.length > 0 ? h('div', { style: C.card },
          h('div', { style: { display: 'grid', gap: 8 } },
            h('div', { style: C.section }, '手动清理（最旧的在前）'),
            h('div', { style: C.hint }, '勾选后点「删除所选」，会走隔离区和注册表清理；白名单不参与手动删除。'),
            ...cands.slice(0, 20).map((c) => h('label', { className: 'aac-row', style: { ...C.row, justifyContent: 'flex-start', gap: 8, cursor: 'pointer' }, key: c.id },
              h('input', { type: 'checkbox', checked: picked[c.id] === true, onChange: (e) => setPicked((prev) => ({ ...prev, [c.id]: e.target.checked })) }),
              h('span', { style: { fontSize: 13 } }, `${c.id} · ${c.workspace} · ${c.ageDays} 天没动 · ${fmtSize(c.size)}${c.archived ? ' · 已归档' : ''}`))),
            h('div', { style: { display: 'flex', gap: 10 } },
              h('button', {
                style: C.btnDanger, disabled: busy,
                onClick: () => {
                  const ids = Object.keys(picked).filter((id) => picked[id])
                  if (ids.length === 0) { setStatus('先勾选要删的会话'); return }
                  if (!confirmDelete) { setConfirmDelete(true); setStatus('再点一次确认删除'); return }
                  setConfirmDelete(false)
                  deletePicked()
                },
              }, confirmDelete ? '确认删除' : '删除所选'),
              h('button', { style: C.btnGhost, disabled: busy, onClick: loadCands }, '刷新候选')),
          )) : null,
        stats ? h('div', { style: C.card },
          h('div', { style: { display: 'grid', gap: 8 } },
            h('div', { style: C.section }, '当前概况'),
            h('div', { style: C.hint },
              `会话 ${stats.sessions} 个 · 已归档 ${stats.archived} 个 · 占用约 ${fmtSize(stats.totalBytes)}`),
            h('div', { style: C.hint },
              `最早 ${stats.oldest ? new Date(stats.oldest).toLocaleString() : '—'} · 最近 ${stats.newest ? new Date(stats.newest).toLocaleString() : '—'}`),
            h('div', { style: C.hint },
              `磁盘剩余 ${stats.freeBytes === null ? '未知' : fmtSize(stats.freeBytes)} · 隔离区 ${stats.trashItems} 个 / ${fmtSize(stats.trashBytes)}`),
            h('button', { style: C.btnGhost, onClick: () => { loadStats(); loadTrash(); loadHistory(); loadCands() } }, '刷新概况'),
          )) : null,
        h('div', { style: C.card },
          h('div', { style: { display: 'grid', gap: 10 } },
            h('div', { style: C.section }, '隔离区'),
            trash.length === 0
              ? h('div', { style: C.hint }, '隔离区是空的。把「隔离区保留天数」设成大于 0，删除的会话会先放这里，过期才真删。')
              : trash.slice(0, 20).map((item) => h('div', { className: 'aac-row', style: C.row, key: item.name },
                  h('span', { style: { fontSize: 13 } },
                    `${item.id} · ${item.workspace} · ${item.ageDays} 天前 · ${fmtSize(item.size)}`),
                  (item.legacy ? h('span', { style: C.hint }, '旧格式，到期自动清理') : h('button', { style: C.btnGhost, disabled: busy, onClick: () => restore(item.name) }, '恢复')))))),
      )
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

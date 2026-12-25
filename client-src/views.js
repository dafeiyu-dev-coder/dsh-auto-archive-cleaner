// 纯展示视图：状态、请求与确认逻辑全部来自 controller；这里只组合卡片与文案。
function RetryCallout({ message, onRetry, retryLabel, disabled }) {
  return h(Callout, { tone: 'error', role: 'alert' },
    h('div', null, message),
    onRetry ? h('div', { className: 'aac-callout__actions' },
      h(Button, { tone: 'ghost', disabled, onClick: onRetry }, retryLabel || '重试')) : null)
}

function LoadingScreen({ appearance }) {
  return h('div', { className: 'aac-panel aac-panel--standalone', 'data-appearance': appearance.mode, 'data-color-mode': appearance.resolved },
    h('style', null, STYLE),
    h('div', { className: 'aac-card aac-loading', role: 'status', 'aria-live': 'polite' },
      h(Spinner),
      h('span', null, '正在读取配置…')))
}

function LoadErrorScreen({ message, onRetry, appearance }) {
  return h('div', { className: 'aac-panel aac-panel--standalone', 'data-appearance': appearance.mode, 'data-color-mode': appearance.resolved },
    h('style', null, STYLE),
    h('div', { className: 'aac-card' },
      h(Callout, { tone: 'error', role: 'alert' }, message),
      h('div', { className: 'aac-actions' },
        h(Button, { tone: 'ghost', onClick: onRetry }, '重试读取'))))
}

const APPEARANCE_OPTIONS = [
  { value: 'system', label: '跟随系统', icon: 'system', title: '跟随系统外观' },
  { value: 'light', label: '白天', icon: 'sun', title: '白天模式（浅色）' },
  { value: 'dark', label: '夜晚', icon: 'moon', title: '夜晚模式（深色）' },
]

function AppearanceSwitcher({ appearance }) {
  const resolvedLabel = appearance.resolved === 'dark' ? '深色' : '浅色'
  const hint = appearance.mode === 'system'
    ? `跟随系统 · 当前${resolvedLabel}`
    : appearance.mode === 'light' ? '白天模式' : '夜晚模式'
  return h('div', { className: 'aac-appearance' },
    h('div', { className: 'aac-appearance__head' },
      h('span', { className: 'aac-appearance__caption' }, '外观'),
      h('span', { className: 'aac-appearance__hint', 'aria-live': 'polite' }, hint)),
    h('div', { className: 'aac-appearance__options', role: 'group', 'aria-label': '外观主题' },
      APPEARANCE_OPTIONS.map((option) => {
        const active = appearance.mode === option.value
        return h('button', {
          key: option.value,
          type: 'button',
          className: 'aac-appearance__btn' + (active ? ' is-active' : ''),
          'aria-pressed': active,
          title: option.value === 'system' ? `${option.title}（当前为${resolvedLabel}）` : option.title,
          onClick: () => appearance.setMode(option.value),
        }, h(Icon, { name: option.icon }), h('span', null, option.label))
      })))
}

// 调度状态可见但不夸大：只展示服务端真实给出的下次运行时间/运行态，旧后端无该字段时不显示。
function SchedulePill({ ctrl }) {
  const view = formatScheduleStatus(ctrl.state.schedule)
  if (!view) return null
  return h('span', {
    className: 'aac-schedule',
    title: view.title,
  }, h(Pill, { tone: view.tone, icon: 'clock' }, view.label))
}

function Hero({ ctrl, appearance }) {
  const cfg = ctrl.state.config || {}
  const enabled = cfg.enabled === true
  const dryRun = cfg.dryRun === true
  const restoreHours = Number(cfg.restoreProtectHours) || 0
  const home = ctrl.state.home || '(未知)'
  return h('header', { className: 'aac-hero' },
    h('div', { className: 'aac-hero__main' },
      h('div', { className: 'aac-hero__mark', 'aria-hidden': 'true' }, h(Icon, { name: 'archive' })),
      h('div', { className: 'aac-hero__copy' },
        h('div', { className: 'aac-eyebrow' }, 'AUTO ARCHIVE CLEANER'),
        h('h1', { className: 'aac-hero__title' }, '自动归档清理'),
        h('p', { className: 'aac-hero__subtitle' }, '按已保存配置定时检查已归档会话，保留宽限期与恢复保护，清理前先预览。'))),
    h('div', { className: 'aac-hero__meta' },
      h(AppearanceSwitcher, { appearance }),
      h('div', { className: 'aac-pill-row' },
        h(SchedulePill, { ctrl }),
        h(Pill, {
          tone: enabled ? 'success' : 'neutral',
          dot: true,
        }, enabled ? '已启用' : '已暂停'),
        h(Pill, {
          tone: dryRun ? 'accent' : 'neutral',
          icon: dryRun ? 'shield' : 'info',
        }, dryRun ? 'dryRun 开启' : 'dryRun 关闭'),
        h(Pill, {
          tone: restoreHours > 0 ? 'success' : 'neutral',
          icon: 'shield',
        }, restoreHours > 0 ? `恢复保护 ${restoreHours} 小时` : '恢复保护关闭')),
      h('div', { className: 'aac-path', title: home },
        h('span', { className: 'aac-path__label' }, '数据目录：'),
        h('code', { className: 'aac-path__value' }, home))))
}

function StatsStrip({ ctrl }) {
  const stats = ctrl.stats
  const data = stats.data
  const loadingNoData = stats.loading && !data
  const metrics = data ? [
    { label: '会话总数', value: String(Number(data.sessions) || 0), unit: '个', hint: '当前工作区全部会话', tone: 'ocean' },
    { label: '已归档', value: String(Number(data.archived) || 0), unit: '个', hint: '已进入归档区', tone: 'violet' },
    { label: '占用空间', value: fmtSize(data.totalBytes), hint: '全部会话占用约', tone: 'amber' },
    { label: '隔离区', value: String(Number(data.trashItems) || 0), unit: '个', hint: fmtSize(data.trashBytes), tone: 'rose' },
  ] : [
    { label: '会话总数', value: '—', unit: loadingNoData ? '' : '个', tone: 'ocean' },
    { label: '已归档', value: '—', unit: loadingNoData ? '' : '个', tone: 'violet' },
    { label: '占用空间', value: '—', tone: 'amber' },
    { label: '隔离区', value: '—', unit: loadingNoData ? '' : '个', tone: 'rose' },
  ]
  return h('section', { className: 'aac-stats', 'aria-label': '会话概况指标', 'aria-busy': stats.loading ? 'true' : undefined },
    h('div', { className: 'aac-stats__grid' },
      metrics.map((metric) => h(StatBlock, {
        key: metric.label,
        label: metric.label,
        value: metric.value,
        unit: metric.unit,
        hint: metric.hint,
        loading: loadingNoData,
        tone: metric.tone,
      }))),
    loadingNoData ? h('div', { className: 'aac-stats__notice', role: 'status' },
      h(Spinner), h('span', { className: 'aac-hint' }, '正在读取当前概况…')) : null,
    stats.loading && data ? h('div', { className: 'aac-stats__notice', role: 'status' },
      h(Spinner), h('span', { className: 'aac-hint' }, '刷新中…')) : null,
    stats.error ? h(RetryCallout, {
      message: `读取概况失败：${stats.error}`,
      onRetry: () => { ctrl.dismissConfirm(); ctrl.loadStats() },
      retryLabel: '重试读取概况',
      disabled: ctrl.anyBusy,
    }) : null)
}

// 数字输入草稿分类：只有完整且有限的数字写法才写回表单。
// "0."、"1."、""、"-"、"." 等仍是可继续输入的中间态，保留在草稿里，不触发数值归一化。
const NUMBER_COMPLETE_RE = /^-?(?:\d+|\d*\.\d+)(?:[eE][+-]?\d+)?$/
function classifyNumberDraft(text) {
  const s = String(text == null ? '' : text).trim()
  if (s === '' || s === '-' || s === '+' || s === '.' || s === '-.' || s === '+.') {
    return { kind: 'partial', text: s }
  }
  if (NUMBER_COMPLETE_RE.test(s)) {
    const value = Number(s)
    if (Number.isFinite(value)) return { kind: 'number', value, text: s }
    return { kind: 'invalid', text: s }
  }
  if (/^-?\d+\.$/.test(s) || /[eE][+-]?$/.test(s)) return { kind: 'partial', text: s }
  return { kind: 'invalid', text: s }
}

function NumberField({ ctrl, fieldKey, label, hint }) {
  const limit = LIMITS[fieldKey] || [0, Infinity]
  const integer = limit[2] === true
  const value = ctrl.form[fieldKey]
  const shown = value === undefined || value === null ? '' : String(value)
  const [draft, setDraft] = React.useState(shown)
  // 外部改动（步进、放弃修改、服务端回填、保存归一化）后同步草稿；
  // formEpoch 在外部整体替换表单时递增，即使数值没变（例如草稿是 "5." 时丢弃修改）也会重置草稿。
  // 编辑中的中间态不会改表单，所以不会被此 effect 覆盖。
  React.useEffect(() => { setDraft(shown) }, [shown, ctrl.formEpoch])
  const adjust = (delta) => {
    ctrl.updateForm((prev) => {
      const cur = typeof prev[fieldKey] === 'number' && Number.isFinite(prev[fieldKey]) ? prev[fieldKey] : 0
      return { ...prev, [fieldKey]: cur + delta }
    })
  }
  const onChange = (e) => {
    const text = e.target.value
    setDraft(text)
    const parsed = classifyNumberDraft(text)
    if (parsed.kind === 'number') ctrl.updateForm({ [fieldKey]: parsed.value })
  }
  const onBlur = () => {
    const parsed = classifyNumberDraft(draft)
    if (parsed.kind === 'number') {
      if (value !== parsed.value) ctrl.updateForm({ [fieldKey]: parsed.value })
      setDraft(String(parsed.value))
    } else if (/^-?\d+\.$/.test(draft.trim())) {
      // "2." 输入到一半时保留尾点；失焦时按完整数字归一化为 "2"。
      const loose = Number(draft.trim())
      if (value !== loose) ctrl.updateForm({ [fieldKey]: loose })
      setDraft(String(loose))
    } else if (parsed.kind === 'partial') {
      // 空、负号、小数点等未完成输入：失焦后恢复为最近一次已提交的值。
      setDraft(shown)
    } else {
      // 明显非法的文本交给表单校验报错（整数字段/范围/有限数字语义与之前一致）。
      ctrl.updateForm({ [fieldKey]: parsed.text })
      setDraft(parsed.text)
    }
  }
  return h('div', { className: 'aac-field aac-number', key: fieldKey },
    h('span', { className: 'aac-field__label' }, label),
    h('div', { className: 'aac-number__control' },
      h('button', {
        className: 'aac-step', type: 'button', 'aria-label': `${label} 减少`,
        disabled: ctrl.formLocked, onClick: () => adjust(-1),
      }, '−'),
      h('input', {
        className: 'aac-input aac-number__input', type: 'text',
        inputMode: integer ? 'numeric' : 'decimal', autoComplete: 'off',
        'aria-label': label, disabled: ctrl.formLocked,
        value: draft,
        onChange,
        onBlur,
      }),
      h('button', {
        className: 'aac-step', type: 'button', 'aria-label': `${label} 增加`,
        disabled: ctrl.formLocked, onClick: () => adjust(1),
      }, '+')),
    hint ? h('div', { className: 'aac-field__hint' }, hint) : null)
}

function ToggleField({ ctrl, fieldKey, label, tone }) {
  const on = ctrl.form[fieldKey] === true
  return h('div', { className: 'aac-toggle' },
    h('div', { className: 'aac-toggle__text' },
      h('span', { className: 'aac-field__label' }, label)),
    h('div', { className: 'aac-toggle__control' },
      h('input', {
        type: 'checkbox',
        role: 'switch',
        'aria-checked': on,
        'aria-label': label,
        className: 'aac-switch' + (tone ? ' aac-switch--' + tone : ''),
        checked: on,
        disabled: ctrl.formLocked,
        onChange: (e) => ctrl.updateForm({ [fieldKey]: e.target.checked }),
      }),
      h('span', { className: 'aac-switch-state' + (on ? ' is-on' : ''), 'aria-hidden': 'true' }, on ? '开' : '关')))
}

function RuleGroup({ ctrl, group }) {
  const tones = ['ocean', 'violet', 'emerald', 'rose']
  return h('div', { className: 'aac-rule-group', 'data-tone': tones[Number(group.step) - 1] || 'ocean' },
    h('div', { className: 'aac-rule-group__head' },
      h('div', { className: 'aac-kicker' }, 'RULE ' + group.step),
      h('h3', { className: 'aac-rule-group__title' }, group.title),
      h('p', { className: 'aac-rule-group__desc' }, group.description)),
    group.switches.length > 0 ? h('div', { className: 'aac-switch-list' },
      group.switches.map((key) => {
        const def = SWITCH_DEFS[key]
        return h(ToggleField, { key, ctrl, fieldKey: key, label: def.label, tone: def.tone })
      })) : null,
    group.numbers.length > 0 ? h('div', { className: 'aac-numbers' },
      group.numbers.map((key) => {
        const def = NUMBER_DEFS[key]
        return h(NumberField, { key, ctrl, fieldKey: key, label: def.label, hint: def.hint })
      })) : null,
    group.note ? h('div', { className: 'aac-note' }, group.note) : null)
}

function RulesCard({ ctrl }) {
  const state = ctrl.state
  return h(Card, { className: 'aac-rules', tone: 'ocean' },
    h(SectionHeader, {
      eyebrow: 'CLEANUP RULES',
      title: '清理规则',
      description: '所有字段都按原校验规则处理；有错误时不会发出保存请求，也不会静默改写数值。',
    }),
    state.error ? h(RetryCallout, {
      message: `读取配置失败：${state.error}`,
      onRetry: () => ctrl.refreshAll(),
      retryLabel: '重试读取',
      disabled: ctrl.anyBusy,
    }) : null,
    state.configErrors.length > 0 ? h(Callout, { tone: 'warn', role: 'alert' },
      h('div', { className: 'aac-callout__title' }, '配置里的保护项有错误，自动清理会失败关闭：'),
      ...state.configErrors.map((err, index) => h('div', { key: index }, '• ' + err))) : null,
    h('div', { className: 'aac-rule-grid' },
      RULE_GROUPS.map((group) => h(RuleGroup, { key: group.id, ctrl, group }))))
}

// 工作区级规则的输入定义（仅展示用；校验/归一化在 form-model.js 的 normalizeWorkspaceRules）。
const WORKSPACE_RULE_INPUTS = [
  { key: 'graceHours', label: '归档宽限期（小时）', integer: false },
  { key: 'idleDays', label: '闲置天数', integer: false },
  { key: 'autoArchiveDays', label: '自动归档天数', integer: true },
  { key: 'keepRecent', label: '保留最近会话数', integer: true },
  { key: 'maxTotalMB', label: '会话总量上限（MB）', integer: false },
]

function workspaceRuleName(ws, fallbackPath) {
  const path = ws && typeof ws.path === 'string' ? ws.path : String(fallbackPath || '')
  const title = ws && typeof ws.title === 'string' && ws.title.trim() ? ws.title.trim() : ''
  return { path, title: title || path }
}

// 单行工作区规则：所有输入值都来自 ctrl.form.workspaceRules 里的文本草稿，组件自身不保存输入副本，
// 因此父级任何状态变化触发的重渲染都不会重置正在输入的内容。
function WorkspaceRuleRow({ ctrl, ws, rule, locked }) {
  const name = workspaceRuleName(ws, rule && rule.path)
  const path = name.path
  const never = !!(rule && rule.never === true)
  const active = !!rule
  return h('div', { className: 'aac-ws-rule' + (active ? ' is-set' : '') },
    h('div', { className: 'aac-ws-rule__head' },
      h('div', { className: 'aac-ws-rule__copy' },
        h('div', { className: 'aac-ws-rule__title', title: name.title }, name.title),
        h('div', { className: 'aac-ws-rule__path', title: path }, path),
        ws
          ? h('div', { className: 'aac-ws-rule__meta' },
              `会话 ${Number(ws.sessions) || 0} 个 · 占用 ${fmtSize(ws.bytes)} · 可清理估算 ${fmtSize(ws.cleanableBytes)}`)
          : h('div', { className: 'aac-ws-rule__meta' }, '当前工作区列表里没有它，但已保存的规则仍会显示并随配置一起保存。')),
      h('label', { className: 'aac-ws-rule__switch' },
        h('input', {
          type: 'checkbox',
          role: 'switch',
          className: 'aac-switch',
          'aria-checked': never,
          'aria-label': `${name.title}：永不自动清理`,
          checked: never,
          disabled: locked,
          onChange: (event) => ctrl.updateWorkspaceRule(path, { never: event.target.checked }),
        }),
        h('span', { className: 'aac-ws-rule__switch-label' + (never ? ' is-on' : '') }, '永不自动清理'))),
    h('div', { className: 'aac-ws-rule__grid' },
      WORKSPACE_RULE_INPUTS.map((def) => {
        const text = rule && rule[def.key] != null ? String(rule[def.key]) : ''
        return h('label', { className: 'aac-ws-rule__field', key: def.key },
          h('span', { className: 'aac-ws-rule__field-label' }, def.label),
          h('input', {
            type: 'text',
            inputMode: def.integer ? 'numeric' : 'decimal',
            autoComplete: 'off',
            spellCheck: false,
            className: 'aac-input aac-ws-rule__input',
            placeholder: '继承全局',
            'aria-label': `${name.title}：${def.label}`,
            disabled: locked,
            value: text,
            onChange: (event) => ctrl.updateWorkspaceRule(path, { [def.key]: event.target.value }),
          }))
      })),
    active
      ? h('div', { className: 'aac-ws-rule__foot' },
          h('span', { className: 'aac-hint' }, never ? '永不自动清理：仅禁止自动清理，手动删除仍可用。' : '留空的字段继承全局规则；全部留空且关闭开关即移除这条规则。'),
          h(Button, {
            tone: 'ghost',
            className: 'aac-ws-rule__remove',
            disabled: locked,
            'aria-label': `移除 ${name.title} 的工作区规则`,
            onClick: () => ctrl.removeWorkspaceRule(path),
          }, '移除规则'))
      : null)
}

function WorkspaceRulesCard({ ctrl }) {
  const ins = ctrl.insights || {}
  const draft = Array.isArray(ctrl.form.workspaceRules) ? ctrl.form.workspaceRules : []
  const draftByPath = {}
  for (const rule of draft) {
    if (rule && typeof rule.path === 'string' && rule.path) draftByPath[canonicalWorkspaceKey(rule.path)] = rule
  }
  // 工作区列表以最近一次成功的洞察为准；读取失败时仍保留上一次成功列表（错误在卡片内单独提示）。
  const insightsData = ins.data && ins.data.ok !== false ? ins.data : null
  const listed = []
  const listedPaths = {}
  if (insightsData && Array.isArray(insightsData.workspaces)) {
    for (const ws of insightsData.workspaces) {
      if (!ws || typeof ws.path !== 'string' || !ws.path || listedPaths[canonicalWorkspaceKey(ws.path)]) continue
      listedPaths[canonicalWorkspaceKey(ws.path)] = true
      listed.push(ws)
    }
  }
  const extraRules = draft.filter((rule) => rule && rule.path && !listedPaths[canonicalWorkspaceKey(rule.path)])
  const locked = ctrl.anyBusy || ctrl.formLocked
  return h(Card, { className: 'aac-workspace-rules', tone: 'violet' },
    h(SectionHeader, {
      eyebrow: 'WORKSPACE RULES',
      title: '工作区规则',
      description: '按工作区覆盖全局规则；数字留空即继承全局，保存时只提交有覆盖的工作区。',
    }),
    ins.error ? h(RetryCallout, {
      message: `读取工作区/洞察失败：${ins.error}。下方已保存的规则仍可编辑，其余卡片不受影响。`,
      onRetry: () => ctrl.loadInsights(),
      retryLabel: '重试读取洞察',
      disabled: locked,
    }) : null,
    insightWarnings(ins).length > 0 ? h(Callout, { tone: 'warn', role: 'status' },
      ...insightWarnings(ins).map((line, index) => h('div', { key: index }, '• ' + line))) : null,
    ins.loading && !insightsData ? h('p', { className: 'aac-hint', role: 'status' }, '正在读取工作区列表…') : null,
    ins.loading && insightsData ? h('p', { className: 'aac-hint' }, '正在刷新工作区列表…') : null,
    listed.length === 0 && extraRules.length === 0 && !ins.loading && !ins.error
      ? h(EmptyState, null, '还没有发现工作区；配置生效并扫描后这里会列出可设规则的工作区。')
      : null,
    listed.length > 0
      ? h('div', { className: 'aac-ws-rule-list' },
          listed.map((ws) => h(WorkspaceRuleRow, {
            key: ws.path, ctrl, ws, rule: draftByPath[canonicalWorkspaceKey(ws.path)] || null, locked,
          })))
      : null,
    extraRules.length > 0
      ? h('div', { className: 'aac-ws-rule-group' },
          h('div', { className: 'aac-ws-rule-group__title' }, '已配置、但不在当前工作区列表中的规则'),
          h('div', { className: 'aac-ws-rule-list' },
            extraRules.map((rule) => h(WorkspaceRuleRow, {
              key: rule.path, ctrl, ws: null, rule, locked,
            }))))
      : null,
    h('div', { className: 'aac-ws-rule-actions' },
      h(Button, {
        tone: 'primary',
        disabled: locked || !ctrl.dirty,
        onClick: () => ctrl.save(),
      }, ctrl.busy === 'save' ? '保存中…' : '保存工作区规则'),
      h('span', { className: 'aac-hint' }, ctrl.dirty
        ? '工作区规则与全局配置一起保存；没有覆盖的工作区不会写入。'
        : '切换「永不自动清理」或填写任一数字即可为工作区建立覆盖；「永不自动清理」只禁止自动清理，手动删除仍可用。')))
}

function ProtectionCard({ ctrl }) {
  const form = ctrl.form
  const areas = [
    {
      key: 'protectIds',
      label: '白名单 · 会话 ID（正则，始终按正则处理；一行一个，命中就不会被自动清理）',
      ariaLabel: '白名单 · 会话 ID（正则）',
    },
    {
      key: 'protectTitles',
      label: '白名单 · 工作区标题（正则，一行一个，命中就不会被自动清理）',
      ariaLabel: '白名单 · 工作区标题（正则）',
    },
    {
      key: 'protectWorkspaces',
      label: '白名单 · 工作区路径（一行一个；按字面量、不区分大小写，统一斜杠与末尾分隔符）',
      ariaLabel: '白名单 · 工作区路径（字面量）',
    },
  ]
  const includeIds = SWITCH_DEFS.notifyWebhookIncludeIds
  return h(Card, { className: 'aac-protection', tone: 'emerald' },
    h(SectionHeader, {
      eyebrow: 'GUARDRAILS',
      title: '保护名单与 Webhook',
      description: '命中白名单的会话不会被自动清理；每个正则单独一行。Webhook 留空即关闭摘要通知。',
    }),
    ...areas.map((area) => h('div', { className: 'aac-field', key: area.key },
      h('span', { className: 'aac-field__label' }, area.label),
      h('textarea', {
        className: 'aac-textarea',
        value: form[area.key] || '',
        'aria-label': area.ariaLabel,
        disabled: ctrl.formLocked,
        onChange: (e) => ctrl.updateForm({ [area.key]: e.target.value }),
      }))),
    h('div', { className: 'aac-field' },
      h('span', { className: 'aac-field__label' }, 'Webhook（可选：每轮有删除就 POST 一段 JSON 摘要，留空关闭）'),
      h('input', {
        className: 'aac-input',
        placeholder: 'https://example.com/hook',
        value: form.notifyWebhook || '',
        'aria-label': 'Webhook 地址',
        disabled: ctrl.formLocked,
        onChange: (e) => ctrl.updateForm({ notifyWebhook: e.target.value }),
      })),
    h('div', { className: 'aac-switch-list' },
      h(ToggleField, {
        ctrl,
        fieldKey: includeIds.key,
        label: includeIds.label,
        tone: includeIds.tone,
      })))
}

function OperationsCard({ ctrl }) {
  const status = ctrl.status
  return h(Card, { className: 'aac-operations', tone: 'amber' },
    h(SectionHeader, {
      eyebrow: 'ACTIONS',
      title: '保存与执行',
      description: '预览、清理和测试通知使用已保存配置；保存后会在有限次数内轮询，确认服务端是否已经读到新配置。',
    }),
    // 常驻的 status live region：节点始终挂载，只更新文本，保证读屏器能播报后续状态变化。
    h('div', {
      className: 'aac-status-region',
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'true',
    }, status ? h(Callout, {
      tone: status.tone || 'info',
      className: 'aac-status',
    }, status.text) : null),
    ctrl.fieldErrors.length > 0 ? h(Callout, { tone: 'error', role: 'alert' },
      h('div', { className: 'aac-callout__title' }, '请修正以下字段错误后再保存：'),
      ...ctrl.fieldErrors.map((err, index) => h('div', { key: index }, '• ' + err))) : null,
    h('div', { className: 'aac-action-group' },
      h('div', { className: 'aac-action-group__head' },
        h('span', { className: 'aac-kicker' }, 'CONFIG'),
        h('h3', { className: 'aac-action-group__title' }, '保存修改')),
      h('div', { className: 'aac-actions' },
        h(Button, {
          tone: 'primary', disabled: ctrl.anyBusy || !ctrl.dirty, onClick: ctrl.save,
        }, ctrl.busy === 'save' ? '保存中…' : '保存'),
        h(Button, {
          tone: 'ghost', disabled: ctrl.anyBusy || !ctrl.dirty, onClick: ctrl.discardChanges,
        }, '放弃修改'),
        h(Button, {
          tone: 'secondary', disabled: ctrl.anyBusy, onClick: ctrl.applyObserveMode,
        }, '只观察模式')),
      ctrl.dirty ? h('div', { className: 'aac-dirty-note' },
        h(Icon, { name: 'alert' }),
        h('span', null, '有未保存的修改：预览/执行按已保存配置，不包含未保存修改')) : null),
    h('div', { className: 'aac-action-group' },
      h('div', { className: 'aac-action-group__head' },
        h('span', { className: 'aac-kicker' }, 'RUN'),
        h('h3', { className: 'aac-action-group__title' }, '预览与处理')),
      h('div', { className: 'aac-actions' },
        h(Button, {
          tone: 'secondary', disabled: ctrl.anyBusy, onClick: ctrl.preview,
        }, ctrl.busy === 'preview' ? '预览中…' : '预览一次'),
        h(Button, {
          tone: ctrl.confirmRun ? 'danger-strong' : 'warning',
          disabled: ctrl.anyBusy,
          onClick: ctrl.onRunClick,
        }, ctrl.busy === 'run' ? '清理中…' : ctrl.confirmRun ? '确认清理' : '立即清理'),
        h(Button, {
          tone: 'ghost', disabled: ctrl.anyBusy, onClick: ctrl.doNotifyTest,
        }, ctrl.busy === 'notify' ? '发送中…' : '测试通知')),
      h('div', { className: 'aac-notes' },
        h('p', { className: 'aac-hint' }, '「预览一次」按已保存配置且永远不删，不包含未保存修改。'),
        h('p', { className: 'aac-hint' }, '「立即清理」按已保存配置执行：忽略 dryRun 与执行窗口，但仍遵守白名单、宽限期、keepRecent、恢复保护期、活跃/当前会话保护及单轮上限。'),
        h('p', { className: 'aac-hint' }, '「移入隔离区」暂不释放空间，隔离区过期或手动清空后不可恢复；「永久删除」立即释放空间。只有隔离区保留天数为 0 或手动永久删除时才立即删除。'),
        h('p', { className: 'aac-hint' }, '「测试通知」使用已保存的 Webhook 配置，不包含未保存修改。'))),
    ctrl.logs.length > 0 ? h('div', { className: 'aac-log' },
      h('div', { className: 'aac-log__label' }, '执行日志'),
      h('pre', { className: 'aac-log__pre' }, ctrl.logs.join('\n'))) : null,
    ctrl.details.length > 0 ? h('div', { className: 'aac-details' },
      ...ctrl.details.map((d, i) => h('div', {
        className: 'aac-detail-row',
        key: String(d.id) + '-' + i,
      }, `${ctrl.resultActionLabel(d.action)} · ${d.id || '—'} · ${d.workspace || '—'}${d.size !== undefined ? ' · ' + fmtSize(d.size) : ''} · ${d.reason || '—'}`))) : null)
}

// 清理结果文案统一由 toTrash 决定：移入隔离区只占用空间，永久删除才释放空间。
// 旧历史记录缺少 toTrash 时保持中性，不把无法确认的模式说成永久删除。
function describeCleanOutcome(item) {
  const n = Number(item && item.deleted) || 0
  const size = fmtSize(item && item.bytes)
  const manual = item && item.kind === 'manual'
  if (item && item.toTrash === true) return `移入隔离区 ${n} 个 · 占用 ${size}`
  if (item && item.toTrash === false) {
    return manual ? `已永久删除 ${n} 个 · 释放 ${size}` : `已删除 ${n} 个 · 释放 ${size}`
  }
  return `处理 ${n} 个 · 涉及空间 ${size}`
}

function ResultCard({ ctrl }) {
  const summary = ctrl.summary
  const reasonItems = summary ? reasonEntries(summary.reasons) : []
  return h(Card, { className: 'aac-result', tone: 'teal' },
    h(SectionHeader, { eyebrow: 'LAST RUN', title: '上一轮结果' }),
    summary ? h('div', { className: 'aac-result__body' },
      h('div', { className: 'aac-result-meta' },
        h(Icon, { name: 'clock' }),
        h('span', null, fmtWhen(summary.at) || '—')),
      h('p', { className: 'aac-result-outcome' }, describeCleanOutcome(summary)),
      h('div', { className: 'aac-result-grid aac-result-grid--single' },
        h(StatBlock, { label: '宽限期内', value: String(Number(summary.inGrace) || 0), unit: '个' })),
      summary.inGrace > 0 ? h('p', { className: 'aac-hint' },
        `宽限期内 ${summary.inGrace} 个${summary.nextDueAt ? ` · 最早 ${fmtWhen(summary.nextDueAt)} 到期` : ''}（宽限期是安全机制，立即清理不会绕过）`) : null,
      reasonItems.length > 0 ? h('div', { className: 'aac-tag-row' },
        ...reasonItems.map((entry) => h(Tag, { key: entry.key, tone: 'accent' }, `${entry.label} ${entry.count} 个`))) : null,
      summary.reasons && describeReasons(summary.reasons) ? h('p', { className: 'aac-hint' },
        '跳过/未处理：' + describeReasons(summary.reasons)) : null) : h(EmptyState, null, '还没有清理结果。'))
}

function OverviewCard({ ctrl }) {
  const statsData = ctrl.stats.data
  return h(Card, { className: 'aac-overview', tone: 'sky' },
    h(SectionHeader, {
      eyebrow: 'OVERVIEW',
      title: '当前概况',
      actions: h(Button, {
        tone: 'ghost', disabled: ctrl.anyBusy || ctrl.stats.loading, onClick: ctrl.refreshStats,
      }, ctrl.stats.loading ? '刷新中…' : '刷新概况'),
    }),
    !statsData && ctrl.stats.loading ? h('p', { className: 'aac-hint' }, '正在读取当前概况…') : null,
    statsData ? h('div', { className: 'aac-list' },
      h('div', { className: 'aac-list-row' },
        `会话 ${Number(statsData.sessions) || 0} 个 · 已归档 ${Number(statsData.archived) || 0} 个 · 占用约 ${fmtSize(statsData.totalBytes)}`),
      h('div', { className: 'aac-list-row' },
        `最早 ${statsData.oldest ? fmtWhen(statsData.oldest) : '—'} · 最近 ${statsData.newest ? fmtWhen(statsData.newest) : '—'}`),
      h('div', { className: 'aac-list-row' },
        `磁盘剩余 ${statsData.freeBytes == null ? '未知' : fmtSize(statsData.freeBytes)} · 隔离区 ${Number(statsData.trashItems) || 0} 个 / ${fmtSize(statsData.trashBytes)}`),
      Number(statsData.invalidTrashItems) > 0 ? h(Callout, { tone: 'warn' },
        `其中损坏的隔离区条目 ${Number(statsData.invalidTrashItems)} 个（不可恢复，可永久删除）。`) : null) : null,
    !statsData && !ctrl.stats.loading && !ctrl.stats.error ? h(EmptyState, null, '暂无概况数据。') : null)
}

function insightNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

// 洞察卡片的告警行：warnings 与 scanErrors 合并去重；没有时返回空数组。
function insightWarnings(ins) {
  const lines = []
  const push = (value) => {
    const text = typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim()
    if (text && lines.indexOf(text) === -1) lines.push(text)
  }
  if (ins && Array.isArray(ins.scanErrors)) for (const line of ins.scanErrors) push(line)
  if (ins && Array.isArray(ins.warnings)) for (const line of ins.warnings) push(line)
  return lines
}

function ForecastItemRow({ item }) {
  const rawReason = item && item.reason != null ? String(item.reason) : ''
  const providedLabel = item && item.label != null ? String(item.label).trim() : ''
  const reason = providedLabel || (rawReason ? (REASON_LABELS[rawReason] || rawReason) : '—')
  const workspaceText = item && item.workspace != null ? String(item.workspace).trim() : ''
  const id = item && item.id != null ? String(item.id) : ''
  const where = workspaceText || (id ? id.slice(0, 8) : '—')
  const whereTitle = item && item.workspacePath ? String(item.workspacePath) : (workspaceText || id)
  return h('div', { className: 'aac-forecast__item' },
    h('span', { className: 'aac-forecast__reason' }, reason),
    h('span', { className: 'aac-forecast__where', title: whereTitle }, where),
    h('span', { className: 'aac-forecast__size' }, fmtSize(insightNumber(item && item.size))))
}

// 未来 7 天清理预测：总量只做保守估算展示，不参与任何实际清理判断。
function ForecastCard({ ctrl }) {
  const ins = ctrl.insights || {}
  const [openKey, setOpenKey] = React.useState(null)
  // 出错/blocked 时不显示旧的预测结果，避免把过期估算当成当前预测；其他卡片各自读自己的状态，不受影响。
  const data = ins.error ? null : (ins.data && ins.data.ok !== false ? ins.data : null)
  const forecast = data && Array.isArray(data.forecast)
    ? data.forecast.filter((day) => day && typeof day === 'object')
    : []
  const dayMetrics = forecast.map((day, index) => {
    const bytes = Math.max(0, insightNumber(day.bytes))
    const count = Math.max(0, insightNumber(day.count))
    const items = Array.isArray(day.items) ? day.items.filter((item) => item && typeof item === 'object') : []
    return {
      key: `${day.date || day.label || 'day'}-${index}`,
      label: String(day.label || day.date || '—'),
      date: String(day.date || ''),
      count, bytes, items,
    }
  })
  const totalCount = dayMetrics.reduce((sum, day) => sum + day.count, 0)
  const totalBytes = dayMetrics.reduce((sum, day) => sum + day.bytes, 0)
  const maxBytes = dayMetrics.reduce((max, day) => Math.max(max, day.bytes), 0)
  const warnings = insightWarnings(ins)
  const generated = data && Number.isFinite(Number(data.generatedAt)) ? fmtWhen(Number(data.generatedAt)) : ''
  return h(Card, { className: 'aac-forecast', tone: 'amber' },
    h(SectionHeader, {
      eyebrow: 'FORECAST',
      title: '未来 7 天清理预测',
      description: '按当前规则估算，不含未来新写入/执行窗口/单轮上限',
      actions: generated ? h('span', { className: 'aac-hint' }, `生成于 ${generated}`) : null,
    }),
    ins.error ? h(RetryCallout, {
      message: `读取清理预测失败：${ins.error}`,
      onRetry: () => ctrl.loadInsights(),
      retryLabel: '重试读取洞察',
      disabled: !!ctrl.anyBusy,
    }) : null,
    !ins.error && warnings.length > 0 ? h(Callout, { tone: 'warn', role: 'status' },
      ...warnings.map((line, index) => h('div', { key: index }, '• ' + line))) : null,
    !ins.error && !data && ins.loading ? h('p', { className: 'aac-hint', role: 'status' }, '正在估算未来 7 天清理预测…') : null,
    !ins.error && data && ins.loading ? h('p', { className: 'aac-hint' }, '正在刷新清理预测…') : null,
    !ins.error && data
      ? (forecast.length === 0 || (totalCount === 0 && totalBytes === 0)
          ? h(EmptyState, null, '未来7天无到期会话')
          : h('div', { className: 'aac-forecast__days' },
              dayMetrics.map((day) => {
                const open = openKey === day.key && day.items.length > 0
                const interactive = day.items.length > 0
                const width = maxBytes > 0 ? Math.max(0, Math.min(100, (day.bytes / maxBytes) * 100)) : 0
                const toggle = () => setOpenKey((prev) => (prev === day.key ? null : day.key))
                const bar = [
                  h('span', { className: 'aac-forecast__day-head', key: 'head' },
                    h('span', { className: 'aac-forecast__label' }, day.label),
                    h('span', { className: 'aac-forecast__count' }, `${day.count} 个`),
                    h('span', { className: 'aac-forecast__bytes' }, fmtSize(day.bytes))),
                  h('span', { className: 'aac-forecast__track', key: 'track', 'aria-hidden': 'true' },
                    h('span', { className: 'aac-forecast__fill', style: { width: width.toFixed(1) + '%' } })),
                ]
                return h('div', {
                  className: 'aac-forecast__day' + (open ? ' is-open' : '') + (interactive ? ' is-clickable' : ' is-empty'),
                  key: day.key,
                },
                  interactive
                    ? h('button', {
                        type: 'button',
                        className: 'aac-forecast__day-btn',
                        'aria-expanded': open,
                        'aria-label': `${day.label}：${day.count} 个到期会话，共 ${fmtSize(day.bytes)}，${open ? '收起' : '展开'}明细`,
                        title: open ? '点击收起明细' : '点击查看明细',
                        onClick: toggle,
                      }, ...bar)
                    : h('div', { className: 'aac-forecast__day-btn' }, ...bar),
                  open
                    ? h('div', { className: 'aac-forecast__items' },
                        day.items.map((item, index) => h(ForecastItemRow, {
                          key: `${item.id || 'item'}-${index}`, item,
                        })))
                    : null)
              })))
      : null,
    !ins.error && !data && !ins.loading ? h(EmptyState, null, '暂无清理预测数据。') : null)
}

// 占用与趋势：总量、最近样本折线（纯内联 SVG，0/1 个样本都安全）与工作区占用排行。
function TrendCard({ ctrl }) {
  const ins = ctrl.insights || {}
  const raw = ins.data && ins.data.ok !== false ? ins.data : null
  const data = ins.error ? null : raw
  const totals = data && data.totals && typeof data.totals === 'object' ? data.totals : {}
  const totalBytes = Math.max(0, insightNumber(totals.bytes))
  const sessions = Math.max(0, insightNumber(totals.sessions))
  const archived = Math.max(0, insightNumber(totals.archived))
  const cleanableBytes = Math.max(0, insightNumber(totals.cleanableBytes))
  const workspaces = data && Array.isArray(data.workspaces)
    ? data.workspaces.filter((ws) => ws && typeof ws === 'object')
    : []
  const wsCount = data
    ? (Array.isArray(data.workspaces) ? data.workspaces.length : Math.max(0, insightNumber(totals.workspaces)))
    : 0
  const ranking = workspaces.map((ws, index) => {
    const name = workspaceRuleName(ws, ws.path)
    const bytes = Math.max(0, insightNumber(ws.bytes))
    return {
      key: `${name.path || 'ws'}-${index}`,
      title: name.title,
      path: name.path,
      bytes,
      sessions: Math.max(0, insightNumber(ws.sessions)),
      archived: Math.max(0, insightNumber(ws.archivedSessions)),
      cleanable: Math.max(0, insightNumber(ws.cleanableBytes)),
      pct: totalBytes > 0 ? Math.max(0, Math.min(100, (bytes / totalBytes) * 100)) : 0,
    }
  }).sort((a, b) => b.bytes - a.bytes)
  const samples = (data && Array.isArray(data.history) ? data.history : [])
    .filter((s) => s && typeof s === 'object' && Number.isFinite(Number(s.at)) && Number.isFinite(Number(s.totalBytes)))
    .slice(-24)
    .map((s) => ({ at: Number(s.at), day: s.day ? String(s.day) : '', bytes: Math.max(0, Number(s.totalBytes)) }))
  const maxSample = samples.reduce((max, s) => Math.max(max, s.bytes), 0)
  const plotW = 300
  const plotH = 80
  const yTop = 8
  const yBottom = 70
  const points = samples.map((s, index) => {
    const x = samples.length === 1 ? plotW / 2 : (index / (samples.length - 1)) * plotW
    const y = maxSample > 0 ? yBottom - (s.bytes / maxSample) * (yBottom - yTop) : yBottom
    return { x: Number(x.toFixed(2)), y: Number(y.toFixed(2)), bytes: s.bytes, at: s.at, day: s.day }
  })
  const latest = samples.length > 0 ? samples[samples.length - 1] : null
  const warnings = insightWarnings(ins)
  return h(Card, { className: 'aac-trend', tone: 'sky' },
    h(SectionHeader, {
      eyebrow: 'STORAGE & TREND',
      title: '占用与趋势',
      description: '总量、最近真实清理轮次的样本，以及各工作区占用排行与可清理估算。',
      actions: h(Button, {
        tone: 'ghost',
        disabled: !!ctrl.anyBusy || !!ins.loading,
        onClick: () => ctrl.loadInsights(),
      }, ins.loading ? '刷新中…' : '刷新洞察'),
    }),
    ins.error ? h(RetryCallout, {
      message: `读取占用与趋势失败：${ins.error}`,
      onRetry: () => ctrl.loadInsights(),
      retryLabel: '重试读取洞察',
      disabled: !!ctrl.anyBusy,
    }) : null,
    !ins.error && warnings.length > 0 ? h(Callout, { tone: 'warn', role: 'status' },
      ...warnings.map((line, index) => h('div', { key: index }, '• ' + line))) : null,
    !ins.error && !data && ins.loading ? h('p', { className: 'aac-hint', role: 'status' }, '正在读取占用与趋势…') : null,
    !ins.error && data && ins.loading ? h('p', { className: 'aac-hint' }, '正在刷新占用与趋势…') : null,
    !ins.error && data
      ? h('div', { className: 'aac-trend__body' },
          h('div', { className: 'aac-trend__total' },
            h('div', { className: 'aac-trend__total-label' }, '总量 totalBytes'),
            h('div', { className: 'aac-trend__total-value' }, fmtSize(totalBytes)),
            h('div', { className: 'aac-trend__total-hint' },
              `会话 ${sessions} 个 · 已归档 ${archived} 个 · 工作区 ${wsCount} 个 · 可清理估算 ${fmtSize(cleanableBytes)}`)),
          h('div', { className: 'aac-trend__chart-wrap' },
            samples.length > 0
              ? h('svg', {
                  className: 'aac-trend__chart',
                  viewBox: `0 0 ${plotW} ${plotH}`,
                  preserveAspectRatio: 'none',
                  role: 'img',
                  'aria-label': `占用趋势：${samples.length} 个样本，最新 ${fmtSize(latest.bytes)}`,
                },
                h('line', { className: 'aac-trend__gap-line', x1: 0, y1: yBottom, x2: plotW, y2: yBottom }),
                points.length > 1
                  ? h('polyline', { className: 'aac-trend__line', points: points.map((p) => `${p.x},${p.y}`).join(' ') })
                  : null,
                points.length === 1
                  ? h('circle', { className: 'aac-trend__dot', cx: points[0].x, cy: points[0].y, r: 3.4 })
                  : h('circle', { className: 'aac-trend__dot', cx: points[points.length - 1].x, cy: points[points.length - 1].y, r: 2.8 }))
              : h('div', { className: 'aac-hint' }, '暂无历史样本，第一次真实清理后开始记录趋势。'),
            h('div', { className: 'aac-trend__axis' },
              h('span', null, samples.length > 0 ? `最近 ${samples.length} 个样本` : '历史样本 0 个'),
              h('span', null, latest ? `最新 ${latest.day || fmtWhen(latest.at)} · ${fmtSize(latest.bytes)}` : '—')),
            samples.length <= 1
              ? h('div', { className: 'aac-trend__need-more' }, '还需更多真实清理轮次')
              : null),
          h('div', { className: 'aac-rank' },
            h('div', { className: 'aac-rank__title-row' },
              h('span', { className: 'aac-rank__heading' }, '工作区占用排行'),
              h('span', { className: 'aac-hint' }, `共 ${ranking.length} 个工作区，按占用从高到低`)),
            ranking.length === 0
              ? h(EmptyState, null, '还没有工作区占用数据。')
              : ranking.map((row) => h('div', { className: 'aac-rank__row', key: row.key },
                  h('div', { className: 'aac-rank__head' },
                    h('span', { className: 'aac-rank__name', title: row.path }, row.title),
                    h('span', { className: 'aac-rank__size' }, fmtSize(row.bytes)),
                    h('span', { className: 'aac-rank__pct' }, row.pct.toFixed(1) + '%')),
                  h('div', { className: 'aac-rank__track', 'aria-hidden': 'true' },
                    h('div', { className: 'aac-rank__fill', style: { width: row.pct.toFixed(1) + '%' } })),
                  h('div', { className: 'aac-rank__meta' },
                    h('span', null, `会话 ${row.sessions} 个`),
                    h('span', null, `可清理估算 ${fmtSize(row.cleanable)}`),
                    h('span', null, `已归档 ${row.archived} 个`))))))
      : null,
    !ins.error && !data && !ins.loading ? h(EmptyState, null, '暂无占用与趋势数据。') : null)
}

function HistoryCard({ ctrl }) {
  const historyData = ctrl.history.data
  return h(Card, { className: 'aac-history', tone: 'rose' },
    h(SectionHeader, { eyebrow: 'HISTORY', title: '最近清理' }),
    ctrl.history.error ? h(RetryCallout, {
      message: `读取清理历史失败：${ctrl.history.error}`,
      onRetry: () => { ctrl.dismissConfirm(); ctrl.loadHistory() },
      retryLabel: '重试读取历史',
      disabled: ctrl.anyBusy,
    }) : null,
    !historyData && ctrl.history.loading ? h('p', { className: 'aac-hint' }, '正在读取清理历史…') : null,
    ctrl.history.loading && historyData ? h('p', { className: 'aac-hint' }, '刷新中…') : null,
    !ctrl.history.error && historyData && historyData.length === 0 ? h(EmptyState, null, '还没有清理历史记录。') : null,
    historyData && historyData.length > 0 ? h('div', { className: 'aac-list' },
      ...historyData.slice(-5).reverse().map((item, i) => h('div', {
        className: 'aac-list-row', key: String(item.at) + '-' + i,
      }, `${fmtWhen(item.at) || '—'} · ${describeCleanOutcome(item)}${item.idle ? `（闲置 ${item.idle}）` : ''}`))) : null)
}

function ManualCleanupCard({ ctrl }) {
  const candsData = ctrl.cands.data
  const listedCands = Array.isArray(candsData) ? candsData : []
  // 提示按用户当前实际看得到的行统计：折叠时只显示前 20 条，展开后也只到已获取的条目。
  const shownCands = ctrl.showAllCands ? listedCands : listedCands.slice(0, 20)
  const visibleIds = new Set(shownCands.map((c) => c && c.id))
  const hiddenSelectedCount = ctrl.selectedIds.filter((id) => !visibleIds.has(id)).length
  // 服务端按排序只返回前 100 条时，列表长度不等于候选总数；优先使用服务端给出的 total。
  const candsTotal = candsData
    ? (typeof ctrl.cands.total === 'number' && Number.isFinite(ctrl.cands.total) && ctrl.cands.total >= candsData.length
      ? ctrl.cands.total
      : candsData.length)
    : 0
  const candsCountText = candsData
    ? (candsTotal > candsData.length ? `前 ${candsData.length} 条 / 共 ${candsTotal} 个候选` : `共 ${candsTotal} 个候选`)
    : ''
  return h(Card, { className: 'aac-manual', tone: 'rose' },
    h(SectionHeader, {
      eyebrow: 'MANUAL',
      title: '手动清理',
      actions: candsData ? h('span', { className: 'aac-hint' },
        `${candsCountText}${candsData.length > 20 ? (ctrl.showAllCands ? '；已展开全部已获取条目' : '；默认显示前 20 条') : ''}`) : null,
    }),
    h('p', { className: 'aac-hint' }, '勾选后点「删除所选」：按已保存配置执行，绕过白名单 / keepRecent / 单轮上限 / 执行窗口，但仍保护当前会话和最近写入的会话，并遵守隔离规则。'),
    candsData && candsData.length > 0 ? h('div', {
      className: 'aac-sort', role: 'group', 'aria-label': '手动清理排序方式',
    },
    h('span', { className: 'aac-sort__label' }, '排序'),
    ...CAND_SORT_OPTIONS.map(([value, label]) => h(Button, {
      key: value,
      tone: ctrl.candSort === value ? 'primary' : 'ghost',
      className: 'aac-sort__btn',
      'aria-pressed': ctrl.candSort === value,
      disabled: ctrl.anyBusy,
      onClick: () => ctrl.changeCandSort(value),
    }, label))) : null,
    ctrl.savedTrashDays === 0 ? h(Callout, { tone: 'warn' },
      '当前已保存的隔离区保留天数为 0：手动删除会直接永久删除，不走隔离区，无法恢复。') : null,
    ctrl.cands.error ? h(RetryCallout, {
      message: `读取候选失败：${ctrl.cands.error}`,
      onRetry: () => { ctrl.dismissConfirm(); ctrl.loadCands() },
      retryLabel: '重试读取候选',
      disabled: ctrl.anyBusy,
    }) : null,
    !candsData && ctrl.cands.loading ? h('p', { className: 'aac-hint' }, '正在读取候选会话…') : null,
    ctrl.cands.loading && candsData ? h('p', { className: 'aac-hint' }, '刷新中…') : null,
    !ctrl.cands.error && candsData && candsData.length === 0 ? h(EmptyState, null, '没有可手动清理的会话。') : null,
    candsData && candsData.length > 0 ? h('div', { className: 'aac-list' },
      ...shownCands.map((c) => h('label', {
        className: 'aac-candidate' + (ctrl.picked[c.id] === true ? ' is-picked' : ''),
        key: c.id,
      },
      h('input', {
        type: 'checkbox',
        className: 'aac-checkbox',
        checked: ctrl.picked[c.id] === true,
        disabled: ctrl.anyBusy,
        'aria-label': `选择会话 ${c.id}`,
        onChange: (e) => ctrl.toggleCandidate(c, e.target.checked),
      }),
      h('span', { className: 'aac-candidate__text' },
        `${c.id} · ${c.workspace || '—'} · ${Number.isFinite(Number(c.ageDays)) ? Number(c.ageDays) : '—'} 天没动 · ${fmtSize(c.size)}${c.archived ? ' · 已归档' : ''}`)))) : null,
    candsData && candsData.length > 20 ? h('div', null,
      h(Button, {
        tone: 'ghost', disabled: ctrl.anyBusy, onClick: ctrl.toggleShowAllCands,
      }, ctrl.showAllCands ? '收起（仅显示前 20 条）' : `显示全部（已获取 ${candsData.length} 条）`)) : null,
    hiddenSelectedCount > 0 ? h(Callout, { tone: 'info' },
      `已选 ${ctrl.selectedIds.length} 个，其中 ${hiddenSelectedCount} 个当前未显示（已选但不在当前显示列表）；这些勾选仍保留，点「删除所选」会一起处理。`) : null,
    h('div', { className: 'aac-actions' },
      h(Button, {
        tone: ctrl.confirmDelete ? 'danger-strong' : 'danger',
        disabled: ctrl.anyBusy,
        onClick: ctrl.onDeleteClick,
      }, ctrl.busy === 'delete' ? '删除中…' : ctrl.confirmDelete ? '确认删除所选' : '删除所选'),
      h('span', { className: 'aac-hint' }, ctrl.selectedIds.length > 0 ? `已选 ${ctrl.selectedIds.length} 个` : '未选择'),
      h(Button, {
        tone: 'ghost', disabled: ctrl.anyBusy, onClick: ctrl.refreshCands,
      }, '刷新候选')))
}

function QuarantineCard({ ctrl }) {
  const trash = ctrl.trash
  const trashData = trash.data
  return h(Card, { className: 'aac-quarantine', tone: 'rose' },
    h(SectionHeader, {
      eyebrow: 'QUARANTINE',
      title: '隔离区',
      description: trashData
        ? `共 ${trashData.totalItems} 条，占用 ${fmtSize(trashData.totalBytes)}${trashData.totalItems > 20 ? (ctrl.showAllTrash ? '；已展开全部' : '；默认显示前 20 条') : ''}`
        : null,
      actions: h('div', { className: 'aac-actions' },
        trash.loading && trashData ? h('span', { className: 'aac-hint' }, '刷新中…') : null,
        h(Button, {
          tone: ctrl.confirmEmpty ? 'danger-strong' : 'danger',
          disabled: ctrl.anyBusy || !trashData || trashData.totalItems === 0,
          'aria-label': ctrl.confirmEmpty ? '确认清空隔离区' : '清空隔离区',
          onClick: ctrl.onEmptyTrashClick,
        }, ctrl.busy === 'purge-all' ? '清空中…' : ctrl.confirmEmpty ? '确认清空隔离区' : '清空隔离区')),
    }),
    trash.error ? h(RetryCallout, {
      message: `读取隔离区失败：${trash.error}`,
      onRetry: () => { ctrl.dismissConfirm(); ctrl.loadTrash() },
      retryLabel: '重试读取隔离区',
      disabled: ctrl.anyBusy,
    }) : null,
    ctrl.confirmEmpty && trashData ? h(Callout, { tone: 'danger', role: 'alert', live: 'assertive' },
      `危险：将永久删除全部 ${trashData.totalItems} 个条目，共 ${fmtSize(trashData.totalBytes)}，不可恢复，也无法从系统回收站找回。再点一次「确认清空隔离区」执行。`) : null,
    !trashData && trash.loading ? h('p', { className: 'aac-hint' }, '正在读取隔离区…') : null,
    !trash.error && trashData && trashData.items.length === 0 ? h(EmptyState, null,
      '隔离区是空的。把「隔离区保留天数」设成大于 0，删除的会话会先放这里，过期才真删。') : null,
    trashData && trashData.items.length > 0 ? h('div', { className: 'aac-trash-list' },
      ...(ctrl.showAllTrash ? trashData.items : trashData.items.slice(0, 20)).map((item) => {
        const name = String(item.name || '')
        const isConfirmRestore = !!(ctrl.confirm && ctrl.confirm.kind === 'restore' && ctrl.confirm.name === name)
        const isConfirmPurge = !!(ctrl.confirm && ctrl.confirm.kind === 'purge-one' && ctrl.confirm.name === name)
        const heading = item.valid === false ? `损坏条目 ${name}` : (item.id || name)
        return h('div', { key: name, className: 'aac-trash-item' },
          h('div', { className: 'aac-trash-item__main' },
            h('div', { className: 'aac-trash-item__copy' },
              h('div', { className: 'aac-trash-item__title' },
                `${heading} · ${item.workspace || '—'} · ${Number.isFinite(Number(item.ageDays)) ? Number(item.ageDays) : '—'} 天前 · ${fmtSize(item.size)}`),
              item.valid === false ? h('div', { className: 'aac-text-danger' },
                `不可恢复：${item.reason || '隔离区条目损坏'}`) : null,
              item.valid !== false && item.legacy ? h('span', { className: 'aac-tag' }, '旧格式') : null),
            h('div', { className: 'aac-trash-item__actions' },
              item.valid !== false ? h(Button, {
                tone: 'secondary', disabled: ctrl.anyBusy,
                'aria-label': isConfirmRestore ? `确认恢复 ${heading}` : `恢复 ${heading}`,
                onClick: () => ctrl.onRestoreClick(item),
              }, ctrl.busy === 'restore:' + name ? '恢复中…' : isConfirmRestore ? '确认恢复' : '恢复') : null,
              h(Button, {
                tone: isConfirmPurge ? 'danger-strong' : 'danger', disabled: ctrl.anyBusy,
                'aria-label': isConfirmPurge ? `确认永久删除 ${name}` : `永久删除 ${name}`,
                onClick: () => ctrl.onPurgeOneClick(item),
              }, ctrl.busy === 'purge-one:' + name ? '删除中…' : isConfirmPurge ? '确认永久删除' : '永久删除'))),
          isConfirmPurge ? h(Callout, { tone: 'error', role: 'alert' },
            `确认永久删除 ${name}（${item.valid === false ? '损坏条目' : (item.id || name)}，${fmtSize(item.size)}）？不可恢复，也无法从系统回收站找回。`) : null)
      })) : null,
    trashData && trashData.totalItems > 20 ? h('div', null,
      h(Button, {
        tone: 'ghost', disabled: ctrl.anyBusy, onClick: ctrl.toggleShowAllTrash,
      }, ctrl.showAllTrash ? '收起（仅显示前 20 条）' : `共 ${trashData.totalItems} 条，显示全部`)) : null)
}

function HealthCard({ ctrl }) {
  return h(Card, { className: 'aac-health', tone: 'sky' },
    h(SectionHeader, {
      eyebrow: 'HEALTH CHECK',
      title: '体检与修复',
      description: '检查并修复孤儿投影缓存、注册表幽灵条目、空工作区目录与失效锁；不会删除会话文件或隔离区条目。',
    }),
    h('div', { className: 'aac-health__list' },
      h(Tag, null, '孤儿投影缓存'),
      h(Tag, null, '注册表幽灵条目'),
      h(Tag, null, '空工作区目录'),
      h(Tag, null, '失效锁')),
    h('div', { className: 'aac-actions' },
      h(Button, {
        tone: 'secondary', disabled: ctrl.anyBusy, onClick: ctrl.doFix,
      }, ctrl.busy === 'fix' ? '修复中…' : '修复')),
    h('p', { className: 'aac-hint' }, '修复报告与执行日志显示在「保存与执行」操作区。'))
}

function SettingsView() {
  const ctrl = useCleanerController()
  const appearance = useAppearance()
  if (ctrl.state.loading && !ctrl.form) {
    return h(LoadingScreen, { appearance })
  }
  if (ctrl.state.error && !ctrl.form) {
    return h(LoadErrorScreen, {
      message: `读取配置失败：${ctrl.state.error}`,
      onRetry: () => ctrl.refreshAll(),
      appearance,
    })
  }
  if (!ctrl.form) return null
  return h('div', { className: 'aac-panel', 'data-appearance': appearance.mode, 'data-color-mode': appearance.resolved },
    h('style', null, STYLE),
    h(Hero, { ctrl, appearance }),
    h(StatsStrip, { ctrl }),
    h('div', { className: 'aac-dashboard' },
      h('div', { className: 'aac-column' },
        h(RulesCard, { ctrl }),
        h(WorkspaceRulesCard, { ctrl }),
        h(ProtectionCard, { ctrl }),
        h(OperationsCard, { ctrl })),
      h('div', { className: 'aac-column' },
        h(ResultCard, { ctrl }),
        h(OverviewCard, { ctrl }),
        h(TrendCard, { ctrl }),
        h(ForecastCard, { ctrl }),
        h(HistoryCard, { ctrl }),
        h(ManualCleanupCard, { ctrl }),
        h(QuarantineCard, { ctrl }),
        h(HealthCard, { ctrl }))))
}

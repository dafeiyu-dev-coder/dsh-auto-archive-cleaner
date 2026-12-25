// 展示组件：只负责结构、类名和可访问性属性，不持有业务状态，不写内联颜色。
const ICON_PATHS = {
  archive: [
    'M4 7.5h16v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z',
    'M3 4.5h18v3H3z',
    'M9.5 12h5',
  ],
  shield: [
    'M12 3l7 3v5c0 4.5-2.8 8.1-7 10-4.2-1.9-7-5.5-7-10V6z',
    'm9 12 2 2 4-4',
  ],
  alert: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
  check: ['M5 12.5l4.5 4.5L19 7'],
  info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 11v5', 'M12 8h.01'],
  clock: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 7v5l3 2'],
  trash: ['M4 7h16', 'M9 7V4h6v3', 'M6 7l1 13h10l1-13', 'M10 11v5', 'M14 11v5'],
  sun: [
    'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
    'M12 2v2', 'M12 20v2', 'M4.9 4.9l1.4 1.4', 'M17.7 17.7l1.4 1.4',
    'M2 12h2', 'M20 12h2', 'M4.9 19.1l1.4-1.4', 'M17.7 6.3l1.4-1.4',
  ],
  moon: ['M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5 8.5 8.5 0 1 0 20.5 14.2z'],
  system: ['M3 5h18v11H3z', 'M8 20h8', 'M12 16v4'],
}

function Icon({ name }) {
  const paths = ICON_PATHS[name] || ICON_PATHS.info
  return h('svg', {
    className: 'aac-icon aac-icon--' + name,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  }, paths.map((d, index) => h('path', { key: index, d })))
}

function Card({ className = '', tone = '', children, ...rest }) {
  return h('section', {
    ...rest,
    className: 'aac-card' + (className ? ' ' + className : ''),
    ...(tone ? { 'data-tone': tone } : {}),
  }, children)
}

function SectionHeader({ eyebrow, title, description, actions, level = 2 }) {
  return h('div', { className: 'aac-section-header' },
    h('div', { className: 'aac-section-heading' },
      eyebrow ? h('div', { className: 'aac-kicker' }, eyebrow) : null,
      h('h' + level, { className: 'aac-card-title' }, title),
      description ? h('p', { className: 'aac-card-desc' }, description) : null),
    actions ? h('div', { className: 'aac-section-actions' }, actions) : null)
}

function Button({ tone = 'ghost', className = '', children, type = 'button', ...rest }) {
  return h('button', {
    ...rest,
    type,
    className: 'aac-btn aac-btn--' + tone + (className ? ' ' + className : ''),
  }, children)
}

function Pill({ tone = 'neutral', icon, dot, children }) {
  return h('span', { className: 'aac-pill aac-pill--' + tone },
    dot ? h('span', { className: 'aac-pill__dot', 'aria-hidden': 'true' }) : null,
    icon ? h(Icon, { name: icon }) : null,
    children)
}

function StatBlock({ label, value, unit, hint, loading, tone = '' }) {
  return h('div', { className: 'aac-stat' + (loading ? ' aac-stat--loading' : ''), ...(tone ? { 'data-tone': tone } : {}) },
    h('div', { className: 'aac-stat__label' }, label),
    h('div', { className: 'aac-stat__value' },
      value,
      unit ? h('span', { className: 'aac-stat__unit' }, unit) : null),
    hint ? h('div', { className: 'aac-stat__hint' }, hint) : null)
}

function Tag({ tone = 'neutral', children }) {
  return h('span', { className: 'aac-tag' + (tone === 'neutral' ? '' : ' aac-tag--' + tone) }, children)
}

const CALLOUT_ICONS = { info: 'info', ok: 'check', warn: 'alert', error: 'alert', danger: 'alert' }

function Callout({ tone = 'info', role, live, className = '', children }) {
  return h('div', {
    className: 'aac-callout aac-callout--' + tone + (className ? ' ' + className : ''),
    role,
    'aria-live': live,
  },
  h('span', { className: 'aac-callout__icon', 'aria-hidden': 'true' }, h(Icon, { name: CALLOUT_ICONS[tone] || 'info' })),
  h('div', { className: 'aac-callout__body' }, children))
}

function EmptyState({ children }) {
  return h('div', { className: 'aac-empty' }, h(Icon, { name: 'info' }), h('span', null, children))
}

function Spinner() {
  return h('span', { className: 'aac-spinner', 'aria-hidden': 'true' })
}

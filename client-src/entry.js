// 入口：错误边界与 settings.section 注册；不在此处调用任何 hooks 或宿主 API。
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
      return h('div', { className: 'aac-panel aac-panel--standalone' },
        h('style', null, STYLE),
        h('div', { className: 'aac-card' },
          h(Callout, { tone: 'error', role: 'alert' }, '设置面板出错了：' + this.state.error)))
    }
    return this.props.children
  }
}

function Wrapped() {
  return h(SettingsBoundary, null, h(SettingsView))
}

function createClientPlugin() {
  return {
    inject: ['slots'],
    apply(ctx) {
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'auto-archive-cleaner',
        order: 460,
        label: '自动归档清理',
      }, Wrapped))
    },
  }
}

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const loadPlugin = () => import(pathToFileURL(path.join(__dirname, '..', 'lib', 'plugin.js')).href)

// 回归：workspaceRules 校验失败时必须降级为“自动清理停用 + 面板可读错误”，
// 不能在 logger 初始化之前引用它（TDZ ReferenceError 会中断 apply 并丢失全部 API）。
test('无效 workspaceRules 不会让 apply 抛 ReferenceError，面板 API 仍注册并暴露错误', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aac-tdz-'))
  const warnings = []
  const effects = []
  const disposers = []
  let route = null
  const ctx = {
    logger: { info() {}, warn: (m) => warnings.push(String(m)) },
    effect: (fn, label) => { effects.push(label); const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return () => {} },
    webServer: { register: (r) => { route = r; return () => {} } },
    get: () => undefined,
  }
  try {
    fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({ global: { archivedSessionIds: [] }, tables: { workspaces: [] } }))
    const mod = await loadPlugin()
    assert.doesNotThrow(() => mod.apply(ctx, { home, enabled: true, startupDelaySeconds: 3600, intervalMinutes: 600, workspaceRules: [{ path: '' }] }))
    assert.ok(route, 'API 路由必须仍然注册')
    assert.equal(route.path, '/auto-archive-cleaner')
    assert.ok(effects.includes('auto-archive-cleaner: settings api'), 'settings API effect 必须注册')
    assert.ok(warnings.some((m) => m.includes('工作区规则配置无效')), '必须记录可读 warning')
    // 立即执行定时器的注销函数，避免测试留下定时器。
    for (const dispose of disposers) { try { dispose() } catch {} }

    const req = {
      method: 'GET', url: '/auto-archive-cleaner/api/state',
      headers: { 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {},
    }
    let status = 0, payload = null
    const res = {
      statusCode: 0,
      writeHead: (s) => { status = s },
      end: (b) => { if (!status) status = res.statusCode; payload = b ? JSON.parse(b) : null },
    }
    await route.handler(req, res)
    assert.equal(status, 200)
    assert.equal(payload.ok, true)
    assert.equal(payload.config.workspaceRulesInvalid, true)
    assert.ok(payload.configErrors.some((e) => String(e).includes('工作区规则')))
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

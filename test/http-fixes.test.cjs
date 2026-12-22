/**
 * HTTP 层回归：Content-Type 精确匹配、所有 POST 统一校验请求体、notify-test 非 2xx 失败。
 * 使用临时数据目录与本机随机端口 HTTP 服务，不接触真实 DSH 数据。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const INDEX = pathToFileURL(path.resolve(__dirname, '..', 'index.js')).href
const MB = 1024 * 1024
const MALFORMED_ERROR = '请求体不是合法的 JSON'
const TOO_LARGE_ERROR = '请求体过大（上限 1 MB）'

async function loadPlugin() {
  return import(INDEX)
}

function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-http-fixes-'))
}

function addSession(home, rawId, ageDays = 0) {
  const dir = path.join(home, 'sessions', '--w--', `session-${rawId}`)
  fs.mkdirSync(dir, { recursive: true })
  const log = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(log, Buffer.alloc(512))
  if (ageDays > 0) {
    const t = new Date(Date.now() - ageDays * 86_400_000)
    fs.utimesSync(log, t, t)
  }
  return dir
}

function writeRegistry(home, archivedIds) {
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
  fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { archivedSessionIds: archivedIds },
    tables: { workspaces: {} },
  }))
}

function writeState(home, seen) {
  fs.mkdirSync(path.join(home, 'auto-archive-cleaner'), { recursive: true })
  fs.writeFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), JSON.stringify({
    version: 1, seen, retry: {},
  }))
}

function readRegistry(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
}

async function startSink() {
  const state = { requests: 0, status: 204, body: '' }
  const server = http.createServer((req, res) => {
    state.requests += 1
    req.resume()
    req.on('end', () => {
      res.writeHead(state.status, { 'content-type': 'text/plain' })
      res.end(state.body)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/hook`
  return {
    state,
    url,
    close: () => new Promise((resolve) => {
      server.close(resolve)
      server.closeAllConnections?.()
    }),
  }
}

async function startHost(home, config = {}, notifyWebhook = '') {
  const disposers = []
  const saves = []
  let stored = {}
  let handler = null
  let route = null
  const ctx = {
    logger: { info() {}, warn() {} },
    effect: (fn) => {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    get: (name) => {
      if (name !== 'configEditor') return undefined
      return {
        edit: async (_entry, updater) => {
          stored = updater(stored)
          saves.push(stored)
        },
      }
    },
    fiber: { entry: {} },
    webServer: {
      register: (registered) => {
        route = registered
        handler = registered.handler
        return () => {}
      },
    },
  }
  const mod = await loadPlugin()
  mod.apply(ctx, {
    home, startupDelaySeconds: 7200, intervalMinutes: 7200,
    protectActiveMinutes: 0, ...(notifyWebhook ? { notifyWebhook } : {}), ...config,
  })
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/auto-archive-cleaner/api/`
  async function call(method, action, { body, contentType = 'application/json', headers = {} } = {}) {
    const res = await fetch(base + action, {
      method,
      headers: method === 'POST' ? { 'content-type': contentType, ...headers } : headers,
      body: method === 'POST' && body !== undefined ? body : undefined,
    })
    const text = await res.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch {}
    return { status: res.status, payload: json, text }
  }
  return {
    call, saves, get route() { return route },
    close: async () => {
      for (const dispose of disposers) dispose()
      await new Promise((resolve) => {
        server.close(resolve)
        server.closeAllConnections?.()
      })
      fs.rmSync(home, { recursive: true, force: true })
    },
  }
}

test('Content-Type 精确且大小写不敏感地匹配 application/json', async () => {
  const home = makeHome()
  const host = await startHost(home)
  try {
    writeRegistry(home, [])
    const upper = await host.call('POST', 'config', { body: '{"graceHours":12}', contentType: 'Application/JSON' })
    assert.equal(upper.status, 200)
    assert.equal(upper.payload.ok, true)
    assert.equal(host.saves.length, 1)
    assert.equal(host.saves[0].graceHours, 12)

    const withCharset = await host.call('POST', 'config', {
      body: '{"graceHours":13}', contentType: 'APPLICATION/JSON ; charset=UTF-8',
    })
    assert.equal(withCharset.status, 200)
    assert.equal(host.saves.length, 2)
    assert.equal(host.saves[1].graceHours, 13)

    for (const contentType of ['text/plain; x=application/json', 'text/plain; charset=application/json', 'application/x-json', 'text/plain']) {
      const r = await host.call('POST', 'config', { body: '{"graceHours":99}', contentType })
      assert.equal(r.status, 415, contentType)
      assert.equal(r.payload.ok, false, contentType)
    }
    assert.equal(host.saves.length, 2, '被拒绝的 Content-Type 不得保存配置')
  } finally {
    await host.close()
  }
})

test('所有 POST 路由在副作用之前拒绝畸形 JSON 与超过 1 MB 的请求体', async () => {
  const home = makeHome()
  const sink = await startSink()
  const host = await startHost(home, { graceHours: 0, trashDays: 0, protectActiveMinutes: 0 }, sink.url)
  try {
    const dir = addSession(home, 'sentinel', 30)
    writeRegistry(home, ['session-sentinel'])
    writeState(home, { sentinel: Date.now() - 30 * 86_400_000 })
    const oversized = JSON.stringify({ pad: 'x'.repeat(MB) })
    assert.ok(Buffer.byteLength(oversized) > MB)

    const actions = ['run', 'preview', 'notify-test', 'config', 'delete', 'trash-purge', 'restore', 'fix']
    for (const action of actions) {
      const malformed = await host.call('POST', action, { body: '{bad' })
      assert.equal(malformed.status, 400, `${action} 畸形 JSON 应 400`)
      assert.equal(malformed.payload.ok, false, action)
      assert.equal(malformed.payload.error, MALFORMED_ERROR, `${action} 应先报 JSON 解析错误`)

      const huge = await host.call('POST', action, { body: oversized })
      assert.equal(huge.status, 413, `${action} 超过 1 MB 应 413`)
      assert.equal(huge.payload.ok, false, action)
      assert.equal(huge.payload.error, TOO_LARGE_ERROR, action)
    }

    assert.equal(host.saves.length, 0, 'config 不得保存')
    assert.equal(sink.state.requests, 0, 'notify-test 不得发出 Webhook 请求')
    assert.equal(fs.existsSync(dir), true, 'run/preview 不得删除会话目录')
    assert.deepEqual(readRegistry(home).global.archivedSessionIds, ['session-sentinel'], '注册表不得被修改')
    assert.equal(fs.existsSync(path.join(home, 'auto-archive-cleaner', 'trash')), false, '隔离区不得出现条目')
    assert.equal(host.route.auth, 'required')
  } finally {
    await host.close()
    await sink.close()
  }
})

test('空请求体仍按 {} 处理，合法路由行为保持不变', async () => {
  const home = makeHome()
  const sink = await startSink()
  const host = await startHost(home, {}, sink.url)
  try {
    writeRegistry(home, [])
    const run = await host.call('POST', 'run')
    assert.equal(run.status, 200)
    assert.equal(run.payload.ok, true)
    assert.equal(run.payload.dryRun, false)

    const preview = await host.call('POST', 'preview')
    assert.equal(preview.status, 200)
    assert.equal(preview.payload.ok, true)
    assert.equal(preview.payload.dryRun, true)

    const fix = await host.call('POST', 'fix')
    assert.equal(fix.status, 200)
    assert.equal(fix.payload.ok, true)

    const notify = await host.call('POST', 'notify-test')
    assert.equal(notify.status, 200)
    assert.equal(notify.payload.ok, true)
    assert.equal(notify.payload.status, 204)
    assert.equal(sink.state.requests, 1)

    const del = await host.call('POST', 'delete')
    assert.equal(del.status, 400)
    assert.equal(del.payload.error, '没有选中任何会话')

    const purge = await host.call('POST', 'trash-purge')
    assert.equal(purge.status, 400)
    assert.equal(purge.payload.ok, false)
    assert.notEqual(purge.payload.error, MALFORMED_ERROR)

    const config = await host.call('POST', 'config')
    assert.equal(config.status, 400)
    assert.equal(config.payload.error, '没有需要保存的设置')
    assert.equal(host.saves.length, 0)
  } finally {
    await host.close()
    await sink.close()
  }
})

test('notify-test 仅在 Webhook 返回 2xx 时成功，非 2xx 返回 502', async () => {
  const home = makeHome()
  const sink = await startSink()
  const host = await startHost(home, {}, sink.url)
  try {
    writeRegistry(home, [])
    for (const status of [500, 404, 401, 503]) {
      sink.state.status = status
      sink.state.body = 'rejected'
      const r = await host.call('POST', 'notify-test', { body: '{}' })
      assert.equal(r.status, 502, `Webhook ${status}`)
      assert.equal(r.payload.ok, false)
      assert.equal(r.payload.status, status)
      assert.equal(r.payload.error, `Webhook 返回 HTTP ${status}`)
    }
    const failedRequests = sink.state.requests
    assert.equal(failedRequests, 4)

    for (const status of [200, 201, 204]) {
      sink.state.status = status
      sink.state.body = status === 204 ? '' : 'ok'
      const r = await host.call('POST', 'notify-test', { body: '{}' })
      assert.equal(r.status, 200, `Webhook ${status}`)
      assert.equal(r.payload.ok, true)
      assert.equal(r.payload.status, status)
    }
    assert.equal(sink.state.requests, failedRequests + 3)
  } finally {
    await host.close()
    await sink.close()
  }
})

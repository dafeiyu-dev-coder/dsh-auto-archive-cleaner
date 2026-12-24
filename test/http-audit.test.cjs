/**
 * HTTP 审计回归：严格 action 路由、candidates allIds、delete 数组透传、notify-test 响应体取消。
 * 每个用例使用临时 HOME 与本机随机端口，不接触真实 DSH 数据。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const INDEX = pathToFileURL(path.resolve(__dirname, '..', 'index.js')).href
const API_BASE = '/auto-archive-cleaner/api/'

async function loadPlugin() {
  return import(INDEX)
}

function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-http-audit-'))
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

function writeRegistry(home, archivedIds = []) {
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
  fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { archivedSessionIds: archivedIds },
    tables: { workspaces: {} },
  }))
}

function readRegistry(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
}

function writeState(home, seen) {
  fs.mkdirSync(path.join(home, 'auto-archive-cleaner'), { recursive: true })
  fs.writeFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), JSON.stringify({
    version: 1, seen, retry: {},
  }))
}

function rawRequest(port, method, rawPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: rawPath, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let payload = null
        if (text) {
          try { payload = JSON.parse(text) } catch {}
        }
        resolve({ status: res.statusCode, headers: res.headers, payload, text })
      })
    })
    req.on('error', reject)
    if (body !== undefined) {
      const out = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
      req.write(out)
    }
    req.end()
  })
}

async function startHost(home, config = {}, options = {}) {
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
      if (name === 'workspaceRegistry') return options.registry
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
    protectActiveMinutes: 0, ...config,
  })
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const callRaw = (method, rawPath, { body, contentType = 'application/json', headers = {} } = {}) => rawRequest(port, method, rawPath, {
    headers: {
      ...(method === 'POST' && contentType ? { 'content-type': contentType } : {}),
      ...headers,
    },
    body,
  })
  const call = (method, action, options2 = {}) => callRaw(method, API_BASE + action, options2)
  return {
    call, callRaw, saves, handler, port, get route() { return route },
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

function invokeHandler(handler, method, url, { headers = {}, body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(body)]
  const req = {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
  let status = 0
  let payload = null
  let responseHeaders = {}
  const res = {
    writeHead(code, headersOut = {}) {
      status = code
      responseHeaders = headersOut
    },
    end(raw) {
      payload = raw ? JSON.parse(raw) : null
    },
  }
  return Promise.resolve(handler(req, res)).then(() => ({ status, payload, headers: responseHeaders }))
}

test('严格路由：仅规范挂载点下的精确 action，未知路径一律 404 且不触发后端', async () => {
  const home = makeHome()
  const host = await startHost(home, {
    graceHours: 0, trashDays: 0, idleDays: 7, idleIncludeActive: true, protectActiveMinutes: 0,
  })
  try {
    const dir = addSession(home, 'sentinel', 30)
    writeRegistry(home, ['session-sentinel'])
    writeState(home, { sentinel: Date.now() - 30 * 86_400_000 })
    const registryBefore = readRegistry(home)
    const stateBefore = JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))

    const badRoutes = [
      ['POST', '/other/prefix/run', '{}'],
      ['POST', '/other/prefix/config', '{"graceHours": 12}'],
      ['POST', `${API_BASE}run/extra`, '{}'],
      ['POST', `${API_BASE}config/extra`, '{"graceHours": 12}'],
      ['POST', `${API_BASE}x/../run`, '{}'],
      ['POST', `${API_BASE}x/../config`, '{"graceHours": 12}'],
      ['POST', `${API_BASE}run//`, '{}'],
      ['POST', `${API_BASE}//config`, '{"graceHours": 12}'],
      ['POST', `${API_BASE}%72un`, '{}'],
      ['POST', `${API_BASE}%63onfig`, '{"graceHours": 12}'],
      ['POST', `${API_BASE}run%2F`, '{}'],
      ['POST', `${API_BASE}config%2F`, '{"graceHours": 12}'],
      ['POST', `${API_BASE}CONFIG`, '{"graceHours": 12}'],
      ['POST', `${API_BASE}unknown`, '{}'],
      ['GET', `${API_BASE}candidates/extra`],
      ['GET', `${API_BASE}state/extra`],
      ['GET', '/other/prefix/state'],
      ['GET', `${API_BASE}unknown`],
    ]
    for (const [method, rawPath, body] of badRoutes) {
      const r = await host.callRaw(method, rawPath, { body })
      assert.equal(r.status, 404, `${method} ${rawPath} 应 404`)
      assert.equal(r.payload?.ok, false, `${method} ${rawPath} 应返回 JSON 失败`)
      assert.equal(r.payload?.error, '未知操作', `${method} ${rawPath} 错误文案`)
    }

    for (const rawPath of ['/other/prefix/run', `${API_BASE}run/extra`, `${API_BASE}unknown`]) {
      const noType = await host.callRaw('POST', rawPath, { body: '{bad', contentType: null })
      assert.equal(noType.status, 404, `${rawPath} 无 Content-Type 也应 404，而不是 415`)
      assert.equal(noType.payload.error, '未知操作')
    }

    assert.equal(host.saves.length, 0, '未知路由不得调用 configEditor')
    assert.equal(fs.existsSync(dir), true, '未知路由不得触发清理删除会话目录')
    assert.deepEqual(readRegistry(home), registryBefore, '未知路由不得修改注册表')
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8')),
      stateBefore,
      '未知路由不得修改状态文件',
    )
    assert.equal(host.route.auth, 'required')
  } finally {
    await host.close()
  }
})

test('已知 action 的方法与 Content-Type 边界，尾斜杠与查询串可用', async () => {
  const home = makeHome()
  const host = await startHost(home)
  try {
    writeRegistry(home, [])
    for (const action of ['state', 'history', 'candidates', 'doctor', 'stats', 'trash']) {
      const r = await host.callRaw('GET', `${API_BASE}${action}`)
      assert.equal(r.status, 200, `GET ${action}`)
      assert.equal(r.payload.ok, true, `GET ${action}`)
    }

    const stateSlash = await host.callRaw('GET', `${API_BASE}state/`)
    assert.equal(stateSlash.status, 200)
    const candidatesSlashQuery = await host.callRaw('GET', `${API_BASE}candidates/?sort=size-asc`)
    assert.equal(candidatesSlashQuery.status, 200)
    assert.equal(candidatesSlashQuery.payload.sort, 'size-asc')
    assert.ok(Array.isArray(candidatesSlashQuery.payload.allIds))

    const savedSlash = await host.callRaw('POST', `${API_BASE}config/`, { body: '{"graceHours":12}' })
    assert.equal(savedSlash.status, 200)
    assert.equal(savedSlash.payload.ok, true)
    assert.equal(host.saves.length, 1)
    assert.equal(host.saves[0].graceHours, 12)

    const savedQuery = await host.callRaw('POST', `${API_BASE}config?source=audit`, { body: { graceHours: 13 } })
    assert.equal(savedQuery.status, 200)
    assert.equal(host.saves.length, 2)
    assert.equal(host.saves[1].graceHours, 13)

    const savedSlashQuery = await host.callRaw('POST', `${API_BASE}config/?source=audit`, { body: { graceHours: 14 } })
    assert.equal(savedSlashQuery.status, 200)
    assert.equal(host.saves.length, 3)
    assert.equal(host.saves[2].graceHours, 14)

    for (const action of ['run', 'preview', 'notify-test', 'config', 'delete', 'fix', 'trash-purge', 'restore']) {
      const r = await host.callRaw('POST', `${API_BASE}${action}`, { body: '{}', contentType: 'text/plain' })
      assert.equal(r.status, 415, `POST ${action} 非 JSON 应 415`)
      assert.equal(r.payload.ok, false, `POST ${action}`)
      assert.equal(r.payload.error, 'content-type 必须是 application/json')
    }
    assert.equal(host.saves.length, 3, '被 415 拒绝的 config 不得保存')

    const getPostOnly = await host.callRaw('GET', `${API_BASE}run`)
    assert.equal(getPostOnly.status, 405)
    assert.equal(getPostOnly.payload.ok, false)
    assert.equal(getPostOnly.headers.allow, 'POST')

    const postGetOnly = await host.callRaw('POST', `${API_BASE}state`, { body: '{}' })
    assert.equal(postGetOnly.status, 405)
    assert.equal(postGetOnly.payload.ok, false)
    assert.equal(postGetOnly.headers.allow, 'GET')

    const postGetOnlyNoType = await host.callRaw('POST', `${API_BASE}state`, { body: '{}', contentType: null })
    assert.equal(postGetOnlyNoType.status, 405, '方法不匹配应先于 Content-Type 检查')
    assert.equal(postGetOnlyNoType.payload.ok, false)
  } finally {
    await host.close()
  }
})

test('candidates 的 allIds 包含全部候选，items 仍是排序后的前 100 条', async () => {
  const home = makeHome()
  const host = await startHost(home)
  try {
    const N = 105
    for (let i = 0; i < N; i += 1) addSession(home, `audit${i}`, 30 + i)
    writeRegistry(home, [])

    const r = await host.callRaw('GET', `${API_BASE}candidates?sort=age-desc`)
    assert.equal(r.status, 200)
    assert.equal(r.payload.ok, true)
    assert.equal(r.payload.sort, 'age-desc')
    assert.equal(r.payload.total, N)
    assert.equal(r.payload.items.length, 100)
    assert.equal(r.payload.allIds.length, N)
    const expected = Array.from({ length: N }, (_, i) => `audit${N - 1 - i}`)
    assert.deepEqual(r.payload.allIds, expected)
    assert.deepEqual(r.payload.items.map((item) => item.id), expected.slice(0, 100))
    assert.equal(new Set(r.payload.allIds).size, N)
    assert.ok(r.payload.allIds.includes('audit0'), 'allIds 应包含被 top100 截掉的候选')
    for (const item of r.payload.items) {
      assert.equal(typeof item.id, 'string')
      assert.ok(r.payload.allIds.includes(item.id))
    }
  } finally {
    await host.close()
  }
})

test('delete 响应保留原有字段并透传 deletedIds/ghostIds', async () => {
  const home = makeHome()
  const archived = ['session-delme', 'session-ghostme']
  const registry = {
    get archivedSessionIds() { return archived.slice() },
    async unarchiveSession(raw) {
      const key = String(raw).replace(/^session-/, '')
      for (let i = archived.length - 1; i >= 0; i -= 1) {
        if (String(archived[i]).replace(/^session-/, '') === key) archived.splice(i, 1)
      }
    },
    async list() { return [] },
    async archiveSession(raw) { archived.push(raw) },
  }
  const host = await startHost(home, { trashDays: 0, protectActiveMinutes: 0 }, { registry })
  try {
    const dir = addSession(home, 'delme', 30)
    writeRegistry(home, ['session-delme', 'session-ghostme'])
    writeState(home, { delme: Date.now() - 30 * 86_400_000, ghostme: Date.now() - 30 * 86_400_000 })

    const r = await host.call('POST', 'delete', { body: { ids: ['delme', 'ghostme'] } })
    assert.equal(r.status, 200)
    assert.equal(r.payload.ok, true)
    assert.equal(r.payload.partial, false)
    assert.equal(r.payload.deleted, 1)
    assert.equal(r.payload.ghostsRemoved, 1)
    assert.deepEqual(r.payload.deletedIds, ['delme'])
    assert.deepEqual(r.payload.ghostIds, ['ghostme'])
    for (const field of ['deleted', 'skipped', 'skippedCurrent', 'orphan', 'failed', 'ghostsRemoved', 'bytes', 'cached', 'registry', 'pendingCleanup', 'warnings', 'logs']) {
      assert.ok(field in r.payload, `delete 响应应保留 ${field}`)
    }
    assert.equal(fs.existsSync(dir), false)
  } finally {
    await host.close()
  }
})

test('notify-test 对 2xx 也等待取消响应体，cancel 抛错不影响成功响应', async () => {
  const home = makeHome()
  const host = await startHost(home, { notifyWebhook: 'http://127.0.0.1:9/hook' })
  const originalFetch = globalThis.fetch
  try {
    let calls = 0
    let cancelFinished = false
    const seen = []
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), method: init?.method, signal: init?.signal })
      return {
        ok: true,
        status: 200,
        body: {
          async cancel() {
            calls += 1
            await new Promise((resolve) => setTimeout(resolve, 10))
            cancelFinished = true
          },
        },
      }
    }
    const r = await invokeHandler(host.handler, 'POST', `${API_BASE}notify-test`, {
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(r.status, 200)
    assert.deepEqual(r.payload, { ok: true, status: 200 })
    assert.equal(calls, 1)
    assert.equal(cancelFinished, true, '应等待 cancel 完成后再结束处理')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, 'http://127.0.0.1:9/hook')
    assert.equal(seen[0].method, 'POST')
    assert.ok(seen[0].signal instanceof AbortSignal, '应带超时 AbortSignal')

    let throwingCancel = 0
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      body: { async cancel() { throwingCancel += 1; throw new Error('cancel boom') } },
    })
    const r2 = await invokeHandler(host.handler, 'POST', `${API_BASE}notify-test`, {
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(r2.status, 200)
    assert.deepEqual(r2.payload, { ok: true, status: 200 })
    assert.equal(throwingCancel, 1)
  } finally {
    globalThis.fetch = originalFetch
    await host.close()
  }
})

test('notify-test 对非 2xx 也取消响应体并保留 502 契约', async () => {
  const home = makeHome()
  const host = await startHost(home, { notifyWebhook: 'http://127.0.0.1:9/hook' })
  const originalFetch = globalThis.fetch
  try {
    let calls = 0
    const seen = []
    globalThis.fetch = async (url, init) => {
      seen.push(String(url))
      return {
        ok: false,
        status: 503,
        body: { async cancel() { calls += 1 } },
      }
    }
    const r = await invokeHandler(host.handler, 'POST', `${API_BASE}notify-test`, {
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(r.status, 502)
    assert.deepEqual(r.payload, { ok: false, status: 503, error: 'Webhook 返回 HTTP 503' })
    assert.equal(calls, 1)
    assert.equal(seen.length, 1)
  } finally {
    globalThis.fetch = originalFetch
    await host.close()
  }
})

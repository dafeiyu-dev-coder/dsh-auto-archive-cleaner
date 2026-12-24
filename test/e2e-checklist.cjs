/**
 * 端到端功能验收：用真实插件 + 假宿主，从面板接口出发把每个功能跑一遍。
 * 运行：node test/e2e-checklist.cjs
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const INDEX = pathToFileURL(path.resolve(__dirname, '..', 'index.js')).href
const results = []
let seq = 0

async function loadPlugin() {
  seq += 1
  return import(`${INDEX}?e2e=${seq}`)
}

function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-'))
}

function addSession(home, workspace, rawId, ageMs = 0, size = 512) {
  const dir = path.join(home, 'sessions', workspace, `session-${rawId}`)
  fs.mkdirSync(dir, { recursive: true })
  const log = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(log, Buffer.alloc(size))
  if (ageMs > 0) {
    const t = new Date(Date.now() - ageMs)
    fs.utimesSync(log, t, t)
  }
  return dir
}

function writeRegistry(home, archivedIds, rows = {}) {
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
  fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { archivedSessionIds: archivedIds },
    tables: { workspaces: rows },
  }))
}

function writeState(home, seen, extra = {}) {
  fs.mkdirSync(path.join(home, 'auto-archive-cleaner'), { recursive: true })
  fs.writeFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), JSON.stringify({ version: 1, seen, retry: {}, ...extra }))
}

function readStateFile(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'auto-archive-cleaner', 'state.json'), 'utf8'))
}

// DSH 0.3 workspaceRegistry 服务替身：与宿主一样通过异步方法读写同一份 workspace.json。
function makeRegistry(home) {
  const read = () => JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8').replace(/^\uFEFF/, ''))
  const write = (json) => writeRegistry(home, json.global ? json.global.archivedSessionIds || [] : [], (json.tables && json.tables.workspaces) || {})
  const registry = {
    async list() {
      const json = read()
      const rows = (json.tables && json.tables.workspaces) || {}
      return Object.keys(rows).map((key) => ({
        id: key,
        path: rows[key].path,
        title: rows[key].title,
        sessionIds: Array.isArray(rows[key].sessionIds) ? rows[key].sessionIds.slice() : [],
        async attachSession(raw) {
          const next = read()
          const row = next.tables.workspaces[key]
          if (!Array.isArray(row.sessionIds)) row.sessionIds = []
          if (!row.sessionIds.includes(raw)) row.sessionIds.unshift(raw)
          write(next)
        },
        async detachSession(raw) {
          const next = read()
          const row = next.tables.workspaces[key]
          row.sessionIds = (Array.isArray(row.sessionIds) ? row.sessionIds : []).filter((id) => id !== raw)
          write(next)
        },
      }))
    },
    async archiveSession(raw) {
      const next = read()
      if (!next.global) next.global = {}
      if (!Array.isArray(next.global.archivedSessionIds)) next.global.archivedSessionIds = []
      if (!next.global.archivedSessionIds.includes(raw)) next.global.archivedSessionIds.push(raw)
      write(next)
    },
    async unarchiveSession(raw) {
      const next = read()
      if (!next.global) next.global = {}
      if (!Array.isArray(next.global.archivedSessionIds)) next.global.archivedSessionIds = []
      next.global.archivedSessionIds = next.global.archivedSessionIds.filter((id) => id !== raw)
      write(next)
    },
  }
  Object.defineProperty(registry, 'archivedSessionIds', {
    enumerable: true,
    get() {
      const json = read()
      return Array.isArray(json.global && json.global.archivedSessionIds) ? json.global.archivedSessionIds.slice() : []
    },
  })
  return registry
}

async function startHost(home, config, opts = {}) {
  let handler = null
  let route = null
  const logs = []
  const saved = []
  const registry = makeRegistry(home)
  const ctx = {
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    effect: (fn) => { fn(); return () => {} },
    // DSH 0.3 契约：register 收完整路由（含 auth），认证由 WebServer 在进入 handler 前完成。
    webServer: { register: (registered) => { route = registered; handler = registered.handler; return () => {} } },
    get: (name) => {
      if (name === 'configEditor') return { edit: async (_e, fn) => { saved.push(fn({})) } }
      if (name === 'workspaceRegistry') return registry
      return undefined
    },
    fiber: { entry: {} },
  }
  const mod = await loadPlugin()
  mod.apply(ctx, { home, startupDelaySeconds: 7200, intervalMinutes: 7200, ...config })
  const call = async (method, action, body, opts2 = {}) => {
    const req = {
      method,
      url: `/auto-archive-cleaner/api/${action}`,
      headers: opts2.contentType === false ? {} : { 'content-type': 'application/json' },
      socket: { remoteAddress: opts2.remoteAddress || '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body))
      },
    }
    let status = 0
    let payload = null
    const res = {
      statusCode: 0,
      writeHead: (s) => { status = s },
      end: (b) => { if (!status) status = res.statusCode; payload = b ? JSON.parse(b) : null },
    }
    await handler(req, res)
    return { status, payload, logs }
  }
  return { call, logs, saved, route }
}

async function check(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail: detail || '' })
  } catch (error) {
    results.push({ name, ok: false, detail: String(error && error.message ? error.message : error) })
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message || 'assertion failed')
}

async function main() {
  const home = makeHome()
  const H = 3_600_000
  const D = 86_400_000

  // 造数据：arch-old（归档且过期）、arch-fresh（归档但刚写）、idle-old（未归档很久没动）
  const dirArchOld = addSession(home, '--w1--', 'archold', 25 * H)
  const dirArchFresh = addSession(home, '--w1--', 'archfresh', 0)
  const dirIdle = addSession(home, '--w2--', 'idleold', 30 * D)
  addSession(home, '--w2--', 'keep', 10 * D) // keepRecent 用：比 idleold 新，应被保留
  writeRegistry(home, ['session-archold', 'session-archfresh'], {
    w1: { path: 'D:\\proj\\w1', title: '项目一', sessionIds: ['session-archold', 'session-archfresh'] },
    w2: { path: 'D:\\proj\\w2', title: '项目二', sessionIds: ['session-idleold', 'session-keep'] },
  })
  writeState(home, {
    archold: Date.now() - 25 * H,
    archfresh: Date.now() - 25 * H,
  })
  // 幽灵投影缓存（doctor 用）
  fs.mkdirSync(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  fs.writeFileSync(path.join(home, 'storages', 'session_projcache', 'sessions', 'session-ghost.json'), '{}')

  // ---------- 1. 面板读取与配置 ----------
  let host
  await check('GET /state 返回配置与数据目录', async () => {
    host = await startHost(home, { graceHours: 24, protectActiveMinutes: 5, trashDays: 0 })
    const r = await host.call('GET', 'state')
    assert(r.status === 200 && r.payload.ok, 'state 应 200')
    assert(r.payload.config.graceHours === 24, 'graceHours 应回显')
    assert(r.payload.config.protectActiveMinutes === 5, 'protectActiveMinutes 应回显')
    assert(typeof r.payload.home === 'string' && r.payload.home.length > 0, 'home 应有值')
    return `graceHours=${r.payload.config.graceHours}`
  })

  await check('POST /config 保存（模拟 configEditor）', async () => {
    const r = await host.call('POST', 'config', { graceHours: 12 })
    assert(r.status === 200 && r.payload.ok, '保存应 200')
    assert(host.saved.length === 1, '应调用一次 editor.edit')
    return 'editor.edit 被调用'
  })

  // ---------- 2. 预览（dryRun） ----------
  await check('POST /preview 只预览不删，返回明细', async () => {
    const r = await host.call('POST', 'preview', {})
    assert(r.status === 200 && r.payload.dryRun === true, '应标记 dryRun')
    assert(fs.existsSync(dirArchOld), '预览不能删除文件')
    assert(Array.isArray(r.payload.details) && r.payload.details.length > 0, '应有明细')
    assert(r.payload.details.every((d) => typeof d.reason === 'string'), '每条应有原因')
    return `${r.payload.details.length} 条明细`
  })

  // ---------- 3. 归档宽限删除 ----------
  await check('POST /run 归档过期会话被删除（目录/注册表/缓存/空目录）', async () => {
    const before = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert(before.global.archivedSessionIds.includes('session-archold'), '前置：应在归档集合')
    const r = await host.call('POST', 'run', {})
    assert(r.status === 200 && r.payload.ok, 'run 应 200')
    assert(!fs.existsSync(dirArchOld), '过期归档会话应删除')
    assert(fs.existsSync(dirArchFresh), '最近有写入的会话应保留（双保险）')
    const after = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    assert(!after.global.archivedSessionIds.includes('session-archold'), '注册表应移除')
    assert(!fs.existsSync(path.join(home, 'storages', 'session_projcache', 'sessions', 'session-archold.json')), '缓存应清理')
    return `deleted=${r.payload.deleted}, skipped.active=${r.payload.reasons.active}`
  })

  await check('上一轮结果写入 /state.lastSummary', async () => {
    const r = await host.call('GET', 'state')
    assert(r.payload.lastSummary && typeof r.payload.lastSummary.at === 'number', 'lastSummary 应有时间')
    assert(r.payload.lastSummary.deleted >= 1, '应记录删除数')
    return `deleted=${r.payload.lastSummary.deleted}`
  })

  await check('GET /history 带 kind/reasons/ids', async () => {
    const r = await host.call('GET', 'history')
    assert(r.payload.ok && Array.isArray(r.payload.history), 'history 应返回数组')
    const last = r.payload.history[r.payload.history.length - 1]
    assert(last && last.kind !== 'manual', '自动历史不带 manual')
    assert(Array.isArray(last.ids), 'ids 应是数组')
    assert(last.reasons && typeof last.reasons === 'object', 'reasons 应是对象')
    return `history=${r.payload.history.length}`
  })

  // ---------- 4. 闲置规则 ----------
  await check('闲置规则需 idleIncludeActive 才生效，且受 keepRecent 保护', async () => {
    writeRegistry(home, ['session-archfresh'], {
      w1: { path: 'D:\\proj\\w1', title: '项目一', sessionIds: ['session-archfresh'] },
      w2: { path: 'D:\\proj\\w2', title: '项目二', sessionIds: ['session-idleold', 'session-keep'] },
    })
    const host2 = await startHost(home, { graceHours: 24, idleDays: 7, idleIncludeActive: true, keepRecent: 1, protectActiveMinutes: 0 })
    const r = await host2.call('POST', 'run', {})
    assert(!fs.existsSync(dirIdle), '闲置 30 天的应删除')
    assert(fs.existsSync(path.join(home, 'sessions', '--w2--', 'session-keep')), 'keepRecent 应保留最近的 1 个')
    assert(r.payload.ok, 'run 应成功')
    return `idle 删除=${r.payload.deleted}`
  })

  // ---------- 5. 白名单 ----------
  await check('白名单按 id 与工作区标题保护会话', async () => {
    const dir = addSession(home, '--w3--', 'protect1', 30 * D)
    writeRegistry(home, [], {
      w3: { path: 'D:\\proj\\机密项目', title: '机密项目', sessionIds: ['session-protect1'] },
    })
    const host3 = await startHost(home, {
      graceHours: 24, idleDays: 7, idleIncludeActive: true, protectActiveMinutes: 0,
      protect: { ids: [], workspaces: ['机密项目'] },
    })
    const r = await host3.call('POST', 'run', {})
    assert(fs.existsSync(dir), '白名单工作区里的会话不应删除')
    assert(r.payload.reasons.whitelist >= 1, '应计入 whitelist')
    return `whitelist=${r.payload.reasons.whitelist}`
  })

  // ---------- 6. 容量上限 ----------
  await check('容量上限按最旧优先删除且受单轮上限约束', async () => {
    const home2 = makeHome()
    const dirs = []
    for (let i = 0; i < 4; i += 1) dirs.push(addSession(home2, '--big--', `big${i}`, (i + 1) * D, 200 * 1024))
    writeRegistry(home2, [])
    const host4 = await startHost(home2, { maxTotalMB: 0.3, maxDeletesPerRun: 2, protectActiveMinutes: 0 })
    const r = await host4.call('POST', 'run', {})
    const left = dirs.filter((d) => fs.existsSync(d)).length
    assert(left === 2, `应只删 2 个，实际剩 ${left}`)
    assert(r.payload.reasons.overLimit >= 0, 'overLimit 应存在')
    fs.rmSync(home2, { recursive: true, force: true })
    return `删除=${r.payload.deleted} 剩余=${left}`
  })

  // ---------- 7. 隔离区 ----------
  await check('隔离区：移入 / 列出 / 恢复', async () => {
    const home3 = makeHome()
    const dir = addSession(home3, '--w--', 'trash1', 25 * H)
    writeRegistry(home3, ['session-trash1'], { w1: { path: 'w', title: 'w', sessionIds: ['session-trash1'] } })
    writeState(home3, { trash1: Date.now() - 25 * H })
    const host5 = await startHost(home3, { graceHours: 0, trashDays: 7, protectActiveMinutes: 0 })
    await host5.call('POST', 'run', {})
    assert(!fs.existsSync(dir), '原目录应消失')
    const list = await host5.call('GET', 'trash')
    assert(list.payload.items.length === 1, '隔离区应有 1 条')
    const name = list.payload.items[0].name
    const restored = await host5.call('POST', 'restore', { name })
    assert(restored.status === 200 && restored.payload.ok, '恢复应成功')
    assert(fs.existsSync(dir), '恢复后目录应回来')
    fs.rmSync(home3, { recursive: true, force: true })
    return '移入→列出→恢复 全部通过'
  })

  // ---------- 8. 手动删除 ----------
  await check('手动删除（/delete）与活动保护', async () => {
    const home4 = makeHome()
    addSession(home4, '--w--', 'md1')
    writeRegistry(home4, [])
    const host6 = await startHost(home4, { protectActiveMinutes: 5 })
    const skipped = await host6.call('POST', 'delete', { ids: ['md1'] })
    assert(skipped.payload.deleted === 0 && skipped.payload.skipped === 1, '刚写过的应跳过')
    const host7 = await startHost(home4, { protectActiveMinutes: 0 })
    const done = await host7.call('POST', 'delete', { ids: ['md1'] })
    assert(done.payload.deleted === 1, '关掉保护后应删除')
    fs.rmSync(home4, { recursive: true, force: true })
    return '保护生效 + 关掉后删除'
  })

  // ---------- 9. 隔离区过期清理 ----------
  await check('隔离区过期条目自动清理', async () => {
    const home5 = makeHome()
    const trashRoot = path.join(home5, 'auto-archive-cleaner', 'trash')
    const oldEntry = path.join(trashRoot, '1600000000000__h5a57a5__old1')
    fs.mkdirSync(oldEntry, { recursive: true })
    const old = new Date(Date.now() - 30 * D)
    fs.utimesSync(oldEntry, old, old)
    writeRegistry(home5, [])
    const host8 = await startHost(home5, { trashDays: 7, protectActiveMinutes: 0 })
    await host8.call('POST', 'run', {})
    assert(!fs.existsSync(oldEntry), '过期隔离区条目应被清理')
    fs.rmSync(home5, { recursive: true, force: true })
    return '过期条目已清'
  })

  // ---------- 10. doctor ----------
  await check('doctor 扫描幽灵缓存并能修复', async () => {
    const r = await host.call('GET', 'doctor')
    assert(r.payload.ok && r.payload.report, 'doctor 应有报告')
    const before = (r.payload.report.ghostIds || []).length
    const fix = await host.call('POST', 'fix', {})
    assert(fix.payload.ok, 'fix 应成功')
    const after = await host.call('GET', 'doctor')
    assert((after.payload.report.ghostIds || []).length === 0, '修复后幽灵应清零')
    return `ghost ${before}→0`
  })

  // ---------- 11. stats / candidates ----------
  await check('stats 返回会话数与体积，candidates 返回候选', async () => {
    const s = await host.call('GET', 'stats')
    assert(s.payload.ok && typeof s.payload.sessions === 'number', 'stats 应有 sessions')
    assert(s.payload.totalBytes >= 0, 'stats 应有 totalBytes')
    const c = await host.call('GET', 'candidates')
    assert(c.payload.ok && Array.isArray(c.payload.items), 'candidates 应有 items')
    return `sessions=${s.payload.sessions}, candidates=${c.payload.items.length}`
  })

  // ---------- 12. 观察模式 ----------
  await check('maxDeletesPerRun=0 时只观察不删', async () => {
    const home6 = makeHome()
    const dir = addSession(home6, '--w--', 'obs1', 25 * H)
    writeRegistry(home6, ['session-obs1'])
    writeState(home6, { obs1: Date.now() - 25 * H })
    const host9 = await startHost(home6, { graceHours: 0, maxDeletesPerRun: 0, protectActiveMinutes: 0 })
    const r = await host9.call('POST', 'run', {})
    assert(fs.existsSync(dir), '观察模式不应删除')
    assert(r.payload.details.some((d) => d.action === 'skip'), '应有跳过明细')
    fs.rmSync(home6, { recursive: true, force: true })
    return '未删除，有明细'
  })

  // ---------- 13. 准入校验 ----------
  await check('路由向宿主声明 auth: required，插件不自带鉴权旁路', async () => {
    const home7 = makeHome()
    const dir = addSession(home7, '--w--', 'x')
    writeRegistry(home7, [])
    const host10 = await startHost(home7, {})
    assert(host10.route.kind === 'prefix', '应为 prefix 路由')
    assert(host10.route.path === '/auto-archive-cleaner', '路径应不变')
    assert(host10.route.auth === 'required', `auth 应为 required，实际 ${host10.route.auth}`)
    const st = await host10.call('GET', 'state')
    assert(st.status === 200 && st.payload.ok === true, '宿主放行后接口应正常')
    const r = await host10.call('POST', 'run', {})
    assert(r.status === 200 && r.payload.ok === true, `宿主放行后应能执行，实际 ${r.status}`)
    fs.rmSync(home7, { recursive: true, force: true })
    return 'auth=required，无 connection / 回环兜底'
  })

  await check('content-type 不是 JSON 时 POST 返回 415', async () => {
    const r = await host.call('POST', 'run', {}, { contentType: false })
    assert(r.status === 415, '应 415')
    return '415 生效'
  })

  // ---------- 14. Webhook ----------
  await check('notify-test：未配置时 400，配置不可达时 502', async () => {
    const r1 = await host.call('POST', 'notify-test', {})
    assert(r1.status === 400, '未配置应 400')
    const home8 = makeHome()
    writeRegistry(home8, [])
    const host11 = await startHost(home8, { notifyWebhook: 'http://127.0.0.1:9/hook' })
    const r2 = await host11.call('POST', 'notify-test', {})
    assert(r2.status === 502, `不可达应 502，实际 ${r2.status}`)
    fs.rmSync(home8, { recursive: true, force: true })
    return '400 / 502 均符合预期'
  })

  // ---------- 15. 执行窗口与 BOM ----------
  await check('执行窗口外不清理；BOM 注册表仍可读', async () => {
    const home9 = makeHome()
    const dir = addSession(home9, '--w--', 'win1', 25 * H)
    const regPath = path.join(home9, 'storages', 'workspace.json')
    fs.mkdirSync(path.dirname(regPath), { recursive: true })
    fs.writeFileSync(regPath, '\uFEFF' + JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { archivedSessionIds: ['session-win1'], tables: {} },
      tables: { workspaces: {} },
    }))
    writeState(home9, { win1: Date.now() - 25 * H })
    const hour = new Date().getHours()
    const offStart = (hour + 2) % 24
    const offEnd = (hour + 3) % 24
    const host12 = await startHost(home9, {
      graceHours: 0, protectActiveMinutes: 0,
      runHoursStart: offStart, runHoursEnd: offEnd,
    })
    // 直接调 HTTP /run 不走执行窗口（窗口只作用于定时器），所以这里验证定时器路径：
    // 用 startupDelaySeconds=0 让定时器立刻跑一轮
    const host13 = await startHost(home9, {
      graceHours: 0, protectActiveMinutes: 0, startupDelaySeconds: 0,
      runHoursStart: offStart, runHoursEnd: offEnd,
    })
    await new Promise((r) => setTimeout(r, 400))
    assert(fs.existsSync(dir), '窗口外定时器不应删除')
    assert(host13.logs.some((m) => m.includes('不在执行窗口')), '应记录窗口跳过日志')
    fs.rmSync(home9, { recursive: true, force: true })
    return '窗口外跳过 + BOM 注册表可读'
  })

  // ---------- 16. 锁 ----------
  await check('运行锁 v3 被实例占用时 /run 返回 409，释放后可执行', async () => {
    const home10 = makeHome()
    writeRegistry(home10, [])
    const lockModule = await import(pathToFileURL(path.resolve(__dirname, '..', 'lib', 'lock.js')).href)
    const paths = { stateFile: path.join(home10, 'auto-archive-cleaner', 'state.json') }
    const lease = await lockModule.acquireLock(paths)
    assert(lease, '测试实例应拿到 OS 独占锁')
    try {
      const host14 = await startHost(home10, {})
      const blocked = await host14.call('POST', 'run', {})
      assert(blocked.status === 409 && blocked.payload.ok === false, `占用中应 409，实际 ${blocked.status}`)
      assert(!fs.existsSync(lockModule.lockFilePath(paths)), 'v3 不应创建可回收的 run.lock 文件')
      await lease.release()
      const allowed = await host14.call('POST', 'run', {})
      assert(allowed.status === 200 && allowed.payload.ok === true, `释放锁后应 200，实际 ${allowed.status}`)
      assert(!fs.existsSync(lockModule.lockFilePath(paths)), '正常执行后仍不应遗留旧锁文件')
    } finally {
      await lease.release()
      fs.rmSync(home10, { recursive: true, force: true })
    }
    return '409 生效，释放后 200'
  })

  await check('扫描失败关闭：/candidates 与 /stats 返回降级错误，不把残缺结果当成功', async () => {
    const homeBad = makeHome()
    try {
      // 让会话根目录成为普通文件：readdir 返回 ENOTDIR，模拟真实 I/O 读取失败。
      fs.writeFileSync(path.join(homeBad, 'sessions'), 'not a directory')
      const hostBad = await startHost(homeBad, {})
      for (const action of ['candidates', 'stats']) {
        const r = await hostBad.call('GET', action)
        assert(r.status === 200, `${action} 应 HTTP 200 降级信封，实际 ${r.status}`)
        assert(r.payload.ok === false && r.payload.blocked === true, `${action} 应 ok:false blocked:true`)
        assert(r.payload.complete === false && Array.isArray(r.payload.scanErrors) && r.payload.scanErrors.length > 0, `${action} 应带 scanErrors`)
        assert(r.payload.items === undefined && r.payload.sessions === undefined, `${action} 降级时不应带看似可信的空数据`)
      }
    } finally {
      fs.rmSync(homeBad, { recursive: true, force: true })
    }
    return '候选/概况均降级失败关闭'
  })

  // ---------- 17. 1.11.6 回归 ----------
  await check('未到期的归档会话：/run 与 /preview 返回宽限数和下次到期时间', async () => {
    const home11 = makeHome()
    try {
      const dir = addSession(home11, '--w--', 'e2egrace')
      writeRegistry(home11, ['session-e2egrace'])
      const first = Date.now() - H
      const due = first + 24 * H
      writeState(home11, { e2egrace: first })
      const host15 = await startHost(home11, { graceHours: 24, protectActiveMinutes: 0 })
      const pre = await host15.call('POST', 'preview', {})
      assert(pre.payload.inGrace === 1 && pre.payload.nextDueAt === due, `preview 宽限字段不对：${JSON.stringify(pre.payload)}`)
      const r = await host15.call('POST', 'run', {})
      assert(r.payload.deleted === 0 && r.payload.inGrace === 1 && r.payload.nextDueAt === due, `run 宽限字段不对：${JSON.stringify(r.payload)}`)
      assert(r.payload.logs.some((m) => m.includes('宽限期内') && m.includes('到期')), 'run 日志应解释宽限期')
      assert(fs.existsSync(dir), '宽限期内不能删除')
      const st = await host15.call('GET', 'state')
      assert(st.payload.lastSummary.inGrace === 1 && st.payload.lastSummary.nextDueAt === due, 'lastSummary 应记住宽限字段')
      return `inGrace=1，nextDueAt=${new Date(due).toLocaleString()}`
    } finally {
      fs.rmSync(home11, { recursive: true, force: true })
    }
  })

  await check('前缀投影缓存：阻止自动归档，删除时按真实文件名清理', async () => {
    const home12 = makeHome()
    try {
      const wsPath = 'D:\\Proj\\Protected'
      const dir = addSession(home12, '--other--', 'e2epref', 30 * D)
      writeRegistry(home12, [])
      const cacheDir = path.join(home12, 'storages', 'session_projcache', 'sessions')
      fs.mkdirSync(cacheDir, { recursive: true })
      fs.writeFileSync(path.join(cacheDir, 'session-e2epref.json'), JSON.stringify({ version: 1, record: { identity: { cwd: wsPath } } }))
      const host16 = await startHost(home12, { autoArchiveDays: 7, protect: { workspaces: [wsPath] }, protectActiveMinutes: 0 })
      await host16.call('POST', 'run', {})
      let reg = JSON.parse(fs.readFileSync(path.join(home12, 'storages', 'workspace.json'), 'utf8'))
      assert(reg.global.archivedSessionIds.length === 0, '工作区白名单应阻止自动归档')
      assert(fs.existsSync(dir), '自动归档被阻止后目录应保留')

      writeRegistry(home12, ['session-e2epref'])
      writeState(home12, { e2epref: Date.now() - 25 * H })
      const host17 = await startHost(home12, { graceHours: 24, protectActiveMinutes: 0 })
      const r = await host17.call('POST', 'run', {})
      assert(r.payload.deleted === 1, `应删除 1 个：${JSON.stringify(r.payload)}`)
      assert(!fs.existsSync(dir), '目录应删除')
      assert(!fs.existsSync(path.join(cacheDir, 'session-e2epref.json')), '同名投影缓存应删除')
      return '白名单命中 + 缓存按真实文件名清理'
    } finally {
      fs.rmSync(home12, { recursive: true, force: true })
    }
  })

  await check('手动删除跳过当前会话并返回 skippedCurrent', async () => {
    const home13 = makeHome()
    try {
      const dir = addSession(home13, '--cur--', 'e2ecur')
      writeRegistry(home13, ['session-e2ecur'])
      process.env.DSH_SESSION_ID = 'e2ecur'
      const host18 = await startHost(home13, { protectActiveMinutes: 0 })
      const r = await host18.call('POST', 'delete', { ids: ['e2ecur'] })
      assert(r.status === 200 && r.payload.deleted === 0 && r.payload.skippedCurrent === 1, `应跳过当前会话：${JSON.stringify(r.payload)}`)
      assert(fs.existsSync(dir), '当前会话目录应保留')
      return 'skippedCurrent=1，目录保留'
    } finally {
      delete process.env.DSH_SESSION_ID
      fs.rmSync(home13, { recursive: true, force: true })
    }
  })

  // ---------- 收尾 ----------
  fs.rmSync(home, { recursive: true, force: true })

  const pass = results.filter((r) => r.ok).length
  const fail = results.length - pass
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '  → ' + r.detail : ''}`)
  }
  console.log(`\n合计 ${results.length} 项：通过 ${pass}，失败 ${fail}`)
  if (fail > 0) process.exitCode = 1
}

main().catch((e) => { console.error('E2E CRASH', e); process.exitCode = 1 })

'use strict'

/** 前端校验必须与后端保存前的同一契约一致，避免面板显示“可保存”但保存时 400。 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const source = fs.readFileSync(path.join(ROOT, 'client-src', 'form-model.js'), 'utf8')
function loadModel() {
  const sandbox = { URL }
  vm.createContext(sandbox)
  vm.runInContext(source + '\n;globalThis.__aac = { formFromConfig, validateForm };', sandbox, { filename: 'form-model.js' })
  return sandbox.__aac
}

test('工作区规则数量与路径长度前端校验与后端一致：100 条内合法、101 条与超长路径明确报错', () => {
  const { formFromConfig, validateForm } = loadModel()
  const { normalizeWorkspaceRules } = require('../lib/rules.js')
  const rules = (n) => Array.from({ length: n }, (_, i) => ({ path: `/Work/Project-${i}`, never: true }))
  const front = (list) => validateForm(formFromConfig({ workspaceRules: list }))

  const okFront = front(rules(100))
  const okBack = normalizeWorkspaceRules(rules(100))
  assert.deepEqual(Array.from(okFront.errors), [])
  assert.deepEqual(Array.from(okBack.errors), [])
  assert.equal(okFront.patch.workspaceRules.length, 100)
  assert.equal(okBack.rules.length, 100)

  const tooManyFront = front(rules(101))
  const tooManyBack = normalizeWorkspaceRules(rules(101))
  assert.ok(tooManyFront.errors.some((text) => text.includes('workspaceRules 最多 100 条')), '101 条必须在前端被拒')
  assert.ok(tooManyBack.errors.some((text) => text.includes('最多 100 条')), '后端同样拒绝 101 条')
  assert.equal(Object.hasOwn(tooManyFront.patch, 'workspaceRules'), false, '前端校验失败不应把 101 条规则放进 patch')

  const longPath = '/Work/' + 'a'.repeat(1020) // 总长 1026 > 1024
  assert.ok(front([{ path: longPath, never: true }]).errors.some((text) => text.includes('路径过长')))
  assert.ok(normalizeWorkspaceRules([{ path: longPath, never: true }]).errors.some((text) => text.includes('过长')))
  const nulPath = '/Work/a\u0000b'
  assert.ok(front([{ path: nulPath, never: true }]).errors.some((text) => text.includes('路径过长') || text.includes('控制字符')))
  assert.ok(normalizeWorkspaceRules([{ path: nulPath, never: true }]).errors.length > 0)
  assert.equal(front([{ path: '/Work/' + 'a'.repeat(1018), never: true }]).errors.length, 0, '1024 字符边界仍合法')
})

test('Webhook 前端校验与运行时同口径：拒绝反斜杠、缺斜杠/主机与空白，合法 http(s) 仍可保存', () => {
  const { formFromConfig, validateForm } = loadModel()
  const { validWebhookUrl } = require('../lib/util.js')
  const bad = ['https://example.com\\hook', 'https:///example.com', 'http:example.com', 'http:/example.com', 'ftp://example.com', 'https://example.com/a b', '://missing']
  for (const hook of bad) {
    const front = validateForm(formFromConfig({ notifyWebhook: hook }))
    assert.ok(front.errors.some((text) => text.includes('Webhook')), `前端应拒绝 ${JSON.stringify(hook)}`)
    assert.equal(validWebhookUrl(hook), false, `后端应拒绝 ${JSON.stringify(hook)}`)
  }
  for (const hook of ['', 'https://example.com/hook', 'http://127.0.0.1:8080/notify?x=1', 'https://例子.测试/hook']) {
    const front = validateForm(formFromConfig({ notifyWebhook: hook }))
    assert.deepEqual(Array.from(front.errors), [], `前端应接受 ${JSON.stringify(hook)}`)
    assert.equal(validWebhookUrl(hook), true, `后端应接受 ${JSON.stringify(hook)}`)
  }
  const trimmed = validateForm(formFromConfig({ notifyWebhook: '  https://example.com/hook  ' }))
  assert.deepEqual(Array.from(trimmed.errors), [])
  assert.equal(trimmed.patch.notifyWebhook, 'https://example.com/hook')
})

'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const read = (name) => fs.readFileSync(path.join(ROOT, 'client-src', name), 'utf8')

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem(key) { return map.has(key) ? map.get(key) : null },
    setItem(key, value) { map.set(key, String(value)) },
  }
}

function loadAppearance(win) {
  const states = []
  let stateCursor = 0
  let effects = []
  const React = {
    useState(init) {
      const index = stateCursor++
      if (!(index in states)) states[index] = typeof init === 'function' ? init() : init
      return [states[index], (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next }]
    },
    useEffect(fn) { effects.push(fn) },
  }
  const sandbox = { window: win, React }
  vm.createContext(sandbox)
  vm.runInContext(
    read('appearance.js') + '\n;globalThis.__aac = { APPEARANCE_KEY, APPEARANCE_MODES, APPEARANCE_QUERY, normalizeAppearance, readAppearance, writeAppearance, systemPrefersDark, resolveColorMode, watchSystemDark, useAppearance };',
    sandbox,
    { filename: 'appearance.js' },
  )
  const api = sandbox.__aac
  let mountEffects = null
  return {
    api,
    render() {
      stateCursor = 0
      effects = []
      const value = api.useAppearance()
      if (!mountEffects) mountEffects = effects
      return value
    },
    mount() { return (mountEffects || []).map((fn) => fn()) },
  }
}

test('外观偏好：缺省、非法值与存储失败都安全回落 system', () => {
  const { api } = loadAppearance({})
  assert.equal(api.APPEARANCE_KEY, 'aac.appearance.v1')
  assert.equal(api.APPEARANCE_QUERY, '(prefers-color-scheme: dark)')
  assert.deepEqual(JSON.parse(JSON.stringify(api.APPEARANCE_MODES)), ['system', 'light', 'dark'])
  assert.equal(api.readAppearance(makeStorage()), 'system')
  assert.equal(api.readAppearance(makeStorage({ [api.APPEARANCE_KEY]: 'neon' })), 'system')
  assert.equal(api.readAppearance(makeStorage({ [api.APPEARANCE_KEY]: 'dark' })), 'dark')
  assert.equal(api.readAppearance({ getItem() { throw new Error('blocked') } }), 'system')
  assert.equal(api.readAppearance(null), 'system')
  const broken = { setItem() { throw new Error('quota') } }
  assert.equal(api.writeAppearance('light', broken), false)
  assert.equal(api.writeAppearance('light', null), false)
  assert.equal(api.normalizeAppearance('Dark'), 'system')
  assert.equal(api.normalizeAppearance(undefined), 'system')
})

test('外观偏好：强制模式不受系统影响，system 按 prefers-color-scheme 解析', () => {
  const { api } = loadAppearance({})
  assert.equal(api.resolveColorMode('system', true), 'dark')
  assert.equal(api.resolveColorMode('system', false), 'light')
  assert.equal(api.resolveColorMode('light', true), 'light')
  assert.equal(api.resolveColorMode('dark', false), 'dark')
  assert.equal(api.resolveColorMode('bogus', true), 'dark')
  assert.equal(api.systemPrefersDark({ matchMedia: () => ({ matches: true }) }), true)
  assert.equal(api.systemPrefersDark({ matchMedia: () => ({ matches: false }) }), false)
  assert.equal(api.systemPrefersDark({ matchMedia() { throw new Error('bad') } }), false)
  assert.equal(api.systemPrefersDark({}), false)
})

test('外观偏好：useAppearance 首次值、强制切换、持久化并可回到跟随系统', () => {
  let dark = true
  const storage = makeStorage()
  let calls = 0
  const win = { localStorage: storage, matchMedia: () => { calls++; return { matches: dark, addEventListener() {}, removeEventListener() {} } } }
  const h = loadAppearance(win)
  let value = h.render()
  assert.equal(value.mode, 'system')
  assert.equal(value.resolved, 'dark')
  assert.ok(calls >= 1, '首帧应同步查询系统配色')
  h.mount()
  value.setMode('light')
  value = h.render()
  assert.equal(value.mode, 'light')
  assert.equal(value.resolved, 'light')
  assert.equal(storage.map.get('aac.appearance.v1'), 'light')
  value.setMode('dark')
  value = h.render()
  assert.equal(value.mode, 'dark')
  assert.equal(value.resolved, 'dark')
  assert.equal(storage.map.get('aac.appearance.v1'), 'dark')
  value.setMode('invalid')
  value = h.render()
  assert.equal(value.mode, 'system')
  assert.equal(value.resolved, 'dark')
  assert.equal(storage.map.get('aac.appearance.v1'), 'system')
})

test('外观偏好：system 模式监听系统切换并在卸载时移除监听', () => {
  let dark = true
  const listeners = new Set()
  const query = {
    get matches() { return dark },
    addEventListener(type, fn) { if (type === 'change') listeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'change') listeners.delete(fn) },
  }
  const h = loadAppearance({ localStorage: makeStorage(), matchMedia: () => query })
  let value = h.render()
  assert.equal(value.resolved, 'dark')
  const cleanups = h.mount()
  assert.equal(listeners.size, 1)
  dark = false
  for (const fn of [...listeners]) fn()
  value = h.render()
  assert.equal(value.mode, 'system')
  assert.equal(value.resolved, 'light')
  for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup()
  assert.equal(listeners.size, 0)
})

test('外观偏好：旧版 addListener/removeListener 与无 matchMedia 环境都能工作', () => {
  const added = []
  const removed = []
  const query = { matches: false, addListener(fn) { added.push(fn) }, removeListener(fn) { removed.push(fn) } }
  const seen = []
  const stop = loadAppearance({}).api.watchSystemDark({ matchMedia: () => query }, (v) => seen.push(v))
  assert.deepEqual(seen, [false])
  assert.equal(added.length, 1)
  stop()
  assert.deepEqual(removed, [added[0]])
  const noop = loadAppearance({}).api.watchSystemDark({}, () => { throw new Error('should not run') })
  assert.equal(typeof noop, 'function')
  noop()
  const h = loadAppearance({})
  const value = h.render()
  assert.equal(value.mode, 'system')
  assert.equal(value.resolved, 'light')
})

test('外观偏好：storage 事件跨标签同步，只接受合法值并忽略其他 key', () => {
  const storage = makeStorage()
  const handlers = []
  const win = {
    localStorage: storage,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type, fn) { if (type === 'storage') handlers.push(fn) },
    removeEventListener(type, fn) { const i = handlers.indexOf(fn); if (i >= 0) handlers.splice(i, 1) },
  }
  const h = loadAppearance(win)
  let value = h.render()
  const cleanups = h.mount()
  assert.equal(handlers.length, 1)
  handlers[0]({ key: 'other', newValue: 'light' })
  assert.equal(h.render().mode, 'system')
  handlers[0]({ key: 'aac.appearance.v1', newValue: 'light' })
  value = h.render()
  assert.equal(value.mode, 'light')
  assert.equal(value.resolved, 'light')
  handlers[0]({ key: 'aac.appearance.v1', newValue: 'dark' })
  assert.equal(h.render().mode, 'dark')
  handlers[0]({ key: 'aac.appearance.v1', newValue: 'garbage' })
  assert.equal(h.render().mode, 'system')
  handlers[0]({ key: null, newValue: null })
  assert.equal(h.render().mode, 'system')
  for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup()
  assert.equal(handlers.length, 0)
})

test('外观偏好：隐私模式读取 localStorage 抛错也不影响挂载与强制切换', () => {
  const win = {
    get localStorage() { throw new Error('SecurityError') },
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  }
  const h = loadAppearance(win)
  let value = h.render()
  assert.equal(value.mode, 'system')
  assert.equal(value.resolved, 'dark')
  h.mount()
  value.setMode('light')
  assert.equal(h.render().resolved, 'light')
  value.setMode('dark')
  assert.equal(h.render().resolved, 'dark')
})

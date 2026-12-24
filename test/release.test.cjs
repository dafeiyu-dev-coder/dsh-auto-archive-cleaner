'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const lib = require('../scripts/release-lib.cjs')
const direct = require('../scripts/publish-direct.cjs')
const tagGuard = require('../scripts/check-release.cjs')

const TOKEN = 'npm_auditSecretToken1234567890abcd'
const BASE_ENV = Object.freeze({ ...process.env, NPM_TOKEN: TOKEN })

function cleanup(base) {
  try {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch (error) {
    console.error(`cleanup warning for ${base}: ${error.message}`)
  }
}

function git(repo, args, options = {}) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', ...options })
  if (result.status !== 0 && !options.allowFail) {
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr || result.stdout || (result.error && result.error.message)}`)
  }
  return result
}

function out(repo, args) {
  return git(repo, args).stdout.trim()
}

function write(repo, relativePath, content) {
  const absolute = path.join(repo, relativePath)
  fs.mkdirSync(path.dirname(absolute), { recursive: true })
  fs.writeFileSync(absolute, content)
}

/**
 * 创建带真实本地 bare origin 的干净 main 仓库。setup 中创建的文件统一 -f 暂存，
 * 用于模拟「本应被忽略但已被追踪」的敏感文件。
 */
function makeFixture(t, { packageOverrides = {}, setup } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-release-audit-'))
  const origin = path.join(base, 'origin.git')
  const repo = path.join(base, 'repo')
  t.after(() => cleanup(base))

  let init = spawnSync('git', ['init', '--bare', '--initial-branch=main', origin], { encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)
  init = spawnSync('git', ['init', '--initial-branch=main', repo], { encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)
  git(repo, ['config', 'user.name', 'Release Audit'])
  git(repo, ['config', 'user.email', 'release-audit@example.invalid'])
  git(repo, ['config', 'core.autocrlf', 'false'])

  const pkg = {
    name: 'dsh-release-fixture',
    version: '1.2.3',
    description: 'release fixture',
    files: ['lib', 'README.md'],
    ...packageOverrides,
  }
  write(repo, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`)
  write(repo, 'README.md', '# fixture\n\ncommitted readme\n')
  write(repo, 'lib/a.js', 'module.exports = 42\n')
  write(repo, '.gitignore', 'ignored.txt\n.env\n.env.*\n*.pem\n*.key\nid_rsa\n')
  if (setup) setup(repo)
  git(repo, ['add', '-A', '-f'])
  git(repo, ['commit', '-m', 'chore: fixture base'])
  git(repo, ['remote', 'add', 'origin', origin])
  git(repo, ['push', '-u', 'origin', 'main'])

  return {
    base,
    origin,
    repo,
    head: () => out(repo, ['rev-parse', 'HEAD']),
    remoteHead: () => out(origin, ['rev-parse', 'refs/heads/main']),
    pkgText: () => fs.readFileSync(path.join(repo, 'package.json'), 'utf8'),
    version: () => JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version,
    status: () => out(repo, ['status', '--porcelain', '--untracked-files=all']),
  }
}

function commitLocal(repo, relativePath, content, message) {
  write(repo, relativePath, content)
  git(repo, ['add', '--', relativePath])
  git(repo, ['commit', '-m', message])
  return out(repo, ['rev-parse', 'HEAD'])
}

function cloneOther(t, fixture) {
  const other = path.join(fixture.base, `other-${crypto.randomBytes(4).toString('hex')}`)
  const clone = spawnSync('git', ['clone', fixture.origin, other], { encoding: 'utf8' })
  assert.equal(clone.status, 0, clone.stderr)
  t.after(() => { /* base cleanup above removes this directory */ })
  git(other, ['config', 'user.name', 'Other Writer'])
  git(other, ['config', 'user.email', 'other@example.invalid'])
  git(other, ['config', 'core.autocrlf', 'false'])
  return other
}

/** 可记录/注入返回值的真实 spawn 包装器；未拦截的命令照常执行。 */
function recordingSpawn(handler) {
  const calls = []
  function spawn(command, args, options) {
    const call = { command, args: [...args], options: options || {} }
    calls.push(call)
    if (handler) {
      const injected = handler(call, calls)
      if (injected !== undefined) return injected
    }
    return spawnSync(command, args, options)
  }
  spawn.calls = calls
  return spawn
}

function gitArgsOf(call) {
  return call.command === 'git' && call.args[0] === '-C' ? call.args.slice(2) : call.args
}

const noLog = () => {}

function releaseOptions(fixture, overrides = {}) {
  return {
    repoDir: fixture.repo,
    version: '1.3.0',
    message: 'chore(1.3.0): release',
    env: BASE_ENV,
    runChecks: () => ({ ok: true, status: 0 }),
    publish: () => ({ status: 0, stdout: 'stub publish ok' }),
    pushAttempts: 1,
    pushDelayMs: 0,
    log: noLog,
    ...overrides,
  }
}

function assertUnchanged(fixture, before, extra = '') {
  assert.equal(fixture.head(), before.head, `HEAD changed ${extra}`)
  assert.equal(fixture.pkgText(), before.pkgText, `package.json changed ${extra}`)
  assert.equal(fixture.status(), '', `worktree became dirty ${extra}`)
  assert.equal(fixture.remoteHead(), before.remoteHead, `remote changed ${extra}`)
}

function fakeFetch({ getStatus = 404, getBody, putStatus = 201, putBody = 'created', onRequest } = {}) {
  const requests = []
  async function fetchImpl(url, init = {}) {
    const method = init.method || 'GET'
    const request = { url, method, headers: init.headers || {}, body: init.body }
    requests.push(request)
    if (onRequest) onRequest(request)
    if (method === 'GET') {
      const payload = getBody === undefined ? { error: 'not_found' } : getBody
      return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), {
        status: getStatus,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(putBody, { status: putStatus })
  }
  return { fetchImpl, requests }
}

// ---------------------------------------------------------------------------
// Semver / 基础 helper
// ---------------------------------------------------------------------------

test('semver comparison is exact for releases above 1.14.4 and large numeric parts', () => {
  assert.equal(lib.compareSemver('2.18.4', '1.14.4'), 1)
  assert.equal(lib.compareSemver('1.10.0', '1.9.9'), 1)
  assert.equal(lib.compareSemver('1.2.10', '1.2.9'), 1)
  assert.equal(lib.compareSemver('2.18.4', '2.18.4'), 0)
  assert.equal(lib.compareSemver('2.18.3', '2.18.4'), -1)
  assert.equal(lib.compareSemver('9007199254740993.0.0', '9007199254740992.0.0'), 1)
  assert.deepEqual(lib.parseSemver('2.18.4'), [2n, 18n, 4n])
  for (const invalid of ['v2.18.4', '2.18', '2.18.4-beta.1', '2.18.4+build', '02.18.4', '', null]) {
    assert.equal(lib.parseSemver(invalid), null, `must reject ${String(invalid)}`)
  }
  assert.throws(() => lib.compareSemver('2.18.4-rc.1', '1.14.4'), /non-stable semver/)
})

test('version policy allows only the next patch or next minor, with no skips', () => {
  assert.deepEqual(lib.nextAllowedVersions('2.18.4'), { patch: '2.18.5', minor: '2.19.0' })
  assert.deepEqual(lib.nextAllowedVersions('2.19.1'), { patch: '2.19.2', minor: '2.20.0' })
  assert.deepEqual(lib.nextAllowedVersions('9007199254740993.0.0'), {
    patch: '9007199254740993.0.1',
    minor: '9007199254740993.1.0',
  })
  assert.deepEqual(lib.classifyVersionStep('2.18.4', '2.18.5'), { kind: 'patch', from: '2.18.4', to: '2.18.5' })
  assert.deepEqual(lib.classifyVersionStep('2.18.4', '2.19.0'), { kind: 'minor', from: '2.18.4', to: '2.19.0' })
  assert.equal(lib.classifyVersionStep('2.19.0', '2.19.1').kind, 'patch')
  assert.equal(lib.classifyVersionStep('2.19.1', '2.20.0').kind, 'minor')
  assert.equal(tagGuard.checkRegistryVersionStep('2.18.4', '2.18.5').kind, 'patch')
  assert.equal(tagGuard.checkRegistryVersionStep('2.18.4', '2.19.0').kind, 'minor')

  for (const bad of [
    '2.18.4',
    '2.18.3',
    '2.18.6',
    '2.20.0',
    '2.19.1',
    '3.0.0',
    '2.18.5-rc.1',
    '2.18.5+build',
    '02.18.5',
    '2.18.5 ',
    '',
    null,
    undefined,
  ]) {
    assert.throws(
      () => lib.classifyVersionStep('2.18.4', bad),
      /not the next sequential release after 2\.18\.4; expected 2\.18\.5 \(patch\) or 2\.19\.0 \(minor\)/,
      `must reject target ${String(bad)}`,
    )
  }
  assert.throws(() => lib.nextAllowedVersions('2.18.4-rc.1'), /invalid current stable version/)
  assert.throws(() => lib.nextAllowedVersions('not-a-version'), /invalid current stable version/)
  assert.throws(() => lib.classifyVersionStep('2.18.4', '2.18.6'), /skipping, reusing, reversing or changing the major version is not allowed/)
})

test('secret redaction removes the exact token and npm_/Bearer/JSON credential shapes', () => {
  const text = `a ${TOKEN} b npm_anotherLongSecret1234567890 Bearer abc.def-123 {"token":"short","password":"p@ss"}`
  const clean = lib.redactSecret(text, TOKEN)
  assert.equal(clean.includes(TOKEN), false)
  assert.match(clean, /\[REDACTED\]/)
  assert.equal(clean.includes('npm_anotherLongSecret1234567890'), false)
  const directClean = direct.sanitizeRegistryText(text, TOKEN)
  assert.equal(directClean.includes(TOKEN), false)
  assert.equal(directClean.includes('npm_anotherLongSecret1234567890'), false)
  assert.equal(directClean.includes('abc.def-123'), false)
  assert.match(directClean, /Bearer \[REDACTED\]/)
  assert.match(directClean, /"token":"\[REDACTED\]"/)
})

// ---------------------------------------------------------------------------
// 分支/提交一致性与预检
// ---------------------------------------------------------------------------

test('runRelease happy path: checks first, only package.json committed, push verified, publish last', (t) => {
  const fixture = makeFixture(t)
  const oldHead = commitLocal(fixture.repo, 'README.md', '# fixture\n\nlocal ahead fix\n', 'fix: local ahead')
  const events = []
  const spawn = recordingSpawn((call) => {
    const args = gitArgsOf(call)
    if (call.command === 'git' && args[0] === 'commit') events.push('git-commit')
    if (call.command === 'git' && args[0] === 'push') events.push('git-push')
    return undefined
  })
  const result = lib.runRelease(releaseOptions(fixture, {
    spawn,
    runChecks: (repoDir, env) => {
      assert.equal(repoDir, fixture.repo)
      assert.equal(env.NPM_TOKEN, TOKEN)
      events.push('checks')
      return { ok: true, status: 0 }
    },
    publish: (repoDir) => {
      assert.equal(repoDir, fixture.repo)
      events.push('publish')
      return { status: 0, stdout: 'published fixture@1.3.0' }
    },
  }))

  assert.equal(result.version, '1.3.0')
  assert.equal(result.pushed, true)
  assert.equal(result.commitSha, fixture.head())
  assert.equal(result.remoteMain, fixture.remoteHead())
  assert.equal(result.commitSha, fixture.remoteHead())
  assert.equal(out(fixture.repo, ['rev-parse', 'HEAD^']), oldHead)
  assert.equal(out(fixture.repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main')
  assert.equal(fixture.version(), '1.3.0')
  assert.equal(fixture.status(), '')
  assert.equal(out(fixture.repo, ['log', '-1', '--format=%s']), 'chore(1.3.0): release')
  assert.deepEqual(out(fixture.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).split(/\r?\n/), ['package.json'])
  assert.deepEqual(events, ['checks', 'git-commit', 'git-push', 'publish'])
  assert.equal(out(fixture.repo, ['tag', '--list']), '', 'local release must not create or push a tag')
  const pushes = spawn.calls.filter((call) => call.command === 'git' && gitArgsOf(call)[0] === 'push')
  assert.equal(pushes.length, 1)
  assert.deepEqual(gitArgsOf(pushes[0]), ['push', 'origin', `${result.commitSha}:refs/heads/main`])
  assert.equal(pushes.some((call) => call.args.some((arg) => arg === '--force' || arg === '-f' || arg.startsWith('+'))), false)
})

test('runRelease defaults to the three real npm gate commands in order', (t) => {
  const fixture = makeFixture(t)
  const npmCalls = []
  const spawn = recordingSpawn((call) => {
    const command = String(call.command)
    if (command === 'npm' || command === 'npm.cmd') {
      npmCalls.push({ command, args: call.args, options: call.options })
      return { status: 0, stdout: 'gate ok', stderr: '' }
    }
    return undefined
  })
  const result = lib.runRelease(releaseOptions(fixture, {
    spawn,
    runChecks: undefined,
    publish: () => ({ status: 0, stdout: 'published' }),
  }))
  assert.equal(result.pushed, true)
  assert.deepEqual(npmCalls.map((call) => call.args), [
    ['test'],
    ['run', 'test:e2e'],
    ['run', 'check:client'],
  ])
  for (const call of npmCalls) {
    assert.equal(call.options.cwd, fixture.repo)
    assert.equal(call.options.env.NPM_TOKEN, TOKEN)
  }
})

test('preflight rejects invalid/non-stable target versions and missing token before git', (t) => {
  const fixture = makeFixture(t)
  const before = { head: fixture.head(), pkgText: fixture.pkgText(), remoteHead: fixture.remoteHead() }
  for (const version of ['v1.3.0', '1.3', '1.3.0-rc.1', '1.3.0+build', '01.3.0', ' 1.3.0', '', undefined]) {
    assert.throws(
      () => lib.runRelease(releaseOptions(fixture, { version })),
      (error) => error.exitCode === 2 && /usage:/.test(error.message),
    )
    assertUnchanged(fixture, before, `for invalid version ${String(version)}`)
  }
  assert.throws(
    () => lib.runRelease(releaseOptions(fixture, { version: '1.2.3' })),
    /already matches package\.json/,
  )
  assertUnchanged(fixture, before)

  const neverCalled = recordingSpawn(() => { throw new Error('must not spawn') })
  assert.throws(
    () => lib.runRelease(releaseOptions(fixture, { version: '1.3.0', env: { ...process.env, NPM_TOKEN: '' }, spawn: neverCalled })),
    (error) => error.exitCode === 2 && /missing NPM_TOKEN/.test(error.message),
  )
  assert.equal(neverCalled.calls.length, 0)
  assertUnchanged(fixture, before)
})

test('runRelease refuses version skips before gates with zero changes and accepts a one-step patch', (t) => {
  const fixture = makeFixture(t)
  const before = { head: fixture.head(), pkgText: fixture.pkgText(), remoteHead: fixture.remoteHead() }
  let checksCalled = 0
  let publishCalled = 0
  for (const version of ['1.2.5', '1.3.1', '1.4.0', '2.0.0', '1.2.2']) {
    assert.throws(
      () => lib.runRelease(releaseOptions(fixture, {
        version,
        runChecks: () => { checksCalled += 1; return { ok: true, status: 0 } },
        publish: () => { publishCalled += 1; return { status: 0 } },
      })),
      /not the next sequential release after 1\.2\.3; expected 1\.2\.4 \(patch\) or 1\.3\.0 \(minor\)/,
      `must reject ${version}`,
    )
    assertUnchanged(fixture, before, `for skipped version ${version}`)
  }
  assert.equal(checksCalled, 0)
  assert.equal(publishCalled, 0)

  const result = lib.runRelease(releaseOptions(fixture, {
    version: '1.2.4',
    message: 'fix: release 1.2.4',
    publish: () => ({ status: 0, stdout: 'published fixture@1.2.4' }),
  }))
  assert.equal(result.version, '1.2.4')
  assert.equal(result.bump, 'patch')
  assert.equal(fixture.version(), '1.2.4')
  assert.equal(result.commitSha, fixture.remoteHead())
})

test('runRelease refuses feature branch, detached HEAD and dirty worktree with zero changes', (t) => {
  const feature = makeFixture(t)
  git(feature.repo, ['switch', '-c', 'feature/release-safety'])
  commitLocal(feature.repo, 'README.md', 'feature only\n', 'feat: branch commit')
  let before = { head: feature.head(), pkgText: feature.pkgText(), remoteHead: feature.remoteHead() }
  let checksCalled = 0
  assert.throws(
    () => lib.runRelease(releaseOptions(feature, { runChecks: () => { checksCalled += 1; return { ok: true } } })),
    /current branch must be main, got "feature\/release-safety"/,
  )
  assert.equal(checksCalled, 0)
  assertUnchanged(feature, before, 'on feature branch')

  const detached = makeFixture(t)
  git(detached.repo, ['checkout', '--detach', 'HEAD'])
  before = { head: detached.head(), pkgText: detached.pkgText(), remoteHead: detached.remoteHead() }
  checksCalled = 0
  assert.throws(
    () => lib.runRelease(releaseOptions(detached, { runChecks: () => { checksCalled += 1; return { ok: true } } })),
    /detached HEAD or an unborn branch is not allowed/,
  )
  assert.equal(checksCalled, 0)
  assertUnchanged(detached, before, 'on detached HEAD')

  const dirty = makeFixture(t)
  before = { head: dirty.head(), pkgText: dirty.pkgText(), remoteHead: dirty.remoteHead() }
  write(dirty.repo, 'untracked-note.txt', 'not committed\n')
  const dirtyPkg = dirty.pkgText()
  checksCalled = 0
  assert.throws(
    () => lib.runRelease(releaseOptions(dirty, { runChecks: () => { checksCalled += 1; return { ok: true } } })),
    /working tree and index must be clean, including untracked files/,
  )
  assert.equal(checksCalled, 0)
  assert.equal(dirty.pkgText(), dirtyPkg)
  assert.equal(dirty.head(), before.head)
  assert.equal(dirty.remoteHead(), before.remoteHead)
  assert.match(dirty.status(), /untracked-note\.txt/)
})

test('preflight refuses diverged origin/main and missing remote main without changes', (t) => {
  const diverged = makeFixture(t)
  const other = cloneOther(t, diverged)
  commitLocal(diverged.repo, 'README.md', 'local unique work\n', 'fix: local only')
  commitLocal(other, 'README.md', 'remote unique work\n', 'fix: remote only')
  git(other, ['push', 'origin', 'main'])
  git(diverged.repo, ['fetch', 'origin', 'main'])
  const before = { head: diverged.head(), pkgText: diverged.pkgText(), remoteHead: diverged.remoteHead(), status: diverged.status() }
  assert.notEqual(before.head, before.remoteHead)
  let checksCalled = 0
  assert.throws(
    () => lib.runRelease(releaseOptions(diverged, { runChecks: () => { checksCalled += 1; return { ok: true } } })),
    /is not an ancestor of local/,
  )
  assert.equal(checksCalled, 0)
  assert.equal(diverged.head(), before.head)
  assert.equal(diverged.pkgText(), before.pkgText)
  assert.equal(diverged.remoteHead(), before.remoteHead)
  assert.equal(diverged.status(), before.status)

  const noRemote = makeFixture(t)
  git(noRemote.repo, ['remote', 'remove', 'origin'])
  const noRemoteHead = noRemote.head()
  const noRemotePkg = noRemote.pkgText()
  assert.throws(() => lib.runRelease(releaseOptions(noRemote)), /cannot read origin\/main from remote/)
  assert.equal(noRemote.head(), noRemoteHead)
  assert.equal(noRemote.pkgText(), noRemotePkg)

  const emptyOrigin = makeFixture(t)
  git(emptyOrigin.origin, ['update-ref', '-d', 'refs/heads/main'])
  const emptyHead = emptyOrigin.head()
  const emptyPkg = emptyOrigin.pkgText()
  assert.throws(() => lib.runRelease(releaseOptions(emptyOrigin)), /remote origin\/main is missing/)
  assert.equal(emptyOrigin.head(), emptyHead)
  assert.equal(emptyOrigin.pkgText(), emptyPkg)
})

// ---------------------------------------------------------------------------
// 门禁先于任何写入
// ---------------------------------------------------------------------------

test('any gate failure leaves package.json, HEAD, remote and publish untouched', (t) => {
  const failures = [
    { name: 'throwing gate', runChecks: () => { throw new Error(`e2e exploded with ${TOKEN}`) }, pattern: /pre-release checks failed: e2e exploded with \[REDACTED\]/ },
    { name: 'non-zero gate', runChecks: () => ({ ok: false, status: 1, failedCheck: 'e2e checklist', stderr: `client failed ${TOKEN}` }), pattern: /pre-release checks failed \(e2e checklist\): client failed \[REDACTED\]/ },
    { name: 'undefined result', runChecks: () => undefined, pattern: /pre-release checks failed/ },
    { name: 'zero status is the only success', runChecks: () => ({ status: 1, stderr: 'unit fail' }), pattern: /pre-release checks failed \(gate\): unit fail/ },
  ]
  for (const failure of failures) {
    const fixture = makeFixture(t)
    const before = { head: fixture.head(), pkgText: fixture.pkgText(), remoteHead: fixture.remoteHead() }
    let publishCalled = 0
    assert.throws(
      () => lib.runRelease(releaseOptions(fixture, {
        runChecks: failure.runChecks,
        publish: () => { publishCalled += 1; return { status: 0 } },
      })),
      (error) => {
        assert.match(error.message, failure.pattern)
        assert.equal(error.message.includes(TOKEN), false, `${failure.name} leaked the token`)
        assert.match(error.message, /No files were changed and nothing was pushed or published/)
        return true
      },
    )
    assert.equal(publishCalled, 0)
    assertUnchanged(fixture, before, `after ${failure.name}`)
  }
})

test('runReleaseChecks stops at the first failing real gate and reports its name', () => {
  const seen = []
  const spawn = (command, args, options) => {
    seen.push({ command, args, options })
    if (args[0] === 'run' && args[1] === 'test:e2e') return { status: 1, stdout: '', stderr: 'checklist failed' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const result = lib.runReleaseChecks('/tmp/not-used', BASE_ENV, spawn)
  assert.equal(result.ok, false)
  assert.equal(result.failedCheck, 'e2e checklist')
  assert.equal(result.status, 1)
  assert.deepEqual(seen.map((call) => call.args), [['test'], ['run', 'test:e2e']])
  assert.equal(seen[0].options.cwd, '/tmp/not-used')
  assert.equal(seen[0].options.env, BASE_ENV)
})

test('state changing during checks aborts before touching package.json', (t) => {
  const fixture = makeFixture(t)
  const beforePkg = fixture.pkgText()
  const beforeRemote = fixture.remoteHead()
  let publishCalled = 0
  assert.throws(
    () => lib.runRelease(releaseOptions(fixture, {
      runChecks: () => {
        commitLocal(fixture.repo, 'README.md', 'changed while tests ran\n', 'chore: concurrent edit')
        return { ok: true, status: 0 }
      },
      publish: () => { publishCalled += 1; return { status: 0 } },
    })),
    /HEAD changed while pre-release checks were running/,
  )
  assert.equal(publishCalled, 0)
  assert.equal(fixture.pkgText(), beforePkg)
  assert.equal(fixture.status(), '')
  assert.notEqual(fixture.head(), fixture.remoteHead(), 'no release commit or push may happen')
  assert.equal(fixture.remoteHead(), beforeRemote)
})

test('commit failure restores package.json exactly and unstages it without changing HEAD/remote', (t) => {
  const fixture = makeFixture(t)
  const oldHead = fixture.head()
  const oldPkg = fixture.pkgText()
  let publishes = 0
  const spawn = recordingSpawn((call) => {
    const args = gitArgsOf(call)
    if (call.command === 'git' && args[0] === 'commit') return { status: 1, stdout: '', stderr: 'commit rejected by hook' }
    return undefined
  })
  assert.throws(
    () => lib.runRelease(releaseOptions(fixture, {
      spawn,
      publish: () => { publishes += 1; return { status: 0 } },
    })),
    /git commit failed: commit rejected by hook/,
  )
  assert.equal(publishes, 0)
  assert.equal(fixture.head(), oldHead)
  assert.equal(fixture.remoteHead(), oldHead)
  assert.equal(fixture.pkgText(), oldPkg)
  assert.equal(fixture.status(), '')
  assert.equal(out(fixture.repo, ['diff', '--cached', '--name-only']), '')
})

test('only package.json is ever committed; foreign staged content is preserved and package.json restored', (t) => {
  const fixture = makeFixture(t)
  const oldHead = fixture.head()
  const oldPkg = fixture.pkgText()
  let injected = false
  let publishes = 0
  const spawn = recordingSpawn((call) => {
    const args = gitArgsOf(call)
    if (!injected && call.command === 'git' && args[0] === 'add' && args.includes('package.json')) {
      injected = true
      const real = spawnSync('git', call.args, call.options)
      write(fixture.repo, 'README.md', 'foreign staged content\n')
      git(fixture.repo, ['add', '--', 'README.md'])
      return real
    }
    return undefined
  })
  assert.throws(
    () => lib.runRelease(releaseOptions(fixture, {
      spawn,
      publish: () => { publishes += 1; return { status: 0 } },
    })),
    /refusing to commit: staged paths must be exactly package\.json, got: (README\.md, package\.json|package\.json, README\.md)/,
  )
  assert.equal(injected, true)
  assert.equal(publishes, 0)
  assert.equal(fixture.head(), oldHead)
  assert.equal(fixture.remoteHead(), oldHead)
  assert.equal(fixture.pkgText(), oldPkg)
  assert.equal(out(fixture.repo, ['diff', '--cached', '--name-only']), 'README.md', 'foreign staged file must be preserved')
  assert.equal(out(fixture.repo, ['show', ':package.json']), oldPkg.trimEnd())
  assert.match(fixture.status(), /^M {2}README\.md$/m)
})

// ---------------------------------------------------------------------------
// push 失败/远端变化/响应失败
// ---------------------------------------------------------------------------

test('push failure keeps the release commit local, does not force-push, never publishes', (t) => {
  const fixture = makeFixture(t)
  const oldHead = fixture.head()
  let publishes = 0
  const spawn = recordingSpawn((call) => {
    const args = gitArgsOf(call)
    if (call.command === 'git' && args[0] === 'push') return { status: 1, stdout: '', stderr: 'remote unavailable' }
    return undefined
  })
  assert.throws(
    () => lib.runRelease(releaseOptions(fixture, {
      spawn,
      pushAttempts: 2,
      publish: () => { publishes += 1; return { status: 0 } },
    })),
    /push failed after 2 attempt\(s\): remote unavailable[\s\S]*release commit is still local and npm publish was skipped/,
  )
  assert.equal(publishes, 0)
  assert.equal(fixture.remoteHead(), oldHead)
  assert.notEqual(fixture.head(), oldHead)
  assert.equal(fixture.version(), '1.3.0')
  assert.equal(fixture.status(), '')
  const pushes = spawn.calls.filter((call) => call.command === 'git' && gitArgsOf(call)[0] === 'push')
  assert.equal(pushes.length, 2)
  for (const call of pushes) {
    const args = gitArgsOf(call)
    assert.equal(args.some((arg) => arg === '--force' || arg === '-f' || arg.startsWith('+')), false)
    assert.match(args[args.length - 1], /^[0-9a-f]{40}:refs\/heads\/main$/)
  }
})

test('push success without remote SHA equality is reported as failure and skips npm publish', (t) => {
  const fixture = makeFixture(t)
  const oldHead = fixture.head()
  let pushed = false
  let publishes = 0
  const spawn = recordingSpawn((call) => {
    const args = gitArgsOf(call)
    if (call.command === 'git' && args[0] === 'push') pushed = true
    if (call.command === 'git' && args[0] === 'ls-remote' && pushed) {
      return { status: 0, stdout: `${oldHead}\trefs/heads/main\n`, stderr: '' }
    }
    return undefined
  })
  assert.throws(
    () => lib.runRelease(releaseOptions(fixture, {
      spawn,
      publish: () => { publishes += 1; return { status: 0 } },
    })),
    /push verification failed: origin\/main is .* expected release commit .*; npm publish was skipped/,
  )
  assert.equal(publishes, 0)
  assert.notEqual(fixture.remoteHead(), oldHead, 'fixture push really advanced the remote')
  assert.equal(fixture.remoteHead(), fixture.head())
})

test('remote main advancing after release checks aborts the push without publishing', (t) => {
  const fixture = makeFixture(t)
  const other = cloneOther(t, fixture)
  const oldHead = fixture.head()
  let remoteReads = 0
  let publishes = 0
  const spawn = recordingSpawn((call) => {
    const args = gitArgsOf(call)
    if (call.command === 'git' && args[0] === 'ls-remote') {
      remoteReads += 1
      if (remoteReads === 3) {
        commitLocal(other, 'README.md', 'remote moved concurrently\n', 'fix: concurrent remote commit')
        git(other, ['push', 'origin', 'main'])
      }
    }
    return undefined
  })
  assert.throws(
    () => lib.runRelease(releaseOptions(fixture, {
      spawn,
      publish: () => { publishes += 1; return { status: 0 } },
    })),
    /(?:is not an ancestor of local|cannot verify that origin\/main .* is an ancestor)[\s\S]*release commit .* remains local; npm publish was skipped/,
  )
  assert.equal(publishes, 0)
  assert.equal(fixture.remoteHead(), out(other, ['rev-parse', 'HEAD']))
  assert.notEqual(fixture.remoteHead(), oldHead)
  assert.notEqual(fixture.head(), fixture.remoteHead(), 'local release commit was not pushed')
  assert.equal(fixture.version(), '1.3.0')
})

test('publish failure after a verified push is thrown with secrets redacted and no success claim', (t) => {
  const fixture = makeFixture(t)
  let publishes = 0
  assert.throws(
    () => lib.runRelease(releaseOptions(fixture, {
      publish: () => {
        publishes += 1
        return { status: 1, stdout: 'must not print', stderr: `E401 denied ${TOKEN}` }
      },
    })),
    (error) => {
      assert.match(error.message, /^npm publish failed: E401 denied \[REDACTED\]/)
      assert.equal(error.message.includes(TOKEN), false)
      assert.equal(/published /.test(error.message), false)
      return true
    },
  )
  assert.equal(publishes, 1)
  assert.equal(fixture.remoteHead(), fixture.head(), 'push already succeeded before publish failed')
  assert.equal(fixture.version(), '1.3.0')
  assert.equal(fixture.status(), '')
})

// ---------------------------------------------------------------------------
// 从提交打包、敏感/忽略/属性/类型检查与精确 manifest
// ---------------------------------------------------------------------------

function extractTarball(t, buffer) {
  const extract = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-release-extract-'))
  t.after(() => cleanup(extract))
  const tgz = path.join(extract, 'package.tgz')
  fs.writeFileSync(tgz, buffer)
  const tar = spawnSync('tar', ['-xzf', tgz, '-C', extract], { encoding: 'utf8' })
  assert.equal(tar.status, 0, tar.stderr || (tar.error && tar.error.message))
  return extract
}

test('buildPublishArtifact packages only the commit allowlist, ignoring dirty and untracked worktree files', (t) => {
  const fixture = makeFixture(t)
  const commit = fixture.head()
  write(fixture.repo, 'README.md', 'DIRTY UNCOMMITTED README\n')
  write(fixture.repo, 'lib/a.js', 'DIRTY UNCOMMITTED JS\n')
  write(fixture.repo, 'lib/untracked.js', 'UNTRACKED\n')
  write(fixture.repo, 'untracked-root.js', 'UNTRACKED\n')

  const artifact = direct.buildPublishArtifact({ repoDir: fixture.repo, commit })
  assert.equal(artifact.name, 'dsh-release-fixture')
  assert.equal(artifact.version, '1.2.3')
  assert.equal(artifact.commit, commit)
  assert.deepEqual(artifact.files, ['README.md', 'lib/a.js', 'package.json'])
  assert.equal(Buffer.isBuffer(artifact.tarballBuffer), true)
  assert.equal(artifact.shasum, crypto.createHash('sha1').update(artifact.tarballBuffer).digest('hex'))
  assert.equal(artifact.integrity, 'sha512-' + crypto.createHash('sha512').update(artifact.tarballBuffer).digest('base64'))
  assert.equal(artifact.manifest.version, '1.2.3')
  assert.equal(artifact.manifest._id, 'dsh-release-fixture@1.2.3')
  assert.equal(artifact.manifest.dist.shasum, artifact.shasum)
  assert.equal(artifact.manifest.dist.integrity, artifact.integrity)
  assert.equal(artifact.manifest.dist.tarball, 'https://registry.npmjs.org/dsh-release-fixture/-/dsh-release-fixture-1.2.3.tgz')
  assert.equal(artifact.manifest.readme, '# fixture\n\ncommitted readme\n')

  const extract = extractTarball(t, artifact.tarballBuffer)
  assert.equal(fs.readFileSync(path.join(extract, 'package', 'README.md'), 'utf8'), '# fixture\n\ncommitted readme\n')
  assert.equal(fs.readFileSync(path.join(extract, 'package', 'lib', 'a.js'), 'utf8'), 'module.exports = 42\n')
  assert.equal(fs.existsSync(path.join(extract, 'package', 'lib', 'untracked.js')), false)
  assert.equal(fs.existsSync(path.join(extract, 'package', 'untracked-root.js')), false)
  assert.equal(fs.existsSync(path.join(extract, '.git')), false)
})

test('assertArchiveManifest requires the exact tgz member set (no missing, extra or duplicate)', () => {
  const expected = ['README.md', 'lib/a.js', 'package.json']
  const files = expected.map((item) => `package/${item}`)
  const actual = ['package/', 'package/lib/', ...files]
  assert.deepEqual(direct.assertArchiveManifest(actual, expected), files.slice().sort())
  assert.throws(() => direct.assertArchiveManifest(actual.filter((item) => item !== 'package/README.md'), expected), /missing: package\/README\.md/)
  assert.throws(() => direct.assertArchiveManifest([...actual, 'package/untracked.js'], expected), /unexpected: package\/untracked\.js/)
  assert.throws(() => direct.assertArchiveManifest([...actual, actual[0]], expected), /duplicate or ordering anomaly/)
  assert.throws(() => direct.assertArchiveManifest(actual.filter((item) => item !== 'package/lib/'), expected), /missing: package\/lib\//)
  assert.throws(() => direct.assertArchiveManifest([...actual, 'package/extra/'], expected), /unexpected: package\/extra\//)
  assert.throws(() => direct.assertArchiveManifest(files, expected), /missing: package\//)
})

test('sensitiveReason rejects .env*, keys, credential stores and sensitive directories even under safe-looking names', () => {
  for (const candidate of [
    '.env', '.env.local', '.env.production', '.env.example', 'config/.envrc',
    'server.pem', 'certs/private.PEM', 'tls.key', 'keys/id_rsa', 'keys/id_rsa.pub',
    'keys/id_ed25519', 'keys/id_ecdsa', '.ssh/config', '.aws/credentials',
    'deploy.p12', 'deploy.pfx', 'deploy.p8', 'deploy.ppk', 'store.jks', 'store.keystore', 'vault.kdbx',
    '.npmrc', '.yarnrc', '.yarnrc.yml', '.netrc', '.pypirc', '.git-credentials', '.htpasswd',
    'authorized_keys', 'credentials.json', 'secrets.yml', 'token.txt', 'api.token', 'db.password',
  ]) {
    assert.ok(direct.sensitiveReason(candidate), `should reject ${candidate}`)
  }
  for (const safe of ['lib/keys.js', 'docs/environment.md', 'src/tokenizer.js', 'keyboard/keymap.js', 'node_modules/icon.svg']) {
    assert.equal(direct.sensitiveReason(safe), null, `should allow ${safe}`)
  }
})

test('normalizeAllowEntry only accepts literal relative POSIX file or directory entries', () => {
  assert.equal(direct.normalizeAllowEntry('lib'), 'lib')
  assert.equal(direct.normalizeAllowEntry('docs/DETAIL.md'), 'docs/DETAIL.md')
  assert.equal(direct.normalizeAllowEntry('docs/'), 'docs')
  for (const unsafe of [
    '', ' ', ' lib', 'lib ', '/etc/passwd', 'C:/secret.txt', '..', '../secret.txt',
    'lib/../secret.txt', 'lib//a.js', 'lib\\a.js', 'lib/*', 'lib/**/*.js', '!lib/a.js',
    'docs/{a,b}.md', 'a?.txt', 'a[0].txt', null, 42,
  ]) {
    assert.throws(() => direct.normalizeAllowEntry(unsafe), /refusing to publish:/, `should reject ${JSON.stringify(unsafe)}`)
  }
})

for (const item of [
  { label: '.env root', file: '.env', files: ['.env', 'README.md'] },
  { label: 'nested *.pem in recursive directory', file: 'lib/server.pem', files: ['lib', 'README.md'] },
  { label: '*.key explicit file', file: 'cert.key', files: ['cert.key', 'README.md'] },
  { label: 'id_rsa in recursive directory', file: 'keys/id_rsa', files: ['keys', 'README.md'] },
]) {
  test(`buildPublishArtifact rejects tracked ignored sensitive file: ${item.label}`, (t) => {
    const fixture = makeFixture(t, {
      packageOverrides: { files: item.files },
      setup: (repo) => write(repo, item.file, 'TOP SECRET MATERIAL\n'),
    })
    assert.equal(git(fixture.repo, ['ls-files', '--error-unmatch', '--', item.file], { allowFail: true }).status, 0)
    assert.equal(out(fixture.repo, ['ls-files', '--', item.file]), item.file, 'fixture must actually track the file')
    assert.equal(git(fixture.repo, ['check-ignore', '--no-index', '--', item.file], { allowFail: true }).status, 0, 'fixture must be ignored')
    assert.throws(
      () => direct.buildPublishArtifact({ repoDir: fixture.repo, commit: fixture.head() }),
      /refusing to publish: sensitive path in package allowlist \(.+\): /,
    )
  })
}

test('buildPublishArtifact rejects a tracked ignored non-sensitive file reached through a directory', (t) => {
  const fixture = makeFixture(t, {
    setup: (repo) => write(repo, 'lib/ignored.txt', 'tracked despite ignored\n'),
  })
  assert.equal(out(fixture.repo, ['ls-files', '--', 'lib/ignored.txt']), 'lib/ignored.txt')
  assert.equal(git(fixture.repo, ['check-ignore', '--no-index', '--', 'lib/ignored.txt'], { allowFail: true }).status, 0)
  assert.throws(
    () => direct.buildPublishArtifact({ repoDir: fixture.repo, commit: fixture.head() }),
    /ignored paths are present in the package allowlist: lib\/ignored\.txt/,
  )
})

for (const attribute of ['export-ignore', 'export-subst']) {
  test(`buildPublishArtifact rejects git attribute ${attribute} that would make archive differ from the commit`, (t) => {
    const fixture = makeFixture(t, {
      setup: (repo) => write(repo, '.gitattributes', `lib/a.js ${attribute}\n`),
    })
    assert.throws(
      () => direct.buildPublishArtifact({ repoDir: fixture.repo, commit: fixture.head() }),
      new RegExp(`git attribute ${attribute}=set is set for lib/a\\.js`),
    )
  })
}

test('buildPublishArtifact rejects symlinks, missing allowlist entries, globs and empty files allowlists', (t) => {
  const symlink = makeFixture(t)
  const blob = spawnSync('git', ['-C', symlink.repo, 'hash-object', '-w', '--stdin'], { input: 'lib/a.js\n', encoding: 'utf8' })
  assert.equal(blob.status, 0, blob.stderr)
  git(symlink.repo, ['update-index', '--add', '--cacheinfo', `120000,${blob.stdout.trim()},lib/link.js`])
  git(symlink.repo, ['commit', '-m', 'chore: add symlink entry'])
  assert.throws(
    () => direct.buildPublishArtifact({ repoDir: symlink.repo, commit: symlink.head() }),
    /package path lib\/link\.js is not a regular file \(mode 120000, type blob\)/,
  )

  const missing = makeFixture(t, { packageOverrides: { files: ['lib', 'missing.txt'] } })
  assert.throws(
    () => direct.buildPublishArtifact({ repoDir: missing.repo, commit: missing.head() }),
    /files entry is missing from commit .*: missing\.txt/,
  )

  const glob = makeFixture(t, { packageOverrides: { files: ['lib/*.js'] } })
  assert.throws(
    () => direct.buildPublishArtifact({ repoDir: glob.repo, commit: glob.head() }),
    /globs are not supported in package\.json files/,
  )

  const empty = makeFixture(t, { packageOverrides: { files: [] } })
  assert.throws(
    () => direct.buildPublishArtifact({ repoDir: empty.repo, commit: empty.head() }),
    /package\.json must declare a non-empty files allowlist/,
  )

  assert.throws(
    () => direct.buildPublishArtifact({ repoDir: symlink.repo, commit: 'HEAD' }),
    /packager requires a full commit id/,
  )
})

// ---------------------------------------------------------------------------
// registry GET/PUT 与响应脱敏
// ---------------------------------------------------------------------------

function artifactFor(t, packageOverrides = {}, setup) {
  const fixture = makeFixture(t, { packageOverrides, setup })
  return {
    fixture,
    artifact: direct.buildPublishArtifact({ repoDir: fixture.repo, commit: fixture.head() }),
  }
}

test('publishToRegistry on 404 PUTs the commit manifest, installs latest, and never logs the token', async (t) => {
  const { artifact } = artifactFor(t)
  const { fetchImpl, requests } = fakeFetch({ getStatus: 404, putStatus: 201, putBody: `server echo ${TOKEN}` })
  const logs = []
  const result = await direct.publishToRegistry({
    artifact,
    env: { NPM_TOKEN: TOKEN },
    fetch: fetchImpl,
    log: (...args) => logs.push(args.join(' ')),
  })
  assert.equal(result.ok, true)
  assert.equal(result.status, 201)
  assert.equal(result.version, '1.2.3')
  assert.deepEqual(result.distTags, { latest: '1.2.3' })
  assert.equal(requests.length, 2)
  assert.equal(requests[0].method, 'GET')
  assert.equal(requests[0].url, 'https://registry.npmjs.org/dsh-release-fixture')
  assert.equal(requests[0].headers.accept, 'application/json')
  assert.equal(requests[1].method, 'PUT')
  assert.equal(requests[1].url, 'https://registry.npmjs.org/dsh-release-fixture')
  assert.equal(requests[1].headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(requests[1].headers['content-type'], 'application/json')
  const body = JSON.parse(requests[1].body)
  assert.equal(body._id, 'dsh-release-fixture')
  assert.equal(body.name, 'dsh-release-fixture')
  assert.equal(body.access, 'public')
  assert.deepEqual(body['dist-tags'], { latest: '1.2.3' })
  assert.deepEqual(Object.keys(body.versions), ['1.2.3'])
  assert.deepEqual(body.versions['1.2.3'], artifact.manifest)
  assert.equal(body.versions['1.2.3'].dist.integrity, artifact.integrity)
  const attachment = body._attachments['dsh-release-fixture-1.2.3.tgz']
  assert.equal(attachment.content_type, 'application/octet-stream')
  assert.equal(attachment.length, artifact.tarballBuffer.length)
  assert.deepEqual(Buffer.from(attachment.data, 'base64'), artifact.tarballBuffer)
  const output = logs.join('\n')
  assert.equal(output.includes(TOKEN), false)
  assert.match(output, /\[REDACTED\]/)
  assert.match(output, /published dsh-release-fixture@1\.2\.3/)
  assert.equal(JSON.stringify(result).includes(TOKEN), false)
})

test('publishToRegistry preserves other dist-tags and only sends the new version in versions', async (t) => {
  const { artifact } = artifactFor(t)
  const existing = {
    name: 'dsh-release-fixture',
    versions: { '1.2.2': { name: 'dsh-release-fixture', version: '1.2.2' } },
    'dist-tags': { latest: '1.2.2', next: '2.0.0-beta.1', legacy: '1.0.0' },
  }
  const { fetchImpl, requests } = fakeFetch({ getStatus: 200, getBody: existing, putStatus: 201, putBody: '{}' })
  const result = await direct.publishToRegistry({ artifact, env: { NPM_TOKEN: TOKEN }, fetch: fetchImpl, log: noLog })
  const body = JSON.parse(requests[1].body)
  assert.deepEqual(body['dist-tags'], { latest: '1.2.3', next: '2.0.0-beta.1', legacy: '1.0.0' })
  assert.deepEqual(Object.keys(body.versions), ['1.2.3'])
  assert.deepEqual(result.distTags, { latest: '1.2.3', next: '2.0.0-beta.1', legacy: '1.0.0' })
})

test('publishToRegistry refuses an existing version or a target not greater than latest, before PUT', async (t) => {
  const { artifact } = artifactFor(t)
  const cases = [
    {
      label: 'version already exists even when above latest',
      getBody: { versions: { '1.2.3': {}, '1.2.2': {} }, 'dist-tags': { latest: '1.2.2' } },
      pattern: /already exists in the registry/,
    },
    {
      label: 'target below latest and absent from versions',
      getBody: { versions: { '1.2.2': {} }, 'dist-tags': { latest: '2.0.0' } },
      pattern: /must be greater than registry latest 2\.0\.0/,
    },
    {
      label: 'target equals latest but is strangely absent from versions',
      getBody: { versions: { '1.2.2': {} }, 'dist-tags': { latest: '1.2.3' } },
      pattern: /must be greater than registry latest 1\.2\.3/,
    },
    {
      label: 'no stable latest tag',
      getBody: { versions: { '1.2.2': {} }, 'dist-tags': { next: '1.2.3' } },
      pattern: /has no stable latest dist-tag/,
    },
    {
      label: 'prerelease latest tag',
      getBody: { versions: { '1.2.2': {} }, 'dist-tags': { latest: '1.3.0-rc.1' } },
      pattern: /has no stable latest dist-tag/,
    },
    {
      label: 'malformed versions',
      getBody: { versions: [], 'dist-tags': { latest: '1.2.2' } },
      pattern: /invalid versions or dist-tags/,
    },
  ]
  for (const entry of cases) {
    let puts = 0
    const fetchImpl = async (_url, init = {}) => {
      if ((init.method || 'GET') === 'GET') return new Response(JSON.stringify(entry.getBody), { status: 200 })
      puts += 1
      return new Response('{}', { status: 201 })
    }
    await assert.rejects(
      direct.publishToRegistry({ artifact, env: { NPM_TOKEN: TOKEN }, fetch: fetchImpl, log: noLog }),
      entry.pattern,
      entry.label,
    )
    assert.equal(puts, 0, `${entry.label}: must not PUT`)
  }
})

test('publishToRegistry enforces the same one-step version policy as preflight', async (t) => {
  const { artifact } = artifactFor(t)
  for (const [latest, pattern] of [
    ['1.1.9', /not the next sequential release after 1\.1\.9; expected 1\.1\.10 \(patch\) or 1\.2\.0 \(minor\)/],
    ['1.2.1', /not the next sequential release after 1\.2\.1; expected 1\.2\.2 \(patch\) or 1\.3\.0 \(minor\)/],
    ['1.2.0', /not the next sequential release after 1\.2\.0; expected 1\.2\.1 \(patch\) or 1\.3\.0 \(minor\)/],
  ]) {
    let puts = 0
    const fetchImpl = async (_url, init = {}) => {
      if ((init.method || 'GET') === 'GET') {
        return new Response(JSON.stringify({
          versions: { [latest]: {} },
          'dist-tags': { latest },
        }), { status: 200 })
      }
      puts += 1
      return new Response('{}', { status: 201 })
    }
    await assert.rejects(
      direct.publishToRegistry({ artifact, env: { NPM_TOKEN: TOKEN }, fetch: fetchImpl, log: noLog }),
      pattern,
      `registry latest ${latest} must not accept 1.2.3`,
    )
    assert.equal(puts, 0)
  }

  const minorArtifact = artifactFor(t, { version: '2.19.0' }).artifact
  let uploadedBody
  const fetchImpl = async (_url, init = {}) => {
    if ((init.method || 'GET') === 'GET') {
      return new Response(JSON.stringify({
        versions: { '2.18.4': {}, '2.18.5': {} },
        'dist-tags': { latest: '2.18.5' },
      }), { status: 200 })
    }
    uploadedBody = JSON.parse(init.body)
    return new Response('{}', { status: 201 })
  }
  const result = await direct.publishToRegistry({ artifact: minorArtifact, env: { NPM_TOKEN: TOKEN }, fetch: fetchImpl, log: noLog })
  assert.equal(result.ok, true)
  assert.deepEqual(uploadedBody['dist-tags'], { latest: '2.19.0' })
})

test('publishToRegistry rejects every non-OK PUT response without success logs and redacts the token', async (t) => {
  const { artifact } = artifactFor(t)
  for (const status of [401, 403, 409, 500, 503]) {
    const logs = []
    const { fetchImpl } = fakeFetch({
      getStatus: 404,
      putStatus: status,
      putBody: `registry rejected ${TOKEN} npm_otherSecretToken1234567890abcd`,
    })
    await assert.rejects(
      direct.publishToRegistry({ artifact, env: { NPM_TOKEN: TOKEN }, fetch: fetchImpl, log: (...args) => logs.push(args.join(' ')) }),
      (error) => {
        assert.match(error.message, new RegExp(`npm publish failed: HTTP ${status}:`))
        assert.equal(error.message.includes(TOKEN), false)
        assert.equal(error.message.includes('npm_otherSecretToken1234567890abcd'), false)
        assert.equal(/published dsh-release-fixture/.test(error.message), false)
        return true
      },
      `HTTP ${status}`,
    )
    assert.deepEqual(logs, [], `HTTP ${status}: nothing may be logged before success`)
  }
})

test('publishToRegistry fails closed on bad GET responses, missing latest, malformed JSON and network errors', async (t) => {
  const { artifact } = artifactFor(t)

  for (const status of [401, 403, 500]) {
    const { fetchImpl, requests } = fakeFetch({
      getStatus: status,
      getBody: `GET leaked ${TOKEN}`,
      putStatus: 201,
    })
    const logs = []
    await assert.rejects(
      direct.publishToRegistry({ artifact, env: { NPM_TOKEN: TOKEN }, fetch: fetchImpl, log: (...args) => logs.push(args.join(' ')) }),
      (error) => /registry lookup returned HTTP/.test(error.message) && error.message.includes(TOKEN) === false,
    )
    assert.equal(requests.length, 1, 'GET failure must not PUT')
    assert.deepEqual(logs, [])
  }

  for (const badJson of ['<html>not json</html>', 'null', '[]']) {
    const { fetchImpl, requests } = fakeFetch({ getStatus: 200, getBody: badJson })
    await assert.rejects(
      direct.publishToRegistry({ artifact, env: { NPM_TOKEN: TOKEN }, fetch: fetchImpl, log: noLog }),
      /not valid JSON|not a packument object/,
    )
    assert.equal(requests.length, 1)
  }

  const network = async () => { throw new Error(`connect failed using ${TOKEN}`) }
  await assert.rejects(
    direct.publishToRegistry({ artifact, env: { NPM_TOKEN: TOKEN }, fetch: network, log: noLog }),
    (error) => /registry lookup failed: connect failed/.test(error.message) && error.message.includes(TOKEN) === false && /\[REDACTED\]/.test(error.message),
  )

  let fetched = 0
  await assert.rejects(
    direct.publishToRegistry({ artifact, env: { NPM_TOKEN: '   ' }, fetch: async () => { fetched += 1; return new Response('{}') }, log: noLog }),
    /missing NPM_TOKEN/,
  )
  assert.equal(fetched, 0)
})

// ---------------------------------------------------------------------------
// 独立发布路径
// ---------------------------------------------------------------------------

test('standalonePublish verifies main/clean/remote, runs real injected gate, packages commit, then publishes', async (t) => {
  const fixture = makeFixture(t)
  const { fetchImpl, requests } = fakeFetch({ getStatus: 404, putStatus: 201, putBody: 'created' })
  const logs = []
  let gates = 0
  const result = await direct.standalonePublish({
    repoDir: fixture.repo,
    env: { NPM_TOKEN: TOKEN },
    runChecks: (repoDir, env) => {
      gates += 1
      assert.equal(repoDir, fixture.repo)
      assert.equal(env.NPM_TOKEN, TOKEN)
      return { ok: true, status: 0 }
    },
    fetch: fetchImpl,
    log: (...args) => logs.push(args.join(' ')),
  })
  assert.equal(gates, 1)
  assert.equal(result.ok, true)
  assert.equal(result.commit, fixture.head())
  assert.deepEqual(result.files, ['README.md', 'lib/a.js', 'package.json'])
  assert.deepEqual(requests.map((request) => request.method), ['GET', 'PUT'])
  assert.match(logs.join('\n'), /published dsh-release-fixture@1\.2\.3/)
  const body = JSON.parse(requests[1].body)
  assert.deepEqual(body.versions['1.2.3'], direct.buildPublishArtifact({ repoDir: fixture.repo, commit: fixture.head() }).manifest)
})

test('standalonePublish defaults to running all three real npm gate commands in order before fetch', async (t) => {
  const fixture = makeFixture(t)
  const npmCalls = []
  const spawn = recordingSpawn((call) => {
    const command = String(call.command)
    if (command === 'npm' || command === 'npm.cmd') {
      npmCalls.push({ command, args: call.args, options: call.options })
      return { status: 0, stdout: 'gate ok', stderr: '' }
    }
    return undefined
  })
  const { fetchImpl, requests } = fakeFetch({ getStatus: 404, putStatus: 201, putBody: 'created' })
  const result = await direct.standalonePublish({
    repoDir: fixture.repo,
    spawn,
    env: { NPM_TOKEN: TOKEN },
    runChecks: undefined,
    fetch: fetchImpl,
    log: noLog,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(npmCalls.map((call) => call.args), [['test'], ['run', 'test:e2e'], ['run', 'check:client']])
  for (const call of npmCalls) {
    assert.equal(call.options.cwd, fixture.repo)
    assert.equal(call.options.env.NPM_TOKEN, TOKEN)
  }
  assert.deepEqual(requests.map((request) => request.method), ['GET', 'PUT'])
})

test('standalonePublish refuses wrong branch, detached HEAD, dirty tree and local-ahead remote before gates/fetch', async (t) => {
  let gates = 0
  let fetched = 0
  const fetchImpl = async () => { fetched += 1; return new Response('{}', { status: 404 }) }
  const runChecks = () => { gates += 1; return { ok: true, status: 0 } }
  const run = (fixture) => direct.standalonePublish({ repoDir: fixture.repo, env: { NPM_TOKEN: TOKEN }, runChecks, fetch: fetchImpl, log: noLog })

  const feature = makeFixture(t)
  git(feature.repo, ['switch', '-c', 'feature/publish'])
  await assert.rejects(run(feature), /current branch must be main, got "feature\/publish"/)

  const detached = makeFixture(t)
  git(detached.repo, ['checkout', '--detach', 'HEAD'])
  await assert.rejects(run(detached), /detached HEAD or an unborn branch is not allowed/)

  const dirty = makeFixture(t)
  write(dirty.repo, 'README.md', 'dirty worktree\n')
  await assert.rejects(run(dirty), /working tree and index must be clean, including untracked files/)

  const ahead = makeFixture(t)
  commitLocal(ahead.repo, 'README.md', 'local ahead but not pushed\n', 'fix: not pushed yet')
  await assert.rejects(run(ahead), /remote origin\/main .* does not match checked-out HEAD/)

  assert.equal(gates, 0)
  assert.equal(fetched, 0)
})

test('standalonePublish runs gates before packaging and publishes nothing when a gate fails', async (t) => {
  const fixture = makeFixture(t)
  let gates = 0
  let fetched = 0
  let packed = 0
  const spawn = recordingSpawn((call) => {
    if (gitArgsOf(call)[0] === 'archive') packed += 1
    return undefined
  })
  await assert.rejects(
    direct.standalonePublish({
      repoDir: fixture.repo,
      spawn,
      env: { NPM_TOKEN: TOKEN },
      runChecks: () => {
        gates += 1
        throw new Error(`unit tests failed with ${TOKEN}`)
      },
      fetch: async () => { fetched += 1; return new Response('{}') },
      log: noLog,
    }),
    (error) => /pre-release checks failed: unit tests failed with \[REDACTED\]/.test(error.message) && error.message.includes(TOKEN) === false,
  )
  assert.equal(gates, 1)
  assert.equal(fetched, 0)
  assert.equal(packed, 0)
})

test('standalonePublish aborts if HEAD changes during gates, even if it was also pushed', async (t) => {
  const fixture = makeFixture(t)
  let fetched = 0
  await assert.rejects(
    direct.standalonePublish({
      repoDir: fixture.repo,
      env: { NPM_TOKEN: TOKEN },
      runChecks: () => {
        commitLocal(fixture.repo, 'README.md', 'changed during gates\n', 'chore: concurrent commit')
        git(fixture.repo, ['push', 'origin', 'main'])
        return { ok: true, status: 0 }
      },
      fetch: async () => { fetched += 1; return new Response('{}') },
      log: noLog,
    }),
    /HEAD changed while pre-release checks were running/,
  )
  assert.equal(fetched, 0)
  assert.equal(fixture.version(), '1.2.3')
})

test('standalonePublish aborts when remote main moves after local artifact verification', async (t) => {
  const fixture = makeFixture(t)
  const other = cloneOther(t, fixture)
  let fetched = 0
  let moved = false
  const spawn = recordingSpawn((call) => {
    const args = gitArgsOf(call)
    if (!moved && call.command === 'git' && args[0] === 'archive') {
      moved = true
      commitLocal(other, 'README.md', 'moved while packaging\n', 'fix: remote race')
      git(other, ['push', 'origin', 'main'])
    }
    return undefined
  })
  await assert.rejects(
    direct.standalonePublish({
      repoDir: fixture.repo,
      spawn,
      env: { NPM_TOKEN: TOKEN },
      runChecks: () => ({ ok: true, status: 0 }),
      fetch: async () => { fetched += 1; return new Response('{}') },
      log: noLog,
    }),
    /remote origin\/main is .* expected release commit .*; npm publish was skipped/,
  )
  assert.equal(moved, true)
  assert.equal(fetched, 0)
  assert.notEqual(fixture.remoteHead(), fixture.head())
})

// ---------------------------------------------------------------------------
// 配置/工作流回归约束
// ---------------------------------------------------------------------------

test('package test script auto-discovers all test/*.test.cjs files', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts.test, 'node --test test/*.test.cjs')
  assert.equal(pkg.scripts['test:e2e'], 'node test/e2e-checklist.cjs')
})

test('workflows pin every action to a full commit SHA, keep read-only permissions and serialize tag publishes', () => {
  const dir = path.join(ROOT, '.github', 'workflows')
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  assert.ok(files.length >= 2)
  for (const file of files) {
    const yaml = fs.readFileSync(path.join(dir, file), 'utf8')
    const uses = [...yaml.matchAll(/^\s*uses:\s*([^\s#]+)/gm)].map((match) => match[1])
    assert.ok(uses.length > 0, `${file} should use actions`)
    for (const ref of uses) {
      assert.match(ref, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/, `${file}: action ${ref} must be pinned to a full commit SHA`)
    }
    assert.match(yaml, /permissions:\s*\r?\n\s+contents:\s*read/, `${file}: must use read-only contents permission`)
    assert.equal(/permissions:\s*write-all|\bwrite\b/.test(yaml), false, `${file}: no write permission expected`)
  }
  const publish = fs.readFileSync(path.join(dir, 'publish.yml'), 'utf8')
  assert.match(publish, /concurrency:\s*\r?\n\s+group:\s*npm-publish-/)
  assert.match(publish, /cancel-in-progress:\s*false/)
  assert.match(publish, /git merge-base --is-ancestor "\$GITHUB_SHA" refs\/remotes\/origin\/main/)
  assert.match(publish, /npm publish --access public --ignore-scripts/)
  assert.match(publish, /classifyVersionStep\(latest, pkg\.version\)/)
  assert.match(publish, /registry version step \$\{step\.kind\}: \$\{latest\} -> \$\{pkg\.version\}/)
  const testYaml = fs.readFileSync(path.join(dir, 'test.yml'), 'utf8')
  for (const command of ['npm test', 'npm run test:e2e', 'npm run check:client']) {
    assert.ok(testYaml.includes(command), `test workflow should run ${command}`)
  }
})

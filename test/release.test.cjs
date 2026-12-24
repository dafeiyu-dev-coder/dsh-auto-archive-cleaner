/**
 * 发布流程回归：干净工作区预检、只提交 package.json、失败回滚/保留边界、
 * 发布步骤注入、publish.yml 标签守卫、.gitignore 规则。
 * 所有 git 操作都在系统临时目录里进行，不触碰真实仓库；不会真正调用 npm 发布。
 */
'use strict'

const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { ReleaseError, runPublishDirect, runRelease } = require('../scripts/release-lib.cjs')
const { checkReleaseTag } = require('../scripts/check-release.cjs')

const ROOT = path.resolve(__dirname, '..')
const tempDirs = []

after(() => {
  for (const dir of tempDirs.reverse()) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // 临时目录清理失败不影响测试结论。
    }
  }
})

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-release-test-'))
  tempDirs.push(dir)
  return dir
}

function rawGit(cwd, args) {
  return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
}

function gitOk(cwd, args) {
  const result = rawGit(cwd, args)
  assert.equal(
    result.status,
    0,
    `git ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`,
  )
  return (result.stdout || '').trim()
}

function bareGitOk(remote, args) {
  // 显式 --git-dir，避免本机 safe.bareRepository=explicit 时 -C 无法读取裸仓库。
  const result = spawnSync('git', ['--git-dir', remote, ...args], { encoding: 'utf8' })
  assert.equal(
    result.status,
    0,
    `bare git ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`,
  )
  return (result.stdout || '').trim()
}

function createRepo() {
  const base = makeTempDir()
  const remote = path.join(base, 'remote.git')
  const work = path.join(base, 'work')

  gitOk(base, ['init', '--bare', remote])
  bareGitOk(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  gitOk(base, ['init', work])
  gitOk(work, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  gitOk(work, ['config', 'user.name', 'Release Test'])
  gitOk(work, ['config', 'user.email', 'release-test@example.invalid'])
  gitOk(work, ['config', 'commit.gpgsign', 'false'])
  gitOk(work, ['config', 'core.autocrlf', 'false'])
  // 避免用户全局 hooks 干扰临时仓库里的真实 git commit。
  const emptyHooks = path.join(work, '.git', 'empty-hooks')
  fs.mkdirSync(emptyHooks, { recursive: true })
  gitOk(work, ['config', 'core.hooksPath', emptyHooks])

  const originalPackage = {
    name: 'release-fixture',
    version: '1.0.0',
    description: 'temporary fixture for release tests',
  }
  const originalPackageText = `${JSON.stringify(originalPackage, null, 2)}\n`
  fs.writeFileSync(path.join(work, 'package.json'), originalPackageText)
  fs.writeFileSync(path.join(work, 'README.md'), '# release fixture\n')
  gitOk(work, ['add', '--', 'package.json', 'README.md'])
  gitOk(work, ['commit', '-m', 'initial commit'])
  gitOk(work, ['remote', 'add', 'origin', remote])
  gitOk(work, ['push', 'origin', 'main'])

  return {
    base,
    remote,
    work,
    originalPackageText,
    initialHead: gitOk(work, ['rev-parse', 'HEAD']),
  }
}

function testEnv(overrides = {}) {
  return { ...process.env, NPM_TOKEN: 'fake-token-for-temp-repo', ...overrides }
}

function expectReleaseError(fn) {
  let caught
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert.ok(caught, 'expected runRelease to throw')
  assert.ok(caught instanceof ReleaseError, `expected ReleaseError, got: ${caught && caught.stack}`)
  return caught
}

function stubPublish(calls) {
  return (repoDir, env) => {
    calls.push({ repoDir, env })
    return { status: 0, stdout: 'stub publish ok', stderr: '' }
  }
}

function recordLogs(lines) {
  return (...args) => lines.push(args.map((value) => String(value)).join(' '))
}

function packageText(fixture) {
  return fs.readFileSync(path.join(fixture.work, 'package.json'), 'utf8')
}

function statusOf(fixture) {
  return gitOk(fixture.work, ['status', '--porcelain', '--untracked-files=all'])
}

function stagedOf(fixture) {
  return gitOk(fixture.work, ['diff', '--cached', '--name-only'])
}

test('非法或相同的版本号在改动任何文件前被拒绝', () => {
  const fixture = createRepo()
  const calls = []

  for (const candidate of ['', '1.2', 'v1.2.3', '1.2.3.4', '01.2.3', '1.2.3-beta', '1.2.3 ', '1.2.3\n', undefined]) {
    const error = expectReleaseError(() => runRelease({
      repoDir: fixture.work,
      version: candidate,
      env: testEnv(),
      publish: stubPublish(calls),
      log: () => {},
    }))
    assert.equal(error.exitCode, 2, `version ${String(candidate)} should be a usage error`)
    assert.match(error.message, /^usage: node scripts\/release\.cjs <x\.y\.z>/)
  }

  const same = expectReleaseError(() => runRelease({
    repoDir: fixture.work,
    version: '1.0.0',
    env: testEnv(),
    publish: stubPublish(calls),
    log: () => {},
  }))
  assert.equal(same.exitCode, 1)
  assert.match(same.message, /already matches package\.json/)

  assert.equal(packageText(fixture), fixture.originalPackageText)
  assert.equal(statusOf(fixture), '')
  assert.equal(gitOk(fixture.work, ['rev-parse', 'HEAD']), fixture.initialHead)
  assert.equal(calls.length, 0)
})

test('工作区、暂存区或未跟踪文件不干净时拒绝发版且不改动现场', async (t) => {
  await t.test('已跟踪文件有未暂存修改', () => {
    const fixture = createRepo()
    fs.appendFileSync(path.join(fixture.work, 'README.md'), 'dirty tracked edit\n')
    const before = statusOf(fixture)
    const calls = []
    const error = expectReleaseError(() => runRelease({
      repoDir: fixture.work,
      version: '1.0.1',
      env: testEnv(),
      publish: stubPublish(calls),
      log: () => {},
    }))
    assert.match(error.message, /must be clean/)
    assert.match(error.message, /README\.md/)
    assert.equal(packageText(fixture), fixture.originalPackageText)
    assert.equal(statusOf(fixture), before)
    assert.equal(gitOk(fixture.work, ['rev-parse', 'HEAD']), fixture.initialHead)
    assert.equal(calls.length, 0)
  })

  await t.test('存在未跟踪文件', () => {
    const fixture = createRepo()
    const sentinel = path.join(fixture.work, 'secret-sentinel.txt')
    fs.writeFileSync(sentinel, 'do not auto-stage or commit this\n')
    const before = statusOf(fixture)
    const calls = []
    const error = expectReleaseError(() => runRelease({
      repoDir: fixture.work,
      version: '1.0.1',
      env: testEnv(),
      publish: stubPublish(calls),
      log: () => {},
    }))
    assert.match(error.message, /must be clean/)
    assert.match(error.message, /secret-sentinel\.txt/)
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do not auto-stage or commit this\n')
    assert.equal(packageText(fixture), fixture.originalPackageText)
    assert.equal(statusOf(fixture), before)
    assert.equal(gitOk(fixture.work, ['rev-parse', 'HEAD']), fixture.initialHead)
    assert.equal(calls.length, 0)
  })

  await t.test('已有暂存改动', () => {
    const fixture = createRepo()
    fs.appendFileSync(path.join(fixture.work, 'README.md'), 'staged tracked edit\n')
    gitOk(fixture.work, ['add', '--', 'README.md'])
    const before = statusOf(fixture)
    const calls = []
    const error = expectReleaseError(() => runRelease({
      repoDir: fixture.work,
      version: '1.0.1',
      env: testEnv(),
      publish: stubPublish(calls),
      log: () => {},
    }))
    assert.match(error.message, /must be clean/)
    assert.match(error.message, /README\.md/)
    assert.equal(packageText(fixture), fixture.originalPackageText)
    assert.equal(statusOf(fixture), before)
    assert.equal(stagedOf(fixture), 'README.md')
    assert.equal(gitOk(fixture.work, ['rev-parse', 'HEAD']), fixture.initialHead)
    assert.equal(calls.length, 0)
  })
})

test('完整发布：只提交 package.json、推送 main 并调用发布步骤', () => {
  const fixture = createRepo()
  const env = testEnv()
  const calls = []
  const logs = []
  const gitCalls = []
  const spawn = (command, args, options) => {
    if (command === 'git') gitCalls.push(args)
    return spawnSync(command, args, options)
  }

  const result = runRelease({
    repoDir: fixture.work,
    version: '1.0.1',
    message: 'chore: release test 1.0.1',
    env,
    spawn,
    publish: stubPublish(calls),
    log: recordLogs(logs),
  })

  assert.equal(result.version, '1.0.1')
  assert.equal(result.message, 'chore: release test 1.0.1')
  assert.equal(result.pushed, true)

  const pkg = JSON.parse(packageText(fixture))
  assert.equal(pkg.version, '1.0.1')
  assert.equal(pkg.name, 'release-fixture')
  assert.equal(gitOk(fixture.work, ['log', '-1', '--format=%s']), 'chore: release test 1.0.1')
  assert.equal(gitOk(fixture.work, ['diff', '--name-only', 'HEAD~1', 'HEAD']), 'package.json')
  assert.equal(statusOf(fixture), '')
  assert.equal(
    bareGitOk(fixture.remote, ['rev-parse', 'refs/heads/main']),
    gitOk(fixture.work, ['rev-parse', 'HEAD']),
  )

  const addCalls = gitCalls.filter((args) => args.includes('add'))
  assert.equal(addCalls.length, 1)
  assert.deepEqual(addCalls[0], ['-C', fixture.work, 'add', '--', 'package.json'])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].repoDir, fixture.work)
  assert.equal(calls[0].env, env)
  assert.match(logs.join('\n'), /version -> 1\.0\.1/)
  assert.match(logs.join('\n'), /pushed/)
  assert.match(logs.join('\n'), /stub publish ok/)
  assert.ok(!logs.join('\n').includes(env.NPM_TOKEN), 'logs must not contain NPM_TOKEN')

  const second = runRelease({
    repoDir: fixture.work,
    version: '1.0.2',
    env,
    spawn,
    publish: stubPublish(calls),
    log: recordLogs(logs),
  })
  assert.equal(second.message, 'chore: release 1.0.2')
  assert.equal(JSON.parse(packageText(fixture)).version, '1.0.2')
  assert.equal(gitOk(fixture.work, ['log', '-1', '--format=%s']), 'chore: release 1.0.2')
  assert.equal(gitOk(fixture.work, ['diff', '--name-only', 'HEAD~1', 'HEAD']), 'package.json')
  assert.equal(statusOf(fixture), '')
  assert.equal(calls.length, 2)
  assert.equal(
    bareGitOk(fixture.remote, ['rev-parse', 'refs/heads/main']),
    gitOk(fixture.work, ['rev-parse', 'HEAD']),
  )
  for (const args of gitCalls.filter((entry) => entry.includes('add'))) {
    assert.deepEqual(args, ['-C', fixture.work, 'add', '--', 'package.json'])
  }
})

test('git add 失败会还原 package.json 并只撤回它的暂存状态', () => {
  const fixture = createRepo()
  const calls = []
  const spawn = (command, args, options) => {
    if (command === 'git' && args.includes('add')) {
      return { status: 1, stdout: '', stderr: 'simulated add failure' }
    }
    return spawnSync(command, args, options)
  }

  const error = expectReleaseError(() => runRelease({
    repoDir: fixture.work,
    version: '1.0.1',
    message: 'chore: release add-fail',
    env: testEnv(),
    spawn,
    publish: stubPublish(calls),
    log: () => {},
  }))
  assert.match(error.message, /git add failed: simulated add failure/)
  assert.equal(packageText(fixture), fixture.originalPackageText)
  assert.equal(statusOf(fixture), '')
  assert.equal(stagedOf(fixture), '')
  assert.equal(gitOk(fixture.work, ['rev-parse', 'HEAD']), fixture.initialHead)
  assert.equal(calls.length, 0)
})

test('git commit 失败会还原 package.json 并只撤回它的暂存状态', () => {
  const fixture = createRepo()
  const calls = []
  const spawn = (command, args, options) => {
    if (command === 'git' && args.includes('commit')) {
      return { status: 1, stdout: '', stderr: 'simulated commit failure' }
    }
    return spawnSync(command, args, options)
  }

  const error = expectReleaseError(() => runRelease({
    repoDir: fixture.work,
    version: '1.0.1',
    message: 'chore: release commit-fail',
    env: testEnv(),
    spawn,
    publish: stubPublish(calls),
    log: () => {},
  }))
  assert.match(error.message, /git commit failed: simulated commit failure/)
  assert.equal(packageText(fixture), fixture.originalPackageText)
  assert.equal(statusOf(fixture), '')
  assert.equal(stagedOf(fixture), '')
  assert.equal(gitOk(fixture.work, ['rev-parse', 'HEAD']), fixture.initialHead)
  assert.equal(calls.length, 0)
})

test('暂存区出现 package.json 以外的路径时拒绝提交并回滚', () => {
  const fixture = createRepo()
  const calls = []
  let commitCalled = false
  const spawn = (command, args, options) => {
    if (command === 'git' && args.includes('diff') && args.includes('--cached') && args.includes('--name-only')) {
      return { status: 0, stdout: 'package.json\0unexpected-secret.txt\0', stderr: '' }
    }
    if (command === 'git' && args.includes('commit')) commitCalled = true
    return spawnSync(command, args, options)
  }

  const error = expectReleaseError(() => runRelease({
    repoDir: fixture.work,
    version: '1.0.1',
    message: 'chore: release staged-verify-fail',
    env: testEnv(),
    spawn,
    publish: stubPublish(calls),
    log: () => {},
  }))
  assert.match(error.message, /staged paths must be exactly package\.json/)
  assert.match(error.message, /unexpected-secret\.txt/)
  assert.equal(commitCalled, false)
  assert.equal(packageText(fixture), fixture.originalPackageText)
  assert.equal(statusOf(fixture), '')
  assert.equal(stagedOf(fixture), '')
  assert.equal(gitOk(fixture.work, ['rev-parse', 'HEAD']), fixture.initialHead)
  assert.equal(calls.length, 0)
})

test('push 重试仍失败时保留本地提交、跳过 npm 发布并给出可执行提示', () => {
  const fixture = createRepo()
  const env = testEnv()
  const calls = []
  const logs = []
  let pushCalls = 0
  let sleepCalls = 0
  const spawn = (command, args, options) => {
    if (command === 'git' && args.includes('push')) {
      pushCalls += 1
      return { status: 1, stdout: '', stderr: 'simulated push failure' }
    }
    return spawnSync(command, args, options)
  }

  const error = expectReleaseError(() => runRelease({
    repoDir: fixture.work,
    version: '1.0.1',
    message: 'chore: release push-fail',
    env,
    spawn,
    sleep: () => { sleepCalls += 1 },
    publish: stubPublish(calls),
    log: recordLogs(logs),
  }))

  assert.match(error.message, /push failed after 4 attempt\(s\): simulated push failure/)
  assert.match(error.message, /still local/)
  assert.match(error.message, /npm publish was skipped/)
  assert.match(error.message, /git push origin main/)
  assert.match(error.message, /node scripts\/publish-direct\.cjs/)
  assert.equal(pushCalls, 4)
  assert.equal(sleepCalls, 3)

  const head = gitOk(fixture.work, ['rev-parse', 'HEAD'])
  assert.notEqual(head, fixture.initialHead)
  assert.equal(gitOk(fixture.work, ['log', '-1', '--format=%s']), 'chore: release push-fail')
  assert.equal(JSON.parse(packageText(fixture)).version, '1.0.1')
  assert.equal(statusOf(fixture), '')
  assert.equal(stagedOf(fixture), '')
  assert.equal(bareGitOk(fixture.remote, ['rev-parse', 'refs/heads/main']), fixture.initialHead)
  assert.equal(calls.length, 0)
  assert.ok(!logs.join('\n').includes(env.NPM_TOKEN), 'logs must not contain NPM_TOKEN')
})

test('npm 发布失败时提交与推送保留，输出不含 token', () => {
  const fixture = createRepo()
  const env = testEnv()
  const calls = []
  const logs = []
  const publish = (repoDir, publishEnv) => {
    calls.push({ repoDir, env: publishEnv })
    return { status: 1, stdout: 'publish stdout text', stderr: 'simulated publish failure' }
  }

  const error = expectReleaseError(() => runRelease({
    repoDir: fixture.work,
    version: '1.0.1',
    message: 'chore: release publish-fail',
    env,
    publish,
    log: recordLogs(logs),
  }))

  assert.match(error.message, /npm publish failed: simulated publish failure/)
  const head = gitOk(fixture.work, ['rev-parse', 'HEAD'])
  assert.notEqual(head, fixture.initialHead)
  assert.equal(gitOk(fixture.work, ['log', '-1', '--format=%s']), 'chore: release publish-fail')
  assert.equal(JSON.parse(packageText(fixture)).version, '1.0.1')
  assert.equal(statusOf(fixture), '')
  assert.equal(bareGitOk(fixture.remote, ['rev-parse', 'refs/heads/main']), head)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].env, env)
  assert.match(logs.join('\n'), /publish stdout text/)
  assert.ok(!logs.join('\n').includes(env.NPM_TOKEN), 'logs must not contain NPM_TOKEN')
})

test('缺少 NPM_TOKEN 时在改动前拒绝', () => {
  const fixture = createRepo()
  const calls = []

  for (const env of [{}, { NPM_TOKEN: '' }, { NPM_TOKEN: '   ' }]) {
    const error = expectReleaseError(() => runRelease({
      repoDir: fixture.work,
      version: '1.0.1',
      env,
      publish: stubPublish(calls),
      log: () => {},
    }))
    assert.equal(error.exitCode, 2)
    assert.match(error.message, /missing NPM_TOKEN/)
    assert.equal(packageText(fixture), fixture.originalPackageText)
    assert.equal(statusOf(fixture), '')
    assert.equal(gitOk(fixture.work, ['rev-parse', 'HEAD']), fixture.initialHead)
  }
  assert.equal(calls.length, 0)
})

test('发布步骤使用当前 Node 可执行文件运行 scripts/publish-direct.cjs 并传入环境', () => {
  const seen = []
  const env = testEnv()
  const repoDir = path.join(os.tmpdir(), 'dsh-release-direct-fixture')
  const fakeSpawn = (command, args, options) => {
    seen.push({ command, args, options })
    return { status: 0, stdout: 'ok', stderr: '' }
  }

  const result = runPublishDirect(repoDir, env, fakeSpawn)
  assert.equal(result.status, 0)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].command, process.execPath)
  assert.deepEqual(seen[0].args, [path.join(repoDir, 'scripts', 'publish-direct.cjs')])
  assert.equal(seen[0].options.encoding, 'utf8')
  assert.equal(seen[0].options.env, env)
})

test('发布标签守卫：v<version> 必须等于 GITHUB_REF_NAME', () => {
  const dir = makeTempDir()
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.2.3' }))

  assert.equal(checkReleaseTag('v1.2.3', dir), 'v1.2.3')
  assert.throws(
    () => checkReleaseTag('v1.2.4', dir),
    /release tag mismatch: GITHUB_REF_NAME is "v1\.2\.4" but package\.json version 1\.2\.3 requires "v1\.2\.3"/,
  )
  assert.throws(() => checkReleaseTag('1.2.3', dir), /requires "v1\.2\.3"/)
  assert.throws(() => checkReleaseTag('', dir), /GITHUB_REF_NAME is not set/)
})

test('publish workflow 去掉手动触发，并在发布前校验标签、跑完三组测试', () => {
  const yaml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'publish.yml'), 'utf8')

  assert.doesNotMatch(yaml, /workflow_dispatch/)
  assert.match(yaml, /tags:\s*\n\s*-\s*['"]?v\*['"]?/)
  assert.match(yaml, /node-version:\s*22\s*$/m)
  assert.match(yaml, /actions\/checkout@v4/)
  assert.match(yaml, /actions\/setup-node@v4/)
  assert.match(yaml, /NODE_AUTH_TOKEN:\s*\$\{\{\s*secrets\.NPM_TOKEN\s*\}\}/)

  const ordered = [
    'node scripts/check-release.cjs',
    'npm test',
    'npm run test:e2e',
    'npm run check:client',
    'npm publish --access public',
  ]
  let previous = -1
  for (const step of ordered) {
    const index = yaml.indexOf(step)
    assert.ok(index >= 0, `publish.yml should contain: ${step}`)
    assert.ok(index > previous, `publish.yml step order is wrong at: ${step}`)
    previous = index
  }
  assert.equal(yaml.split('npm publish --access public').length - 1, 1)
})

test('.gitignore 保留原有规则并忽略本地密钥与 npm 调试日志', () => {
  const lines = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())

  for (const rule of [
    'node_modules/',
    '*.log',
    'npm-debug.log*',
    '.DS_Store',
    'Thumbs.db',
    '.env',
    '.env.*',
    '!.env.example',
    '*.pem',
  ]) {
    assert.ok(lines.includes(rule), `.gitignore should contain: ${rule}`)
  }
})

test('CLI 可被 require 而不自动执行，缺参数时输出用法并以 2 退出', () => {
  assert.doesNotThrow(() => require('../scripts/release.cjs'))

  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'release.cjs')], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /^usage: node scripts\/release\.cjs <x\.y\.z> "<commit message>"/)
})

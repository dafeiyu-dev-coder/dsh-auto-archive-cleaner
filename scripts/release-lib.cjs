/**
 * 本地发版流程的可测试实现：
 * 主分支/干净工作区/远端祖先预检 → 真实门禁 → 只 bump/stage/提交 package.json
 * → push 并核对远端 main → 从该提交打包并发布。
 *
 * 预检只读。门禁失败、分支不对、远端缺失/分叉时不会改动任何文件。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const REPO_DIR = path.resolve(__dirname, '..')
const USAGE = 'usage: node scripts/release.cjs <x.y.z> "<commit message>"'
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
const RELEASE_BRANCH = 'main'
const REMOTE_MAIN_REF = 'refs/heads/main'
const PUSH_ATTEMPTS = 4
const PUSH_DELAY_MS = 4000

/** 与 package.json 中的脚本名保持一一对应；发布前真实执行这三组检查。 */
const CHECK_SPECS = Object.freeze([
  Object.freeze({ name: 'unit tests', args: Object.freeze(['test']) }),
  Object.freeze({ name: 'e2e checklist', args: Object.freeze(['run', 'test:e2e']) }),
  Object.freeze({ name: 'client bundle check', args: Object.freeze(['run', 'check:client']) }),
])

class ReleaseError extends Error {
  constructor(message, exitCode = 1) {
    super(message)
    this.name = 'ReleaseError'
    this.exitCode = exitCode
  }
}

function wait(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function isOk(result) {
  return Boolean(result) && !result.error && result.status === 0
}

function failureDetail(result) {
  if (!result) return 'no result'
  if (result.error) return result.error.message || String(result.error)
  const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : ''
  if (stderr) return stderr
  const stdout = typeof result.stdout === 'string' ? result.stdout.trim() : ''
  if (stdout) return stdout
  if (result.signal) return `terminated by signal ${result.signal}`
  return `exit code ${result.status}`
}

/** 去掉日志/错误里可能夹带的 token，避免子进程输出或异常把凭据带进终端。 */
function redactSecret(text, secret) {
  let output = String(text == null ? '' : text)
  if (typeof secret === 'string' && secret.trim() !== '') {
    output = output.split(secret).join('[REDACTED]')
    const trimmed = secret.trim()
    if (trimmed !== secret) output = output.split(trimmed).join('[REDACTED]')
  }
  return output.replace(/npm_[A-Za-z0-9]{20,}/g, '[REDACTED]')
}

function git(repoDir, args, spawn) {
  return spawn('git', ['-C', repoDir, ...args], { encoding: 'utf8' })
}

function parseSemver(value) {
  if (typeof value !== 'string') return null
  const match = SEMVER_RE.exec(value)
  if (!match) return null
  return [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])]
}

/** 仅用于本发布流程支持的稳定版 x.y.z；任一侧格式不合法都直接抛错。 */
function compareSemver(left, right) {
  const a = parseSemver(left)
  const b = parseSemver(right)
  if (!a || !b) {
    throw new ReleaseError(`cannot compare non-stable semver versions: ${JSON.stringify(left)} and ${JSON.stringify(right)}`, 1)
  }
  for (let index = 0; index < 3; index += 1) {
    if (a[index] > b[index]) return 1
    if (a[index] < b[index]) return -1
  }
  return 0
}

/**
 * 发布版本必须每次只走一步：补丁 +1，或进入下一个 minor（补丁号归零）。
 * 大版本升级不自动允许，避免按普通发版流程误跳 3.0.0。
 */
function nextAllowedVersions(current) {
  const parts = parseSemver(current)
  if (!parts) {
    throw new ReleaseError(`invalid current stable version ${JSON.stringify(current)}; expected x.y.z`, 1)
  }
  const [major, minor, patch] = parts
  return {
    patch: `${major}.${minor}.${patch + 1n}`,
    minor: `${major}.${minor + 1n}.0`,
  }
}

function classifyVersionStep(current, target) {
  const next = nextAllowedVersions(current)
  if (parseSemver(target)) {
    if (target === next.patch) return { kind: 'patch', from: current, to: target }
    if (target === next.minor) return { kind: 'minor', from: current, to: target }
  }
  throw new ReleaseError(
    `version ${JSON.stringify(target)} is not the next sequential release after ${current}; `
      + `expected ${next.patch} (patch) or ${next.minor} (minor); skipping, reusing, reversing or changing the major version is not allowed`,
    1,
  )
}

function assertReleaseBranch(repoDir, spawn) {
  const branch = git(repoDir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], spawn)
  if (!isOk(branch)) {
    throw new ReleaseError(
      `refusing to release: current branch must be ${RELEASE_BRANCH} (detached HEAD or an unborn branch is not allowed; nothing was changed)`,
      1,
    )
  }
  const name = String(branch.stdout || '').trim()
  if (name !== RELEASE_BRANCH) {
    throw new ReleaseError(
      `refusing to release: current branch must be ${RELEASE_BRANCH}, got "${name || '(unknown)'}" (nothing was changed)`,
      1,
    )
  }
  return name
}

function assertCleanWorktree(repoDir, spawn, action = 'release') {
  const status = git(repoDir, ['status', '--porcelain', '--untracked-files=all'], spawn)
  if (!isOk(status)) {
    throw new ReleaseError(`refusing to ${action}: git status failed: ${failureDetail(status)}`, 1)
  }
  const porcelain = typeof status.stdout === 'string' ? status.stdout : ''
  if (porcelain.trim() !== '') {
    throw new ReleaseError(
      `refusing to ${action}: working tree and index must be clean, including untracked files. Commit, stash or remove these changes first:\n`
        + porcelain.trimEnd(),
      1,
    )
  }
}

function readHead(repoDir, spawn) {
  const result = git(repoDir, ['rev-parse', '--verify', 'HEAD^{commit}'], spawn)
  if (!isOk(result)) {
    throw new ReleaseError(`refusing to release: cannot resolve HEAD to a commit: ${failureDetail(result)}`, 1)
  }
  const head = String(result.stdout || '').trim()
  if (!SHA_RE.test(head)) {
    throw new ReleaseError(`refusing to release: git returned an invalid HEAD commit id: ${JSON.stringify(head)}`, 1)
  }
  return head
}

/** 直接询问远端当前 main；不依赖可能过期的 origin/main 跟踪引用。 */
function readRemoteMain(repoDir, spawn) {
  const result = git(repoDir, ['ls-remote', 'origin', REMOTE_MAIN_REF], spawn)
  if (!isOk(result)) {
    throw new ReleaseError(`refusing to release: cannot read origin/main from remote: ${failureDetail(result)}`, 1)
  }
  const lines = String(result.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const matches = []
  for (const line of lines) {
    const [sha, ref] = line.split(/\s+/)
    if (ref === REMOTE_MAIN_REF) matches.push(sha)
  }
  if (matches.length === 0) {
    throw new ReleaseError('refusing to release: remote origin/main is missing; push the initial main branch before releasing', 1)
  }
  if (matches.length !== 1 || !SHA_RE.test(matches[0])) {
    throw new ReleaseError(`refusing to release: unexpected git ls-remote output for ${REMOTE_MAIN_REF}: ${JSON.stringify(result.stdout)}`, 1)
  }
  return matches[0]
}

/** remoteSha 必须是本地提交的祖先；相等也合法（本地 main 没有领先提交）。 */
function assertRemoteMainIsAncestor(repoDir, remoteSha, descendant, spawn) {
  const result = git(repoDir, ['merge-base', '--is-ancestor', remoteSha, descendant], spawn)
  if (isOk(result)) return
  if (!result || !result.error && result.status === 1) {
    throw new ReleaseError(
      `refusing to release: origin/main ${remoteSha} is not an ancestor of local ${descendant}; fetch/rebase and fast-forward main first (nothing was changed)`,
      1,
    )
  }
  const detail = failureDetail(result)
  if (result && !result.error && /Not a valid commit name|bad object|unknown revision|Invalid revision range/i.test(detail)) {
    throw new ReleaseError(
      `refusing to release: cannot verify that origin/main ${remoteSha} is an ancestor of local ${descendant}: `
        + `the remote commit is not available locally (${detail}). Run "git fetch origin main", then fast-forward/rebase main; nothing was changed.`,
      1,
    )
  }
  throw new ReleaseError(
    `refusing to release: cannot verify that origin/main ${remoteSha} is an ancestor of ${descendant}: ${detail} (nothing was changed)`,
    1,
  )
}

function assertRemoteMainEquals(repoDir, expected, spawn) {
  const actual = readRemoteMain(repoDir, spawn)
  if (actual !== expected) {
    throw new ReleaseError(
      `refusing to release: remote origin/main is ${actual}, expected release commit ${expected}; npm publish was skipped`,
      1,
    )
  }
  return actual
}

/** 读取并校验一次「可发布 checkout」：main、干净、HEAD 与远端 main 完全一致。 */
function verifyPublishCheckout(repoDir, spawn, action = 'publish') {
  assertReleaseBranch(repoDir, spawn)
  assertCleanWorktree(repoDir, spawn, action)
  const head = readHead(repoDir, spawn)
  const remoteMain = readRemoteMain(repoDir, spawn)
  if (remoteMain !== head) {
    throw new ReleaseError(
      `refusing to ${action}: remote origin/main ${remoteMain} does not match checked-out HEAD ${head}; push the exact commit first`,
      1,
    )
  }
  return { head, remoteMain }
}

/**
 * 真实执行门禁。默认命令固定为 npm test、npm run test:e2e、npm run check:client。
 * spawn 可注入用于验证命令顺序；真实流程中默认使用当前平台的真实 npm。
 */
function runReleaseChecks(repoDir, env = process.env, spawn = spawnSync) {
  const results = []
  // Windows 下 npm 是 npm.cmd，必须经 shell 才能由 CreateProcess 解析。
  const windows = process.platform === 'win32'
  const command = windows ? 'npm.cmd' : 'npm'
  for (const spec of CHECK_SPECS) {
    let result
    try {
      result = spawn(command, [...spec.args], {
        cwd: repoDir,
        env,
        encoding: 'utf8',
        shell: windows,
      })
    } catch (error) {
      result = { error, status: null, stdout: '', stderr: '' }
    }
    results.push({ name: spec.name, result })
    if (!isOk(result)) {
      return {
        ...(result || {}),
        ok: false,
        status: result && typeof result.status === 'number' ? result.status : 1,
        stdout: result && typeof result.stdout === 'string' ? result.stdout : '',
        stderr: result && typeof result.stderr === 'string' ? result.stderr : '',
        failedCheck: spec.name,
        results,
      }
    }
  }
  return { ok: true, status: 0, stdout: '', stderr: '', results }
}

/**
 * runChecks 约定：返回值为 undefined 时视为失败；可返回 spawn 结果 {status:0}，
 * 或默认实现返回的 {ok:true,status:0}。抛异常同样算门禁失败。
 */
function runChecksOrThrow(runChecks, repoDir, env) {
  let result
  try {
    result = runChecks(repoDir, env)
  } catch (error) {
    const detail = redactSecret(error && error.message ? error.message : String(error), env && env.NPM_TOKEN)
    throw new ReleaseError(`pre-release checks failed: ${detail}\nNo files were changed and nothing was pushed or published.`, 1)
  }
  if (result && result.ok === true) return result
  if (result && result.ok === undefined && isOk(result)) return result
  const failed = result && typeof result === 'object'
    ? result
    : { status: null, error: new Error('check runner returned no result'), stdout: '', stderr: '' }
  const checkName = failed.failedCheck || 'gate'
  const detail = redactSecret(failureDetail(failed), env && env.NPM_TOKEN).slice(0, 1000)
  throw new ReleaseError(
    `pre-release checks failed (${checkName}): ${detail}\nNo files were changed and nothing was pushed or published.`,
    1,
  )
}

/**
 * 只读预检。返回原始 package.json 文本，供后续失败时精确还原。
 * 要求：x.y.z 稳定版、NPM_TOKEN 非空、当前分支 main、工作区/暂存区/未跟踪文件干净、
 * remote origin/main 存在且是本地 HEAD 的祖先、package.json 可解析且版本不同。
 */
function preflight(options = {}) {
  const repoDir = path.resolve(options.repoDir || REPO_DIR)
  const env = options.env || process.env
  const spawn = options.spawn || spawnSync
  const { version } = options

  if (typeof version !== 'string' || version.trim() !== version || !SEMVER_RE.test(version)) {
    throw new ReleaseError(USAGE, 2)
  }
  if (typeof env.NPM_TOKEN !== 'string' || env.NPM_TOKEN.trim() === '') {
    throw new ReleaseError('missing NPM_TOKEN; export the npm publish token before releasing (nothing was changed)', 2)
  }

  assertReleaseBranch(repoDir, spawn)
  assertCleanWorktree(repoDir, spawn)
  const head = readHead(repoDir, spawn)
  const remoteMain = readRemoteMain(repoDir, spawn)
  assertRemoteMainIsAncestor(repoDir, remoteMain, head, spawn)

  const pkgPath = path.join(repoDir, 'package.json')
  let originalPackageText
  try {
    originalPackageText = fs.readFileSync(pkgPath, 'utf8')
  } catch (error) {
    throw new ReleaseError(`refusing to release: cannot read package.json: ${error.message}`, 1)
  }
  let pkg
  try {
    pkg = JSON.parse(originalPackageText)
  } catch (error) {
    throw new ReleaseError(`refusing to release: package.json is not valid JSON: ${error.message}`, 1)
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw new ReleaseError('refusing to release: package.json must contain a JSON object', 1)
  }
  if (pkg.version === version) {
    throw new ReleaseError(`target version ${version} already matches package.json; choose a different version`, 1)
  }
  const versionStep = classifyVersionStep(pkg.version, version)

  return { repoDir, pkgPath, originalPackageText, pkg, head, remoteMain, versionStep }
}

/**
 * 在提交成功前失败时，只还原 package.json 的内容并撤回它自己的暂存状态。
 * 其他路径的暂存内容一律不动。
 */
function restorePackageAfterFailedLocalStep({ repoDir, pkgPath, originalPackageText, spawn, log }) {
  let complete = true
  try {
    fs.writeFileSync(pkgPath, originalPackageText)
  } catch (error) {
    complete = false
    log(`warning: could not restore package.json: ${error.message}`)
  }
  const reset = git(repoDir, ['reset', '-q', 'HEAD', '--', 'package.json'], spawn)
  if (!isOk(reset)) {
    complete = false
    log(`warning: could not unstage package.json: ${failureDetail(reset)}`)
  }
  return complete
}

/**
 * 用当前 Node 可执行文件运行 scripts/publish-direct.cjs；输出交给调用方决定是否展示。
 */
function runPublishDirect(repoDir, env = process.env, spawn = spawnSync) {
  return spawn(process.execPath, [path.join(repoDir, 'scripts', 'publish-direct.cjs')], {
    encoding: 'utf8',
    env,
  })
}

/**
 * 执行一次本地发版。成功返回版本/消息等摘要，失败抛出带 exitCode 的 ReleaseError。
 * 可注入 repoDir、env、spawn、sleep、publish、runChecks、log 以便在临时仓库里测试。
 * runChecks 只用于测试桩；不传时真实执行三组门禁。publish 默认真实启动 publish-direct。
 */
function runRelease(options = {}) {
  const repoDir = path.resolve(options.repoDir || REPO_DIR)
  const env = options.env || process.env
  const spawn = options.spawn || spawnSync
  const sleep = options.sleep || wait
  const log = typeof options.log === 'function' ? options.log : (...args) => console.log(...args)
  const version = options.version
  const runChecks = typeof options.runChecks === 'function'
    ? options.runChecks
    : (targetRepo, targetEnv) => runReleaseChecks(targetRepo, targetEnv, spawn)

  const pre = preflight({ repoDir, version, env, spawn })
  const { pkgPath, originalPackageText, pkg, versionStep } = pre
  const message = typeof options.message === 'string' && options.message.trim() !== ''
    ? options.message
    : `chore: release ${version}`
  const attempts = Number.isInteger(options.pushAttempts) && options.pushAttempts > 0
    ? options.pushAttempts
    : PUSH_ATTEMPTS
  const delay = Number.isFinite(options.pushDelayMs) && options.pushDelayMs >= 0
    ? options.pushDelayMs
    : PUSH_DELAY_MS

  // 门禁必须发生在 touch package.json 之前；失败时零改动。
  runChecksOrThrow(runChecks, repoDir, env)

  // 门禁可能耗时数十秒；提交前重新核对分支、HEAD、干净状态与远端，防止检查期间现场变化。
  assertReleaseBranch(repoDir, spawn)
  assertCleanWorktree(repoDir, spawn)
  const headAfterChecks = readHead(repoDir, spawn)
  if (headAfterChecks !== pre.head) {
    throw new ReleaseError(
      `refusing to release: HEAD changed while pre-release checks were running (${pre.head} -> ${headAfterChecks}); nothing was changed`,
      1,
    )
  }
  const remoteBeforeTouch = readRemoteMain(repoDir, spawn)
  assertRemoteMainIsAncestor(repoDir, remoteBeforeTouch, headAfterChecks, spawn)

  let packageTouched = false
  let commitDone = false
  let commitOutput = ''
  let releaseCommit = ''

  try {
    pkg.version = version
    packageTouched = true
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
    log('version ->', version)

    const add = git(repoDir, ['add', '--', 'package.json'], spawn)
    if (!isOk(add)) throw new ReleaseError(`git add failed: ${failureDetail(add)}`, 1)

    const staged = git(repoDir, ['diff', '--cached', '--name-only', '-z'], spawn)
    if (!isOk(staged)) throw new ReleaseError(`could not verify staged files: ${failureDetail(staged)}`, 1)
    const stagedPaths = String(staged.stdout || '').split('\0').filter((entry) => entry !== '')
    if (stagedPaths.length !== 1 || stagedPaths[0] !== 'package.json') {
      throw new ReleaseError(
        `refusing to commit: staged paths must be exactly package.json, got: ${stagedPaths.length > 0 ? stagedPaths.join(', ') : '(none)'}`,
        1,
      )
    }

    const commit = git(repoDir, ['commit', '-m', message], spawn)
    if (!isOk(commit)) throw new ReleaseError(`git commit failed: ${failureDetail(commit)}`, 1)
    commitDone = true
    commitOutput = typeof commit.stdout === 'string' ? commit.stdout : ''
    releaseCommit = readHead(repoDir, spawn)
    const firstLine = commitOutput.split('\n')[0].trim()
    if (firstLine) log(redactSecret(firstLine, env.NPM_TOKEN))
  } catch (error) {
    const failure = error instanceof ReleaseError
      ? error
      : new ReleaseError(error && error.message ? error.message : String(error), 1)
    if (!commitDone && packageTouched) {
      const restored = restorePackageAfterFailedLocalStep({
        repoDir,
        pkgPath,
        originalPackageText,
        spawn,
        log,
      })
      if (!restored) {
        failure.message += '\nwarning: automatic rollback of package.json was incomplete; inspect package.json and git status.'
      }
    }
    throw failure
  }

  let pushed = false
  let lastPushError = ''
  let verifiedRemoteMain = ''
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    // 每次 push 前都直接向远端确认：当前 origin/main 仍是已提交版本的祖先，绝不 force push。
    let prePushRemote
    try {
      prePushRemote = readRemoteMain(repoDir, spawn)
      assertRemoteMainIsAncestor(repoDir, prePushRemote, releaseCommit, spawn)
    } catch (error) {
      throw new ReleaseError(
        `${error && error.message ? error.message : String(error)}\n`
          + `The release commit ${releaseCommit} remains local; npm publish was skipped.`,
        1,
      )
    }

    const push = git(repoDir, ['push', 'origin', `${releaseCommit}:${REMOTE_MAIN_REF}`], spawn)
    if (isOk(push)) {
      let remoteAfterPush
      try {
        remoteAfterPush = readRemoteMain(repoDir, spawn)
      } catch (error) {
        throw new ReleaseError(
          `push verification failed: ${error && error.message ? error.message : String(error)}\n`
            + `Could not confirm that origin/main equals release commit ${releaseCommit}; npm publish was skipped.`,
          1,
        )
      }
      if (remoteAfterPush !== releaseCommit) {
        throw new ReleaseError(
          `push verification failed: origin/main is ${remoteAfterPush}, expected release commit ${releaseCommit}; npm publish was skipped.`,
          1,
        )
      }
      pushed = true
      verifiedRemoteMain = remoteAfterPush
      break
    }
    lastPushError = failureDetail(push)
    if (attempt < attempts) sleep(delay)
  }
  if (!pushed) {
    throw new ReleaseError(
      `push failed after ${attempts} attempt(s): ${redactSecret(lastPushError, env.NPM_TOKEN)}\n`
        + 'The release commit is still local and npm publish was skipped.\n'
        + 'Fix the remote/auth problem, then with NPM_TOKEN still set run:\n'
        + '  git push origin main\n'
        + '  node scripts/publish-direct.cjs',
      1,
    )
  }
  log('pushed')

  const publish = typeof options.publish === 'function'
    ? options.publish
    : (targetRepo, targetEnv) => runPublishDirect(targetRepo, targetEnv, spawn)

  let pub
  try {
    pub = publish(repoDir, env)
  } catch (error) {
    throw new ReleaseError(
      `npm publish failed: ${redactSecret(error && error.message ? error.message : String(error), env.NPM_TOKEN)}`,
      1,
    )
  }
  const publishStdout = pub && typeof pub.stdout === 'string' ? redactSecret(pub.stdout.trim(), env.NPM_TOKEN) : ''
  if (publishStdout) log(publishStdout.slice(0, 500))
  if (!pub || pub.error || pub.status !== 0) {
    let detail = pub && typeof pub.stderr === 'string' ? redactSecret(pub.stderr.trim(), env.NPM_TOKEN).slice(0, 1000) : ''
    if (!detail) detail = redactSecret(failureDetail(pub), env.NPM_TOKEN).slice(0, 1000)
    throw new ReleaseError(`npm publish failed: ${detail}`, 1)
  }

  return {
    version,
    bump: versionStep.kind,
    message,
    pushed,
    commit: commitOutput.trim(),
    commitSha: releaseCommit,
    remoteMain: verifiedRemoteMain,
  }
}

module.exports = {
  ReleaseError,
  CHECK_SPECS,
  RELEASE_BRANCH,
  REMOTE_MAIN_REF,
  redactSecret,
  isOk,
  failureDetail,
  git,
  compareSemver,
  parseSemver,
  nextAllowedVersions,
  classifyVersionStep,
  assertReleaseBranch,
  assertCleanWorktree,
  readHead,
  readRemoteMain,
  assertRemoteMainIsAncestor,
  assertRemoteMainEquals,
  verifyPublishCheckout,
  runReleaseChecks,
  runChecksOrThrow,
  preflight,
  runPublishDirect,
  runRelease,
}

/**
 * 本地发版流程的可测试实现：预检 → 只 bump/stage package.json → 提交 → 推送 → npm 发布。
 * 预检要求工作区、暂存区干净（含未跟踪文件）且 NPM_TOKEN 非空；不自动提交业务代码改动。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const REPO_DIR = path.resolve(__dirname, '..')
const USAGE = 'usage: node scripts/release.cjs <x.y.z> "<commit message>"'
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const PUSH_ATTEMPTS = 4
const PUSH_DELAY_MS = 4000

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

function git(repoDir, args, spawn) {
  return spawn('git', ['-C', repoDir, ...args], { encoding: 'utf8' })
}

/**
 * 只读预检。返回原始 package.json 文本，供后续失败时精确还原。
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

  const status = git(repoDir, ['status', '--porcelain', '--untracked-files=all'], spawn)
  if (!isOk(status)) {
    throw new ReleaseError(`refusing to release: git status failed: ${failureDetail(status)}`, 1)
  }
  const porcelain = typeof status.stdout === 'string' ? status.stdout : ''
  if (porcelain.trim() !== '') {
    throw new ReleaseError(
      'refusing to release: working tree and index must be clean, including untracked files. Commit, stash or remove these changes first:\n'
        + porcelain.trimEnd(),
      1,
    )
  }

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

  return { repoDir, pkgPath, originalPackageText, pkg }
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
 * 可注入 repoDir、env、spawn、sleep、publish、log 以便在临时仓库里测试。
 */
function runRelease(options = {}) {
  const repoDir = path.resolve(options.repoDir || REPO_DIR)
  const env = options.env || process.env
  const spawn = options.spawn || spawnSync
  const sleep = options.sleep || wait
  const log = typeof options.log === 'function' ? options.log : (...args) => console.log(...args)
  const version = options.version

  const { pkgPath, originalPackageText, pkg } = preflight({ repoDir, version, env, spawn })
  const message = typeof options.message === 'string' && options.message.trim() !== ''
    ? options.message
    : `chore: release ${version}`
  const attempts = Number.isInteger(options.pushAttempts) && options.pushAttempts > 0
    ? options.pushAttempts
    : PUSH_ATTEMPTS
  const delay = Number.isFinite(options.pushDelayMs) && options.pushDelayMs >= 0
    ? options.pushDelayMs
    : PUSH_DELAY_MS

  let packageTouched = false
  let commitDone = false
  let commitOutput = ''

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
    const firstLine = commitOutput.split('\n')[0].trim()
    if (firstLine) log(firstLine)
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
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const push = git(repoDir, ['push', 'origin', 'main'], spawn)
    if (isOk(push)) {
      pushed = true
      break
    }
    lastPushError = failureDetail(push)
    if (attempt < attempts) sleep(delay)
  }
  if (!pushed) {
    throw new ReleaseError(
      `push failed after ${attempts} attempt(s): ${lastPushError}\n`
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
    throw new ReleaseError(`npm publish failed: ${error && error.message ? error.message : String(error)}`, 1)
  }
  const publishStdout = pub && typeof pub.stdout === 'string' ? pub.stdout.trim() : ''
  if (publishStdout) log(publishStdout.slice(0, 500))
  if (!pub || pub.error || pub.status !== 0) {
    let detail = pub && typeof pub.stderr === 'string' ? pub.stderr.trim().slice(0, 1000) : ''
    if (!detail) detail = failureDetail(pub).slice(0, 1000)
    throw new ReleaseError(`npm publish failed: ${detail}`, 1)
  }

  return { version, message, pushed, commit: commitOutput.trim() }
}

module.exports = {
  ReleaseError,
  preflight,
  runPublishDirect,
  runRelease,
}

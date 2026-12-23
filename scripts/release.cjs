/**
 * 本地发版脚本：bump 版本 → 提交 → 推送 → 发布到 npm。
 * 用法：node scripts/release.cjs 1.0.2 "fix(1.0.2): ..."
 * 需要环境变量 NPM_TOKEN。
 */
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const REPO = path.resolve(__dirname, '..')
const version = process.argv[2]
const message = process.argv[3] || `chore: release ${version}`
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('usage: node scripts/release.cjs <x.y.z> "<commit message>"')
  process.exit(2)
}

const pkgPath = path.join(REPO, 'package.json')
const originalPackageText = fs.readFileSync(pkgPath, 'utf8')
const pkg = JSON.parse(originalPackageText)
pkg.version = version
fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
console.log('version ->', version)

function restorePackage() {
  fs.writeFileSync(pkgPath, originalPackageText)
  // 如果版本文件已经进了暂存区，只撤回它的暂存状态，避免后续提交仍带上新版本。
  spawnSync('git', ['-C', REPO, 'reset', '-q', 'HEAD', '--', 'package.json'], { encoding: 'utf8' })
}

function fail(message) {
  console.error(message)
  process.exit(1)
}

const git = spawnSync('git', ['-C', REPO, 'add', '-A'], { encoding: 'utf8' })
if (git.status !== 0) {
  restorePackage()
  fail(git.stderr || 'git add failed')
}
const commit = spawnSync('git', ['-C', REPO, 'commit', '-m', message], { encoding: 'utf8' })
if (commit.status !== 0) {
  restorePackage()
  fail(commit.stderr || commit.stdout || 'git commit failed')
}
console.log((commit.stdout || '').split('\n')[0])

let pushed = false
let pushError = ''
for (let i = 0; i < 4; i += 1) {
  const push = spawnSync('git', ['-C', REPO, 'push', 'origin', 'main'], { encoding: 'utf8' })
  if (push.status === 0) { pushed = true; break }
  pushError = push.stderr || push.stdout || 'git push failed'
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000)
}
if (!pushed) {
  console.error(pushError)
  fail('push failed; npm publish skipped (push the commit manually, then run scripts/publish-direct.cjs)')
}
console.log('pushed')

const pub = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'publish-direct.cjs')], {
  encoding: 'utf8',
  env: process.env,
})
if (pub.stdout) console.log(pub.stdout.trim().slice(0, 500))
if (pub.status !== 0) {
  if (pub.stderr) console.error(pub.stderr.slice(0, 1000))
  fail('npm publish failed')
}
process.exit(0)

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
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
pkg.version = version
fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
console.log('version ->', version)

const git = spawnSync('git', ['-C', REPO, 'add', '-A'], { encoding: 'utf8' })
if (git.status !== 0) console.error(git.stderr)
const commit = spawnSync('git', ['-C', REPO, 'commit', '-m', message], { encoding: 'utf8' })
console.log((commit.stdout || commit.stderr || '').split('\n')[0])

let pushed = false
for (let i = 0; i < 4; i += 1) {
  const push = spawnSync('git', ['-C', REPO, 'push', 'origin', 'main'], { encoding: 'utf8' })
  if (push.status === 0) { pushed = true; break }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000)
}
console.log(pushed ? 'pushed' : 'push failed (will retry manually)')

const pub = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'publish-direct.cjs')], {
  encoding: 'utf8',
  env: process.env,
})
console.log((pub.stdout || '').trim().slice(0, 200))
if (pub.status !== 0) console.error((pub.stderr || '').slice(0, 300))

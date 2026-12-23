const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')

const REPO = path.resolve(__dirname, '..')
const TOKEN = process.env.NPM_TOKEN
if (!TOKEN) { console.error('missing NPM_TOKEN'); process.exit(2) }

let stage = ''

async function main() {
  stage = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pack-'))
  const pkgDir = path.join(stage, 'package')
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'))
  // 按 package.json 的 files 清单打包（以前这里是手写清单，漏了 client.js，
  // 导致 npm 上的包没有设置面板）。
  const files = Array.isArray(pkg.files) && pkg.files.length > 0
    ? ['package.json', ...pkg.files]
    : ['package.json', 'index.js', 'client.js', 'cordis.patch.yml', 'README.md', 'README.en.md', 'LICENSE', 'icon.svg', 'docs/DETAIL.md']
  fs.mkdirSync(pkgDir, { recursive: true })
  for (const f of files) {
    const src = path.join(REPO, f)
    const dst = path.join(pkgDir, f)
    if (!fs.existsSync(src)) throw new Error('missing file from package.json files: ' + f)
    if (fs.statSync(src).isDirectory()) {
      fs.cpSync(src, dst, { recursive: true })
    } else {
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(src, dst)
    }
  }
  const tgzPath = path.join(stage, `${pkg.name}-${pkg.version}.tgz`)
  execFileSync('tar', ['-czf', tgzPath, '-C', stage, 'package'])
  const buf = fs.readFileSync(tgzPath)
  const shasum = crypto.createHash('sha1').update(buf).digest('hex')
  const integrity = 'sha512-' + crypto.createHash('sha512').update(buf).digest('base64')

  const manifest = {
    ...pkg,
    _id: `${pkg.name}@${pkg.version}`,
    dist: {
      shasum,
      integrity,
      tarball: `https://registry.npmjs.org/${pkg.name}/-/${pkg.name}-${pkg.version}.tgz`,
    },
    readme: fs.existsSync(path.join(REPO, 'README.md')) ? fs.readFileSync(path.join(REPO, 'README.md'), 'utf8') : '',
  }

  const body = {
    _id: pkg.name,
    name: pkg.name,
    description: pkg.description,
    'dist-tags': { latest: pkg.version },
    versions: { [pkg.version]: manifest },
    access: 'public',
    _attachments: {
      [`${pkg.name}-${pkg.version}.tgz`]: {
        content_type: 'application/octet-stream',
        data: buf.toString('base64'),
        length: buf.length,
      },
    },
  }

  const res = await fetch(`https://registry.npmjs.org/${pkg.name}`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  console.log('status', res.status)
  console.log(text.slice(0, 600))
  if (!res.ok) {
    console.error(`npm publish failed: HTTP ${res.status}`)
    process.exitCode = 1
    return
  }
  console.log(`published ${pkg.name}@${pkg.version}`)
  process.exitCode = 0
}

main()
  .catch((error) => {
    console.error('publish failed:', error?.stack || error?.message || error)
    process.exitCode = 1
  })
  .finally(() => {
    if (!stage) return
    try { fs.rmSync(stage, { recursive: true, force: true }) } catch (error) {
      console.error('failed to clean up staging directory ' + stage + ': ' + (error?.message || error))
    }
  })

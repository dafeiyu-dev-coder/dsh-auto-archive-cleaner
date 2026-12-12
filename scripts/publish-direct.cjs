const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')

const REPO = 'D:/插件/dsh-auto-archive-cleaner'
const STAGE = path.join(process.env.TEMP, 'dsh-pack-' + Date.now())
const PKG = path.join(STAGE, 'package')
const TOKEN = process.env.NPM_TOKEN
if (!TOKEN) { console.error('missing NPM_TOKEN'); process.exit(2) }

const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'))
// 按 package.json 的 files 清单打包（以前这里是手写清单，漏了 client.js，
// 导致 npm 上的包没有设置面板）。
const files = Array.isArray(pkg.files) && pkg.files.length > 0
  ? ['package.json', ...pkg.files]
  : ['package.json', 'index.js', 'client.js', 'cordis.patch.yml', 'README.md', 'README.en.md', 'LICENSE', 'icon.svg', 'docs/DETAIL.md']
fs.mkdirSync(PKG, { recursive: true })
for (const f of files) {
  const src = path.join(REPO, f)
  const dst = path.join(PKG, f)
  if (!fs.existsSync(src)) { console.error('missing file from package.json files: ' + f); process.exit(3) }
  if (fs.statSync(src).isDirectory()) {
    fs.cpSync(src, dst, { recursive: true })
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(src, dst)
  }
}
const tgzPath = path.join(STAGE, `${pkg.name}-${pkg.version}.tgz`)
execFileSync('tar', ['-czf', tgzPath, '-C', STAGE, 'package'])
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

fetch(`https://registry.npmjs.org/${pkg.name}`, {
  method: 'PUT',
  headers: {
    authorization: `Bearer ${TOKEN}`,
    'content-type': 'application/json',
  },
  body: JSON.stringify(body),
}).then(async (res) => {
  console.log('status', res.status)
  const text = await res.text()
  console.log(text.slice(0, 600))
}).catch((e) => { console.error('ERR', e.message); process.exit(1) })

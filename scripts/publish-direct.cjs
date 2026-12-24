/**
 * 从已确认的 git 提交打包并直发 npm（不查询/不调用 npm CLI，不读取工作树内容）。
 *
 * 独立运行：
 *   NPM_TOKEN=... node scripts/publish-direct.cjs
 * 会先确认当前在 main、工作树干净、远端 origin/main === HEAD，真实跑完
 * 单测 / e2e / check:client 三组门禁，再从该提交 `git archive` 出精确清单的 tgz。
 *
 * runRelease 在 push 成功并确认远端 main === 发布提交后也会调用本脚本。
 */
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const zlib = require('node:zlib')
const { spawnSync } = require('node:child_process')

const {
  ReleaseError,
  isOk,
  failureDetail,
  git,
  compareSemver,
  parseSemver,
  classifyVersionStep,
  readHead,
  assertRemoteMainEquals,
  verifyPublishCheckout,
  runReleaseChecks,
  runChecksOrThrow,
} = require('./release-lib.cjs')

const REPO_DIR = path.resolve(__dirname, '..')
const REGISTRY_ORIGIN = 'https://registry.npmjs.org'
const TARBALL_PREFIX = 'package/'
const MAX_DETAIL = 300

const SENSITIVE_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.docker', '.kube'])
const SENSITIVE_BASENAMES = new Set([
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '.htpasswd',
  'authorized_keys',
])
const SENSITIVE_NAME_RE = /(?:^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$)|(?:^(?:credentials?|secrets?|tokens?)(?:\.(?:json|ya?ml|txt|ini|conf|env))?$)|(?:\.(?:secret|secrets|token|credential|credentials|password|passwd|pwd)$)|(?:\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx)$)/i

/**
 * 即使文件已被 git 追踪、甚至来自 package.json files 里的目录递归展开，也拒绝打包。
 * 返回命中的原因或 null；保持纯函数便于单测。
 */
function sensitiveReason(relativePath) {
  const normalized = String(relativePath).replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  const base = segments[segments.length - 1] || ''
  const lower = base.toLowerCase()
  if (segments.some((segment) => SENSITIVE_DIRS.has(segment.toLowerCase()))) return 'sensitive directory'
  if (/^\.env/i.test(lower)) return '.env* file'
  if (SENSITIVE_BASENAMES.has(lower)) return 'credential/config file'
  if (SENSITIVE_NAME_RE.test(lower)) return 'private key / credential name'
  return null
}

function normalizeAllowEntry(raw) {
  if (typeof raw !== 'string' || raw.trim() === '' || raw.trim() !== raw) {
    throw new ReleaseError(`refusing to publish: package.json files entries must be non-empty trimmed strings, got ${JSON.stringify(raw)}`, 1)
  }
  if (raw.includes('\\') || raw.includes('\0') || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw new ReleaseError(`refusing to publish: package.json files entry must be a relative POSIX path: ${JSON.stringify(raw)}`, 1)
  }
  const normalized = raw.replace(/\/+$/, '')
  const segments = normalized.split('/')
  if (normalized === '' || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new ReleaseError(`refusing to publish: unsafe package.json files entry: ${JSON.stringify(raw)}`, 1)
  }
  if (/[*?[\]{}!]/.test(normalized)) {
    throw new ReleaseError(`refusing to publish: globs are not supported in package.json files (use literal files/directories): ${JSON.stringify(raw)}`, 1)
  }
  return normalized
}

function readCommitFile(repoDir, commit, filePath, spawn, { optional = false } = {}) {
  const result = git(repoDir, ['show', `${commit}:${filePath}`], spawn)
  if (!isOk(result)) {
    if (optional) return null
    throw new ReleaseError(`refusing to publish: cannot read ${filePath} from commit ${commit}: ${failureDetail(result)}`, 1)
  }
  return String(result.stdout || '')
}

/** 列出提交里所有 blob/链接并解析成 {mode,type,oid,path}；-z 避免怪异文件名转义。 */
function readTreeEntries(repoDir, commit, spawn) {
  const result = git(repoDir, ['ls-tree', '-r', '-z', '--full-tree', commit], spawn)
  if (!isOk(result)) {
    throw new ReleaseError(`refusing to publish: cannot list files in commit ${commit}: ${failureDetail(result)}`, 1)
  }
  const entries = []
  for (const record of String(result.stdout || '').split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    if (tab < 0) throw new ReleaseError('refusing to publish: unexpected git ls-tree output', 1)
    const [mode, type, oid] = record.slice(0, tab).split(' ')
    const relativePath = record.slice(tab + 1)
    entries.push({ mode, type, oid, path: relativePath })
  }
  return entries
}

function assertNoIgnoredPaths(repoDir, paths, spawn) {
  const result = spawn(
    'git',
    ['-C', repoDir, 'check-ignore', '--no-index', '-z', '--stdin'],
    { encoding: 'utf8', input: `${paths.join('\0')}\0` },
  )
  if (isOk(result)) {
    const ignored = String(result.stdout || '').split('\0').filter(Boolean)
    if (ignored.length > 0) {
      throw new ReleaseError(
        `refusing to publish: ignored paths are present in the package allowlist: ${ignored.slice(0, 20).join(', ')}`,
        1,
      )
    }
    return
  }
  if (result && !result.error && result.status === 1) return
  throw new ReleaseError(`refusing to publish: git check-ignore failed: ${failureDetail(result)}`, 1)
}

/** export-ignore 会悄悄少文件，export-subst 会改内容；两者都让 tgz 不再等于提交快照。 */
function assertNoArchiveAttributeOverrides(repoDir, commit, paths, spawn) {
  const result = spawn(
    'git',
    ['-C', repoDir, 'check-attr', `--source=${commit}`, '-z', '--stdin', 'export-ignore', 'export-subst'],
    { encoding: 'utf8', input: `${paths.join('\0')}\0` },
  )
  if (!isOk(result)) {
    throw new ReleaseError(`refusing to publish: cannot check git archive attributes: ${failureDetail(result)}`, 1)
  }
  const fields = String(result.stdout || '').split('\0').filter((token) => token !== '')
  if (fields.length % 3 !== 0) {
    throw new ReleaseError('refusing to publish: unexpected git check-attr output', 1)
  }
  for (let index = 0; index < fields.length; index += 3) {
    const [filePath, attribute, value] = fields.slice(index, index + 3)
    if (value !== 'unspecified' && value !== 'unset') {
      throw new ReleaseError(
        `refusing to publish: git attribute ${attribute}=${value} is set for ${filePath}; archive would not match the commit`,
        1,
      )
    }
  }
}

/**
 * 展开 package.json files 的精确提交清单。
 * 只接受普通文件（100644/100755）；目录条目递归展开，链接/子模块/缺失条目/敏感/ignored 均失败。
 */
function collectPackagePaths(repoDir, commit, pkg, spawn = spawnSync) {
  if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
    throw new ReleaseError('refusing to publish: package.json must declare a non-empty files allowlist; refusing to guess package contents', 1)
  }
  const allow = ['package.json']
  for (const raw of pkg.files) {
    const entry = normalizeAllowEntry(raw)
    if (!allow.includes(entry)) allow.push(entry)
  }

  const tree = readTreeEntries(repoDir, commit, spawn)
  const expected = new Set()
  for (const entry of allow) {
    const matches = tree.filter((item) => item.path === entry || item.path.startsWith(`${entry}/`))
    if (matches.length === 0) {
      throw new ReleaseError(`refusing to publish: package.json files entry is missing from commit ${commit}: ${entry}`, 1)
    }
    for (const item of matches) {
      if (item.type !== 'blob' || (item.mode !== '100644' && item.mode !== '100755')) {
        throw new ReleaseError(
          `refusing to publish: package path ${item.path} is not a regular file (mode ${item.mode}, type ${item.type}); refusing symlink/submodule content`,
          1,
        )
      }
      const reason = sensitiveReason(item.path)
      if (reason) {
        throw new ReleaseError(`refusing to publish: sensitive path in package allowlist (${reason}): ${item.path}`, 1)
      }
      expected.add(item.path)
    }
  }

  const paths = [...expected].sort()
  assertNoIgnoredPaths(repoDir, paths, spawn)
  assertNoArchiveAttributeOverrides(repoDir, commit, paths, spawn)
  return paths
}

/**
 * 将 tar 内实际路径与「提交清单 + package/ 前缀」逐项精确比较，拒绝多一个、少一个或重复。
 * git archive 会显式写出父目录条目（package/、package/lib/）；只接受由白名单文件路径
 * 推导出的那些目录，不接受任何其他目录、文件或重复成员。
 */
function assertArchiveManifest(actualEntries, expectedPaths) {
  const files = expectedPaths.map((item) => `${TARBALL_PREFIX}${item}`).sort()
  const directories = new Set()
  for (const file of files) {
    const parts = file.split('/')
    for (let depth = 1; depth < parts.length; depth += 1) {
      directories.add(`${parts.slice(0, depth).join('/')}/`)
    }
  }
  const expected = [...new Set([...files, ...directories])].sort()
  const actual = [...actualEntries].sort()
  const missing = expected.filter((item) => !actual.includes(item))
  const unexpected = actual.filter((item) => !expected.includes(item))
  const same = missing.length === 0 && unexpected.length === 0
    && actual.length === expected.length
    && actual.every((item, index) => item === expected[index])
  if (!same) {
    throw new ReleaseError(
      'refusing to publish: tgz manifest does not exactly match the commit allowlist'
        + `${missing.length ? `; missing: ${missing.slice(0, 10).join(', ')}` : ''}`
        + `${unexpected.length ? `; unexpected: ${unexpected.slice(0, 10).join(', ')}` : ''}`
        + `${same === false && missing.length === 0 && unexpected.length === 0 ? '; duplicate or ordering anomaly' : ''}`,
      1,
    )
  }
  return files
}

/**
 * 从指定提交（调用方确认它等于 HEAD 且已推送）生成可发布产物。
 * 不使用工作树文件内容；临时目录只用于存放 git archive 的中间 tar/tgz 并立即清理。
 */
function buildPublishArtifact(options = {}) {
  const repoDir = path.resolve(options.repoDir || REPO_DIR)
  const spawn = options.spawn || spawnSync
  const commit = options.commit
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit)) {
    throw new ReleaseError('refusing to publish: packager requires a full commit id', 1)
  }

  let pkg
  try {
    pkg = JSON.parse(readCommitFile(repoDir, commit, 'package.json', spawn))
  } catch (error) {
    if (error instanceof ReleaseError) throw error
    throw new ReleaseError(`refusing to publish: package.json from commit ${commit} is not valid JSON: ${error.message}`, 1)
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw new ReleaseError('refusing to publish: package.json from commit must contain a JSON object', 1)
  }
  if (typeof pkg.name !== 'string' || pkg.name.trim() === '') {
    throw new ReleaseError('refusing to publish: package.json from commit is missing name', 1)
  }
  if (!parseSemver(pkg.version)) {
    throw new ReleaseError(`refusing to publish: package.json version must be stable x.y.z, got ${JSON.stringify(pkg.version)}`, 1)
  }

  const files = collectPackagePaths(repoDir, commit, pkg, spawn)
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pack-'))
  try {
    const tarPath = path.join(stage, 'package.tar')
    const tgzPath = path.join(stage, 'package.tgz')
    const archive = git(repoDir, [
      'archive',
      '--format=tar',
      `--prefix=${TARBALL_PREFIX}`,
      `--output=${tarPath}`,
      commit,
      '--',
      ...files,
    ], spawn)
    if (!isOk(archive)) {
      throw new ReleaseError(`refusing to publish: git archive failed: ${failureDetail(archive)}`, 1)
    }

    fs.writeFileSync(tgzPath, zlib.gzipSync(fs.readFileSync(tarPath), { level: zlib.constants.Z_BEST_COMPRESSION }))
    const list = spawn('tar', ['-tzf', tgzPath], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    if (!isOk(list)) {
      throw new ReleaseError(`refusing to publish: cannot inspect generated tgz manifest: ${failureDetail(list)}`, 1)
    }
    const actualEntries = String(list.stdout || '').split(/\r?\n/).filter((line) => line !== '')
    assertArchiveManifest(actualEntries, files)

    const buffer = fs.readFileSync(tgzPath)
    const shasum = crypto.createHash('sha1').update(buffer).digest('hex')
    const integrity = 'sha512-' + crypto.createHash('sha512').update(buffer).digest('base64')
    const shortName = pkg.name.includes('/') ? pkg.name.split('/').pop() : pkg.name
    const manifest = {
      ...pkg,
      _id: `${pkg.name}@${pkg.version}`,
      dist: {
        shasum,
        integrity,
        tarball: `${REGISTRY_ORIGIN}/${pkg.name}/-/${shortName}-${pkg.version}.tgz`,
      },
      readme: readCommitFile(repoDir, commit, 'README.md', spawn, { optional: true }) || '',
    }
    return {
      name: pkg.name,
      version: pkg.version,
      commit,
      files,
      manifest,
      tarballBuffer: buffer,
      shasum,
      integrity,
    }
  } finally {
    try { fs.rmSync(stage, { recursive: true, force: true }) } catch (error) {
      console.error(`warning: failed to clean up staging directory ${stage}: ${error && error.message ? error.message : error}`)
    }
  }
}

/** 最严格的响应脱敏：NPM token 原文、npm_ 前缀长 token、Bearer 头和常见 JSON secret 字段。 */
function sanitizeRegistryText(text, token) {
  let output = String(text == null ? '' : text)
  if (typeof token === 'string' && token !== '') {
    output = output.split(token).join('[REDACTED]')
    const trimmed = token.trim()
    if (trimmed && trimmed !== token) output = output.split(trimmed).join('[REDACTED]')
  }
  output = output.replace(/npm_[A-Za-z0-9]{16,}/g, '[REDACTED]')
  output = output.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
  output = output.replace(/("(?:token|authorization|password|secret)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2')
  return output
}

function buildPublishBody(artifact, existingDistTags = {}) {
  const tags = { ...existingDistTags, latest: artifact.version }
  const attachmentName = `${artifact.name}-${artifact.version}.tgz`
  return {
    _id: artifact.name,
    name: artifact.name,
    description: artifact.manifest.description,
    'dist-tags': tags,
    versions: { [artifact.version]: artifact.manifest },
    access: 'public',
    _attachments: {
      [attachmentName]: {
        content_type: 'application/octet-stream',
        data: artifact.tarballBuffer.toString('base64'),
        length: artifact.tarballBuffer.length,
      },
    },
  }
}

async function responseText(response) {
  if (!response || typeof response.text !== 'function') return ''
  try { return await response.text() } catch { return '' }
}

/**
 * 直发 registry：
 * - GET 现有 packument，确认目标版本不存在、严格大于 latest 且正好是下一补丁/下一 minor；
 *   其他 dist-tag 原样保留。
 * - PUT 请求体来自传入的 commit manifest；只有 HTTP ok 才报告成功。
 * - 所有输出与错误都脱敏，任何 401/403/409/5xx 都不会打印 published。
 */
async function publishToRegistry(options = {}) {
  const artifact = options.artifact
  if (!artifact || !artifact.name || !artifact.version || !artifact.manifest || !Buffer.isBuffer(artifact.tarballBuffer)) {
    throw new ReleaseError('npm publish failed: invalid artifact for registry upload', 1)
  }
  const env = options.env || process.env
  const token = typeof options.token === 'string' ? options.token : env.NPM_TOKEN
  if (typeof token !== 'string' || token.trim() === '') {
    throw new ReleaseError('missing NPM_TOKEN; export the npm publish token before publishing', 2)
  }
  const fetchImpl = options.fetch || globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new ReleaseError('npm publish failed: fetch is not available in this Node runtime', 1)
  }
  const log = typeof options.log === 'function' ? options.log : (...args) => console.log(...args)
  const { name, version } = artifact
  const registryUrl = `${REGISTRY_ORIGIN}/${encodeURIComponent(name)}`

  let getResponse
  try {
    getResponse = await fetchImpl(registryUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
    })
  } catch (error) {
    throw new ReleaseError(`npm publish failed: registry lookup failed: ${sanitizeRegistryText(error && error.message ? error.message : error, token)}`, 1)
  }
  if (!getResponse || typeof getResponse.status !== 'number') {
    throw new ReleaseError('npm publish failed: registry lookup returned no HTTP response', 1)
  }

  let existingDistTags = {}
  if (getResponse.status !== 404) {
    if (!getResponse.ok) {
      const detail = sanitizeRegistryText(await responseText(getResponse), token).trim().slice(0, MAX_DETAIL)
      throw new ReleaseError(`npm publish failed: registry lookup returned HTTP ${getResponse.status}${detail ? `: ${detail}` : ''}`, 1)
    }
    let packument
    try {
      packument = JSON.parse(await getResponse.text())
    } catch (error) {
      throw new ReleaseError(`npm publish failed: registry lookup response is not valid JSON: ${sanitizeRegistryText(error && error.message ? error.message : error, token)}`, 1)
    }
    if (!packument || typeof packument !== 'object' || Array.isArray(packument)) {
      throw new ReleaseError('npm publish failed: registry lookup response is not a packument object', 1)
    }
    const versions = packument.versions === undefined ? {} : packument.versions
    const tags = packument['dist-tags'] === undefined ? {} : packument['dist-tags']
    if (!versions || typeof versions !== 'object' || Array.isArray(versions)
      || !tags || typeof tags !== 'object' || Array.isArray(tags)) {
      throw new ReleaseError('npm publish failed: registry packument has invalid versions or dist-tags', 1)
    }
    if (Object.prototype.hasOwnProperty.call(versions, version)) {
      throw new ReleaseError(`npm publish failed: ${name}@${version} already exists in the registry`, 1)
    }
    const latest = tags.latest
    if (typeof latest !== 'string' || !parseSemver(latest)) {
      throw new ReleaseError(`npm publish failed: registry packument for ${name} has no stable latest dist-tag; refusing to compare ${version}`, 1)
    }
    if (compareSemver(version, latest) <= 0) {
      throw new ReleaseError(`npm publish failed: target version ${version} must be greater than registry latest ${latest}`, 1)
    }
    try {
      classifyVersionStep(latest, version)
    } catch (error) {
      throw new ReleaseError(`npm publish failed: ${error.message}`, 1)
    }
    existingDistTags = { ...tags }
  }

  const body = buildPublishBody(artifact, existingDistTags)
  let putResponse
  try {
    putResponse = await fetchImpl(registryUrl, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
    })
  } catch (error) {
    throw new ReleaseError(`npm publish failed: registry upload request failed: ${sanitizeRegistryText(error && error.message ? error.message : error, token)}`, 1)
  }
  if (!putResponse || typeof putResponse.status !== 'number') {
    throw new ReleaseError('npm publish failed: registry upload returned no HTTP response', 1)
  }
  const text = sanitizeRegistryText(await responseText(putResponse), token).trim()
  if (!putResponse.ok) {
    const detail = text.slice(0, MAX_DETAIL)
    throw new ReleaseError(`npm publish failed: HTTP ${putResponse.status}${detail ? `: ${detail}` : ''}`, 1)
  }

  log(`status ${putResponse.status}`)
  if (text) log(text.slice(0, MAX_DETAIL))
  log(`published ${name}@${version}`)
  return { ok: true, status: putResponse.status, name, version, distTags: body['dist-tags'] }
}

/**
 * 独立发布的完整安全路径：
 * 校验 main/clean/远端一致 → 真实跑三组门禁 → 再校验 → 从相同提交打包 → 再确认远端一致 → 发布。
 */
async function standalonePublish(options = {}) {
  const repoDir = path.resolve(options.repoDir || REPO_DIR)
  const env = options.env || process.env
  const spawn = options.spawn || spawnSync
  const log = typeof options.log === 'function' ? options.log : (...args) => console.log(...args)
  if (typeof env.NPM_TOKEN !== 'string' || env.NPM_TOKEN.trim() === '') {
    throw new ReleaseError('missing NPM_TOKEN; export the npm publish token before publishing (nothing was published)', 2)
  }
  const fetchImpl = options.fetch || globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new ReleaseError('npm publish failed: fetch is not available in this Node runtime', 1)
  }
  const runChecks = typeof options.runChecks === 'function'
    ? options.runChecks
    : (targetRepo, targetEnv) => runReleaseChecks(targetRepo, targetEnv, spawn)

  const initial = verifyPublishCheckout(repoDir, spawn, 'publish')
  runChecksOrThrow(runChecks, repoDir, env)

  const checked = verifyPublishCheckout(repoDir, spawn, 'publish')
  if (checked.head !== initial.head) {
    throw new ReleaseError(
      `refusing to publish: HEAD changed while pre-release checks were running (${initial.head} -> ${checked.head})`,
      1,
    )
  }

  const artifact = buildPublishArtifact({ repoDir, commit: checked.head, spawn })
  if (readHead(repoDir, spawn) !== artifact.commit) {
    throw new ReleaseError('refusing to publish: HEAD changed while packaging; nothing was uploaded', 1)
  }
  assertRemoteMainEquals(repoDir, artifact.commit, spawn)

  const result = await publishToRegistry({ artifact, env, fetch: fetchImpl, log })
  return { ...result, commit: artifact.commit, files: artifact.files }
}

async function main() {
  try {
    await standalonePublish()
    return 0
  } catch (error) {
    const message = error && error.message ? error.message : String(error)
    console.error(message)
    const code = error && Number.isInteger(error.exitCode) ? error.exitCode : 1
    process.exitCode = code
    return code
  }
}

if (require.main === module) {
  main()
}

module.exports = {
  REGISTRY_ORIGIN,
  TARBALL_PREFIX,
  sensitiveReason,
  normalizeAllowEntry,
  collectPackagePaths,
  assertArchiveManifest,
  buildPublishArtifact,
  buildPublishBody,
  sanitizeRegistryText,
  publishToRegistry,
  standalonePublish,
  main,
}

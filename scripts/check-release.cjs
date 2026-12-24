/**
 * 发布标签守卫：只在 GITHUB_REF_NAME 与 v<package.json version> 完全一致时放行。
 * 供 .github/workflows/publish.yml 在测试和 npm publish 之前调用。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { classifyVersionStep } = require('./release-lib.cjs')

const REPO_DIR = path.resolve(__dirname, '..')

function checkReleaseTag(refName = process.env.GITHUB_REF_NAME, repoDir = REPO_DIR) {
  if (typeof refName !== 'string' || refName.trim() === '') {
    throw new Error('GITHUB_REF_NAME is not set; the publish guard must run on a pushed tag')
  }
  const pkgPath = path.join(repoDir, 'package.json')
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read package version from package.json: ${error.message}`)
  }
  if (!pkg || typeof pkg.version !== 'string' || pkg.version.trim() === '') {
    throw new Error('package.json is missing a version; refusing to publish')
  }
  const expected = `v${pkg.version}`
  if (refName !== expected) {
    throw new Error(`release tag mismatch: GITHUB_REF_NAME is "${refName}" but package.json version ${pkg.version} requires "${expected}"`)
  }
  return expected
}

/** Tag workflow 的 registry 版本门禁与本地发版共用同一“只能前进一小步”规则。 */
function checkRegistryVersionStep(latest, pkgVersion) {
  return classifyVersionStep(latest, pkgVersion)
}

if (require.main === module) {
  try {
    console.log(`release tag verified: ${checkReleaseTag()}`)
  } catch (error) {
    console.error(error && error.message ? error.message : String(error))
    process.exitCode = 1
  }
}

module.exports = { checkReleaseTag, checkRegistryVersionStep }

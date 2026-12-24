/**
 * 本地发版 CLI：bump 版本 → 只提交 package.json → 推送 main → 发布到 npm。
 * 用法：node scripts/release.cjs 1.0.2 "fix(1.0.2): ..."
 * 发版前必须先单独提交业务代码；需要环境变量 NPM_TOKEN。
 */
'use strict'

const { runRelease } = require('./release-lib.cjs')

if (require.main === module) {
  try {
    runRelease({ version: process.argv[2], message: process.argv[3] })
  } catch (error) {
    console.error(error && error.message ? error.message : String(error))
    process.exitCode = error && Number.isInteger(error.exitCode) ? error.exitCode : 1
  }
}

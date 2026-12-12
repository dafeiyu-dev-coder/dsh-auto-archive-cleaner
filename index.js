/**
 * 入口：只负责把实现从 lib/plugin.js 再导出，保持 DSH 的 `name / inject / apply` 契约。
 * 实现与工具函数分别在 lib/plugin.js、lib/util.js。
 */

export { name, inject, apply, __test } from './lib/plugin.js'

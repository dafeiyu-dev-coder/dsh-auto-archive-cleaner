#!/usr/bin/env node
'use strict';

// Zero-dependency bundler: concatenate ordered browser sources into one module wrapper.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SOURCE_DIR = path.join(ROOT, 'client-src');
const OUTPUT = path.join(ROOT, 'client.js');
const SOURCE_FILES = [
  'format.js',
  'api.js',
  'form-model.js',
  'appearance.js',
  'theme.js',
  'ui-kit.js',
  'controller.js',
  'views.js',
  'entry.js',
];

const HEADER = [
  '// 由 scripts/build-client.cjs 生成，请勿手改。',
  '// 修改请编辑 client-src/ 下的源文件，然后运行：node scripts/build-client.cjs',
  '',
].join('\n');

const WRAPPER_OPEN = [
  'window.__ModuleLoader__.load({',
  "  id: 'dsh-auto-archive-cleaner',",
  '  factory(require) {',
  "    const React = require('react');",
  '    const h = React.createElement;',
  '',
].join('\n');

const WRAPPER_CLOSE = [
  '',
  '    return createClientPlugin();',
  '  },',
  '});',
  '',
].join('\n');

function buildClient() {
  const body = SOURCE_FILES.map((name) => {
    const text = fs.readFileSync(path.join(SOURCE_DIR, name), 'utf8');
    return '// ---- client-src/' + name + ' ----\n' + text.trim();
  }).join('\n\n');
  return HEADER + WRAPPER_OPEN + body + WRAPPER_CLOSE;
}

function main() {
  const check = process.argv.includes('--check');
  const expected = buildClient();
  if (check) {
    let actual = '';
    try {
      actual = fs.readFileSync(OUTPUT, 'utf8');
    } catch (error) {
      console.error('client.js 不存在，无法通过同步检查：' + error.message);
      process.exitCode = 1;
      return;
    }
    if (actual !== expected) {
      console.error('client.js 与 client-src 不同步：请运行 node scripts/build-client.cjs 重新生成。');
      process.exitCode = 1;
      return;
    }
    console.log('client.js 与 client-src 同步（' + Buffer.byteLength(expected, 'utf8') + ' bytes）。');
    return;
  }
  fs.writeFileSync(OUTPUT, expected, 'utf8');
  console.log('已生成 client.js：' + OUTPUT + '（' + Buffer.byteLength(expected, 'utf8') + ' bytes）');
}

if (require.main === module) main();

module.exports = { buildClient, SOURCE_FILES, OUTPUT };

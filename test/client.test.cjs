'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { buildClient, SOURCE_FILES, OUTPUT } = require('../scripts/build-client.cjs');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'client-src');
const CLIENT = path.join(ROOT, 'client.js');
const BUILD_SCRIPT = path.join(ROOT, 'scripts', 'build-client.cjs');
const read = (file) => fs.readFileSync(file, 'utf8');
const client = read(CLIENT);
const sources = SOURCE_FILES.map((name) => read(path.join(SRC_DIR, name)));
const allSources = sources.join('\n');
// vm 创建的对象/数组有另一套原型；断言前转成宿主 realm 的普通数据。
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadPure(fileName, names) {
  const sandbox = { URL };
  vm.createContext(sandbox);
  vm.runInContext(
    read(path.join(SRC_DIR, fileName)) + '\n;globalThis.__aac = { ' + names.join(', ') + ' };',
    sandbox,
    { filename: fileName }
  );
  return sandbox.__aac;
}

function findNode(node, predicate) {
  if (node == null) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (typeof node !== 'object') return null;
  if (predicate(node)) return node;
  return findNode(node.props && node.props.children, predicate);
}

test('client.js 由 client-src 生成且与 --check 同步', () => {
  assert.equal(OUTPUT, CLIENT);
  assert.ok(client.startsWith('// 由 scripts/build-client.cjs 生成，请勿手改'), '产物顶部应有两句生成说明');
  assert.equal(buildClient(), client);

  const result = spawnSync(process.execPath, [BUILD_SCRIPT, '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /同步/);
});

test('--check 在产物过期时退出 1 并说明需要重新生成', (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aac-build-check-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(temp, 'scripts'));
  fs.mkdirSync(path.join(temp, 'client-src'));
  fs.copyFileSync(BUILD_SCRIPT, path.join(temp, 'scripts', 'build-client.cjs'));
  for (const name of SOURCE_FILES) {
    fs.copyFileSync(path.join(SRC_DIR, name), path.join(temp, 'client-src', name));
  }
  fs.writeFileSync(path.join(temp, 'client.js'), '// stale output\n', 'utf8');

  const result = spawnSync(process.execPath, [path.join(temp, 'scripts', 'build-client.cjs'), '--check'], {
    cwd: temp,
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /不同步/);
  assert.match(result.stderr, /build-client\.cjs/);
  assert.equal(read(path.join(temp, 'client.js')), '// stale output\n', '--check 不应改写产物');
});

test('在 vm 中捕获 ModuleLoader 注册，factory 只定义组件并可注册 settings.section', () => {
  const captured = [];
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(config) {
          captured.push(config);
        },
      },
    },
  };
  vm.runInNewContext(client, sandbox, { filename: 'client.js' });
  assert.equal(captured.length, 1);
  const config = captured[0];
  assert.equal(config.id, 'dsh-auto-archive-cleaner');
  assert.equal(typeof config.factory, 'function');

  function createElement(type, props, ...children) {
    return { type, props: Object.assign({}, props, { children: children.length <= 1 ? children[0] : children }) };
  }
  class Component {
    constructor(props) {
      this.props = props || {};
    }
  }
  // Intentionally no hooks: calling the factory must only define components.
  const plugin = config.factory((name) => {
    assert.equal(name, 'react');
    return { createElement, Component };
  });

  assert.deepEqual(Array.from(plugin.inject), ['slots']);
  assert.equal(typeof plugin.apply, 'function');

  const token = { registered: true };
  let injectedName = null;
  let injectionResult = null;
  let registered = null;
  const ctx = {
    slots: {
      inject(name, factory) {
        injectedName = name;
        injectionResult = factory();
      },
      register(meta, component) {
        registered = { meta, component };
        return token;
      },
    },
  };
  assert.equal(plugin.apply(ctx), undefined);
  assert.equal(injectedName, 'settings.section');
  assert.equal(injectionResult, token);
  assert.ok(registered);
  assert.deepEqual(plain(registered.meta), {
    name: 'settings.section',
    id: 'auto-archive-cleaner',
    order: 460,
    label: '自动归档清理',
  });
  assert.equal(typeof registered.component, 'function');

  // Wrapped only composes elements; our mock does not invoke the hooks inside SettingsView.
  const tree = registered.component();
  const SettingsView = tree.props.children.type;
  assert.equal(SettingsView.name, 'SettingsView');
  assert.equal(typeof SettingsView, 'function');

  // The error boundary is class-based, renders a scoped class-only alert, and never requires DOM.
  const Boundary = findNode(tree, (node) => typeof node.type === 'function' && node.type.name === 'SettingsBoundary').type;
  assert.deepEqual(plain(Boundary.getDerivedStateFromError(new Error('boom'))), { error: 'boom' });
  const boundary = new Boundary({ children: null });
  boundary.state = { error: 'boom' };
  const fallback = boundary.render();
  assert.match(fallback.props.className, /aac-panel/);
  assert.ok(findNode(fallback, (node) => node.type === 'style'), '错误兜底应自带作用域样式，不依赖已崩溃的子树');
  const callout = findNode(fallback, (node) => node.props && node.props.role === 'alert');
  assert.ok(callout, '错误边界应保留 role="alert"');
  // 这里的节点是未渲染的 Callout 元素；直接调用纯展示组件取得它生成的 DOM 节点。
  const alert = typeof callout.type === 'function' ? callout.type(callout.props) : callout;
  assert.match(alert.props.className, /aac-callout--error/);
  assert.equal(alert.props.style, undefined, '错误边界不应使用 React 内联配色');
  assert.doesNotMatch(JSON.stringify(fallback), /#d9534f/i);
});

test('配置模型完整：所有 NUMBERS/SWITCHES 都有默认值、限额与分组，UI 不含丢失字段', () => {
  const model = loadPure('form-model.js', [
    'NUMBERS', 'NUM_DEFAULTS', 'SWITCHES', 'LIMITS', 'RULE_GROUPS',
    'formFromConfig', 'validateForm', 'readPlanned', 'lineToArray',
  ]);
  const expectedNumbers = [
    'intervalMinutes', 'startupDelaySeconds', 'graceHours', 'maxDeletesPerRun',
    'autoArchiveDays', 'idleDays', 'keepRecent', 'trashDays',
    'maxTotalMB', 'maxTotalGB', 'minFreeGB', 'runHoursStart', 'runHoursEnd',
    'protectActiveMinutes', 'restoreProtectHours',
  ];
  const expectedSwitches = ['enabled', 'dryRun', 'idleIncludeActive', 'notifyWebhookIncludeIds'];
  const expectedTextFields = ['protectIds', 'protectTitles', 'protectWorkspaces', 'notifyWebhook'];
  assert.equal(model.NUMBERS.length, expectedNumbers.length);
  assert.equal(model.SWITCHES.length, expectedSwitches.length);
  assert.deepEqual(Array.from(model.NUMBERS, ([key]) => key), expectedNumbers);
  assert.deepEqual(Array.from(model.SWITCHES, ([key]) => key), expectedSwitches);
  for (const key of expectedNumbers) {
    assert.ok(Object.prototype.hasOwnProperty.call(model.NUM_DEFAULTS, key), `NUM_DEFAULTS 缺少 ${key}`);
    assert.ok(Object.prototype.hasOwnProperty.call(model.LIMITS, key), `LIMITS 缺少 ${key}`);
    assert.ok(typeof model.NUM_DEFAULTS[key] === 'number' && Number.isFinite(model.NUM_DEFAULTS[key]), `${key} 默认值应为有限数字`);
    assert.ok(client.includes(key), `client.js 缺少配置键 ${key}`);
  }
  assert.deepEqual(Object.keys(model.NUM_DEFAULTS).sort(), expectedNumbers.slice().sort());

  const groupedNumbers = [];
  const groupedSwitches = [];
  for (const group of model.RULE_GROUPS) {
    assert.ok(group.title && group.description, '分组必须有标题与说明');
    for (const key of group.numbers) {
      assert.ok(expectedNumbers.includes(key), `未知数字字段 ${key}`);
      groupedNumbers.push(key);
    }
    for (const key of group.switches) {
      assert.ok(expectedSwitches.includes(key), `未知开关字段 ${key}`);
      groupedSwitches.push(key);
    }
    for (const text of [group.title, group.description, ...(group.note ? [group.note] : [])]) {
      assert.ok(allSources.includes(text), `源码缺少分组文案：${text}`);
      assert.ok(client.includes(text), `产物缺少分组文案：${text}`);
    }
  }
  assert.deepEqual(groupedNumbers.slice().sort(), expectedNumbers.slice().sort());
  // notifyWebhookIncludeIds 属于「保护名单与 Webhook」卡片，不在清理规则分组里，但仍在 SWITCHES 中。
  assert.deepEqual(groupedSwitches.slice().sort(), ['dryRun', 'enabled', 'idleIncludeActive']);
  assert.equal(new Set(groupedNumbers).size, expectedNumbers.length, '数字字段在分组中不应重复');
  assert.equal(new Set(groupedSwitches).size, groupedSwitches.length, '开关字段在分组中不应重复');
  assert.deepEqual(Array.from(model.RULE_GROUPS, (group) => group.title), ['运行节奏', '归档与闲置', '容量与隔离', '时间窗口']);

  for (const [key, label, hint] of model.NUMBERS) {
    assert.ok(allSources.includes(key) && client.includes(key), `缺少数字字段 ${key}`);
    assert.ok(allSources.includes(label) && client.includes(label), `缺少数字字段标签 ${key}`);
    if (hint) assert.ok(client.includes(hint), `缺少数字字段提示 ${key}`);
  }
  for (const [key, label] of model.SWITCHES) {
    assert.ok(allSources.includes(key) && client.includes(key), `缺少开关字段 ${key}`);
    assert.ok(allSources.includes(label) && client.includes(label), `缺少开关字段标签 ${key}`);
  }
  for (const key of expectedTextFields) {
    assert.ok(allSources.includes(key) && client.includes(key), `缺少文本字段 ${key}`);
  }
  assert.match(allSources, /SWITCH_DEFS\.notifyWebhookIncludeIds/);
  assert.match(allSources, /lineToArray\(form\.protectIds\)/);
  assert.match(allSources, /lineToArray\(form\.protectTitles\)/);
  assert.match(allSources, /lineToArray\(form\.protectWorkspaces\)/);
});

test('界面关键文案、分组与安全确认全部保留', () => {
  const required = [
    '自动归档清理', '已启用', '已暂停', 'dryRun', '恢复保护', '数据目录',
    '清理规则', '运行节奏', '归档与闲置', '容量与隔离', '时间窗口',
    '保护名单与 Webhook', '保存与执行', '上一轮结果', '当前概况', '最近清理',
    '手动清理', '最旧在前', '体积从大到小', '体积从小到大', '隔离区', '体检与修复',
    '预览一次', '立即清理', '测试通知', '保存', '放弃修改', '只观察模式',
    '确认清理', '确认删除所选', '确认清空隔离区', '确认永久删除',
    '不可恢复，也无法从系统回收站找回', '宽限期', 'dryRun 开启', 'dryRun 关闭',
    '白名单', 'Webhook', '正在读取配置…', '设置面板出错了：',
  ];
  for (const text of required) {
    assert.ok(allSources.includes(text), `client-src 缺少必需文案：${text}`);
    assert.ok(client.includes(text), `client.js 缺少必需文案：${text}`);
  }
  assert.match(client, /role:\s*'alert'/);
  assert.match(client, /aria-live/);
  assert.match(client, /'aria-label'/);
  // 危险、警告与成功文案均来自控制器，且不可恢复确认需要二次点击。
  assert.match(allSources, /confirmRun/);
  assert.match(allSources, /confirmEmpty/);
  assert.match(allSources, /confirmDelete/);
  assert.match(allSources, /confirm && confirm\.kind === 'restore'/);
  assert.match(allSources, /confirm && confirm\.kind === 'purge-one'/);
});

test('手动清理支持按体积排序：默认最旧在前，切换请求带 sort 且保留当前勾选', () => {
  for (const text of ['CAND_SORT_OPTIONS', "'age-desc'", "'size-desc'", "'size-asc'", '手动清理排序方式', '体积从大到小', '体积从小到大', '当前未显示（已选但不在当前显示列表）']) {
    assert.ok(allSources.includes(text), `client-src 缺少排序实现：${text}`);
    assert.ok(client.includes(text), `client.js 缺少排序实现：${text}`);
  }
  assert.match(allSources, /const \[candSort, setCandSort\] = React\.useState\('age-desc'\)/);
  assert.match(allSources, /const wanted = CAND_SORT_OPTIONS\.some\(\(\[value\]\) => value === sort\) \? sort : candSort/);
  assert.match(allSources, /getJson\('\/candidates\?sort=' \+ encodeURIComponent\(wanted\)\)/);
  assert.match(allSources, /setCandSort\(wanted\)/);
  assert.match(allSources, /const changeCandSort = \(sort\) => \{/);
  assert.match(allSources, /if \(anyBusy \|\| sort === candSort \|\| !CAND_SORT_OPTIONS\.some/);
  assert.match(allSources, /const loadCands = async \(sort, keepPicked = true\) => \{/);
  // 所有刷新默认保留全部勾选：被选会话可能不在新排序的前 100 条里，不能在 loadCands 成功后被裁掉。
  assert.match(allSources, /if \(!keepPicked\) setPicked\(\(prev\) => \{/);
  assert.match(allSources, /dismissConfirm\(\)\s*\n\s*loadCands\(sort, true\)/);
  assert.match(allSources, /const hiddenSelectedCount = ctrl\.selectedIds\.filter\(\(id\) => !visibleIds\.has\(id\)\)\.length/);
  assert.match(allSources, /其中 \$\{hiddenSelectedCount\} 个当前未显示（已选但不在当前显示列表）；这些勾选仍保留/);
  assert.match(allSources, /role: 'group', 'aria-label': '手动清理排序方式'/);
  assert.match(allSources, /'aria-pressed': ctrl\.candSort === value/);
  assert.match(allSources, /tone: ctrl\.candSort === value \? 'primary' : 'ghost'/);
  assert.match(allSources, /disabled: ctrl\.anyBusy,\s*\n\s*onClick: \(\) => ctrl\.changeCandSort\(value\)/);
  assert.match(allSources, /picked, showAllTrash, showAllCands, candSort, trash, stats, history, cands/);
  assert.match(allSources, /toggleShowAllCands, toggleShowAllTrash, changeCandSort/);
  assert.match(read(path.join(SRC_DIR, 'theme.js')), /\.aac-panel \.aac-sort \{ display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; \}/);
  // 手动清理标题不再写死最旧在前；最旧在前改由排序按钮表达。
  assert.ok(!allSources.includes('手动清理（最旧的在前）'), '旧标题应改为可切换排序的固定标题');
});

test('「雾青极光」仅通过作用域语义变量配色，含明暗 token、兜底与可达性规则', () => {
  const theme = read(path.join(SRC_DIR, 'theme.js'));
  const supportsAt = theme.indexOf('@supports (color: light-dark(');
  assert.ok(supportsAt > 0, '应有 light-dark() 特性查询');
  const fallback = theme.slice(0, supportsAt);
  const adaptive = theme.slice(supportsAt);

  // 当前暗色兜底必须完整，不支持的宿主仍使用可读的暗色。
  for (const pair of [
    ['--aac-text', '#e8f2f4'], ['--aac-muted', '#93aab5'], ['--aac-card', '#0f1822'],
    ['--aac-elevated', '#142331'], ['--aac-border', '#25394a'], ['--aac-accent-a', '#5eead4'],
    ['--aac-accent-b', '#7dd3fc'], ['--aac-button-ink', '#042f2e'], ['--aac-success', '#86efac'],
    ['--aac-warning', '#fcd34d'], ['--aac-danger', '#fda4af'],
  ]) {
    assert.ok(fallback.includes(`${pair[0]}: ${pair[1]};`), `暗色回退缺少 ${pair[0]} ${pair[1]}`);
  }
  // light-dark(light, dark) 的明暗值必须与批准的调色板一致。
  for (const pair of [
    ['--aac-text', '#132a33', '#e8f2f4'], ['--aac-muted', '#56707b', '#93aab5'],
    ['--aac-card', '#ffffff', '#0f1822'], ['--aac-elevated', '#f1f6f8', '#142331'],
    ['--aac-border', '#d7e3e8', '#25394a'], ['--aac-accent-a', '#0f766e', '#5eead4'],
    ['--aac-accent-b', '#0369a1', '#7dd3fc'], ['--aac-button-ink', '#ffffff', '#042f2e'],
    ['--aac-success', '#15803d', '#86efac'], ['--aac-warning', '#92400e', '#fcd34d'],
    ['--aac-danger', '#be123c', '#fda4af'],
  ]) {
    const line = `${pair[0]}: light-dark(${pair[1]}, ${pair[2]});`;
    assert.ok(adaptive.includes(line), `明暗自适应缺少 ${line}`);
  }
  assert.match(theme, /\.aac-panel\s*\{/);
  assert.match(theme, /max-width:\s*1120px/);
  assert.match(theme, /border-radius:\s*16px/);
    assert.match(theme, /border-radius:\s*12px/);
    assert.match(theme, /@media \(prefers-reduced-motion: reduce\)/);
    assert.match(theme, /outline:\s*3px solid var\(--aac-focus\)/);
    // 设置面板在宿主弹窗中只有约 560px 宽，任何降级都必须按容器自身宽度触发，
    // 不能用 viewport 的 @media（1256px 宽的窗口里根本不会命中）。
    assert.match(theme, /container-type:\s*inline-size/);
    assert.match(theme, /container-name:\s*aac/);
    assert.match(theme, /@container aac \(max-width: 900px\)\s*\{\s*\.aac-panel \.aac-dashboard \{ grid-template-columns: minmax\(0, 1fr\); \}/);
    assert.match(theme, /@container aac \(max-width: 680px\) \{\s*\.aac-panel \.aac-rule-grid \{ grid-template-columns: minmax\(0, 1fr\); \}/);
    assert.match(theme, /@container aac \(max-width: 480px\)/);
    assert.doesNotMatch(theme, /@media \(max-width:/, '不得保留按 viewport 宽度的旧响应式规则，避免它们在窄容器里不生效');
  assert.doesNotMatch(allSources, /--u-|--dsh-550c-/);
  assert.doesNotMatch(client, /--u-|--dsh-550c-/);

  // 旧硬编码蓝/绿/橙/红不应再出现在源或产物中（大小写不敏感）。
  const forbidden = ['#4c8dff', '#2e9e5b', '#d89a2a', '#d9534f'];
  for (const color of forbidden) {
    assert.ok(!client.toLowerCase().includes(color), `client.js 仍含旧颜色 ${color}`);
    assert.ok(!allSources.toLowerCase().includes(color), `client-src 仍含旧颜色 ${color}`);
  }
  // 颜色只能集中在 theme.js；展示组件和控制器不得写死颜色或内联 style 颜色。
  for (const name of SOURCE_FILES) {
    if (name === 'theme.js') continue;
    const text = read(path.join(SRC_DIR, name));
    assert.doesNotMatch(text, /#[0-9a-fA-F]{3,8}\b/, `${name} 不应含十六进制颜色`);
    assert.doesNotMatch(text, /\b(?:rgba?|hsla?)\(/, `${name} 不应含写死的颜色函数`);
  }
});

test('form-model 纯函数保持校验、转换与计划读取语义', () => {
  const m = loadPure('form-model.js', ['NUM_DEFAULTS', 'formFromConfig', 'validateForm', 'readPlanned', 'lineToArray']);
  const form = m.formFromConfig({ enabled: true, intervalMinutes: 15, protect: { ids: ['a', 7], titles: [], workspaces: ['x'] }, notifyWebhook: '  https://example.com/hook  ' });
  assert.equal(form.enabled, true);
  assert.equal(form.intervalMinutes, 15);
  assert.equal(form.dryRun, false);
  assert.equal(form.protectIds, 'a\n7');
  assert.equal(form.protectWorkspaces, 'x');
  assert.equal(form.notifyWebhook, '  https://example.com/hook  ');
  for (const [key, value] of Object.entries(m.NUM_DEFAULTS)) {
    if (key !== 'intervalMinutes') assert.equal(form[key], value, `${key} 应回退默认值`);
  }

  assert.deepEqual(Array.from(m.lineToArray(' a \n\n b \r\n c ')), ['a', 'b', 'c']);

  const clean = m.validateForm(form);
  assert.deepEqual(Array.from(clean.errors), []);
  assert.equal(clean.patch.intervalMinutes, 15);
  assert.equal(clean.patch.notifyWebhook, 'https://example.com/hook');
  assert.deepEqual(plain(clean.patch.protect), { ids: ['a', '7'], titles: [], workspaces: ['x'] });
  assert.equal(clean.form.notifyWebhook, 'https://example.com/hook');

  const bad = m.validateForm(Object.assign({}, form, {
    intervalMinutes: 0,
    maxDeletesPerRun: 1.5,
    runHoursStart: 3,
    runHoursEnd: -1,
    protectIds: '(',
    notifyWebhook: 'ftp://example.com',
  }));
  assert.ok(bad.errors.some((text) => text.includes('检查间隔（分钟）') && text.includes('必须在')));
  assert.ok(bad.errors.some((text) => text.includes('单轮最多删') && text.includes('必须是整数')));
  assert.ok(bad.errors.some((text) => text.includes('执行窗口需要两端都为 -1')));
  assert.ok(bad.errors.some((text) => text.includes('白名单 · 会话 ID 的正则不合法')));
  assert.ok(bad.errors.some((text) => text.includes('Webhook 只支持 http:// 或 https://')));

  const details = [
    { action: 'delete', size: 100 },
    { action: 'keep', size: 999 },
    { action: 'delete', size: 200 },
  ];
  assert.deepEqual(plain(m.readPlanned({ planned: 3 }, details, 7)), { count: 3, bytes: 300, trashCount: 3 });
  assert.deepEqual(plain(m.readPlanned({ planned: 3 }, details, 0)), { count: 3, bytes: 300, trashCount: 0 });
  assert.deepEqual(plain(m.readPlanned({ planned: { count: 4, bytes: 400, toTrash: 2 } }, details, 0)), { count: 4, bytes: 400, trashCount: 2 });
  assert.deepEqual(plain(m.readPlanned({ planned: { count: 4, bytes: 400 } }, details, 7)), { count: 4, bytes: 400, trashCount: 4 });
  assert.deepEqual(plain(m.readPlanned({ planned: { count: 4, toTrash: false } }, details, 7)), { count: 4, bytes: 300, trashCount: 0 });
  assert.deepEqual(plain(m.readPlanned({}, details, 7)), { count: 2, bytes: 300, trashCount: 2 });
});

test('format 纯函数保持单位、原因与失败列表文案', () => {
  const f = loadPure('format.js', ['fmtSize', 'fmtWhen', 'REASON_LABELS', 'describeReasons', 'errText', 'formatFailureList']);
  assert.equal(f.fmtSize(0), '0 B');
  assert.equal(f.fmtSize(1024), '1.0 KB');
  assert.equal(f.fmtSize(1536), '1.5 KB');
  assert.equal(f.fmtSize(5 * 1024 * 1024), '5.0 MB');
  assert.equal(f.fmtSize(3 * 1024 * 1024 * 1024), '3.0 GB');
  const ts = 1700000000000;
  assert.equal(f.fmtWhen(ts), new Date(ts).toLocaleString());
  assert.equal(f.fmtWhen(0), '');
  assert.equal(f.fmtWhen('bad'), '');
  assert.equal(f.describeReasons({ whitelist: 2, active: 0, custom: 1 }), '白名单 2 个、custom 1 个');
  assert.equal(f.describeReasons({ whitelist: 2, active: 1, restored: 3 }), '白名单 2 个、最近有写入 1 个、恢复保护期 3 个');
  assert.equal(f.describeReasons({}), '');
  assert.deepEqual(Array.from(Object.keys(f.REASON_LABELS)), ['whitelist', 'active', 'currentSession', 'backoff', 'orphan', 'failed', 'overLimit', 'restored', 'archived-grace', 'auto-archive-grace', 'idle', 'auto-archive']);
  assert.equal(f.errText(new Error('boom')), 'boom');
  assert.equal(f.errText(''), '未知错误');
  assert.equal(f.formatFailureList([]), '');
  assert.equal(f.formatFailureList(['a', { name: 'b', error: 'bad' }, { id: 'c', reason: 'why' }, { name: 'd' }, { error: 'e' }, { name: 'f', error: 'last' }]),
    '（a；b：bad；c：why；d…）');
});

// 极简 hooks 运行时：让依赖 React 的客户端函数能在 node:test 里真实执行状态流转。
function createHooks() {
  const slots = [];
  let cursor = 0;
  const React = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { value: typeof initial === 'function' ? initial() : initial };
      const slot = slots[i];
      return [slot.value, (next) => {
        slot.value = typeof next === 'function' ? next(slot.value) : next;
      }];
    },
    useEffect(fn, deps) {
      const i = cursor++;
      const prev = slots[i];
      const changed = !prev || !prev.deps || !Array.isArray(deps) || deps.length !== prev.deps.length
        || deps.some((dep, j) => !Object.is(dep, prev.deps[j]));
      if (changed) {
        if (prev && typeof prev.cleanup === 'function') prev.cleanup();
        slots[i] = { deps, fn, pending: true, cleanup: null };
      }
    },
    useRef(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
  };
  function render(component, props) {
    let tree = null;
    for (let pass = 0; pass < 8; pass += 1) {
      cursor = 0;
      tree = component(props);
      const pending = slots.filter((slot) => slot && slot.pending);
      if (pending.length === 0) break;
      for (const slot of pending) {
        slot.pending = false;
        const result = slot.fn();
        slot.cleanup = typeof result === 'function' ? result : null;
      }
    }
    return tree;
  }
  return { React, render };
}

function loadNumberField() {
  const model = loadPure('form-model.js', ['LIMITS']);
  const hooks = createHooks();
  const sandbox = {
    URL,
    React: hooks.React,
    LIMITS: model.LIMITS,
    h: (type, props, ...children) => ({ type, props: { ...props, children } }),
  };
  vm.createContext(sandbox);
  vm.runInContext(
    read(path.join(SRC_DIR, 'views.js')) + '\n;globalThis.__aac = { NumberField, classifyNumberDraft };',
    sandbox,
    { filename: 'views.js' }
  );
  const { NumberField, classifyNumberDraft } = sandbox.__aac;
  function field(ctrl, fieldKey) {
    const tree = hooks.render(NumberField, { ctrl, fieldKey, label: '值', hint: '' });
    return {
      input: findNode(tree, (node) => node.type === 'input'),
      minus: findNode(tree, (node) => node.type === 'button' && node.props['aria-label'] === '值 减少'),
      plus: findNode(tree, (node) => node.type === 'button' && node.props['aria-label'] === '值 增加'),
    };
  }
  return { classifyNumberDraft, field };
}

function numberFieldCtrl(initial) {
  return {
    form: { ...initial },
    formEpoch: 0,
    formLocked: false,
    updateForm(updater) {
      this.form = typeof updater === 'function' ? updater(this.form) : { ...this.form, ...updater };
    },
  };
}

test('NumberField 草稿：支持 "0."→"0.5"、空/负号中间态，失焦与外部重置同步，整数字段语义不变', () => {
  const nf = loadNumberField();
  const m = loadPure('form-model.js', ['NUM_DEFAULTS', 'validateForm']);

  // "0." 是中间态，不得被 Number() 归一化成 0 或把输入框清空。
  const ctrl = numberFieldCtrl({ maxTotalMB: 500, intervalMinutes: 5, dryRun: true });
  let view = nf.field(ctrl, 'maxTotalMB');
  view.input.props.onChange({ target: { value: '0.' } });
  view = nf.field(ctrl, 'maxTotalMB');
  assert.equal(view.input.props.value, '0.');
  assert.equal(ctrl.form.maxTotalMB, 500, '未完成的 "0." 不应改写表单数值');
  view.input.props.onChange({ target: { value: '0.5' } });
  view = nf.field(ctrl, 'maxTotalMB');
  assert.equal(view.input.props.value, '0.5');
  assert.equal(ctrl.form.maxTotalMB, 0.5);
  assert.equal(ctrl.form.intervalMinutes, 5, '输入小数不得清掉其它字段');
  assert.equal(ctrl.form.dryRun, true);

  // 空串与负号也是中间态，失焦后回到最近一次已提交的值。
  const hours = numberFieldCtrl({ runHoursStart: 3, dryRun: true });
  let hview = nf.field(hours, 'runHoursStart');
  hview.input.props.onChange({ target: { value: '-' } });
  hview = nf.field(hours, 'runHoursStart');
  assert.equal(hview.input.props.value, '-');
  assert.equal(hours.form.runHoursStart, 3);
  hview.input.props.onChange({ target: { value: '-1' } });
  hview = nf.field(hours, 'runHoursStart');
  assert.equal(hview.input.props.value, '-1');
  assert.equal(hours.form.runHoursStart, -1);
  hview.input.props.onChange({ target: { value: '' } });
  hview = nf.field(hours, 'runHoursStart');
  assert.equal(hview.input.props.value, '');
  assert.equal(hours.form.runHoursStart, -1);
  hview.input.props.onBlur();
  hview = nf.field(hours, 'runHoursStart');
  assert.equal(hview.input.props.value, '-1');
  assert.equal(hours.form.runHoursStart, -1);

  // 尾点草稿失焦后归一化。
  hview.input.props.onChange({ target: { value: '2.' } });
  hview = nf.field(hours, 'runHoursStart');
  assert.equal(hview.input.props.value, '2.');
  assert.equal(hours.form.runHoursStart, -1, '尾点仍是编辑中间态，提交前不改写表单');
  hview.input.props.onBlur();
  hview = nf.field(hours, 'runHoursStart');
  assert.equal(hview.input.props.value, '2');
  assert.equal(hours.form.runHoursStart, 2);

  // 外部整体替换表单：即使数值没变（草稿 "5." 时丢弃修改），formEpoch 递增也会重置草稿。
  const ext = numberFieldCtrl({ intervalMinutes: 5 });
  let eview = nf.field(ext, 'intervalMinutes');
  eview.input.props.onChange({ target: { value: '5.' } });
  eview = nf.field(ext, 'intervalMinutes');
  assert.equal(eview.input.props.value, '5.');
  ext.form = { ...ext.form };
  ext.formEpoch += 1;
  eview = nf.field(ext, 'intervalMinutes');
  assert.equal(eview.input.props.value, '5');
  ext.updateForm({ intervalMinutes: 30 });
  eview = nf.field(ext, 'intervalMinutes');
  assert.equal(eview.input.props.value, '30');

  // 整数字段仍拒绝小数：NumberField 不静默取整，由 validateForm 报错阻止保存。
  const intCtrl = numberFieldCtrl({ maxDeletesPerRun: 3 });
  const iview = nf.field(intCtrl, 'maxDeletesPerRun');
  iview.input.props.onChange({ target: { value: '1.5' } });
  assert.equal(intCtrl.form.maxDeletesPerRun, 1.5);
  const bad = m.validateForm({ ...m.NUM_DEFAULTS, enabled: true, protectIds: '', protectTitles: '', protectWorkspaces: '', notifyWebhook: '', maxDeletesPerRun: intCtrl.form.maxDeletesPerRun });
  assert.ok(bad.errors.some((text) => text.includes('单轮最多删（0=只看不删） 必须是整数')));
});

test('NumberField 步进 +/- 只改目标字段，不清空其它配置', () => {
  const nf = loadNumberField();
  const ctrl = numberFieldCtrl({ intervalMinutes: 5, dryRun: true, protectIds: 'abc', runHoursStart: 1 });
  let view = nf.field(ctrl, 'intervalMinutes');
  assert.equal(view.input.props.type, 'text', '小数草稿需要文本输入承载中间态');
  view.plus.props.onClick();
  assert.deepEqual(plain(ctrl.form), { intervalMinutes: 6, dryRun: true, protectIds: 'abc', runHoursStart: 1 });
  view = nf.field(ctrl, 'intervalMinutes');
  assert.equal(view.input.props.value, '6');
  view.minus.props.onClick();
  assert.deepEqual(plain(ctrl.form), { intervalMinutes: 5, dryRun: true, protectIds: 'abc', runHoursStart: 1 });
  view = nf.field(ctrl, 'intervalMinutes');
  assert.equal(view.input.props.value, '5');
});

function createControllerHarness() {
  const model = loadPure('form-model.js', ['formFromConfig', 'validateForm', 'readPlanned']);
  const hooks = createHooks();
  const world = {
    config: {
      enabled: true, dryRun: true, idleIncludeActive: false, notifyWebhookIncludeIds: false,
      intervalMinutes: 10, trashDays: 7, maxDeletesPerRun: 5,
      protect: { ids: [], titles: [], workspaces: [] }, notifyWebhook: '',
    },
    candidates: [{ id: 'a', name: 'a', size: 1 }, { id: 'b', name: 'b', size: 2 }],
    posts: [],
    writeConfig: false,
  };
  const sandbox = {
    URL, console, React: hooks.React,
    formFromConfig: model.formFromConfig, validateForm: model.validateForm, readPlanned: model.readPlanned,
    fmtSize: (bytes) => `${bytes} B`, fmtWhen: () => '', describeReasons: () => '', formatFailureList: () => '',
    errText: (error) => String((error && error.message) || error || '未知错误'),
    httpError: (result) => `HTTP ${result.status}`,
    delay: async () => {},
    setTimeout: (fn) => { fn(); return 1; }, clearTimeout: () => {},
    getJson: async (url) => {
      if (url === '/state') return { config: { ...world.config }, home: 'C:/home', lastSummary: null, configErrors: [] };
      if (url === '/candidates?sort=age-desc') return { items: world.candidates };
      if (url === '/trash') return { items: [], totalItems: 0, totalBytes: 0 };
      if (url === '/stats') return {};
      if (url === '/history') return { history: [] };
      throw new Error('unexpected GET ' + url);
    },
    postJson: async (url, body) => {
      world.posts.push({ url, body });
      if (url === '/delete') return { httpOk: true, status: 200, data: { ok: true, deleted: 1, bytes: 5, logs: [] } };
      if (url === '/config') {
        if (world.writeConfig) world.config = { ...world.config, ...body };
        // 新后端会把已接受并归一化后的 patch 放在 saved 里；由用例按需开启。
        if (world.savedNormalize) {
          return { httpOk: true, status: 200, data: { ok: true, saved: world.savedNormalize({ ...body }) } };
        }
        // 模拟配置热重载窗口内 /state 仍返回旧配置：不立刻刷新 world.config。
        return { httpOk: true, status: 200, data: { ok: true } };
      }
      throw new Error('unexpected POST ' + url);
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    ['format.js', 'form-model.js', 'controller.js'].map((name) => read(path.join(SRC_DIR, name))).join('\n')
      + '\n;globalThis.__aac = { useCleanerController };',
    sandbox,
    { filename: 'controller-bundle.js' }
  );
  const Probe = () => sandbox.__aac.useCleanerController();
  async function flush() {
    for (let i = 0; i < 60; i += 1) await Promise.resolve();
  }
  return {
    world,
    render: () => hooks.render(Probe, {}),
    flush,
    async mount() {
      let ctrl = hooks.render(Probe, {});
      await flush();
      ctrl = hooks.render(Probe, {});
      return ctrl;
    },
  };
}

test('候选刷新保留隐藏勾选，删除成功后清理勾选', async () => {
  const h = createControllerHarness();
  let ctrl = await h.mount();
  ctrl.toggleCandidate({ id: 'a' }, true);
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.selectedIds), ['a']);

  // 普通刷新：返回列表只剩 b（a 被排序/截断隐藏），a 的勾选必须仍在。
  h.world.candidates = [{ id: 'b', name: 'b', size: 2 }];
  ctrl.refreshCands();
  await h.flush();
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.selectedIds), ['a'], '普通 refreshCands 不应丢掉列表中不可见的已选 id');

  // 动作后的 refreshAfterAction 同样保留隐藏勾选。
  h.world.candidates = [{ id: 'b', name: 'b', size: 2 }];
  ctrl.refreshStats();
  await h.flush();
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.selectedIds), ['a'], 'refreshAfterAction 不应丢掉列表中不可见的已选 id');

  // 删除成功（服务端已处理所选）后必须清空勾选，避免后续刷新永久保留已删除的 id。
  await ctrl.doDelete(['a']);
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.selectedIds), []);
  assert.deepEqual(plain(ctrl.picked), {});
  assert.ok(h.world.posts.some((post) => post.url === '/delete' && plain(post.body).ids[0] === 'a'));
});

test('POST /config 成功后立即采用已接受的归一化配置，提示文案不再等 /state 轮询', async () => {
  const h = createControllerHarness();
  let ctrl = await h.mount();
  assert.equal(ctrl.savedTrashDays, 7);
  // 只改 trashDays 7 → 0；服务端已接受，但 /state 始终返回旧配置（模拟热重载窗口/轮询失败）。
  ctrl.updateForm({ trashDays: 0 });
  ctrl = h.render();
  await ctrl.save();
  ctrl = h.render();

  assert.equal(ctrl.savedForm.trashDays, 0);
  assert.equal(ctrl.state.config.trashDays, 0, '保存成功后 state.config 应立即反映已接受配置');
  assert.equal(ctrl.savedTrashDays, 0, '提示文案读取的隔离区天数应立即更新');
  assert.equal(ctrl.dirty, false);
  assert.match(ctrl.status.text, /当前显示刚保存的值/);
  assert.equal(h.world.config.trashDays, 7, '此用例中服务端 /state 仍是旧值');

  // 之后的删除提示应使用新配置：trashDays=0 → 永久删除，而不是“已移入隔离区”。
  await ctrl.doDelete(['a']);
  ctrl = h.render();
  assert.match(ctrl.status.text, /已永久删除/);
  assert.doesNotMatch(ctrl.status.text, /已移入隔离区/);
});

test('trashDays / autoArchiveDays / protectActiveMinutes 只接受整数，小数被表单拒绝', () => {
  const m = loadPure('form-model.js', ['NUM_DEFAULTS', 'NUMBERS', 'LIMITS', 'validateForm']);
  const base = { ...m.NUM_DEFAULTS, protectIds: '', protectTitles: '', protectWorkspaces: '', notifyWebhook: '' };
  for (const key of ['trashDays', 'autoArchiveDays', 'protectActiveMinutes']) {
    assert.equal(m.LIMITS[key][2], true, `${key} 应要求整数`);
    const def = m.NUMBERS.find(([k]) => k === key);
    assert.match(def[1], /只能填整数/, `${key} 标签应说明只能填整数`);
    const frac = m.validateForm({ ...base, [key]: 0.5 });
    assert.ok(frac.errors.some((text) => text.includes('必须是整数')), `${key}=0.5 应被拒绝`);
    assert.equal(frac.patch[key], undefined, `${key}=0.5 不应进入提交 patch`);
    const okForm = m.validateForm({ ...base, [key]: 2 });
    assert.deepEqual(Array.from(okForm.errors), []);
    assert.equal(okForm.patch[key], 2);
  }
  // 其它允许小数的字段语义不变
  const grace = m.validateForm({ ...base, graceHours: 1.5, trashDays: 1 });
  assert.deepEqual(Array.from(grace.errors), []);
  assert.equal(grace.patch.graceHours, 1.5);
  assert.equal(grace.patch.trashDays, 1);
});

test('POST /config 返回 saved 时采用服务端确认值，且不因 /state 尚不匹配而误报', async () => {
  const h = createControllerHarness();
  let ctrl = await h.mount();
  assert.equal(ctrl.savedTrashDays, 7);
  // 服务端确认值为 3（规范化结果），与前端提交的 5 不同；/state 仍返回旧配置 7（热重载窗口）。
  h.world.savedNormalize = (patch) => ({ ...patch, trashDays: 3 });
  ctrl.updateForm({ trashDays: 5 });
  ctrl = h.render();
  await ctrl.save();
  ctrl = h.render();
  assert.equal(ctrl.state.config.trashDays, 3, 'state.config 应采用 saved');
  assert.equal(ctrl.savedTrashDays, 3, '危险操作提示应使用服务端确认值');
  assert.equal(ctrl.form.trashDays, 3);
  assert.equal(ctrl.savedForm.trashDays, 3);
  assert.equal(ctrl.dirty, false);
  assert.equal(ctrl.busy, null);
  assert.equal(ctrl.status.tone, 'ok');
  assert.doesNotMatch(ctrl.status.text, /暂时没有读到|稍后可重试读取|当前显示刚保存的值/);
  assert.equal(h.world.config.trashDays, 7, '此用例中服务端 /state 仍是旧值');
  assert.ok(h.world.posts.some((post) => post.url === '/config' && plain(post.body).trashDays === 5), '提交的是用户填写的值');
  // 之后的删除提示使用确认值：移入隔离区并保留 3 天
  await ctrl.doDelete(['a']);
  ctrl = h.render();
  assert.match(ctrl.status.text, /已移入隔离区/);
  assert.match(ctrl.status.text, /隔离区保留 3 天/);
});

function nodeText(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (typeof node !== 'object') return '';
  // SectionHeader 的 actions 是 prop（真实组件会把它渲染出来），测试里一并收集。
  return nodeText(node.props && node.props.children) + nodeText(node.props && node.props.actions);
}

// 渲染 views.js 的纯展示组件：React/子组件都用轻量替身，只验证产出的元素树与文案。
function loadViewsForRender() {
  const sandbox = {
    URL,
    h: (type, props, ...children) => ({ type, props: { ...props, children } }),
    React: { useState: (value) => [value, () => {}], useEffect: () => {} },
    fmtSize: (bytes) => `${Number(bytes) || 0} B`,
    fmtWhen: () => '',
    CAND_SORT_OPTIONS: [['age-desc', '最旧在前'], ['size-desc', '体积从大到小'], ['size-asc', '体积从小到大']],
    Card: 'Card', SectionHeader: 'SectionHeader', Callout: 'Callout', Button: 'Button', Icon: 'Icon',
    EmptyState: 'EmptyState', RetryCallout: 'RetryCallout',
  };
  vm.createContext(sandbox);
  vm.runInContext(
    read(path.join(SRC_DIR, 'views.js')) + '\n;globalThis.__aac = { ManualCleanupCard, OperationsCard };',
    sandbox,
    { filename: 'views-bundle.js' }
  );
  return sandbox.__aac;
}

test('手动清理候选文案：按服务端 total 显示“前 N 条 / 共 M 个候选”，旧响应不冒称总数', () => {
  const { ManualCleanupCard } = loadViewsForRender();
  const many = Array.from({ length: 100 }, (_, i) => ({ id: 's' + i, workspace: 'w', ageDays: i, size: 10 * (i + 1), archived: false }));
  const ctrl = (cands, extra) => ({
    cands, anyBusy: false, candSort: 'age-desc', savedTrashDays: 7, picked: {}, selectedIds: [],
    showAllCands: false, confirmDelete: false, busy: null, ...extra,
  });
  const truncated = nodeText(ManualCleanupCard({ ctrl: ctrl({ loading: false, error: '', data: many, total: 250 }) }));
  assert.match(truncated, /前 100 条 \/ 共 250 个候选/);
  assert.doesNotMatch(truncated, /共 100 个候选/);
  assert.match(truncated, /显示全部（已获取 100 条）/);
  assert.doesNotMatch(truncated, /共 100 条，显示全部/);

  const complete = nodeText(ManualCleanupCard({ ctrl: ctrl({ loading: false, error: '', data: many.slice(0, 40), total: 40 }) }));
  assert.match(complete, /共 40 个候选/);
  assert.doesNotMatch(complete, /前 40 条/);
  assert.match(complete, /显示全部（已获取 40 条）/);

  const legacy = nodeText(ManualCleanupCard({ ctrl: ctrl({ loading: false, error: '', data: many }) }));
  assert.match(legacy, /共 100 个候选/, '旧响应缺 total 时退回 items.length');
  assert.doesNotMatch(legacy, /前 100 条/);
});

test('保存与执行区的 status live region 常驻，仅文本随状态变化', () => {
  const { OperationsCard } = loadViewsForRender();
  const base = {
    status: null, fieldErrors: [], logs: [], details: [], busy: null, anyBusy: false, dirty: false, confirmRun: false,
    save() {}, discardChanges() {}, applyObserveMode() {}, preview() {}, onRunClick() {}, doNotifyTest() {}, resultActionLabel: () => '',
  };
  const findStatus = (tree) => findNode(tree, (node) => node.props && node.props.role === 'status' && node.props['aria-live'] === 'polite');
  const region1 = findStatus(OperationsCard({ ctrl: base }));
  assert.ok(region1, '无状态时 role=status / aria-live=polite 的节点也应存在');
  assert.equal(nodeText(region1), '');
  assert.equal(region1.props['aria-atomic'], 'true');
  const region2 = findStatus(OperationsCard({ ctrl: { ...base, status: { tone: 'ok', text: '已保存，插件会重新加载生效。' } } }));
  assert.ok(region2);
  assert.equal(region2.props.className, region1.props.className, '状态出现时沿用同一个常驻节点');
  assert.match(nodeText(region2), /已保存，插件会重新加载生效/);
  const region3 = findStatus(OperationsCard({ ctrl: { ...base, status: { tone: 'error', text: '保存失败：权限不足' } } }));
  assert.ok(region3, '错误文案也走同一个常驻 status 区域');
  assert.match(nodeText(region3), /保存失败：权限不足/);
});

test('浅色主题 warning 按钮与 placeholder 达到 AA 对比度，暗色保持原值', () => {
  const theme = read(path.join(SRC_DIR, 'theme.js'));
  assert.match(theme, /--aac-warning: light-dark\(#92400e, #fcd34d\);/);
  assert.match(theme, /--aac-warning: #fcd34d;/);
  assert.match(theme, /::placeholder \{\s*color: var\(--aac-muted\);\s*opacity: 1;/);
  const hex = (value) => [0, 2, 4].map((i) => parseInt(value.slice(1 + i, 3 + i), 16));
  const lum = (rgb) => {
    const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
  };
  const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const mix = (a, b, p) => a.map((v, i) => v * p + b[i] * (1 - p));
  const white = [255, 255, 255];
  const lightWarn = hex('#92400e');
  assert.ok(contrast(lightWarn, mix(lightWarn, white, 0.11)) >= 4.5, '浅色 warning 按钮常态需 >= 4.5:1');
  assert.ok(contrast(lightWarn, mix(lightWarn, white, 0.17)) >= 4.5, '浅色 warning 按钮 hover 需 >= 4.5:1');
  const darkWarn = hex('#fcd34d');
  assert.ok(contrast(darkWarn, mix(darkWarn, hex('#0f1822'), 0.11)) >= 4.5, '暗色 warning 按钮保持可读');
  assert.ok(contrast(hex('#56707b'), hex('#f8fbfc')) >= 4.5, '浅色 placeholder 不透明后需 >= 4.5:1');
});

test('工作区规则路径在前端也按 canonical key 对账，不再重复显示或保存冲突', async () => {
  const m = loadPure('form-model.js', ['canonicalWorkspaceKey', 'workspaceRulesFromConfig', 'validateForm', 'NUM_DEFAULTS']);
  assert.equal(m.canonicalWorkspaceKey('C:\\Work\\Demo\\'), 'c:/work/demo');
  assert.equal(m.canonicalWorkspaceKey('c:/work//demo'), 'c:/work/demo');
  assert.equal(m.canonicalWorkspaceKey('/Home/Tea/'), '/Home/Tea', 'POSIX 路径保留大小写与根路径');
  assert.equal(m.canonicalWorkspaceKey('/'), '/');
  const rules = m.workspaceRulesFromConfig({ workspaceRules: [{ path: 'C:\\Work\\Demo', never: true, graceHours: 4 }, { path: 'c:/work/demo', never: false }] });
  assert.equal(rules.length, 1, '同一 Windows 路径不同写法只能生成一条草稿');
  assert.equal(rules[0].path, 'C:\\Work\\Demo');
  const base = { ...m.NUM_DEFAULTS, protectIds: '', protectTitles: '', protectWorkspaces: '', notifyWebhook: '' };
  const dup = m.validateForm({ ...base, workspaceRules: [{ path: 'C:\\Work\\Demo', never: true }, { path: 'c:/work/demo', never: false, graceHours: 3 }] });
  assert.ok(dup.errors.some((text) => text.includes('重复的工作区')), 'canonical 重复必须在前端就拒绝');

  const h = createControllerHarness();
  h.world.config.workspaceRules = [{ path: 'C:\\Work\\Demo', never: false, graceHours: 5 }];
  let ctrl = await h.mount();
  assert.equal(ctrl.form.workspaceRules.length, 1);
  ctrl.updateWorkspaceRule('c:/work/demo/', { never: true });
  ctrl = h.render();
  assert.equal(ctrl.form.workspaceRules.length, 1, '编辑接口返回的 canonical 路径必须更新已有手写规则，而不是新建重复项');
  assert.equal(ctrl.form.workspaceRules[0].path, 'C:\\Work\\Demo', '只改字段，不覆盖用户原路径写法');
  assert.equal(ctrl.form.workspaceRules[0].never, true);
  assert.equal(ctrl.form.workspaceRules[0].graceHours, '5', '数字字段在草稿里是文本，未被本次编辑清掉');
  ctrl.removeWorkspaceRule('c:/work/demo');
  ctrl = h.render();
  assert.equal(ctrl.form.workspaceRules.length, 0, '移除同样按 canonical key 命中');
});

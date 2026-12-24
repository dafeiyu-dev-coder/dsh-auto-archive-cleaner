'use strict';

// Client state regressions for selection reconciliation, busy guards, truthful results and
// server baseline tracking. Everything is in-memory: no DSH profile, HOME or network access.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'client-src');
const read = (name) => fs.readFileSync(path.join(SRC, name), 'utf8');

// Minimal hooks runtime copied from the existing client harness pattern.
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

function makeCandidate(id, extra) {
  return { id, workspace: 'workspace-' + id, ageDays: 30, size: 1024, archived: true, ...extra };
}

// Values returned from the vm have another realm's Object prototype; compare plain host copies.
const plain = (value) => JSON.parse(JSON.stringify(value));

function createHarness(options = {}) {
  const hooks = createHooks();
  const world = {
    config: {
      enabled: true, dryRun: true, idleIncludeActive: false, notifyWebhookIncludeIds: false,
      intervalMinutes: 10, trashDays: 7, maxDeletesPerRun: 5,
      protect: { ids: [], titles: [], workspaces: [] }, notifyWebhook: '',
      ...(options.config || {}),
    },
    candidates: options.candidates || ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => makeCandidate(id)),
    candidateResponse: null, // when set: object, or function(url) returning object
    statsResponse: null,
    stateFail: false,
    posts: [],
    postHandler: null,
    gets: [],
  };
  const sandbox = {
    URL, console, React: hooks.React,
    formFromConfig: (config) => {
      const c = config && typeof config === 'object' ? config : {};
      const next = {};
      for (const key of ['enabled', 'dryRun', 'idleIncludeActive', 'notifyWebhookIncludeIds']) next[key] = c[key] === true;
      for (const key of ['intervalMinutes', 'startupDelaySeconds', 'graceHours', 'maxDeletesPerRun', 'idleDays', 'autoArchiveDays',
        'keepRecent', 'trashDays', 'maxTotalMB', 'maxTotalGB', 'minFreeGB', 'runHoursStart', 'runHoursEnd',
        'protectActiveMinutes', 'restoreProtectHours']) next[key] = typeof c[key] === 'number' && Number.isFinite(c[key]) ? c[key] : 0;
      const protect = c.protect && typeof c.protect === 'object' ? c.protect : {};
      next.protectIds = Array.isArray(protect.ids) ? protect.ids.map(String).join('\n') : '';
      next.protectTitles = Array.isArray(protect.titles) ? protect.titles.map(String).join('\n') : '';
      next.protectWorkspaces = Array.isArray(protect.workspaces) ? protect.workspaces.map(String).join('\n') : '';
      next.notifyWebhook = typeof c.notifyWebhook === 'string' ? c.notifyWebhook : '';
      return next;
    },
    validateForm: () => ({ errors: [], patch: {} }),
    readPlanned: () => ({ count: 0, bytes: 0, trashCount: 0 }),
    fmtSize: (bytes) => `${Number(bytes) || 0} B`, fmtWhen: () => '', describeReasons: () => '',
    formatFailureList: (failed) => (Array.isArray(failed) && failed.length ? '（' + failed.map((f) => f.id || f.name || f).join('；') + '）' : ''),
    errText: (error) => String((error && error.message) || error || '未知错误'),
    httpError: (result) => String((result.data && result.data.error) || `HTTP ${result.status}`),
    delay: async () => {},
    setTimeout: (fn) => { fn(); return 1; }, clearTimeout: () => {},
    getJson: async (url) => {
      world.gets.push(url);
      if (url === '/state') {
        if (world.stateFail) throw new Error('state unavailable');
        return { config: { ...world.config }, home: 'C:/fake-home', lastSummary: null, configErrors: [] };
      }
      if (url.startsWith('/candidates?sort=')) {
        if (world.candidateResponse) {
          return typeof world.candidateResponse === 'function' ? world.candidateResponse(url) : world.candidateResponse;
        }
        return {
          ok: true, items: world.candidates, total: world.candidates.length,
          allIds: world.candidates.map((item) => item.id),
        };
      }
      if (url === '/trash') return { items: [], totalItems: 0, totalBytes: 0 };
      if (url === '/stats') return world.statsResponse || {};
      if (url === '/history') return { history: [] };
      throw new Error('unexpected GET ' + url);
    },
    postJson: async (url, body) => {
      world.posts.push({ url, body });
      if (world.postHandler) return world.postHandler(url, body);
      if (url === '/delete') {
        const ids = Array.isArray(body && body.ids) ? body.ids : [];
        return { httpOk: true, status: 200, data: {
          ok: true, partial: false, deleted: ids.length, bytes: ids.length * 10, ghostsRemoved: 0,
          deletedIds: ids.slice(), ghostIds: [], skipped: 0, skippedCurrent: 0, orphan: 0, failed: [],
          pendingCleanup: 0, warnings: [], logs: [],
        } };
      }
      if (url === '/run') return { httpOk: true, status: 200, data: { ok: true, deleted: 0, bytes: 0, details: [], logs: [], reasons: {}, inGrace: 0 } };
      if (url === '/preview') return { httpOk: true, status: 200, data: { ok: true, deleted: 0, bytes: 0, details: [], logs: [], reasons: {}, inGrace: 0 } };
      if (url === '/trash-purge') return { httpOk: true, status: 200, data: { ok: true, removed: 0, bytes: 0, failed: [] } };
      throw new Error('unexpected POST ' + url);
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    ['format.js', 'form-model.js', 'controller.js'].map((name) => read(name)).join('\n')
      + '\n;globalThis.__aac = { useCleanerController };',
    sandbox, { filename: 'client-state-controller-bundle.js' }
  );
  const Probe = () => sandbox.__aac.useCleanerController();
  const harness = {
    world,
    render: () => hooks.render(Probe, {}),
    async flush() { for (let i = 0; i < 100; i += 1) await Promise.resolve(); },
    async mount() {
      let ctrl = hooks.render(Probe, {});
      await harness.flush();
      ctrl = hooks.render(Probe, {});
      return ctrl;
    },
    async select(ctrl, ids) {
      for (const id of ids) ctrl.toggleCandidate({ id }, true);
      return hooks.render(Probe, {});
    },
  };
  return harness;
}

test('候选刷新按 allIds 对账：清除幽灵/已清理项，保留第 100 条以外的有效隐藏勾选', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a', 'b', 'hidden-valid', 'ghost']);
  h.world.candidateResponse = { ok: true, items: [makeCandidate('b'), makeCandidate('a')], total: 250, allIds: ['a', 'hidden-valid'] };

  await ctrl.loadCands('age-desc', true);
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.picked), { a: true, 'hidden-valid': true }, 'allIds 是权威全量集合，不论 keepPicked 都求交');

  // keepPicked=false 也不能拿截断的 items 误删 allIds 仍确认的隐藏勾选。
  h.world.candidateResponse = { ok: true, items: [makeCandidate('a')], total: 250, allIds: ['a', 'hidden-valid'] };
  ctrl.toggleCandidate({ id: 'external-old' }, true);
  ctrl = h.render();
  await ctrl.loadCands('age-desc', false);
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.picked), { a: true, 'hidden-valid': true });
});

test('旧后端候选响应：截断时保留隐藏勾选，仅明确完整列表才裁剪', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a', 'b', 'hidden']);

  h.world.candidateResponse = { items: [makeCandidate('a')], total: 200 };
  await ctrl.loadCands('age-desc', true);
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.picked), { a: true, b: true, hidden: true }, '明确的截断旧响应不能按 items 裁剪');

  h.world.candidateResponse = { items: [makeCandidate('a')] };
  ctrl.toggleCandidate({ id: 'again' }, true);
  ctrl = h.render();
  await ctrl.loadCands('age-desc', true);
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.picked), { a: true, b: true, hidden: true, again: true }, '缺 total 的旧响应无法判断完整，保留勾选');

  h.world.candidateResponse = { items: [makeCandidate('a')], total: 1 };
  await ctrl.loadCands('age-desc', true);
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.picked), { a: true }, 'items.length === total 的完整旧列表可以安全裁剪');
});

test('动作后刷新同样按 allIds 清除外部定时清理留下的幽灵勾选', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a', 'b', 'c']);
  h.world.candidateResponse = () => ({ ok: true, items: [makeCandidate('b')], total: 2, allIds: ['b', 'c'] });
  await ctrl.refreshAfterAction();
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.picked), { b: true, c: true });
});

test('真实清理只移除 details 中 action=delete 的 id；preview 永不移除', async () => {
  const h = createHarness({ config: { trashDays: 3 } });
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a', 'b', 'c']);
  h.world.postHandler = (url) => {
    if (url !== '/run') throw new Error('unexpected POST ' + url);
    return { httpOk: true, status: 200, data: {
      ok: true, deleted: 1, bytes: 20, inGrace: 0,
      details: [
        { id: 'a', action: 'delete' }, { id: 'b', action: 'skip' }, { id: 'c', action: 'defer' },
      ],
      logs: [], reasons: { active: 6 },
    } };
  };
  await ctrl.doClean('run');
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.picked), { b: true, c: true }, 'skip/defer 仍保留');
  assert.match(ctrl.status.text, /已移入隔离区/);
  assert.equal(ctrl.status.tone, 'ok');

  ctrl = await h.select(ctrl, ['a']);
  h.world.postHandler = (url) => {
    if (url !== '/preview') throw new Error('unexpected POST ' + url);
    return { httpOk: true, status: 200, data: {
      ok: true, deleted: 0, bytes: 0, details: [{ id: 'a', action: 'delete' }], logs: [], inGrace: 0,
    } };
  };
  await ctrl.doClean('preview');
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.picked), { a: true, b: true, c: true }, 'dryRun 预览不得改动勾选');
});

test('doClean(run) 删除 0 个时使用中性文案，不冒称已移入隔离区', async () => {
  const h = createHarness({ config: { trashDays: 7 } });
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a']);
  h.world.postHandler = (url) => {
    if (url !== '/run') throw new Error('unexpected POST ' + url);
    return { httpOk: true, status: 200, data: {
      ok: true, deleted: 0, bytes: 0,
      details: [{ id: 'a', action: 'skip', reason: 'active' }],
      logs: ['没有删除任何会话'], reasons: { active: 1 }, inGrace: 0,
    } };
  };
  await ctrl.doClean('run');
  ctrl = h.render();
  assert.match(ctrl.status.text, /本次没有删除会话/);
  assert.doesNotMatch(ctrl.status.text, /已移入隔离区|已永久删除|已清理完成/);
  assert.deepEqual(plain(ctrl.picked), { a: true });
  assert.equal(ctrl.status.tone, 'info');
});

test('doClean(run) 部分完成明确说部分完成并保留警告语气', async () => {
  const h = createHarness({ config: { trashDays: 7 } });
  let ctrl = await h.mount();
  h.world.postHandler = (url) => {
    if (url !== '/run') throw new Error('unexpected POST ' + url);
    return { httpOk: true, status: 200, data: {
      ok: true, partial: true, blocked: false, deleted: 1, bytes: 20,
      details: [{ id: 'a', action: 'delete' }], logs: [], reasons: {}, inGrace: 0,
      warnings: ['还有未处理会话'], note: '本轮达到上限',
    } };
  };
  await ctrl.doClean('run');
  ctrl = h.render();
  assert.match(ctrl.status.text, /清理部分完成/);
  assert.match(ctrl.status.text, /已移入隔离区/);
  assert.match(ctrl.status.text, /其余未处理项/);
  assert.match(ctrl.status.text, /警告：还有未处理会话/);
  assert.doesNotMatch(ctrl.status.text, /已清理完成/);
  assert.equal(ctrl.status.tone, 'warn');
});

test('删除在途绝不清空勾选，忙碌时禁用勾选入口且只按服务端确认 id 对账', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a', 'b', 'c', 'd', 'e', 'f']);
  let release;
  h.world.postHandler = (url) => {
    if (url !== '/delete') throw new Error('unexpected POST ' + url);
    return new Promise((resolve) => { release = resolve; });
  };
  const pending = ctrl.doDelete(['a', 'b', 'c', 'd', 'e', 'f']);
  ctrl = h.render();
  assert.equal(ctrl.busy, 'delete');
  assert.equal(ctrl.anyBusy, true);
  assert.deepEqual(plain(ctrl.picked), { a: true, b: true, c: true, d: true, e: true, f: true }, 'await 前不得预清空');
  ctrl.toggleCandidate({ id: 'a' }, false);
  ctrl = h.render();
  assert.equal(ctrl.picked.a, true, '忙碌中的旧回调不能改勾选');
  ctrl.toggleShowAllCands();
  ctrl = h.render();
  assert.equal(ctrl.showAllCands, false, '忙碌中不可切换候选展示入口');

  release({ httpOk: true, status: 200, data: {
    ok: true, partial: true, error: '部分会话删除失败', warnings: ['注册表稍后重试'],
    deleted: 1, bytes: 20, ghostsRemoved: 1,
    deletedIds: ['a'], ghostIds: ['b'],
    skipped: 1, skippedCurrent: 1, orphan: 1,
    failed: [{ id: 'f', error: 'EACCES' }], pendingCleanup: 0,
  } });
  await pending;
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.picked), { c: true, d: true, e: true, f: true }, '只移除实际删除/幽灵清理项，失败与跳过保留');
  assert.equal(ctrl.status.tone, 'warn');
  assert.match(ctrl.status.text, /清理部分完成/);
  assert.match(ctrl.status.text, /已处理 1 个会话/);
  assert.match(ctrl.status.text, /已移入隔离区/);
  assert.match(ctrl.status.text, /未删除或未完成/);
  assert.match(ctrl.status.text, /1 个删除失败/);
  assert.match(ctrl.status.text, /警告：注册表稍后重试/);
  assert.doesNotMatch(ctrl.status.text, /已清理完成|已全部/);
});

test('手动删除只见效注册表幽灵清理时明确没有删除会话文件，不发隔离区文案', async () => {
  const h = createHarness({ config: { trashDays: 7 } });
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a', 'b']);
  h.world.postHandler = (url) => {
    if (url !== '/delete') throw new Error('unexpected POST ' + url);
    return { httpOk: true, status: 200, data: {
      ok: true, partial: false, deleted: 0, bytes: 0, ghostsRemoved: 2,
      deletedIds: [], ghostIds: ['a', 'b'], skipped: 0, skippedCurrent: 0, orphan: 0, failed: [], pendingCleanup: 0, warnings: [],
    } };
  };
  await ctrl.doDelete(['a', 'b']);
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.picked), {});
  assert.match(ctrl.status.text, /没有删除任何会话文件/);
  assert.match(ctrl.status.text, /仅清理了 2 个仅存在于注册表的幽灵条目/);
  assert.doesNotMatch(ctrl.status.text, /已移入隔离区|已永久删除|已处理 0 个/);
});

test('手动删除 0 删除时说明所有跳过原因，不声称任何文件被删除', async () => {
  const h = createHarness({ config: { trashDays: 7 } });
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a', 'b', 'c']);
  h.world.postHandler = (url) => {
    if (url !== '/delete') throw new Error('unexpected POST ' + url);
    return { httpOk: true, status: 200, data: {
      ok: true, partial: false, deleted: 0, bytes: 0, ghostsRemoved: 0,
      deletedIds: [], ghostIds: [], skipped: 1, skippedCurrent: 1, orphan: 1,
      failed: [], pendingCleanup: 0, warnings: [],
    } };
  };
  await ctrl.doDelete(['a', 'b', 'c']);
  ctrl = h.render();
  assert.match(ctrl.status.text, /没有删除会话/);
  assert.match(ctrl.status.text, /1 个最近有写入，已跳过/);
  assert.match(ctrl.status.text, /1 个当前正在使用，已跳过/);
  assert.match(ctrl.status.text, /1 个目录没有会话日志，已跳过/);
  assert.doesNotMatch(ctrl.status.text, /已移入隔离区|已永久删除/);
  assert.deepEqual(plain(ctrl.picked), { a: true, b: true, c: true }, '未确认删除的勾选保留');
});

test('trashDays=0 的手动删除成功只说永久删除，不说隔离区', async () => {
  const h = createHarness({ config: { trashDays: 0 } });
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a']);
  await ctrl.doDelete(['a']);
  ctrl = h.render();
  assert.match(ctrl.status.text, /已永久删除 1 个会话/);
  assert.match(ctrl.status.text, /空间已立即释放/);
  assert.doesNotMatch(ctrl.status.text, /隔离区/);
  assert.deepEqual(plain(ctrl.picked), {});
});

test('网络失败、409、503 与 ok:false 均保留勾选，部分响应旧后端也不误清', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a', 'b']);
  const outcomes = [
    () => { throw new Error('网络请求失败：socket closed'); },
    () => ({ httpOk: false, status: 409, data: { ok: false, error: '另一个实例正在清理，稍后再试' } }),
    () => ({ httpOk: false, status: 503, data: { ok: false, error: '服务暂不可用' } }),
    () => ({ httpOk: true, status: 200, data: { ok: false, error: '拒绝删除', deleted: 0, skipped: 0, failed: [] } }),
    () => ({ httpOk: true, status: 200, data: { ok: true, partial: true, deleted: 1, bytes: 10, skipped: 1, failed: [] } }),
  ];
  for (const outcome of outcomes) {
    h.world.postHandler = (url) => { if (url !== '/delete') throw new Error('unexpected POST ' + url); return outcome(); };
    await ctrl.doDelete(['a', 'b']);
    ctrl = h.render();
    assert.deepEqual(plain(ctrl.picked), { a: true, b: true }, '失败/部分而未有精确 id 数组时保留全部待核对勾选');
    assert.ok(ctrl.status && ctrl.status.tone === 'error' || ctrl.status.tone === 'warn');
  }
  assert.equal(h.world.posts.filter((p) => p.url === '/delete').length, outcomes.length);
  assert.equal(h.world.posts[0].body.ids.length, 2);
});

test('旧后端完整成功且无跳过/失败时仍回退清空全部勾选', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a', 'b']);
  h.world.postHandler = (url) => {
    if (url !== '/delete') throw new Error('unexpected POST ' + url);
    return { httpOk: true, status: 200, data: { ok: true, deleted: 2, bytes: 20, logs: [] } };
  };
  await ctrl.doDelete(['a', 'b']);
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.picked), {});
});

test('清空/单条永久删除 removed=0 时报告无需删除或已为空，不虚构删除', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  h.world.postHandler = (url) => {
    if (url !== '/trash-purge') throw new Error('unexpected POST ' + url);
    return { httpOk: true, status: 200, data: { ok: true, removed: 0, bytes: 0, failed: [] } };
  };
  await ctrl.doPurgeOne({ name: 'item-1', id: 'id-1', size: 50 });
  ctrl = h.render();
  assert.equal(ctrl.status.tone, 'info');
  assert.match(ctrl.status.text, /没有可删除的条目/);
  assert.match(ctrl.status.text, /本次没有永久删除任何条目/);
  assert.doesNotMatch(ctrl.status.text, /已永久删除|不可恢复/);

  await ctrl.doPurgeAll();
  ctrl = h.render();
  assert.equal(ctrl.status.tone, 'info');
  assert.match(ctrl.status.text, /隔离区已经是空的/);
  assert.match(ctrl.status.text, /没有需要永久删除的条目/);
  assert.doesNotMatch(ctrl.status.text, /已清空|永久删除 0 个|不可恢复/);
});

test('基线：脏表单经失败重试轮询与服务端配置更新后仍保留本地编辑，放弃修改回到最新服务端值', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  assert.equal(ctrl.form.intervalMinutes, 10);
  ctrl.updateForm({ intervalMinutes: 99, dryRun: false });
  ctrl = h.render();
  assert.equal(ctrl.dirty, true);

  h.world.stateFail = true;
  await ctrl.refreshAll();
  ctrl = h.render();
  assert.equal(ctrl.form.intervalMinutes, 99);
  assert.equal(ctrl.savedForm.intervalMinutes, 10, '失败响应不能改基线');
  assert.equal(ctrl.dirty, true);
  assert.ok(ctrl.state.error);

  h.world.stateFail = false;
  h.world.config = { ...h.world.config, intervalMinutes: 42, trashDays: 3 };
  await ctrl.refreshAll();
  ctrl = h.render();
  assert.equal(ctrl.form.intervalMinutes, 99, '轮询新配置不得覆盖脏表单');
  assert.equal(ctrl.form.dryRun, false);
  assert.equal(ctrl.savedForm.intervalMinutes, 42, '接受的服务端配置成为新基线');
  assert.equal(ctrl.savedForm.trashDays, 3);
  assert.equal(ctrl.state.config.intervalMinutes, 42);
  assert.equal(ctrl.dirty, true);

  ctrl.discardChanges();
  ctrl = h.render();
  assert.equal(ctrl.form.intervalMinutes, 42);
  assert.equal(ctrl.form.trashDays, 3);
  assert.equal(ctrl.dirty, false);

  ctrl.updateForm({ intervalMinutes: 77 });
  ctrl = h.render();
  h.world.config = { ...h.world.config, intervalMinutes: 55, trashDays: 4 };
  await ctrl.refreshAfterAction();
  ctrl = h.render();
  assert.equal(ctrl.form.intervalMinutes, 77, '动作刷新同样保留本地未保存修改');
  assert.equal(ctrl.savedForm.intervalMinutes, 55);
  ctrl.discardChanges();
  ctrl = h.render();
  assert.equal(ctrl.form.intervalMinutes, 55);
  assert.equal(ctrl.form.trashDays, 4);
  assert.equal(ctrl.dirty, false);

  h.world.config = { ...h.world.config, intervalMinutes: 66, trashDays: 5 };
  await ctrl.refreshAll();
  ctrl = h.render();
  assert.equal(ctrl.form.intervalMinutes, 66, '干净表单随服务端配置同步');
  assert.equal(ctrl.savedForm.intervalMinutes, 66);
  assert.equal(ctrl.dirty, false);
});

function nodeText(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (typeof node !== 'object') return '';
  return nodeText(node.props && node.props.children) + nodeText(node.props && node.props.actions);
}

function walkNodes(node, visit) {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const child of node) walkNodes(child, visit); return; }
  visit(node);
  walkNodes(node.props && node.props.children, visit);
}

function loadManualCard() {
  const sandbox = {
    URL,
    h: (type, props, ...children) => ({ type, props: { ...props, children } }),
    React: { useState: (value) => [value, () => {}], useEffect: () => {} },
    fmtSize: (bytes) => `${Number(bytes) || 0} B`, fmtWhen: () => '',
    CAND_SORT_OPTIONS: [['age-desc', '最旧在前'], ['size-desc', '体积从大到小'], ['size-asc', '体积从小到大']],
    Card: 'Card', SectionHeader: 'SectionHeader', Callout: 'Callout', Button: 'Button', Icon: 'Icon',
    EmptyState: 'EmptyState', RetryCallout: 'RetryCallout',
  };
  vm.createContext(sandbox);
  vm.runInContext(read('views.js') + '\n;globalThis.__aac = { ManualCleanupCard };', sandbox, { filename: 'client-state-views-bundle.js' });
  return sandbox.__aac.ManualCleanupCard;
}

test('候选复选框随 anyBusy 禁用；隐藏已选提示按当前实际显示列表计数', () => {
  const ManualCleanupCard = loadManualCard();
  const many = Array.from({ length: 25 }, (_, i) => makeCandidate('s' + i));
  const base = (extra) => ({
    cands: { loading: false, error: '', data: many, total: 25 },
    anyBusy: false, candSort: 'age-desc', savedTrashDays: 7, picked: {},
    selectedIds: [], showAllCands: false, confirmDelete: false, busy: null,
    ...extra,
  });
  const busyTree = ManualCleanupCard({ ctrl: base({ anyBusy: true, busy: 'delete', picked: { s0: true }, selectedIds: ['s0'] }) });
  const busyInputs = [];
  walkNodes(busyTree, (node) => { if (node.type === 'input') busyInputs.push(node); });
  assert.equal(busyInputs.length, 20);
  assert.ok(busyInputs.every((input) => input.props.disabled === true), '所有候选 checkbox 必须透传 disabled: anyBusy');

  const idleInputs = [];
  walkNodes(ManualCleanupCard({ ctrl: base({}) }), (node) => { if (node.type === 'input') idleInputs.push(node); });
  assert.ok(idleInputs.every((input) => input.props.disabled === false), '空闲时允许勾选');

  const picked = { s0: true, s21: true, 'beyond-100': true };
  const selectedIds = Object.keys(picked);
  const folded = nodeText(ManualCleanupCard({ ctrl: base({ picked, selectedIds, showAllCands: false }) }));
  assert.match(folded, /已选 3 个，其中 2 个当前未显示（已选但不在当前显示列表）/);
  assert.doesNotMatch(folded, /不在当前排序的前 100 条内/);

  const expanded = nodeText(ManualCleanupCard({ ctrl: base({ picked, selectedIds, showAllCands: true }) }));
  assert.match(expanded, /已选 3 个，其中 1 个当前未显示（已选但不在当前显示列表）/);
  assert.doesNotMatch(expanded, /不在当前排序的前 100 条内/);
});

test('清理 HTTP 200 + ok:false + partial:true 时如实展示部分完成、原因与明细，并仅清理已删除勾选', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a', 'b', 'c']);
  h.world.postHandler = (url) => {
    if (url !== '/run') throw new Error('unexpected POST ' + url);
    return { httpOk: true, status: 200, data: {
      ok: false, partial: true, blocked: false, error: '文件已处理但状态保存失败',
      deleted: 2, bytes: 2048, deletedIds: ['a', 'b'], inGrace: 1,
      scanErrors: ['C:/sessions: EACCES'],
      warnings: ['状态文件写入失败', '待补清注册表 1 个'],
      logs: ['清理 2 个会话', '状态文件写入失败'],
      reasons: { active: 1 },
      details: [
        { id: 'a', action: 'delete', workspace: 'w1', size: 1024, reason: '闲置' },
        { id: 'b', action: 'delete', workspace: 'w2', size: 1024, reason: '容量' },
      ],
    } };
  };
  h.world.gets.length = 0;
  await ctrl.doClean('run');
  ctrl = h.render();
  const text = ctrl.status.text;
  assert.equal(ctrl.status.tone, 'warn', 'deleted>0 的部分完成应是 warning，而不是失败');
  assert.match(text, /清理部分完成/);
  assert.match(text, /已移入隔离区/);
  assert.match(text, /文件已处理但状态保存失败/);
  assert.match(text, /扫描错误：C:\/sessions: EACCES/);
  assert.match(text, /警告：状态文件写入失败/);
  assert.doesNotMatch(text, /请求失败（HTTP 200）|清理失败|没有删除会话/);
  assert.deepEqual(plain(ctrl.picked), { c: true });
  assert.deepEqual(plain(ctrl.logs), ['清理 2 个会话', '状态文件写入失败']);
  assert.equal(ctrl.details.length, 2);
  assert.deepEqual(plain(ctrl.reasons), { active: 1 });
  assert.equal(ctrl.resultMeta.preview, false);
  assert.ok(h.world.gets.includes('/state'), '业务部分完成后必须刷新摘要');
  assert.ok(h.world.gets.some((url) => url.startsWith('/candidates?sort=')), '业务部分完成后必须刷新候选');
});

test('清理被安全阻止（HTTP 200 ok:false blocked:true）展示原因和扫描错误，不误报请求失败且保留勾选', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a', 'b', 'c']);
  h.world.postHandler = (url) => {
    if (url !== '/run') throw new Error('unexpected POST ' + url);
    return { httpOk: true, status: 200, data: {
      ok: false, blocked: true, partial: false, complete: false, deleted: 0, bytes: 0,
      error: '会话目录扫描不完整，读取失败', note: '等待目录恢复',
      scanErrors: ['C:/sessions/root: EACCES', { path: 'C:/sessions/b', error: 'EBUSY' }, { path: 'C:/sessions/c', message: '超时' }, '第四项'],
      warnings: ['保留上一份快照'], logs: ['扫描中止'], reasons: { active: 1 }, details: [], inGrace: 0,
    } };
  };
  h.world.gets.length = 0;
  await ctrl.doClean('run');
  ctrl = h.render();
  const text = ctrl.status.text;
  assert.equal(ctrl.status.tone, 'error');
  assert.match(text, /清理已阻止/);
  assert.match(text, /会话目录扫描不完整，读取失败/);
  assert.match(text, /等待目录恢复/);
  assert.match(text, /扫描错误：C:\/sessions\/root: EACCES；C:\/sessions\/b：EBUSY；C:\/sessions\/c：超时；等 4 项/);
  assert.match(text, /保留上一份快照/);
  assert.doesNotMatch(text, /请求失败（HTTP 200）|清理失败|没有满足清理条件/);
  assert.deepEqual(plain(ctrl.picked), { a: true, b: true, c: true });
  assert.deepEqual(plain(ctrl.logs), ['扫描中止']);
  assert.equal(ctrl.details.length, 0);
  assert.deepEqual(plain(ctrl.reasons), { active: 1 });
  assert.ok(h.world.gets.includes('/state'));
});

test('预览被阻止时显示原因与扫描摘要，不把阻止说成“没有计划”或网络失败', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  h.world.postHandler = (url) => {
    if (url !== '/preview') throw new Error('unexpected POST ' + url);
    return { httpOk: true, status: 200, data: {
      ok: false, blocked: true, complete: false, scanErrors: ['EACCES: C:/sessions'], error: '会话列表读取失败，已阻止预览',
      warnings: ['快照未更新'], logs: ['已中止'], details: [], reasons: {}, inGrace: 0,
    } };
  };
  await ctrl.doClean('preview');
  ctrl = h.render();
  const text = ctrl.status.text;
  assert.equal(ctrl.status.tone, 'error');
  assert.match(text, /预览已阻止/);
  assert.match(text, /会话列表读取失败，已阻止预览/);
  assert.match(text, /扫描错误：EACCES: C:\/sessions/);
  assert.match(text, /快照未更新/);
  assert.doesNotMatch(text, /请求失败|没有计划清理|本轮没有删除/);
  assert.deepEqual(plain(ctrl.logs), ['已中止']);
  assert.equal(ctrl.resultMeta.preview, true);
  assert.equal(ctrl.resultMeta.trashDays, 7);
});

test('清理 HTTP 200 + ok:false 但 deleted=0 且有警告时展示错误/警告/日志，不冒称请求失败', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  h.world.postHandler = (url) => {
    if (url !== '/run') throw new Error('unexpected POST ' + url);
    return { httpOk: true, status: 200, data: {
      ok: false, partial: false, blocked: false, deleted: 0, bytes: 0,
      error: '自动归档阶段有警告', warnings: ['自动归档失败 1 个', '无法写入待补清'], logs: [], reasons: {}, details: [], inGrace: 0,
    } };
  };
  h.world.gets.length = 0;
  await ctrl.doClean('run');
  ctrl = h.render();
  const text = ctrl.status.text;
  assert.equal(ctrl.status.tone, 'error');
  assert.match(text, /本次没有删除会话/);
  assert.match(text, /自动归档阶段有警告/);
  assert.match(text, /警告：自动归档失败 1 个；无法写入待补清/);
  assert.doesNotMatch(text, /请求失败（HTTP 200）|清理失败/);
  assert.ok(h.world.gets.includes('/state'));
});

test('清理纯 HTTP 失败保留上一轮日志/明细/原因/结果元数据与勾选，也不触发刷新', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a']);
  h.world.postHandler = (url) => {
    if (url !== '/preview') throw new Error('unexpected POST ' + url);
    return { httpOk: true, status: 200, data: {
      ok: true, deleted: 0, bytes: 0, inGrace: 3, reasons: { active: 2 }, warnings: [],
      logs: ['旧日志'], details: [{ id: 'old', action: 'defer', reason: '旧明细' }],
    } };
  };
  await ctrl.doClean('preview');
  ctrl = h.render();
  assert.equal(ctrl.resultMeta.preview, true);
  h.world.postHandler = (url) => {
    if (url !== '/run') throw new Error('unexpected POST ' + url);
    return { httpOk: false, status: 503, data: { ok: false, error: '服务暂不可用' } };
  };
  h.world.gets.length = 0;
  await ctrl.doClean('run');
  ctrl = h.render();
  assert.equal(ctrl.status.tone, 'error');
  assert.match(ctrl.status.text, /清理失败：服务暂不可用/);
  assert.deepEqual(plain(ctrl.logs), ['旧日志']);
  assert.equal(ctrl.details.length, 1);
  assert.equal(ctrl.details[0].id, 'old');
  assert.deepEqual(plain(ctrl.reasons), { active: 2 });
  assert.equal(ctrl.resultMeta.preview, true);
  assert.equal(ctrl.resultMeta.trashDays, 7);
  assert.deepEqual(plain(ctrl.picked), { a: true });
  assert.equal(h.world.gets.length, 0, '纯失败不应刷新并冲掉旧结果');
});

test('候选业务失败保留旧列表/总数/勾选/排序，展示 error 与 scanErrors 摘要；成功后恢复', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  ctrl = await h.select(ctrl, ['a', 'c']);
  ctrl.changeCandSort('size-desc');
  await h.flush();
  ctrl = h.render();
  assert.equal(ctrl.candSort, 'size-desc');
  const oldData = plain(ctrl.cands.data);
  const oldTotal = ctrl.cands.total;

  h.world.candidateResponse = {
    ok: false, blocked: true, complete: false, items: undefined,
    error: '会话目录扫描不完整，读取失败，已保留现有列表',
    scanErrors: ['C:/a: EACCES', { path: 'C:/b', error: 'EBUSY' }, { path: 'C:/c', message: '超时' }, '第四项', '第五项'],
  };
  await ctrl.loadCands('size-asc', true);
  ctrl = h.render();
  assert.deepEqual(plain(ctrl.cands.data), oldData);
  assert.equal(ctrl.cands.total, oldTotal);
  assert.equal(ctrl.candSort, 'size-desc', '失败请求不能切换排序高亮');
  assert.deepEqual(plain(ctrl.picked), { a: true, c: true });
  assert.equal(ctrl.cands.loading, false);
  assert.match(ctrl.cands.error, /会话目录扫描不完整，读取失败，已保留现有列表/);
  assert.match(ctrl.cands.error, /扫描错误：C:\/a: EACCES；C:\/b：EBUSY；C:\/c：超时；等 5 项/);
  assert.equal(ctrl.cands.scanErrors.length, 5);

  h.world.candidateResponse = { ok: true, items: [makeCandidate('a')], total: 1, allIds: ['a'] };
  await ctrl.loadCands('size-asc', true);
  ctrl = h.render();
  assert.equal(ctrl.cands.error, '');
  assert.deepEqual(plain(ctrl.cands.scanErrors), []);
  assert.deepEqual(plain(ctrl.cands.data).map((item) => item.id), ['a']);
  assert.equal(ctrl.cands.total, 1);
  assert.equal(ctrl.candSort, 'size-asc');
  assert.deepEqual(plain(ctrl.picked), { a: true });
});

test('概况业务失败保留旧统计并显示 error 与 scanErrors 摘要；成功后替换并清空诊断', async () => {
  const h = createHarness();
  let ctrl = await h.mount();
  h.world.statsResponse = { ok: true, sessions: 2, archived: 1, totalBytes: 100, trashItems: 0, trashBytes: 0 };
  await ctrl.loadStats();
  ctrl = h.render();
  assert.equal(ctrl.stats.data.sessions, 2);

  h.world.statsResponse = {
    ok: false, blocked: true, complete: false,
    error: '会话目录扫描不完整，读取失败',
    scanErrors: ['C:/sessions: EACCES', { path: 'C:/sessions/two', error: 'EBUSY' }, '第三项', '第四项'],
  };
  await ctrl.loadStats();
  ctrl = h.render();
  assert.equal(ctrl.stats.loading, false);
  assert.equal(ctrl.stats.data.sessions, 2, '业务失败不得用缺失数据覆盖或清空旧统计');
  assert.equal(ctrl.stats.data.totalBytes, 100);
  assert.match(ctrl.stats.error, /会话目录扫描不完整，读取失败/);
  assert.match(ctrl.stats.error, /扫描错误：C:\/sessions: EACCES；C:\/sessions\/two：EBUSY；第三项；等 4 项/);
  assert.equal(ctrl.stats.scanErrors.length, 4);

  h.world.statsResponse = { ok: true, sessions: 5, archived: 4, totalBytes: 500, trashItems: 1, trashBytes: 50 };
  await ctrl.loadStats();
  ctrl = h.render();
  assert.equal(ctrl.stats.data.sessions, 5);
  assert.equal(ctrl.stats.error, '');
  assert.deepEqual(plain(ctrl.stats.scanErrors), []);
});

test('getJson 只对 /stats 与 /candidates 放行 HTTP 200 带 scanErrors 的 ok:false 业务失败体', async () => {
  let payload = {
    ok: false, blocked: true, complete: false, scanErrors: ['EACCES'], error: '会话目录扫描不完整，读取失败',
  };
  let status = 200;
  const sandbox = { URL, console, fetch: async () => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) }) };
  vm.createContext(sandbox);
  vm.runInContext(read('format.js') + '\n' + read('api.js') + '\n;globalThis.__aac = { getJson };', sandbox, { filename: 'api-bundle.js' });
  const getJson = sandbox.__aac.getJson;
  const stats = await getJson('/stats');
  assert.equal(stats.ok, false);
  assert.deepEqual(plain(stats.scanErrors), ['EACCES']);
  const cands = await getJson('/candidates?sort=age-desc');
  assert.equal(cands.ok, false);
  await assert.rejects(getJson('/trash'), /会话目录扫描不完整，读取失败/, '其他 GET 仍须拒绝业务失败体');
  payload = { ok: false, error: '拒绝读取' };
  await assert.rejects(getJson('/candidates?sort=age-desc'), /拒绝读取/, '缺少 scanErrors 的 ok:false 仍按失败抛出');
  payload = { ok: false, scanErrors: ['EACCES'], error: '服务暂不可用' };
  status = 503;
  await assert.rejects(getJson('/stats'), /服务暂不可用/, 'HTTP 失败不能当业务失败放行');
});

test('清理结果文案按 toTrash 与 kind 区分移入隔离区/永久删除/中性旧记录，并用于结果卡与历史', () => {
  const sandbox = {
    URL,
    h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    React: { useState: (value) => [value, () => {}], useEffect: () => {}, useRef: (value) => ({ current: value }) },
    fmtSize: (bytes) => `${Number(bytes) || 0} B, fake`, fmtWhen: () => '2026-01-01 10:00',
    reasonEntries: () => [], describeReasons: () => '',
    CAND_SORT_OPTIONS: [],
    Card: 'Card', SectionHeader: 'SectionHeader', Callout: 'Callout', Button: 'Button', Icon: 'Icon',
    EmptyState: 'EmptyState', RetryCallout: 'RetryCallout', StatBlock: 'StatBlock', Tag: 'Tag',
  };
  vm.createContext(sandbox);
  vm.runInContext(read('views.js') + '\n;globalThis.__aac = { describeCleanOutcome, ResultCard, HistoryCard };', sandbox, { filename: 'client-state-outcome-views.js' });
  const { describeCleanOutcome, ResultCard, HistoryCard } = sandbox.__aac;
  // fmtSize stub's comma suffix isolates phrase shape from real unit formatting.
  const at = 1767225600000;
  assert.equal(describeCleanOutcome({ kind: 'auto', toTrash: true, deleted: 5, bytes: 1024 }), '移入隔离区 5 个 · 占用 1024 B, fake');
  assert.equal(describeCleanOutcome({ kind: 'manual', toTrash: true, deleted: 5, bytes: 1024 }), '移入隔离区 5 个 · 占用 1024 B, fake');
  assert.equal(describeCleanOutcome({ kind: 'auto', toTrash: false, deleted: 5, bytes: 1024 }), '已删除 5 个 · 释放 1024 B, fake');
  assert.equal(describeCleanOutcome({ kind: 'manual', toTrash: false, deleted: 5, bytes: 1024 }), '已永久删除 5 个 · 释放 1024 B, fake');
  assert.equal(describeCleanOutcome({ kind: 'auto', deleted: 5, bytes: 1024 }), '处理 5 个 · 涉及空间 1024 B, fake');
  assert.equal(describeCleanOutcome({ kind: 'manual', deleted: 5, bytes: 1024 }), '处理 5 个 · 涉及空间 1024 B, fake');

  const resultText = nodeText(ResultCard({ ctrl: { summary: { at, kind: 'auto', toTrash: true, deleted: 2, bytes: 1024, inGrace: 1, reasons: {} } } }));
  assert.match(resultText, /移入隔离区 2 个 · 占用 1024 B, fake/);
  assert.doesNotMatch(resultText, /已删除|删 2 个|涉及空间/);

  const history = [
    { at: at + 1, kind: 'auto', toTrash: true, deleted: 1, bytes: 1024 },
    { at: at + 2, kind: 'manual', toTrash: true, deleted: 2, bytes: 1024 },
    { at: at + 3, kind: 'auto', toTrash: false, deleted: 3, bytes: 1024 },
    { at: at + 4, kind: 'manual', toTrash: false, deleted: 4, bytes: 1024 },
    { at: at + 5, kind: 'manual', deleted: 5, bytes: 1024 },
  ];
  const historyText = nodeText(HistoryCard({ ctrl: { history: { data: history, loading: false, error: '' }, anyBusy: false, dismissConfirm: () => {} } }));
  assert.match(historyText, /移入隔离区 1 个 · 占用 1024 B, fake/);
  assert.match(historyText, /移入隔离区 2 个 · 占用 1024 B, fake/);
  assert.match(historyText, /已删除 3 个 · 释放 1024 B, fake/);
  assert.match(historyText, /已永久删除 4 个 · 释放 1024 B, fake/);
  assert.match(historyText, /处理 5 个 · 涉及空间 1024 B, fake/);
  assert.doesNotMatch(historyText, / · 删 \d+ 个 · /, '不得再用手动历史的旧“删 N 个”模板');
});

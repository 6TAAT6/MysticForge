const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const source = fs.readFileSync(process.env.SMART_TASK_SOURCE || path.join(__dirname, '../static/js/smart-canvas.js'), 'utf8');
function functionsFrom(names) {
  return names.map(name => {
    const start = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
    if (!start) return '';
    const rest = source.slice(start.index);
    const end = /^\}/m.exec(rest);
    assert.ok(end, `没有找到函数结束：${name}`);
    return rest.slice(0, end.index + 1);
  }).join('\n');
}
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
function response(status, data) {
  return { ok: status >= 200 && status < 300, status,
    async json() { if (data instanceof Error) throw data; return data; },
    async text() { return typeof data === 'string' ? data : JSON.stringify(data); } };
}
function harness(fetch) {
  const node = { id: 'node-a', pending: 1, pendingTasks: [{ taskId: 'task-a', kind: 'image' }], images: [] };
  const requests = [], notices = [], logs = [];
  const ctx = {
    node, nodes: [node], requests, notices, logs, settings: {}, activeSmartTaskPolls: new Map(),
    SMART_REFERENCE_IMAGE_MAX: 20, MEDIA_NODE_DEFAULT_SCALE: 1, MEDIA_GROUP_PREVIOUS_DEFAULT_SCALE: 1, MEDIA_GROUP_DEFAULT_SCALE: .5,
    JIMENG_POLL_MAX: 1440, JIMENG_POLL_INTERVAL: 60000,
    tr: v => v, nowMs: () => 1000, sizeForRun: () => '2048x1152', imageRefsOnly: v => v,
    setTimeout: cb => { queueMicrotask(cb); return 1; }, sleep: async () => {},
    async fetch(url, options) { requests.push({ url, options }); return fetch(url, options, requests.length); },
    cleanHistoryImages: v => v, stripImageGenerationMeta: v => v, copyMediaSizeFields: (_item, result) => result,
    mediaNodeDefaultScale: () => 1, render() {}, scheduleSave() {},
    toast: text => notices.push(text), addSmartGenerationLog: entry => logs.push(entry),
    startJimengPoll() {},
    smartResponseErrorMessage: async (r, fallback) => (await r.text()) || fallback,
    JimengPendingSignal: class extends Error { constructor(info) { super(info.message); Object.assign(this, info, { jimengPending: true }); } },
    ImageTaskRecoverSignal: class extends Error { constructor(info) { super(info.message); Object.assign(this, info, { imageTaskRecover: true }); } },
  };
  vm.createContext(ctx);
  vm.runInContext(functionsFrom([
    'smartPendingTasks', 'smartRecoverableImageTask', 'extractUpstreamTaskId', 'providerIdForSmartTask',
    'smartTaskQueryError', 'readSmartCanvasTask', 'registerSmartImageTask', 'smartBatchFailureMessage',
    'runApiGeneration', 'pollSmartCanvasTask', 'finalizeSmartPendingTask', 'resumeSmartPendingNode',
    'fetchImageTaskQuery', 'querySmartImageTaskNow', 'waitSmartComfyTaskResult', 'settleSmartGeneratedTasks',
    'generateUrlsForCurrentSettings', 'runModelscopeGeneration', 'resultMediaUrls', 'runGeneration',
    'pollSmartPendingTask', 'fetchJimengQuery', 'setNodeJimengPending', 'startSmartTaskQuery', 'waitSmartTaskQueries', 'runLoopRoundIntoSlot',
    'smartNodeInFlight', 'smartNodeHasDisplayResult', 'smartNodeHasCompletedResult',
  ]), ctx);
  return ctx;
}

for (const [name, first] of [
  ['网络中断', () => { throw new TypeError('合成网络断开'); }],
  ['HTTP 408', () => response(408, '稍后查询')], ['HTTP 429', () => response(429, '稍后查询')],
  ['HTTP 503', () => response(503, '稍后查询')],
  ['无效 JSON', () => response(200, new SyntaxError('合成无效 JSON'))],
  ['无效成功结果', () => response(200, { status: 'succeeded', result: null })],
]) {
  test(`Smart 已受理任务遇到${name}后自动GET恢复，保留结果且不重发生成`, async () => {
    const h = harness((_url, _options, index) => index === 1 ? first() : response(200, { status: 'succeeded', result: { images: ['/output/a.png'] } }));
    await h.resumeSmartPendingNode(h.node);
    assert.equal(h.node.images[0]?.url, '/output/a.png');
    assert.equal(h.node.pendingTasks, undefined);
    assert.equal(h.requests.length, 2);
    assert.ok(h.requests.every(r => !r.options?.method || r.options.method === 'GET'));
  });
}
for (const [name, reply] of [
  ['HTTP 404', response(404, '任务不存在')],
  ['真实终态失败', response(200, { status: 'failed', error: '合成执行失败' })],
]) {
  test(`Smart ${name}清理终态任务并保留失败提示`, async () => {
    const h = harness(() => reply);
    await assert.rejects(h.resumeSmartPendingNode(h.node));
    assert.equal(h.node.pendingTasks, undefined);
    assert.equal(h.node.pending, 0);
    assert.equal(h.requests.length, 1);
    assert.ok(h.notices.length > 0);
  });
}
test('Smart 登录失效暂停查询但保留本地任务ID，已有查询按钮使用GET恢复', async () => {
  let expired = true;
  const h = harness(() => expired ? response(401, '登录已失效') : response(200, { status: 'succeeded', result: { images: ['/output/a.png'] } }));
  await h.resumeSmartPendingNode(h.node);
  assert.equal(h.node.pendingTasks[0].taskId, 'task-a');
  assert.equal(h.smartRecoverableImageTask(h.node)?.taskId, 'task-a');
  expired = false;
  await h.querySmartImageTaskNow('node-a', 'task-a');
  assert.equal(h.node.images[0]?.url, '/output/a.png');
  assert.ok(h.requests.every(r => r.url.includes('/api/canvas-image-tasks/')));
});
test('Smart 查询期限耗尽保留待恢复任务，重复恢复不会重复追加成功图片', async () => {
  let ready = false;
  const h = harness(() => response(200, ready ? { status: 'succeeded', result: { images: ['/output/a.png'] } } : { status: 'running' }));
  await h.resumeSmartPendingNode(h.node);
  assert.equal(h.node.pendingTasks[0].taskId, 'task-a');
  assert.equal(h.node.images.length, 0);
  ready = true;
  await Promise.all([h.resumeSmartPendingNode(h.node), h.resumeSmartPendingNode(h.node)]);
  assert.equal(h.node.images.length, 1);
  assert.equal(h.node.pending, 0);
});
test('Smart 批量部分POST失败时立即登记已受理ID，并等待其他提交逐项结算', async () => {
  const late = deferred(), accepted = [];
  const h = harness((_url, _options, index) => index === 1 ? response(200, { task_id: 'accepted-a' }) : index === 2 ? response(502, '合成提交失败') : late.promise);
  const pending = h.runApiGeneration('合成提示词', [], { provider_id: 'synthetic', model: 'image-test', count: 3 }, task => accepted.push(task.taskId));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(accepted, ['accepted-a']);
  late.resolve(response(200, { task_id: 'accepted-c' }));
  const result = await pending;
  assert.deepEqual(Array.from(result.taskIds), ['accepted-a', 'accepted-c']);
  assert.equal(result.failed_count, 1);
  assert.equal(result.count, 3);
  assert.equal(result.errors[0].index, 1);
  assert.equal(h.requests.length, 3);
  assert.ok(h.requests.every(r => JSON.parse(r.options.body).n === 1));
});
test('Smart 全部POST失败保持失败且不自动补发任何提交', async () => {
  const h = harness(() => response(502, '合成提交失败'));
  await assert.rejects(h.runApiGeneration('合成提示词', [], { provider_id: 'synthetic', model: 'image-test', count: 2 }));
  assert.equal(h.requests.length, 2);
});
test('Smart 后端批次部分成功同时保留图片和失败日志提示', async () => {
  const h = harness(() => response(200, { status: 'succeeded', result: { images: ['/output/a.png'], partial_failure: true, failed_count: 1, errors: [{ index: 1, status_code: 502, message: '合成子任务失败' }] } }));
  await h.resumeSmartPendingNode(h.node, { run: { prompt: '合成提示词' }, runLogStart: 1 });
  assert.equal(h.node.images[0]?.url, '/output/a.png');
  assert.ok(h.notices.some(text => text.includes('失败')));
  assert.ok(h.logs.some(entry => entry.error?.includes('失败')));
});
test('Smart Comfy 已受理查询临时失败后自动恢复，终态执行错误不被部分输出掩盖', async () => {
  const h = harness((_url, _options, index) => index === 1 ? response(503, '稍后查询') : response(200, { status: 'failed', error: '合成 OOM', result: { images: ['/output/partial.png'] } }));
  await assert.rejects(h.waitSmartComfyTaskResult('comfy-a'), /合成 OOM/);
  assert.equal(h.requests.length, 2);
});
test('Smart 链路批次一项查询失败时仍返回其他成功项，并在提交响应到达时持久登记ID', async () => {
  let posted = 0;
  const late = deferred();
  const h = harness((url, options) => {
    if (options?.method === 'POST') {
      posted += 1;
      return posted === 1 ? response(200, { task_id: 'accepted-a' }) : late.promise;
    }
    return response(200, url.endsWith('accepted-a') ? { status: 'succeeded', result: { images: ['/output/a.png'] } } : { status: 'failed', error: '合成执行失败' });
  });
  h.node.pendingTasks = []; h.node.pending = 2;
  h.isApiLikeEngine = engine => engine === 'api';
  h.mediaKindForUrls = () => 'image';
  const pending = h.generateUrlsForCurrentSettings(h.node, '合成提示词', [], { engine: 'api', provider_id: 'synthetic', model: 'image-test', count: 2 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.node.pendingTasks[0]?.taskId, 'accepted-a');
  assert.ok(h.requests.some(request => !request.options?.method), '其他 POST 未返回时已受理项必须开始 GET');
  assert.equal(h.node.pendingTasks[0]?.completedResult?.images?.[0], '/output/a.png');
  late.resolve(response(200, { task_id: 'accepted-b' }));
  const result = await pending;
  assert.equal(result.urls[0], '/output/a.png');
  assert.equal(h.smartPendingTasks(h.node).length, 0);
  assert.ok(h.notices.some(text => text.includes('失败')));
  assert.equal(posted, 2);
});
test('Smart ModelScope 批次部分失败保留已生成图片，不重发POST', async () => {
  const h = harness((_url, _options, index) => index === 1 ? response(200, { url: '/output/ms.png' }) : response(502, '合成失败'));
  h.MS_GEN_MODELS = { zimage: { endpoint: '/generate' } };
  h.apiImageSize = () => '1024x1024';
  h.parseSizeValue = () => ({ width: 1024, height: 1024 });
  const result = await h.runModelscopeGeneration('合成提示词', [], { count: 2 });
  assert.deepEqual(Array.from(result), ['/output/ms.png']);
  assert.ok(h.notices.some(text => text.includes('失败')));
  assert.equal(h.requests.length, 2);
});
test('Smart 原生成入口批次部分提交失败后保留两个成品，清空占位且保留失败日志', async () => {
  const late = deferred(); let posts = 0;
  const h = harness((url, options) => {
    if (options?.method === 'POST') {
      posts += 1;
      return posts === 1 ? response(200, { task_id: 'a' }) : posts === 2 ? response(502, '合成提交失败') : late.promise;
    }
    return response(200, { status: 'succeeded', result: { images: [`/output/${url.split('/').pop()}.png`] } });
  });
  Object.assign(h, {
    settings: { engine: 'api', provider_id: 'synthetic', model: 'image-test', count: 3 }, smartLoopContext: null,
    selectedNode: () => h.node, buildPromptRequest: () => ({ prompt: '合成提示词', displayPrompt: '合成提示词', refs: [] }),
    smartNodeInFlight: () => false, cloneSmartSettings: v => ({ ...v }), smartSettingsForNode: () => ({}),
    smartRunNeedsPrompt: () => true, isApiLikeEngine: engine => engine === 'api',
    snapshotRunMeta: () => ({}), smartRunSnapshot: () => ({ prompt: '合成提示词' }), rememberRecentSmartSettings() {},
    isSmartGroupNode: () => false, isSmartImageNode: () => true, smartImageUsesWorkflowInput: () => false,
    pushUndo() {}, pendingBoxSize: () => ({ w: 100, h: 100 }), attachRunMeta() {}, coolNodeRunningState() {},
    syncRunButtonState() {}, saveCanvas: async () => {}, clearPromptInput() {},
  });
  h.node.pendingTasks = []; h.node.pending = 0;
  const pending = h.runGeneration();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.node.images[0]?.url, '/output/a.png', '其他 POST 未返回时已受理项必须已经展示');
  assert.equal(h.node.pendingTasks, undefined);
  late.resolve(response(200, { task_id: 'c' }));
  await pending;
  assert.deepEqual(Array.from(h.node.images, item => item.url), ['/output/a.png', '/output/c.png']);
  assert.equal(h.node.pending, 0);
  assert.equal(h.node.pendingTasks, undefined);
  assert.ok(h.logs.some(entry => entry.error?.includes('失败')));
  assert.equal(posts, 3);
});
test('Smart 批次两个即梦排队任务按各自submitId续查，不清除兄弟任务或覆盖结果', async () => {
  const h = harness((url, options) => {
    if (url === '/api/jimeng/query-media') {
      const data = JSON.parse(options.body);
      return response(200, { status: 'succeeded', urls: [`/output/${data.submit_id}.png`] });
    }
    return response(200, { status: 'jimeng_pending', submit_id: url.endsWith('task-a') ? 'submit-a' : 'submit-b', kind: 'image', queue_info: {}, message: '合成排队' });
  });
  h.node.pending = 2;
  h.node.pendingTasks.push({ taskId: 'task-b', kind: 'image' });
  await h.resumeSmartPendingNode(h.node);
  assert.deepEqual(Array.from(h.node.images, item => item.url).sort(), ['/output/submit-a.png', '/output/submit-b.png']);
  assert.equal(h.node.pendingTasks, undefined);
  assert.equal(h.requests.filter(r => r.options?.method === 'POST').length, 2);
  assert.ok(h.requests.filter(r => r.options?.method === 'POST').every(r => r.url === '/api/jimeng/query-media'));
});
test('Smart 一项真实失败且另一项暂停查询时，保留可恢复项而非让上层删除整个输出节点', async () => {
  const h = harness(url => url.endsWith('task-a') ? response(404, '任务不存在') : response(401, '登录失效'));
  h.node.pending = 2;
  h.node.pendingTasks.push({ taskId: 'task-b', kind: 'image' });
  await h.resumeSmartPendingNode(h.node);
  assert.deepEqual(Array.from(h.node.pendingTasks, task => task.taskId), ['task-b']);
  assert.equal(h.node.pending, 1);
});
test('Smart 刷新恢复已登记部分提交后，以实际任务数结算而不留下旧批次数量占位', async () => {
  const h = harness(() => response(200, { status: 'succeeded', result: { images: ['/output/a.png'] } }));
  h.node.pending = 3;
  await h.resumeSmartPendingNode(h.node);
  assert.equal(h.node.pending, 0);
  assert.equal(h.node.pendingTasks, undefined);
  assert.equal(h.node.images.length, 1);
});
test('Smart 重复恢复部分成功任务时，图片和失败日志均只结算一次', async () => {
  const h = harness(() => response(200, { status: 'succeeded', result: { images: ['/output/a.png'], partial_failure: true, failed_count: 1, errors: [{ index: 1, message: '合成失败' }] } }));
  await Promise.all([h.resumeSmartPendingNode(h.node, { run: {} }), h.resumeSmartPendingNode(h.node, { run: {} })]);
  assert.equal(h.node.images.length, 1);
  assert.equal(h.logs.length, 1);
  assert.equal(h.notices.length, 1);
});
test('Smart 循环输出槽迟到POST不阻止先完成的图片展示，也不把新图错误归档', async () => {
  const late = deferred(); let posts = 0;
  const history = { images: [] };
  const h = harness((url, options) => {
    if (options?.method === 'POST') {
      posts += 1;
      return posts === 1 ? response(200, { task_id: 'a' }) : late.promise;
    }
    return response(200, { status: 'succeeded', result: { images: [`/output/${url.split('/').pop()}.png`] } });
  });
  Object.assign(h, {
    settings: { engine: 'api', provider_id: 'synthetic', model: 'image-test', count: 2 },
    liveSmartNode: node => node, cloneSmartSettings: value => ({ ...value }), smartLoopRoundSettings: value => value,
    smartSettingsForNode: () => ({}), outputImagesForNode: () => [],
    buildPromptRequestForNode: () => ({ prompt: '合成提示词', displayPrompt: '合成提示词', refs: [] }),
    smartRunNeedsPrompt: () => true, isApiLikeEngine: engine => engine === 'api', smartRunSnapshot: () => ({}),
    smartCascadePathForCtx: () => null, ensureHistoryGroupForNode: () => history, saveCanvas: async () => {},
    attachRunMeta() {}, markSmartNodeComplete() {}, clearSourceBusyStateIfDownstreamDone() {},
    rememberRoundOutputs: (_ctx, _node, additions) => additions,
  });
  h.node.pendingTasks = []; h.node.images = [{ url: '/output/old.png' }];
  const pending = h.runLoopRoundIntoSlot({ id: 'loop' }, { id: 'root' }, h.node, 0, {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.node.images[0]?.url, '/output/a.png');
  assert.deepEqual(Array.from(history.images, item => item.url), ['/output/old.png']);
  late.resolve(response(200, { task_id: 'b' }));
  await pending;
  assert.deepEqual(Array.from(h.node.images, item => item.url), ['/output/a.png', '/output/b.png']);
  assert.deepEqual(Array.from(history.images, item => item.url), ['/output/old.png']);
  assert.equal(h.requests.filter(request => !request.options?.method).length, 2);
});
test('Smart 链路已提前取回结果后刷新，可直接恢复缓存结果而不再发生成或查询', async () => {
  const h = harness(() => { throw new Error('不得请求网络'); });
  h.node.pendingTasks[0].completedResult = { images: ['/output/cached.png'] };
  await h.resumeSmartPendingNode(h.node);
  assert.equal(h.node.images[0]?.url, '/output/cached.png');
  assert.equal(h.requests.length, 0);
});
test('Smart 首项提前完成后登记迟到任务，恢复进行中状态并保留原开始时间', () => {
  const h = harness(() => { throw new Error('本用例无需网络'); });
  h.node.runStartedAt = 100;
  h.finalizeSmartPendingTask(h.node, 'task-a', ['/output/a.png']);
  assert.equal(h.smartNodeHasCompletedResult(h.node), true);
  h.registerSmartImageTask(h.node, { taskId: 'late-accepted', kind: 'image' });
  assert.equal(h.smartNodeInFlight(h.node), true);
  assert.equal(h.smartNodeHasCompletedResult(h.node), false);
  assert.equal(h.node.runFinishedAt, undefined);
  assert.equal(h.node.runElapsedMs, undefined);
  assert.equal(h.node.runStartedAt, 100);
  assert.equal(h.node.pending, 1);
  assert.deepEqual(Array.from(h.node.images, item => item.url), ['/output/a.png']);
});

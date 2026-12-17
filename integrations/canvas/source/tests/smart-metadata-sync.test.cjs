const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const source = fs.readFileSync(process.env.SMART_METADATA_SOURCE || path.join(__dirname, '../static/js/smart-canvas.js'), 'utf8');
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
function response(data) { return { ok: true, status: 200, json: async () => data }; }
function harness(fetch) {
  const pendingTask = { taskId: 'accepted-task', kind: 'image' };
  const node = { id: 'node-a', images: [], pending: 1, pendingTasks: [pendingTask], running: true };
  const titleElement = { textContent: '原画布' };
  const calls = { merge: 0, render: 0, save: 0, resume: 0 };
  const ctx = {
    canvasId: 'canvas-a', canvas: { id: 'canvas-a', title: '原画布', icon: 'sparkles', updated_at: 10, nodes: [node], connections: [] },
    nodes: [node], viewport: { x: 0, y: 0, scale: 1 }, canvasDefaultSmartSettings: {}, initialSmartSettings: {},
    canvasMetaPollTimer: null, canvasSyncInFlight: false, dragState: null, selectionState: null,
    undoStack: [], redoStack: [], redoCurrentSnapshot: null, pendingUndoSnapshot: null,
    smartCanvasSaveState:{dirty:false,version:0,baseline:null,userId:'synthetic-user',authBlocked:false,recoveryPromise:null,conflicts:0,notice:''},
    saveTimer: null, canvasSaveQueued: false, canvasSaveRetryCount: 0, smartClientId: 'synthetic-client',
    document: { title: '原画布', getElementById: id => id === 'smartTitle' ? titleElement : null },
    tr: value => value, toast() {}, fetch, setInterval(callback) { ctx.poll = callback; return 1; },
    clearTimeout() {}, setTimeout() { return 1; },
    mergeReloadCanvasNow() { calls.merge += 1; }, render() { calls.render += 1; },
    scheduleSave() { calls.save += 1; }, resumeSmartPendingTasks() { calls.resume += 1; }, resumeJimengPendingNodes() {},
    savePromptDraftForCurrent() {}, mediaItemForStorage: value => value, stripImageGenerationMeta: value => value,
    settingsForStorage: value => value, canvasForStorage: () => structuredClone(ctx.canvas),
    normalizeLegacySmartNode: value => value, mergeSmartNodeLists: local => local,
    mergeSmartConnections: local => local, clearCompletedNodeBusyStates: () => false, recoverStuckLoopOutputsFromLogs: () => false,
  };
  vm.createContext(ctx);
  vm.runInContext(functionsFrom(['smartBackgroundActive','smartRemoteState','checkSmartCanvasVersion','smartSaveBaseline', 'smartSaveNotice', 'mergeSmartSaveChanges', 'rebaseSmartSaveValue', 'snapshotForUndo', 'smartHistoryDelta', 'rebaseSmartHistory', 'syncSmartCanvasMetadata', 'startCanvasMetaPoll', 'saveCanvas', 'applyMergedServerCanvas']), ctx);
  return { ctx, calls, titleElement, node, pendingTask };
}

test('Smart 相同内容版本的远端改名和图标仅同步元数据，不替换节点或重启生成', async () => {
  const h = harness(async () => response({ updated_at: 10, title: '列表页新名称', icon: 'palette' }));
  const originalNodes = h.ctx.nodes, originalPending = h.node.pendingTasks;
  h.ctx.startCanvasMetaPoll();
  await h.ctx.poll();
  assert.equal(h.ctx.canvas.title, '列表页新名称');
  assert.equal(h.ctx.canvas.icon, 'palette');
  assert.equal(h.titleElement.textContent, '列表页新名称');
  assert.equal(h.ctx.document.title, '列表页新名称');
  assert.equal(h.ctx.nodes, originalNodes);
  assert.equal(h.ctx.nodes[0], h.node);
  assert.equal(h.node.pendingTasks, originalPending);
  assert.equal(h.node.pendingTasks[0], h.pendingTask);
  assert.equal(h.node.running, true);
  assert.equal(h.node.pending, 1);
  assert.deepEqual(h.calls, { merge: 0, render: 0, save: 0, resume: 0 });
});
test('Smart 内容版本增大仍走原画布合并流程，不擅自使用元数据路径替代', async () => {
  const h = harness(async () => response({ updated_at: 11, title: '远端内容已更新', icon: 'palette' }));
  h.ctx.startCanvasMetaPoll();
  await h.ctx.poll();
  assert.equal(h.calls.merge, 1);
  assert.equal(h.ctx.canvas.updated_at, 10);
});
test('Smart 保存成功采用服务器返回的名称与图标，并同步可见标题', async () => {
  const h = harness(async () => response({ updated_at: 11, title: '服务器新名称', icon: 'palette' }));
  await h.ctx.saveCanvas();
  assert.equal(h.ctx.canvas.updated_at, 11);
  assert.equal(h.ctx.canvas.title, '服务器新名称');
  assert.equal(h.ctx.canvas.icon, 'palette');
  assert.equal(h.titleElement.textContent, '服务器新名称');
  assert.equal(h.ctx.document.title, '服务器新名称');
  assert.equal(h.ctx.canvasSyncInFlight, false);
  assert.equal(h.ctx.canvasSaveRetryCount, 0);
});
for (const changed of [['title'], ['icon'], ['title', 'icon']]) {
  test(`Smart 保存等待期间已更新${changed.join('、')}，旧成功响应按字段保留较新元数据`, async () => {
    const wait = deferred();
    const h = harness(() => wait.promise);
    const saving = h.ctx.saveCanvas();
    if (changed.includes('title')) {
      h.ctx.canvas.title = '等待期间新名称';
      h.titleElement.textContent = '等待期间新名称';
      h.ctx.document.title = '等待期间新名称';
    }
    if (changed.includes('icon')) h.ctx.canvas.icon = 'folder';
    wait.resolve(response({ updated_at: 11, title: '旧响应名称', icon: 'palette' }));
    await saving;
    assert.equal(h.ctx.canvas.title, changed.includes('title') ? '等待期间新名称' : '旧响应名称');
    assert.equal(h.ctx.canvas.icon, changed.includes('icon') ? 'folder' : 'palette');
    assert.equal(h.titleElement.textContent, h.ctx.canvas.title);
    assert.equal(h.ctx.document.title, h.ctx.canvas.title);
  });
}
test('Smart 原内容合并同时同步标题、浏览器标题和图标', () => {
  const h = harness(async () => response({}));
  h.ctx.applyMergedServerCanvas({ updated_at: 11, title: '合并后名称', icon: 'folder', nodes: [], connections: [] });
  assert.equal(h.ctx.canvas.title, '合并后名称');
  assert.equal(h.ctx.canvas.icon, 'folder');
  assert.equal(h.ctx.document.title, '合并后名称');
  assert.equal(h.titleElement.textContent, '合并后名称');
  assert.equal(h.calls.render, 1);
  assert.equal(h.calls.resume, 1);
});
test('Smart 兼容尚未返回元数据的保存响应，保留已有名称与图标', async () => {
  const h = harness(async () => response({ updated_at: 11 }));
  await h.ctx.saveCanvas();
  assert.equal(h.ctx.canvas.title, '原画布');
  assert.equal(h.ctx.canvas.icon, 'sparkles');
  assert.equal(h.ctx.canvas.updated_at, 11);
  assert.equal(h.ctx.canvasSaveRetryCount, 0);
});
test('Smart 较旧内容版本的轮询响应不会回退名称与图标', async () => {
  const h = harness(async () => response({ updated_at: 9, title: '过期名称', icon: 'folder' }));
  h.ctx.startCanvasMetaPoll();
  await h.ctx.poll();
  assert.equal(h.ctx.canvas.title, '原画布');
  assert.equal(h.ctx.canvas.icon, 'sparkles');
  assert.deepEqual(h.calls, { merge: 0, render: 0, save: 0, resume: 0 });
});
test('Smart 元数据轮询期间名称再次变化，迟到响应只应用仍未改变的图标', async () => {
  const wait = deferred();
  const h = harness(() => wait.promise);
  h.ctx.startCanvasMetaPoll();
  const polling = h.ctx.poll();
  h.ctx.canvas.title = '最新名称';
  h.titleElement.textContent = '最新名称';
  h.ctx.document.title = '最新名称';
  wait.resolve(response({ updated_at: 10, title: '早先名称', icon: 'palette' }));
  await polling;
  assert.equal(h.ctx.canvas.title, '最新名称');
  assert.equal(h.ctx.document.title, '最新名称');
  assert.equal(h.ctx.canvas.icon, 'palette');
});

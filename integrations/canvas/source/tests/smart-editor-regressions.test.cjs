const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const source = fs.readFileSync(process.env.SMART_EDITOR_SOURCE || path.join(__dirname, '../static/js/smart-canvas.js'), 'utf8');
function functionsFrom(names) {
  return names.map(name => {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
    if (!match) return '';
    const rest = source.slice(match.index), end = /^\}/m.exec(rest);
    assert.ok(end, `函数结束不存在：${name}`);
    return rest.slice(0, end.index + 1);
  }).join('\n');
}
const historyFunctions = ['capturePendingUndo', 'commitPendingUndo', 'discardPendingUndo', 'snapshotForUndo', 'pushUndo', 'restoreSmartHistorySnapshot', 'performUndo', 'performRedo', 'smartHistoryDelta', 'rebaseSmartHistory', 'syncSmartHistoryRuntime', 'smartHistoryContent', 'scheduleSave'];
const imageFunctions = ['currentEditImage', 'captureImageEditTarget', 'resolveImageEditTarget', 'imageEditTargetIsCurrent', 'replaceEditedImage', 'applyImageCrop'];
const mergeFunctions = ['smartSaveBaseline', 'smartSaveNotice', 'mergeSmartSaveChanges', 'rebaseSmartSaveValue', 'mergeSmartImageLists', 'mergeSmartNode', 'mergeSmartNodeLists', 'mergeSmartConnections', 'applyMergedServerCanvas'];
function harness() {
  let finishUpload;
  const upload = new Promise(resolve => { finishUpload = resolve; });
  const el = { naturalWidth: 800, naturalHeight: 600, clientWidth: 800, clientHeight: 600 };
  const ctx = {
    nodes: [], canvasId: 'canvas-a', canvas: { id: 'canvas-a', connections: [] }, canvasUsesConnections: true,
    selectedId: '', selectedIds: [], selectedImage: { nodeId: '', index: -1 },
    undoStack: [], redoStack: [], UNDO_LIMIT: 40, undoSuppressed: false, pendingUndoSnapshot: null, redoCurrentSnapshot: null,
    imageEditIdentity: Symbol(), cropState: null, activeComposerSubject: null, lastComposerNodeId: '',
    smartCanvasSaveState:{dirty:false,version:0,baseline:null,userId:'synthetic-user',authBlocked:false,recoveryPromise:null,conflicts:0,notice:''},
    saves: 0, messages: [], render() {}, saveTimer: null, canvasSaveRetryCount: 0, saveCanvas() {}, clearTimeout() {}, setTimeout() { ctx.saves++; return 1; }, toast(value) { ctx.messages.push(value); }, tr: value => value,
    imageForDisplay: value => value, mediaKindForItem: () => 'image', uploadCroppedBlob: () => upload,
    closeImageEditor() { ctx.cropState = null; },
    document: { getElementById: () => el, createElement: () => ({ getContext: () => ({ drawImage() {} }), toBlob: callback => callback({}) }) },
    window: { addEventListener(name, handler) { if (name === 'keydown') ctx.keydown = handler; } },
    imageEditModal: { classList: { contains: () => false } }, isEditableTarget: target => Boolean(target?.editable),
    nodeClipboard: null, imageEditMode: 'preview',
    normalizeLegacySmartNode: value => value, smartNodeHasCompletedResult: () => false, smartNodeInFlight: () => false,
    smartNodeHasDisplayResult: () => false, clearCompletedNodeBusyStates: () => false, recoverStuckLoopOutputsFromLogs: () => false,
    smartNodeRunTokens: new Map(), nowMs: () => 1000, cleanHistoryImages: value => value, stripImageGenerationMeta: value => value, copyMediaSizeFields: (_item, result) => result, mediaNodeDefaultScale: () => 1, MEDIA_NODE_DEFAULT_SCALE: 1, MEDIA_GROUP_PREVIOUS_DEFAULT_SCALE: 1, MEDIA_GROUP_DEFAULT_SCALE: .5,
    syncSmartCanvasMetadata() {}, resumeSmartPendingTasks() {}, resumeJimengPendingNodes() {},
  };
  vm.createContext(ctx);
  vm.runInContext(functionsFrom([...historyFunctions, ...imageFunctions, ...mergeFunctions, 'smartPendingTasks', 'smartNodeHasDisplayResult', 'smartNodeHasCompletedResult', 'smartNodeInFlight', 'finalizeSmartPendingTask', 'resultMediaUrls', 'measureSmartNodeImages', 'completeSmartNodeWithImages', 'markSmartNodeComplete', 'clearSmartNodeBusyState', 'resumeSmartPendingNode']), ctx);
  const start = source.indexOf("window.addEventListener('keydown', e => {");
  const end = source.indexOf('\n});', start) + 4;
  vm.runInContext(source.slice(start, end), ctx);
  return { ctx, finishUpload, key(shiftKey = false, target = {}) { ctx.keydown({ key: 'z', ctrlKey: true, shiftKey, target, preventDefault() {} }); } };
}
function images(node) { return Array.from(node.images || [], image => image.url); }
function prepareUpload(h) {
  h.ctx.nodes = [{ id: 'A', images: [] }, { id: 'B', images: [{ url: '/b.png' }] }];
  h.ctx.pushUndo();
  h.ctx.nodes[0].images = [{ url: '/a.png', name: 'A.png' }, { url: '/a2.png', name: 'A2.png' }];
  h.ctx.cropState = { nodeId: 'A', imageIndex: 0, x: 0, y: 0, w: 504, h: 504 };
}
test('裁剪成功后的首次撤销仅恢复原图，下一次撤销才撤回上传', async () => {
  const h = harness(); prepareUpload(h);
  const pending = h.ctx.applyImageCrop();
  h.finishUpload({ url: '/crop.png', name: 'crop.png' });
  await pending;
  assert.deepEqual(images(h.ctx.nodes[0]), ['/crop.png', '/a2.png']);
  h.key();
  assert.deepEqual(images(h.ctx.nodes[0]), ['/a.png', '/a2.png']);
  h.key();
  assert.deepEqual(images(h.ctx.nodes[0]), []);
});
test('恢复快捷键恢复刚撤销的图片并保留完整两步恢复顺序', async () => {
  const h = harness(); prepareUpload(h);
  const pending = h.ctx.applyImageCrop(); h.finishUpload({ url: '/crop.png', name: 'crop.png' }); await pending;
  h.key(); h.key(); h.key(true);
  assert.deepEqual(images(h.ctx.nodes[0]), ['/a.png', '/a2.png']);
  h.key(true);
  assert.deepEqual(images(h.ctx.nodes[0]), ['/crop.png', '/a2.png']);
});
test('裁剪等待期间编辑另一张图片，撤销裁剪保留较新的其他节点修改和选择', async () => {
  const h = harness(); prepareUpload(h);
  const pending = h.ctx.applyImageCrop();
  h.ctx.pushUndo(); h.ctx.nodes[1].title = '等待时修改';
  h.ctx.cropState = { nodeId: 'B', imageIndex: 0 }; h.ctx.selectedId = 'B';
  h.finishUpload({ url: '/crop.png', name: 'crop.png' }); await pending;
  h.key();
  assert.deepEqual(images(h.ctx.nodes[0]), ['/a.png', '/a2.png']);
  assert.equal(h.ctx.nodes[1].title, '等待时修改');
  assert.equal(h.ctx.selectedId, 'B');
  assert.equal(h.ctx.cropState.nodeId, 'B');
});
test('无效上传和已删除目标不产生撤销步骤，也不改变其他图片', () => {
  const h = harness(); prepareUpload(h);
  const target = h.ctx.captureImageEditTarget();
  assert.equal(h.ctx.replaceEditedImage(null, {}, target), false);
  h.ctx.nodes[0].images.shift();
  assert.equal(h.ctx.replaceEditedImage({ url: '/crop.png' }, {}, target), false);
  assert.equal(h.ctx.undoStack.length, 1);
  assert.deepEqual(images(h.ctx.nodes[0]), ['/a2.png']);
});
test('恢复后的新修改清空旧恢复分支，文本输入框仍交给浏览器处理撤销', () => {
  const h = harness(); prepareUpload(h);
  h.key();
  h.ctx.pushUndo(); h.ctx.nodes[0].images.push({ url: '/new.png' });
  h.key(true);
  assert.deepEqual(images(h.ctx.nodes[0]), ['/new.png']);
  h.key(false, { editable: true });
  assert.deepEqual(images(h.ctx.nodes[0]), ['/new.png']);
});
test('拖动完成登记一步恢复历史，取消的拖动保留已有恢复分支', () => {
  const h = harness(); prepareUpload(h);
  h.ctx.capturePendingUndo(); h.ctx.nodes[0].x = 100; h.ctx.commitPendingUndo();
  h.key(); h.ctx.capturePendingUndo(); h.ctx.discardPendingUndo(); h.key(true);
  assert.equal(h.ctx.nodes[0].x, 100);
});
test('恢复快照与画布身份绑定，来自旧画布的历史不能覆盖当前画布', () => {
  const h = harness(); prepareUpload(h);
  h.ctx.canvasId = 'canvas-b'; h.ctx.canvas = { id: 'canvas-b', connections: [] }; h.ctx.nodes = [{ id: 'other', images: [] }];
  h.key();
  assert.equal(h.ctx.nodes[0].id, 'other');
  assert.equal(h.ctx.saves, 0);
});
test('远端合并后撤销本地拖动仍保留远端新增节点、图片、连线和独立字段', () => {
  const h = harness(); prepareUpload(h);
  h.ctx.nodes[0].x = 0; h.ctx.pushUndo(); h.ctx.nodes[0].x = 100;
  h.ctx.applyMergedServerCanvas({ updated_at: 5, nodes: [{ id: 'A', x: 100, title: '远端标题', images: [{ url: '/remote.png' }] }, { id: 'remote-node', images: [] }], connections: [{ from: 'A', to: 'remote-node', kind: 'input' }] });
  h.key();
  assert.equal(h.ctx.nodes[0].x, 0);
  assert.equal(h.ctx.nodes[0].title, '远端标题');
  assert.deepEqual(images(h.ctx.nodes[0]), ['/a.png', '/a2.png', '/remote.png']);
  assert.ok(h.ctx.nodes.some(node => node.id === 'remote-node'));
  assert.equal(h.ctx.canvas.connections.length, 1);
  h.key(true);
  assert.equal(h.ctx.nodes[0].x, 100);
  assert.equal(h.ctx.nodes[0].title, '远端标题');
});

function graphHarness() {
  const ctx = { nodes: [], canvas: { connections: [] }, canvasUsesConnections: true, smartLoopContext: null,
    isSmartGroupNode: node => node?.type === 'smart-group', isSmartImageNode: node => node?.type === 'smart-image',
    imagesForNode: node => node?.images || [], promptTextItemsForNode: () => [], fitSmartLoopNode() {}, toast() {}, trf: () => '图片' };
  vm.createContext(ctx);
  vm.runInContext(functionsFrom(['addConnection', 'inputConnectionCreatesImageCycle', 'connectInputNode', 'upstreamNodesForKinds', 'inputNodesFor', 'smartLoopInputImages', 'smartLoopPreviewImages']), ctx);
  return ctx;
}
test('循环节点之间拒绝会成图像递归环的新输入，原有效连线和节点状态保留', () => {
  const ctx = graphHarness(); ctx.nodes = [{ id: 'A', type: 'smart-loop', imageInput: true }, { id: 'B', type: 'smart-loop', imageInput: true }];
  assert.equal(ctx.connectInputNode('A', 'B'), true);
  assert.equal(ctx.connectInputNode('B', 'A'), false);
  assert.equal(ctx.canvas.connections.length, 1);
  assert.equal(ctx.nodes[0].inputNodeIds, undefined);
});
test('导入的旧循环图仍可读取安全分支，预览不会因环栈溢出', () => {
  const ctx = graphHarness(); ctx.nodes = [{ id: 'A', type: 'smart-loop', imageInput: true }, { id: 'B', type: 'smart-loop', imageInput: true }, { id: 'image', type: 'smart-image', images: [{ url: '/valid.png' }] }];
  ctx.canvas.connections = [{ from: 'A', to: 'B', kind: 'input' }, { from: 'B', to: 'A', kind: 'input' }, { from: 'image', to: 'A', kind: 'input' }];
  assert.doesNotThrow(() => ctx.smartLoopPreviewImages(ctx.nodes[0]));
  assert.deepEqual(Array.from(ctx.smartLoopInputImages(ctx.nodes[1]), image => image.url), ['/valid.png']);
});
test('合法工作流反馈及共享上游图像不被环保护误删，批量数量保持', () => {
  const ctx = graphHarness(); ctx.nodes = [{ id: 'A', type: 'smart-loop', imageInput: true, imageBatchSize: 3 }, { id: 'B', type: 'smart-loop', imageInput: true }, { id: 'image', type: 'smart-image', images: [{ url: '/1.png' }, { url: '/2.png' }, { url: '/3.png' }] }];
  assert.equal(ctx.connectInputNode('A', 'image'), true);
  assert.equal(ctx.connectInputNode('image', 'A'), true);
  assert.deepEqual(Array.from(ctx.smartLoopInputImages(ctx.nodes[0]), image => image.url), ['/1.png', '/2.png', '/3.png']);
  ctx.canvas.connections.push({ from: 'A', to: 'B', kind: 'flow' });
  assert.equal(ctx.connectInputNode('B', 'A'), true);
});

test('宫格模式切换时标题和应用按钮随拼接及切分同步刷新', () => {
  const els = new Map(); const element = id => {
    if (!els.has(id)) els.set(id, { textContent: '', innerHTML: '', style: {}, classList: { toggle() {} } });
    return els.get(id);
  };
  const ctx = { imageEditMode: 'grid', gridOperationMode: 'split', gridJoinDrag: null, document: { getElementById: element, querySelectorAll: () => [] },
    canGridJoinCurrentNode: () => true, toast() {}, syncGridJoinSizeControls() {}, syncGridCustomControls() {}, ensureGridJoinLayout() {}, refreshGridSplitPreview() {},
    tr: key => ({ 'canvas.modeGrid': '宫格切分', 'canvas.applyGrid': '切分到 Output', 'canvas.gridHint': '切分说明' }[key] || key), refreshIcons() {} };
  vm.createContext(ctx); vm.runInContext(functionsFrom(['setGridOperationMode', 'syncGridOperationControls']), ctx);
  ctx.setGridOperationMode('join');
  assert.equal(element('imageEditTitle').textContent, '宫格拼接');
  assert.match(element('imageEditApplyBtn').innerHTML, /输出拼接/);
  ctx.setGridOperationMode('split');
  assert.equal(element('imageEditTitle').textContent, '宫格切分');
  assert.match(element('imageEditApplyBtn').innerHTML, /切分到 Output/);
});

test('撤销后直接修改文本并保存会清空恢复分支，无变化保存仍保留恢复', () => {
  const h = harness(); prepareUpload(h); h.key();
  h.ctx.scheduleSave(); h.key(true);
  assert.deepEqual(images(h.ctx.nodes[0]), ['/a.png', '/a2.png']);
  h.key(); h.ctx.nodes[0].title = '新输入'; h.ctx.scheduleSave(); h.key(true);
  assert.equal(h.ctx.nodes[0].title, '新输入');
  assert.deepEqual(images(h.ctx.nodes[0]), []);
});

test('恢复等待期间合入远端标题和图片，恢复本地移动也不会回退远端修改', () => {
  const h = harness(); prepareUpload(h);
  h.ctx.nodes[0].x = 0; h.ctx.pushUndo(); h.ctx.nodes[0].x = 100; h.key();
  h.ctx.applyMergedServerCanvas({ id: 'canvas-a', nodes: [{ id: 'A', x: 0, title: '远端新标题', images: [{ url: '/remote.png' }] }], connections: [] });
  h.key(true);
  assert.equal(h.ctx.nodes[0].x, 100);
  assert.equal(h.ctx.nodes[0].title, '远端新标题');
  assert.deepEqual(images(h.ctx.nodes[0]), ['/a.png', '/a2.png', '/remote.png']);
});
test('旧画布远端响应不会被合入当前画布或其撤销历史', () => {
  const h = harness(); prepareUpload(h);
  assert.equal(h.ctx.applyMergedServerCanvas({ id: 'other', nodes: [{ id: 'foreign', images: [] }], connections: [] }), false);
  assert.deepEqual(Array.from(h.ctx.nodes, node => node.id), ['A', 'B']);
  assert.equal(h.ctx.undoStack.length, 1);
});
test('完整的四十步撤销和恢复均可执行，Mac快捷键与Ctrl行为一致', () => {
  const h = harness(); h.ctx.nodes = [{ id: 'A', x: 0, images: [] }];
  for (let i = 1; i <= 40; i++) { h.ctx.pushUndo(); h.ctx.nodes[0].x = i; }
  for (let i = 0; i < 40; i++) h.key();
  assert.equal(h.ctx.nodes[0].x, 0);
  for (let i = 0; i < 40; i++) h.ctx.keydown({ key: 'Z', metaKey: true, shiftKey: true, target: {}, preventDefault() {} });
  assert.equal(h.ctx.nodes[0].x, 40);
});
test('相同结果重复回调不新增历史或清空恢复分支', () => {
  const h = harness(); h.ctx.nodes = [{ id: 'A', images: [{ url: '/a.png', name: 'A.png', kind: 'image', natural_w: 0, natural_h: 0 }] }];
  h.ctx.cropState = { nodeId: 'A', imageIndex: 0 }; h.ctx.pushUndo(); h.ctx.nodes[0].x = 10; h.key();
  assert.equal(h.ctx.replaceEditedImage({ url: '/a.png', name: 'A.png', kind: 'image' }), false);
  h.key(true);
  assert.equal(h.ctx.nodes[0].x, 10);
});
test('三层旧格式图像循环也拒绝闭环，重复合法共享输入不会被永久标记访问过', () => {
  const ctx = graphHarness(); ctx.canvasUsesConnections = false;
  ctx.nodes = [{ id: 'A', type: 'smart-loop', imageInput: true, inputNodeIds: ['image'] }, { id: 'B', type: 'smart-loop', imageInput: true, inputNodeIds: ['A'] }, { id: 'C', type: 'smart-loop', imageInput: true, inputNodeIds: ['B'] }, { id: 'image', type: 'smart-image', images: [{ url: '/valid.png' }] }];
  assert.equal(ctx.connectInputNode('C', 'A'), false);
  assert.deepEqual(Array.from(ctx.smartLoopInputImages(ctx.nodes[2]), image => image.url), ['/valid.png']);
  assert.deepEqual(Array.from(ctx.smartLoopInputImages(ctx.nodes[2]), image => image.url), ['/valid.png']);
});
test('远端重新带回本地已删节点后，撤销删除不能恢复该节点的旧标题', () => {
  const h = harness(); h.ctx.nodes = [{ id: 'A', title: '旧标题', images: [] }];
  h.ctx.pushUndo(); h.ctx.nodes = [];
  h.ctx.applyMergedServerCanvas({ nodes: [{ id: 'A', title: '远端最新标题', images: [{ url: '/new-result.png' }] }], connections: [] });
  h.key();
  assert.equal(h.ctx.nodes[0].title, '远端最新标题');
  assert.deepEqual(images(h.ctx.nodes[0]), ['/new-result.png']);
});

test('真实已受理任务完成后撤销其他节点移动保留成品，恢复也不复活旧任务', () => {
  const h = harness(); h.ctx.nodes = [{ id: 'task', type: 'smart-image', running: true, pending: 1, pendingTasks: [{ taskId: 'accepted-1' }], images: [] }, { id: 'other', x: 0, images: [] }];
  h.ctx.pushUndo(); h.ctx.nodes[1].x = 100;
  assert.equal(h.ctx.finalizeSmartPendingTask(h.ctx.nodes[0], 'accepted-1', ['/generated/final.png']), true);
  h.ctx.scheduleSave(); h.ctx.applyMergedServerCanvas({ id: 'canvas-a', nodes: JSON.parse(JSON.stringify(h.ctx.nodes)), connections: [] });
  h.key();
  assert.equal(h.ctx.nodes[1].x, 0);
  assert.deepEqual(images(h.ctx.nodes[0]), ['/generated/final.png']);
  assert.equal(h.ctx.nodes[0].pending, 0); assert.equal(h.ctx.nodes[0].running, false); assert.equal(h.ctx.nodes[0].pendingTasks, undefined);
  h.key(true);
  assert.equal(h.ctx.nodes[1].x, 100); assert.deepEqual(images(h.ctx.nodes[0]), ['/generated/final.png']);
  assert.equal(h.ctx.nodes[0].pendingTasks, undefined);
});
test('撤销等待期间真实任务完成保留恢复分支，成功结果随后仍可主动裁剪和撤销', async () => {
  const h = harness(); h.ctx.nodes = [{ id: 'task', type: 'smart-image', pending: 1, pendingTasks: [{ taskId: 'accepted-1' }], images: [] }, { id: 'other', x: 0, images: [] }];
  h.ctx.pushUndo(); h.ctx.nodes[1].x = 100; h.key();
  h.ctx.finalizeSmartPendingTask(h.ctx.nodes[0], 'accepted-1', ['/generated/final.png']); h.ctx.scheduleSave(); h.key(true);
  assert.equal(h.ctx.nodes[1].x, 100); assert.deepEqual(images(h.ctx.nodes[0]), ['/generated/final.png']);
  h.ctx.cropState = { nodeId: 'task', imageIndex: 0, x: 0, y: 0, w: 504, h: 504 };
  const pending = h.ctx.applyImageCrop(); h.finishUpload({ url: '/crop.png', name: 'crop.png' }); await pending;
  h.key(); assert.deepEqual(images(h.ctx.nodes[0]), ['/generated/final.png']);
  h.key(true); assert.deepEqual(images(h.ctx.nodes[0]), ['/crop.png']);
});
test('部分完成任务不会因撤销重新加入已完成编号，未完成兄弟任务继续保留', () => {
  const h = harness(); h.ctx.nodes = [{ id: 'task', pending: 2, pendingTasks: [{ taskId: 'done' }, { taskId: 'pending' }], images: [] }];
  h.ctx.pushUndo(); h.ctx.nodes[0].x = 100;
  h.ctx.finalizeSmartPendingTask(h.ctx.nodes[0], 'done', ['/partial.png']); h.ctx.scheduleSave(); h.key();
  assert.deepEqual(Array.from(h.ctx.nodes[0].pendingTasks, task => task.taskId), ['pending']);
  assert.deepEqual(images(h.ctx.nodes[0]), ['/partial.png']);
});
test('真实原图load补尺寸保留恢复分支，恢复移动时不丢原图尺寸', () => {
  const h = harness(); h.ctx.nodes = [{ id: 'A', x: 0, images: [{ url: '/a.png' }] }]; h.ctx.pushUndo(); h.ctx.nodes[0].x = 100; h.key();
  let load;
  const nodeEl = { dataset: { id: 'A' } }, itemEl = { dataset: { imageIndex: 0 } };
  const imgEl = { tagName: 'img', dataset: {}, isConnected: true, naturalWidth: 800, naturalHeight: 600,
    closest: selector => selector === '.image-node' ? nodeEl : itemEl,
    addEventListener(name, callback) { if (name === 'load') load = callback; } };
  Object.assign(h.ctx, { world: { querySelectorAll: () => [imgEl] }, bindImageProxyFallback() {}, isSmartPreviewImage: () => false,
    applyThumbDisplaySizeToElement() {}, updateImageResolutionBadgeElement() {}, isSmartGroupNode: () => false,
    singleImageLayout: () => ({ width: 800, height: 600 }), updateNodeElementDuringResize() {}, isNodeSelected: () => false });
  h.ctx.measureSmartNodeImages(); load(); h.key(true);
  assert.equal(h.ctx.nodes[0].x, 100);
  assert.equal(h.ctx.nodes[0].images[0].natural_w, 800); assert.equal(h.ctx.nodes[0].images[0].natural_h, 600);
});
test('裁剪在拖动尚未提交时完成，先撤销拖动再撤销裁剪不会反向跳动', async () => {
  const h = harness(); prepareUpload(h); h.ctx.nodes[1].x = 0;
  const pending = h.ctx.applyImageCrop(); h.ctx.capturePendingUndo(); h.ctx.nodes[1].x = 100;
  h.finishUpload({ url: '/crop.png', name: 'crop.png' }); await pending; h.ctx.commitPendingUndo();
  h.key(); assert.equal(h.ctx.nodes[1].x, 0); assert.deepEqual(images(h.ctx.nodes[0]), ['/crop.png', '/a2.png']);
  h.key(); assert.equal(h.ctx.nodes[1].x, 0); assert.deepEqual(images(h.ctx.nodes[0]), ['/a.png', '/a2.png']);
  h.key(true); assert.equal(h.ctx.nodes[1].x, 0); assert.deepEqual(images(h.ctx.nodes[0]), ['/crop.png', '/a2.png']);
  h.key(true); assert.equal(h.ctx.nodes[1].x, 100); assert.deepEqual(images(h.ctx.nodes[0]), ['/crop.png', '/a2.png']);
});

test('真实任务查询在撤销后才完成，异步回调仍写入当前节点且保留恢复', async () => {
  const h = harness(); let finish;
  h.ctx.pollSmartPendingTask = () => new Promise(resolve => { finish = resolve; });
  h.ctx.nodes = [{ id: 'task', pending: 1, pendingTasks: [{ taskId: 'accepted' }], images: [] }, { id: 'other', x: 0, images: [] }];
  const active = h.ctx.resumeSmartPendingNode(h.ctx.nodes[0]);
  h.ctx.pushUndo(); h.ctx.nodes[1].x = 100; h.key();
  finish({ images: ['/late.png'] }); await active;
  assert.deepEqual(images(h.ctx.nodes[0]), ['/late.png']);
  assert.equal(h.ctx.nodes[0].pendingTasks, undefined);
  h.key(true); assert.equal(h.ctx.nodes[1].x, 100); assert.deepEqual(images(h.ctx.nodes[0]), ['/late.png']);
});
test('任务查询经撤销恢复后暂时失败，原任务的恢复标记仍写入当前任务', async () => {
  const h = harness(); let fail;
  h.ctx.pollSmartPendingTask = () => new Promise((_resolve, reject) => { fail = reject; });
  h.ctx.nodes = [{ id: 'task', pending: 1, pendingTasks: [{ taskId: 'accepted' }], images: [] }, { id: 'other', x: 0, images: [] }];
  const active = h.ctx.resumeSmartPendingNode(h.ctx.nodes[0]);
  h.ctx.pushUndo(); h.ctx.nodes[1].x = 100; h.key(); h.key(true);
  fail(Object.assign(new Error('合成查询暂不可用'), { smartTaskQueryPending: true })); await active;
  assert.equal(h.ctx.nodes[0].pendingTasks[0].taskId, 'accepted');
  assert.equal(h.ctx.nodes[0].pendingTasks[0].queryPending, true);
  assert.equal(h.ctx.nodes[0].pendingTasks[0].error, '合成查询暂不可用');
  assert.equal(h.ctx.nodes[1].x, 100);
});

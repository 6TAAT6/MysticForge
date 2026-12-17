const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const smartSource = fs.readFileSync(path.join(root, 'static/js/smart-canvas.js'), 'utf8');
function functionsFrom(source, names, indent = '') {
  return names.map(name => {
    const start = new RegExp(`^${indent}(?:async )?function ${name}\\(`, 'm').exec(source);
    if (!start) return '';
    const rest = source.slice(start.index);
    const end = new RegExp(`^${indent}\\}`, 'm').exec(rest);
    assert.ok(end, `没有找到函数结束：${name}`);
    return rest.slice(0, end.index + indent.length + 1);
  }).join('\n');
}
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
const smartFunctions = ['snapshotForUndo', 'pushUndo', 'smartHistoryDelta', 'currentEditImage', 'captureImageEditTarget', 'resolveImageEditTarget', 'imageEditTargetIsCurrent', 'replaceEditedImage', 'applyImageCrop', 'applyImageBrush', 'applyImageOutpaint', 'applyOutpaintSizeToSmartParams', 'applyImageResize', 'applyImageMask'];
function smartHarness() {
  const upload = deferred();
  const nodes = [{ id: 'A', images: [{ url: '/a.png', name: 'A.png' }] }, { id: 'B', images: [{ url: '/b.png', name: 'B.png' }] }];
  const draw = { drawImage() {}, fillRect() {} };
  const el = { naturalWidth: 200, naturalHeight: 100, clientWidth: 200, clientHeight: 100 };
  const ctx = {
    nodes, canvas: { id: 'canvas', connections: [] }, canvasId: 'canvas', undoStack: [], redoStack: [], redoCurrentSnapshot: null, pendingUndoSnapshot: null, UNDO_LIMIT: 40, undoSuppressed: false, selectedIds: [], imageEditIdentity: Symbol('imageEditIdentity'), cropState: { nodeId: 'A', imageIndex: 0, x: 0, y: 0, w: 100, h: 100 },
    selectedId: 'A', selectedImage: { nodeId: 'A', index: 0 }, closeCount: 0, saves: 0, settings: {},
    imageForDisplay: v => v, mediaKindForItem: () => 'image', render() {}, scheduleSave() { ctx.saves += 1; },
    closeImageEditor() { ctx.closeCount += 1; ctx.cropState = null; },
    document: { getElementById: () => el, createElement: () => ({ getContext: () => draw, toBlob: cb => cb({}) }) },
    uploadCroppedBlob: () => upload.promise, removeEditTextInlineEditor() {}, editCanvasHasPixels: () => true,
    editDrawCanvas: () => ({}), editTextCanvas: () => ({}), clampOutpaint() {}, isSmartImageNode: () => true,
    withOutpaintDisplaySettings: (n, s) => s, cloneSmartSettings: v => v, activeSettingsSubject: () => null,
    setPromptDraftForNode(n, text) { n.prompt = text; }, promptInput: { dataset: {} },
    resizedImageBlobFromEditor: async () => ({ blob: {}, scale: 2, targetW: 400, targetH: 200 }),
    safeExportFileName: v => v, downloadNameForMediaItem: v => v.name,
    maskCanvasFromDrawCanvas: () => ({ toBlob: cb => cb({}) }),
  };
  vm.createContext(ctx);
  vm.runInContext(functionsFrom(smartSource, smartFunctions), ctx);
  return { ctx, upload };
}
for (const operation of ['applyImageCrop', 'applyImageBrush', 'applyImageOutpaint', 'applyImageResize']) {
  test(`Smart ${operation} 等待上传期间切换图片，结果只更新原图且保留新编辑器`, async () => {
    const { ctx, upload } = smartHarness();
    const pending = ctx[operation]();
    ctx.cropState = { nodeId: 'B', imageIndex: 0 };
    ctx.selectedId = 'B'; ctx.selectedImage = { nodeId: 'B', index: 0 };
    upload.resolve({ url: '/edited-a.png', name: 'edited.png' });
    await pending;
    assert.equal(ctx.nodes[0].images[0].url, '/edited-a.png');
    assert.equal(ctx.nodes[1].images[0].url, '/b.png');
    assert.equal(ctx.selectedId, 'B');
    assert.equal(ctx.cropState.nodeId, 'B');
    assert.equal(ctx.closeCount, 0);
    assert.equal(ctx.saves, 1);
    if (operation === 'applyImageOutpaint') {
      assert.equal(ctx.nodes[0].outpaintSize.width, 200);
      assert.equal(ctx.nodes[1].outpaintSize, undefined);
    }
  });
}
test('Smart 上传期间图片排序并经过保存复制，仍按原图身份替换', async () => {
  const { ctx, upload } = smartHarness();
  ctx.nodes[0].images.push({ url: '/second.png', name: '第二张' });
  const pending = ctx.applyImageCrop();
  ctx.nodes[0].images = ctx.nodes[0].images.map(image => ({ ...image })).reverse();
  upload.resolve({ url: '/edited-a.png', name: 'edited.png' });
  await pending;
  assert.deepEqual(ctx.nodes[0].images.map(image => image.url), ['/second.png', '/edited-a.png']);
});
test('Smart 上传期间原图被删除，不得覆盖相同索引的下一张图片', async () => {
  const { ctx, upload } = smartHarness();
  ctx.nodes[0].images.push({ url: '/second.png' });
  const pending = ctx.applyImageCrop();
  ctx.nodes[0].images.shift();
  upload.resolve({ url: '/edited-a.png', name: 'edited.png' });
  await pending;
  assert.equal(ctx.nodes[0].images[0].url, '/second.png');
  assert.equal(ctx.saves, 0);
});
test('Smart 蒙版等待上传时切图，不夺走新图片的选择或关闭编辑器', async () => {
  const { ctx, upload } = smartHarness();
  const pending = ctx.applyImageMask();
  ctx.cropState = { nodeId: 'B', imageIndex: 0 }; ctx.selectedId = 'B';
  upload.resolve({ url: '/mask-a.png', name: 'mask.png' });
  await pending;
  assert.equal(ctx.nodes[0].images[1].url, '/mask-a.png');
  assert.equal(ctx.nodes[1].images.length, 1);
  assert.equal(ctx.selectedId, 'B');
  assert.equal(ctx.closeCount, 0);
});

function saveHarness(responses) {
  const timers = new Map(); let timerId = 0;
  const writes = [];
  const ctx = {
    canvasId: 'canvas', canvas: { title: '画布', updated_at: 1 }, nodes: [{ id: 'A', images: [{ url: '/a.png' }] }], viewport: {},
    smartCanvasSaveState:{dirty:false,version:0,baseline:null,userId:'synthetic-user',authBlocked:false,recoveryPromise:null,conflicts:0,notice:''},
    saveTimer: null, canvasSaveQueued: false, canvasSyncInFlight: false, canvasSaveRetryCount: 0,
    canvasDefaultSmartSettings: {}, initialSmartSettings: {}, smartClientId: 'client', redoStack: [], redoCurrentSnapshot: null, undoSuppressed: false,
    savePromptDraftForCurrent() {}, mediaItemForStorage: v => v, stripImageGenerationMeta: v => v, settingsForStorage: v => v,
    canvasForStorage: () => structuredClone(ctx.canvas), tr: v => v, toast() {},
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    fetch: async (url, options) => { writes.push(JSON.parse(options.body)); const status = responses.shift() || 200; return { ok: status === 200, status, json: async () => ({ updated_at: writes.length + 1 }) }; },
  };
  vm.createContext(ctx);
  vm.runInContext(functionsFrom(smartSource, ['scheduleSave', 'saveCanvas', 'smartSaveBaseline', 'smartSaveNotice']), ctx);
  return { ctx, timers, writes, async tick() { const [id, timer] = timers.entries().next().value; timers.delete(id); await timer.callback(); } };
}
test('Smart 保存收到 HTTP 500 后无需再次编辑即可自动补存最新画布', async () => {
  const h = saveHarness([500, 200]);
  await h.ctx.saveCanvas();
  assert.equal(h.timers.size, 1);
  h.ctx.nodes[0].title = '保留本地修改';
  await h.tick();
  assert.equal(h.writes.length, 2);
  assert.equal(h.writes[1].nodes[0].title, '保留本地修改');
  assert.equal(h.timers.size, 0);
  assert.equal(h.ctx.saveTimer, null);
});
test('Smart 连续失败使用有上限的退避，后续编辑恢复保存', async () => {
  const h = saveHarness(Array(20).fill(500));
  await h.ctx.saveCanvas();
  const delays = [];
  while (h.timers.size && delays.length < 12) { delays.push(h.timers.values().next().value.delay); await h.tick(); }
  assert.ok(delays.length > 0 && delays.length < 12);
  assert.ok(delays.every((delay, i) => i === 0 || delay >= delays[i - 1]));
  assert.equal(h.timers.size, 0);
  h.ctx.scheduleSave();
  await h.tick();
  assert.equal(h.timers.size, 1);
});

function photoshopHarness() {
  const waitDownload = deferred();
  const documents = [{ id: 1, layers: [] }, { id: 2, layers: [] }];
  const app = { documents, activeDocument: documents[0], async open() { const doc = { id: 3, layers: [] }; documents.push(doc); this.activeDocument = doc; return doc; } };
  const action = { async batchPlay(commands) {
    const result = [];
    for (const cmd of commands) {
      if (cmd._obj === 'select') { app.activeDocument = documents.find(doc => doc.id === cmd._target[0]._id); }
      if (cmd._obj === 'placeEvent') app.activeDocument.layers.push('结果图');
      result.push(cmd._obj === 'get' && cmd._target[0]._property === 'selection'
        ? { selection: { left: 0, top: 0, right: 100, bottom: 100 } } : {});
    }
    return result;
  } };
  const core = { executeAsModal: callback => callback() };
  const file = { async write() {} };
  const ctx = {
    DX: { net: { needsJpeg: () => false, fetchBytes: () => waitDownload.promise }, sources: { itemIsImage: () => true } },
    require(name) {
      if (name === 'photoshop') return { app, action, core, imaging: {
        getPixels: async ({ documentID }) => ({ imageData: { content: `文档${documentID}像素`, dispose() {} } }),
        encodeImageData: async ({ imageData }) => imageData.content,
      } };
      if (name === 'uxp') return { storage: { localFileSystem: { getTemporaryFolder: async () => ({ createFile: async () => file }), createSessionToken: async () => 'token' }, formats: { binary: 'binary' } }, shell: {} };
      throw new Error(name);
    },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'tools/photoshop-asset-connector/js/ps.js'), 'utf8'), ctx);
  return { app, documents, ps: ctx.DX.ps, waitDownload, core };
}
for (const operation of ['placeImage', 'placeImageAt']) {
  test(`Photoshop ${operation} 下载时切文档，仍写入原文档并恢复当前文档`, async () => {
    const h = photoshopHarness();
    const args = operation === 'placeImageAt' ? [{ url: '/a.png' }, { left: 0, top: 0, width: 100, height: 100 }, 1] : [{ url: '/a.png' }, 1];
    const pending = h.ps[operation](...args);
    h.app.activeDocument = h.documents[1];
    h.waitDownload.resolve(new Uint8Array());
    await pending;
    assert.equal(h.documents[0].layers.length, 1);
    assert.equal(h.documents[1].layers.length, 0);
    assert.equal(h.app.activeDocument.id, 2);
  });
}
test('Photoshop 原文档关闭时自动贴回失败但不写入新文档', async () => {
  const h = photoshopHarness();
  const pending = h.ps.placeImage({ url: '/a.png' }, 1);
  h.documents.shift(); h.app.activeDocument = h.documents[0];
  h.waitDownload.resolve(new Uint8Array());
  await assert.rejects(pending, /原文档.*关闭/);
  assert.equal(h.documents[0].layers.length, 0);
});

test('Photoshop 普通生成提交后切换文档，轮询结果仍自动贴回提交时文档', async () => {
  const h = photoshopHarness();
  const submitted = deferred(); const completion = deferred();
  const source = fs.readFileSync(path.join(root, 'tools/photoshop-asset-connector/js/generate.js'), 'utf8');
  const state = { g: { refs: [] }, ps: h.ps, els: { prompt: { value: '合成测试' }, model: {} },
    DX: { ui: { pickerValue: () => 'model' } }, currentProvider: () => ({ id: 'provider' }), collectApiParams: () => ({}),
    setMsg() {}, jobStart() {}, jobEnd() { completion.resolve(); }, appendResults: urls => urls.map(url => ({ url })),
    net: { apiSend: () => submitted.promise, apiGet: async () => ({ status: 'succeeded', result: { images: ['/generated.png'] } }) },
  };
  vm.createContext(state);
  vm.runInContext(functionsFrom(source, ['runApi', 'pollCanvas', 'placeResults'], '  '), state);
  const pending = state.runApi();
  h.app.activeDocument = h.documents[1];
  h.waitDownload.resolve(new Uint8Array()); submitted.resolve({ task_id: 'task-A' });
  await pending; await completion.promise;
  assert.equal(h.documents[0].layers.length, 1);
  assert.equal(h.documents[1].layers.length, 0);
});

function agentHarness(h) {
  const response = deferred();
  const source = fs.readFileSync(path.join(root, 'tools/photoshop-asset-connector/js/agent.js'), 'utf8');
  const ctx = {
    ps: h.ps, a: { msgs: [], attachments: [], conversationId: 'conversation' },
    els: { input: { value: '合成测试', style: {} }, llmModel: {}, imgModel: {}, dirLeft: { checked: true }, outpaintPx: { value: 256 } },
    llmProvider: () => ({ id: 'llm' }), imgProvider: () => ({ id: 'image' }),
    DX: { ui: { pickerValue: () => 'model' } }, localStorage: { setItem() {} },
    showRetry() {}, updateSend() {}, setStatus() {}, renderMsgs() {}, renderAttach() {}, loadHistory() {},
    chatAgent: () => response.promise, boundsSizeForApi: () => '100x100', sizeTextForApi: v => v,
    net: { uploadBase64Raw: async () => '/reference.png' }, DIR_LABEL: { left: '左' },
  };
  vm.createContext(ctx);
  vm.runInContext(functionsFrom(source, ['send', 'sendOutpaint'], '  '), ctx);
  return { ctx, response };
}
test('Photoshop Agent 等待生成后切文档，结果仍贴回原文档', async () => {
  const h = photoshopHarness(); const { ctx, response } = agentHarness(h);
  const pending = ctx.send();
  h.app.activeDocument = h.documents[1];
  h.waitDownload.resolve(new Uint8Array()); response.resolve({ message: { image_urls: ['/agent.png'] } });
  await pending;
  assert.equal(h.documents[0].layers.length, 1);
  assert.equal(h.documents[1].layers.length, 0);
  assert.equal(h.app.activeDocument.id, 2);
});
test('Photoshop Agent 扩图等待生成后切文档，各方向仍贴回原文档', async () => {
  const h = photoshopHarness(); const { ctx, response } = agentHarness(h);
  h.ps.outpaintDirections = async () => ({ documentId: 1, blocks: [{ dir: 'left', bounds: { left: 0, top: 0, width: 100, height: 100 }, name: '左', base64: 'test', mime: 'image/png', size: '100x100' }] });
  const pending = ctx.sendOutpaint('合成测试', { id: 'llm' }, { id: 'image' });
  h.app.activeDocument = h.documents[1];
  h.waitDownload.resolve(new Uint8Array()); response.resolve({ message: { image_urls: ['/left.png'] } });
  await pending;
  assert.equal(h.documents[0].layers.length, 1);
  assert.equal(h.documents[1].layers.length, 0);
});
test('Photoshop 导出选区等待模态时切文档，仍读取发起操作的源图像', async () => {
  const h = photoshopHarness(); const modal = deferred();
  h.core.executeAsModal = async callback => { await modal.promise; return callback(); };
  const pending = h.ps.exportSelectionPng();
  h.app.activeDocument = h.documents[1]; modal.resolve();
  const exported = await pending;
  assert.equal(exported.base64, '文档1像素');
  assert.equal(h.app.activeDocument.id, 2);
});

for (const mode of ['Rh', 'Comfy']) {
  test(`Photoshop ${mode} 任务提交后切文档，所有结果仍贴回原文档`, async () => {
    const h = photoshopHarness(); const submitted = deferred(); const completion = deferred();
    const source = fs.readFileSync(path.join(root, 'tools/photoshop-asset-connector/js/generate.js'), 'utf8');
    const ctx = {
      ps: h.ps, g: { fields: [], values: {}, comfyName: 'workflow', rhWorkflowId: 'workflow' }, els: { rhWallet: { checked: false } },
      applyRandomSeeds() {}, setMsg() {}, jobStart() {}, jobEnd() { completion.resolve(); }, appendResults: urls => urls.map(url => ({ url })),
      net: {
        apiSend: () => submitted.promise,
        apiGet: async () => mode === 'Rh'
          ? { data: { status: 'SUCCESS', urls: ['/one.png', '/two.png'] } }
          : { status: 'succeeded', result: { images: ['/one.png', '/two.png'] } },
      },
    };
    vm.createContext(ctx);
    vm.runInContext(functionsFrom(source, ['runRh', 'runComfy', 'pollRh', 'waitComfyTask', 'placeResults'], '  '), ctx);
    const pending = ctx[`run${mode}`]();
    h.app.activeDocument = h.documents[1];
    h.waitDownload.resolve(new Uint8Array()); submitted.resolve({ data: { taskId: 'rh-task' }, task_id: 'comfy-task' });
    await pending; await completion.promise;
    assert.equal(h.documents[0].layers.length, 2);
    assert.equal(h.documents[1].layers.length, 0);
    assert.equal(h.app.activeDocument.id, 2);
  });
}
test('Photoshop 发起生成时没有文档，批量结果集中到新文档而不写入后来打开的文档', async () => {
  const h = photoshopHarness();
  const source = fs.readFileSync(path.join(root, 'tools/photoshop-asset-connector/js/generate.js'), 'utf8');
  const ctx = { ps: h.ps };
  vm.createContext(ctx);
  vm.runInContext(functionsFrom(source, ['placeResults'], '  '), ctx);
  h.app.activeDocument = h.documents[1];
  h.waitDownload.resolve(new Uint8Array());
  const placed = await ctx.placeResults([{ url: '/one.png' }, { url: '/two.png' }], null);
  assert.equal(placed, 2);
  assert.equal(h.documents.length, 3);
  assert.equal(h.documents[2].layers.length, 1);
  assert.equal(h.documents[1].layers.length, 0);
  assert.equal(h.app.activeDocument.id, 2);
});

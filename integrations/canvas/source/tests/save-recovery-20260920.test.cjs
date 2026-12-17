// 直接执行生产保存和合并函数；仅替换网络、时钟及与保存无关的页面渲染。
// 本文件使用合成画布，不读取用户数据，不启动服务，不调用模型。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const classicSource = fs.readFileSync(process.env.CANVAS_SOURCE || path.join(__dirname, '../static/js/canvas.js'), 'utf8');
const smartSource = fs.readFileSync(process.env.SMART_CANVAS_SOURCE || path.join(__dirname, '../static/js/smart-canvas.js'), 'utf8');

function productionFunction(source, name) {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
    assert.ok(match, `生产函数不存在：${name}`);
    const end = source.indexOf('\n}', match.index);
    assert.notEqual(end, -1, `生产函数未完整结束：${name}`);
    return source.slice(match.index, end + 2);
}

function loadFunctions(context, source, names) {
    vm.createContext(context);
    vm.runInContext(names.map(name => productionFunction(source, name)).join('\n'), context);
}

function clockHarness() {
    const timers = new Map();
    let nextId = 0;
    return {
        timers,
        setTimeout(fn, delay) { const id = ++nextId; timers.set(id, {fn, delay}); return id; },
        clearTimeout(id) { timers.delete(id); },
        async run(id) {
            const timer = timers.get(id);
            assert.ok(timer, `没有预期的保存计时器：${id}`);
            timers.delete(id);
            await timer.fn();
            await settle();
        },
    };
}

async function settle() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
const plain = value => JSON.parse(JSON.stringify(value));

function smartRecord(text = '已保存文本', x = 0, updated_at = 1) {
    return {
        id:'synthetic-smart', title:'合成恢复测试', icon:'sparkles', updated_at,
        nodes:[{id:'prompt-1', type:'smart-prompt', text, x, y:0, images:[]}],
        connections:[], logs:[], settings:{}, viewport:{x:0, y:0, scale:1},
    };
}

function smartHarness() {
    const clock = clockHarness(), notices = [], requests = [], listeners = new Map(), authReads = [];
    const initial = smartRecord();
    const context = {
        canvasId:initial.id, canvas:initial, nodes:initial.nodes, viewport:initial.viewport,
        smartCanvasSaveState:{dirty:false, version:0, baseline:{nodes:plain(initial.nodes), connections:[]},
            userId:'synthetic-user', authBlocked:false, recoveryPromise:null, conflicts:0, notice:''},
        saveTimer:null, canvasSyncInFlight:false, canvasSaveQueued:false, canvasSaveRetryCount:0,
        canvasDefaultSmartSettings:{}, initialSmartSettings:{}, SMART_LOG_PREVIEW_NODE_ID:'synthetic-preview',
        smartClientId:'synthetic-client', undoStack:[], redoStack:[], pendingUndoSnapshot:null,
        redoCurrentSnapshot:null, undoSuppressed:false,
        smartNodeRunTokens:new Map(), nowMs:() => 1000,
        canvasSyncTimer:null, canvasMetaPollTimer:null, dragState:null, selectionState:null,
        document:{hidden:false, addEventListener(type, handler){listeners.set(type, [...listeners.get(type) || [], handler]);}},
        navigator:{onLine:true},
        window:{addEventListener(type, handler){listeners.set(type, [...listeners.get(type) || [], handler]);}},
        setInterval(callback){context.poll = callback; return 1;},
        setTimeout:clock.setTimeout, clearTimeout:clock.clearTimeout, tr:value => value,
        savePromptDraftForCurrent(){}, settingsForStorage:value => value, stripImageGenerationMeta:value => value,
        smartPendingTasks:() => [], normalizeLegacySmartNode:value => value,
        clearCompletedNodeBusyStates:() => false, recoverStuckLoopOutputsFromLogs:() => false,
        rebaseSmartHistory(){}, render(){}, resumeSmartPendingTasks(){}, resumeJimengPendingNodes(){},
        syncSmartCanvasMetadata(){}, toast:message => notices.push(String(message)),
        setStatus:message => notices.push(String(message)), console:{error(){}, warn(){}},
        async fetch(url, options) {
            if(url === '/api/auth/me') {
                authReads.push(url);
                return context.onAuth ? context.onAuth() : {ok:true, status:200, async json(){return {user:{id:'synthetic-user'}};}};
            }
            if(!options) return context.onGet(url);
            assert.equal(url, '/api/canvases/synthetic-smart');
            assert.equal(options.method, 'PUT');
            const payload = JSON.parse(options.body);
            requests.push({url, payload});
            return context.onPut ? context.onPut(payload) : {ok:true, status:200, async json(){return {updated_at:2};}};
        },
    };
    loadFunctions(context, smartSource, [
        'scheduleSave', 'saveCanvas', 'canvasForStorage', 'mediaItemForStorage',
        'mergeSmartImageLists', 'smartNodeInFlight', 'smartNodeHasDisplayResult',
        'smartNodeHasCompletedResult', 'mergeSmartNode', 'mergeSmartNodeLists',
        'mergeSmartConnections', 'applyMergedServerCanvas',
        'rebaseSmartSaveValue', 'smartSaveBaseline', 'mergeSmartSaveChanges', 'smartSaveNotice',
        'completeSmartNodeWithImages', 'clearSmartNodeBusyState', 'markSmartNodeComplete',
        'recoverSmartCanvasPendingSave', 'initializeSmartCanvasSaveIdentity',
        'smartBackgroundActive','smartRemoteState','checkSmartCanvasVersion','handleCanvasUpdatedMessage', 'startCanvasMetaPoll', 'mergeReloadCanvasNow', 'scheduleCanvasMergeReload',
    ]);
    for(const event of ['online', 'pageshow', 'visibilitychange', 'beforeunload']) installProductionBindings(context, smartSource, event);
    return {context, clock, notices, requests, listeners, authReads};
}

// 读取并执行生产文件已有的 online 事件绑定；不在测试里代写恢复动作。
// 同时支持命名回调和内联回调，只收集这个事件，不执行页面初始化。
function installProductionBindings(context, source, event) {
    const pattern = new RegExp(`^(?:window|document)\\.addEventListener\\(\\s*(['"])${event}\\1\\s*,`, 'gm');
    let match;
    while ((match = pattern.exec(source))) {
        const start = match.index;
        let depth = 0, quote = '', escaped = false, end = -1;
        for (let i = source.indexOf('(', start); i < source.length; i++) {
            const char = source[i];
            if (quote) {
                if (escaped) escaped = false;
                else if (char === '\\') escaped = true;
                else if (char === quote) quote = '';
                continue;
            }
            if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
            if (char === '(') depth++;
            if (char === ')' && --depth === 0) { end = i + 1; break; }
        }
        assert.notEqual(end, -1, 'online 生产事件绑定没有完整结束');
        const statement = source.slice(start, end);
        const callback = statement.match(/,\s*([A-Za-z_$][\w$]*)\s*\)$/)?.[1];
        if (callback && !context[callback]) vm.runInContext(productionFunction(source, callback), context);
        vm.runInContext(statement, context);
        pattern.lastIndex = end;
    }
}

function classicHarness() {
    const clock = clockHarness(), requests = [], notices = [], listeners = new Map(), authReads = [], navigations = [];
    const context = {
        canvas:null, nodes:[], connections:[], viewport:{x:0, y:0, scale:1}, selected:new Set(),
        canvases:[], undoStack:[], redoStack:[], saveTimer:null, remoteSyncTimer:null,
        localCanvasDirty:false, savingCanvasNow:false, saveCanvasAgain:false, applyingRemoteCanvas:false,
        lastCanvasUpdatedAt:1, CLIENT_ID:'synthetic-client', currentCanvasTime:null, currentCanvasTitle:null,
        canvasSaveSessions:new Map(), activeCanvasSaveSession:null, CANVAS_SAVE_DELAY_MS:1000,
        canvasOpenGeneration:0, async touchCanvasOpened(){}, closeCanvasSwitcher(){},
        canvasListUrlForProject:() => '/static/canvas-list.html', rememberedCanvasListProject:() => 'default',
        requestedCanvasListProject:() => 'default',
        canvasSaveUserId:'synthetic-user', canvasSaveAuthBlocked:false, canvasSaveRecoveryPromise:null,
        CANVAS_SAVE_RETRY_DELAYS:[1000, 3000, 10000],
        setTimeout:clock.setTimeout, clearTimeout:clock.clearTimeout,
        setStatus:message => notices.push(String(message)), tr:value => value,
        sanitizeConnections(){}, sortCanvasListByUpdated(){}, renderCanvasSwitcherMenu(){},
        document:{hidden:false, addEventListener(type, handler){listeners.set(type, [...listeners.get(type) || [], handler]);}},
        navigator:{onLine:false}, console:{error(){}, warn(){}},
        unbindParentCanvasSpaceShortcuts(){},
        window:{
            location:{replace:url => navigations.push(url)},
            addEventListener(type, handler) {
                const group = listeners.get(type) || [];
                group.push(handler);
                listeners.set(type, group);
            },
        },
        async fetch(url, options) {
            if(url === '/api/auth/me') {
                authReads.push(url);
                return context.onAuth ? context.onAuth() : {ok:true, status:200, async json(){return {user:{id:'synthetic-user'}};}};
            }
            if(!options) return context.onGet(url);
            assert.equal(url, '/api/canvases/synthetic-classic');
            assert.equal(options.method, 'PUT');
            const payload = JSON.parse(options.body);
            requests.push({url, payload});
            return context.onPut ? context.onPut(payload) : {ok:true, status:200, async json(){return {updated_at:2};}};
        },
    };
    loadFunctions(context, classicSource, [
        'scheduleSave', 'serializableCanvasNode', 'serializableCanvasNodes', 'canvasSaveContent','canvasSaveSnapshot',
        'rebaseCanvasValue', 'rebaseCanvasSnapshot', 'rememberCanvasSaveSession', 'activateCanvasSaveSession',
        'canvasBackgroundActive','isCurrentCanvasSaveSession', 'scheduleCanvasSaveRetry', 'saveCanvas', 'runCanvasSaveQueue',
        'recoverCanvasPendingSave','checkRemoteCanvasVersion','syncRemoteCanvasNow','syncCanvasMetadata','openCanvas', 'persistCurrentCanvasBeforeSwitch', 'switchCanvasFromSwitcher',
    ]);
    const remote = {...smartRecord(), id:'synthetic-classic', kind:'classic', icon:'layers'};
    context.canvas = context.activateCanvasSaveSession(remote);
    context.nodes = context.canvas.nodes;
    context.connections = context.canvas.connections;
    for(const event of ['online', 'pageshow', 'visibilitychange', 'beforeunload']) installProductionBindings(context, classicSource, event);
    return {context, clock, notices, requests, listeners, authReads, navigations};
}

test('智能画布保存 401 明确提示重新登录，保留未保存内容', async () => {
    const {context:c, notices, requests} = smartHarness();
    c.nodes[0].text = '尚未保存的新提示词';
    c.scheduleSave();
    c.onPut = async () => ({ok:false, status:401, async json(){return {detail:'请先登录'};}});
    await c.saveCanvas();
    assert.equal(requests.length, 1);
    assert.equal(c.nodes[0].text, '尚未保存的新提示词');
    assert.equal(c.canvas.updated_at, 1);
    assert.ok(notices.some(message => /登录/.test(message)), '401 不能静默结束，必须明确告知登录失效或需要重新登录');
});

test('智能画布 409 补存保留本地提示词，同时合入远端无冲突坐标', async () => {
    const {context:c, clock, requests} = smartHarness();
    c.nodes[0].text = '本地新提示词';
    c.scheduleSave();
    c.onPut = async () => requests.length === 1
        ? {ok:false, status:409, async json(){return {detail:{updated_at:2, canvas:smartRecord('已保存文本', 80, 2)}};}}
        : {ok:true, status:200, async json(){return {updated_at:3};}};
    await c.saveCanvas();
    if (c.saveTimer) await clock.run(c.saveTimer);
    assert.equal(requests.length, 2);
    const saved = requests[1].payload;
    assert.equal(saved.nodes[0].text, '本地新提示词', '409 后不得把远端旧提示词当作本地修改补存');
    assert.equal(saved.nodes[0].x, 80, '保留本地提示词时也应合入另一端真正修改的坐标');
    assert.equal(saved.base_updated_at, 2);
});

test('智能画布网络保存失败后远端更新不能覆盖未保存提示词', async () => {
    const {context:c} = smartHarness();
    c.nodes[0].text = '断网期间的新提示词';
    c.scheduleSave();
    c.onPut = async () => { throw new TypeError('合成网络中断'); };
    await c.saveCanvas();
    c.applyMergedServerCanvas(smartRecord('已保存文本', 80, 2));
    assert.equal(c.nodes[0].text, '断网期间的新提示词', '网络错误后的远端合并必须保留当前未保存草稿');
});

test('经典画布重试耗尽后恢复网络，不再编辑也会补存原草稿', async () => {
    const {context:c, clock, requests, listeners} = classicHarness();
    c.nodes[0].text = '断网期间保留的经典草稿';
    c.scheduleSave();
    c.onPut = async () => { throw new TypeError('合成网络中断'); };
    await c.saveCanvas();
    for (let attempt = 0; c.saveTimer && attempt < 12; attempt++) await clock.run(c.saveTimer);
    assert.equal(c.saveTimer, null, '失败重试必须有上限');
    assert.equal(c.localCanvasDirty, true);
    const failedAttempts = requests.length;
    c.onPut = async () => ({ok:true, status:200, async json(){return {updated_at:3};}});
    c.navigator.onLine = true;
    for (const callback of listeners.get('online') || []) await callback({type:'online'});
    await settle();
    for (let attempt = 0; c.saveTimer && attempt < 4; attempt++) await clock.run(c.saveTimer);
    assert.equal(requests.length, failedAttempts + 1, '网络恢复应通过真实 online 事件补存一次，无需用户再改动内容');
    assert.equal(requests.at(-1).payload.nodes[0].text, '断网期间保留的经典草稿');
    assert.equal(c.localCanvasDirty, false);
});

for(const [name, harness] of [['智能', smartHarness], ['经典', classicHarness]]){
    test(`${name}画布在途保存完成前发现账号变化，后续编辑不能继续提交`, async () => {
        const {context:c, requests, listeners, clock} = harness();
        let finishOldPut;
        c.nodes[0].text = '已发送的旧编辑';
        c.scheduleSave();
        c.onPut = async () => requests.length === 1
            ? new Promise(resolve => {finishOldPut = resolve;})
            : {ok:true, status:200, async json(){return {updated_at:3};}};
        const saving = c.saveCanvas();
        c.nodes[0].text = '不能跨账号提交的新编辑';
        c.scheduleSave();
        c.onAuth = async () => ({ok:true, status:200, async json(){return {user:{id:'another-user'}};}});
        c.navigator.onLine = true;
        const recovery = Promise.all((listeners.get('online') || []).map(callback => callback({type:'online'})));
        await settle();
        finishOldPut({ok:true, status:200, async json(){return {updated_at:2};}});
        await Promise.all([saving, recovery]);
        for(let attempt = 0; c.saveTimer && attempt < 4; attempt++) await clock.run(c.saveTimer);
        assert.equal(requests.length, 1, '账号恢复校验期间和确认账号不同后，都不得续发新编辑');
        assert.equal(c.nodes[0].text, '不能跨账号提交的新编辑');
        assert.equal(c.smartCanvasSaveState ? c.smartCanvasSaveState.dirty : c.localCanvasDirty, true);
    });

    test(`${name}画布恢复必须等旧 PUT 的迟到 401 结算，再验证原账号并补存`, async () => {
        const {context:c, requests, listeners, authReads, clock} = harness();
        let finishOldPut;
        c.nodes[0].text = '重新登录后需要补存';
        c.scheduleSave();
        c.onPut = async () => requests.length === 1
            ? new Promise(resolve => {finishOldPut = resolve;})
            : {ok:true, status:200, async json(){return {updated_at:3};}};
        const saving = c.saveCanvas();
        c.navigator.onLine = true;
        const recovery = Promise.all((listeners.get('online') || []).map(callback => callback({type:'online'})));
        await settle();
        finishOldPut({ok:false, status:401, async json(){return {detail:'请先登录'};}});
        await Promise.all([saving, recovery]);
        for(let attempt = 0; c.saveTimer && attempt < 4; attempt++) await clock.run(c.saveTimer);
        assert.equal(authReads.length, 1);
        assert.equal(requests.length, 2, '旧请求的 401 不能撤销恢复流程，核实原账号后必须补存');
        assert.equal(requests[1].payload.nodes[0].text, '重新登录后需要补存');
        assert.equal(c.smartCanvasSaveState ? c.smartCanvasSaveState.authBlocked : c.canvasSaveAuthBlocked, false);
        assert.equal(c.smartCanvasSaveState ? c.smartCanvasSaveState.dirty : c.localCanvasDirty, false);
    });

    test(`${name}画布原账号恢复登录后多个唤醒事件共用一次校验和一次补存`, async () => {
        const {context:c, requests, listeners, authReads} = harness();
        c.nodes[0].text = '恢复原账号时补存';
        c.scheduleSave();
        c.onPut = async () => ({ok:false, status:401});
        await c.saveCanvas();
        c.onPut = async () => ({ok:true, status:200, async json(){return {updated_at:3};}});
        c.navigator.onLine = true;
        await Promise.all(['online', 'pageshow', 'visibilitychange'].flatMap(event =>
            (listeners.get(event) || []).map(callback => callback({type:event}))));
        assert.equal(authReads.length, 1, '并发恢复事件必须共用原账号检查');
        assert.equal(requests.length, 2, '只补存一次，不重复写入或创建生成任务');
        assert.equal(requests[1].payload.nodes[0].text, '恢复原账号时补存');
    });

    test(`${name}画布恢复时账号不同不提交原用户草稿`, async () => {
        const {context:c, requests, listeners, notices} = harness();
        c.nodes[0].text = '只属于原账号的修改';
        c.scheduleSave();
        c.onPut = async () => ({ok:false, status:401});
        await c.saveCanvas();
        c.onAuth = async () => ({ok:true, status:200, async json(){return {user:{id:'another-user'}};}});
        c.navigator.onLine = true;
        for(const callback of listeners.get('online') || []) await callback({type:'online'});
        await c.saveCanvas();
        assert.equal(requests.length, 1, '另一个登录账号不得接收旧页自动补存');
        assert.equal(c.nodes[0].text, '只属于原账号的修改');
        assert.ok(notices.some(message => /原账号/.test(message)));
    });

    test(`${name}画布初始身份不明时不能把恢复后的账号当作草稿归属`, async () => {
        const {context:c, requests, listeners} = harness();
        if(c.smartCanvasSaveState) c.smartCanvasSaveState.userId = '';
        else c.canvasSaveUserId = '';
        c.nodes[0].text = '身份尚未核实的草稿';
        c.scheduleSave();
        c.navigator.onLine = true;
        for(const callback of listeners.get('online') || []) await callback({type:'online'});
        await c.saveCanvas();
        assert.equal(requests.length, 0);
        assert.equal(c.nodes[0].text, '身份尚未核实的草稿');
    });

    test(`${name}画布未保存时离开会提示，保存成功后不阻止离开`, async () => {
        const {context:c, listeners} = harness();
        c.nodes[0].text = '离开前必须保存';
        c.scheduleSave();
        const before = {prevented:false, preventDefault(){this.prevented = true;}};
        for(const callback of listeners.get('beforeunload') || []) callback(before);
        assert.equal(before.prevented, true);
        await c.saveCanvas();
        const after = {prevented:false, preventDefault(){this.prevented = true;}};
        for(const callback of listeners.get('beforeunload') || []) callback(after);
        assert.equal(after.prevented, false);
    });
}

test('智能画布等待保存时 WS 与轮询均不读取远端整图覆盖输入', async () => {
    const {context:c, clock} = smartHarness();
    let reads = 0;
    c.onGet = async () => { reads++; return {ok:true, async json(){return {canvas:smartRecord('旧文本', 80, 2), updated_at:2};}}; };
    c.nodes[0].text = '正在输入';
    c.scheduleSave();
    const timer = c.saveTimer;
    c.handleCanvasUpdatedMessage({type:'canvas_updated', canvas_id:c.canvasId, updated_at:2, client_id:'other'});
    c.startCanvasMetaPoll();
    await c.poll();
    await c.mergeReloadCanvasNow();
    assert.equal(reads, 0);
    assert.ok(clock.timers.has(timer));
    assert.equal(c.nodes[0].text, '正在输入');
});

test('智能画布远端读取在本地新编辑之后到达不能应用旧整图', async () => {
    const {context:c} = smartHarness();
    let resolve;
    c.onGet = () => new Promise(done => {resolve = done;});
    const reload = c.mergeReloadCanvasNow();
    c.nodes[0].text = '请求等待期间输入';
    c.scheduleSave();
    resolve({ok:true, async json(){return {canvas:smartRecord('旧文本', 80, 2)};}});
    await reload;
    assert.equal(c.nodes[0].text, '请求等待期间输入');
    assert.equal(c.canvas.updated_at, 1);
});

test('智能画布保存响应不清除等待期间的新输入，队列继续提交最新内容', async () => {
    const {context:c, clock, requests} = smartHarness();
    let resolve;
    c.nodes[0].text = '第一次输入';
    c.scheduleSave();
    c.onPut = () => new Promise(done => {resolve = done;});
    const saving = c.saveCanvas();
    c.nodes[0].text = '保存等待期间再次输入';
    c.scheduleSave();
    resolve({ok:true, status:200, async json(){return {updated_at:2};}});
    await saving;
    assert.equal(c.smartCanvasSaveState.dirty, true);
    c.onPut = async () => ({ok:true, status:200, async json(){return {updated_at:3};}});
    await clock.run(c.saveTimer);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].payload.nodes[0].text, '保存等待期间再次输入');
    assert.equal(c.smartCanvasSaveState.dirty, false);
});

test('智能画布冲突合并保留两端新增并尊重两端删除，删除节点的连线不复活', async () => {
    const {context:c} = smartHarness();
    c.nodes.push({id:'local-delete', images:[]}, {id:'remote-delete', images:[]});
    c.canvas.connections = [{from:'prompt-1', to:'local-delete'}, {from:'prompt-1', to:'remote-delete'}];
    c.smartCanvasSaveState.baseline = c.smartSaveBaseline();
    c.nodes = c.nodes.filter(node => node.id !== 'local-delete');
    c.canvas.connections = c.canvas.connections.filter(link => link.to !== 'local-delete');
    c.nodes.push({id:'local-new', images:[]});
    c.nodes[0].text = '冲突中的本地修改';
    c.scheduleSave();
    const remote = smartRecord('已保存文本', 80, 2);
    remote.nodes.push({id:'local-delete', images:[]}, {id:'remote-new', images:[]});
    remote.connections = [{from:'prompt-1', to:'local-delete'}];
    c.applyMergedServerCanvas(remote);
    assert.deepEqual(new Set(c.nodes.map(node => node.id)), new Set(['prompt-1', 'local-new', 'remote-new']));
    assert.deepEqual(plain(c.canvas.connections), []);
    assert.equal(c.nodes.find(node => node.id === 'prompt-1').text, '冲突中的本地修改');
    assert.equal(c.nodes.find(node => node.id === 'prompt-1').x, 80);
});

test('智能画布冲突遇到过期运行状态时，已保存的生成成品不能消失', async () => {
    const {context:c} = smartHarness();
    c.nodes.push({id:'result', images:[{url:'/synthetic-final.png'}], running:false, pending:0, runFinishedAt:50});
    c.smartCanvasSaveState.baseline = c.smartSaveBaseline();
    c.nodes[0].text = '仅修改别的提示词';
    c.scheduleSave();
    const remote = smartRecord('已保存文本', 80, 2);
    remote.nodes.push({id:'result', images:[], running:true, pending:1});
    c.applyMergedServerCanvas(remote);
    const result = c.nodes.find(node => node.id === 'result');
    assert.deepEqual(Array.from(result.images, image => image.url), ['/synthetic-final.png']);
    assert.equal(result.running, false);
    assert.equal(result.pending, 0);
});

test('经典画布保存和切换都被 401 拒绝时，不跳走丢失页面草稿', async () => {
    const {context:c, navigations} = classicHarness();
    c.nodes[0].text = '登录不可用时仍保留';
    c.scheduleSave();
    c.onPut = async () => ({ok:false, status:401});
    c.onGet = async () => ({ok:false, status:401});
    await c.switchCanvasFromSwitcher('another-canvas');
    assert.deepEqual(navigations, [], '打开另一画布失败不能用跳转清掉未保存会话');
    assert.equal(c.nodes[0].text, '登录不可用时仍保留');
    assert.equal(c.localCanvasDirty, true);
});

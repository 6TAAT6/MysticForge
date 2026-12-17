// 直接运行生产查询函数，用合成响应验证慢请求、认证失效和页面隐藏边界。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const sources = Object.fromEntries(['canvas.js','smart-canvas.js'].map(file => [file, fs.readFileSync(path.join(__dirname, '../static/js', file), 'utf8')]));
const indexSource = fs.readFileSync(path.join(__dirname, '../static/index.html'), 'utf8');
function fn(source, name) {
    const match = new RegExp(`^(\\s*)(?:async )?function ${name}\\(`, 'm').exec(source);
    if(!match) return '';
    const start = match.index + match[0].indexOf(match[0].trimStart());
    const end = new RegExp(`^${match[1].replace(/\n/g,'')}\\}`, 'm').exec(source.slice(start));
    return end ? source.slice(start, start + end.index + end[0].length) : '';
}
function deferred(){let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};}
const response = (data, status=200) => ({ok:status>=200&&status<300,status,async json(){return data;}});
async function settle(){for(let i=0;i<20;i++)await Promise.resolve();}
function harness(kind='classic'){
    const smart=kind==='smart', requests=[],applied=[],timers=new Map();let timer=0;
    const canvas={id:'A',updated_at:1,title:'合成画布',icon:'layers',nodes:[],connections:[],logs:[]};
    const session={id:'A',baseline:{nodes:[]},dirty:false};
    const c={canvas,canvasId:'A',nodes:[],connections:[],viewport:{},activeCanvasSaveSession:session,
        canvasSaveSessions:new Map([['A',session]]),lastCanvasUpdatedAt:1,
        localCanvasDirty:false,savingCanvasNow:false,applyingRemoteCanvas:false,saveCanvasAgain:false,
        saveTimer:null,remoteSyncTimer:null,remoteSyncBusy:false,remoteSyncInterval:null,
        canvasSaveUserId:'original-user',canvasSaveAuthBlocked:false,canvasSaveRecoveryPromise:null,
        canvasSyncTimer:null,canvasMetaPollTimer:null,canvasSyncInFlight:false,dragState:null,selectionState:null,
        smartClientId:'self',CLIENT_ID:'self',smartCanvasSaveState:{dirty:false,userId:'original-user',authBlocked:false},
        document:{hidden:false},navigator:{onLine:true},window:{StudioPageActivity:{isActive:()=>!c.document.hidden&&c.frameActive}},frameActive:true,
        console:{error(){},warn(){}},tr:value=>value,setStatus(){},smartSaveNotice(){},
        clearTimeout(id){timers.delete(id);},setTimeout(run,ms){const id=++timer;timers.set(id,{run,ms});return id;},
        clearInterval(){},setInterval(run){c.poll=run;return ++timer;},
        syncCanvasMetadata(){},syncSmartCanvasMetadata(){},
        applyRemoteCanvasData(value){applied.push(value.updated_at);c.canvas.updated_at=value.updated_at;c.lastCanvasUpdatedAt=value.updated_at;},
        applyMergedServerCanvas(value){applied.push(value.updated_at);c.canvas.updated_at=value.updated_at;},
        async fetch(url,init){requests.push({url,init});return c.respond(url,init);},respond:async()=>response({canvas:{...canvas,updated_at:2}}),
    };
    vm.createContext(c);
    const names=smart?['smartBackgroundActive','smartRemoteState','checkSmartCanvasVersion','mergeReloadCanvasNow','scheduleCanvasMergeReload','handleCanvasUpdatedMessage','startCanvasMetaPoll']
        :['canvasBackgroundActive','isCurrentCanvasSaveSession','syncRemoteCanvasNow','checkRemoteCanvasVersion','handleCanvasUpdatedMessage'];
    vm.runInContext(names.map(name=>fn(sources[smart?'smart-canvas.js':'canvas.js'],name)).join('\n'),c);
    return {c,requests,applied,timers,session,read:()=>smart?c.mergeReloadCanvasNow():c.syncRemoteCanvasNow(),startMeta(){if(smart){c.startCanvasMetaPoll();return c.poll();}return c.checkRemoteCanvasVersion();}};
}
for(const kind of ['classic','smart']){
    test(`${kind}整图慢查询不重叠，在途较新通知完成后只补查一次`,async()=>{
        const h=harness(kind),first=deferred(),second=deferred();
        h.c.respond=()=>h.requests.length===1?first.promise:second.promise;
        const a=h.read();h.c.handleCanvasUpdatedMessage({type:'canvas_updated',canvas_id:'A',client_id:'other',updated_at:3});
        const b=h.read();await settle();assert.equal(h.requests.length,1,'同一画布只能有一个整图GET在途');
        first.resolve(response({canvas:{id:'A',updated_at:2}}));await settle();
        assert.equal(h.requests.length,2,'在途收到的较新通知不能丢失');
        second.resolve(response({canvas:{id:'A',updated_at:3}}));await Promise.all([a,b]);
        assert.deepEqual(h.applied,[2,3]);
    });
    test(`${kind}页面和CSS非活动iframe暂停低价值读取，任务数据保留`,async()=>{
        const h=harness(kind);h.c.nodes=[{id:'n',pendingTasks:[{taskId:'accepted'}]}];
        h.c.frameActive=false;await h.startMeta();await h.read();assert.equal(h.requests.length,0);
        h.c.frameActive=true;h.c.document.hidden=true;await h.startMeta();await h.read();assert.equal(h.requests.length,0);
        assert.equal(h.c.nodes[0].pendingTasks[0].taskId,'accepted');
    });
    for(const status of [401,403])test(`${kind}元数据${status}后停止重复读取并保留草稿账号`,async()=>{
        const h=harness(kind);h.c.respond=async()=>response({},status);
        await h.startMeta();await h.startMeta();await h.read();assert.equal(h.requests.length,1);
        assert.equal(kind==='smart'?h.c.smartCanvasSaveState.userId:h.c.canvasSaveUserId,'original-user');
        assert.equal(kind==='smart'?h.c.smartCanvasSaveState.authBlocked:h.c.canvasSaveAuthBlocked,true);
    });
    test(`${kind}元数据慢查询不重叠`,async()=>{
        const h=harness(kind),wait=deferred();h.c.respond=()=>wait.promise;
        const a=h.startMeta(),b=h.startMeta();await settle();assert.equal(h.requests.length,1);
        wait.resolve(response({updated_at:1}));await Promise.all([a,b]);
    });
}
function statusHarness(){
    const requests=[],elements=new Map();
    const c={CID:'synthetic',sessionUser:{id:'original-user'},document:{hidden:false,getElementById:id=>elements.get(id)},
        window:{},console,fetch:async(url)=>{requests.push(url);return c.respond(url);},respond:async()=>response({total:0,position:0})};
    vm.createContext(c);vm.runInContext(['syncStatus','resumeStudioStatus'].map(name=>fn(indexSource,name)).join('\n'),c);return {c,requests};
}
test('顶部队列慢查询不重叠，401后停止固定频率请求',async()=>{
    const {c,requests}=statusHarness(),wait=deferred();c.respond=()=>wait.promise;
    const a=c.syncStatus(),b=c.syncStatus();await settle();assert.equal(requests.length,1);
    wait.resolve(response({},401));await Promise.all([a,b]);await c.syncStatus();assert.equal(requests.length,1);
});
test('顶部队列在隐藏页面不发送请求',async()=>{const {c,requests}=statusHarness();c.document.hidden=true;await c.syncStatus();assert.equal(requests.length,0);});
test('顶部队列认证失效后只允许原账号恢复，不自动接受新登录账号',async()=>{
    const {c,requests}=statusHarness();c.respond=async()=>response({},401);await c.syncStatus();
    c.respond=async()=>response({user:{id:'another-user'}});await c.resumeStudioStatus();
    assert.equal(requests.length,2);assert.equal(c.syncStatus.state.authBlocked,true);
    assert.equal(c.syncStatus.state.userId,'original-user');
    c.respond=async url=>url==='/api/auth/me'?response({user:{id:'original-user'}}):response({total:0,position:0});
    await c.resumeStudioStatus();assert.equal(requests.length,4);assert.equal(c.syncStatus.state.authBlocked,false);
});
for(const kind of ['classic','smart'])test(`${kind}恢复原账号前先结算旧GET，迟到401不能撤销恢复`,async()=>{
    const h=harness(kind),wait=deferred();h.c.respond=()=>wait.promise;
    const name=kind==='smart'?'recoverSmartCanvasPendingSave':'recoverCanvasPendingSave';
    vm.runInContext(fn(sources[kind==='smart'?'smart-canvas.js':'canvas.js'],name),h.c);
    const reading=h.read();h.c.respond=async()=>response({user:{id:'original-user'}});
    const recovering=h.c[name]();await settle();assert.equal(h.requests.length,1,'旧GET未结束前不能核实新认证状态');
    wait.resolve(response({},401));await Promise.all([reading,recovering]);
    assert.equal(h.requests.length,2);assert.equal(kind==='smart'?h.c.smartCanvasSaveState.authBlocked:h.c.canvasSaveAuthBlocked,false);
});
test('普通画布一次保存只遍历业务内容一次，网络等待期间保持隔离快照',async()=>{
    let reads=0, serializations=0;const wait=deferred(),sent=[];
    const nested={value:'第一次',toJSON(){reads++;return {value:this.value};}};
    const c={JSON:{parse:JSON.parse,stringify(value,...args){if(value?.nodes)serializations++;return JSON.stringify(value,...args);}},canvas:{id:'A',title:'A',icon:'layers',logs:[]},nodes:[{id:'n',meta:nested}],connections:[],viewport:{},
        CLIENT_ID:'self',canvasSaveUserId:'original-user',canvasSaveAuthBlocked:false,
        activeCanvasSaveSession:{id:'A',dirty:true,version:1},canvasSaveSessions:new Map(),lastCanvasUpdatedAt:1,
        sanitizeConnections(){},syncCanvasMetadata(){},setStatus(){},sortCanvasListByUpdated(){},renderCanvasSwitcherMenu(){},
        currentCanvasTime:null,canvases:[],console:{error(){}},localCanvasDirty:true,saveCanvasAgain:false,
        fetch:async(_url,init)=>{sent.push(JSON.parse(init.body));return wait.promise;}};
    c.canvasSaveSessions.set('A',c.activeCanvasSaveSession);vm.createContext(c);
    vm.runInContext(['serializableCanvasNode','serializableCanvasNodes','canvasSaveContent','canvasSaveSnapshot','isCurrentCanvasSaveSession','runCanvasSaveQueue'].map(name=>fn(sources['canvas.js'],name)).join('\n'),c);
    const saving=c.runCanvasSaveQueue(c.activeCanvasSaveSession);nested.value='等待期间修改';
    assert.equal(reads,1);assert.equal(serializations,1,'同一保存请求无需重复序列化整图');assert.equal(sent[0].nodes[0].meta.value,'第一次');
    wait.resolve(response({updated_at:2}));await saving;
    assert.equal(c.activeCanvasSaveSession.baseline.nodes[0].meta.value,'第一次');
    assert.equal(c.nodes[0].meta.value,'等待期间修改');
});

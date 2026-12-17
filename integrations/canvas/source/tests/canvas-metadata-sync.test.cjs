// 使用生产函数验证元数据与整图保存的边界，所有 HTTP 和页面依赖均为内存替身。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(process.env.CANVAS_METADATA_SOURCE || path.join(__dirname, '../static/js/canvas.js'), 'utf8');
function productionFunction(name) {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
    return match ? source.slice(match.index, source.indexOf('\n}', match.index) + 2) : '';
}
function deferred() { let resolve; const promise = new Promise(done => { resolve=done; }); return {promise,resolve}; }
const ok = data => ({ok:true,status:200,async json(){return data;}});
function harness(){
    const node={id:'gen',running:true,text:'未提交的输入',_pending:[{canvasTaskId:'accepted'}]};
    const canvas={id:'A',title:'旧标题',icon:'layers',updated_at:10,nodes:[node],connections:[],logs:[]};
    const session={id:'A',baseline:{title:'旧标题',icon:'layers',nodes:[],connections:[]},dirty:true,version:1,retries:0,updatedAt:10};
    const requests=[],timers=[];
    const c={canvas,nodes:canvas.nodes,connections:canvas.connections,viewport:{x:0,y:0,scale:1},
        activeCanvasSaveSession:session,canvasSaveSessions:new Map([['A',session]]),lastCanvasUpdatedAt:10,
        canvases:[{id:'A',title:'旧标题',icon:'layers',updated_at:10}],currentCanvasTitle:{textContent:'旧标题',querySelector:()=>null},currentCanvasTime:{textContent:'10'},
        localCanvasDirty:false,savingCanvasNow:false,applyingRemoteCanvas:false,saveCanvasAgain:false,saveTimer:null,remoteSyncBusy:false,
        canvasSaveUserId:'synthetic-user',canvasSaveAuthBlocked:false,canvasSaveRecoveryPromise:null,
        CANVAS_SAVE_RETRY_DELAYS:[1000,3000,10000],CLIENT_ID:'synthetic',
        document:{hidden:false},console:{error(){}},tr:s=>s,formatCanvasTime:String,
        setStatus(){},clearTimeout(){},setTimeout(fn,ms){timers.push({fn,ms});return timers.length;},
        sanitizeConnections(){},renderCanvasList(){},renderCanvasSwitcherMenu(){},sortCanvasListByUpdated(){},closeCanvasMetaPopover(){},
        updateCanvasListRecord(record){Object.assign(c.canvases.find(x=>x.id===record.id)||{},record);},async loadCanvasList(){},
        render(){throw Error('元数据同步不得重绘节点');},resetCascadeRuntimeState(){throw Error('元数据同步不得重置任务');},
        async syncRemoteCanvasNow(){c.fullSyncCount++;},fullSyncCount:0,
        async fetch(url,init={}){requests.push({url,method:init.method||'GET',body:init.body?JSON.parse(init.body):null});return c.respond(url,init);},
        respond:async()=>ok({updated_at:11,title:'服务端新标题',icon:'star'})
    };
    vm.createContext(c);
    vm.runInContext(['canvasBackgroundActive','isCurrentCanvasSaveSession','serializableCanvasNode','serializableCanvasNodes','canvasSaveContent','canvasSaveSnapshot',
        'syncCanvasMetadata','persistCanvasMetadataField','setCanvasTitle','setCanvasIcon','checkRemoteCanvasVersion',
        'saveCanvas','runCanvasSaveQueue','scheduleCanvasSaveRetry'].map(productionFunction).join('\n'),c);
    return {c,node,session,requests,timers};
}
test('生成保存成功回显服务端标题和图标，并更新比较基线',async()=>{
    const {c,node,session}=harness();await c.saveCanvas();
    assert.equal(c.canvas.title,'服务端新标题');assert.equal(c.canvas.icon,'star');
    assert.equal(session.baseline.title,'服务端新标题');assert.equal(session.baseline.icon,'star');
    assert.equal(c.canvases[0].title,'服务端新标题');assert.equal(c.currentCanvasTitle.textContent,'服务端新标题');
    assert.equal(c.nodes[0],node);assert.equal(node._pending[0].canvasTaskId,'accepted');
});
test('旧 PUT 回包晚到，不覆盖本页刚成功修改的新标题和基线',async()=>{
    const {c,session}=harness(),put=deferred();
    c.respond=async(url,init)=>init.method==='PUT'?put.promise:ok({canvas:{id:'A',title:'本页新标题',icon:'layers',updated_at:10}});
    const saving=c.saveCanvas();await c.setCanvasTitle('A','本页新标题');
    assert.equal(session.baseline.title,'本页新标题');
    put.resolve(ok({updated_at:11,title:'旧标题',icon:'star'}));await saving;
    assert.equal(c.canvas.title,'本页新标题');assert.equal(session.baseline.title,'本页新标题');
    assert.equal(c.canvas.icon,'star','按单字段处理，不阻止另一字段同步');
});
test('相同更新时间的远端改名只同步元数据，保留等待期间的新编辑及任务',async()=>{
    const {c,node,session}=harness(),reply=deferred();c.respond=()=>reply.promise;
    const nodes=c.nodes,links=c.connections,pending=node._pending,baselineNodes=session.baseline.nodes;
    const checking=c.checkRemoteCanvasVersion();c.localCanvasDirty=true;c.saveTimer=77;
    reply.resolve(ok({id:'A',updated_at:10,title:'列表页新标题',icon:'star'}));await checking;
    assert.equal(c.canvas.title,'列表页新标题');assert.equal(c.canvas.icon,'star');
    assert.equal(session.baseline.title,'列表页新标题');assert.equal(session.baseline.nodes,baselineNodes);
    assert.equal(c.nodes,nodes);assert.equal(c.connections,links);assert.equal(node._pending,pending);assert.equal(node.running,true);
    assert.equal(c.localCanvasDirty,true);assert.equal(c.saveTimer,77);assert.equal(c.fullSyncCount,0);
    assert.equal(c.canvas.updated_at,10);assert.equal(c.canvases[0].updated_at,10);assert.equal(c.currentCanvasTime.textContent,'10');
});
test('远端内容版本变化仍使用原整图同步',async()=>{
    const {c}=harness();c.respond=async()=>ok({id:'A',updated_at:20,title:'较新内容'});
    await c.checkRemoteCanvasVersion();assert.equal(c.fullSyncCount,1);
});
test('修改图标只提交 POST meta，不携带或改写节点日志与时间',async()=>{
    const {c,node,session,requests}=harness();c.respond=async()=>ok({canvas:{id:'A',title:'旧标题',icon:'star',updated_at:10}});
    await c.setCanvasIcon('A','star');assert.equal(requests.length,1);
    assert.equal(requests[0].method,'POST');assert.equal(requests[0].url,'/api/canvases/A/meta');assert.deepEqual(requests[0].body,{icon:'star'});
    assert.equal(c.canvas.icon,'star');assert.equal(session.baseline.icon,'star');assert.equal(c.nodes[0],node);assert.equal(c.canvas.updated_at,10);
});
test('两次改名逆序返回时旧响应不覆盖后来选择的名称',async()=>{
    const {c,session}=harness(),first=deferred();let count=0;
    c.respond=async()=>++count===1?first.promise:ok({canvas:{id:'A',title:'第二个名称',updated_at:10}});
    const old=c.setCanvasTitle('A','第一个名称');await c.setCanvasTitle('A','第二个名称');
    first.resolve(ok({canvas:{id:'A',title:'第一个名称',updated_at:10}}));await old;
    assert.equal(c.canvas.title,'第二个名称');assert.equal(c.canvases[0].title,'第二个名称');assert.equal(session.baseline.title,'第二个名称');
});
test('改名等待期间切换画布，迟到响应不污染新会话',async()=>{
    const {c}=harness(),reply=deferred();c.respond=()=>reply.promise;
    const old=c.setCanvasTitle('A','A新标题');c.canvas={id:'B',title:'B标题',icon:'layers'};
    c.activeCanvasSaveSession={id:'B',baseline:{title:'B标题',icon:'layers'}};
    reply.resolve(ok({canvas:{id:'A',title:'A新标题',updated_at:10}}));await old;
    assert.equal(c.canvas.title,'B标题');assert.equal(c.activeCanvasSaveSession.baseline.title,'B标题');
});
test('早先改名失败回包不回滚后来已经成功的名称',async()=>{
    const {c,session}=harness(),first=deferred();let count=0;
    c.respond=async()=>++count===1?first.promise:ok({canvas:{id:'A',title:'已成功名称',updated_at:10}});
    const old=c.setCanvasTitle('A','较早名称');await c.setCanvasTitle('A','已成功名称');
    first.resolve({ok:false,status:503});await old;
    assert.equal(c.canvas.title,'已成功名称');assert.equal(c.canvases[0].title,'已成功名称');assert.equal(session.baseline.title,'已成功名称');
});
test('旧元数据查询回包不覆盖等待期间本页提交的新名称',async()=>{
    const {c,session}=harness(),query=deferred();
    c.respond=async(url,init)=>init.method==='POST'?ok({canvas:{id:'A',title:'最新名称',updated_at:10}}):query.promise;
    const old=c.checkRemoteCanvasVersion();await c.setCanvasTitle('A','最新名称');
    query.resolve(ok({id:'A',title:'查询开始时旧名',icon:'star',updated_at:10}));await old;
    assert.equal(c.canvas.title,'最新名称');assert.equal(session.baseline.title,'最新名称');assert.equal(c.canvas.icon,'star');
});
test('元数据回显保持正在输入的标题编辑器',async()=>{
    const {c}=harness();const input={value:'尚未提交的名字'};
    c.currentCanvasTitle={textContent:'输入框容器',querySelector:()=>input};
    Object.assign(c,{currentWorkspaceProject:()=>null,currentWorkspaceName:null,currentWorkspaceCanvases:()=>c.canvases,canvasSwitcherMenu:null});
    vm.runInContext(['canvasSwitcherDisplayTitle','renderCanvasSwitcherMenu'].map(productionFunction).join('\n'),c);
    c.respond=async()=>ok({id:'A',title:'远端名称',icon:'star',updated_at:10});
    await c.checkRemoteCanvasVersion();assert.equal(c.canvas.title,'远端名称');assert.equal(c.currentCanvasTitle.textContent,'输入框容器');assert.equal(input.value,'尚未提交的名字');
});
test('本页改名请求尚未完成时，元数据轮询不撤销乐观名称',async()=>{
    const {c,session}=harness(),rename=deferred();
    c.respond=async(url,init)=>init.method==='POST'?rename.promise:ok({id:'A',title:'旧标题',icon:'layers',updated_at:10});
    const changing=c.setCanvasTitle('A','等待保存的新名称');await c.checkRemoteCanvasVersion();
    assert.equal(c.canvas.title,'等待保存的新名称');
    rename.resolve(ok({canvas:{id:'A',title:'等待保存的新名称',updated_at:10}}));await changing;
    assert.equal(session.baseline.title,'等待保存的新名称');
});
test('按名称排序时改名保持原排序规则，更新时间不变',async()=>{
    const {c}=harness();c.canvasSortMode='name';c.canvases=[{id:'A',title:'Alpha',updated_at:10},{id:'B',title:'Beta',updated_at:20}];
    vm.runInContext(['compareCanvasRecords','sortCanvasListByUpdated'].map(productionFunction).join('\n'),c);
    c.respond=async()=>ok({canvas:{id:'A',title:'Zulu',updated_at:10}});await c.setCanvasTitle('A','Zulu');
    assert.deepEqual(c.canvases.map(item=>item.id),['B','A']);assert.equal(c.canvases[1].updated_at,10);
});
test('取消标题编辑回显编辑期间同步的新名称，迟到取消不改新画布标题',async()=>{
    const {c}=harness();let input;
    c.document.createElement=()=>({value:'',handlers:{},addEventListener(type,handler){this.handlers[type]=handler;},focus(){},select(){}});
    c.currentCanvasTitle={textContent:'旧标题',querySelector:()=>input||null,classList:{add(){},remove(){}},
        set innerHTML(value){input=null;},appendChild(value){input=value;}};
    vm.runInContext(productionFunction('startCurrentCanvasTitleEdit'),c);
    c.startCurrentCanvasTitleEdit();const editing=input;c.canvas.title='远端新标题';
    editing.handlers.keydown({key:'Escape',preventDefault(){},stopPropagation(){}});
    assert.equal(c.currentCanvasTitle.textContent,'远端新标题');
    input=null;c.startCurrentCanvasTitleEdit();const oldEditor=input;
    c.canvas={id:'B',title:'B当前标题'};c.currentCanvasTitle.textContent='B当前标题';
    oldEditor.handlers.keydown({key:'Escape',preventDefault(){},stopPropagation(){}});
    assert.equal(c.currentCanvasTitle.textContent,'B当前标题');
});

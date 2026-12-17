// 直接执行生产画布函数；网络、页面渲染和时钟使用内存替身，不启动服务。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(process.env.CANVAS_SOURCE || path.join(__dirname, '../static/js/canvas.js'), 'utf8');
function productionFunction(name) {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
    if(!match) return '';
    return source.slice(match.index, source.indexOf('\n}', match.index) + 2);
}
function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return {promise, resolve};
}
function record(id, extra={}) {
    return {id, title:id, icon:'layers', updated_at:1, project:'default', kind:'classic',
        nodes:[{id:`${id}-node`, type:'prompt', text:'原始', x:0}], connections:[], logs:[], viewport:{x:0,y:0,scale:1}, ...extra};
}
function harness(records={A:record('A'), B:record('B')}) {
    const requests = [], timers = new Map(), statuses = [];
    let timerId = 0;
    const context = {
        console:{error(){}, warn(){}}, canvas:null, nodes:[], connections:[], viewport:{}, selected:new Set(),
        canvases:[], undoStack:[], redoStack:[], UNDO_MAX:30, saveTimer:null, remoteSyncTimer:null,
        localCanvasDirty:false, savingCanvasNow:false, saveCanvasAgain:false, applyingRemoteCanvas:false,
        lastCanvasUpdatedAt:0, CLIENT_ID:'本地测试', currentCanvasTime:null, currentCanvasTitle:null,
        remoteSyncBusy:false, remoteSyncInterval:null, canvasOpenGeneration:0,
        canvasSaveSessions:new Map(), activeCanvasSaveSession:null, CANVAS_SAVE_DELAY_MS:1000,
        canvasSavePromise:null, canvasSaveUserId:'synthetic-user',canvasSaveAuthBlocked:false,canvasSaveRecoveryPromise:null,
        CANVAS_SAVE_RETRY_DELAYS:[1000,3000,10000],
        setTimeout(fn, delay){const id=++timerId;timers.set(id,{fn,delay});return id;},
        clearTimeout(id){timers.delete(id);}, setInterval(){return ++timerId;}, clearInterval(){},
        setStatus(status){statuses.push(status);}, tr(value){return value;}, formatCanvasTime(value){return String(value);},
        sanitizeConnections(){}, resetCascadeRuntimeState(){}, resetTransientRunState(){},
        pruneMissingComfyWorkflows(){}, async refreshMissingCanvasAssets(){},
        render(){}, renderCanvasList(){}, renderCanvasSwitcherMenu(){}, resumeCanvasImageTasks(){},
        setCanvasMode(){}, rememberCanvasListProject(){}, localViewportForCanvas(id,value){return value;},
        async touchCanvasOpened(){return null;}, closeCanvasSwitcher(){}, rememberedCanvasListProject(){return 'default';},
        sortCanvasListByUpdated(){}, document:{hidden:false}, nodesEl:{querySelector(){return null;}}, CSS:{escape:value=>value},
        window:{history:{replaceState(){}},location:{replace(){throw new Error('意外跳转');}}},
        async fetch(url,options){
            if(options?.method === 'PUT'){
                const payload=JSON.parse(options.body);requests.push({url,payload});
                return context.onPut ? context.onPut(url,payload) : {ok:true,status:200,async json(){return {updated_at:2};}};
            }
            const id=decodeURIComponent(url.split('/')[3]);
            return {ok:true, async json(){return {canvas:structuredClone(records[id])};}};
        }
    };
    const names=['persistCurrentCanvasBeforeSwitch','switchCanvasFromSwitcher','scheduleSave','serializableCanvasNode',
        'serializableCanvasNodes','canvasSaveContent','canvasSaveSnapshot','rebaseCanvasValue','rebaseCanvasSnapshot',
        'rememberCanvasSaveSession','activateCanvasSaveSession','canvasBackgroundActive','isCurrentCanvasSaveSession',
        'updateActiveCanvasSaveState','scheduleCanvasSaveRetry','saveCanvas','runCanvasSaveQueue',
        'openCanvas','applyRemoteCanvasData','syncRemoteCanvasNow','checkRemoteCanvasVersion',
        'startCanvasRemotePolling','stopCanvasRemotePolling','handleCanvasUpdatedMessage',
        'pushUndo','canvasHistorySnapshot','restoreCanvasHistoryState','performUndo','performRedo'];
    vm.createContext(context);
    vm.runInContext(names.map(productionFunction).join('\n'),context);
    return {context, requests, timers, statuses, records};
}
const plain = value => JSON.parse(JSON.stringify(value));
const tick = async () => {for(let i=0;i<12;i++) await Promise.resolve();};

test('顶部切换后撤销按画布隔离，并保留各画布原有历史', async () => {
    const {context:c}=harness();
    await c.openCanvas('A');c.pushUndo();c.nodes[0].text='A 修改';c.scheduleSave();
    await c.switchCanvasFromSwitcher('B');c.performUndo();
    assert.equal(c.nodes[0].id,'B-node');
    await c.switchCanvasFromSwitcher('A');c.performUndo();
    assert.equal(c.nodes[0].text,'原始');
});

test('切换等待在途保存以及保存期间追加的编辑全部结算', async () => {
    const {context:c,requests}=harness();await c.openCanvas('A');
    const first=deferred();c.onPut=async()=>{if(requests.length===1)return first.promise;return {ok:true,async json(){return {updated_at:3};}};};
    c.nodes[0].text='第一次';c.scheduleSave();const saving=c.saveCanvas();
    c.nodes[0].text='第二次';c.scheduleSave();
    let switched=false;const switching=c.switchCanvasFromSwitcher('B').then(()=>{switched=true;});
    await tick();assert.equal(switched,false);assert.equal(c.canvas.id,'A');
    first.resolve({ok:true,status:200,async json(){return {updated_at:2};}});
    await Promise.all([saving,switching]);
    assert.equal(requests.length,2);assert.equal(requests[1].payload.nodes[0].text,'第二次');
    assert.equal(c.canvas.id,'B');assert.equal(c.lastCanvasUpdatedAt,1);
});

test('旧画布保存响应不改变新画布版本及待保存状态', async () => {
    const {context:c}=harness();await c.openCanvas('A');
    const first=deferred();c.onPut=()=>first.promise;
    c.scheduleSave();const saving=c.saveCanvas();
    await c.openCanvas('B');c.nodes[0].text='B 修改';c.scheduleSave();
    first.resolve({ok:true,async json(){return {updated_at:99};}});await saving;
    assert.equal(c.canvas.id,'B');assert.equal(c.lastCanvasUpdatedAt,1);assert.equal(c.localCanvasDirty,true);
});

test('远端通知保留本地修改与原保存计时器', async () => {
    const {context:c,timers}=harness();await c.openCanvas('A');
    c.nodes[0].text='未保存';c.scheduleSave();const pending=c.saveTimer;
    c.handleCanvasUpdatedMessage({type:'canvas_updated',canvas_id:'A',client_id:'其他人',updated_at:2});
    assert.equal(c.localCanvasDirty,true);assert.equal(c.saveTimer,pending);assert.ok(timers.has(pending));
    c.applyRemoteCanvasData(record('A',{updated_at:2,nodes:[{id:'远端'}]}));
    assert.equal(c.nodes[0].text,'未保存');
});

test('409 只重放本地实际修改并保留远端新增、字段更新与删除', async () => {
    const initial=record('A',{nodes:[{id:'共同',type:'prompt',text:'原始',x:0},{id:'本地删除'},{id:'远端删除'}]});
    const {context:c,requests}=harness({A:initial});await c.openCanvas('A');
    c.nodes[0].text='本地内容';c.nodes=c.nodes.filter(node=>node.id!=='本地删除');c.nodes.push({id:'本地新增'});c.scheduleSave();
    c.onPut=async()=>requests.length===1 ? {ok:false,status:409,async json(){return {detail:{updated_at:2,canvas:record('A',{updated_at:2,title:'远端标题',nodes:[{id:'共同',type:'prompt',text:'原始',x:80},{id:'本地删除'},{id:'远端新增'}]})}};}} : {ok:true,async json(){return {updated_at:3};}};
    await c.saveCanvas();
    assert.equal(requests.length,2);
    const saved=requests[1].payload;
    assert.equal(saved.title,'远端标题');assert.equal(saved.base_updated_at,2);
    assert.deepEqual(new Set(saved.nodes.map(n=>n.id)),new Set(['共同','远端新增','本地新增']));
    assert.equal(saved.nodes.find(n=>n.id==='共同').text,'本地内容');assert.equal(saved.nodes.find(n=>n.id==='共同').x,80);
});

test('保存失败后切换再回来仍保留本地草稿', async () => {
    const {context:c}=harness();await c.openCanvas('A');
    c.onPut=async()=>({ok:false,status:500});c.nodes[0].text='失败的编辑';c.scheduleSave();
    await c.switchCanvasFromSwitcher('B');await c.switchCanvasFromSwitcher('A');
    assert.equal(c.nodes[0].text,'失败的编辑');assert.equal(c.localCanvasDirty,true);
});

test('保存计时器执行后清空句柄，后续远端同步能够应用', async () => {
    const {context:c,timers}=harness();await c.openCanvas('A');c.scheduleSave();
    const timer=timers.get(c.saveTimer);await timer.fn();await tick();
    assert.equal(c.saveTimer,null);
    c.applyRemoteCanvasData(record('A',{updated_at:3,nodes:[{id:'远端同步'}]}));
    assert.equal(c.nodes[0].id,'远端同步');
});

test('HTTP 500 后无需继续编辑也会补存，持续失败时重试有上限', async () => {
    const {context:c,timers,requests}=harness();await c.openCanvas('A');
    c.onPut=async()=>({ok:false,status:500});c.nodes[0].text='保留';c.scheduleSave();
    assert.equal(await c.saveCanvas(),false);
    for(let i=0;i<3;i++){
        const id=c.saveTimer;assert.ok(id);const timer=timers.get(id);timers.delete(id);await timer.fn();
    }
    assert.equal(requests.length,4);assert.equal(c.saveTimer,null);assert.equal(c.localCanvasDirty,true);
    c.onPut=async()=>({ok:true,async json(){return {updated_at:2};}});
    c.nodes[0].text='继续';c.scheduleSave();await timers.get(c.saveTimer).fn();
    assert.equal(c.localCanvasDirty,false);assert.equal(requests.at(-1).payload.nodes[0].text,'继续');
});

test('快速打开逆序返回时只展示最后选择的画布', async () => {
    const {context:c}=harness();const pending=deferred();const fetch=c.fetch;
    c.fetch=(url,options)=>url==='/api/canvases/A' ? pending.promise : fetch(url,options);
    const opening=c.openCanvas('A');await c.openCanvas('B');
    pending.resolve({ok:true,async json(){return {canvas:record('A')};}});await opening;
    assert.equal(c.canvas.id,'B');assert.equal(c.nodes[0].id,'B-node');
});

test('离开后重开同一画布也忽略旧会话的远端同步响应', async () => {
    const {context:c}=harness();await c.openCanvas('A');const pending=deferred();const fetch=c.fetch;
    c.fetch=()=>pending.promise;const syncing=c.syncRemoteCanvasNow();c.fetch=fetch;
    await c.openCanvas('B');await c.openCanvas('A');
    pending.resolve({ok:true,async json(){return {canvas:record('A',{updated_at:99,nodes:[{id:'迟到'}]})};}});
    await syncing;assert.equal(c.nodes[0].id,'A-node');assert.equal(c.lastCanvasUpdatedAt,1);
});

test('保存失败恢复草稿后修改嵌套字段不会改写三方比较基线', async () => {
    const {context:c,records,requests}=harness({A:record('A',{nodes:[{id:'共同',text:'原始',config:{a:1,b:1}}]}),B:record('B')});
    await c.openCanvas('A');c.onPut=async()=>({ok:false,status:500});
    c.nodes[0].text='本地';c.scheduleSave();await c.switchCanvasFromSwitcher('B');
    records.A=record('A',{updated_at:2,nodes:[{id:'共同',text:'原始',config:{a:1,b:2}}]});
    await c.switchCanvasFromSwitcher('A');c.nodes[0].config.a=3;c.scheduleSave();
    let attempt=0;c.onPut=async()=>++attempt===1 ? {ok:false,status:409,async json(){return {detail:{updated_at:3,canvas:record('A',{updated_at:3,nodes:[{id:'共同',text:'原始',config:{a:1,b:4}}]})}};}} : {ok:true,async json(){return {updated_at:4};}};
    await c.saveCanvas();assert.deepEqual(requests.at(-1).payload.nodes[0].config,{a:3,b:4});
});

test('已经重开同一画布时旧会话不能继续重发旧草稿', async () => {
    const {context:c,requests}=harness();await c.openCanvas('A');const pending=deferred();
    c.onPut=()=>pending.promise;c.nodes[0].text='较早编辑';c.scheduleSave();const saving=c.saveCanvas();
    c.nodes[0].text='离开前编辑';c.scheduleSave();await c.openCanvas('B');await c.openCanvas('A');
    c.nodes[0].text='重开后的新编辑';c.scheduleSave();
    pending.resolve({ok:true,async json(){return {updated_at:2};}});await saving;
    assert.equal(requests.length,1);assert.equal(c.nodes[0].text,'重开后的新编辑');assert.equal(c.localCanvasDirty,true);
});

test('409 合并刷新节点后保持正在输入的焦点与选区', async () => {
    const {context:c,requests}=harness();await c.openCanvas('A');
    const active={selectionStart:2,selectionEnd:4,selectionDirection:'forward',scrollTop:12,scrollLeft:0,
        matches(){return true;},closest(){return {dataset:{id:'A-node'},querySelectorAll(){return [active];}};}};
    let focused=false;const restored={focus(){focused=true;},setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;}};
    c.document.activeElement=active;c.nodesEl.querySelector=()=>({querySelectorAll(){return [restored];}});
    c.nodes[0].text='本地';c.scheduleSave();
    c.onPut=async()=>requests.length===1 ? {ok:false,status:409,async json(){return {detail:{updated_at:2,canvas:record('A',{updated_at:2,nodes:[{id:'A-node',type:'prompt',text:'原始',x:80}]})}};}} : {ok:true,async json(){return {updated_at:3};}};
    await c.saveCanvas();assert.equal(focused,true);assert.equal(restored.selectionStart,2);assert.equal(restored.selectionEnd,4);assert.equal(restored.scrollTop,12);
});

test('打开记录更新时间与节点取自同一份快照，不能将新版本套到旧节点', async () => {
    const {context:c,records,requests}=harness();
    c.touchCanvasOpened=async id=>{records[id]=record(id,{updated_at:9,nodes:[{id:'远端最新',text:'远端内容'}]});return {id,updated_at:9};};
    await c.openCanvas('A');c.nodes.push({id:'本地新增'});c.scheduleSave();await c.saveCanvas();
    assert.equal(requests[0].payload.base_updated_at,9);
    assert.deepEqual(requests[0].payload.nodes.map(node=>node.id),['远端最新','本地新增']);
});

test('保存使用当前实际视角，不使用打开时遗留的视角副本', async () => {
    const {context:c,requests}=harness();await c.openCanvas('A');
    c.viewport={x:100,y:220,scale:2};c.scheduleSave();await c.saveCanvas();
    assert.deepEqual(requests[0].payload.viewport,{x:100,y:220,scale:2});
});

test('有本地待保存修改时轮询不会重复下载暂时无法应用的远端整图', async () => {
    const {context:c}=harness();await c.openCanvas('A');c.nodes[0].text='正在输入';c.scheduleSave();
    let reads=0;c.fetch=async url=>{reads++;return {ok:true,async json(){return url.endsWith('/meta') ? {updated_at:2} : {canvas:record('A',{updated_at:2})};}};};
    for(let i=0;i<20;i++) await c.checkRemoteCanvasVersion();
    await c.syncRemoteCanvasNow();
    assert.equal(reads,0);assert.equal(c.nodes[0].text,'正在输入');assert.equal(c.localCanvasDirty,true);
});

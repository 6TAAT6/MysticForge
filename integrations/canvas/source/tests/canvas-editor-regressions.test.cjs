// 直接运行画布保存、运行快照与 LTX 编辑器；只替换 DOM、网络和计时器。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(process.env.CANVAS_SOURCE || path.join(__dirname, '../static/js/canvas.js'), 'utf8');
const timeline = fs.readFileSync(process.env.LTX_SOURCE || path.join(__dirname, '../static/js/ltx-director-timeline.js'), 'utf8');
function productionFunction(name) {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
    return match ? source.slice(match.index, source.indexOf('\n}', match.index) + 2) : '';
}
function contextWith(names, extra={}) {
    const c = vm.createContext({console, window:{}, ...extra});
    vm.runInContext(names.map(productionFunction).join('\n'), c);
    return c;
}
const plain = value => JSON.parse(JSON.stringify(value));
const tick = async () => { for(let i=0; i<12; i++) await Promise.resolve(); };
function deferred(){ let resolve; const promise=new Promise(done=>{resolve=done;}); return {promise,resolve}; }
function ltxNode(){
    return {id:'ltx-A',type:'ltxDirector',durationFrames:120,frameRate:24,durationSeconds:5,
        globalPrompt:'蓝色方块',noiseSeed:12,
        ltxTimelineData:JSON.stringify({segments:[{id:'seg',start:0,length:120,prompt:'原始镜头',type:'text'}],audioSegments:[]}),
        ltxLocalPrompts:'原始镜头',ltxSegmentLengths:'120',ltxGuideStrength:''};
}
function attachEditor(c, node) {
    const editor = Object.create(c.window.CanvasLTXTimelineEditor.prototype);
    Object.assign(editor, {node,_canvasMode:true,timeline:JSON.parse(node.ltxTimelineData),
        updateZoomSliderMax(){},render(){},loadImages(){}});
    editor.commitChanges(true);
    editor._onCanvasCommit=()=>c.scheduleSave();
    node._ltxEditor=editor;
    return editor;
}
function saveHarness(){
    const timers=new Map(), requests=[], statuses=[];
    let sequence=0, renders=0;
    const c=contextWith(['serializableCanvasNode','serializableCanvasNodes','canvasSaveContent','canvasSaveSnapshot',
        'scheduleSave','isCurrentCanvasSaveSession','updateActiveCanvasSaveState','saveCanvas','runCanvasSaveQueue',
        'scheduleCanvasSaveRetry','applyRemoteCanvasData','ltxParseTimeline','ltxRefreshTimelineEditor',
        'ltxSyncConnectedImagesToTimeline','ltxDirectorSyncSeconds'], {
        canvas:null,nodes:[],connections:[],viewport:{x:0,y:0,scale:1},selected:new Set(),
        canvases:[],applyingRemoteCanvas:false,localCanvasDirty:false,saveTimer:null,remoteSyncTimer:null,
        savingCanvasNow:false,saveCanvasAgain:false,canvasSavePromise:null,lastCanvasUpdatedAt:1,
        CANVAS_SAVE_DELAY_MS:1000,canvasSaveUserId:'synthetic-user',canvasSaveAuthBlocked:false,canvasSaveRecoveryPromise:null,
        CANVAS_SAVE_RETRY_DELAYS:[1000,3000,10000],CLIENT_ID:'验收',
        activeCanvasSaveSession:null,currentCanvasTitle:null,currentCanvasTime:null,
        setTimeout(fn){const id=++sequence;timers.set(id,fn);return id;},clearTimeout(id){timers.delete(id);},
        setStatus(value){statuses.push(value);},tr(value){return value;},
        resetCascadeRuntimeState(){},resetTransientRunState(){},sanitizeConnections(){},pruneMissingComfyWorkflows(){},
        localViewportForCanvas(id,v){return v;},renderCanvasList(){},renderCanvasSwitcherMenu(){},resumeCanvasImageTasks(){},
        async refreshMissingCanvasAssets(){},syncRemoteCanvasNow(){},orderedSources(n,s){return s;},generatorSources(){return [];},
        imageRefsOnly(refs){return refs;},nodesEl:{querySelector(){return null;}},CSS:{escape:v=>v},
        document:{hidden:false,getElementById(){return {};}},formatCanvasTime:String,
        async fetch(url,options){requests.push({url,method:options.method,body:JSON.parse(options.body)});return {ok:true,async json(){return {updated_at:2};}};}
    });
    vm.runInContext(timeline,c);
    c.render=()=>{
        renders++;
        for(const node of c.nodes){
            if(node.type!=='ltxDirector') continue;
            c.ltxSyncConnectedImagesToTimeline(node);
            if(!node._ltxEditor) attachEditor(c,node);
        }
    };
    c.canvas={id:'A',title:'画布 A',nodes:[ltxNode()],connections:[],logs:[],updated_at:1};
    c.nodes=c.canvas.nodes;
    c.activeCanvasSaveSession={id:'A',record:c.canvas,dirty:false,version:0,retries:0,updatedAt:1,baseline:c.canvasSaveSnapshot()};
    c.canvasSaveSessions=new Map([['A',c.activeCanvasSaveSession]]);
    return {c,timers,requests,statuses,renders:()=>renders};
}

test('LTX 运行快照保留镜头和种子，排除循环引用与临时运行状态',()=>{
    const c=contextWith(['serializableCanvasNode','runSnapshot']);
    const node=ltxNode();node._ltxEditor={node};node.running=true;node.inputs=['输入'];
    const run=c.runSnapshot(node,'验收',[{url:'/assets/a.png',name:'参考'}]);
    assert.equal(run.node.ltxTimelineData,node.ltxTimelineData);
    assert.equal(run.node.noiseSeed,12);
    assert.equal(run.node._ltxEditor,undefined);assert.equal(run.node.running,undefined);assert.equal(run.node.inputs,undefined);
    assert.deepEqual(plain(run.refs),[{url:'/assets/a.png',name:'参考'}]);
    run.node.noiseSeed=23;assert.equal(node.noiseSeed,12);
});

test('真实 LTX 运行入口可构建请求并到达 ComfyUI 队列，后端错误按原入口展示',async()=>{
    const {c}=saveHarness();attachEditor(c,c.nodes[0]);const requests=[],errors=[],logs=[];
    const out={id:'output',type:'output',_pending:[]};
    Object.assign(c,{
        cascadeTargetIdFromOptions:()=> '',clearStuckGeneratorRunning(){},outputForNode:()=>out,uid:()=> 'pending',
        makePendingForRun:(id,run)=>({id,run}),refreshRunNodes(){},collectRunMeta:()=>({runMs:1}),
        addGenerationLog:entry=>logs.push(entry),showErrorModal:message=>errors.push(message),isCascadeAbortError:()=>false,
        LTX_DIRECTOR_WF_NODE:'director',LTX_DIRECTOR_SEED_NODE:'seed',LTX_DIRECTOR_WORKFLOW:'ltx.json',
        runQueuedComfyGenerate:async request=>{requests.push(request);return {error:'ComfyUI 测试终态'};}
    });
    vm.runInContext(['runSnapshot','runLTXDirectorNode','ltxFlushTimelineToNode','ltxDirectorTimelineSegments',
        'ltxDirectorBuildTimelinePayload','ltxBuildContiguousRelay','requestMetaFromResult'].map(productionFunction).join('\n'),c);
    await c.runLTXDirectorNode('ltx-A');
    assert.equal(requests.length,1);assert.equal(requests[0].prompt,'蓝色方块');
    assert.equal(requests[0].params.seed.noise_seed,12);
    assert.equal(requests[0].params.director.local_prompts,'原始镜头');
    assert.equal(JSON.parse(requests[0].params.director.timeline_data).segments[0].length,120);
    assert.deepEqual(errors,['ComfyUI 测试终态']);assert.equal(logs[0].error,'ComfyUI 测试终态');
    assert.equal(out._pending.length,0);assert.equal(c.nodes[0].running,false);
});

test('LTX 相同时间轴重绘不标记保存，真实镜头编辑仍发出 PUT',async()=>{
    const {c,timers,requests}=saveHarness();const editor=attachEditor(c,c.nodes[0]);
    editor.commitChanges(true);editor.commitChanges(true);
    assert.equal(c.localCanvasDirty,false);assert.equal(timers.size,0);
    editor.timeline.segments[0].prompt='修改后的镜头';editor.commitChanges(true);
    assert.equal(c.localCanvasDirty,true);
    await c.saveCanvas();
    assert.equal(requests.length,1);assert.equal(requests[0].method,'PUT');
    assert.equal(JSON.parse(requests[0].body.nodes[0].ltxTimelineData).segments[0].prompt,'修改后的镜头');
});

test('含 LTX 的远端画布应用与异步补资源重绘不会产生保存回声',async()=>{
    const {c,timers,requests}=saveHarness();
    c.applyRemoteCanvasData({id:'A',title:'画布 A',nodes:[ltxNode()],connections:[],logs:[],updated_at:2});
    await tick();
    assert.equal(c.localCanvasDirty,false);assert.equal(timers.size,0);assert.equal(requests.length,0);
});

test('切换画布后，迟到的远端补资源不再重绘新画布',async()=>{
    const {c,renders}=saveHarness();const assets=deferred();c.refreshMissingCanvasAssets=()=>assets.promise;
    c.applyRemoteCanvasData({id:'A',title:'画布 A',nodes:[ltxNode()],connections:[],logs:[],updated_at:2});
    const before=renders();c.canvas={id:'B',title:'画布 B'};c.nodes=[];
    assets.resolve();await tick();assert.equal(renders(),before);
});

test('等待远端资源期间的真实编辑仍会保存，异步重绘不会清掉脏状态',async()=>{
    const {c,requests}=saveHarness();const assets=deferred();c.refreshMissingCanvasAssets=()=>assets.promise;
    c.applyRemoteCanvasData({id:'A',title:'画布 A',nodes:[ltxNode()],connections:[],logs:[],updated_at:2});
    const editor=c.nodes[0]._ltxEditor;editor.timeline.segments[0].prompt='等待资源期间修改';editor.commitChanges(true);
    assets.resolve();await tick();assert.equal(c.localCanvasDirty,true);
    assert.equal(await c.saveCanvas(),true);
    assert.equal(requests.length,1);assert.equal(requests[0].body.nodes[0].ltxLocalPrompts,'等待资源期间修改');
    assert.equal(c.applyingRemoteCanvas,false);
});

function clipboardHarness(){
    const handlers={},statuses=[];let id=0;
    const c=contextWith(['serializableCanvasNode','serializableCanvasNodes','copySelectedNodes','pasteNodes',
        'cloneNode','clipboardNodeCount','selectedWorkflowPayload','copyContextNodesToSystemClipboard'],{
        canvas:{id:'A'},nodes:[{id:'p1',type:'prompt',text:'待复制的提示词',x:0,y:0}],connections:[],selected:new Set(['p1']),
        document:{activeElement:null},clipboard:null,lastMouseBoard:{x:50,y:80},
        uid:prefix=>`${prefix}-${++id}`,pushUndo(){},refreshCanvasClipboardButtons(){},syncGeneratorInputs(){},
        sanitizeConnections(){},render(){},scheduleSave(){},setStatus:value=>statuses.push(value),
        canvasCopyNodesToolbar:{addEventListener(type,fn){handlers.copy=fn;}},
        canvasPasteNodesToolbar:{addEventListener(type,fn){handlers.paste=fn;}}
    });
    const start=source.indexOf("canvasCopyNodesToolbar?.addEventListener('click'");
    vm.runInContext(source.slice(start,source.indexOf('canvasHelpToggle?.',start)),c);
    return {c,handlers,statuses};
}
test('顶部复制粘贴保留节点内容，并正常显示完成提示',()=>{
    const {c,handlers,statuses}=clipboardHarness();
    handlers.copy();handlers.paste();
    assert.equal(c.nodes.length,2);assert.equal(c.nodes[1].text,'待复制的提示词');
    assert.notEqual(c.nodes[1].id,'p1');assert.ok(statuses.some(v=>v.includes('已复制')));assert.ok(statuses.some(v=>v.includes('已粘贴')));
});
test('提示词输入框右键保留浏览器原生菜单，节点其他区域继续使用画布菜单',()=>{
    const c=contextWith(['isEditableTarget','canvasAllowsNativeContextMenu'],{document:{}});
    assert.equal(c.canvasAllowsNativeContextMenu({tagName:'TEXTAREA'}),true);
    assert.equal(c.canvasAllowsNativeContextMenu({tagName:'INPUT'}),true);
    assert.equal(c.canvasAllowsNativeContextMenu({isContentEditable:true}),true);
    assert.equal(c.canvasAllowsNativeContextMenu({tagName:'DIV'}),false);
});
test('系统剪贴板复制成功和失败都能显示对应提示',async()=>{
    for(const succeeds of [true,false]){
        const {c,statuses}=clipboardHarness();let text='';
        c.copyTextToClipboard=async value=>{text=value;return succeeds;};
        await c.copyContextNodesToSystemClipboard();
        assert.equal(JSON.parse(text).nodes[0].text,'待复制的提示词');
        assert.ok(statuses.at(-1).includes(succeeds?'已复制':'失败'));
    }
});
test('右键复制节点实际写入剪贴板，并沿用现有完成提示',async()=>{
    const {c,statuses}=clipboardHarness();const copyButton={dataset:{nodeContext:'copy'}};
    Object.assign(c,{canvasContextMenu:{classList:{add(){}},setAttribute(){},querySelectorAll(){return [copyButton];}},
        closeCreateMenu(){},refreshSelectionVisuals(){},screenToWorld:()=>({x:0,y:0}),groupableSelectedCanvasNodes:()=>[],
        canvasShortcutModLabel:()=> '⌘',canvasShortcutChord:()=> '',canvasShortcutPlatform:'mac',
        placeFloatingMenu(){},closeCanvasContextMenu(){}});
    vm.runInContext(productionFunction('openNodeContextMenu'),c);
    assert.equal(c.openNodeContextMenu('p1',10,20),true);
    await copyButton.onclick({preventDefault(){},stopPropagation(){}});
    assert.equal(c.clipboard.nodes[0].text,'待复制的提示词');assert.ok(statuses.at(-1).includes('已复制'));
});

function dimensionHarness(outputs, preview=true){
    const label={textContent:''};
    const c=contextWith(['normalizedPendingPreviewSize','latestGeneratedOutputItem','outputUrlValue','referenceImageResolutionLabel'],{
        node:{id:'g',generatedOutputs:outputs,ratio:'16:9',resolution:'2k'},
        generatedImage:{naturalWidth:1024,naturalHeight:512},nodesEl:{querySelector(){return label;}},CSS:{escape:v=>v},
        isCanvasPreviewImage:()=>preview,apiImageSize:()=> '2048x1152',parseSizePair:()=>({width:2048,height:1152})
    });
    const start=source.indexOf('        const syncGeneratedDimensions =');
    const stop=source.indexOf("        generatedImage.addEventListener('load'",start);
    vm.runInContext(`${source.slice(start,stop)};globalThis.syncDimensions=syncGeneratedDimensions;`,c);
    return {c,label};
}
test('生成图片的缩略图加载后，标签仍显示原图的 1774 x 887',()=>{
    const {c,label}=dimensionHarness([{url:'/api/storage-files/generated/a.png',width:1774,height:887}]);
    c.syncDimensions();assert.equal(label.textContent,'1774 x 887');
});
test('仅 natural_w/natural_h 的原图元数据也优先于预览尺寸',()=>{
    const {c,label}=dimensionHarness([{url:'/assets/a.png',natural_w:2400,natural_h:1600,width:1200,height:800}]);
    assert.equal(c.referenceImageResolutionLabel(c.node),'2400 x 1600');
    c.syncDimensions();assert.equal(label.textContent,'2400 x 1600');
});
test('旧结果缺少原图元数据时不把缩略图或请求规格当作真实尺寸',()=>{
    const {c,label}=dimensionHarness(['/assets/legacy.png']);
    c.syncDimensions();assert.equal(label.textContent,'--');
});

test('生成规格不符时保留原图及成功状态，并把请求与实际规格记录为警告',()=>{
    const run={node:{id:'g',apiProvider:'test'},nodeType:'generator',prompt:'验收'};
    const pending={id:'p',startedAt:1000,run};
    const out={id:'o',type:'output',images:[],_pending:[pending]};
    const gen={id:'g',type:'generator',generatedOutputs:[],ratio:'16:9',resolution:'2k'};
    const c=contextWith(['completeCanvasImageTask','requestMetaFromResult','imageOutputsFromResult',
        'outputUrlValue','appendOutputImages','mergeGeneratedOutputs','addGenerationLog','imageOutputSizeWarning'],{
        canvas:{id:'A',logs:[]},nodes:[gen,out],findPendingTask:()=>({out,pending}),nowMs:()=>32000,
        canvasResultPartialError:()=>'',playGenerationCompleteSound(){},uid:()=> 'log-1',
        runPlatformLabel:()=> '验收平台',runTaskLabel:()=> '验收模型',refreshRunNodes(){},scheduleSave(){},
        syncConnectedOutputsFromGenerated(){},refreshConnectedReferenceImageNodes(){},mediaKindForOutputItem:()=> 'image',
        setStatus(){},showErrorModal(){throw new Error('规格不符不应触发失败重试入口');}
    });
    const item={url:'/assets/original.png',width:1774,height:887,requested_width:2048,requested_height:1152,size_matched:false};
    c.completeCanvasImageTask('task-1',{image_items:[item]});
    assert.equal(gen.runStatus,'done');assert.equal(gen.ratio,'16:9');assert.equal(gen.resolution,'2k');
    assert.equal(out.images[0].url,'/assets/original.png');assert.equal(out.images[0].size_matched,false);
    const log=c.canvas.logs[0];assert.equal(log.status,'success');assert.equal(log.outputs[0].url,item.url);
    assert.equal(typeof log.warning,'string');
    assert.ok(log.warning.includes('2048'));assert.ok(log.warning.includes('1152'));
    assert.ok(log.warning.includes('1774'));assert.ok(log.warning.includes('887'));
});

test('规格不符显示在原有运行状态与日志里，旧日志同样能够提示',()=>{
    const item={url:'/assets/a.png',width:1774,height:887,requested_width:2048,requested_height:1152,size_matched:false};
    const list={innerHTML:'',querySelectorAll(){return [];}};
    const c=contextWith(['imageOutputSizeWarning','renderCanvasLog','outputUrlValue'],{
        node:{runStatus:'done',generatedOutputs:[item]},showStatus:true,
        canvas:{logs:[{status:'success',outputs:[item],createdAt:1000,request:{},prompt:'验收',runMs:31000}]},
        document:{getElementById(){return list;}},escapeHtml:String,escapeAttr:String,formatRunDuration:()=> '31s',
        logTaskLabel:()=> '验收模型',langIsEn:()=>false,tr:()=> '成功',isMissingAssetUrl:()=>false,
        mediaKindForOutputItem:()=> 'image',canvasPreviewImgHtml:()=> '<img>',bindCanvasPreviewImageFallbacks(){},refreshIcons(){}
    });
    const start=source.indexOf('    const statusHtml = showStatus ?');
    vm.runInContext(`${source.slice(start,source.indexOf('    const referenceTitleIcon',start))};globalThis.statusMarkup=statusHtml;`,c);
    assert.ok(c.statusMarkup.includes('规格不符'));assert.ok(c.statusMarkup.includes('done'));
    c.renderCanvasLog();assert.ok(list.innerHTML.includes('规格不符'));
    assert.ok(list.innerHTML.includes('1774'));assert.ok(list.innerHTML.includes('2048'));
    assert.equal(c.node.runStatus,'done');
});

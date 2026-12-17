// 执行生产渲染和事件函数，使用合成节点验证 DOM、输入和连线，不连接服务器。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {JSDOM} = require(process.env.JUBAO_DOM_MODULE || 'jsdom');
const source = fs.readFileSync(process.env.SMART_CANVAS_SOURCE || path.join(__dirname, '../static/js/smart-canvas.js'), 'utf8');
function functions(names) {
    return names.map(name => {
        const start = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
        if(!start) return '';
        return source.slice(start.index, source.indexOf('\n}', start.index) + 2);
    }).join('\n');
}
const renderFunctions = ['render', 'renderSmartNodeHtml', 'smartNodeRenderKey', 'smartRenderContext', 'patchSmartNodeElement', 'smartNodeContentIsActive', 'decorateSmartNodeElement', 'bindNodeEvents', 'bindPromptNodeControls', 'bindLoopNodeControls', 'renderConnections', 'smartConnectionItems', 'smartConnectionMarkup', 'smartConnectionStyle', 'smartConnectionGeometry', 'refreshConnectionLayer', 'updateSmartConnectionGeometry', 'bindConnectionEvents', 'refreshIcons'];
function harness() {
    const dom = new JSDOM('<body><div id="world"><div id="composer"><div id="promptInput" contenteditable="true"></div></div></div></body>', {pretendToBeVisual:true});
    const {document} = dom.window; const world = document.getElementById('world');
    const paints = [], timers = [], frames = [];
    const ctx = {
        window:dom.window, document, world, composer:document.getElementById('composer'), promptInput:document.getElementById('promptInput'),
        nodes:[], canvas:{connections:[]}, SMART_LOG_PREVIEW_NODE_ID:'log-preview', selectedId:'', selectedIds:[], selectedImage:{nodeId:'',index:-1},
        smartRenderedNodes:new Map(), smartPreviewVisibilityObserver:null, observeSmartPreviewImages(){}, smartConnectionState:{items:new Map(), adjacent:new Map(), byId:new Map()},
        smartWorkflowTransferModal:null, dragState:null, resizeState:null, portDragState:null, llmInstructionResizeState:null, promptSplitResizeState:null,
        thumbDragState:null, smartCascadeRunPath:null, loopInsertPreview:null, connectionLayerRaf:0,
        smartCascadeAnyRunning:()=>false, smartCascadeSilentSelection:false, suppressNodeClickUntil:0,
        setTimeout(fn){timers.push(fn);return timers.length;}, requestAnimationFrame(fn){frames.push(fn);return frames.length;}, cancelAnimationFrame(){},
        CSS:{escape:value=>value}, selectedNodeIds:()=>ctx.selectedIds.length ? ctx.selectedIds : ctx.selectedId ? [ctx.selectedId] : [],
        isNodeSelected:id=>ctx.selectedId===id || ctx.selectedIds.includes(id), isSmartGroupNode:n=>n?.type==='smart-group',
        isSmartGroupCompactMember:()=>false, isHistoryGroupNode:()=>false, nodeScale:()=>1,
        imageLayout:(imgs,scale,node)=>({width:node.w||100,height:node.h||100}),
        nodeRect:node=>({x:node.x||0,y:node.y||0,width:node.w||100,height:node.h||100}),
        nodeBodyHtml(node){paints.push(node.id);return node.type==='smart-prompt' ? `<textarea class="prompt-node-text">${node.text||''}</textarea>` : node.type==='smart-loop' ? `<input data-loop-number-input="count" value="${node.count||1}">` : `<img src="${node.images?.[0]?.url||'/a.png'}"><span>${node.text||''}</span>`;},
        smartNodeToolbarHtml:()=>'', smartGroupToolbarHtml:()=>'', runTimePillHtml:()=>'', smartNodeHasLiveMedia:()=>false,
        rememberInlineVideoActivations(){}, captureMediaPlaybackStates:()=>new Map(), restoreMediaPlaybackStates(){}, transplantSmartMediaElements(){},
        updateComposer(){}, renderMinimap(){}, bindSmartPreviewImageFallbacks(){}, syncSmartSelectedImageResolution(){}, measureSmartNodeImages(){}, refreshRunTimerPills(){},
        escapeHtml:String, escapeAttr:String, tr:String, updateSmartWorkflowTransferMeta(){},
        cascadeConnectionKeys:()=>new Set(), smartCascadeEdgeState:()=>'',
        smartGroupScopeId(id){const owner=ctx.nodes.find(n=>n.type==='smart-group' && n.items?.includes(id));return owner?.id || (ctx.nodes.find(n=>n.id===id)?.type==='smart-group'?id:'');},
        bindScrollableText(){}, promptNodeSplitExtraHeight:()=>0, refreshPromptNodeSegmentsUi(){}, scheduleSave(){ctx.saved++;}, saved:0,
        smartLoopCount:node=>node.count, smartLoopEditorText:el=>el.value||'',
        disconnectConnections(value){ctx.disconnected=String(value);},
    };
    vm.createContext(ctx); vm.runInContext(functions(renderFunctions),ctx);
    return {ctx,dom,world,paints,timers,frames};
}
const image = (id, x=0) => ({id,type:'smart-image',x,y:0,images:[{url:`/${id}.png`}]});
test('无变化渲染保留所有节点、图片与事件宿主，位置更新不重新生成节点内容',()=>{
    const h=harness(); h.ctx.nodes=[image('a'),image('b')]; h.ctx.render();
    const a=h.world.querySelector('[data-id="a"]'),b=h.world.querySelector('[data-id="b"]'), img=a.querySelector('img');
    h.paints.length=0;h.ctx.nodes[0].x=220;h.ctx.render();
    assert.equal(h.world.querySelector('[data-id="a"]'),a);assert.equal(a.querySelector('img'),img);
    assert.equal(h.world.querySelector('[data-id="b"]'),b);assert.equal(a.style.left,'220px');assert.deepEqual(h.paints,[]);
});
test('单个任务结果更新只改变自身内容，无关节点没有任何 DOM 增删',()=>{
    const h=harness();h.ctx.nodes=[image('a'),image('b'),image('c')];h.ctx.render();
    const b=h.world.querySelector('[data-id="b"]'), c=h.world.querySelector('[data-id="c"]');
    const observer=new h.dom.window.MutationObserver(()=>{});observer.observe(c,{childList:true,subtree:true});
    h.paints.length=0;h.ctx.nodes[1].images=[{url:'/new-result.png'}];h.ctx.render();
    assert.equal(h.world.querySelector('[data-id="b"]'),b);assert.equal(b.querySelector('img').getAttribute('src'),'/new-result.png');
    assert.equal(h.world.querySelector('[data-id="c"]'),c);assert.equal(observer.takeRecords().length,0);assert.deepEqual(h.paints,['b']);
});
test('中文输入期间晚到结果和同 ID 对象替换不会打断焦点，输入写入新对象',()=>{
    const h=harness();const prompt={id:'prompt',type:'smart-prompt',text:'原文',images:[]};h.ctx.nodes=[prompt,image('b')];h.ctx.render();
    const textarea=h.world.querySelector('textarea');textarea.focus();textarea.value='中文正在输入';textarea.dispatchEvent(new h.dom.window.Event('input',{bubbles:true}));
    const latest={...prompt};h.ctx.nodes=[latest,{...h.ctx.nodes[1],images:[{url:'/done.png'}]}];h.ctx.render();
    assert.equal(h.dom.window.document.activeElement,textarea);assert.equal(textarea.value,'中文正在输入');
    textarea.value='输入完成';textarea.dispatchEvent(new h.dom.window.Event('input',{bubbles:true}));
    assert.equal(latest.text,'输入完成');assert.equal(prompt.text,'中文正在输入');
});
test('循环控件复用后写入当前同 ID 对象，重复渲染不会重复登记保存',()=>{
    const h=harness();const original={id:'loop',type:'smart-loop',count:2,images:[]};h.ctx.nodes=[original];h.ctx.render();
    const input=h.world.querySelector('input');h.ctx.nodes=[{...original}];h.ctx.render();h.ctx.render();
    const currentInput=h.world.querySelector('input');assert.equal(currentInput,input);input.value='8';input.dispatchEvent(new h.dom.window.Event('input',{bubbles:true}));
    assert.equal(h.ctx.nodes[0].count,8);assert.equal(original.count,2);assert.equal(h.ctx.saved,1);
});
test('分组背板保持在成员之前，删除与撤销恢复不残留缓存内容',()=>{
    const h=harness();h.ctx.nodes=[image('a'),{id:'group',type:'smart-group',items:['a'],images:[]}];h.ctx.render();
    assert.deepEqual([...h.world.querySelectorAll('.image-node')].map(el=>el.dataset.id),['group','a']);
    h.ctx.nodes=h.ctx.nodes.filter(n=>n.id!=='a');h.ctx.render();assert.equal(h.world.querySelector('[data-id="a"]'),null);
    h.ctx.nodes.push({...image('a'),text:'撤销恢复内容'});h.ctx.render();assert.match(h.world.querySelector('[data-id="a"]').textContent,/撤销恢复内容/);
});
test('拖动一个节点只计算其关联线，无关连线元素保持原对象',()=>{
    const h=harness();h.ctx.nodes=[image('a'),image('b',200),image('c',400),image('d',600)];h.ctx.canvas.connections=[{from:'a',to:'b',kind:'input'},{from:'c',to:'d',kind:'flow'}];h.ctx.render();
    const svg=h.world.querySelector('.connection-layer'),unchanged=svg.querySelector('.conn-line[data-conn-index="1"]');
    let measures=0;const rect=h.ctx.nodeRect;h.ctx.nodeRect=n=>{measures++;return rect(n);};h.ctx.nodes[0].x=50;
    h.ctx.refreshConnectionLayer(new Set(['a']));
    assert.equal(h.world.querySelector('.connection-layer'),svg);assert.equal(svg.querySelector('.conn-line[data-conn-index="1"]'),unchanged);assert.equal(measures,2);
    assert.match(svg.querySelector('.conn-line[data-conn-index="0"]').getAttribute('d'),/^M150 /);
});
test('分组合并连线保留原 index 列表，刷新后剪断只触发一次',()=>{
    const h=harness();h.ctx.nodes=[image('a'),image('b'),image('c'),{id:'group',type:'smart-group',items:['b','c'],x:400,images:[]}];
    h.ctx.canvas.connections=[{from:'a',to:'b',kind:'input'},{from:'a',to:'c',kind:'input'},{from:'b',to:'c',kind:'input'}];h.ctx.render();h.ctx.refreshConnectionLayer();h.ctx.refreshConnectionLayer();
    const paths=h.world.querySelectorAll('.conn-line');assert.equal(paths.length,1);assert.equal(paths[0].dataset.connIndex,'0,1');
    let calls=0;h.ctx.disconnectConnections=value=>{calls++;assert.equal(value,'0,1');};h.world.querySelector('.conn-cut').dispatchEvent(new h.dom.window.MouseEvent('click',{bubbles:true}));assert.equal(calls,1);
});
module.exports={harness,image};
test('高频鼠标移动按一帧合并，鼠标释放前强制应用最后位置',()=>{
    const h=harness();const seen=[];h.ctx.handleSmartPointerMove=e=>seen.push(e.clientX);
    Object.assign(h.ctx,{smartPointerMoveRaf:0,smartPendingPointerMove:null,dragState:{id:'a'},connectionEraseState:null,panState:null});
    vm.runInContext(functions(['flushSmartPointerMove']),h.ctx);
    const binding=source.match(/^window\.onmousemove = [\s\S]*?^};/m)[0];vm.runInContext(binding,h.ctx);
    assert.equal(typeof h.ctx.flushSmartPointerMove,'function','鼠标释放必须能够提交最后一帧');
    for(const clientX of [10,20,30]) h.ctx.window.onmousemove({clientX,preventDefault(){}});
    assert.equal(h.frames.length,1);assert.deepEqual(seen,[]);
    h.ctx.flushSmartPointerMove();assert.deepEqual(seen,[30]);
});
test('同一帧多节点位移合并关联线刷新，rAF时间参数不会被误作节点集合',()=>{
    const h=harness(),seen=[];Object.assign(h.ctx,{interactionLayerRaf:0,smartInteractionChangedIds:new Set(),smartInteractionFullRefresh:false});
    h.ctx.refreshConnectionLayer=ids=>seen.push(ids ? Array.from(ids) : null);
    vm.runInContext(functions(['scheduleConnectionLayerRefresh','scheduleInteractionLayerRefresh']),h.ctx);
    h.ctx.scheduleInteractionLayerRefresh(['a']);h.ctx.scheduleInteractionLayerRefresh(['b']);assert.equal(h.frames.length,1);h.frames.shift()(123);
    assert.deepEqual(seen,[['a','b']]);h.ctx.scheduleConnectionLayerRefresh();h.frames.shift()(456);assert.equal(seen[1],null);
});
test('点击节点按钮后的内容立即更新，焦点保护只作用于输入编辑器',()=>{
    const h=harness();h.ctx.nodeBodyHtml=node=>`<button>${node.text}</button>`;h.ctx.nodes=[{...image('a'),text:'原状态'}];h.ctx.render();
    h.world.querySelector('.node-body button').focus();h.ctx.nodes[0].text='已切换';h.ctx.render();assert.equal(h.world.querySelector('.node-body button').textContent,'已切换');
});
test('小地图在节点和视口未变时保留 DOM，节点移动后正确刷新几何',()=>{
    const h=harness();const content=h.dom.window.document.createElement('div');content.innerHTML='<div id="minimapViewport"></div>';h.dom.window.document.body.append(content);
    Object.assign(h.ctx,{minimapContent:content,minimapViewport:content.firstElementChild,smartArrangeBtn:null,viewport:{x:0,y:0,scale:1},shell:{clientWidth:1280,clientHeight:900},smartMinimapState:null});
    h.ctx.nodes=[image('a')];vm.runInContext(functions(['renderMinimap']),h.ctx);h.ctx.renderMinimap();const el=content.querySelector('.minimap-node');h.ctx.renderMinimap();assert.equal(content.querySelector('.minimap-node'),el);
    h.ctx.nodes[0].x=500;h.ctx.renderMinimap();assert.notEqual(content.querySelector('.minimap-node'),el);
});
test('节点内容更新继续复用正在播放的媒体宿主和时间位置',()=>{
    const h=harness();vm.runInContext(functions(['transplantSmartMediaElements','captureMediaPlaybackState','restoreMediaPlaybackState']),h.ctx);
    h.ctx.nodeBodyHtml=node=>`<div class="image-wrap" data-media-signature="video:/original.mp4"><video src="/original.mp4" data-url="/original.mp4"></video><span>${node.text||''}</span></div>`;
    h.ctx.nodes=[image('a')];h.ctx.render();const video=h.world.querySelector('video');video.currentTime=13.5;h.ctx.nodes[0].text='任务状态更新';h.ctx.render();
    assert.equal(h.world.querySelector('video'),video);assert.equal(video.currentTime,13.5);
});
test('切换现有语言设置会刷新节点提示，未修改节点数据也不会显示旧语言',()=>{
    const h=harness();let language='zh';h.ctx.window.StudioI18n={lang:()=>language};h.ctx.tr=key=>key==='smart.hintSingle' ? (language==='zh'?'双击预览':'Double click') : key;
    h.ctx.nodes=[image('a')];h.ctx.render();const host=h.world.querySelector('.image-node');assert.equal(host.querySelector('.node-hint').textContent,'双击预览');language='en';h.ctx.render();
    assert.equal(h.world.querySelector('.image-node'),host);assert.equal(host.querySelector('.node-hint').textContent,'Double click');
});
test('默认提供商配置变化后的提示词与循环内容重新计算，现有图片保持原图地址',()=>{
    const h=harness();let model='旧配置';h.ctx.nodeBodyHtml=node=>node.type==='smart-prompt'||node.type==='smart-loop' ? `<span>${model}</span>` : `<img src="${node.images[0].url}">`;
    h.ctx.nodes=[{id:'prompt',type:'smart-prompt',images:[]},{id:'loop',type:'smart-loop',images:[]},image('a')];h.ctx.render();const img=h.world.querySelector('[data-id="a"] img');model='新配置';h.ctx.render();
    assert.equal(h.world.querySelector('[data-id="prompt"] .node-body').textContent,'新配置');assert.equal(h.world.querySelector('[data-id="loop"] .node-body').textContent,'新配置');assert.equal(h.world.querySelector('[data-id="a"] img'),img);assert.equal(img.getAttribute('src'),'/a.png');
});
test('预览缺图的原图回退直接更新媒体，普通缓存刷新不重置回退结果',()=>{
    const h=harness();vm.runInContext(functions(['bindSmartPreviewImageFallbacks']),h.ctx);h.ctx.nodeBodyHtml=()=>'<img data-preview-src="/preview.png" data-original-src="/original.png" src="/preview.png">';h.ctx.nodes=[image('a')];h.ctx.render();
    const img=h.world.querySelector('img');img.dispatchEvent(new h.dom.window.Event('error'));assert.equal(img.getAttribute('src'),'/original.png');h.ctx.render();assert.equal(h.world.querySelector('img'),img);assert.equal(img.getAttribute('src'),'/original.png');
});
for(const mode of ['resizeState','llmInstructionResizeState','promptSplitResizeState'])test(`${mode}无几何变化释放后仍补回延期内容，不新增保存或撤销步骤`,()=>{
    const h=harness(),node={...image('a'),w:100,h:100,text:'等待结果'};
    h.ctx.nodes=[node];h.ctx.render();let commits=0,discards=0;
    Object.assign(h.ctx,{connectionEraseState:null,promptResizeState:null,selectionState:null,
        previewCompareDrag:false,panoramaState:{drag:null},previewPanDrag:null,imageEditPanDrag:null,cropDrag:null,
        panState:null,smartMinimapDrag:false,flushSmartPointerMove(){},
        discardPendingUndo(){discards++;},commitPendingUndo(){commits++;},
        promptLlmInstructionHeight:()=>80,promptNodeSplitPreviewHeight:()=>80});
    h.ctx[mode]={id:'a',startW:100,startH:mode==='resizeState'?100:80};
    node.text='已收到任务结果';h.ctx.render();
    assert.equal(h.world.querySelector('.node-body span').textContent,'等待结果');
    const mouseup=source.match(/^window\.onmouseup = [\s\S]*?^};/m)[0];vm.runInContext(mouseup,h.ctx);
    h.ctx.window.onmouseup({clientX:0,clientY:0});
    assert.equal(h.world.querySelector('.node-body span').textContent,'已收到任务结果');
    assert.equal(h.ctx.smartRenderedNodes.get('a').deferred,false);assert.equal(h.ctx[mode],null);
    assert.equal(commits,0);assert.equal(discards,1);assert.equal(h.ctx.saved,1,'只保留原有mouseup的一次保存安排');
});

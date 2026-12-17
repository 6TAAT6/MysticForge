const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {JSDOM}=require(process.env.JUBAO_DOM_MODULE || 'jsdom');
const source=fs.readFileSync(process.env.CANVAS_SOURCE || path.join(__dirname,'../static/js/canvas.js'),'utf8');
const perf=require('../static/js/canvas-performance.js');
function load(names,extra={}){
    const dom=new JSDOM('<div id="nodes"></div>');
    const c=vm.createContext({window:dom.window,document:dom.window.document,console,Map,Set,WeakMap,
        canvasNodeMeasuredSizes:new WeakMap(),canvasNodeRenderer:null,canvasRenderEpoch:0,
        viewport:{x:0,y:0,scale:1},board:{clientWidth:1000,clientHeight:700},nodesEl:dom.window.document.querySelector('#nodes'),
        selected:new Set(),nodes:[],dragNode:null,resizeNode:null,canvas:{id:'c'},
        mediaKindForNode:()=> 'image',referenceImageStageSize:()=>({width:360,height:200}),
        isMissingAssetUrl:()=>false,referenceImagePending:()=>null,
        safeViewportScale:v=>Number(v)||1,canvasImageEditorIsOpen:()=>false,
        generatedImageRefs:n=>n.generatedOutputs||[],referenceImageConnectionInputs:()=>[],
        generatorSources:()=>[],
        canvasShouldDeferControls:()=>false,
        canvasElementNodeLabel:n=>n.title||n.name||n.id,langIsEn:()=>false,
        serializableCanvasNode:n=>({...n}),isReferenceHiddenOutput:()=>false,
        ...extra});
    c.window.CanvasRenderPerformance=perf;
    for(const name of names){const match=new RegExp('^function '+name+'\\(','m').exec(source);assert.ok(match,'缺少显示层实现 '+name);vm.runInContext(source.slice(match.index,source.indexOf('\n}',match.index)+2),c);}
    return {c,dom};
}
const visibilityNames=['canvasNodeGeometryKey','canvasCompactNodeSize','canvasCanCompactNode','canvasSelectedFamilyIds','canvasShouldCompactNode'];
test('低倍浏览延后隐藏的图片生成控件，选中或运行时立即恢复',()=>{
    const {c}=load(['canvasShouldDeferControls']);const node={id:'g',type:'generator',referenceNodeKind:'image'};
    c.viewport.scale=.22;assert.equal(c.canvasShouldDeferControls(node),true);c.selected.add('g');assert.equal(c.canvasShouldDeferControls(node),false);
    c.selected.clear();node.running=true;assert.equal(c.canvasShouldDeferControls(node),false);node.running=false;c.viewport.scale=1;assert.equal(c.canvasShouldDeferControls(node),false);
});
test('屏外节点仅在尺寸已知且未选中/未编辑/未运行时简化',()=>{
    const {c}=load(visibilityNames);const node={id:'i',type:'image',url:'/a.png',natural_w:800,natural_h:600,x:2000,y:0,w:260};
    assert.equal(c.canvasShouldCompactNode(node),true);c.selected.add('i');assert.equal(c.canvasShouldCompactNode(node),false);c.selected.clear();
    node.running=true;assert.equal(c.canvasShouldCompactNode(node),false);node.running=false;
    delete node.natural_w;assert.equal(c.canvasShouldCompactNode(node),false);
    Object.assign(node,{type:'generator',referenceNodeKind:'image',referenceUiVersion:3});assert.equal(c.canvasShouldCompactNode(node),true);
    node.referenceResultsExpanded=true;assert.equal(c.canvasShouldCompactNode(node),false);
});
test('选中分组时，屏外子图片和嵌套组成员先恢复完整内容，组环不会死循环',()=>{
    const {c}=load(visibilityNames);
    const image={id:'i',type:'image',url:'/a.png',natural_w:800,natural_h:600,x:2000,y:0,w:260};
    c.nodes=[{id:'g',type:'group',items:['g2']},{id:'g2',type:'group',items:['g','i']},image];
    assert.equal(c.canvasShouldCompactNode(image),true);c.selected.add('g');assert.equal(c.canvasShouldCompactNode(image),false);
});
test('拖动时的原始布局坐标不被复用渲染覆盖，避免CSS位移叠加',()=>{
    const {c}=load(['canvasDecorateRenderedNode']);const el=c.document.createElement('div');el.dataset.id='i';el.style.left='0px';el.style.top='0px';
    const node={id:'i',x:20,y:10};c.dragNode={entries:[{node,el}]};c.canvasDecorateRenderedNode(el,node);
    assert.equal(el.style.left,'0px');assert.equal(el.style.top,'0px');c.dragNode=null;c.canvasDecorateRenderedNode(el,node);assert.equal(el.style.left,'20px');
});
test('未加载图片的标题高度不能覆盖元数据占位尺寸',()=>{
    const {c}=load(['canvasNodeGeometryKey','canvasCompactNodeSize','canvasRememberNodeSize']);
    const node={id:'i',type:'image',url:'/a.png',natural_w:800,natural_h:600,w:260};
    const el=c.document.createElement('div');el.innerHTML='<div class="node-head"></div><div class="image-preview-wrap"><img src="/pending.png"></div>';
    Object.defineProperties(el,{offsetWidth:{value:260},offsetHeight:{value:28}});
    c.canvasRememberNodeSize(node,el);assert.equal(c.canvasCompactNodeSize(node).h,223.5);
});
test('原图尺寸构成占位高度，实测缓存只在几何输入一致时复用',()=>{
    const {c}=load(['canvasNodeGeometryKey','canvasCompactNodeSize']);
    const node={id:'a',type:'image',url:'/a.png',natural_w:800,natural_h:600,w:260,x:0,y:0};
    assert.deepEqual(JSON.parse(JSON.stringify(c.canvasCompactNodeSize(node))),{w:260,h:223.5});
    c.canvasNodeMeasuredSizes.set(node,{key:c.canvasNodeGeometryKey(node),w:260,h:225});
    assert.equal(c.canvasCompactNodeSize(node).h,225);node.url='/b.png';node.natural_h=800;
    assert.equal(c.canvasCompactNodeSize(node).h,288);
});
test('预览分档只改展示地址，选中原图升级不被降回缩略图',()=>{
    const {c}=load(['canvasUpdatePreviewTiers'],{
        canvasMediaPreviewUrl:(url,w)=>'/api/media-preview?w='+w+'&url='+encodeURIComponent(url)});
    c.nodes=[{id:'a',type:'image',w:260}];
    c.nodesEl.innerHTML='<div class="node image-node" data-id="a"><img data-canvas-preview-max="768" data-original-src="/assets/original.png" data-url="/assets/original.png" data-preview-src="/old-preview" src="/old-preview"></div>';
    const img=c.nodesEl.querySelector('img');c.canvasUpdatePreviewTiers(c.nodesEl);
    assert.match(img.getAttribute('src'),/w=512/);assert.equal(img.dataset.url,'/assets/original.png');
    c.selected.add('a');img.dataset.selectedHighResTarget='/assets/original.png';img.src='/assets/original.png';
    c.viewport.scale=.25;c.canvasUpdatePreviewTiers(c.nodesEl);
    assert.equal(img.getAttribute('src'),'/assets/original.png');assert.match(img.dataset.previewSrc,/w=128/);
});
test('图片输入来源改变会刷新引用节点，单纯位置变化不重建内容',()=>{
    let inputs=[{url:'/old.png',sourceId:'a'}];
    const {c}=load(['canvasNodeRenderKey'],{referenceImageConnectionInputs:()=>inputs});
    const n={id:'g',type:'generator',referenceNodeKind:'image',x:1,y:2,w:360};
    const a=c.canvasNodeRenderKey(n);n.x=200;n.y=300;assert.equal(c.canvasNodeRenderKey(n),a);
    inputs=[{url:'/new.png',sourceId:'a'}];assert.notEqual(c.canvasNodeRenderKey(n),a);
    const b=c.canvasNodeRenderKey(n);n.generatedOutputs=[{url:'/result.png'}];assert.notEqual(c.canvasNodeRenderKey(n),b);
});
test('真实分组来源更换图片或提示词后，生成器控件不得复用旧输入闭包',()=>{
    const {c}=load(['generatorSources','canvasNodeRenderKey'],{CANVAS_MEDIA_OUTPUT_TYPES:['generator'],connections:[{from:'group',to:'g'}]});
    const group={id:'group',type:'group',items:['image','text']};
    const image={id:'image',type:'image',url:'/old.png',name:'参考'};const prompt={id:'text',type:'prompt',text:'原词'};
    const g={id:'g',type:'generator',referenceNodeKind:'image',inputs:['group:image','group:prompts']};c.nodes=[group,image,prompt,g];
    const before=c.canvasNodeRenderKey(g);image.url='/new.png';assert.notEqual(c.canvasNodeRenderKey(g),before);
    const next=c.canvasNodeRenderKey(g);prompt.text='新词';assert.notEqual(c.canvasNodeRenderKey(g),next);
    assert.equal(c.generatorSources(g)[0].refs[0].url,'/new.png');
});
test('局部刷新被拖动宿主保护时，不把同一个元素重新挂载或打断内部焦点',async()=>{
    const {c,dom}=load(['refreshNodes'],{
        CSS:{escape:v=>v},captureOutputScrolls:()=>[],restoreOutputScrolls(){},nodeHasLiveMedia:()=>false,
        refreshGeometry(){},refreshGeometryAfterLayout(){},scheduleCanvasElementsRefresh(){},refreshIcons(){},
        bindCanvasPreviewImageFallbacks(){},syncCanvasSelectedImageResolution(){},measureCanvasOriginalImageNodes(){},
        scheduleMinimapRender(){},refreshOutputTimer(){}});
    c.nodes=[{id:'a',type:'image'}];c.nodesEl.innerHTML='<div class="node" data-id="a"><input></div>';
    const el=c.nodesEl.firstChild,input=el.firstChild;input.focus();c.renderNode=()=>el;
    let mutations=0;new dom.window.MutationObserver(records=>mutations+=records.length).observe(c.nodesEl,{childList:true});
    c.refreshNodes(['a']);await Promise.resolve();assert.equal(dom.window.document.activeElement,input);assert.equal(mutations,0);
});
function viewportTransitionHarness(){
    let now=0,scheduled=0;
    const {c}=load(['refreshCanvasViewportNodes'],{
        performance:{now:()=>now+=3},canvasCanCompactNode:()=>false,canvasSelectedFamilyIds:()=>new Set(),
        canvasShouldCompactNode:()=>false,canvasShouldDeferControls:()=>false,
        refreshIcons(){},bindCanvasPreviewImageFallbacks(){},canvasUpdatePreviewTiers(){},scheduleLinksRender(){},
        scheduleCanvasViewportDetails(){scheduled++;}});
    c.nodes=Array.from({length:6},(_,i)=>({id:String(i),type:'generator',referenceNodeKind:'image',referenceResultsExpanded:true}));
    c.nodesEl.innerHTML=c.nodes.map(n=>`<div data-id="${n.id}" data-canvas-deferred-controls="1"></div>`).join('');
    c.renderNode=node=>{const el=c.document.createElement('div');el.dataset.id=node.id;el.innerHTML='<button>生成图片</button>';return el;};
    return {c,scheduled:()=>scheduled};
}
test('已展开图片候选也能在选中后恢复低倍隐藏控件',()=>{
    const {c}=viewportTransitionHarness();c.refreshCanvasViewportNodes();assert.equal(c.nodesEl.querySelectorAll('button').length,6);
});
test('视口批量恢复按帧预算分批，始终保留全部节点外壳并最终恢复完整内容',()=>{
    const {c,scheduled}=viewportTransitionHarness();c.refreshCanvasViewportNodes({budgetMs:6});
    const loaded=c.nodesEl.querySelectorAll('button').length;assert.ok(loaded>0&&loaded<6);assert.equal(c.nodesEl.children.length,6);assert.ok(scheduled()>0);
    c.refreshCanvasViewportNodes();assert.equal(c.nodesEl.querySelectorAll('button').length,6);
});

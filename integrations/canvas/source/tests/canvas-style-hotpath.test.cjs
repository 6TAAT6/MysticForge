// 在真实 DOM 中验证拖动与缩放变量只影响操作节点，避免让整张画布重新计算样式。
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {JSDOM}=require(process.env.JUBAO_DOM_MODULE||'jsdom');
const source=fs.readFileSync(process.env.CANVAS_SOURCE||path.join(__dirname,'../static/js/canvas.js'),'utf8');
function functions(names){return names.map(name=>{const match=new RegExp(`^function ${name}\\(`,'m').exec(source);return match?source.slice(match.index,source.indexOf('\n}',match.index)+2):''}).join('\n')}
function harness(){
 const dom=new JSDOM('<body><div id="world"><main id="nodes"><div class="node selected" data-id="a"><div class="reference-node-composer"></div></div><div class="node" data-id="b"></div></main></div><span id="zoom">100%</span><aside id="hub" class="selection-hub"></aside><div id="frame" class="selection-frame"></div></body>');
 const {document}=dom.window,byId=id=>document.getElementById(id),nodes=[{id:'a',type:'image',x:0,y:0},{id:'b',type:'image',x:100,y:100}],nodesEl=byId('nodes');
 const c={window:dom.window,document,world:byId('world'),nodesEl,canvasZoomLabel:byId('zoom'),selectionHub:byId('hub'),selectionFrame:byId('frame'),
  viewport:{x:0,y:0,scale:1},selected:new Set(['a']),nodes,dragNode:null,resizeNode:null,CSS:{escape:String},
  safeViewportScale:n=>Number(n)||1,scheduleUploadedImageActionBarPosition(){},scheduleViewportUiRefresh(){},scheduleCanvasViewportDetails(){},scheduleLinksRender(){},workflowTransferModal:null,
  refreshCanvasClipboardButtons(){},isReferenceHiddenOutput:()=>false,refreshSelectionVisuals(){},startKnifeDrag:()=>false,onNodeDrag(){},endDrag(){},
  nodeDragRaf:0,nodeDragPoint:null,cancelAnimationFrame(){},
 };
 vm.createContext(c);vm.runInContext(functions(['applyViewport','applyCanvasNodeViewportStyles','canvasDecorateRenderedNode','applyNodeDragFrame','commitNodeDrag','startNodeDrag','renderSelectionHub']),c);return{c,dom};
}
test('缩放样式仅更新选中节点，整图根元素不继承动态变量',()=>{
 const {c}=harness();c.viewport.scale=.5;c.applyViewport();assert.equal(c.world.style.getPropertyValue('--canvas-inverse-scale'),'');
 const selected=c.nodesEl.firstElementChild,other=c.nodesEl.lastElementChild;
 assert.equal(selected.style.getPropertyValue('--canvas-inverse-scale'),'2');assert.equal(selected.style.getPropertyValue('--canvas-image-composer-gap'),'24px');assert.equal(selected.style.getPropertyValue('--canvas-image-action-gap'),'68px');
 assert.equal(other.style.getPropertyValue('--canvas-inverse-scale'),'');assert.match(c.world.style.transform,/scale\(0.5\)/);assert.equal(c.canvasZoomLabel.textContent,'50%');
});
test('缩放后新选中或重新构造的节点立即获得当前工具栏比例',()=>{
 const {c}=harness();c.viewport.scale=.25;c.selected=new Set(['b']);const el=c.nodesEl.lastElementChild;c.canvasDecorateRenderedNode(el,c.nodes[1]);
 assert.equal(el.classList.contains('selected'),true);assert.equal(el.style.getPropertyValue('--canvas-inverse-scale'),'4');assert.equal(el.style.getPropertyValue('--canvas-image-composer-gap'),'48px');
});
test('拖动位移只设置到拖动节点，释放后坐标提交且局部变量清除',()=>{
 const {c}=harness();const el=c.nodesEl.firstElementChild,node=c.nodes[0];c.viewport.scale=2;
 c.startNodeDrag({button:0,clientX:0,clientY:0,preventDefault(){},stopPropagation(){}},node);
 c.applyNodeDragFrame(20,40);assert.equal(node.x,10);assert.equal(node.y,20);
 assert.equal(c.nodesEl.style.getPropertyValue('--canvas-node-drag-x'),'');assert.equal(el.style.getPropertyValue('--canvas-node-drag-x'),'10px');assert.equal(el.style.getPropertyValue('--canvas-node-drag-y'),'20px');
 assert.equal(c.nodesEl.lastElementChild.style.getPropertyValue('--canvas-node-drag-x'),'');
 c.commitNodeDrag({clientX:40,clientY:60});assert.equal(node.x,20);assert.equal(node.y,30);assert.equal(el.style.left,'20px');assert.equal(el.style.top,'30px');assert.equal(el.style.getPropertyValue('--canvas-node-drag-x'),'');
 c.dragNode=null;c.startNodeDrag({button:0,clientX:40,clientY:60,preventDefault(){},stopPropagation(){}},node);assert.equal(el.style.getPropertyValue('--canvas-node-drag-x'),'0px');
});
test('缩放数值更新复用文本节点，不触发全局样式工具的子树扫描',()=>{
 const {c,dom}=harness();const original=c.canvasZoomLabel.firstChild,observer=new dom.window.MutationObserver(()=>{});observer.observe(c.canvasZoomLabel,{childList:true});
 c.viewport.scale=.55;c.applyViewport();c.viewport.scale=.56;c.applyViewport();assert.equal(c.canvasZoomLabel.firstChild,original);assert.equal(c.canvasZoomLabel.textContent,'56%');assert.equal(observer.takeRecords().length,0);
});
test('隐藏的选择工具条没有状态变化时不重复改 class',()=>{
 const {c,dom}=harness();const observer=new dom.window.MutationObserver(()=>{});observer.observe(c.document.body,{attributes:true,attributeFilter:['class'],subtree:true});
 c.renderSelectionHub();c.renderSelectionHub();assert.equal(observer.takeRecords().length,0);assert.equal(c.selectionHub.classList.contains('open'),false);
});

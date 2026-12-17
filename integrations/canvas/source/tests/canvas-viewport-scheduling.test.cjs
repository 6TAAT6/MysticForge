const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {JSDOM}=require(process.env.JUBAO_DOM_MODULE||'jsdom');
const source=fs.readFileSync(path.join(__dirname,'../static/js/canvas.js'),'utf8');
function harness(count=0){
    const dom=new JSDOM('<div id="nodes"></div>'),frames=[],timers=new Map(),links=[];let timerId=0,reads=0,previews=0;
    const c={window:dom.window,document:dom.window.document,nodesEl:dom.window.document.getElementById('nodes'),
        nodes:Array.from({length:count},(_,i)=>({id:String(i),type:'generator',referenceNodeKind:'image'})),
        canvas:{id:'A'},canvasViewportDetailsRaf:0,viewport:{scale:1},board:{clientWidth:1000,clientHeight:700},
        performance:{now:()=>reads},requestAnimationFrame:run=>{frames.push(run);return frames.length;},
        setTimeout(run,delay){const id=++timerId;timers.set(id,{run,delay});return id;},clearTimeout:id=>timers.delete(id),
        canvasSelectedFamilyIds:()=>new Set(),canvasShouldCompactNode:()=>{reads++;return false;},canvasShouldDeferControls:()=>false,
        canvasUpdatePreviewTiers(){previews++;},canvasRememberNodeSize(){},refreshIcons(){},bindCanvasPreviewImageFallbacks(){},
        scheduleLinksRender:ids=>links.push(ids),renderNode(node){const el=dom.window.document.createElement('div');el.dataset.id=node.id;el.innerHTML='<button>生成</button>';return el;}};
    c.window.CanvasRenderPerformance={};c.nodesEl.innerHTML=c.nodes.map(node=>`<div data-id="${node.id}"></div>`).join('');
    vm.createContext(c);
    for(const name of ['refreshCanvasViewportNodes','scheduleCanvasPreviewTiers','scheduleCanvasViewportDetails']){
        const m=new RegExp('^function '+name+'\\(','m').exec(source);if(m)vm.runInContext(source.slice(m.index,source.indexOf('\n}',m.index)+2),c);
    }
    return {c,frames,timers,links,reads:()=>reads,previews:()=>previews};
}
test('连续缩放期间不逐帧切换图片预览档位，稳定后只更新一次',()=>{
    const h=harness();
    for(let i=0;i<10;i++){h.c.viewport.scale=1+i*.01;h.c.scheduleCanvasViewportDetails();h.frames.shift()();}
    assert.equal(h.previews(),0);assert.equal(h.timers.size,1);
    const timer=[...h.timers.values()][0];timer.run();assert.equal(h.previews(),1);
});
test('大量屏外节点检查本身也遵守预算，后续帧继续剩余节点',()=>{
    const h=harness(1300);h.c.refreshCanvasViewportNodes({budgetMs:6,updatePreviews:false});
    assert.ok(h.reads()>0&&h.reads()<=6,'首帧不能在替换前先扫描1300个节点');
    for(let i=0;i<300&&h.frames.length;i++)h.frames.shift()();
    assert.ok(h.reads()>=1300,'分帧检查最终遍历全部节点');
});
test('屏外节点恢复只刷新受影响连线，选中时同步恢复全部控件',()=>{
    const h=harness(3);for(const el of h.c.nodesEl.children)el.dataset.canvasDeferredControls='1';
    h.c.refreshCanvasViewportNodes();
    assert.equal(h.c.nodesEl.querySelectorAll('button').length,3);
    assert.deepEqual(Array.from(h.links[0]),['0','1','2']);
});

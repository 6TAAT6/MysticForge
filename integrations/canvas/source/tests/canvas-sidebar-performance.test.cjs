// 运行真实侧栏函数与 DOM，验证小图加载、增量复用和隐藏后恢复。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const domModule = process.env.JUBAO_DOM_MODULE || 'jsdom';
const {JSDOM} = require(domModule);
const source = fs.readFileSync(process.env.CANVAS_SOURCE || path.join(__dirname, '../static/js/canvas.js'), 'utf8');
function productionFunction(name){
    const match = new RegExp(`^function ${name}\\(`, 'm').exec(source);
    assert.ok(match, `真实函数不存在：${name}`);
    const firstLineEnd = source.indexOf('\n', match.index);
    if(source.slice(match.index, firstLineEnd).endsWith('}')) return source.slice(match.index, firstLineEnd);
    return source.slice(match.index, source.indexOf('\n}', match.index) + 2);
}
function harness(initialNodes=[], open=true){
    const dom = new JSDOM('<body><aside id="panel"><input id="search"><button id="group"></button><span id="count"></span><div id="list"></div></aside><button id="toggle"></button></body>', {url:'http://localhost/', runScripts:'outside-only'});
    const context = dom.getInternalVMContext();
    const doc = dom.window.document;
    const pending = new Map(); let sequence = 0;
    Object.assign(context, {
        nodes:initialNodes, selected:new Set(), missingAssetUrls:new Set(),
        canvasElementsPanel:doc.getElementById('panel'), canvasElementsList:doc.getElementById('list'),
        canvasElementsCount:doc.getElementById('count'), canvasElementsGroupBtn:doc.getElementById('group'),
        canvasElementsSearch:doc.getElementById('search'), canvasElementsToggle:doc.getElementById('toggle'),
        canvasElementsPanelOpen:open, canvasElementsQuery:'', collapsedCanvasElementGroups:new Set(),
        canvasElementsRefreshHandle:0,
        requestIdleCallback(fn){const id=++sequence; pending.set(id,fn); return id;},
        cancelIdleCallback(id){pending.delete(id);},
        mediaKindForOutputItem:()=> 'image', outputImageName:url=>url.split('/').pop(),
        isVideoUrl:()=>false, isAudioUrl:()=>false
    });
    const names=['escapeHtml','escapeAttr','canvasOriginalMediaUrl','canvasFileNameFromUrl','canvasProxiedMediaUrl','canvasDisplayMediaUrl','canvasMediaPreviewUrl',
        'mediaKindForNode','isMissingAssetUrl','outputUrlValue','generatedImageRefs','isReferenceHiddenOutput','groupableSelectedCanvasNodes','refreshIcons','bindCanvasPreviewImageFallbacks','scheduleCanvasElementsRefresh'];
    vm.runInContext(names.map(productionFunction).join('\n') + '\n' + source.slice(source.indexOf('function canvasElementNodeLabel('), source.indexOf('function selectCanvasElementNode(')), context);
    const render=()=>context.renderCanvasElementsPanel();
    const flush=()=>{for(const [id,fn] of pending){pending.delete(id);fn();}};
    return {context, dom, doc, render, flush, pending, list:context.canvasElementsList};
}
const imageNode=(id,title=id)=>({id,type:'image',title,name:`${id}.png`,url:`/assets/${id}.png`});
const ids=element=>Array.from(element.querySelectorAll('[data-elements-node]'), row=>row.dataset.elementsNode);

test('侧栏只请求小尺寸预览，保留原图字段，缩略图失败不会触发全局原图回退',()=>{
    const {context,dom,list,render}=harness([imageNode('large')]); render();
    const img=list.querySelector('img');
    const request=new URL(img.src);
    assert.equal(request.pathname,'/api/media-preview');
    assert.ok(Number(request.searchParams.get('w')) <= 96);
    assert.equal(request.searchParams.get('url'),'/assets/large.png');
    assert.equal(img.dataset.originalSrc,'/assets/large.png');
    assert.equal(img.getAttribute('loading'),'lazy'); assert.equal(img.getAttribute('decoding'),'async');
    context.bindCanvasPreviewImageFallbacks(dom.window.document);
    img.dispatchEvent(new dom.window.Event('error'));
    assert.equal(new URL(img.src).pathname,'/api/media-preview');
    assert.equal(context.nodes[0].url,'/assets/large.png');
});

test('无法使用本地预览的远程图片不让侧栏自动下载完整原图',()=>{
    const {context,list,render}=harness([{...imageNode('remote'),url:'https://example.com/large.png'}]); render();
    assert.equal(list.querySelectorAll('img').length,0);
    assert.equal(list.querySelectorAll('.canvas-element-icon').length,1);
    assert.equal(context.nodes[0].url,'https://example.com/large.png');
});

test('隐藏面板不建立或刷新列表，重新展开立即显示当前节点',()=>{
    const {context,list,render,pending}=harness([imageNode('a')],false);
    render(); context.scheduleCanvasElementsRefresh();
    assert.equal(list.childElementCount,0); assert.equal(pending.size,0);
    context.nodes.push(imageNode('b')); context.setCanvasElementsPanelOpen(true);
    assert.deepEqual(ids(list),['a','b']);
    const row=list.querySelector('[data-elements-node="a"]');
    context.setCanvasElementsPanelOpen(false); context.nodes[0].title='更新标题'; render();
    assert.equal(row.querySelector('strong').textContent,'a');
    context.setCanvasElementsPanelOpen(true);
    assert.equal(list.querySelector('[data-elements-node="a"]'),row);
    assert.equal(row.querySelector('strong').textContent,'更新标题');
});

test('已排队的侧栏刷新在面板关闭后不会重建列表',()=>{
    const {context,list,render,flush}=harness([imageNode('a')]); render();
    const row=list.firstElementChild;
    context.scheduleCanvasElementsRefresh(); context.setCanvasElementsPanelOpen(false);
    context.nodes[0].title='排队之后'; flush();
    assert.equal(list.firstElementChild,row); assert.equal(row.querySelector('strong').textContent,'a');
});

test('未改变的侧栏不写入 DOM，重命名和选择复用原行与图片',()=>{
    const {context,dom,list,render}=harness([imageNode('a'),imageNode('b')]); render();
    const a=list.children[0], b=list.children[1], img=a.querySelector('img');
    list.scrollTop=123; a.focus();
    const observer=new dom.window.MutationObserver(()=>{}); observer.observe(list,{subtree:true,attributes:true,childList:true,characterData:true});
    render(); assert.equal(observer.takeRecords().length,0);
    context.nodes[0].title='修改的标题'; context.selected.add('a'); render();
    assert.equal(list.children[0],a); assert.equal(list.children[1],b); assert.equal(a.querySelector('img'),img);
    assert.equal(a.querySelector('strong').textContent,'修改的标题'); assert.equal(a.getAttribute('aria-selected'),'true');
    assert.equal(dom.window.document.activeElement,a); assert.equal(list.scrollTop,123);
    observer.disconnect();
});

test('分组内排序、折叠、搜索恢复和成员删除保持内容与 ID 对应',()=>{
    const group={id:'g',type:'group',title:'卧室组',items:['a','b']};
    const {context,list,render}=harness([group,imageNode('a','正面'),imageNode('b','侧面'),imageNode('c','室外')]); render();
    const block=list.firstElementChild, a=list.querySelector('[data-elements-node="a"]'), b=list.querySelector('[data-elements-node="b"]');
    group.items=['b','a']; render();
    assert.equal(list.firstElementChild,block); assert.deepEqual(ids(list),['g','b','a','c']);
    assert.equal(list.querySelector('[data-elements-node="a"]'),a); assert.equal(list.querySelector('[data-elements-node="b"]'),b);
    context.collapsedCanvasElementGroups.add('g'); render(); assert.deepEqual(ids(list),['g','c']);
    context.canvasElementsQuery='正面'; render(); assert.deepEqual(ids(list),['g','a']);
    assert.equal(list.querySelector('[data-elements-node="a"]'),a);
    context.canvasElementsQuery=''; context.collapsedCanvasElementGroups.clear(); render();
    assert.deepEqual(ids(list),['g','b','a','c']);
    context.nodes=context.nodes.filter(node=>node.id!=='b'); render();
    assert.deepEqual(ids(list),['g','a','c']); assert.equal(block.querySelector('.canvas-element-count').textContent,'1');
    context.nodes=context.nodes.filter(node=>node.id!=='g'); render(); assert.deepEqual(ids(list),['a','c']);
});

test('图片替换只更新对应小图，删除与撤销后不会展示旧名字或旧图片',()=>{
    const {context,list,render}=harness([imageNode('a'),imageNode('b')]); render();
    const b=list.children[1], bImg=b.querySelector('img');
    context.nodes[0].url='/output/updated.webp'; render();
    assert.equal(list.children[1],b); assert.equal(b.querySelector('img'),bImg);
    assert.equal(new URL(list.children[0].querySelector('img').src).searchParams.get('url'),'/output/updated.webp');
    context.nodes.shift(); render(); assert.deepEqual(ids(list),['b']);
    context.nodes.unshift({...imageNode('a','撤销后的标题'),url:'/assets/restored.png'}); render();
    assert.equal(list.children[0].querySelector('strong').textContent,'撤销后的标题');
    assert.equal(new URL(list.children[0].querySelector('img').src).searchParams.get('url'),'/assets/restored.png');
});

test('复用后的分组仍接受原点击、组合选择、搜索与双击定位事件',()=>{
    const group={id:'g',type:'group',title:'卧室组',items:['a','b']};
    const {context,dom,list,render}=harness([group,imageNode('a','正面'),imageNode('b','侧面')]);
    const centered=[];
    Object.assign(context,{
        canvasElementsCloseBtn:null,
        refreshSelectionVisuals:render,
        estimatedNodeRect:()=>({x:10,y:20,w:200,h:100}),
        centerViewportOnWorldPoint:point=>centered.push(point),
        scheduleViewportSave(){},
        groupSelectedImages(){},
        ungroupCanvasGroup(id){context.nodes=context.nodes.filter(node=>node.id!==id); render();}
    });
    vm.runInContext(source.slice(source.indexOf('function selectCanvasElementNode('),source.indexOf('function renderSelectionHub(')),context);
    const click=(element,extra={})=>element.dispatchEvent(new dom.window.MouseEvent('click',{bubbles:true,...extra}));
    const a=list.querySelector('[data-elements-node="a"]'), b=list.querySelector('[data-elements-node="b"]');
    click(a.querySelector('strong')); assert.deepEqual(Array.from(context.selected),['a']);
    click(b,{ctrlKey:true}); assert.deepEqual(Array.from(context.selected),['a','b']);
    assert.equal(context.canvasElementsGroupBtn.disabled,false);
    b.dispatchEvent(new dom.window.MouseEvent('dblclick',{bubbles:true}));
    assert.deepEqual(Array.from(context.selected),['b']); assert.equal(centered[0].x,110); assert.equal(centered[0].y,70);
    click(list.querySelector('[data-elements-group-toggle]')); assert.deepEqual(ids(list),['g']);
    context.canvasElementsSearch.value='正面'; context.canvasElementsSearch.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
    assert.deepEqual(ids(list),['g','a']); assert.equal(list.querySelector('[data-elements-node="a"]'),a);
    context.canvasElementsSearch.value=''; context.canvasElementsSearch.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
    click(list.querySelector('[data-elements-ungroup]')); assert.deepEqual(ids(list),['a','b']);
    click(list.querySelector('[data-elements-node="a"]')); assert.deepEqual(Array.from(context.selected),['a']);
});

test('真实图标库刷新复用已生成的 SVG，仅转换新增图标并保留局部范围',()=>{
    const {context,dom,doc,list,render,flush}=harness([{id:'g',type:'group',title:'组',items:['a']},imageNode('a')]);
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../static/vendor/js/lucide.js'),'utf8'),context);
    render(); context.refreshIcons(list);
    const folder=list.querySelector('svg[data-lucide="folder"]');
    const observer=new dom.window.MutationObserver(()=>{}); observer.observe(list,{subtree:true,attributes:true,childList:true,characterData:true});
    context.scheduleCanvasElementsRefresh(); flush();
    assert.equal(list.querySelector('svg[data-lucide="folder"]'),folder);
    assert.equal(observer.takeRecords().length,0);
    context.collapsedCanvasElementGroups.add('g'); render(); context.refreshIcons(list);
    assert.equal(list.querySelector('svg[data-lucide="folder"]'),folder);
    assert.ok(list.querySelector('svg[data-lucide="chevron-right"]'));
    const outside=doc.createElement('div'); outside.innerHTML='<i data-lucide="image" class="outside" style="width:13px"></i>'; doc.body.appendChild(outside);
    const local=doc.createElement('div'); local.innerHTML='<span data-lucide="plus" class="local" style="width:17px" aria-label="新增"></span>'; list.appendChild(local);
    context.refreshIcons(local);
    assert.ok(outside.querySelector('i')); const plus=local.querySelector('svg');
    assert.equal(plus.getAttribute('data-lucide'),'plus'); assert.equal(plus.getAttribute('aria-label'),'新增');
    assert.ok(plus.classList.contains('local')); assert.equal(plus.style.width,'17px');
    assert.deepEqual(Array.from(plus.attributes).filter(attr=>attr.name.startsWith('data-canvas')).map(attr=>attr.name),[]);
    context.refreshIcons(); assert.ok(outside.querySelector('svg')); assert.equal(local.querySelector('svg'),plus);
    observer.disconnect();
});

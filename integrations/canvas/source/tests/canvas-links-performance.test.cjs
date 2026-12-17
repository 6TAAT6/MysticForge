// 运行真实连线与拖动函数，DOM 由 jsdom 提供；只代替浏览器布局和动画时钟。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {JSDOM} = require(process.env.JUBAO_DOM_MODULE || 'jsdom');
const source = fs.readFileSync(process.env.CANVAS_SOURCE || path.join(__dirname, '../static/js/canvas.js'), 'utf8');
function productionFunction(name) {
    const match = new RegExp(`^function ${name}\\(`, 'm').exec(source);
    return match ? source.slice(match.index, source.indexOf('\n}', match.index) + 2) : '';
}
function harness() {
    const dom = new JSDOM('<body><div id="nodes"></div><svg id="links"></svg><div id="controls"></div></body>');
    const document = dom.window.document, frames = [], reads = new Map();
    let undo = 0, saves = 0;
    const c = vm.createContext({document, console, window:dom.window,
        canvas:{id:'canvas-A'},nodes:[],connections:[],selected:new Set(),viewport:{x:0,y:0,scale:1},
        linksEl:document.getElementById('links'),linkControlsEl:document.getElementById('controls'),nodesEl:document.getElementById('nodes'),
        linksRenderQueued:false,hoveredConnectionId:'',tempLink:null,knifeActive:false,knifeTrail:[],knifeChanged:false,
        dragNode:null,workflowTransferModal:null,selectionFrame:null,selectionHub:null,CSS:{escape:String},
        tr:value=>value,screenToWorld:(x,y)=>({x,y}),safeViewportScale:value=>value,
        isReferenceHiddenOutput:node=>Boolean(node?.referenceHidden),
        requestAnimationFrame(fn){frames.push(fn);return frames.length;},
        pushUndo(){undo++;},scheduleSave(){saves++;},syncGeneratorInputs(){},refreshGeneratorInputViews(){},renderSelectionHub(){},
        nodeRect:node=>({x:node.x,y:node.y,w:node.w,h:node.h})
    });
    const functions = ['portPoint','renderLinks','renderKnifeTrail','linkDeleteButton','linkHitEl','pathEl',
        'isConnectionSelected','setHoveredConnection','scheduleLinksRender','applyNodeDragFrame',
        'deleteConnection','cubicPoint','pointSegmentDistance','segmentsIntersect','segmentIntersectsRect',
        'knifeHitsConnection','applyKnifeCut'];
    const extra = [...source.matchAll(/^function (canvasLink\w+)\(/gm)].map(match=>match[1]);
    const state = [...source.matchAll(/^(?:let|const) canvasLink\w+[^\n]*$/gm)].map(match=>match[0]).join('\n');
    vm.runInContext(`${state}\n${[...new Set([...functions,...extra])].map(productionFunction).join('\n')}`, c);
    c.render=()=>c.renderLinks();
    function node(id,x,y=0,options={}) {
        const node={id,type:'image',x,y,w:100,h:100,...options};c.nodes.push(node);
        const el=document.createElement('div');el.className='node';el.dataset.id=id;
        Object.defineProperty(el,'offsetWidth',{get:()=>node.w});Object.defineProperty(el,'offsetHeight',{get:()=>node.h});
        for(const kind of ['in','out']) {
            const port=document.createElement('span');port.className=`port ${kind}`;
            port.getBoundingClientRect=()=>{
                reads.set(`${id}:${kind}`,(reads.get(`${id}:${kind}`)||0)+1);
                if(node.hidePorts) return {left:0,top:0,width:0,height:0};
                return {left:node.x+(kind==='out'?node.w:0)-5,top:node.y+node.h/2-5,width:10,height:10};
            };el.appendChild(port);
        }
        c.nodesEl.appendChild(el);return node;
    }
    const connect=(id,from,to)=>c.connections.push({id,from,to});
    function paint() {c.renderLinks();reads.clear();}
    const flush=()=>{while(frames.length) frames.shift()();};
    const hit=id=>c.linksEl.querySelector(`[data-connection-id="${id}"]`);
    const line=id=>hit(id)?.previousElementSibling;
    const button=id=>c.linkControlsEl.querySelector(`[data-connection-id="${id}"]`);
    function fixture(){node('a',0);node('b',300);node('c',600);node('d',0,300);node('e',300,300);
        connect('ab','a','b');connect('bc','b','c');connect('de','d','e');paint();}
    return {c,document,node,connect,paint,flush,reads,hit,line,button,fixture,undo:()=>undo,saves:()=>saves};
}

test('拖动一个节点保留全部连线 DOM，只改相连线的位置且不读取无关端点',()=>{
    const h=harness();h.fixture();const {c}=h;
    const ab=h.line('ab'),bc=h.line('bc'),de=h.line('de'),button=h.button('ab'),hit=h.hit('ab');
    const old=ab.getAttribute('d');let staticWrites=0;
    const native=de.setAttribute.bind(de);de.setAttribute=(name,value)=>{if(name==='d')staticWrites++;native(name,value);};
    c.dragNode={sx:0,sy:0,entries:[{node:c.nodes[0],ox:0,oy:0}],overlay:{}};
    c.applyNodeDragFrame(20,10);h.flush();
    assert.equal(h.line('ab'),ab);assert.equal(h.hit('ab'),hit);assert.equal(h.button('ab'),button);
    assert.equal(h.line('bc'),bc);assert.equal(h.line('de'),de);assert.notEqual(ab.getAttribute('d'),old);
    assert.match(ab.getAttribute('d'),/^M 120 60 C/);assert.equal(button.style.left,'210px');
    assert.equal(staticWrites,0);assert.equal(h.reads.has('c:in'),false);assert.equal(h.reads.has('d:out'),false);
});

test('同一帧多个局部移动合并更新，重复端点最多读取一次',()=>{
    const h=harness();h.fixture();const first=h.line('ab'),other=h.line('de');
    h.c.nodes[0].x=25;h.c.scheduleLinksRender(['a']);h.c.nodes[3].y=340;h.c.scheduleLinksRender(['d']);h.flush();
    assert.equal(h.line('ab'),first);assert.equal(h.line('de'),other);
    assert.match(first.getAttribute('d'),/^M 125 50 C/);assert.match(other.getAttribute('d'),/^M 100 390 C/);
    assert.ok([...h.reads.values()].every(count=>count<=1));assert.equal(h.reads.has('c:in'),false);
});

test('无参数结构刷新优先于局部请求，保持原节点选择和悬停按钮行为',()=>{
    const h=harness();h.fixture();const ab=h.line('ab'),bc=h.line('bc');
    h.c.selected.add('b');h.c.setHoveredConnection('de');h.c.nodes[2].x=640;
    h.c.scheduleLinksRender(['a']);h.c.scheduleLinksRender();h.flush();
    assert.equal(h.line('ab'),ab);assert.equal(h.line('bc'),bc);
    assert.ok(ab.classList.contains('link-active'));assert.ok(h.button('bc').classList.contains('visible'));
    assert.ok(h.button('de').classList.contains('hover'));assert.match(bc.getAttribute('d'),/, 640 50$/);
    h.c.selected.clear();h.c.setHoveredConnection('');h.paint();
    assert.equal(ab.classList.contains('link-active'),false);assert.equal(h.button('de').classList.contains('hover'),false);
});

test('连接新增删除及相同 ID 更换端点后，保留其余线且删除按钮指向当前连接',()=>{
    const h=harness();h.fixture();const de=h.line('de'),ab=h.line('ab');
    h.c.connections=h.c.connections.filter(c=>c.id!=='bc');h.connect('ce','c','e');h.c.connections[0]={id:'ab',from:'b',to:'e'};
    h.c.renderLinks(['a']);
    assert.equal(h.line('de'),de);assert.equal(h.line('ab'),ab);assert.equal(h.hit('bc'),null);
    assert.match(ab.getAttribute('d'),/^M 400 50 C/);assert.match(ab.getAttribute('d'),/, 300 350$/);
    assert.equal(h.c.linksEl.querySelectorAll('.link-hit').length,3);
    h.button('ab').click();assert.equal(h.hit('ab'),null);assert.equal(h.line('de'),de);assert.equal(h.undo(),1);assert.equal(h.saves(),1);
});

test('切换画布后不复用旧画布相同连接 ID 的节点和端点缓存',()=>{
    const h=harness();h.fixture();const old=h.line('ab');
    h.c.canvas={id:'canvas-B'};h.c.nodes=[];h.c.nodesEl.innerHTML='';h.c.connections=[];
    h.node('a',1000);h.node('b',1500);h.connect('ab','a','b');h.c.renderLinks(['a']);
    assert.equal(old.isConnected,false);assert.equal(h.c.linksEl.querySelectorAll('.link-hit').length,1);
    assert.match(h.line('ab').getAttribute('d'),/^M 1100 50 C/);assert.match(h.line('ab').getAttribute('d'),/, 1500 50$/);
});

test('隐藏组端口与缺少 DOM 的节点按几何连线，孤儿和隐藏输出不残留',()=>{
    const h=harness();h.node('g',100,80,{type:'group',w:400,h:300,hidePorts:true});h.node('b',800);
    h.connect('gb','g','b');h.paint();assert.match(h.line('gb').getAttribute('d'),/^M 500 230 C/);
    h.c.nodesEl.querySelector('[data-id="g"]').remove();h.c.nodes[0].x=120;h.paint();
    assert.match(h.line('gb').getAttribute('d'),/^M 520 230 C/);
    h.c.nodes[1].referenceHidden=true;h.paint();assert.equal(h.hit('gb'),null);
    h.c.nodes[1].referenceHidden=false;h.paint();assert.ok(h.hit('gb'));
    h.c.nodes.pop();h.paint();assert.equal(h.hit('gb'),null);assert.equal(h.button('gb'),null);
});

test('临时连线及刀切轨迹重复刷新仅保留一份，并能正常清除',()=>{
    const h=harness();h.fixture();const ab=h.line('ab');
    h.c.tempLink={x1:100,y1:50,x2:250,y2:100};h.c.knifeActive=true;h.c.knifeTrail=[{x:10,y:20},{x:30,y:40}];
    h.paint();h.paint();assert.equal(h.line('ab'),ab);
    assert.equal(h.c.linksEl.querySelectorAll('.temp').length,1);assert.equal(h.c.linksEl.querySelectorAll('.knife-trail').length,1);
    h.c.tempLink=null;h.c.knifeActive=false;h.paint();assert.equal(h.c.linksEl.querySelector('.temp'),null);assert.equal(h.c.linksEl.querySelector('.knife-trail'),null);
});

test('刀切按移动后的真实曲线断开连接，其余线与撤销保存流程保留',()=>{
    const h=harness();h.fixture();const de=h.line('de');
    h.c.nodes[0].y=100;h.c.renderLinks(['a']);
    h.c.applyKnifeCut({x:200,y:70},{x:200,y:150});h.flush();
    assert.equal(h.hit('ab'),null);assert.equal(h.line('de'),de);assert.ok(h.hit('bc'));assert.equal(h.undo(),1);assert.equal(h.saves(),1);
});

test('改变界面语言后，复用的删除按钮更新标题和无障碍名称',()=>{
    const h=harness();h.fixture();const button=h.button('ab');h.c.tr=()=> '删除此连线';h.paint();
    assert.equal(h.button('ab'),button);assert.equal(button.title,'删除此连线');assert.equal(button.getAttribute('aria-label'),'删除此连线');
});

test('连接排序变化保留 DOM，同时更新相交线的命中顺序',()=>{
    const h=harness();h.fixture();const ab=h.hit('ab'),de=h.hit('de');
    h.c.connections.reverse();h.paint();
    assert.deepEqual([...h.c.linksEl.querySelectorAll('.link-hit')].map(el=>el.dataset.connectionId),['de','bc','ab']);
    assert.equal(h.hit('ab'),ab);assert.equal(h.hit('de'),de);
});

test('一个输出连多个节点时端点每批只测一次，尺寸或节点数组改变后重新测量',()=>{
    const h=harness();h.fixture();h.connect('ac','a','c');h.paint();
    h.c.nodes[0].w=140;h.c.renderLinks(['a']);assert.equal(h.reads.get('a:out'),1);assert.equal(h.reads.has('c:in'),false);
    assert.match(h.line('ab').getAttribute('d'),/^M 140 50 C/);assert.match(h.line('ac').getAttribute('d'),/^M 140 50 C/);
    h.c.nodes=h.c.nodes.map(node=>({...node}));h.c.nodesEl.innerHTML='';h.c.nodes[0].w=180;h.c.renderLinks([]);
    assert.match(h.line('ab').getAttribute('d'),/^M 180 50 C/);
});

test('旧导入连接缺少或重复 ID 时仍分别绘制，不被缓存合并',()=>{
    const h=harness();h.node('a',0);h.node('b',300);h.node('c',600);
    h.c.connections=[{id:'same',from:'a',to:'b'},{id:'same',from:'b',to:'c'},{from:'a',to:'c'},{id:null,from:'c',to:'a'}];
    h.paint();h.paint();
    const paths=[...h.c.linksEl.querySelectorAll('.link-hit')];
    assert.equal(paths.length,4);assert.equal(h.c.linkControlsEl.children.length,4);
    assert.match(paths[0].getAttribute('d'),/^M 100 50 C/);assert.match(paths[1].getAttribute('d'),/^M 400 50 C/);
    assert.match(paths[3].getAttribute('d'),/^M 700 50 C/);
});

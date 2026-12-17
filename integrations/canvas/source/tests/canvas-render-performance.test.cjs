// 用真实 DOM 验证节点复用、屏外占位及预览档位，不加载业务数据或调用模型。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {JSDOM} = require(process.env.JUBAO_DOM_MODULE || 'jsdom');
const file = path.join(__dirname, '../static/js/canvas-performance.js');
let api = {};
try { api = require(file); } catch(error) { if(error.code !== 'MODULE_NOT_FOUND') throw error; }

function renderer(){
    assert.equal(typeof api.createNodeRenderer, 'function', '应提供节点复用实现');
    const dom = new JSDOM('<main id="nodes"></main>');
    const root = dom.window.document.querySelector('main');
    let compact = false;
    const paints = [];
    const r = api.createNodeRenderer({root,
        describe(node){return {key:node.text, compact};},
        create(node, description){
            paints.push(node.id);
            const el = dom.window.document.createElement('section');el.dataset.id=node.id;
            el.innerHTML=description.compact ? '<span>占位</span>' : '<input><img>';
            if(!description.compact) {el.querySelector('input').value=node.text;el.querySelector('img').src=node.url;}
            return el;
        },
        decorate(el,node){el.style.left=node.x+'px';},
    });
    return {r,root,dom,paints,setCompact(value){compact=value;}};
}

test('节点内容未变时保留图片、输入焦点和事件宿主，位置更新不重建内容',()=>{
    const h=renderer();const a={id:'a',text:'原词',url:'/original.png',x:0};
    h.r.draw([a]);const el=h.root.firstChild;const input=el.querySelector('input');input.focus();
    a.x=320;h.r.draw([a]);
    assert.equal(h.root.firstChild,el);assert.equal(h.dom.window.document.activeElement,input);
    assert.equal(el.style.left,'320px');assert.equal(h.paints.length,1);
});
test('单个节点改变时只更新该节点；同 ID 换对象后事件必须绑定新对象',()=>{
    const h=renderer();const a={id:'a',text:'甲',url:'/a.png',x:0},b={id:'b',text:'乙',url:'/b.png',x:1};
    h.r.draw([a,b]);const oldA=h.root.children[0],oldB=h.root.children[1];
    b.text='乙修订';h.r.draw([a,b]);assert.equal(h.root.children[0],oldA);assert.notEqual(h.root.children[1],oldB);
    assert.equal(h.root.children[1].querySelector('input').value,'乙修订');
    const previous=h.root.children[0];h.r.draw([{...a},b]);assert.notEqual(h.root.children[0],previous);
});
test('中间节点内容更新不移动未变化的后续节点，也不打断其输入焦点',()=>{
    const h=renderer();const list=['a','b','c'].map(id=>({id,text:id,url:'/'+id+'.png',x:0}));
    h.r.draw(list);const input=h.root.children[2].querySelector('input');input.focus();
    list[1].text='新的乙';h.r.draw(list);
    assert.equal(h.dom.window.document.activeElement,input);
});
test('拖动期间保留事件宿主，内容更新在拖动结束后仍可补回',()=>{
    assert.equal(typeof api.createNodeRenderer,'function');
    const root=new JSDOM('<main></main>').window.document.querySelector('main');let moving=false;
    const r=api.createNodeRenderer({root,describe:n=>({key:n.text,compact:false}),keepCurrent:()=>moving,
        create(n){const el=root.ownerDocument.createElement('div');el.dataset.id=n.id;el.textContent=n.text;return el;},decorate(){}});
    const n={id:'a',text:'原图'};r.draw([n]);const el=root.firstChild;moving=true;n.text='晚到结果';r.draw([n]);
    assert.equal(root.firstChild,el);assert.equal(el.textContent,'原图');moving=false;
    assert.deepEqual(r.takeDeferred(),['a']);r.draw([n]);assert.equal(root.firstChild.textContent,'晚到结果');
});
test('拖动期间收到同 ID 同字段的新对象，结束后必须重新绑定新的数据对象',()=>{
    const root=new JSDOM('<main></main>').window.document.querySelector('main');let moving=false;
    const r=api.createNodeRenderer({root,describe:n=>({key:n.text,compact:false}),keepCurrent:()=>moving,
        create(n){const el=root.ownerDocument.createElement('div');el.dataset.id=n.id;el.onclick=()=>{n.clicked=true;};return el;},decorate(){}});
    const old={id:'a',text:'相同内容'};r.draw([old]);moving=true;const fresh={...old};r.draw([fresh]);moving=false;
    assert.deepEqual(r.takeDeferred(),['a']);r.draw([fresh]);root.firstChild.click();assert.equal(fresh.clicked,true);assert.equal(old.clicked,undefined);
});
test('重排复用现有节点，删除不会残留，重新加入使用新内容',()=>{
    const h=renderer();const a={id:'a',text:'甲',url:'/a.png',x:0},b={id:'b',text:'乙',url:'/b.png',x:1};
    h.r.draw([a,b]);const oldA=h.root.children[0],oldB=h.root.children[1];
    h.r.draw([b,a]);assert.equal(h.root.children[0],oldB);assert.equal(h.root.children[1],oldA);
    h.r.draw([a]);assert.equal(oldB.isConnected,false);assert.equal(h.root.children.length,1);
    b.text='恢复后的乙';h.r.draw([a,b]);assert.equal(h.root.children[1].querySelector('input').value,'恢复后的乙');
});
test('屏外只保留占位，返回视口后取最新图片，原始节点没有写入渲染状态',()=>{
    const h=renderer();const a={id:'a',text:'甲',url:'/a.png',x:0};const before=JSON.stringify(a);
    h.r.draw([a]);h.setCompact(true);h.r.draw([a]);assert.equal(h.root.querySelectorAll('img').length,0);
    assert.equal(JSON.stringify(a),before);
    a.text='完成';a.url='/new-original.png';h.r.draw([a]);h.setCompact(false);h.r.draw([a]);
    assert.equal(h.root.querySelector('img').getAttribute('src'),'/new-original.png');
});
test('创建函数内部归一字段后，下一次渲染不会重复重建',()=>{
    assert.equal(typeof api.createNodeRenderer,'function');
    const root=new JSDOM('<main></main>').window.document.querySelector('main');let count=0;
    const r=api.createNodeRenderer({root,describe:n=>({key:n.text,compact:false}),create(n){count++;n.text=n.text.trim();const el=root.ownerDocument.createElement('div');el.dataset.id=n.id;return el;},decorate(){}});
    const a={id:'a',text:'  甲  '};r.draw([a]);r.draw([a]);assert.equal(count,1);
});
test('视口缓冲区、负坐标和缩放均按屏幕距离判断，未知视口不隐藏节点',()=>{
    assert.equal(typeof api.isOutsideViewport,'function');
    const view={x:-100,y:0,scale:1},frame={width:1000,height:700};
    assert.equal(api.isOutsideViewport({x:1100,y:0,w:200,h:200},view,frame,320),false);
    assert.equal(api.isOutsideViewport({x:1500,y:0,w:200,h:200},view,frame,320),true);
    assert.equal(api.isOutsideViewport({x:-400,y:0,w:200,h:200},view,frame,320),false);
    assert.equal(api.isOutsideViewport({x:1500,y:0,w:200,h:200},{x:0,y:0,scale:.25},frame,320),false);
    assert.equal(api.isOutsideViewport({x:10000,y:0,w:200,h:200},view,{width:0,height:0},320),false);
});
test('预览随显示尺寸和像素比取固定档，不超过原预览上限',()=>{
    assert.equal(typeof api.previewTier,'function');
    assert.equal(api.previewTier(360,.25,1,1024),128);
    assert.equal(api.previewTier(360,1,1,1024),512);
    assert.equal(api.previewTier(360,1,2,1024),768);
    assert.equal(api.previewTier(360,4,2,1024),1024);
    assert.equal(api.previewTier(260,1,2,768),768);
    assert.equal(api.previewTier(360,NaN,NaN,1024),512);
});

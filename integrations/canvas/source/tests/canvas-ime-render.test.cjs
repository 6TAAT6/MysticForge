// 使用生产节点复用器和事件桥，验证中文输入期间重绘、同ID替换、失焦补刷新。
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {JSDOM}=require(process.env.JUBAO_DOM_MODULE||'jsdom'),performanceApi=require('../static/js/canvas-performance.js');
const source=fs.readFileSync(process.env.CANVAS_SOURCE||path.join(__dirname,'../static/js/canvas.js'),'utf8');
function functions(names){return names.map(name=>{const match=new RegExp(`^(?:async )?function ${name}\\(`,'m').exec(source);return match?source.slice(match.index,source.indexOf('\n}',match.index)+2):''}).join('\n')}
function harness(editable=false){
 const dom=new JSDOM('<body><main id="nodes"></main><button id="other">另一个控件</button></body>',{pretendToBeVisual:true}),timers=[];
 const c={window:dom.window,document:dom.window.document,nodesEl:dom.window.document.getElementById('nodes'),canvas:{id:'a'},nodes:[],canvasNodeRenderer:null,
  dragNode:null,resizeNode:null,canvasNodeRenderKey:()=>({}),canvasShouldCompactNode:()=>false,canvasDecorateRenderedNode(){},nodeHasLiveMedia:()=>false,console,queueMicrotask,
  saves:0,setTimeout:fn=>{timers.push(fn);return timers.length;},
  renderNodeContent(node){const el=c.document.createElement('section');el.dataset.id=node.id;el.className='node';const input=c.document.createElement(editable?'div':'textarea');if(editable){input.contentEditable='true';input.setAttribute('contenteditable','true');input.tabIndex=0;input.textContent=node.text||'';}else input.value=node.text||'';input.oninput=()=>{node.text=editable?input.textContent:input.value;c.saves++;};const title=c.document.createElement('strong');title.textContent=node.title||'';el.append(input,title);return el;},
  refreshNodes(){c.canvasNodeRenderer.draw(c.nodes);},
 };
 c.window.CanvasRenderPerformance=performanceApi;vm.createContext(c);vm.runInContext(functions(['canvasGetNodeRenderer','canvasNodeEditorIsActive','bindCanvasNodeEditor','rebaseCanvasValue','serializableCanvasNode']),c);
 const renderer=c.canvasGetNodeRenderer();c.nodes=[{id:'prompt',type:'prompt',text:'原文',title:'原标题'}];renderer.draw(c.nodes);
 const input=()=>c.nodesEl.querySelector(editable?'[contenteditable]':'textarea');
 return{c,dom,renderer,timers,input,enter(text){const el=input();if(editable)el.textContent=text;else el.value=text;el.dispatchEvent(new dom.window.Event('input',{bubbles:true}));}};
}
const settle=async()=>{for(let i=0;i<4;i++)await Promise.resolve();};
test('中文合成输入跨整图重绘保留同一编辑宿主、焦点和当前内容',()=>{
 const h=harness(),input=h.input();input.focus();input.dispatchEvent(new h.dom.window.CompositionEvent('compositionstart',{bubbles:true}));h.enter('正在输入中文');h.renderer.draw(h.c.nodes);
 assert.equal(h.input(),input);assert.equal(h.dom.window.document.activeElement,input);assert.equal(input.value,'正在输入中文');assert.equal(h.c.nodes[0].text,'正在输入中文');assert.equal(h.c.saves,1);
});
test('同ID对象替换后继续输入只合入本次编辑，保留远端标题和成品',async()=>{
 const h=harness(),input=h.input(),old=h.c.nodes[0];input.focus();const current={...old,title:'远端新标题',images:[{url:'/result.png'}]};h.c.nodes=[current];h.renderer.draw(h.c.nodes);h.enter('后续中文');await settle();
 assert.equal(h.input(),input);assert.equal(current.text,'后续中文');assert.equal(current.title,'远端新标题');assert.equal(current.images[0].url,'/result.png');assert.equal(h.c.saves,1);
 h.dom.window.document.getElementById('other').focus();for(const fn of h.timers.splice(0))fn();assert.notEqual(h.input(),input);assert.equal(h.c.nodesEl.querySelector('strong').textContent,'远端新标题');h.enter('失焦后新绑定');await settle();assert.equal(current.text,'失焦后新绑定');assert.equal(old.text,'后续中文');
});
test('contenteditable循环文本同样保留焦点并在对象替换后写回当前节点',async()=>{
 const h=harness(true),input=h.input();input.focus();h.enter('循环中文');const current={...h.c.nodes[0],title:'远端'};h.c.nodes=[current];h.renderer.draw(h.c.nodes);h.enter('继续循环');await settle();
 assert.equal(h.input(),input);assert.equal(h.dom.window.document.activeElement,input);assert.equal(current.text,'继续循环');assert.equal(current.title,'远端');
});
test('原画布输入微任务不能写入切换后的另一张同ID画布',async()=>{
 const h=harness(),input=h.input(),old=h.c.nodes[0];input.focus();h.c.nodes=[{...old}];h.renderer.draw(h.c.nodes);h.enter('旧画布末尾输入');const next={id:'prompt',type:'prompt',text:'新画布'};h.c.canvas={id:'other'};h.c.nodes=[next];await settle();assert.equal(next.text,'新画布');
});
test('同ID对象更换后不等失焦，生产saveCanvas立即发送新文字且保留远端成品',async()=>{
 const h=harness(),c=h.c,input=h.input(),requests=[];input.focus();
 const current={...c.nodes[0],title:'远端重命名',images:[{url:'/late-result.png'}],newRemoteField:{keep:1}};c.nodes=[current];h.renderer.draw(c.nodes);
 const session={id:c.canvas.id,dirty:true,version:1,promise:null,retries:0,baseline:{},updatedAt:1};
 Object.assign(c,{applyingRemoteCanvas:false,activeCanvasSaveSession:session,canvasSaveSessions:new Map([[session.id,session]]),canvasSaveAuthBlocked:false,canvasSaveUserId:'synthetic',saveTimer:null,localCanvasDirty:true,savingCanvasNow:false,saveCanvasAgain:false,
  lastCanvasUpdatedAt:1,CLIENT_ID:'synthetic',connections:[],viewport:{x:0,y:0,scale:1},currentCanvasTime:null,canvases:[],clearTimeout(){},sanitizeConnections(){},setStatus(){},scheduleCanvasSaveRetry(){},
  fetch:async(_url,options)=>{requests.push(JSON.parse(options.body));return{ok:true,status:200,json:async()=>({updated_at:2})}}});
 vm.runInContext(functions(['isCurrentCanvasSaveSession','saveCanvas','runCanvasSaveQueue','canvasSaveContent','serializableCanvasNodes']),c);
 input.value='保存中的中文末尾';input.dispatchEvent(new h.dom.window.Event('input',{bubbles:true}));assert.equal(await c.saveCanvas(),true);assert.equal(requests.length,1);const sent=requests[0].nodes[0];
 assert.equal(sent.text,'保存中的中文末尾');assert.equal(sent.title,'远端重命名');assert.equal(sent.images[0].url,'/late-result.png');assert.equal(sent.newRemoteField.keep,1);assert.equal(h.dom.window.document.activeElement,input);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const filename = path.join(__dirname, '../static/js/canvas-enhancements-core.js');
const core = fs.existsSync(filename) ? require(filename) : {};

test('模板按字面替换并保留用户值中的占位符，不执行表达式', () => {
    assert.equal(typeof core.fillTemplate, 'function');
    assert.deepEqual(core.fillTemplate({body:'{{name}} / {{name}} / {{pose}}', variables:[{key:'name',default:'甲'},{key:'pose',default:'站立'}]}, {name:'$& {{pose}}'}), {text:'$& {{pose}} / $& {{pose}} / 站立', missing:[]});
});
test('缺少变量时阻止应用，并区分空字符串和未提供默认值', () => {
    assert.equal(typeof core.fillTemplate, 'function');
    assert.deepEqual(core.fillTemplate({body:'{{role}}在{{scene}}',variables:[{key:'role',default:'甲'}]}, {role:'',scene:'庭院'}), {text:'在庭院',missing:['role']});
});
test('按名称和别名匹配版本，不把特殊字符当正则，过滤删除素材', () => {
    assert.equal(typeof core.matchSuites, 'function');
    const suites=[{id:'a',name:'阿岚',aliases:['A.*'],variant:'黑衣',members:[{available:true,url:'/a.png'}]},{id:'b',name:'阿岚',variant:'白衣',members:[{available:true,url:'/b.png'}]},{id:'c',name:'空套装',members:[{available:false}]}];
    assert.deepEqual(core.matchSuites('Axxxx 空套装',suites),[]);
    assert.deepEqual(core.matchSuites('阿岚 阿岚 A.*',suites).map(x=>x.id),['a','b']);
});
test('成员引用保持原图路径和精确ID，删除源素材不能替成同名素材', () => {
    assert.equal(typeof core.suiteReferences, 'function');
    const suite={id:'s',revision:3,name:'阿岚',variant:'黑衣',members:[{library_id:'l',category_id:'c',item_id:'a',available:true,url:'/original.png',name:'立绘.png',role:'立绘',width:1536,height:2048},{library_id:'l',category_id:'c',item_id:'b',available:false,url:'/gone.png',name:'立绘.png'}]};
    const refs=core.suiteReferences(suite,suite.members);
    assert.equal(refs.length,1);
    assert.equal(refs[0].url,'/original.png');
    assert.equal(refs[0].name,'立绘.png');
    assert.equal(refs[0].referenceSuite.item_id,'a');
    assert.equal(refs[0].referenceSuite.revision,3);
    assert.equal(refs[0].width,1536);
});
test('来源快照固定实际运行输入，并排除敏感配置和后续素材编辑', () => {
    assert.equal(typeof core.sourceSnapshot,'function');
    const run={prompt:'铜钥匙',model:'test-model',provider:'p',createdAt:123,api_key:'secret',refs:[{url:'/original.png',name:'立绘',referenceSuite:{id:'s',revision:1,variant:'黑衣',role:'立绘'}}]};
    const snap=core.sourceSnapshot(run);
    run.refs[0].referenceSuite.variant='白衣'; run.prompt='后写';
    assert.equal(snap.prompt,'铜钥匙'); assert.equal(snap.refs[0].referenceSuite.variant,'黑衣'); assert.equal(snap.createdAt,123); assert.equal(snap.api_key,undefined);
});
test('切换画布、删除重建节点或编辑提示词后拒绝旧面板回写', () => {
    assert.equal(typeof core.captureTarget,'function');
    const canvas={id:'A'},node={id:'n'};
    const target=core.captureTarget(canvas,node,'旧文本');
    assert.equal(core.targetMatches(target,canvas,node,'旧文本'),true);
    assert.equal(core.targetMatches(target,{id:'A'},node,'旧文本'),false);
    assert.equal(core.targetMatches(target,canvas,{id:'n'},'旧文本'),false);
    assert.equal(core.targetMatches(target,canvas,node,'新文本'),false);
});

const vm=require('node:vm');
function contextFor(file,names,extra){
    const source=fs.readFileSync(path.join(__dirname,'../static/js/',file),'utf8');
    const snippets=names.map(name=>{const match=new RegExp(`^function ${name}\\(`,'m').exec(source);return match?source.slice(match.index,source.indexOf('\n}',match.index)+2):'';});
    const c=vm.createContext({window:{CanvasEnhancementsCore:core},Date,console,...extra});
    vm.runInContext(snippets.join('\n'),c);return c;
}
const sampleSuite={id:'suite1',revision:1,name:'阿岚',kind:'character',variant:'黑衣',members:[{library_id:'lib1',category_id:'cat1',item_id:'item1',name:'立绘.png',url:'/source.png',width:100,height:200,role:'立绘',available:true}]};
const plain=value=>JSON.parse(JSON.stringify(value));

test('普通画布套装一次撤销、实际连线、原图参数不变，重复应用复用同一来源',()=>{
    let sequence=0,undos=0;
    const gen={id:'gen',type:'generator',inlinePrompt:'阿岚',x:500,y:100,model:'chosen',width:1536,count:4};
    const c=contextFor('canvas.js',['canvasEnhancementPrompt','canvasEnhancementTarget','canvasValidateEnhancementTarget','canvasApplyEnhancementSuite','canvasEnhancementReferenceLimit'],{
        canvas:{id:'A'},nodes:[gen],connections:[],uid:()=>`new${++sequence}`,pushUndo:()=>undos++,
        addNode(node){c.nodes.push(node);return node;},generatorSources:()=>[],canConnect:()=>true,syncGeneratorInputs(){},render(){},scheduleSave(){},defaultPoint:()=>({x:0,y:0})
    });
    assert.equal(typeof c.canvasApplyEnhancementSuite,'function');
    const target=c.canvasEnhancementTarget('gen');
    c.canvasApplyEnhancementSuite(target,sampleSuite,sampleSuite.members);
    assert.equal(c.nodes.length,2);assert.equal(c.connections.length,1);assert.equal(c.connections[0].to,'gen');assert.equal(c.nodes[1].url,'/source.png');assert.equal(c.nodes[1].name,'立绘.png');assert.equal(gen.model,'chosen');assert.equal(gen.width,1536);assert.equal(gen.count,4);assert.equal(undos,1);
    c.canvasApplyEnhancementSuite(target,sampleSuite,sampleSuite.members);assert.equal(c.nodes.length,2);assert.equal(c.connections.length,1);
});
test('普通画布模板应用只改文本，面板期间改稿后拒绝覆盖',()=>{
    const node={id:'p',type:'prompt',text:'原文',model:'已选',width:300,count:8};
    const c=contextFor('canvas.js',['canvasEnhancementPrompt','canvasEnhancementTarget','canvasValidateEnhancementTarget','canvasApplyEnhancementTemplate'],{
        canvas:{id:'A'},nodes:[node],pushUndo(){},refreshNodes(){},scheduleSave(){},scheduleGeneratorInputSync(){}
    });
    assert.equal(typeof c.canvasApplyEnhancementTemplate,'function');
    const target=c.canvasEnhancementTarget('p');
    c.canvasApplyEnhancementTemplate(target,'新文',{id:'t',revision:2,name:'模板'},{role:'阿岚'});
    assert.equal(node.text,'新文');assert.equal(node.model,'已选');assert.equal(node.count,8);assert.equal(node.width,300);
    assert.throws(()=>c.canvasApplyEnhancementTemplate(target,'覆盖',{id:'t'},{}));assert.equal(node.text,'新文');
});
test('智能画布套装真实 input 引用不替换目标图片、尺寸与原参数',()=>{
    let seq=0,undos=0;
    const node={id:'g',type:'smart-image',images:[{url:'/old.png',name:'原图.png'}],x:600,y:0,w:512,h:512,promptDraftText:'阿岚'};
    const c=contextFor('smart-canvas.js',['smartEnhancementPrompt','smartEnhancementTarget','smartValidateEnhancementTarget','smartApplyEnhancementSuite','smartEnhancementReferenceLimit'],{
        canvas:{id:'A'},nodes:[node],selectedId:'g',promptPlainText:()=>node.promptDraftText,activeComposerNode:()=>node,
        pushUndo:()=>undos++,createImageNodeAt(point,images){const source={id:`src${++seq}`,type:'smart-image',images};c.nodes.push(source);return source;},
        connectInputNode(from,to){c.canvas.connections=c.canvas.connections||[];c.canvas.connections.push({from,to,kind:'input'});},render(){},scheduleSave(){},viewportCenter:()=>({x:0,y:0}),
        savePromptDraftForCurrent(){},smartSettingsForNode:()=>({engine:'api'}),visibleReferenceImagesFor:()=>[]
    });
    assert.equal(typeof c.smartApplyEnhancementSuite,'function');
    c.smartApplyEnhancementSuite(c.smartEnhancementTarget('g'),sampleSuite,sampleSuite.members);
    assert.equal(undos,1);assert.equal(c.nodes.length,2);assert.equal(c.canvas.connections[0].kind,'input');assert.equal(c.canvas.connections[0].to,'g');assert.deepEqual(plain(node.images),[{url:'/old.png',name:'原图.png'}]);assert.equal(node.w,512);assert.equal(node.h,512);assert.equal(c.nodes[1].images[0].url,'/source.png');
});
test('智能画布切换选择后变量面板不能把文本写入别的节点',()=>{
    const node={id:'g',type:'smart-image',promptDraftText:'原稿'};let text='原稿';
    const c=contextFor('smart-canvas.js',['smartEnhancementPrompt','smartEnhancementTarget','smartValidateEnhancementTarget','smartApplyEnhancementTemplate'],{
        canvas:{id:'A'},nodes:[node],selectedId:'g',promptPlainText:()=>text,activeComposerNode:()=>node,pushUndo(){},
        setPromptText(value){text=value;},savePromptDraftForCurrent(){},renderInputThumbsRow(){},scheduleSave(){},promptInput:{dataset:{}},render(){}
    });
    assert.equal(typeof c.smartApplyEnhancementTemplate,'function');
    const target=c.smartEnhancementTarget('g');c.selectedId='other';
    assert.throws(()=>c.smartApplyEnhancementTemplate(target,'错误写入',{id:'t'},{}));assert.equal(text,'原稿');
});

test('普通画布运行时记录套装版本和模板，结果日志不会使用后来改过的节点参数',()=>{
    const input={id:'img',type:'image',url:'/source.png',referenceSuite:{id:'s',revision:1,name:'阿岚',variant:'黑衣'}};
    const node={id:'gen',type:'generator',model:'原模型',apiProvider:'p',templateOrigin:{id:'t',name:'模板',revision:1}};
    const c=contextFor('canvas.js',['runSnapshot','canvasEnhancementRunSource'],{nodes:[input,node],serializableCanvasNode:n=>({...n})});
    const run=c.runSnapshot(node,'实际词',[{url:'/source.png',name:'原图',nodeId:'img'}]);
    node.model='后来模型';input.referenceSuite.variant='白衣';
    assert.ok(run.source);assert.equal(run.source.model,'原模型');assert.equal(run.source.refs[0].referenceSuite.variant,'黑衣');assert.equal(run.source.template.id,'t');
});
test('智能画布运行来源不随全局 settings 或后续参考套装变化',()=>{
    const node={id:'gen',type:'smart-image',templateOrigin:{id:'t',revision:1,name:'模板'}};
    const ref={url:'/a.png',referenceSuite:{id:'s',revision:1,variant:'黑衣'}};
    const settings={model:'原模型',engine:'comfly',provider_id:'p',api_key:'不可进入来源'};
    const c=contextFor('smart-canvas.js',['smartRunSnapshot','smartEnhancementRunSource'],{nodes:[node,{id:'ref',images:[ref]}],settings,cloneSmartSettings:s=>({...s}),isApiLikeEngine:()=>false});
    const run=c.smartRunSnapshot(node,'实际词',[{url:'/a.png',name:'参考',nodeId:'ref',imageIndex:0}]);settings.model='后来模型';ref.referenceSuite.variant='白衣';
    assert.ok(run.source);assert.equal(run.source.model,'原模型');assert.equal(run.source.refs[0].referenceSuite.variant,'黑衣');assert.equal(run.source.api_key,undefined);
});

test('同URL不同套装的运行来源只认实际引用节点ID，缺ID不猜套装',()=>{
    const wrong={id:'wrong',type:'image',url:'/same.png',referenceSuite:{id:'wrong-suite',revision:1}},right={id:'right',type:'image',url:'/same.png',referenceSuite:{id:'right-suite',revision:2}};
    const c=contextFor('canvas.js',['canvasEnhancementRunSource'],{nodes:[wrong,right]});
    const source=c.canvasEnhancementRunSource({type:'generator',model:'m'},'词',[{url:'/same.png',nodeId:'right'},{url:'/same.png'}]);
    assert.equal(source.refs[0].referenceSuite.id,'right-suite');assert.equal(source.refs[1].referenceSuite,null);
});
test('Comfy来源不会拿到切引擎前遗留的API模型和供应商',()=>{
    const c=contextFor('smart-canvas.js',['smartEnhancementRunSource'],{nodes:[]});
    const source=c.smartEnhancementRunSource({},'词',[],{engine:'comfy',model:'旧API模型',provider_id:'旧API',comfyMode:'custom',comfyWorkflow:'自己的工作流.json'});
    assert.equal(source.model,'自己的工作流.json');assert.equal(source.provider,'ComfyUI');
});
test('参考图超过原入口容量时拒绝整个应用，保留节点和历史',()=>{
    let undos=0;
    const node={id:'g',type:'generator',inlinePrompt:'词'};
    const members=Array.from({length:21},(_,index)=>({library_id:'l',category_id:'c',item_id:`i${index}`,available:true,url:`/${index}.png`}));
    const c=contextFor('canvas.js',['canvasEnhancementPrompt','canvasEnhancementTarget','canvasValidateEnhancementTarget','canvasApplyEnhancementSuite','canvasEnhancementReferenceLimit'],{canvas:{id:'A'},nodes:[node],connections:[],CANVAS_REFERENCE_IMAGE_MAX:20,uid:()=>'',pushUndo:()=>undos++,addNode(item){c.nodes.push(item);return item;},canConnect:()=>true,generatorSources:()=>[],syncGeneratorInputs(){},render(){},scheduleSave(){},defaultPoint:()=>({x:0,y:0})});
    assert.throws(()=>c.canvasApplyEnhancementSuite(c.canvasEnhancementTarget('g'),{id:'s',revision:1,members},members),/20/);
    assert.equal(c.nodes.length,1);assert.equal(undos,0);
});

test('非模态来源面板接收键盘焦点，关闭后恢复原控件且不触发画布键盘事件',()=>{
    const doc={activeElement:null};
    class Element {
        constructor(tag){this.tagName=tag.toUpperCase();this.children=[];this.handlers={};this.isConnected=false;this.classList={};}
        append(...items){items.forEach(item=>{this.children.push(item);item.parent=this;item.isConnected=this.isConnected;});}
        setAttribute(){} addEventListener(type,fn){this.handlers[type]=fn;} focus(){doc.activeElement=this;}
        remove(){this.isConnected=false;this.children.forEach(child=>child.isConnected=false);} contains(item){return this===item||this.children.some(child=>child.contains?.(item));}
    }
    doc.createElement=tag=>new Element(tag);doc.body=new Element('body');doc.body.isConnected=true;
    const opener=new Element('button');doc.body.append(opener);opener.focus();
    const c=vm.createContext({window:{CanvasEnhancementsCore:core,addEventListener(){}},document:doc,Date,URL,location:{href:'http://localhost'},console});
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../static/js/canvas-enhancements-ui.js'),'utf8'),c);
    c.window.CanvasEnhancements.openSource(null);
    assert.notEqual(doc.activeElement,opener);assert.equal(doc.activeElement.tagName,'BUTTON');
    const panel=doc.body.children[1];let stopped=false;
    panel.handlers.keydown({key:'Escape',isComposing:false,stopPropagation(){stopped=true;},preventDefault(){}});
    assert.equal(stopped,true);assert.equal(doc.activeElement,opener);
});

test('RunningHub由模型切换工作流后不记录残留rhModel',()=>{
    const c=contextFor('canvas.js',['canvasEnhancementRunSource'],{nodes:[]});
    const source=c.canvasEnhancementRunSource({type:'rh',rhMode:'workflow',rhModel:'旧模型',workflowId:'wf-new'},'词',[]);
    assert.equal(source.model,'wf-new');assert.equal(source.provider,'RunningHub');
});
test('自定义工作流来源只记录本次实际图片槽位数，API模型别名按实际解析',()=>{
    const c=contextFor('canvas.js',['canvasEnhancementRunSource'],{nodes:[],comfyFields:()=>[{id:'slot1'}],resolveImageProviderId:()=> 'actual-provider',resolveImageModel:()=> 'actual-model'});
    const custom=c.canvasEnhancementRunSource({type:'comfy',mode:'custom',comfyWorkflow:'custom.json'},'词',[{url:'/a.png'},{url:'/b.png'}]);
    assert.equal(custom.refs.length,1);assert.equal(custom.refs[0].url,'/a.png');
    const api=c.canvasEnhancementRunSource({type:'generator',model:'gpt',apiProvider:'old'},'词',[]);
    assert.equal(api.model,'actual-model');assert.equal(api.provider,'actual-provider');
});

test('RunningHub工作流固定图无法从上游推定时诚实标记未记录，模型模式保留真实参考',()=>{
    const c=contextFor('canvas.js',['canvasEnhancementRunSource'],{nodes:[]});
    const source=c.canvasEnhancementRunSource({type:'rh',rhMode:'workflow',workflowId:'wf'},'词',[{url:'/not-necessarily-used.png'}]);
    assert.equal(source.refs.length,0);assert.equal(source.referenceNote,'实际工作流提示词及参考图未记录');
    const model=c.canvasEnhancementRunSource({type:'rh',rhMode:'model',rhModel:'m'},'词',[{url:'/used.png'}]);assert.equal(model.refs.length,1);
    const smart=contextFor('smart-canvas.js',['smartEnhancementRunSource'],{nodes:[],selectedRunningHubRef:()=>({kind:'app',id:'app1'})});
    const app=smart.smartEnhancementRunSource({},'词',[{url:'/not-necessarily-used.png'}],{engine:'runninghub'});
    assert.equal(app.model,'app1');assert.equal(app.refs.length,0);assert.equal(app.referenceNote,'实际工作流提示词及参考图未记录');
});

test('固定参数工作流与不使用提示词的增强流程不虚报画布文本为实际提交词',()=>{
    const c=contextFor('canvas.js',['canvasEnhancementRunSource'],{nodes:[]});
    const workflow=c.canvasEnhancementRunSource({type:'rh',rhMode:'workflow',workflowId:'wf'},'上游不一定用的文本',[]);
    assert.equal(workflow.prompt,'');assert.match(workflow.referenceNote,/提示词/);
    const enhance=c.canvasEnhancementRunSource({type:'comfy',mode:'enhance'},'不会提交的词',[{url:'/input.png'}]);assert.equal(enhance.prompt,'');
});

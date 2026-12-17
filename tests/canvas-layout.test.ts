import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source=readFileSync(new URL('../integrations/canvas/runtime-source/static/js/canvas.js',import.meta.url),'utf8');
const syntax=ts.createSourceFile('canvas.js',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
function implementation(name:string,context:Record<string,unknown>={}){
 const declaration=syntax.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text===name);
 assert.ok(declaration,`缺少可执行布局函数 ${name}`);
 return vm.runInNewContext(`${declaration.getText(syntax)};${name}`,context) as (...args:any[])=>any;
}

test('新文字节点提供420宽阅读区，并保留点击位置及正文模型设置',()=>{
 const create=implementation('addReferenceTextNode',{uid:()=> 'text-new',defaultPoint:()=>({x:20,y:30}),defaultChatProviderId:()=> 'provider',nextReferenceNodeNumber:()=>1,resolveChatModel:()=> 'model',addNode:(node:unknown)=>node});
 const node=create({x:120,y:180});
 assert.equal(node.w,420);assert.equal(node.referenceTextUiVersion,4);assert.equal(node.x,120);assert.equal(node.y,180);
 assert.equal(node.text,'');assert.equal(node.generatedText,'');assert.equal(node.llmProvider,'provider');assert.equal(node.model,'model');
});

test('旧默认文字尺寸只迁移一次，节点位置、输入及生成正文逐字保留',()=>{
 const normalize=implementation('normalizeReferenceTextNodeLayout');
 for(const item of [{w:200,referenceTextUiVersion:3},{w:256},{w:310,referenceTextUiVersion:2},{w:0}]){
  const node={id:'existing',type:'prompt',referenceNodeKind:'text',x:-31,y:85,text:'用户原始输入\n保持换行',generatedText:'生成的完整正文',...item};
  assert.equal(normalize(node),true);assert.equal(node.w,420);assert.equal(node.referenceTextUiVersion,4);
  assert.equal(node.x,-31);assert.equal(node.y,85);assert.equal(node.text,'用户原始输入\n保持换行');assert.equal(node.generatedText,'生成的完整正文');
  assert.equal(normalize(node),false);
 }
});

test('既有自定义宽高和新版手动尺寸不被默认尺寸迁移覆盖，其他节点不变',()=>{
 const normalize=implementation('normalizeReferenceTextNodeLayout');
 for(const node of [{referenceNodeKind:'text',referenceTextUiVersion:3,w:560,h:480},{referenceNodeKind:'text',referenceTextUiVersion:3,w:310,h:360},{referenceNodeKind:'text',referenceTextUiVersion:4,w:200,h:220}]){
  const {w,h}=node;normalize(node);assert.equal(node.w,w);assert.equal(node.h,h);
 }
 const image={referenceNodeKind:'image',w:360,h:200};const before=JSON.stringify(image);
 assert.equal(normalize(image),false);assert.equal(JSON.stringify(image),before);
});

test('点击正文仍能选中文字节点并打开输入区，阅读滚动不拖动画布',()=>{
 const events=new Map<string,(event:any)=>void>();const selected=new Set(['other']);let bound=0,refreshed=0;
 const bind=implementation('bindReferenceTextOutput',{selected,bindScrollableText:()=>bound++,refreshSelectionVisuals:()=>refreshed++});
 bind({addEventListener:(name:string,fn:(event:any)=>void)=>events.set(name,fn)},{id:'text'});
 assert.equal(bound,1);events.get('mousedown')!({button:0});assert.deepEqual([...selected],['text']);assert.equal(refreshed,1);
 events.get('mousedown')!({button:0});assert.equal(refreshed,1);
});

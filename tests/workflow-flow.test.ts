import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as model from '../src/workflow/model.ts';
import * as asyncState from '../src/workflow/async-state.ts';
import * as previewState from '../src/workflow/preview-state.ts';
import {createJob} from '../src/workflow/api.ts';
import type {StageId,WorkflowState} from '../src/workflow/model.ts';

type Element={type:unknown;props:Record<string,any>};
const source=readFileSync(new URL('../src/workflow/Workflow.tsx',import.meta.url),'utf8');
const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText;
function draft(legacy=false):WorkflowState{
 let doc=model.confirmStage(model.setSource(model.createWorkflow('flow-test'),'原稿','第一章 夜雨\n完整原文'),'source');
 for(const stage of ['synopsis','characters','outline'] as StageId[])doc=model.confirmStage(model.setStageText(doc,stage,`${stage}正文`),stage);
 doc=model.setStageText(doc,'script','第一集 夜雨\n完整剧本正文');
 if(legacy){doc=model.confirmStage(doc,'script');for(const stage of ['score','quality'] as StageId[])doc=model.confirmStage(model.setStageText(doc,stage,`旧${stage}报告，保留全部原文。`),stage);}
 return {doc,settings:{episodeCount:1,episodeMinutes:2,genre:'短剧'},review:{script:'独立审核正文',revision:1,score:'独立评分',quality:'独立质检',scoreStale:false,qualityStale:false},pending:null};
}
function render(state:WorkflowState,mode:'novel'|'score'|'quality'='novel',stage:StageId='script'){
 let stateIndex=0;const changes:{index:number;value:unknown}[]=[];let exported:Blob|null=null;const effects:(()=>unknown)[]=[];
 const module={exports:{} as {default:(props:unknown)=>Element}};const jsx=(type:unknown,props:Record<string,any>)=>({type,props});
 const context=vm.createContext({module,exports:module.exports,Blob,URL:{createObjectURL:(blob:Blob)=>{exported=blob;return 'blob:test';},revokeObjectURL(){}},setTimeout(){},clearTimeout(){},
 window:{addEventListener(){},removeEventListener(){}},
 document:{createElement:()=>({click(){},remove(){}}),body:{appendChild(){}}},
 require:(name:string)=>{
  if(name==='react/jsx-runtime')return {jsx,jsxs:jsx};
  if(name==='react')return {useState:(initial:unknown)=>{const index=stateIndex++;return [index===0?state:index===1?stage:initial,(value:unknown)=>changes.push({index,value})];},useRef:(current:unknown)=>({current}),useMemo:(fn:()=>unknown)=>fn(),useEffect:(fn:()=>unknown)=>effects.push(fn)};
  if(name==='./model')return model;if(name==='./async-state')return asyncState;if(name==='./preview-state')return previewState;
  if(name==='./storage')return {loadState:async()=>state,saveState:async()=>{}};
  if(name==='./api')return {getJob:async(id:string)=>({id,status:'completed',text:'历史在途审核结果'}),serviceStatus:async()=>({enabled:true,authenticated:true,directAccess:true,model:'合成测试'})};
  return {};
 }});
 vm.runInContext(code,context);
 const tree=module.exports.default({projectId:'flow-test',title:'测试项目',mode,onBack(){}});
 function all(node:unknown):Element[]{if(Array.isArray(node))return node.flatMap(child=>all(child));if(!node||typeof node!=='object')return [];const element=node as Element;return [element,...all(element.props?.children)];}
 const elements=all(tree);
 return {elements,changes,effects,text:(node:unknown)=>text(node),exported:()=>exported,button:(label:string)=>elements.find(item=>item.type==='button'&&(text(item)===label||item.props.title===label))!};
}
function text(node:unknown):string{if(Array.isArray(node))return node.map(text).join('');if(node===null||node===undefined||typeof node==='boolean')return '';if(typeof node!=='object')return String(node);return text((node as Element).props?.children);}

test('创作导航止于正文，确认正文即完成且不进入评分质检',()=>{
 const view=render(draft());const nav=view.elements.find(item=>item.type==='nav'&&item.props['aria-label']==='剧本制作流程')!;
 for(const label of ['剧本评分','剧本质检','评分诊断','问题检查'])assert.equal(text(nav).includes(label),false);
 for(const label of ['原文拆章','故事梗概','人物小传','分集大纲','最终剧本'])assert.ok(text(nav).includes(label));
 const complete=view.button('确认并完成创作');assert.ok(complete);complete.props.onClick();
 const saved=view.changes.find(change=>change.index===0)?.value as WorkflowState;
 assert.equal(saved.doc.stages.script.status,'confirmed');assert.equal(saved.doc.stages.score.status,'empty');
 assert.equal(view.changes.some(change=>change.index===1&&['score','quality'].includes(String(change.value))),false);
});

test('剧本医生合并两个旧入口，保留评分诊断和问题检查且旧quality模式可直接检查',async()=>{
 for(const mode of ['score','quality'] as const){
  const view=render(draft(),mode,'source');const nav=view.elements.find(item=>item.type==='nav')!;
  for(const label of ['导入剧本','评分诊断','问题检查'])assert.ok(text(nav).includes(label));
  assert.ok(view.elements.some(item=>item.props.className==='wf-project-type'&&text(item)==='剧本医生'));
  view.button(mode==='quality'?'开始问题检查':'开始评分诊断').props.onClick();
  assert.ok(view.changes.some(change=>change.index===1&&change.value===mode));
  view.button('导出全部稿件').props.onClick();const report=await view.exported()!.text();
  assert.ok(report.includes('独立评分'));assert.ok(report.includes('独立质检'));
 }
});

test('新创作导出不附带空审核阶段，旧稿件审核报告仍可完整导出且存档有效',async()=>{
 const fresh=render(draft());fresh.button('导出全部稿件').props.onClick();const freshText=await fresh.exported()!.text();
 assert.ok(freshText.includes('完整剧本正文'));for(const label of ['剧本评分','剧本质检','评分诊断','问题检查'])assert.equal(freshText.includes(label),false);
 const legacy=draft(true);const before=JSON.stringify(legacy);const view=render(legacy);view.button('导出全部稿件').props.onClick();const output=await view.exported()!.text();
 assert.ok(output.includes('旧score报告，保留全部原文。'));assert.ok(output.includes('旧quality报告，保留全部原文。'));
 assert.deepEqual(model.validateWorkflow(legacy.doc),legacy.doc);assert.equal(JSON.stringify(legacy),before);
});

test('新创作请求仅提交创作阶段资料，独立审核仍只要求原剧本',async()=>{
 const oldFetch=globalThis.fetch;const payloads:any[]=[];
 globalThis.fetch=async(_url,init)=>{payloads.push(JSON.parse(String(init?.body)));return new Response(JSON.stringify({id:'synthetic',status:'queued'}),{status:200});};
 try{
  const state=draft(true);await createJob('script','标题',state,'完整原文');
  assert.deepEqual(Object.keys(payloads[0].documents),['synopsis','characters','outline','script']);
  for(const stage of ['score','quality'] as const){await createJob(stage,'标题',state,state.review.script,true);assert.deepEqual(payloads.at(-1).documents,{script:{text:'独立审核正文',status:'confirmed'}});}
  await assert.rejects(createJob('score','标题',state,'原文'),/独立|流程/);assert.equal(payloads.length,3);
 }finally{globalThis.fetch=oldFetch;}
});


test('旧创作审核任务恢复与完成时保留结果，并停留正文而不重新显示审核步骤',async()=>{
 for(const stage of ['score','quality'] as const){
  const state=draft();state.pending={id:'legacy-job',stage,revision:state.doc.updatedAt,mode:'novel'};
  const view=render(state,'novel','source');view.effects.forEach(effect=>effect());
  await new Promise(resolve=>setImmediate(resolve));
  const stageChanges=view.changes.filter(change=>change.index===1);
  assert.equal(stageChanges.length,2);assert.ok(stageChanges.every(change=>change.value==='script'));
  const saved=view.changes.filter(change=>change.index===0).at(-1)!.value as WorkflowState;
  assert.equal(saved.doc.stages[stage].text,'历史在途审核结果');assert.equal(saved.doc.stages.script.text,'第一集 夜雨\n完整剧本正文');assert.equal(saved.pending,null);
 }
});

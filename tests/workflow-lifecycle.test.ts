import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import {createWorkflow} from '../src/workflow/model.ts';
import type {PendingJob,WorkflowState} from '../src/workflow/model.ts';
import {mergeSubmittedJob,operationIsCurrent} from '../src/workflow/async-state.ts';

const source=readFileSync(new URL('../src/workflow/Workflow.tsx',import.meta.url),'utf8');
const syntax=ts.createSourceFile('Workflow.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function handler(name:string,context:Record<string,unknown>){
 let expression='';
 function visit(node:ts.Node){
  if(ts.isVariableDeclaration(node)&&node.name.getText(syntax)===name&&node.initializer)expression=node.initializer.getText(syntax);
  if(name==='onCancel'&&ts.isJsxAttribute(node)&&node.name.getText(syntax)===name&&node.initializer&&ts.isJsxExpression(node.initializer))expression=node.initializer.expression!.getText(syntax);
  ts.forEachChild(node,visit);
 }
 visit(syntax);assert.ok(expression,`未找到 ${name} 事件函数`);
 const code=ts.transpileModule(`const run=${expression};run`,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
 return vm.runInNewContext(code,context);
}
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};}
const initial=():WorkflowState=>({doc:createWorkflow('project-a'),settings:{episodeCount:1,episodeMinutes:2,genre:'短剧'},review:{script:'旧稿',revision:1,score:'',quality:'',scoreStale:false,qualityStale:false},pending:null});
function generateHarness(){
 const state=initial();let stored=state;const writes:WorkflowState[]=[];const updates:WorkflowState[]=[];const errors:string[]=[];
 const context={state,busy:false,stage:'score',review:true,projectId:'project-a',title:'任务测试',selected:'',lifecycle:{current:1},current:{current:state},
  setError:(text:string)=>errors.push(text),setStage(){},setJobProgress(){},setStarting(){},setNotice(){},setService(){},
  connectService:async()=>true,
  saveState:async(_id:string,next:WorkflowState)=>{stored=next;writes.push(next);},
  createJob:async()=>({id:'job-late'}),
  attachPendingJob:async(_id:string,pending:PendingJob)=>{stored=mergeSubmittedJob(stored,pending);return stored;},
  update:(next:WorkflowState)=>{context.current.current=next;updates.push(next);},
  mergeSubmittedJob,operationIsCurrent,message:(error:Error)=>error.message,WorkflowApiError:class extends Error{status=500;},
 };
 return {context,writes,updates,errors,read:()=>stored,reopen:(next:WorkflowState)=>{stored=next;context.lifecycle.current++;},run:()=>handler('generate',context)() as Promise<void>};
}

test('真实生成事件：提交响应晚于重开项目时，仅追加任务并保留新稿',async()=>{
 const test=generateHarness();const request=deferred<{id:string}>();const sent=deferred<void>();
 test.context.createJob=()=>{sent.resolve();return request.promise;};
 const running=test.run();await sent.promise;
 const fresh={...initial(),review:{...initial().review,script:'重开后新稿',revision:2}};test.reopen(fresh);
 request.resolve({id:'job-late'});await running;
 assert.equal(test.read().review.script,'重开后新稿');assert.equal(test.read().pending?.id,'job-late');
 assert.equal(test.updates.length,0);assert.equal(test.writes.length,1);
});

test('真实生成事件：连接阶段离页，旧事件不得保存旧稿或继续提交',async()=>{
 const test=generateHarness();const connection=deferred<boolean>();test.context.connectService=()=>connection.promise;
 let submitted=false;test.context.createJob=async()=>{submitted=true;return {id:'should-not-submit'};};
 const running=test.run();test.reopen({...initial(),review:{...initial().review,script:'新稿'}});
 connection.resolve(true);await running;
 assert.equal(test.writes.length,0);assert.equal(submitted,false);assert.equal(test.read().review.script,'新稿');
});

test('真实生成事件：持久任务写入完成后才启动轮询，期间新编辑不被存储快照覆盖',async()=>{
 const test=generateHarness();const attachment=deferred<WorkflowState>();const received=deferred<void>();
 test.context.attachPendingJob=()=>{received.resolve();return attachment.promise;};
 const running=test.run();await received.promise;
 assert.equal(test.updates.length,0);
 const fresh={...initial(),review:{...initial().review,script:'当前新稿',revision:2}};test.context.current.current=fresh;
 attachment.resolve({...initial(),pending:{id:'job-late',mode:'review',stage:'score',revision:1}});await running;
 assert.equal(test.context.current.current.review.script,'当前新稿');assert.equal(test.context.current.current.pending?.id,'job-late');
});

test('真实导入事件：索引期间原稿变化后，不用旧快照覆盖当前资料',async()=>{
 const state=initial();const indexed=deferred<unknown>();const requested=deferred<void>();const updates:unknown[]=[];
 const context={state,importText:'待导入全文',importing:false,readingFiles:false,review:false,lifecycle:{current:1},current:{current:state},
  setImporting(){},setError(){},setResumeImport(){},setService(){},setDialog(){},setImportText(){},setStage(){},setNotice(){},
  connectService:async()=>true,indexSource:()=>{requested.resolve();return indexed.promise;},sourceKind:'script',
  update:(next:unknown)=>updates.push(next),operationIsCurrent,message:(error:Error)=>error.message,WorkflowApiError:class extends Error{status=500;},
 };
 const running=handler('importSource',context)();await requested.promise;
 context.current.current={...state,sourceText:'后续导入资料'};indexed.resolve({chapters:[]});await running;
 assert.equal(updates.length,0);assert.equal(context.current.current.sourceText,'后续导入资料');
});

test('导入对话框 Esc 先阻止原生关闭，由处理中状态决定是否卸载',()=>{
 const calls:string[]=[];const cancel=handler('onCancel',{onClose:()=>calls.push('受控关闭')});
 cancel({preventDefault:()=>calls.push('阻止原生关闭')});
 assert.deepEqual(calls,['阻止原生关闭','受控关闭']);
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import {createWorkflow,setGeneratedStageText,workflowDisplayStage,workflowStages} from '../src/workflow/model.ts';
import {advancePending} from '../src/workflow/async-state.ts';
import {applyJobPreview,beginPreview,creativePreviewStage,interruptPreview,samePreviewScope} from '../src/workflow/preview-state.ts';
import type {PreviewState} from '../src/workflow/preview-state.ts';
import type {Job} from '../src/workflow/api.ts';
import type {WorkflowState} from '../src/workflow/storage.ts';

const source=readFileSync(new URL('../src/workflow/Workflow.tsx',import.meta.url),'utf8');
const syntax=ts.createSourceFile('Workflow.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function polling(context:Record<string,unknown>){
 let expression='';
 function visit(node:ts.Node){if(ts.isCallExpression(node)&&node.expression.getText(syntax)==='useEffect'&&node.arguments[0]?.getText(syntax).includes('getJob(pending.id'))expression=node.arguments[0].getText(syntax);ts.forEachChild(node,visit);}
 visit(syntax);assert.ok(expression,'未找到任务轮询效果');
 const code=ts.transpileModule(`(()=>{const effect=${expression};return effect();})()`,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
 return vm.runInNewContext(code,context) as ()=>void;
}
function fixture(){
 const doc=createWorkflow('project-a');
 const state:WorkflowState={doc,settings:{episodeCount:1,episodeMinutes:2,genre:'短剧'},review:{script:'',revision:0,score:'',quality:'',scoreStale:false,qualityStale:false},pending:{id:'job-a',stage:'synopsis',mode:'novel',revision:doc.updatedAt}};
 const calls:{id:string;sequence:number|undefined}[]=[];const saved:WorkflowState[]=[];const updated:WorkflowState[]=[];
 const timers=new Map<number,{fn:()=>void;delay:number}>();let timerId=0;
 const answers:(Job|Error|Promise<Job>)[]=[];
 const context={state,current:{current:state},previewCurrent:{current:null as PreviewState|null},projectId:'project-a',review:false,
  setExpiredPending(){},setJobProgress(){},setStage(){},setEditing(){},setNotice(){},setError(){},setService(){},setRecovered(){},
  showPreview:(next:PreviewState|null)=>{context.previewCurrent.current=next;},
  getJob:async(id:string,sequence?:number)=>{calls.push({id,sequence});const answer=answers.shift();if(answer instanceof Error)throw answer;if(!answer)throw new Error('缺少合成响应');return answer;},
  update:(next:WorkflowState)=>{context.current.current=next;updated.push(next);},saveState:async(_id:string,next:WorkflowState)=>{saved.push(next);},
  setTimeout:(fn:()=>void,delay:number)=>{const id=++timerId;timers.set(id,{fn,delay});return id;},clearTimeout:(id:number)=>timers.delete(id),
  applyJobPreview,beginPreview,creativePreviewStage,interruptPreview,samePreviewScope,advancePending,setGeneratedStageText,workflowDisplayStage,workflowStages,
  message:(error:Error)=>error.message,WorkflowApiError:class extends Error{status=500;},
 };
 const settle=()=>new Promise(resolve=>setImmediate(resolve));
 const next=async()=>{const [id,timer]=[...timers.entries()][0]||[];assert.ok(timer,'应继续轮询原任务');timers.delete(id);timer.fn();await settle();return timer.delay;};
 return {context,calls,saved,updated,answers,timers,settle,next,start:()=>polling(context)};
}
const running=(sequence=1,text='逐步到达的正文'):Job=>({id:'job-a',status:'running',preview:{sequence,text,label:'故事梗概',kind:'result'}});

test('真实轮询每600毫秒接收变更，预览不保存或修改稿件版本，完成才保存正式结果',async()=>{
 const app=fixture();const revision=app.context.state.doc.updatedAt;app.answers.push(running(),{id:'job-a',status:'completed',text:'最终规范稿件'});
 app.start();await app.settle();
 assert.equal(app.context.previewCurrent.current?.snapshot?.text,'逐步到达的正文');
 assert.equal(app.updated.length,0);assert.equal(app.saved.length,0);assert.equal(app.context.current.current.doc.updatedAt,revision);
 assert.equal(await app.next(),600);assert.deepEqual(app.calls,[{id:'job-a',sequence:undefined},{id:'job-a',sequence:1}]);
 assert.equal(app.context.current.current.doc.stages.synopsis.text,'最终规范稿件');assert.equal(app.context.current.current.pending,null);
 assert.equal(app.saved.length,1);assert.equal(app.context.previewCurrent.current,null);
});

test('真实轮询断网保留正文与pending，重新进入查询首轮仍取全文且不提交新任务',async()=>{
 const app=fixture();app.answers.push(running(),new Error('合成断网'));const stop=app.start();await app.settle();await app.next();
 assert.equal(app.context.previewCurrent.current?.snapshot?.text,'逐步到达的正文');assert.equal(app.context.previewCurrent.current?.status,'interrupted');
 assert.equal(app.context.current.current.pending?.id,'job-a');assert.equal(app.updated.length,0);stop();
 app.answers.push(running(2,'恢复后的完整正文'));app.start();await app.settle();
 assert.equal(app.calls.at(-1)?.sequence,undefined);assert.equal(app.context.previewCurrent.current?.snapshot?.text,'恢复后的完整正文');
});

test('连续五次断网暂停后手动恢复仍查询同一任务并保留已显示正文',async()=>{
 const app=fixture();app.answers.push(running(),...Array.from({length:5},()=>new Error('合成持续断网')));app.start();await app.settle();
 for(let index=0;index<5;index++)await app.next();
 assert.equal(app.timers.size,0);assert.equal(app.calls.length,6);assert.equal(app.updated.length,0);
 assert.equal(app.context.current.current.pending?.id,'job-a');assert.equal(app.context.previewCurrent.current?.snapshot?.text,'逐步到达的正文');
 app.answers.push(running(6,'恢复后的完整正文'));app.start();await app.settle();
 assert.deepEqual(app.calls.at(-1),{id:'job-a',sequence:undefined});assert.equal(app.context.previewCurrent.current?.snapshot?.text,'恢复后的完整正文');
});

test('任务失败保留未完成片段，但不覆盖已有正式稿件',async()=>{
 const app=fixture();app.context.state.doc.stages.synopsis.text='旧的正式稿件';
 app.answers.push({...running(3,'未写完的新片段'),status:'failed',error:'模型中断'});app.start();await app.settle();
 assert.equal(app.context.previewCurrent.current?.status,'failed');assert.equal(app.context.previewCurrent.current?.snapshot?.text,'未写完的新片段');
 assert.equal(app.context.current.current.doc.stages.synopsis.text,'旧的正式稿件');assert.equal(app.context.current.current.pending,null);
});

test('切换项目清理轮询后迟到响应不得更新预览或正式稿件',async()=>{
 const app=fixture();let resolve!:(job:Job)=>void;app.answers.push(new Promise(done=>{resolve=done;}));
 const stop=app.start();stop();const other=beginPreview({projectId:'project-b',jobId:'job-b',stage:'outline'});app.context.previewCurrent.current=other;
 resolve(running(4,'旧项目迟到片段'));await app.settle();
 assert.equal(app.context.previewCurrent.current,other);assert.equal(app.updated.length,0);assert.equal(app.saved.length,0);
});

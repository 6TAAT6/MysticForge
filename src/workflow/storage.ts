import { createWorkflow, validateWorkflow, restoreReviewState } from './model';
import type { WorkflowState, SourceFile, PendingJob } from './model';
import { mergeSubmittedJob } from './async-state';
export type { Settings, PendingJob, WorkflowState } from './model';
const initial = (projectId:string):WorkflowState => ({doc:createWorkflow(projectId),settings:{episodeCount:3,episodeMinutes:2,genre:'短剧'},review:{script:'',revision:0,score:'',quality:'',scoreStale:false,qualityStale:false},pending:null});
let connection:Promise<IDBDatabase>|undefined;
function database(){return connection ||= new Promise((resolve,reject)=>{const request=indexedDB.open('jubao-script-workflows',1);request.onupgradeneeded=()=>request.result.createObjectStore('projects',{keyPath:'id'});request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(new Error('无法打开本地稿件存储，请检查浏览器权限。'));});}
export async function loadState(id:string):Promise<WorkflowState>{const db=await database();return new Promise((resolve,reject)=>{const request=db.transaction('projects','readonly').objectStore('projects').get(id);request.onerror=()=>reject(new Error('读取稿件失败'));request.onsuccess=()=>{if(!request.result){resolve(initial(id));return;}const data=request.result.state;const doc=validateWorkflow(data?.doc);if(!doc||doc.projectId!==id){reject(new Error('稿件存储格式异常。为避免覆盖原稿，请先导出备份后处理。'));return;}const state=initial(id);state.doc=doc;if(['novel','script','outline'].includes(data.sourceKind))state.sourceKind=data.sourceKind;if(['novel','script','outline'].includes(data.indexedSourceKind))state.indexedSourceKind=data.indexedSourceKind;if(typeof data.sourceText==='string')state.sourceText=data.sourceText;if(Array.isArray(data.sourceFiles))state.sourceFiles=data.sourceFiles.filter(isSourceFile);if(Array.isArray(data.recovered))state.recovered=data.recovered.filter((r:unknown)=>r&&typeof r==='object'&&typeof (r as {jobId:unknown}).jobId==='string'&&typeof (r as {text:unknown}).text==='string'&&['synopsis','characters','outline','script','score','quality'].includes(String((r as {stage:unknown}).stage)));if(Array.isArray(data.sourceWarnings))state.sourceWarnings=data.sourceWarnings.filter((v:unknown)=>typeof v==='string');if(typeof data.sourceSha256==='string')state.sourceSha256=data.sourceSha256;if(data.settings&&Number.isInteger(data.settings.episodeCount)&&data.settings.episodeCount>=1&&data.settings.episodeCount<=80&&Number.isFinite(data.settings.episodeMinutes)&&data.settings.episodeMinutes>=1&&data.settings.episodeMinutes<=20&&typeof data.settings.genre==='string')state.settings=data.settings;const review=restoreReviewState(data.review);if(review)state.review=review;if(isPendingJob(data.pending))state.pending=data.pending;if(Array.isArray(data.waitingJobs))state.waitingJobs=data.waitingJobs.filter(isPendingJob);if(!state.pending&&state.waitingJobs?.length)state.pending=state.waitingJobs.shift()!;resolve(state);};});}
export async function saveState(id:string,state:WorkflowState){const db=await database();return new Promise<void>((resolve,reject)=>{const transaction=db.transaction('projects','readwrite');transaction.objectStore('projects').put({id,state});transaction.oncomplete=()=>resolve();transaction.onerror=()=>reject(new Error('稿件未能保存，可能是浏览器空间不足。请先下载备份。'));transaction.onabort=()=>reject(new Error('稿件保存被中断，请重试。'));});}

function isSourceFile(value:unknown):value is SourceFile{
 if(!value||typeof value!=='object')return false;
 const item=value as Record<string,unknown>;
 return typeof item.name==='string'&&typeof item.format==='string'&&typeof item.characters==='number'&&Number.isFinite(item.characters)&&item.characters>=0&&Array.isArray(item.warnings)&&item.warnings.every((warning:unknown)=>typeof warning==='string');
}
function isPendingJob(value:unknown):value is PendingJob{
 if(!value||typeof value!=='object')return false;
 const item=value as Record<string,unknown>;
 return typeof item.id==='string'&&item.id.length>0&&['synopsis','characters','outline','script','score','quality'].includes(String(item.stage))&&typeof item.revision==='number'&&Number.isSafeInteger(item.revision)&&item.revision>=0&&['novel','review'].includes(String(item.mode));
}
export async function attachPendingJob(id:string,pending:PendingJob):Promise<WorkflowState>{
 const db=await database();
 return new Promise((resolve,reject)=>{
  const transaction=db.transaction('projects','readwrite');
  const store=transaction.objectStore('projects');const request=store.get(id);
  let merged:WorkflowState;
  request.onsuccess=()=>{
   const latest=request.result?.state;
   if(!latest||!validateWorkflow(latest.doc)||latest.doc.projectId!==id){transaction.abort();return;}
   merged=mergeSubmittedJob(latest,pending);store.put({id,state:merged});
  };
  transaction.oncomplete=()=>resolve(merged);
  transaction.onerror=()=>reject(new Error('任务已受理，但任务记录暂未保存，请保留当前页面重试。'));
  transaction.onabort=()=>reject(new Error('任务已受理，但原稿状态发生变化，未覆盖现有资料。'));
 });
}

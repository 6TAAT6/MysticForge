import type { StageId, SourceKind } from './model';
import { workflowStages } from './model.ts';
import type { WorkflowState } from './storage';
export type ServiceStatus={enabled:boolean;model:string;authenticated:boolean;directAccess:boolean};
export type JobProgress={current:number;total:number;label:string};
export type JobPreview={sequence:number;text:string;label:string;kind:'preparation'|'result'};
export type Job={id:string;status:'queued'|'running'|'completed'|'failed';text?:string;error?:string;progress?:JobProgress;preview?:JobPreview};
export class WorkflowApiError extends Error { status:number; constructor(message:string,status:number){super(message);this.status=status;} }
async function send<T>(path:string,body?:unknown):Promise<T>{
 const response=await fetch(`/api/workflow/${path}`,{method:body===undefined?'GET':'POST',credentials:'same-origin',headers:body===undefined?{}:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 let result;try{result=await response.json();}catch{throw new Error('生成服务暂不可用，请稍后重试。');}
 if(!response.ok)throw new WorkflowApiError(typeof result?.error==='string'?result.error:'请求未能完成',response.status);
 return result as T;
}

export type ImportedFile={name:string;text:string;format:string;warnings:string[]};
export async function importFile(file:File):Promise<ImportedFile>{
 const submit=async()=>{
  const response=await fetch('/api/workflow/import-file',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/octet-stream','X-File-Name':encodeURIComponent(file.name)},body:file});
  let result;try{result=await response.json();}catch{throw new Error('文件解析服务暂不可用，请重试。');}
  if(!response.ok)throw new WorkflowApiError(typeof result?.error==='string'?result.error:'文件未能解析',response.status);
  if(typeof result?.text!=='string'||!result.text.trim()||typeof result.name!=='string'||typeof result.format!=='string'||!Array.isArray(result.warnings))throw new Error('文件没有提取出可用正文，请核对文档。');
  return result as ImportedFile;
 };
 try{return await submit();}catch(error){
  if(!(error instanceof WorkflowApiError)||error.status!==401)throw error;
  const status=await serviceStatus();if(!status.directAccess||!status.authenticated)throw error;
  return submit();
 }
}

let connecting:Promise<ServiceStatus>|null=null;
export function serviceStatus():Promise<ServiceStatus>{
 if(!connecting){
  connecting=(async()=>{
   const status=await send<ServiceStatus>('status');
   return status.enabled&&status.directAccess&&!status.authenticated?send<ServiceStatus>('session',{}):status;
  })().finally(()=>{connecting=null;});
 }
 return connecting;
}

async function request<T>(path:string,body?:unknown):Promise<T>{
 try{return await send<T>(path,body);}catch(error){
  if(!(error instanceof WorkflowApiError)||error.status!==401)throw error;
  const status=await serviceStatus();
  if(!status.directAccess||!status.authenticated)throw error;
  // 401 在任务受理前返回；仅恢复这一次，网络错误或模型失败均不重复提交。
  return send<T>(path,body);
 }
}
export const authenticate=(code:string)=>send<ServiceStatus>('auth',{code});
export const getJob=(id:string,afterPreview?:number)=>request<Job>(`jobs/${encodeURIComponent(id)}${afterPreview===undefined?'':`?afterPreview=${afterPreview}`}`);
export async function createJob(stage:StageId,title:string,state:WorkflowState,source:string,review=false){if(stage==='source'||!workflowStages(review).includes(stage))throw new Error('当前流程不支持此阶段，请从独立的剧本医生进入审核。');return request<Job>('jobs',{mode:review?'review':'novel',sourceKind:review?'script':state.sourceKind||'novel',stage,projectId:state.doc.projectId,title,source,sourceConfirmed:review?Boolean(state.review.script.trim()):state.doc.stages.source.status==='confirmed',documents:review?{script:{text:state.review.script,status:'confirmed'}}:Object.fromEntries(Object.entries(state.doc.stages).filter(([id])=>id!=='source'&&workflowStages(false).includes(id as StageId)).map(([id,doc])=>[id,{text:doc.text,status:doc.status}])),settings:state.settings});}

export const indexSource=(text:string,sourceKind:SourceKind='novel')=>request<{chapters:import('./model').Chapter[];warnings:string[];sourceSha256:string}>('index',{text,sourceKind});

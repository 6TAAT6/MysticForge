import type { Job, JobPreview, JobProgress } from './api';
import type { StageId } from './model';

export type PreviewScope={projectId:string;jobId:string;stage:StageId};
export type PreviewState={scope:PreviewScope;snapshot:JobPreview|null;progress:JobProgress|null;status:'running'|'interrupted'|'failed';error:string};
export const creativePreviewStage=(stage:StageId)=>['synopsis','characters','outline','script'].includes(stage);
export const samePreviewScope=(first:PreviewScope,second:PreviewScope)=>first.projectId===second.projectId&&first.jobId===second.jobId&&first.stage===second.stage;

export function beginPreview(scope:PreviewScope,previous:PreviewState|null=null):PreviewState {
 return previous&&samePreviewScope(previous.scope,scope)?{...previous,status:'running',error:''}:{scope,snapshot:null,progress:null,status:'running',error:''};
}

export function applyJobPreview(current:PreviewState,scope:PreviewScope,job:Job):PreviewState {
 if(!samePreviewScope(current.scope,scope)||job.id!==scope.jobId)return current;
 const incoming=job.preview;
 const valid=incoming&&Number.isSafeInteger(incoming.sequence)&&incoming.sequence>=0&&typeof incoming.text==='string'
  &&typeof incoming.label==='string'&&(incoming.kind==='preparation'||incoming.kind==='result');
 const snapshot=valid&&(!current.snapshot||incoming.sequence>current.snapshot.sequence)?incoming:current.snapshot;
 return {...current,snapshot,progress:job.progress??current.progress,status:job.status==='failed'?'failed':'running',error:job.status==='failed'?job.error||'生成未能完成。':''};
}

export const interruptPreview=(current:PreviewState,error:string):PreviewState=>({...current,status:'interrupted',error});
export function unfinishedPreviewText(title:string,current:PreviewState):string {
 return `# ${title} · 未完成片段\n\n状态：生成未完成，不作为已完成稿件或已确认结果。\n内容：${current.snapshot?.kind==='preparation'?'原文整理片段，尚非本阶段稿件':'生成过程中的未完成正文'}\n${current.error?`说明：${current.error}\n`:''}\n---\n\n${current.snapshot?.text||''}`;
}
export const isNearPreviewEnd=({scrollHeight,scrollTop,clientHeight}:{scrollHeight:number;scrollTop:number;clientHeight:number})=>scrollHeight-scrollTop-clientHeight<=36;

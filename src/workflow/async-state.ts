import type {PendingJob,WorkflowState} from './model';

export function mergeSubmittedJob(latest:WorkflowState,pending:PendingJob):WorkflowState{
 if(latest.pending?.id===pending.id || latest.waitingJobs?.some(job=>job.id===pending.id))return latest;
 if(!latest.pending)return {...latest,pending};
 return {...latest,waitingJobs:[...(latest.waitingJobs||[]),pending]};
}

export function advancePending(state:WorkflowState):Pick<WorkflowState,'pending'|'waitingJobs'>{
 const [pending,...waitingJobs]=state.waitingJobs||[];
 return {pending:pending||null,waitingJobs};
}

export function operationIsCurrent(start:number,current:number,snapshot:WorkflowState|null,latest:WorkflowState|null):boolean{
 return start===current && snapshot===latest;
}

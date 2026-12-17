import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createWorkflow} from '../src/workflow/model.ts';
import type {WorkflowState} from '../src/workflow/model.ts';
import {mergeSubmittedJob,advancePending,operationIsCurrent} from '../src/workflow/async-state.ts';

const initial=():WorkflowState=>({doc:createWorkflow('project-a'),settings:{episodeCount:1,episodeMinutes:2,genre:'短剧'},review:{script:'新稿不能覆盖',revision:2,score:'保留旧评估',quality:'',scoreStale:true,qualityStale:false},pending:null});
test('延迟任务受理只合并任务记录，重开项目的新稿与设置保持不变',()=>{
 const latest=initial();const pending={id:'job-late',stage:'score' as const,revision:1,mode:'review' as const};
 const merged=mergeSubmittedJob(latest,pending);
 assert.equal(merged.review,latest.review);assert.equal(merged.doc,latest.doc);assert.equal(merged.settings,latest.settings);
 assert.equal(merged.pending?.id,'job-late');assert.equal(latest.pending,null);
});
test('已有新任务时保留晚到任务队列，完成后按顺序恢复且不重复入队',()=>{
 const first={id:'job-current',stage:'score' as const,revision:2,mode:'review' as const};
 const late={id:'job-late',stage:'score' as const,revision:1,mode:'review' as const};
 const state=mergeSubmittedJob({...initial(),pending:first},late);
 assert.equal(state.pending,first);assert.deepEqual(state.waitingJobs,[late]);
 assert.equal(mergeSubmittedJob(state,late),state);
 assert.deepEqual(advancePending(state),{pending:late,waitingJobs:[]});
});
test('导入只应用到同一生命周期和原快照，离页或后续编辑后拒绝晚到结果',()=>{
 const original=initial();
 assert.equal(operationIsCurrent(1,1,original,original),true);
 assert.equal(operationIsCurrent(1,2,original,original),false);
 assert.equal(operationIsCurrent(1,1,original,{...original}),false);
});

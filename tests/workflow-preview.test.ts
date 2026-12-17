import {test} from 'node:test';
import assert from 'node:assert/strict';
import {beginPreview,applyJobPreview,interruptPreview,unfinishedPreviewText,isNearPreviewEnd} from '../src/workflow/preview-state.ts';

const scope={projectId:'project-a',jobId:'job-a',stage:'synopsis' as const};
const snapshot=(sequence:number,text:string,kind:'preparation'|'result'='result')=>({sequence,text,label:kind==='preparation'?'整理原文':'故事梗概',kind});

test('创作预览接收完整快照并忽略省略、重复和倒序片段',()=>{
 const first=applyJobPreview(beginPreview(scope),scope,{id:'job-a',status:'running',preview:snapshot(2,'第一段')});
 const second=applyJobPreview(first,scope,{id:'job-a',status:'running',preview:snapshot(3,'第一段\n第二段')});
 assert.equal(second.snapshot?.text,'第一段\n第二段');
 for(const preview of [undefined,snapshot(2,'旧片段'),snapshot(3,'重复片段')]){
  assert.equal(applyJobPreview(second,scope,{id:'job-a',status:'running',preview}).snapshot,second.snapshot);
 }
});

test('网络中断保留正文，恢复查询同一任务继续；项目或任务切换不得串流',()=>{
 const first=applyJobPreview(beginPreview(scope),scope,{id:'job-a',status:'running',preview:snapshot(4,'已经收到的正文')});
 const interrupted=interruptPreview(first,'网络中断');
 assert.equal(interrupted.snapshot?.text,'已经收到的正文');assert.equal(interrupted.status,'interrupted');
 assert.equal(beginPreview(scope,interrupted).snapshot,first.snapshot);
 const other={...scope,projectId:'project-b',jobId:'job-b'};const switched=beginPreview(other,interrupted);
 assert.equal(switched.snapshot,null);
 assert.equal(applyJobPreview(switched,scope,{id:'job-a',status:'running',preview:snapshot(5,'迟到正文')}),switched);
 assert.equal(applyJobPreview(switched,other,{id:'job-a',status:'running',preview:snapshot(5,'错误任务')}),switched);
});

test('原文整理与正式生成明确区分，失败下载始终标明未完成',()=>{
 const prepared=applyJobPreview(beginPreview(scope),scope,{id:'job-a',status:'running',preview:snapshot(1,'原文人物与因果','preparation')});
 assert.match(unfinishedPreviewText('合成作品',prepared),/原文整理/);
 const failed=applyJobPreview(prepared,scope,{id:'job-a',status:'failed',error:'模型连接中断',preview:snapshot(2,'# 尚未写完的梗概')});
 assert.equal(failed.status,'failed');assert.equal(failed.error,'模型连接中断');
 const text=unfinishedPreviewText('合成作品',failed);
 assert.match(text,/未完成/);assert.match(text,/不作为已完成稿件/);assert.match(text,/# 尚未写完的梗概/);
});

test('滚动跟随仅依照预览容器距离，向上阅读停止自动跟随',()=>{
 assert.equal(isNearPreviewEnd({scrollHeight:1000,scrollTop:595,clientHeight:400}),true);
 assert.equal(isNearPreviewEnd({scrollHeight:1000,scrollTop:200,clientHeight:400}),false);
});

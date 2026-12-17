import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as model from '../src/workflow/model.ts';
import type {WorkflowState} from '../src/workflow/model.ts';
import {createJob} from '../src/workflow/api.ts';

function sample():WorkflowState{
 let doc=model.confirmStage(model.setSource(model.createWorkflow('input-test'),'旧稿','第一章 初见\n原稿保持完整。'),'source');
 doc=model.confirmStage(model.setStageText(doc,'synopsis','原来的梗概'),'synopsis');
 return {doc,settings:{episodeCount:1,episodeMinutes:2,genre:'短剧'},review:{script:'',revision:0,score:'',quality:'',scoreStale:false,qualityStale:false},pending:null};
}

test('切换为大纲来源保留原文和旧稿，同时撤销旧确认避免按错误规则继续生成',()=>{
 const original=sample();
 assert.equal(typeof model.setSourceKind,'function');
 const next=model.setSourceKind(original,'outline');
 assert.equal(next.sourceKind,'outline');
 assert.equal(model.fullSourceText(next.doc),'第一章 初见\n原稿保持完整。');
 assert.equal(next.doc.stages.source.status,'draft');
 assert.equal(next.doc.stages.synopsis.text,'原来的梗概');
 assert.equal(next.doc.stages.synopsis.status,'stale');
 assert.ok(next.doc.updatedAt>original.doc.updatedAt);
 assert.equal(original.doc.stages.source.status,'confirmed');
 assert.equal(model.setSourceKind(next,'outline'),next);
});

test('旧项目默认小说，剧本和大纲来源在生成请求中明确传到服务端',async()=>{
 const original=globalThis.fetch;const submitted:any[]=[];
 globalThis.fetch=async(_url,init)=>{submitted.push(JSON.parse(String(init?.body)));return new Response(JSON.stringify({id:'test',status:'queued'}),{status:200});};
 try{
  for(const sourceKind of [undefined,'script','outline'] as const){
   await createJob('synopsis','素材转换',{...sample(),sourceKind},'开头\n'+'完整原文'.repeat(30000)+'\n尾部关键证据');
  }
  assert.deepEqual(submitted.map(v=>v.sourceKind),['novel','script','outline']);
  assert.ok(submitted.every(v=>v.source.endsWith('尾部关键证据')&&v.source.length>100000));
 }finally{globalThis.fetch=original;}
});

test('剧本和大纲的索引正文含标题时，选中原文逐字符保留且不重复标题',()=>{
 const original='前言\n\n## 第1集 雨夜\n开头证据\n\n## 第2集 晨光\n尾部证据。';
 const chapters=[{id:'c1',title:'前言',body:'前言\n\n',number:1},{id:'c2',title:'第1集 雨夜',body:'## 第1集 雨夜\n开头证据\n\n',number:2},{id:'c3',title:'第2集 晨光',body:'## 第2集 晨光\n尾部证据。',number:3}];
 const doc=model.setIndexedSource(model.createWorkflow('source-test'),'已有稿',chapters);
 for(const kind of ['script','outline'] as const){
  assert.equal(model.selectedSourceText(doc,kind),original);
  assert.equal(model.selectedSourceText(model.setSelection(doc,['c3']),kind),'## 第2集 晨光\n尾部证据。');
 }
 const novel=model.setSource(model.createWorkflow('novel-test'),'小说','第一章 雨夜\n开头证据\n第二章 晨光\n尾部证据。');
 assert.equal(model.selectedSourceText(novel),'第一章 雨夜\n开头证据\n\n第二章 晨光\n尾部证据。');
});

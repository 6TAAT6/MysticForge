import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createJob,getJob,indexSource,serviceStatus,WorkflowApiError} from '../src/workflow/api.ts';
import {createWorkflow,confirmStage,setSource} from '../src/workflow/model.ts';
test('小说请求将原文独立提交，不把source错误混入后端阶段文档合同',async()=>{
 const original=globalThis.fetch; let payload:any;
 globalThis.fetch=async(_url,init)=>{payload=JSON.parse(String(init?.body));return new Response(JSON.stringify({id:'test-job',status:'queued'}),{status:200,headers:{'Content-Type':'application/json'}});};
 try{
  const doc=confirmStage(setSource(createWorkflow('test'),'测试小说','第一章 测试\n她收到一封信。'),'source');
  await createJob('synopsis','测试小说',{doc,settings:{episodeCount:1,episodeMinutes:1,genre:'悬疑'},review:{script:'',revision:0,score:'',quality:'',scoreStale:false,qualityStale:false},pending:null},'第一章 测试\n她收到一封信。');
  assert.equal(payload.sourceConfirmed,true);assert.equal(payload.source,'第一章 测试\n她收到一封信。');assert.equal('source' in payload.documents,false);assert.deepEqual(payload.documents.synopsis,{text:'',status:'empty'});
 }finally{globalThis.fetch=original;}
});

const connected={enabled:true,model:'synthetic-model',authenticated:true,directAccess:true};
function jsonResponse(value:unknown,status=200){return new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});}

test('免访问码状态自动建立一次会话，并合并同时到达的连接请求',async()=>{
 const original=globalThis.fetch;const calls:{url:string;init?:RequestInit}[]=[];
 globalThis.fetch=async(url,init)=>{calls.push({url:String(url),init});return jsonResponse(String(url).endsWith('/status')?{...connected,authenticated:false}:connected);};
 try{
  assert.deepEqual(await Promise.all([serviceStatus(),serviceStatus()]),[connected,connected]);
  assert.deepEqual(calls.map(c=>c.url),['/api/workflow/status','/api/workflow/session']);
  assert.equal(calls[1].init?.method,'POST');assert.equal(calls[1].init?.credentials,'same-origin');assert.equal(calls[1].init?.body,'{}');
 }finally{globalThis.fetch=original;}
});

test('已有会话、访问码模式和未配置服务均不自动新建会话',async()=>{
 const original=globalThis.fetch;
 try{
  for(const status of [connected,{...connected,directAccess:false,authenticated:false},{...connected,enabled:false,authenticated:false}]){
   const calls:string[]=[];globalThis.fetch=async url=>{calls.push(String(url));return jsonResponse(status);};
   assert.deepEqual(await serviceStatus(),status);assert.deepEqual(calls,['/api/workflow/status']);
  }
 }finally{globalThis.fetch=original;}
});

test('免访问码模式收到明确401后自动连接并重试一次原始提交',async()=>{
 const original=globalThis.fetch;const calls:{url:string;body?:BodyInit|null}[]=[];let submits=0;
 globalThis.fetch=async(url,init)=>{
  const path=String(url);calls.push({url:path,body:init?.body});
  if(path.endsWith('/status'))return jsonResponse({...connected,authenticated:false});
  if(path.endsWith('/session'))return jsonResponse(connected);
  submits++;return submits===1?jsonResponse({error:'连接失效'},401):jsonResponse({chapters:[],warnings:[],sourceSha256:'synthetic-hash'});
 };
 try{
  assert.equal((await indexSource('第一章 原文')).sourceSha256,'synthetic-hash');
  assert.deepEqual(calls.map(c=>c.url),['/api/workflow/index','/api/workflow/status','/api/workflow/session','/api/workflow/index']);
  assert.equal(calls[0].body,calls[3].body);
 }finally{globalThis.fetch=original;}
});

test('自动连接后仍返回401时停止重试',async()=>{
 const original=globalThis.fetch;const calls:string[]=[];
 globalThis.fetch=async url=>{const path=String(url);calls.push(path);if(path.endsWith('/status'))return jsonResponse({...connected,authenticated:false});if(path.endsWith('/session'))return jsonResponse(connected);return jsonResponse({error:'连接失效'},401);};
 try{
  await assert.rejects(getJob('synthetic-job'),(error:unknown)=>error instanceof WorkflowApiError&&error.status===401);
  assert.deepEqual(calls,['/api/workflow/jobs/synthetic-job','/api/workflow/status','/api/workflow/session','/api/workflow/jobs/synthetic-job']);
 }finally{globalThis.fetch=original;}
});

test('访问码模式的401不新建会话或重试任务',async()=>{
 const original=globalThis.fetch;const calls:string[]=[];
 globalThis.fetch=async url=>{const path=String(url);calls.push(path);return path.endsWith('/status')?jsonResponse({...connected,directAccess:false,authenticated:false}):jsonResponse({error:'需要访问码'},401);};
 try{
  await assert.rejects(getJob('synthetic-job'),(error:unknown)=>error instanceof WorkflowApiError&&error.status===401);
  assert.deepEqual(calls,['/api/workflow/jobs/synthetic-job','/api/workflow/status']);
 }finally{globalThis.fetch=original;}
});

test('服务故障和网络失败不自动重试已提交请求',async()=>{
 const original=globalThis.fetch;
 try{
  for(const failsByNetwork of [false,true]){
   let calls=0;globalThis.fetch=async()=>{calls++;if(failsByNetwork)throw new Error('合成网络中断');return jsonResponse({error:'服务故障'},503);};
   await assert.rejects(indexSource('第一章 原文'));assert.equal(calls,1);
  }
 }finally{globalThis.fetch=original;}
});

test('流式查询首轮取全文，后续仅携带已接收的快照序号',async()=>{
 const original=globalThis.fetch;const calls:string[]=[];
 globalThis.fetch=async url=>{calls.push(String(url));return jsonResponse({id:'job/preview',status:'running'});};
 try{
  await getJob('job/preview');await getJob('job/preview',0);await getJob('job/preview',12);
  assert.deepEqual(calls,['/api/workflow/jobs/job%2Fpreview','/api/workflow/jobs/job%2Fpreview?afterPreview=0','/api/workflow/jobs/job%2Fpreview?afterPreview=12']);
 }finally{globalThis.fetch=original;}
});

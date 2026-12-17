import {test} from 'node:test';
import assert from 'node:assert/strict';
import {importFile,WorkflowApiError} from '../src/workflow/api.ts';

const connected={enabled:true,model:'synthetic',authenticated:true,directAccess:true};
const response=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});

test('多字节文件名编码到请求头，二进制文件完整发送且保留全文与警告',async()=>{
 const original=globalThis.fetch;
 const file=new File([new Uint8Array([0,255,137,80,75])],'人物 稿件.docx');
 const result={name:file.name,text:'开头'+'完整文本'.repeat(30000)+'尾部',format:'DOCX',warnings:['图片未识别']};
 globalThis.fetch=async(url,init)=>{
  assert.equal(String(url),'/api/workflow/import-file');
  assert.equal(init?.body,file);
  assert.equal(new Headers(init?.headers).get('X-File-Name'),encodeURIComponent(file.name));
  assert.equal(new Headers(init?.headers).get('Content-Type'),'application/octet-stream');
  assert.equal(init?.credentials,'same-origin');
  return response(result);
 };
 try{assert.deepEqual(await importFile(file),result);}finally{globalThis.fetch=original;}
});

test('导入遇401只自动连接并重试一次原文件',async()=>{
 const original=globalThis.fetch;const bodies:unknown[]=[];let uploads=0;
 const file=new File(['稿件正文'],'稿件.txt');
 globalThis.fetch=async(url,init)=>{
  if(String(url).endsWith('/status'))return response(connected);
  bodies.push(init?.body);uploads++;
  return response({error:'会话不可用'},401);
 };
 try{
  await assert.rejects(importFile(file),(error:unknown)=>error instanceof WorkflowApiError&&error.status===401);
  assert.equal(uploads,2);assert.deepEqual(bodies,[file,file]);
 }finally{globalThis.fetch=original;}
});

test('损坏文档响应和网络错误均不重复上传或返回空正文',async()=>{
 const original=globalThis.fetch;
 try{
  for(const mode of ['network','document','empty']){
   let calls=0;
   globalThis.fetch=async()=>{calls++;if(mode==='network')throw new Error('网络失败');return mode==='document'?response({error:'文件损坏'},422):response({name:'稿件.txt',text:'',format:'TXT',warnings:[]});};
   await assert.rejects(importFile(new File(['原稿'],'稿件.txt')));assert.equal(calls,1);
  }
 }finally{globalThis.fetch=original;}
});

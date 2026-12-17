import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source=readFileSync(new URL('../integrations/canvas/runtime-source/static/gpt-chat.html',import.meta.url),'utf8');
function functions(names:string[]){return names.map(name=>{
 const match=new RegExp(`^        (?:async )?function ${name}\\(`,'m').exec(source);assert.ok(match);
 const rest=source.slice(match.index);const end=/^        }/m.exec(rest);assert.ok(end);return rest.slice(0,end.index+9);
}).join('\n');}
function harness(events:unknown[]){
 const elements:any={messageInput:{value:'你好',style:{}},sendBtn:{disabled:false},messages:{innerHTML:''},chatConnectionStatus:{hidden:true},chatConnectionText:{textContent:''},chatConnectionRetry:{hidden:true}};
 const bytes=Buffer.from(events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''));let sent=false;
 const classes={add(){},remove(){}};
 const context:any={TextDecoder,URL,document:{getElementById:(id:string)=>elements[id]},currentConversation:{id:'',messages:[]},refs:[],mode:'chat',provider:'synthetic',activeChatModel:'synthetic',msModel:'',config:{chat_model:'synthetic'},apiProviders:[{id:'synthetic',chat_models:['synthetic']}],chatConfigReady:true,chatConfigError:'',chatSending:false,CHAT_ATTACHMENT_MAX:20,
  tr:(value:string)=>value,chatSizeFromPrompt:()=>'',currentSystemPrompt:()=>'',headers:()=>({}),renderRefs(){},autoGrow(){},scrollBottom(){},rememberConversation(){},setChatTitle(){},loadConversations:async()=>{},
  addMessageBubble:(message:any)=>({bubble:{classList:classes},text:{textContent:message.content}}),renderMessages:(messages:unknown[])=>{context.rendered=messages;},
  fetch:async()=>({ok:true,headers:{get:()=> 'text/event-stream'},body:{getReader:()=>({read:async()=>sent?{done:true}:(sent=true,{done:false,value:bytes}),releaseLock(){}})}})};
 vm.createContext(context);vm.runInContext(functions(['sendMessage','shouldStreamChat','streamChatMessage','readChatResponse','setChatConnectionStatus','chatRequestError','chatSubmissionError','chatMessageText']),context);
 return {context,elements};
}
test('画布模型错误只显示于状态区，不伪造助手正文且原输入可重试',async()=>{
 const conversation={id:'c1',title:'合成',messages:[{role:'user',content:'你好'}]};
 const h=harness([{type:'meta',conversation},{type:'error',detail:'模型服务返回错误，请稍后重试。',conversation}]);
 await h.context.sendMessage();
 assert.equal(h.context.rendered.length,1);assert.equal(h.context.rendered[0].role,'user');
 assert.equal(h.elements.chatConnectionText.textContent,'模型服务返回错误，请稍后重试。');
 assert.equal(h.elements.messageInput.value,'你好');assert.equal(h.elements.sendBtn.disabled,false);
});
test('画布中途失败采用服务端已保存片段，正文只出现一次且不拼接错误文案',async()=>{
 const user={role:'user',content:'你好'};const partial={id:'partial',role:'assistant',content:'真实已收正文',incomplete:true,incomplete_detail:'模型服务返回错误'};
 const h=harness([{type:'meta',conversation:{id:'c2',title:'合成',messages:[user]}},{type:'delta',delta:partial.content},
  {type:'error',detail:'模型服务返回错误。',conversation:{id:'c2',title:'合成',messages:[user,partial]}}]);
 await h.context.sendMessage();
 assert.equal(h.context.rendered.length,2);assert.equal(h.context.rendered[1].content,'真实已收正文');
 assert.equal(h.context.currentConversation.messages[1].id,'partial');
 assert.equal(h.elements.chatConnectionText.textContent,'模型服务返回错误。');
});
test('非流式请求失败不会把等待占位文案当成真实助手正文',async()=>{
 const h=harness([]);h.context.mode='image';h.context.activeImageProvider='synthetic';h.context.activeImageModel='synthetic-image';
 h.context.apiProviders[0].image_models=['synthetic-image'];h.context.fetch=async()=>{throw new TypeError('Failed to fetch');};
 await h.context.sendMessage();
 assert.equal(h.context.rendered.length,1);assert.equal(h.context.rendered[0].content,'你好');
});
test('本轮失败只抑制本轮片段的重复详情，历史未完成回复仍明确警告',async()=>{
 for(const hasNewPartial of [false,true]){
  const previous={id:'old-partial',role:'assistant',content:'上一轮未完成正文',incomplete:true,incomplete_detail:'上一轮回复尚未完整结束。'};
  const user={id:'new-user',role:'user',content:'你好'};
  const partial={id:'new-partial',role:'assistant',content:'本轮已收正文',incomplete:true,incomplete_detail:'本轮模型服务返回错误。'};
  const events:any[]=[{type:'meta',conversation:{id:'c3',title:'合成',messages:[previous,user]}}];
  if(hasNewPartial)events.push({type:'delta',delta:partial.content});
  events.push({type:'error',detail:'本轮模型服务返回错误。',conversation:{id:'c3',title:'合成',messages:hasNewPartial?[previous,user,partial]:[previous,user]}});
  const h=harness(events);h.context.currentConversation={id:'c3',title:'合成',messages:[previous]};
  await h.context.sendMessage();
  assert.equal(h.context.rendered[0].incomplete,true);
  assert.match(h.context.chatMessageText(h.context.rendered[0]),/上一轮回复尚未完整结束/);
  assert.equal(h.context.rendered.length,hasNewPartial?3:2);
  if(hasNewPartial){
   assert.equal(h.context.chatMessageText(h.context.rendered[2]),'本轮已收正文');
   assert.equal(h.context.currentConversation.messages[2].incomplete,true);
  }
  assert.equal(h.elements.chatConnectionText.textContent,'本轮模型服务返回错误。');
 }
});
test('仅已验证的供应商和文字模型使用非流式聊天，其他模式与模型保持原路由',()=>{
 const context:any={};vm.createContext(context);vm.runInContext(functions(['shouldStreamChat']),context);
 for(const [mode,provider,model,want] of [
  ['chat','custom-api-6','gpt-6-astra',false],
  ['chat','custom-api-6','gpt-6.1-sol',true],
  ['chat','custom-api-6','gpt-5.6-sol',true],
  ['chat','other-provider','gpt-6-astra',true],
  ['agent','custom-api-6','gpt-6-astra',false],
  ['image','custom-api-6','gpt-6-astra',false],
 ])assert.equal(context.shouldStreamChat(mode,provider,model),want);
});
test('已验证模型只请求一次普通聊天接口，原文与模型不变且没有流式失败回退',async()=>{
 const h=harness([]);h.context.provider='custom-api-6';h.context.activeChatModel='gpt-6-astra';
 h.context.apiProviders=[{id:'custom-api-6',chat_models:['gpt-6-astra']}];
 const calls:{url:string;body:any}[]=[];
 h.context.fetch=async(url:string,options:any)=>{calls.push({url,body:JSON.parse(options.body)});return {ok:true,json:async()=>({conversation:{id:'normal',title:'合成',messages:[{role:'user',content:'你好'},{role:'assistant',content:'完整普通回复'}]}})};};
 await h.context.sendMessage();
 assert.equal(calls.length,1);assert.equal(calls[0].url,'/api/chat');
 assert.equal(calls[0].body.model,'gpt-6-astra');assert.equal(calls[0].body.provider,'custom-api-6');assert.equal(calls[0].body.message,'你好');
 assert.equal(h.context.rendered.at(-1).content,'完整普通回复');
});

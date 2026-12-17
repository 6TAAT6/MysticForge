// 使用真实聊天函数验证输入、提交和流式边界；网络只返回合成响应。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../static/gpt-chat.html'), 'utf8');
function functions(names) {
    return names.map(name => {
        const begin = new RegExp(`^        (?:async )?function ${name}\\(`, 'm').exec(source);
        if(!begin) return "";
        const rest = source.slice(begin.index);
        const first = rest.slice(0, rest.indexOf('\n'));
        if(first.endsWith(' }')) return first;
        const end = /^        }/m.exec(rest);
        return rest.slice(0, end.index + 9);
    }).join('\n');
}
function classes(){ const values=new Set(); return {add:x=>values.add(x),remove:x=>values.delete(x),contains:x=>values.has(x),toggle:(x,on)=>on?values.add(x):values.delete(x)}; }
function harness(names, extra={}) {
    const elements = {messageInput:{value:'测试消息',style:{},focus(){}},sendBtn:{disabled:false},messages:{innerHTML:''},chatConnectionStatus:{hidden:true,textContent:''},chatConnectionText:{textContent:''},chatConnectionRetry:{hidden:true}};
    const ctx = {TextDecoder, URL, Promise, document:{getElementById:id=>elements[id]}, console,
        currentConversation:{id:'',title:'新对话',messages:[]}, refs:[], mode:'chat', provider:'synthetic', activeChatModel:'合成聊天',msModel:'',
        config:{chat_model:'合成聊天'},apiProviders:[{id:'synthetic',chat_models:['合成聊天']}],chatConfigReady:true,chatConfigError:'',chatSending:false,CHAT_ATTACHMENT_MAX:20,
        tr:key=>({'chat.requestFailed':'请求失败','chat.generatingImage':'正在生成图片'}[key]||key),
        chatSizeFromPrompt:()=> '1024x1024',currentSystemPrompt:()=>'',headers:()=>({'Content-Type':'application/json'}),
        renderRefs(){}, autoGrow(){},scrollBottom(){},rememberConversation(){},setChatTitle(){},loadConversations:async()=>{},
        addMessageBubble:message=>({bubble:{classList:classes()},text:{textContent:message.content}}),
        renderMessages:messages=>{ctx.rendered=messages;},...extra};
    vm.createContext(ctx);vm.runInContext(functions(names),ctx);
    return {ctx,elements,run:code=>vm.runInContext(code,ctx)};
}
const sendNames=['sendMessage','setChatConnectionStatus','chatRequestError','readChatResponse','chatSubmissionError'];
// 删除输入法判定会导致选词回车提交尚未完成的中文。
test('中文输入法的回车选词不会提交消息',()=>{
    const h=harness(['handleKey'],{sendMessage:()=>{throw new Error('不应发送');}});
    for(const e of [{key:'Enter',isComposing:true},{key:'Enter',keyCode:229},{key:'Enter',shiftKey:true}]) h.ctx.handleKey({...e,preventDefault(){throw new Error('不应拦截');}});
});
test('普通回车提交一次，换行快捷键保持可用',()=>{
    let sent=0,prevented=0;const h=harness(['handleKey'],{sendMessage:()=>{sent++;}});
    h.ctx.handleKey({key:'Enter',preventDefault(){prevented++;}});assert.equal(sent,1);assert.equal(prevented,1);
});
test('上一条回复未完成时再次回车保留新草稿且不并发提交',async()=>{
    let finish,calls=0;const h=harness(sendNames,{streamChatMessage:async()=>{calls++;await new Promise(resolve=>finish=resolve);}});
    const first=h.ctx.sendMessage();h.elements.messageInput.value='第二条草稿';const second=h.ctx.sendMessage();
    assert.equal(calls,1);assert.equal(h.elements.messageInput.value,'第二条草稿');finish();await first;assert.equal(h.elements.sendBtn.disabled,false);
});
test('没有有效模型时显示可处理的中文状态并保留提示词和附件',async()=>{
    const h=harness(sendNames,{apiProviders:[],provider:'',activeChatModel:'',refs:[{url:'/synthetic.png'}],streamChatMessage:async()=>{throw new Error('不应调用');}});
    await h.ctx.sendMessage();assert.equal(h.elements.messageInput.value,'测试消息');assert.equal(h.ctx.refs.length,1);assert.match(h.elements.chatConnectionText.textContent,/模型/);assert.equal(h.elements.chatConnectionStatus.hidden,false);
});
test('请求失败保留用户消息及草稿附件，不自动重试',async()=>{
    let calls=0;const h=harness(sendNames,{refs:[{url:'/synthetic.png'}],streamChatMessage:async()=>{calls++;throw new TypeError('Failed to fetch');}});
    await h.ctx.sendMessage();assert.equal(calls,1);assert.equal(h.elements.messageInput.value,'测试消息');assert.equal(h.ctx.refs.length,1);
    assert.equal(h.ctx.rendered[0].role,'user');assert.match(h.ctx.rendered.at(-1).content,/连接|网络/);assert.equal(h.elements.sendBtn.disabled,false);
});
test('HTML 错误响应给出中文 HTTP 状态，不暴露 JSON 解析异常',async()=>{
    const h=harness(['readChatResponse']);await assert.rejects(h.ctx.readChatResponse({ok:false,status:502,json:async()=>{throw new SyntaxError('Unexpected token <');}}),/502/);
});
function streamResponse(events, ending='\n\n') {
    const bytes=Buffer.from(events.map(event=>'data: '+JSON.stringify(event)).join('\n\n')+ending);let sent=false;
    return {ok:true,headers:{get:()=> 'text/event-stream'},body:{getReader:()=>({read:async()=>sent?{done:true}:(sent=true,{done:false,value:bytes}),releaseLock(){}})}};
}
const streamNames=['streamChatMessage','readChatResponse'];
test('重新打开断流历史时保留已收到内容并明确标记未完成',()=>{
    const element=()=>({appendChild(){},classList:classes(),style:{},textContent:''});
    const h=harness(['addMessageBubble','chatMessageText'],{document:{getElementById:()=>element(),createElement:element},lucide:{createIcons(){}},isDownloadableDocument:()=>false});
    const text=h.ctx.addMessageBubble({role:'assistant',content:'已收到的中文内容',incomplete:true}).text.textContent;
    assert.match(text,/已收到的中文内容/);assert.match(text,/未完成|中断|未完整/);
    assert.equal(h.ctx.addMessageBubble({role:'assistant',content:'完整回复'}).text.textContent,'完整回复');
});
test('流式连接提前结束时提示未确认完成，而不是空白成功',async()=>{
    const h=harness(streamNames,{fetch:async()=>streamResponse([{type:'delta',delta:'未完成的回复'}])});
    await assert.rejects(h.ctx.streamChatMessage('测试',[],{bubble:{classList:classes()},text:{textContent:''}}),/中断|完成/);
});
test('完整流式消息支持 CRLF 和最后一段没有空行',async()=>{
    const conversation={id:'c1',title:'中文会话',messages:[{role:'assistant',content:'完整回复'}]};
    const response=streamResponse([{type:'meta',conversation},{type:'delta',delta:'完整回复'},{type:'done',conversation}],'');
    const h=harness(streamNames,{fetch:async()=>response});await h.ctx.streamChatMessage('测试',[],{bubble:{classList:classes()},text:{textContent:''}});
    assert.equal(h.ctx.currentConversation.id,'c1');assert.equal(h.ctx.rendered.at(-1).content,'完整回复');
});
test('流式接口返回合法非流式 JSON 时保留回复',async()=>{
    const conversation={id:'c2',title:'中文',messages:[{role:'assistant',content:'非流式回复'}]};
    const h=harness(streamNames,{fetch:async()=>({ok:true,headers:{get:()=> 'application/json'},json:async()=>({conversation})})});
    await h.ctx.streamChatMessage('测试',[],{bubble:{classList:classes()},text:{textContent:''}});assert.equal(h.ctx.rendered.at(-1).content,'非流式回复');
});
test('错误事件展示中文上游错误且不继续读取为成功',async()=>{
    const h=harness(streamNames,{fetch:async()=>streamResponse([{type:'error',detail:'所选模型不可用，请重新选择'}])});
    await assert.rejects(h.ctx.streamChatMessage('测试',[],{bubble:{classList:classes()},text:{textContent:''}}),/模型不可用/);
});

test('添加选中节点时传递真实文本内容及原图引用，不仅是节点标题',()=>{
    const canvasSource=fs.readFileSync(path.join(__dirname,'../static/js/canvas.js'),'utf8');
    const start=canvasSource.indexOf('function addSelectedCanvasNodesToChat(');
    const rest=canvasSource.slice(start);const end=/^}/m.exec(rest);
    const ctx={selected:new Set(['p1','g1']),nodes:[{id:'p1',type:'prompt',title:'角色说明',text:'穿着蓝外套，站在窗边'},{id:'g1',type:'generator',title:'图片节点1',inlinePrompt:'暖色逆光'}],
        selectedCanvasMediaRefs:()=>[{url:'/output/original.png',name:'原图.png',kind:'image'}],canvasElementNodeLabel:n=>n.title,canvasElementNodeKind:n=>n.type,
        toggleCanvasAgent(){},notifyCanvasAgentEmbed(){},setStatus(){},outputImageName:()=>'',pendingCanvasAgentSelection:null};
    vm.createContext(ctx);vm.runInContext(rest.slice(0,end.index+1),ctx);ctx.addSelectedCanvasNodesToChat();
    assert.match(ctx.pendingCanvasAgentSelection.text,/穿着蓝外套/);assert.match(ctx.pendingCanvasAgentSelection.text,/暖色逆光/);
    assert.equal(ctx.pendingCanvasAgentSelection.attachments[0].url,'/output/original.png');
});

test('配置加载失败可见且禁用提交，重新连接之前保留输入',async()=>{
    const h=harness([...sendNames,'loadConfig'],{fetch:async()=>({ok:false,status:503,json:async()=>({detail:'配置服务暂时不可用'})})});
    await h.ctx.loadConfig();assert.equal(h.ctx.chatConfigReady,false);assert.equal(h.elements.chatConnectionRetry.hidden,false);
    await h.ctx.sendMessage();assert.equal(h.elements.messageInput.value,'测试消息');assert.match(h.elements.chatConnectionText.textContent,/配置服务暂时不可用/);
});

test('流式 CRLF 帧跨网络分片也能完整结束',async()=>{
    const conversation={id:'split',title:'分片',messages:[{role:'assistant',content:'你好'}]};
    const wire=Buffer.from('data: '+JSON.stringify({type:'delta',delta:'你好'})+'\r\n\r\ndata: '+JSON.stringify({type:'done',conversation})+'\r\n\r\n');
    let index=0;const h=harness(streamNames,{fetch:async()=>({ok:true,headers:{get:()=> 'text/event-stream'},body:{getReader:()=>({read:async()=>index<wire.length?{done:false,value:wire.subarray(index,index+=1)}:{done:true},releaseLock(){}})}})});
    await h.ctx.streamChatMessage('测试',[],{bubble:{classList:classes()},text:{textContent:''}});assert.equal(h.ctx.rendered.at(-1).content,'你好');
});

test('回复未结束时切换或新建会话不会把结果写到另一段对话',async()=>{
    let calls=0;const h=harness(['newConversation','openConversation','setChatConnectionStatus'],{chatSending:true,fetch:async()=>{calls++;return {json:async()=>({conversation:{id:'other',messages:[]}})};},renderThreads(){},toggleHistory(){}});
    await h.ctx.newConversation();await h.ctx.openConversation('other');assert.equal(calls,0);assert.equal(h.ctx.currentConversation.id,'');
});

test('选回有效模型后清除不可用提示，保留用户显式模型选择',()=>{
    const h=harness(['selectModelPickerOption','chatSubmissionError','setChatConnectionStatus'],{activeChatModel:'已删除模型',chatProviderModels:{},renderProviderControls(){},updateModelLabel(){},saveChatSettings(){},toggleModelPicker(){}});
    h.ctx.setChatConnectionStatus(h.ctx.chatSubmissionError());assert.equal(h.elements.chatConnectionStatus.hidden,false);
    h.ctx.selectModelPickerOption({dataset:{modelProvider:'synthetic',modelValue:'合成聊天'}});assert.equal(h.ctx.activeChatModel,'合成聊天');assert.equal(h.elements.chatConnectionStatus.hidden,true);
});

test('删除对话成功后刷新列表，失败时显示中文错误而不假装已删除',async()=>{
    const runCase = async response => {
        let loaded=0;const h=harness(['deleteConversation'],{userId:'u1',conversations:[{id:'c1'}],currentConversation:{id:'other',messages:[]},confirm:()=>true,
            fetch:async()=>response,loadConversations:async()=>{loaded++;},chatRequestError:error=>String(error.message||error),rememberConversation(){},setChatTitle(){},renderMessages(){},setChatConnectionStatus(message){h.ctx.status=message;}});
        await h.ctx.deleteConversation('c1',{preventDefault(){},stopPropagation(){}});return {loaded,status:h.ctx.status};
    };
    assert.deepEqual(await runCase({ok:true,status:200,json:async()=>({ok:true})}),{loaded:1,status:undefined});
    assert.equal((await runCase({ok:false,status:403,json:async()=>({detail:'无权删除此对话'})})).status,'删除失败：无权删除此对话');
});

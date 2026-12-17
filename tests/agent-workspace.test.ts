import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import {agentFrameUrl,isAgentMessage} from '../src/agent-links.ts';

const origin='http://192.168.10.52:18085';
type Element={type:unknown;props:Record<string,any>};
function elements(value:any):Element[]{return Array.isArray(value)?value.flatMap(elements):value?.props?[value,...elements(value.props.children)]:[];}

function workspace(){
  const module={exports:{} as {default:(props:unknown)=>Element}};
  const listeners=new Map<string,(event:unknown)=>void>();
  const timers=new Map<number,{callback:()=>void;delay:number}>();
  const messages:{type:string;requestId:string;origin:string}[]=[];
  const slots:any[]=[];
  let cursor=0,sequence=0,back=0;
  let guard:(()=>Promise<boolean>)|null=null;
  let effects:(()=>void)[]=[];
  let tree:Element;
  const frameWindow={postMessage:(data:{type:string;requestId:string},target:string)=>messages.push({...data,origin:target})};
  const same=(first:any[]|undefined,second:any[])=>Boolean(first&&first.length===second.length&&first.every((value,index)=>Object.is(value,second[index])));
  const jsx=(type:unknown,props:Record<string,any>,key:unknown)=>({type,props,key});
  const context=vm.createContext({module,exports:module.exports,URL,Date,Math,Promise,
    setTimeout:(callback:()=>void,delay:number)=>{const id=++sequence;timers.set(id,{callback,delay});return id;},
    clearTimeout:(id:number)=>timers.delete(id),
    window:{addEventListener:(name:string,callback:(event:unknown)=>void)=>listeners.set(name,callback),removeEventListener:(name:string)=>listeners.delete(name)},
    require:(name:string)=>{
      if(name==='react/jsx-runtime')return {jsx,jsxs:jsx};
      if(name==='./agent-links')return {isAgentMessage};
      if(name==='react')return {
        useState:(initial:unknown)=>{const id=cursor++;if(!(id in slots))slots[id]=initial;return [slots[id],(value:any)=>{slots[id]=typeof value==='function'?value(slots[id]):value;}];},
        useRef:(initial:unknown)=>{const id=cursor++;return slots[id]??(slots[id]={current:initial});},
        useCallback:(fn:unknown,deps:any[])=>{const id=cursor++;if(!same(slots[id]?.deps,deps))slots[id]={fn,deps};return slots[id].fn;},
        useEffect:(fn:()=>unknown,deps:any[])=>{const id=cursor++;if(!same(slots[id]?.deps,deps))effects.push(()=>{slots[id]?.cleanup?.();slots[id]={deps,cleanup:fn()};});},
      };
      return {};
    }});
  const code=ts.transpileModule(readFileSync(new URL('../src/AgentWorkspace.tsx',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText;
  vm.runInContext(code,context);
  const props={src:origin+'/',onBack:()=>{back++;},registerExit:(value:(()=>Promise<boolean>)|null)=>{guard=value;}};
  const render=()=>{cursor=0;effects=[];tree=module.exports.default(props);elements(tree).find(node=>node.type==='iframe')!.props.ref.current={contentWindow:frameWindow};effects.forEach(fn=>fn());return elements(tree);};
  const send=(data:unknown,source:unknown=frameWindow,from=origin)=>listeners.get('message')?.({data,source,origin:from});
  render();
  return {render,send,messages,frameWindow,guard:()=>guard!(),back:()=>back,timeout:(delay:number)=>{[...timers.values()].find(timer=>timer.delay===delay)!.callback();}};
}

test('智能体链接保留用户配置，拒绝凭据和脚本地址',()=>{
  assert.equal(agentFrameUrl('https://agent.example/creative?view=story#current'),'https://agent.example/creative?view=story#current');
  for(const url of ['','javascript:alert(1)','data:text/html,hi','http://admin:secret@192.168.10.52:18085/'])assert.equal(agentFrameUrl(url),null);
});

test('网页载入不冒充智能体就绪，未连接时可直接返回',async()=>{
  const app=workspace();
  const frame=app.render().find(node=>node.type==='iframe')!;
  frame.props.onLoad?.();
  assert.equal(app.render().find(node=>node.type==='iframe')!.props.inert,true);
  assert.equal(await app.guard(),true);
  assert.equal(app.messages.length,0);
  app.send({type:'tiangong-agent-ready'},{});
  assert.equal(app.render().find(node=>node.type==='iframe')!.props.inert,true);
  app.send({type:'tiangong-agent-ready'});
  assert.equal(app.render().find(node=>node.type==='iframe')!.props.inert,false);
});

test('返回等待对应窗口确认，重复点击共用一次保存请求',async()=>{
  const app=workspace();
  app.send({type:'tiangong-agent-ready'});app.render();
  const first=app.guard();const second=app.guard();
  assert.equal(first,second);
  assert.equal(app.messages.length,1);
  const request=app.messages[0];
  assert.equal(request.type,'tiangong-agent-prepare-exit');
  assert.equal(request.origin,origin);
  let resolved=false;first.then(()=>{resolved=true;});
  app.send({type:'tiangong-agent-exit-result',requestId:request.requestId,ok:true},{},origin);
  app.send({type:'tiangong-agent-exit-result',requestId:request.requestId,ok:true},app.frameWindow,'https://other.example');
  app.send({type:'tiangong-agent-exit-result',requestId:'wrong-id',ok:true});
  await Promise.resolve();assert.equal(resolved,false);
  app.send({type:'tiangong-agent-exit-result',requestId:request.requestId,ok:true});
  assert.equal(await first,true);
});

test('保存失败或确认超时保留已连接页面，不强行返回',async()=>{
  for(const timeout of [false,true]){
    const app=workspace();app.send({type:'tiangong-agent-ready'});app.render();
    const exit=app.guard();
    if(timeout)app.timeout(15000);
    else app.send({type:'tiangong-agent-exit-result',requestId:app.messages[0].requestId,ok:false});
    assert.equal(await exit,false);
    const nodes=app.render();
    assert.equal(nodes.find(node=>node.type==='iframe')!.props.inert,false);
    assert.equal(nodes.find(node=>node.type==='iframe')!.props.src,origin+'/');
    assert.ok(nodes.some(node=>node.props.role==='alert'));
    assert.equal(app.back(),0);
  }
});

test('内嵌消息只接受固定字段，不允许额外导航地址',()=>{
  const frame={};
  const event={origin,source:frame,data:{type:'tiangong-agent-back'}};
  assert.equal(isAgentMessage(event,frame,origin),true);
  assert.equal(isAgentMessage({...event,data:{...event.data,url:'https://other.example'}},frame,origin),false);
  assert.equal(isAgentMessage({...event,data:{type:'tiangong-agent-exit-result',requestId:'bad/id',ok:true}},frame,origin),false);
});

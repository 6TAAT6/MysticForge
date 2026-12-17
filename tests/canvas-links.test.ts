import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { canvasFrameUrl, canvasProjectUrl, resolveCanvasRoute, isCanvasMessage } from '../src/canvas-links.ts';
import type { Project } from '../src/model.ts';

test('不同工作台项目携带稳定标识打开真实画布桥接页', () => {
  const first = new URL(canvasProjectUrl('http://192.168.10.52:18081/', { id: 'project-a', name: '项目甲 & 乙' }));
  const second = new URL(canvasProjectUrl('http://192.168.10.52:18081/', { id: 'project-b', name: '项目乙' }));
  assert.equal(first.origin, 'http://192.168.10.52:18081');
  assert.equal(first.pathname, '/workbench/project.html');
  assert.equal(first.searchParams.get('project_id'), 'project-a');
  assert.equal(first.searchParams.get('title'), '项目甲 & 乙');
  assert.notEqual(first.searchParams.get('project_id'), second.searchParams.get('project_id'));
});

const project: Project = {id:'project-a',name:'项目甲',kind:'canvas',style:'真人',description:'',updatedAt:1,deletedAt:null};

test('画布路由可由地址恢复，返回固定工作台或原项目', () => {
  assert.deepEqual(resolveCanvasRoute('/canvas', [project]), {status:'ready',title:'智能画布',backPath:'/'});
  assert.deepEqual(resolveCanvasRoute('/projects/project-a/canvas', [project]), {status:'ready',title:'项目甲',backPath:'/projects/project-a',project});
  assert.equal(resolveCanvasRoute('/projects/project-a', [project]), null);
  for (const records of [[], [{...project,deletedAt:2}], [{...project,kind:'script' as const}]]) {
    assert.equal(resolveCanvasRoute('/projects/project-a/canvas', records)?.status, 'missing');
  }
  assert.equal(resolveCanvasRoute('/projects/%2Foutside/canvas', [project])?.status, 'missing');
});

test('内嵌只接受指定画布副本，清除旧图和任意返回参数', () => {
  assert.equal(canvasFrameUrl('http://192.168.10.52:18081/static/canvas.html?id=old#old'), 'http://192.168.10.52:18081/');
  assert.equal(new URL(canvasFrameUrl('http://192.168.10.52:18081/', project)!).searchParams.get('project_id'), project.id);
  for (const base of ['javascript:alert(1)', 'https://evil.example', 'http://192.168.10.52:18077/', 'http://name:secret@192.168.10.52:18081/']) assert.equal(canvasFrameUrl(base), null);
});

test('仅接受预期画布窗口、来源与有限消息结构', () => {
  const frame = {};
  const event = {origin:'http://192.168.10.52:18081',source:frame,data:{type:'tiangong-canvas-exit-result',requestId:'request-1',ok:true}};
  assert.equal(isCanvasMessage(event, frame), true);
  assert.equal(isCanvasMessage({...event,origin:'http://192.168.10.52:18081.evil'}, frame), false);
  assert.equal(isCanvasMessage({...event,source:{}}, frame), false);
  assert.equal(isCanvasMessage(event, null), false);
  assert.equal(isCanvasMessage({...event,data:{type:'navigate',url:'https://evil.example'}}, frame), false);
  assert.equal(isCanvasMessage({...event,data:{...event.data,url:'https://evil.example'}}, frame), false);
  assert.equal(isCanvasMessage({...event,data:{...event.data,requestId:'bad/id'}}, frame), false);
});

function embeddedRuntime(saveSucceeds=true, options:{delay?:Promise<void>; timeout?:boolean;standalone?:boolean}={}) {
  const source = readFileSync(new URL('../integrations/canvas/runtime/runtime_entry.py', import.meta.url), 'utf8');
  const script = source.match(/WORKBENCH_EMBED_SCRIPT = r"""([\s\S]*?)"""/)[1];
  const listeners = new Map<string, (event: unknown) => unknown>();
  const messages: unknown[] = [];
  let backClick:((event:unknown)=>unknown)|undefined;
  let saves = 0;
  const parent = {postMessage: (data:unknown, origin:string) => messages.push({data,origin})};
  const session = {dirty:true,promise:null,metadataPending:{}};
  const window = {parent:parent as unknown,addEventListener:(name:string,fn:(event:unknown)=>unknown)=>listeners.set(name,fn)};
  if(options.standalone)window.parent=window;
  const body={inert:false};
  const context = vm.createContext({window,document:{body,activeElement:{blur(){}},addEventListener(){},getElementById(){return {setAttribute(){},addEventListener(_name:string,fn:(event:unknown)=>unknown){backClick=fn;}};}},
    setTimeout:options.timeout?(callback:()=>void)=>setTimeout(callback,2):setTimeout,clearTimeout,Date,Promise,Map,canvas:{id:'test-canvas'},canvasSaveSessions:new Map([['test-canvas',session]]),activeCanvasSaveSession:session,
    localCanvasDirty:true,savingCanvasNow:false,saveTimer:null,saveCanvasAgain:false,applyingRemoteCanvas:false,
    async saveCanvas(){saves++;if(options.delay)await options.delay;if(saveSucceeds){session.dirty=false;context.localCanvasDirty=false;}return saveSucceeds;},
  });
  vm.runInContext(script, context);
  return {messages,parent,body,backClick:()=>backClick,saves:()=>saves,send:(data:unknown, origin='http://192.168.10.52:18076', source=parent)=>listeners.get('message')!({data,origin,source})};
}

test('嵌入返回先完成保存，失败留在当前画布', async () => {
  for (const succeeds of [true,false]) {
    const runtime = embeddedRuntime(succeeds);
    await runtime.send({type:'tiangong-canvas-prepare-exit',requestId:'save-1'});
    assert.equal(runtime.saves(), 1);
    const result = JSON.parse(JSON.stringify(runtime.messages.at(-1)));
    assert.deepEqual(result, {data:{type:'tiangong-canvas-exit-result',requestId:'save-1',ok:succeeds},origin:'http://192.168.10.52:18076'});
  }
});

test('返回等待在途保存队列，期间重复请求共用一次保存', async () => {
  let complete!:()=>void;
  const runtime=embeddedRuntime(true,{delay:new Promise<void>(resolve=>{complete=resolve;})});
  const first=runtime.send({type:'tiangong-canvas-prepare-exit',requestId:'save-1'});
  const second=runtime.send({type:'tiangong-canvas-prepare-exit',requestId:'save-2'});
  assert.equal(runtime.saves(),1);
  assert.equal(runtime.body.inert,true);
  assert.equal(runtime.messages.length,1);
  complete();
  await Promise.all([first,second]);
  assert.equal(runtime.body.inert,false);
  assert.equal(runtime.messages.length,3);
});

test('保存超时不返回成功，并恢复画布操作', async () => {
  const runtime=embeddedRuntime(true,{delay:new Promise<void>(()=>{}),timeout:true});
  await runtime.send({type:'tiangong-canvas-prepare-exit',requestId:'timeout-1'});
  assert.equal(runtime.body.inert,false);
  assert.equal(JSON.parse(JSON.stringify(runtime.messages.at(-1))).data.ok,false);
});

test('嵌入内部返回按钮请求外壳返回，独立打开保留原按钮', () => {
  const runtime=embeddedRuntime();
  let stopped=false;
  runtime.backClick()!({preventDefault(){},stopImmediatePropagation(){stopped=true;}});
  assert.equal(stopped,true);
  assert.equal(JSON.parse(JSON.stringify(runtime.messages.at(-1))).data.type,'tiangong-canvas-back');
  const standalone=embeddedRuntime(true,{standalone:true});
  assert.equal(standalone.messages.length,0);
  assert.equal(standalone.backClick(),undefined);
});

test('嵌入脚本拒绝外部消息与任意导航命令', async () => {
  const runtime = embeddedRuntime();
  const before = runtime.messages.length;
  const request={type:'tiangong-canvas-prepare-exit',requestId:'save-1'};
  await runtime.send(request,'https://evil.example');
  await runtime.send(request,'http://192.168.10.52:18076',{});
  await runtime.send({...request,url:'https://evil.example'});
  assert.equal(runtime.saves(),0);
  assert.equal(runtime.messages.length,before);
});

test('项目入口不会继承某张旧画布的查询参数或片段', () => {
  const result = new URL(canvasProjectUrl('http://192.168.10.52:18081/static/canvas.html?id=old#demo', { id: 'legacy-id', name: '旧工作台项目' }));
  assert.equal(result.pathname, '/workbench/project.html');
  assert.equal(result.searchParams.has('id'), false);
  assert.equal(result.hash, '');
  assert.equal(result.searchParams.get('project_id'), 'legacy-id');
});

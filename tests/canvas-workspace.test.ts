import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import {isCanvasMessage} from '../src/canvas-links.ts';

function renderWorkspace(ready:boolean) {
  const source=readFileSync(new URL('../src/CanvasWorkspace.tsx',import.meta.url),'utf8');
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText;
  const listeners=new Map<string,(event:unknown)=>void>();
  const messages:{data:{type:string;requestId:string};origin:string}[]=[];
  const frameWindow={postMessage:(data:{type:string;requestId:string},origin:string)=>messages.push({data,origin})};
  let stateIndex=0;
  let guard:(()=>Promise<boolean>)|null=null;
  const module={exports:{} as {default:(props:unknown)=>unknown}};
  const jsx=(type:unknown,props:unknown)=>({type,props});
  const context=vm.createContext({module,exports:module.exports,setTimeout,clearTimeout,Promise,Date,Math,
    window:{addEventListener:(name:string,callback:(event:unknown)=>void)=>listeners.set(name,callback),removeEventListener(){}},
    require:(name:string)=>{
      if(name==='react/jsx-runtime')return {jsx,jsxs:jsx};
      if(name==='react')return {useState:(initial:unknown)=>[stateIndex++===0?ready:initial,()=>{}],useRef:(current:unknown)=>({current}),useCallback:(fn:unknown)=>fn,useEffect:(fn:()=>void)=>fn()};
      if(name==='./canvas-links')return {CANVAS_ORIGIN:'http://192.168.10.52:18081',isCanvasMessage};
      return {};
    }});
  vm.runInContext(code,context);
  const tree=module.exports.default({title:'合成项目',src:'http://192.168.10.52:18081/',backLabel:'返回工作台',onBack(){},registerExit:(value:()=>Promise<boolean>)=>{guard=value;}}) as {props:{children:unknown[]}};
  const iframe=tree.props.children.find((item:any)=>item?.type==='iframe') as {props:{inert?:boolean;ref:{current:unknown}}};
  iframe.props.ref.current={contentWindow:frameWindow};
  return {iframe,guard:()=>guard!(),messages,reply:()=>{
    const request=messages.at(-1)!.data;
    listeners.get('message')!({origin:'http://192.168.10.52:18081',source:frameWindow,data:{type:'tiangong-canvas-exit-result',requestId:request.requestId,ok:true}});
  }};
}

test('画布未就绪或加载失败时禁止编辑，并可直接返回',async()=>{
  const workspace=renderWorkspace(false);
  assert.equal(workspace.iframe.props.inert,true);
  assert.equal(await workspace.guard(),true);
  assert.equal(workspace.messages.length,0);
});

test('画布就绪后恢复交互，返回仍等待原保存握手',async()=>{
  const workspace=renderWorkspace(true);
  assert.equal(workspace.iframe.props.inert,false);
  let finished=false;
  const exit=workspace.guard().then(result=>{finished=true;return result;});
  assert.equal(workspace.messages.length,1);
  assert.equal(workspace.messages[0].data.type,'tiangong-canvas-prepare-exit');
  assert.equal(finished,false);
  workspace.reply();
  assert.equal(await exit,true);
});

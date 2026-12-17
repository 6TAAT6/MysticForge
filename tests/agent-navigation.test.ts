import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

type Element = {type:unknown;props:Record<string,any>};
function elements(value:any):Element[] {
  if(Array.isArray(value))return value.flatMap(elements);
  if(!value||typeof value!=='object'||!value.props)return [];
  return [value,...elements(value.props.children)];
}
function content(value:any):string {
  if(Array.isArray(value))return value.map(content).join('');
  if(value&&typeof value==='object')return content(value.props?.children);
  return typeof value==='string'?value:'';
}

function renderApp(hash='',stored:Record<string,string>={}) {
  const writes:unknown[]=[];
  const popups:unknown[]=[];
  let root:Element;
  const location={hash,pathname:'/',search:''};
  const jsx=(type:unknown,props:Record<string,any>)=>({type,props});
  const react={StrictMode:'strict',Suspense:'suspense',lazy:(load:unknown)=>({lazy:load}),
    useState:(initial:any)=>[typeof initial==='function'?initial():initial,(value:unknown)=>writes.push(value)],
    useRef:(current:unknown)=>({current}),useCallback:(fn:unknown)=>fn,useEffect() {}};
  const cache=new Map<string,any>();
  const load=(file:string):any=>{
    if(cache.has(file))return cache.get(file);
    const module={exports:{}};
    cache.set(file,module.exports);
    const code=ts.transpileModule(readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
    const context=vm.createContext({module,exports:module.exports,URL,Date,Math,Set,Map,JSON,location,
      document:{getElementById(){return {}; }},
      localStorage:{getItem:(key:string)=>stored[key]||null,setItem:(key:string,value:string)=>{stored[key]=value;}},
      window:{open:(...args:unknown[])=>popups.push(args)},
      require:(name:string)=>{
        if(name==='react/jsx-runtime')return {jsx,jsxs:jsx};
        if(name==='react')return react;
        if(name==='react-dom/client')return {createRoot:()=>({render:(value:Element)=>{root=value;}})};
        if(name==='lucide-react'||name.endsWith('.css'))return {};
        if(name.startsWith('.'))return load(path.resolve(path.dirname(file),name+(path.extname(name)?'':'.ts')));
        throw new Error(`未配置测试依赖：${name}`);
      }});
    vm.runInContext(code,context,{filename:file});
    cache.set(file,module.exports);
    return module.exports;
  };
  load(fileURLToPath(new URL('../src/main.tsx',import.meta.url)));
  const tree=(root!.props.children.type as ()=>Element)();
  return {tree,nodes:elements(tree),writes,popups,location};
}

test('首页剧本智能体主卡进入内嵌路由，不弹新窗口或创建分阶段项目',()=>{
  const app=renderApp();
  const card=app.nodes.find(node=>node.type==='button'&&node.props.className==='product-hero script-hero');
  assert.ok(card);
  card.props.onClick();
  assert.equal(app.location.hash,'/agent');
  assert.equal(app.popups.length,0);
  assert.equal(app.writes.some((value:any)=>value?.type==='new'),false);
});

test('旧静态预览地址迁移到真实副本，刷新路由后仍可返回工作台',()=>{
  const app=renderApp('#/agent',{'jubao.workbench.preview-integrations.v3':JSON.stringify({script:'http://192.168.10.52:18079/'})});
  const workspace=app.nodes.find(node=>(node.type as any)?.lazy&&node.props.src);
  assert.ok(workspace);
  assert.equal(workspace.props.src,'http://192.168.10.52:18085/');
  workspace.props.onBack();
  assert.equal(app.location.hash,'/');
});

test('智能体自定义地址保持原路径和查询参数，不被默认地址覆盖',()=>{
  const app=renderApp('#/agent',{'jubao.workbench.preview-integrations.v3':JSON.stringify({script:'https://agent.example/workspace?mode=creative'})});
  const workspace=app.nodes.find(node=>(node.type as any)?.lazy&&node.props.src);
  assert.ok(workspace);
  assert.equal(workspace.props.src,'https://agent.example/workspace?mode=creative');
});

test('首页只有一个剧本医生入口，创作入口和医生默认流程各自保留',()=>{
  const app=renderApp();
  const cards=app.nodes.filter(node=>node.type==='button'&&node.props.className==='agent-card');
  const names=cards.map(node=>content(node.props.children));
  assert.equal(names.filter(name=>name.includes('剧本医生')).length,1);
  assert.equal(names.some(name=>name.includes('剧本评分')||name.includes('剧本质检')),false);
  cards.find(node=>content(node.props.children).includes('剧本医生'))!.props.onClick();
  assert.ok(app.writes.some((value:any)=>value?.type==='new'&&value.workflow==='score'));
  cards.find(node=>content(node.props.children).includes('剧本创作'))!.props.onClick();
  assert.ok(app.writes.some((value:any)=>value?.type==='new'&&value.workflow==='novel'));
});

test('旧评分及质检项目统一显示剧本医生，并保留原审核模式',()=>{
  const projects=['score','quality'].map((workflow,index)=>({id:`review-${index}`,name:`旧审核项目${index}`,kind:'script',style:'真人',description:'',updatedAt:1,deletedAt:null,workflow}));
  const stored={'jubao.workbench.workspace.v1':JSON.stringify({projects,assets:[]})};
  const listing=renderApp('#/projects',stored);
  assert.equal(listing.nodes.filter(node=>node.props.className==='project-meta'&&content(node.props.children).includes('剧本医生')).length,2);
  for(const project of projects){
    const app=renderApp(`#/projects/${project.id}`,stored);
    const workflow=app.nodes.find(node=>(node.type as any)?.lazy&&node.props.projectId===project.id);
    assert.ok(workflow);
    assert.equal(workflow.props.mode,project.workflow);
  }
});

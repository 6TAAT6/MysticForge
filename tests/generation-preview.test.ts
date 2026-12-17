import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';
import {renderToStaticMarkup} from 'react-dom/server';
import {createElement} from 'react';
import {applyJobPreview,beginPreview,isNearPreviewEnd} from '../src/workflow/preview-state.ts';
import type {PreviewState} from '../src/workflow/preview-state.ts';

const require=createRequire(import.meta.url);
const code=ts.transpileModule(readFileSync(new URL('../src/workflow/GenerationPreview.tsx',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText;
function component(react:unknown=require('react')){
 const module={exports:{} as {default:(props:unknown)=>any}};
 vm.runInNewContext(code,{module,exports:module.exports,require:(name:string)=>name==='react'?react:name==='./preview-state'?{isNearPreviewEnd}:require(name)});
 return module.exports.default;
}
const scope={projectId:'a',jobId:'job-a',stage:'synopsis' as const};
const preview=applyJobPreview(beginPreview(scope),scope,{id:'job-a',status:'running',preview:{sequence:1,text:'<img src=x onerror=alert(1)>\n# 合成正文',kind:'result',label:'故事梗概'}});
type Element={type:unknown;props:Record<string,any>};
function elements(value:any):Element[]{return Array.isArray(value)?value.flatMap(elements):value?.props?[value,...elements(value.props.children)]:[];}

test('流式正文按React文本转义，失败片段明确未完成且可下载与返回稿件',()=>{
 const Preview=component();
 const html=renderToStaticMarkup(createElement(Preview,{title:'故事梗概',preview:{...preview,status:'failed'},onDownload(){},onDismiss(){}}));
 assert.match(html,/&lt;img src=x onerror=alert\(1\)&gt;/);assert.doesNotMatch(html,/<img src=x/);
 assert.match(html,/下载未完成片段/);assert.match(html,/返回已保存稿件/);assert.match(html,/没有写入正式稿件/);
});

test('用户上滚后新文本不抢阅读位置，回到底部只滚预览容器',()=>{
 const slots:any[]=[];let cursor=0;let effects:(()=>void)[]=[];
 const same=(a:any[]|undefined,b:any[])=>a?.length===b.length&&a.every((value,index)=>Object.is(value,b[index]));
 const Preview=component({
  useRef:(initial:unknown)=>{const id=cursor++;return slots[id]??(slots[id]={current:initial});},
  useState:(initial:unknown)=>{const id=cursor++;if(!(id in slots))slots[id]=initial;return [slots[id],(value:any)=>{slots[id]=typeof value==='function'?value(slots[id]):value;}];},
  useMemo:(fn:()=>unknown,deps:any[])=>{const id=cursor++;if(!same(slots[id]?.deps,deps))slots[id]={deps,value:fn()};return slots[id].value;},
  useEffect:(fn:()=>void,deps:any[])=>{const id=cursor++;if(!same(slots[id]?.deps,deps)){effects.push(fn);slots[id]={deps};}},
 });
 const box={scrollTop:0,scrollHeight:1200,clientHeight:400};let dismissed=0,downloaded=0;
 const render=(state:PreviewState)=>{cursor=0;effects=[];const nodes=elements(Preview({title:'故事梗概',preview:state,onDownload:()=>downloaded++,onDismiss:()=>dismissed++}));nodes.find(node=>node.props.className==='wf-stream-reading')!.props.ref.current=box;effects.forEach(fn=>fn());return nodes;};
 let nodes=render(preview);assert.equal(box.scrollTop,1200);
 box.scrollTop=150;nodes.find(node=>node.props.onScroll)!.props.onScroll({currentTarget:box});
 const next={...preview,snapshot:{...preview.snapshot!,sequence:2,text:preview.snapshot!.text+'\n继续正文'}};
 nodes=render(next);assert.equal(box.scrollTop,150);
 assert.equal(nodes.find(node=>node.props['aria-pressed']!==undefined)!.props['aria-pressed'],false);
 const bottom=nodes.find(node=>node.type==='button'&&elements(node.props.children).some(child=>child.type)&&JSON.stringify(node.props.children).includes('回到底部'))!;
 assert.ok(bottom);bottom.props.onClick();assert.equal(box.scrollTop,1200);
 nodes=render({...next,status:'failed'});
 nodes.find(node=>node.type==='button'&&JSON.stringify(node.props.children).includes('下载未完成片段'))!.props.onClick();
 nodes.find(node=>node.type==='button'&&node.props.children==='返回已保存稿件')!.props.onClick();
 assert.equal(downloaded,1);assert.equal(dismissed,1);
});

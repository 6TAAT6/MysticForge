import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source=readFileSync(new URL('../src/workflow/StructuredStage.tsx',import.meta.url),'utf8');
const syntax=ts.createSourceFile('StructuredStage.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function blurHandler(title:string,onChange:(value:string)=>void){
 let expression='';
 function visit(node:ts.Node){
  if(ts.isJsxAttribute(node)&&node.name.getText(syntax)==='onBlur'&&node.initializer&&ts.isJsxExpression(node.initializer))expression=node.initializer.expression!.getText(syntax);
  ts.forEachChild(node,visit);
 }
 visit(syntax);assert.ok(expression);
 const code=ts.transpileModule(`const run=${expression};run`,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
 return vm.runInNewContext(code,{title,onChange});
}
test('标题未改变时失焦不提交修改，实际改名才提交，清空时恢复原标题',()=>{
 const calls:string[]=[];const title='第一集：雨夜';const blur=blurHandler(title,value=>calls.push(value));
 blur({target:{value:title}});blur({target:{value:` ${title} `}});
 assert.deepEqual(calls,[]);
 blur({target:{value:'第一集：归灯'}});assert.deepEqual(calls,['第一集：归灯']);
 const empty={target:{value:'  '}};blur(empty);assert.equal(empty.target.value,title);assert.equal(calls.length,1);
});

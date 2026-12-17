import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeWorkspace } from '../src/workspace-merge.ts';
import type { Workspace, Project } from '../src/model.ts';

const project = (id:string):Project => ({id,name:id,kind:'canvas',style:'真人',description:'',updatedAt:1,deletedAt:null});
const empty:Workspace = {projects:[],assets:[]};

test('两个旧标签先后创建不同项目时保留两份项目',()=>{
 const latest={...empty,projects:[project('甲')]};
 const next=mergeWorkspace(empty,{...empty,projects:[project('乙')]},latest);
 assert.deepEqual(next?.projects.map(p=>p.id).sort(),['乙','甲'].sort());
 assert.equal(latest.projects.length,1);
});

test('不同项目的改名和删除互不覆盖，同一项目冲突拒绝保存',()=>{
 const base={...empty,projects:[project('甲'),project('乙')]};
 const latest={...base,projects:[{...project('甲'),name:'其他标签的改名'},project('乙')]};
 const next=mergeWorkspace(base,{...base,projects:[project('甲'),{...project('乙'),deletedAt:2}]},latest);
 assert.equal(next?.projects.find(p=>p.id==='甲')?.name,'其他标签的改名');
 assert.equal(next?.projects.find(p=>p.id==='乙')?.deletedAt,2);
 assert.equal(mergeWorkspace(base,{...base,projects:[{...project('甲'),name:'本标签的改名'},project('乙')]},latest),null);
 assert.equal(mergeWorkspace(base,{...base,projects:[project('乙')]},latest),null);
});

test('其他标签已删除的记录不会因旧标签操作被复活，资产采用相同冲突保护',()=>{
 const base={...empty,projects:[project('甲')]};
 assert.deepEqual(mergeWorkspace(base,{...base,projects:[project('乙'),project('甲')]},empty)?.projects,[project('乙')]);
 const asset={id:'素材',name:'主角',category:'人设' as const,description:'原说明',updatedAt:1,deletedAt:null};
 const previous={projects:[],assets:[asset]};
 const latest={projects:[],assets:[{...asset,description:'其他标签的新说明'}]};
 assert.equal(mergeWorkspace(previous,{...previous,assets:[{...asset,name:'本标签的新名字'}]},latest),null);
});

test('编辑弹窗打开后的旧记录仍作冲突基线，列表同步不能覆盖其他标签的新说明',()=>{
 const asset={id:'素材',name:'主角',category:'人设' as const,description:'原说明',updatedAt:1,deletedAt:null};
 const latest={projects:[],assets:[{...asset,description:'其他标签的新说明',updatedAt:2}]};
 const proposed={projects:[],assets:[{...asset,name:'本标签的新名字',updatedAt:3}]};
 assert.equal(mergeWorkspace(latest,proposed,latest,{collection:'assets',record:asset}),null);
 assert.equal(latest.assets[0].description,'其他标签的新说明');
});

test('编辑期间永久删除资产，旧弹窗不能将其作为新资产重新添加',()=>{
 const asset={id:'素材',name:'主角',category:'人设' as const,description:'说明',updatedAt:1,deletedAt:null};
 const proposed={projects:[],assets:[{...asset,id:'新编号',name:'改名'}]};
 assert.equal(mergeWorkspace(empty,proposed,empty,{collection:'assets',record:asset}),null);
});

test('项目重命名与备注提交使用编辑开始时基线，外部更新后拒绝覆盖',()=>{
 const previous={...project('甲'),description:'旧备忘'};
 const latest={...empty,projects:[{...previous,name:'外部改名',description:'外部备忘',updatedAt:2}]};
 for(const patch of [{name:'本地改名'},{description:'尚未保存的备忘'}]) {
  const proposed={...empty,projects:[{...latest.projects[0],...patch,updatedAt:3}]};
  assert.equal(mergeWorkspace(latest,proposed,latest,{collection:'projects',record:previous}),null);
 }
});

test('无图片资产的undefined预览与JSON省略字段等价，可连续编辑',()=>{
 const asset={id:'素材',name:'主角',category:'人设' as const,description:'说明',updatedAt:1,deletedAt:null,preview:undefined};
 const base={projects:[],assets:[asset]};
 const disk=JSON.parse(JSON.stringify(base));
 const first=mergeWorkspace(base,{...base,assets:[{...asset,name:'第一次改名',updatedAt:2}]},disk,{collection:'assets',record:asset});
 assert.equal(first?.assets[0].name,'第一次改名');
 assert.ok(first);
 const next={...first,assets:[{...first.assets[0],description:'第二次说明',updatedAt:3}]};
 const second=mergeWorkspace(first,next,JSON.parse(JSON.stringify(first)),{collection:'assets',record:first.assets[0]});
 assert.equal(second?.assets[0].description,'第二次说明');
});

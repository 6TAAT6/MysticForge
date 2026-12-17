import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as sections from '../src/workflow/stage-sections.ts';

test('分集阅读保留前言、全部集数和尾部正文，代码块中的标题不误分集',()=>{
 const text='创作说明\n\n## 第1集 雨夜\n第一集正文\n```\n## 这是引文\n```\n\n## 第2集 灯光\n结尾证据不能丢失。\n';
 const blocks=sections.splitSections(text,2);
 assert.deepEqual(blocks.map(s=>s.title),['概览','第1集 雨夜','第2集 灯光']);
 assert.equal(blocks.map(s=>text.slice(s.start,s.end)).join(''),text);
 assert.ok(blocks[2].body.includes('结尾证据不能丢失'));
});

test('编辑一位人物的字段只替换目标段落，其他人物、标题和原文保持不变',()=>{
 const text='## 林遥\n### 角色定位\n书店继承人\n### 性格\n坚毅\n\n## 陈默\n### 角色定位\n证人\n';
 const characters=sections.splitSections(text,2);
 const first=characters[0];
 const fields=sections.splitSections(first.body,3);
 const changed=sections.replaceBody(first.body,fields[1],'谨慎而坚毅\n');
 const result=sections.replaceBody(text,first,changed);
 assert.equal(result,'## 林遥\n### 角色定位\n书店继承人\n### 性格\n谨慎而坚毅\n## 陈默\n### 角色定位\n证人\n');
});

test('旧版无结构稿件完整保留，删除最后一个分集不会误删前面内容',()=>{
 const legacy='没有 Markdown 标题的旧稿\n第二行完整内容';
 assert.equal(sections.splitSections(legacy,2)[0].body,legacy);
 const text='## 第1集\n甲\n## 第2集\n乙';
 const last=sections.splitSections(text,2)[1];
 assert.equal(sections.removeSection(text,last),'## 第1集\n甲\n');
});

test('人物和分集标题可独立编辑，不改正文或其他条目',()=>{
 const text='## 新人物\n### 性格\n坚毅\n\n## 证人\n谨慎\n';
 const first=sections.splitSections(text,2)[0];
 assert.equal(sections.renameSection(text,first,'林遥',2),'## 林遥\n### 性格\n坚毅\n\n## 证人\n谨慎\n');
});

test('删除中间分集后新增填补空缺，不产生重复集号',()=>{
 const text='## 第1集 起点\n甲\n## 第三集 结尾\n丙\n';
 assert.equal(sections.nextEpisodeNumber(text),2);
 assert.equal(sections.nextEpisodeNumber(text+'\n## 第2集 新分集\n乙'),4);
});

test('纯空白前言不生成概览卡，编辑字段仍保留原始空白与位置',()=>{
 const prefix='\n \t\r\n';
 const text=prefix+'### 角色定位\n书店继承人\n### 性格\n坚毅\n';
 const fields=sections.splitSections(text,3);
 assert.deepEqual(fields.map(field=>field.title),['角色定位','性格']);
 assert.equal(fields[0].start,prefix.length);
 assert.equal(fields[0].bodyStart,text.indexOf('书店继承人'));
 assert.equal(sections.replaceBody(text,fields[0],'调查员\n'),prefix+'### 角色定位\n调查员\n### 性格\n坚毅\n');
});

test('单集裸标题按分集展示，原始标题及正文位置完整保留',()=>{
 const text='\n第1集 雨夜归灯\r\n1-1 旧屋 夜 内\r\n△门外传来脚步声。';
 const blocks=sections.splitEpisodeSections(text);
 assert.equal(blocks.length,1);assert.equal(blocks[0].title,'第1集 雨夜归灯');
 assert.equal(blocks[0].start,1);assert.equal(blocks[0].bodyStart,text.indexOf('1-1'));
 assert.equal(sections.replaceBody(text,blocks[0],blocks[0].body),text);
 assert.equal(sections.nextEpisodeNumber(text),2);
});

test('多集裸标题与 Markdown 分集兼容，围栏和正文句子不误拆集',()=>{
 const text='创作说明\n\n第一集 雨夜\n甲说：第2集 留到明天。\n```\n第二集 引文\n```\n\n第2集 归灯\n乙的完整正文\n\n## 第三集 尾声\n尾部证据。';
 const blocks=sections.splitEpisodeSections(text);
 assert.deepEqual(blocks.map(block=>block.title),['概览','第一集 雨夜','第2集 归灯','第三集 尾声']);
 assert.equal(blocks.map(block=>text.slice(block.start,block.end)).join(''),text);
 const edited=sections.replaceBody(text,blocks[2],'替换第二集正文\n\n');
 assert.equal(edited,text.slice(0,blocks[2].bodyStart)+'替换第二集正文\n\n'+text.slice(blocks[2].end));
 assert.ok(edited.startsWith('创作说明\n\n第一集 雨夜\n甲说：第2集 留到明天。\n```\n第二集 引文\n```'));
 assert.ok(edited.endsWith('## 第三集 尾声\n尾部证据。'));
 assert.equal(sections.nextEpisodeNumber(text),4);
 assert.deepEqual(sections.splitSections('第1集 只是人物字段内容\n全文保留',3).map(block=>block.title),['正文']);
});

test('围栏只有同字符足够长度且无尾文才闭合，不将合法围栏正文拆成分集',()=>{
 for(const [open,short,close] of [['````text','```','````'],['~~~~text','~~~','~~~~']]){
  const text=`第1集 开场\n${open}\n${short}\n第2集 围栏引用\n${close} 这不是关闭围栏\n第三集 仍在围栏内\n${close}  \t\n第2集 正文继续\n结尾证据`;
  const blocks=sections.splitEpisodeSections(text);
  assert.deepEqual(blocks.map(block=>block.title),['第1集 开场','第2集 正文继续']);
  assert.ok(blocks[0].body.includes('第三集 仍在围栏内'));
  assert.equal(blocks.map(block=>text.slice(block.start,block.end)).join(''),text);
 }
});

test('裸分集标题支持中英文冒号和中文集号，实际改名保留标题样式与换行',()=>{
 const text='第一集：雨夜\r\n甲\r\n第2集:归灯\r\n乙\r\n## 第三集 尾声\r\n尾部证据';
 const blocks=sections.splitEpisodeSections(text);
 assert.deepEqual(blocks.map(block=>block.title),['第一集：雨夜','第2集:归灯','第三集 尾声']);
 assert.equal(sections.renameSection(text,blocks[0],blocks[0].title),text);
 assert.equal(sections.renameSection(text,blocks[0],'第一集：新雨夜'),'第一集：新雨夜\r\n甲\r\n第2集:归灯\r\n乙\r\n## 第三集 尾声\r\n尾部证据');
 assert.equal(sections.renameSection(text,blocks[2],'第三集 新尾声'),text.replace('## 第三集 尾声','## 第三集 新尾声'));
});

test('裸分集改成无集号标题后仍是独立分集，不把正文并入上一集',()=>{
 const text='第1集 初见\r\n第一集正文\r\n第2集 重逢\r\n第二集正文\r\n';
 const second=sections.splitEpisodeSections(text)[1];
 const renamed=sections.renameSection(text,second,'重逢');
 assert.equal(renamed,'第1集 初见\r\n第一集正文\r\n## 重逢\r\n第二集正文\r\n');
 const blocks=sections.splitEpisodeSections(renamed);
 assert.deepEqual(blocks.map(block=>block.title),['第1集 初见','重逢']);
 assert.equal(blocks[0].body,'第一集正文\r\n');assert.equal(blocks[1].body,'第二集正文\r\n');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitChapters, chapterRange, createWorkflow, setStageText, confirmStage, setSource, setIndexedSource, setSelection, selectedSourceText, validateWorkflow } from '../src/workflow/model.ts';
import type { StageId, WorkflowDoc } from '../src/workflow/model.ts';

const order: StageId[] = ['source', 'synopsis', 'characters', 'outline', 'script', 'score', 'quality'];
const original = '第一章 初见\n故事开始。\n第二章 远行\n故事继续。';

function completed(): WorkflowDoc {
  let doc = confirmStage(setSource(createWorkflow('project-a'), '小说.txt', original), 'source');
  for (const stage of order.slice(1)) doc = confirmStage(setStageText(doc, stage, `${stage} 阶段正文`), stage);
  return doc;
}

test('拆章统一 BOM 和 CRLF，保留前言并识别中文和英文原标题', () => {
  const chapters = splitChapters('\uFEFF作者前言。\r\n\r\n第一章 初见\r\n正文一。\r\n第2节：转折\r\n正文二。\r\n第三回 归来\r\n正文三。\r\nChapter 4: Return\r\n正文四。');
  assert.deepEqual(chapters.map(({ title, body, number }) => ({ title, body, number })), [
    { title: '前言', body: '作者前言。', number: 1 },
    { title: '第一章 初见', body: '正文一。', number: 2 },
    { title: '第2节：转折', body: '正文二。', number: 3 },
    { title: '第三回 归来', body: '正文三。', number: 4 },
    { title: 'Chapter 4: Return', body: '正文四。', number: 5 },
  ]);
  assert.equal(new Set(chapters.map(item => item.id)).size, 5);
});

test('无标题小说作为一章，正文句内出现章名不会被拆开', () => {
  const chapters = splitChapters('他翻到第一章，开始阅读。\n她回答：Chapter 2 还没有写。');
  assert.equal(chapters.length, 1);
  assert.equal(chapters[0].body, '他翻到第一章，开始阅读。\n她回答：Chapter 2 还没有写。');
  assert.equal(splitChapters(' \n\t ').length, 0);
});

test('章节范围按 1 起始夹取并规范逆序，空章节不产生无效编号', () => {
  const chapters = [
    { id: 'one', title: '第一章', body: '一', number: 1 },
    { id: 'two', title: '第二章', body: '二', number: 2 },
    { id: 'three', title: '第三章', body: '三', number: 3 },
  ];
  assert.deepEqual(chapterRange(chapters, 3, 1), ['one', 'two', 'three']);
  assert.deepEqual(chapterRange(chapters, -9, 2), ['one', 'two']);
  assert.deepEqual(chapterRange(chapters, 2, 99), ['two', 'three']);
  assert.deepEqual(chapterRange([], 1, 99), []);
});

test('导入全选章节，章节选择过滤无效与重复项并按原文排序，不重复存储 source.text', () => {
  const doc = setSource(createWorkflow('project-a'), '小说.txt', original);
  assert.equal(doc.stages.source.text, '');
  assert.deepEqual(doc.selectedChapterIds, doc.chapters.map(item => item.id));
  const selected = setSelection(doc, [doc.chapters[1].id, 'missing', doc.chapters[0].id, doc.chapters[1].id]);
  assert.deepEqual(selected.selectedChapterIds, doc.selectedChapterIds);
  assert.equal(selectedSourceText(selected), original.replace('\n第二章', '\n\n第二章'));
  const secondOnly = setSelection(doc, [doc.chapters[1].id]);
  assert.equal(selectedSourceText(secondOnly), '第二章 远行\n故事继续。');
  assert.equal(doc.selectedChapterIds.length, 2);
});

test('已确认内容修改后本阶段成为草稿，下游保留正文但失效，原对象不变', () => {
  const previous = completed();
  const next = setStageText(previous, 'characters', '修改后的人物设计');
  assert.equal(next.stages.characters.status, 'draft');
  assert.equal(next.stages.characters.revision, previous.stages.characters.revision + 1);
  assert.equal(next.stages.characters.confirmedAt, null);
  assert.equal(next.stages.synopsis.status, 'confirmed');
  for (const stage of ['outline', 'script', 'score', 'quality'] as StageId[]) {
    assert.equal(next.stages[stage].status, 'stale');
    assert.equal(next.stages[stage].text, previous.stages[stage].text);
    assert.equal(next.stages[stage].confirmedAt, null);
  }
  assert.equal(previous.stages.characters.status, 'confirmed');
  assert.equal(previous.stages.characters.text, 'characters 阶段正文');
  assert.equal(setStageText(previous, 'characters', previous.stages.characters.text), previous);
  assert.equal(setSelection(previous, [...previous.selectedChapterIds].reverse()), previous);
  assert.equal(setSource(previous, previous.sourceName, original), previous);
});

test('修改原文或所选章节使下游过期，清空选择不能确认原文', () => {
  const previous = completed();
  const changed = setSource(previous, '新小说.txt', '第一章 新内容\n不同的故事。');
  assert.equal(changed.stages.source.status, 'draft');
  assert.equal(changed.stages.source.text, '');
  assert.equal(changed.stages.synopsis.status, 'stale');
  assert.equal(changed.stages.quality.text, previous.stages.quality.text);
  const selected = setSelection(previous, [previous.chapters[0].id]);
  assert.equal(selected.stages.source.status, 'draft');
  assert.equal(selected.stages.script.status, 'stale');
  const empty = setSelection(previous, []);
  assert.equal(empty.stages.source.status, 'empty');
  assert.throws(() => confirmStage(empty, 'source'), /选中.*章节|章节.*内容/);
});

test('阶段有正文且前序全部确认后才能确认，禁止越级确认和空白确认', () => {
  const doc = setSource(createWorkflow('project-a'), '小说.txt', original);
  assert.throws(() => confirmStage(setStageText(doc, 'script', '剧本文字'), 'script'), /先.*确认/);
  assert.throws(() => confirmStage(confirmStage(doc, 'source'), 'synopsis'), /内容|正文/);
  assert.throws(() => confirmStage(setStageText(confirmStage(doc, 'source'), 'synopsis', '  \n'), 'synopsis'), /内容|正文/);
  const done = completed();
  assert.equal(done.stages.quality.status, 'confirmed');
  assert.equal(typeof done.stages.quality.confirmedAt, 'number');
  assert.equal(confirmStage(done, 'quality'), done);
});

test('清空阶段保留其空状态，同时使已有下游正文失效', () => {
  const previous = completed();
  const next = setStageText(previous, 'outline', '');
  assert.equal(next.stages.outline.status, 'empty');
  assert.equal(next.stages.script.status, 'stale');
  assert.equal(next.stages.script.text, previous.stages.script.text);
});

test('持久化校验接受真实流程并返回独立对象，拒绝损坏结构和无效确认关系', () => {
  const doc = completed();
  const restored = validateWorkflow(JSON.parse(JSON.stringify(doc)));
  assert.deepEqual(restored, doc);
  assert.notEqual(restored, doc);
  assert.equal(validateWorkflow(null), null);
  assert.equal(validateWorkflow([]), null);
  assert.equal(validateWorkflow({ ...doc, version: 2 }), null);
  assert.equal(validateWorkflow({ ...doc, projectId: '' }), null);
  assert.equal(validateWorkflow({ ...doc, chapters: [null] }), null);
  assert.equal(validateWorkflow({ ...doc, chapters: [{ ...doc.chapters[0], body: {} }] }), null);
  assert.equal(validateWorkflow({ ...doc, selectedChapterIds: ['missing'] }), null);
  assert.equal(validateWorkflow({ ...doc, selectedChapterIds: [doc.chapters[0].id, doc.chapters[0].id] }), null);
  assert.equal(validateWorkflow({ ...doc, stages: { ...doc.stages, script: { ...doc.stages.script, revision: -1 } } }), null);
  assert.equal(validateWorkflow({ ...doc, stages: { ...doc.stages, synopsis: { ...doc.stages.synopsis, status: 'draft', confirmedAt: null } } }), null);
  assert.equal(validateWorkflow({ ...doc, stages: { ...doc.stages, source: { ...doc.stages.source, text: '重复正文' } } }), null);
  assert.equal(validateWorkflow({ ...doc, updatedAt: Infinity }), null);
});

test('持久化阶段状态必须是字符串，不能把可转字符串的数组当作草稿状态', () => {
  const draft = setStageText(confirmStage(setSource(createWorkflow('project-a'), '小说.txt', original), 'source'), 'synopsis', '故事梗概');
  assert.equal(validateWorkflow({ ...draft, stages: { ...draft.stages, synopsis: { ...draft.stages.synopsis, status: ['draft'] } } }), null);
});

test('采用原索引章节且不再重拆节标题，替换源稿使下游失效', () => {
  const previous = completed();
  const chapters = [{ id: 'source-a', number: 1, title: '第一章', body: '开场。\n第1节 仍在本章\n继续。\n' }];
  const next = setIndexedSource(previous, '正式索引.txt', chapters);
  assert.deepEqual(next.chapters, chapters);
  assert.deepEqual(next.selectedChapterIds, ['source-a']);
  assert.equal(next.stages.source.status, 'draft');
  assert.equal(next.stages.script.status, 'stale');
  assert.equal(next.stages.script.text, previous.stages.script.text);
  chapters[0].body = '外部修改';
  assert.notEqual(next.chapters[0].body, chapters[0].body);
});

test('原索引结果必须有连续序号、唯一ID及真实字符串，拒绝损坏数组', () => {
  const doc = createWorkflow('indexed-project');
  const valid = [{ id: 'first', number: 1, title: '第一章', body: '正文' }];
  for (const invalid of [null, {}, [null], [{ ...valid[0], number: 2 }], [...valid, { ...valid[0], number: 2 }], [{ ...valid[0], body: {} }]]) {
    assert.throws(() => setIndexedSource(doc, '索引.txt', invalid as never), /索引|章节/);
  }
  const first = setIndexedSource(doc, '索引.txt', valid);
  assert.equal(setIndexedSource(first, '索引.txt', valid), first);
});

test('重新导入使用全部章节，缩小改编范围不会删去未选原文', async () => {
  const { fullSourceText } = await import('../src/workflow/model.ts');
  const previous = setSource(createWorkflow('whole-source'), '完整小说.txt', original);
  const selected = setSelection(previous, [previous.chapters[1].id]);
  assert.equal(fullSourceText(selected), '第一章 初见\n故事开始。\n\n第二章 远行\n故事继续。');
  const restored = setSource(selected, selected.sourceName, fullSourceText(selected));
  assert.deepEqual(restored.chapters, previous.chapters);
  assert.equal(selectedSourceText(selected), '第二章 远行\n故事继续。');
});

test('独立审稿设置改变保留报告正文并失效，重复保存相同设置不修改状态', async () => {
  const { setWorkflowSettings } = await import('../src/workflow/model.ts');
  const state = {
    doc: completed(), settings: { episodeCount: 3, episodeMinutes: 2, genre: '短剧' },
    review: { script: '原剧本', revision: 4, score: '旧评分', quality: '旧质检', scoreStale: false, qualityStale: false },
    pending: null,
  };
  assert.equal(setWorkflowSettings(state, { ...state.settings }), state);
  for (const settings of [
    { ...state.settings, episodeCount: 5 },
    { ...state.settings, episodeMinutes: 3 },
    { ...state.settings, genre: '悬疑' },
  ]) {
    const next = setWorkflowSettings(state, settings);
    assert.equal(next.review.script, state.review.script);
    assert.equal(next.review.score, '旧评分');
    assert.equal(next.review.quality, '旧质检');
    assert.equal(next.review.scoreStale, true);
    assert.equal(next.review.qualityStale, true);
    assert.equal(next.review.revision, 5);
    assert.equal(next.doc.stages.script.text, state.doc.stages.script.text);
    assert.equal(next.doc.stages.script.status, 'stale');
    assert.equal(state.review.scoreStale, false);
  }
});

test('重新生成相同旧稿也进入待确认，普通同值编辑仍是空操作', async () => {
  const { setGeneratedStageText } = await import('../src/workflow/model.ts');
  const previous = completed();
  const changed = confirmStage(setSelection(previous, [previous.chapters[0].id]), 'source');
  assert.equal(changed.stages.synopsis.status, 'stale');
  assert.equal(setStageText(changed, 'synopsis', changed.stages.synopsis.text), changed);
  const next = setGeneratedStageText(changed, 'synopsis', changed.stages.synopsis.text);
  assert.equal(next.stages.synopsis.status, 'draft');
  assert.equal(next.stages.synopsis.revision, changed.stages.synopsis.revision + 1);
  assert.equal(next.stages.characters.status, 'stale');
  assert.equal(confirmStage(next, 'synopsis').stages.synopsis.status, 'confirmed');
  assert.equal(changed.stages.synopsis.status, 'stale');
});

test('恢复独立审核保留失效标记和报告正文，兼容没有标记的旧存档', async () => {
  const { restoreReviewState } = await import('../src/workflow/model.ts');
  const legacy = { script: '正文', revision: 2, score: '已有评分', quality: '已有质检' };
  assert.deepEqual(restoreReviewState(legacy), { ...legacy, scoreStale: false, qualityStale: false });
  const stale = { ...legacy, scoreStale: true, qualityStale: true };
  assert.deepEqual(restoreReviewState(JSON.parse(JSON.stringify(stale))), stale);
  assert.equal(restoreReviewState({ ...legacy, revision: -1 }), null);
});

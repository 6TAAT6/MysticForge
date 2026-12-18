import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, inflateRawSync } from 'node:zlib';
import { MAIN_AGENT_CATALOG, resolveScriptTaskCreditCost, type StoryBibleItem } from '../../shared/script-types.ts';
import { AppError } from '../../server/db.ts';
import { buildManuscriptDocx } from '../../server/script-docx.ts';
import {
  analyzeScriptManuscript, buildCanvasFlowFromScript, extractDocxPlainText, locateQuoteAnchor,
} from '../../server/script-manuscript.ts';
import {
  buildCreativeCapsule, buildSystemPrompt, parseAssistantTurnOutput, stripStreamingMetaBlock,
} from '../../server/script-skills.ts';

test('十类任务按实际类型计费', () => {
  for (const task of ['chat', 'polish', 'text_teardown', 'single_translate'] as const) {
    assert.equal(resolveScriptTaskCreditCost(task), 5);
  }
  for (const task of ['video_teardown', 'deep_scoring', 'novel_breakdown', 'multi_translate', 'batch_episodes', 'coauthor_plan'] as const) {
    assert.equal(resolveScriptTaskCreditCost(task), 15);
  }
});

const manuscript = [
  '# 序', '第03集', '3-1场  厅  日  内', '人物：甲', '', '△ 𠮷。', '甲：（笑）走！',
  '第四集 雨', '4－1　门　夜　外', '乙:走 A😀',
].join('\r\n');

test('目录对应物理行，全文含集标题，分集只计正文并按码点计数', () => {
  const { stats, toc, blocks } = analyzeScriptManuscript(manuscript);
  assert.deepEqual(stats, {
    hanCharacters: 23, netCharacters: 42, lineCount: 10, episodeCount: 2, sceneCount: 2,
    episodes: [
      { episodeNumber: 3, title: '第03集', hanCharacters: 11, netCharacters: 21, sceneCount: 1 },
      { episodeNumber: 4, title: '第四集 雨', hanCharacters: 5, netCharacters: 11, sceneCount: 1 },
    ],
  });
  assert.deepEqual(toc.map(item => [item.level, item.lineIndex, item.episodeNumber, item.sceneCode]), [
    ['section', 0, undefined, undefined], ['episode', 1, 3, undefined], ['scene', 2, 3, '3-1'],
    ['episode', 7, 4, undefined], ['scene', 8, 4, '4-1'],
  ]);
  assert.ok(toc.every(item => blocks.some(block => block.anchorId === item.anchorId && item.lineIndex === block.lineIndex)));
  assert.deepEqual(blocks.map(b => b.kind), [
    'section_heading', 'episode_heading', 'scene_heading', 'cast_line', 'action', 'dialogue',
    'episode_heading', 'scene_heading', 'dialogue',
  ]);
  assert.equal(blocks[5].speaker, '甲');
  assert.equal(blocks[5].stageDirection, '笑');
  assert.equal(blocks[5].dialogue, '走！');
  assert.equal(blocks.at(-1)?.dialogue, '走 A😀');
});

test('常见中文集号、重复标题锚点与非角色字段', () => {
  const doc = '第三集\n第十集\n第二十三集\n第一百零二集\n第03集\n3 - 1场 厅\n3-1 室';
  const { stats, blocks } = analyzeScriptManuscript(doc);
  assert.deepEqual(stats.episodes.map(ep => ep.episodeNumber), [3, 10, 23, 102, 3]);
  assert.equal(new Set(blocks.map(b => b.anchorId)).size, blocks.length);
  const meta = analyzeScriptManuscript('时间：夜\n地点：街\n字数：九百\n说明：旁白\n备注：雨');
  assert.ok(meta.blocks.every(b => b.kind === 'paragraph'));
  assert.equal(meta.stats.episodeCount, 0);
});

test('引用先在提示集场中匹配，容忍空白、标点，保留证据原句', () => {
  const doc = '第二集\n2-1场 门厅\n乙：别走。\n第03集\n3-1场 屋内\n甲：别走。\n3-2　街头\n甲：别， 走！\n乙：等我！';
  assert.equal(locateQuoteAnchor(doc, '别走。', '第3集')?.lineIndex, 5);
  assert.deepEqual(locateQuoteAnchor(doc, '别走。', '3-2'), { anchorId: 'L8', lineIndex: 7, matchedText: '甲：别， 走！' });
  assert.equal(locateQuoteAnchor(doc, '等 我', '3-1')?.lineIndex, 8);
  assert.equal(locateQuoteAnchor(doc, '没找到'), null);
  assert.equal(locateQuoteAnchor(doc, '  '), null);
});

function verifyFlow(flow: ReturnType<typeof buildCanvasFlowFromScript>, count: number) {
  const { nodes, edges, shotCount } = flow;
  assert.equal(shotCount, count);
  assert.equal(new Set(nodes.map(n => JSON.stringify(n.position))).size, nodes.length);
  const ids = new Set(nodes.map(n => n.id));
  assert.equal(ids.size, nodes.length);
  assert.equal(new Set(edges.map(e => e.id)).size, edges.length);
  assert.ok(edges.every(e => ids.has(e.source) && ids.has(e.target) && e.source !== e.target));
  assert.ok(nodes.every(n => n.type === 'taskNode' && Number.isFinite((n.position as { x: number }).x)
    && Number.isFinite((n.position as { y: number }).y)));
  const shots = nodes.filter(n => (n.data as { kind: string }).kind === 'image');
  assert.equal(shots.length, count);
  assert.equal((nodes[0].data as { kind: string }).kind, 'text');
  shots.forEach((shot, i) => assert.ok(edges.some(e => e.source === (i ? shots[i - 1].id : nodes[0].id) && e.target === shot.id)));
  return shots;
}

test('分场拆镜保留动作及相邻对白，匹配的资产仅连接对应镜头', () => {
  const flow = buildCanvasFlowFromScript({
    projectId: 'p', title: '雨', manuscript,
    assets: [
      { id: 'a', category: '人设', name: '甲', description: '穿红衣' },
      { id: 'b', category: '道具', name: '钟', description: '黄铜' },
    ],
  });
  const shots = verifyFlow(flow, 2);
  assert.equal(flow.nodes.length, 4);
  const asset = flow.nodes.find(n => n !== flow.nodes[0] && !shots.includes(n));
  assert.deepEqual(flow.edges.filter(e => e.source === asset?.id).map(e => e.target), [shots[0].id]);
  const first = shots[0].data as { prompt: string; label: string };
  assert.match(first.prompt, /穿红衣/);
  assert.match(first.prompt, /𠮷。/);
  assert.match(first.prompt, /甲：（笑）走！/);
  assert.match(first.label, /镜 #01 · 3-1场 厅/);
  verifyFlow(buildCanvasFlowFromScript({ projectId: 'p', title: '夜', manuscript: '△他起身。\n甲：走。\n△灯灭。' }), 2);
});

test('视频镜头直接生成连续网格并保留景别、动作和台词', () => {
  const shots = Array.from({ length: 7 }, (_, i) => ({
    shotNumber: i + 1, startSec: i, endSec: i + 1, timeRange: `${i}–${i + 1}秒`,
    shotScale: '特写', visualAction: '握拳', dialogue: '别动！', hookOrBeat: '反击', emotionScore: 4,
  }));
  const nodes = verifyFlow(buildCanvasFlowFromScript({ projectId: 'p', title: '夜', shots }), 7);
  const prompt = (nodes[0].data as { prompt: string }).prompt;
  for (const text of ['特写', '握拳', '别动！']) assert.ok(prompt.includes(text));
});

function readParts(data: Buffer) {
  const parts = new Map<string, string>();
  let offset = 0;
  while (data.readUInt32LE(offset) === 0x04034b50) {
    assert.equal(data.readUInt16LE(offset + 8), 8);
    const nameEnd = offset + 30 + data.readUInt16LE(offset + 26);
    const name = data.toString('utf8', offset + 30, nameEnd);
    const start = nameEnd + data.readUInt16LE(offset + 28);
    const end = start + data.readUInt32LE(offset + 18);
    const raw = inflateRawSync(data.subarray(start, end));
    assert.equal(crc32(raw), data.readUInt32LE(offset + 14));
    parts.set(name, raw.toString());
    offset = end;
  }
  return parts;
}

test('原生文档含页面、宋体、段落及页码关系，特殊符号和制表符完整回读', () => {
  const text = manuscript.replaceAll('\r\n', '\n') + '\n甲：\t“门” & <桥> "\'\x01\x0b\x1f\u0000';
  const docx = buildManuscriptDocx({ title: '门&桥', kind: 'script', content: text });
  assert.equal(extractDocxPlainText(docx), text.slice(0, -4));
  const parts = readParts(docx);
  assert.match(parts.get('[Content_Types].xml')!, /wordprocessingml.document.main\+xml/);
  assert.match(parts.get('_rels/.rels')!, /word\/document.xml/);
  assert.match(parts.get('word/_rels/document.xml.rels')!, /footer1.xml/);
  assert.match(parts.get('word/footer1.xml')!, /PAGE/);
  assert.match(parts.get('word/styles.xml')!, /SimSun/);
  const main = parts.get('word/document.xml')!;
  assert.match(main, /w:w="11906" w:h="16838"/);
  assert.match(main, /w:footerReference/);
  assert.match(main, /w:sz w:val="28"/);
  assert.match(main, /&amp; &lt;桥&gt; &quot;&apos;/);
  const outline = buildManuscriptDocx({ title: '大纲', kind: 'outline', content: '# 起因\n\n## 风暴\n雨落。' });
  assert.match(extractDocxPlainText(outline), /起因\n\n.*风暴\n雨落。/);
});

// 单独构造无压缩的最小文档条目，避免导入和导出共享同一个错误。
function storedDocument(xml: string) {
  const body = Buffer.from(xml);
  const path = Buffer.from('word/document.xml');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc32(body), 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(body.length, 22);
  local.writeUInt16LE(path.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  local.copy(central, 6, 4, 30);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + path.length, 12);
  end.writeUInt32LE(local.length + path.length + body.length, 16);
  return Buffer.concat([local, path, body, central, path, end]);
}

test('导入无压缩文档时合并文本片段，保留空段、软回车与数字实体', () => {
  const xml = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + '<w:p><w:r><w:t>甲&#65306;</w:t><w:tab /><w:t>&#x20BB7;</w:t><w:br/><w:t>&amp;lt;</w:t>'
    + '<w:cr/><w:t>乙</w:t></w:r></w:p><w:p/><w:p><w:r><w:t>末段</w:t></w:r></w:p></w:body></w:document>';
  assert.equal(extractDocxPlainText(storedDocument(xml)), '甲：\t𠮷\n&lt;\n乙\n\n末段');
});

test('损坏头部、目录、校验和、超限条目及非法文档统一报错', () => {
  const docx = buildManuscriptDocx({ title: '雨', kind: 'script', content: manuscript });
  const local = Buffer.from(docx);
  local[0] = 0;
  const central = Buffer.from(docx);
  central[central.readUInt32LE(central.length - 6)] = 0;
  const broken = storedDocument('<w:document><w:body/></w:document>');
  broken[50] ^= 1;
  const huge = Buffer.from(broken);
  huge.writeUInt32LE(25 * 1024 * 1024 + 1, huge.readUInt32LE(huge.length - 6) + 24);
  for (const data of [Buffer.from('伪造文档'), docx.subarray(0, -1), local, central, broken, huge, storedDocument('<broken/>')]) {
    assert.throws(() => extractDocxPlainText(data), (error: unknown) => error instanceof AppError
      && error.status === 400 && error.message === '无法解析该 Word 文档，请确认是有效的 .docx 文件');
  }
});

const config = { targetMarket: '墨西哥', scriptLanguage: '简体中文', dialogueLanguage: '西班牙语', promptLanguage: '英语' };

test('各主智能体均能独立生成回执协议，翻译配置与手艺仅在选中时注入', () => {
  const prompts = MAIN_AGENT_CATALOG.map(({ id, defaultTaskType }) =>
    buildSystemPrompt({ mainAgent: id, skillOverlays: [], taskType: defaultTaskType }));
  assert.equal(new Set(prompts).size, 7);
  assert.ok(prompts.every(prompt => prompt.includes('studio-meta') && prompt.includes('suggestions')));
  const translated = buildSystemPrompt({
    mainAgent: 'translate', taskType: 'single_translate', skillOverlays: ['humanize', 'content-compliance'],
    translationConfig: config,
  });
  for (const value of Object.values(config)) assert.ok(translated.includes(value));
  assert.match(translated, /合规/);
  assert.match(translated, /去除机器腔|去[ ]*AI[ ]*味/);
  assert.ok(prompts.every(prompt => !prompt.includes(config.targetMarket)));
});

test('创作胶囊仅采用生效要求、已确认事实与最新末态，保留驳回禁区和转写，不携带缩略图', () => {
  const base = { id: 'r', projectId: 'p', updatedAt: 1 };
  const entry: StoryBibleItem = {
    ...base, category: 'character', name: '阿青', summary: '左利手', details: '总穿红衣', status: 'confirmed',
  };
  const capsule = buildCreativeCapsule({
    requirements: [
      { ...base, active: true, ruleText: '不加玄幻', sourceQuote: '只写现实' },
      { ...base, active: false, ruleText: '停用规则', sourceQuote: '旧要求' },
    ],
    bibleItems: [
      entry, { ...entry, name: '仙尊', status: 'rejected' }, { ...entry, name: '待定人选', status: 'proposed' },
      { ...entry, category: 'timeline', name: '已经出门', updatedAt: 5 },
      { ...entry, category: 'timeline', name: '还在家中', updatedAt: 2 },
    ],
    latestManuscriptSummary: '雨停了。',
    videoShots: [{ shotNumber: 1, startSec: 0, endSec: 2.5, durationSec: 2.5, transcript: '好久不见。', thumbnailDataUrl: '不应进入上下文' }],
  });
  for (const text of ['阿青', '总穿红衣', '不加玄幻', '只写现实', '仙尊', '已经出门', '雨停了。', '好久不见。', '2.5']) {
    assert.ok(capsule.includes(text), text);
  }
  assert.doesNotMatch(capsule, /停用规则|旧要求|待定人选|还在家中|不应进入上下文/);
  assert.match(capsule, /拒绝|禁止/);
});

const suggestion = { label: '深度评分', prompt: '请逐项评分并引用原句。', taskType: 'deep_scoring', creditCost: 5 };

test('流式回执任意分片不泄露标记和字段，尾部回执按真实任务重新计算积分', () => {
  for (const fence of ['```studio-meta', '```  studio-meta  ', '``` studio - suggestions']) {
    const body = '△灯灭。';
    const raw = body + '\r\n  ' + fence + '\n' + JSON.stringify({ suggestions: [suggestion] }) + '\n ```   ';
    for (let i = body.length; i <= raw.length; i++) {
      assert.equal(stripStreamingMetaBlock(raw.slice(0, i)).trimEnd(), body);
    }
    const result = parseAssistantTurnOutput(raw);
    assert.equal(result.cleanText, body);
    assert.deepEqual(result.suggestions, [{ ...suggestion, creditCost: 15 }]);
  }
  const sample = '引文\n```json\n{"例子":1}\n```\n正文';
  assert.equal(stripStreamingMetaBlock(sample), sample);
  assert.equal(parseAssistantTurnOutput(sample).cleanText, sample);
});

test('缺少回执、截断或错型数据都保住正文，建议卡无英文参数', () => {
  for (const tail of ['', '```studio-meta\n{"saveDocument":', '```studio-meta\n{损坏}\n```',
    '```studio-suggestions[null,{"label":"taskType","prompt":"请用deep_scoring","taskType":"other"}]```',
    '```studio-meta{"suggestions":[null],"bibleProposals":{},"teardownReport":true}```']) {
    const result = parseAssistantTurnOutput('第一集\n△门开。\n' + tail);
    assert.equal(result.cleanText, '第一集\n△门开。');
    assert.equal(result.suggestions.length, 2);
    for (const card of result.suggestions) {
      assert.equal(card.creditCost, 5);
      assert.doesNotMatch(card.label + card.prompt, /[a-zA-Z_]/);
    }
  }
  const cards = parseAssistantTurnOutput('```studio-suggestions' + JSON.stringify([
    { ...suggestion, label: '执行deep_scoring', prompt: 'taskType' }, ...Array(5).fill(suggestion),
  ]) + '```').suggestions;
  assert.equal(cards.length, 4);
  assert.ok(cards.every(card => !/[a-z_]/i.test(card.label + card.prompt)));
});

test('回执保留结构化报告与有效提案，严格校验五维评分并过滤非法类别和错误的数组成员', () => {
  const proposal = { category: 'character', name: '阿青', summary: '医生', details: '擅长外科', sourceEpisode: '第03集' };
  const timeline = { name: '雨夜', summary: '灯灭', details: '门已打开' };
  const asset = { name: '灯', assetCategory: '道具', visualAppearance: '玻璃罩', consistencyAnchor: '裂纹', sourceRef: '3-1' };
  const shot = { shotNumber: 1, startSec: 0, endSec: 1, timeRange: '0–1秒', shotScale: '近景', visualAction: '关门',
    dialogue: '快走', hookOrBeat: '危机', emotionScore: 3 };
  const fiveDimensions = [
    { dimension: '开篇钩子', score: 4, maxScore: 5, anchorSummary: '有悬念', episodeScene: '3-1', quote: '快走', issue: '未见追兵', fixSuggestion: '加脚步声', matchedAnchorId: null },
    { dimension: '人物动机弧光', score: 3, maxScore: 5, anchorSummary: '动机清晰', episodeScene: '3-1', quote: '快走', issue: '背景偏弱', fixSuggestion: '补一句前史', matchedAnchorId: null },
    { dimension: '冲突升级密度', score: 4, maxScore: 5, anchorSummary: '压迫递进', episodeScene: '3-1', quote: '快走', issue: '可更快', fixSuggestion: '删寒暄', matchedAnchorId: null },
    { dimension: '台词潜台词质感', score: 3, maxScore: 5, anchorSummary: '自然口语', episodeScene: '3-1', quote: '快走', issue: '略直白', fixSuggestion: '改动作暗示', matchedAnchorId: null },
    { dimension: '集尾付费悬念卡点', score: 5, maxScore: 5, anchorSummary: '生死悬念', episodeScene: '3-1', quote: '快走', issue: '无', fixSuggestion: '保持', matchedAnchorId: null },
  ];
  const line = { anchorId: 'L8', sourceText: '快走', localizedText: '¡Corre!', lipSyncHint: '短促' };
  const meta = {
    saveDocument: { title: '雨夜', kind: 'script' }, bibleProposals: [null, proposal, { ...proposal, category: '无效' }],
    timelineUpdate: timeline, visualAssets: [asset, false],
    teardownReport: { hookType: '危机', goldenThreeSecReview: '迫近', avgShotDurationSec: 1, payoffCliffhanger: '门外有人',
      reusableSkeleton: '抛出危机', shots: [shot, null] },
    scoringReport: { overallScore: 99, verdict: '修改后可用', logline: '逃亡', summary: '缺少动因', dimensions: [null, ...fiveDimensions] },
    translationReport: { config, lines: [line, null], glossary: [], culturalNotes: ['保留称呼', false] },
  };
  const result = parseAssistantTurnOutput('正文\n```studio-meta\n' + JSON.stringify(meta) + '\n```');
  assert.deepEqual(result.saveDocument, meta.saveDocument);
  assert.deepEqual(result.bibleProposals, [proposal]);
  assert.deepEqual(result.timelineUpdate, timeline);
  assert.deepEqual(result.visualAssets, [asset]);
  assert.deepEqual(result.teardownReport, { ...meta.teardownReport, shots: [shot] });
  // 五项合计 (4+3+4+3+5)*4 = 76，覆盖模型虚报的 99
  assert.deepEqual(result.scoringReport, { ...meta.scoringReport, overallScore: 76, dimensions: fiveDimensions });
  assert.deepEqual(result.translationReport, { ...meta.translationReport, lines: [line], culturalNotes: ['保留称呼'] });

  // 不足五个唯一维度时必须拒绝残缺评分报告
  const incomplete = parseAssistantTurnOutput(
    '正文\n```studio-meta\n' +
      JSON.stringify({ scoringReport: { overallScore: 96, verdict: '推荐推进', logline: '残缺', summary: '仅一维', dimensions: [fiveDimensions[0]] } }) +
      '\n```',
  );
  assert.equal(incomplete.scoringReport, null);
});

test('四类专项任务与主创任务分组，默认任务计费有效', () => {
  const specialists = MAIN_AGENT_CATALOG.filter(agent => agent.isSpecialist);
  assert.deepEqual(specialists.map(agent => agent.id).sort(), ['novel-1-2', 'scoring', 'teardown', 'translate']);
  for (const agent of MAIN_AGENT_CATALOG) assert.ok([5, 15].includes(resolveScriptTaskCreditCost(agent.defaultTaskType)));
});

test('混合有无场头的分集稿不会丢掉独立动作和对白', () => {
  const flow = buildCanvasFlowFromScript({
    projectId: 'p', title: '门', manuscript: '第一集\n1-1场 前厅\n△门开了。\n第二集\n△他奔向窗台。\n甲：小心！',
  });
  const shots = verifyFlow(flow, 2);
  assert.match((shots[1].data as { prompt: string }).prompt, /他奔向窗台。[\s\S]*小心！/);
});

test('回执中的稿件可含代码围栏，早先的示例不会遮住末尾回执', () => {
  const example = '正文\n```studio-meta\n{}\n```\n示例结束';
  const saveDocument = { title: '分析', kind: 'analysis', content: '保留```和```studio-meta {} ```的原样写法' };
  const receipt = '\n``` studio-meta ' + JSON.stringify({ saveDocument }) + ' ```';
  for (const body of ['正文', example]) {
    const result = parseAssistantTurnOutput(body + receipt);
    assert.equal(result.cleanText, body);
    assert.deepEqual(result.saveDocument, saveDocument);
  }
  assert.equal(parseAssistantTurnOutput(example).cleanText, example);
  assert.equal(parseAssistantTurnOutput('正文\n```studio-meta```').cleanText, '正文');
  assert.equal(stripStreamingMetaBlock('正文\n```studio-meta```'), '正文');
});

test('拒绝正文中不合法的控制符和多个正文根元素', () => {
  for (const xml of ['<w:document><w:body><w:p><w:t>甲\x00</w:t></w:p></w:body></w:document>',
    '<w:document><w:body/><w:body/></w:document>', '<w:document/><w:document><w:body/></w:document>']) {
    assert.throws(() => extractDocxPlainText(storedDocument(xml)), AppError);
  }
});

test('分场正文套用独立段落样式，已有空行时避免再叠加一行间距', () => {
  const docx = buildManuscriptDocx({
    title: '夜', kind: 'script', content: '第03集\n3-1场  接待室  夜  内\n人物：甲\n△灯灭。\n\n甲：走。',
  });
  const xml = readParts(docx).get('word/document.xml')!;
  const paragraphs = xml.match(/<w:p>[\s\S]*?<\/w:p>/g)!;
  assert.equal(paragraphs.length, 6);
  assert.match(paragraphs[0], /w:jc w:val="center"[\s\S]*<w:b\/>[\s\S]*w:sz w:val="28"/);
  for (const index of [1, 2]) {
    assert.match(paragraphs[index], /w:jc w:val="left"[\s\S]*<w:b\/>[\s\S]*w:sz w:val="24"/);
  }
  assert.match(paragraphs[3], /w:after="0"[\s\S]*△灯灭。/);
  assert.match(paragraphs[5], /w:after="240"[\s\S]*甲：走。/);
});

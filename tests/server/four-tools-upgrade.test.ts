import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RgbaThumbnailFrame, SpeechVadSegment } from '../../shared/four-tools-types.ts';
import {
  alignSubtitlesAndVadToShots, analyzeMonoPcmVadAndSpeakers, buildTeardownSrt,
  detectVideoScenesPyStyle, parseSubtitleText,
} from '../../shared/video-audio-teardown-core.ts';
import {
  analyzeDramaticHealth, buildTranslatedSrt, evaluateTranslationLineFit,
  extractCandidateGlossaryTerms, formatDramaticHealthForPrompt, planNovelAdaptationBatches,
  resolveGenreRubricPrompt,
} from '../../shared/four-tools-intelligence.ts';

function frames(values: (number | [number, number, number])[]): RgbaThumbnailFrame[] {
  return values.map((value, i) => {
    const rgba = new Uint8ClampedArray(4 * 4 * 4);
    const rgb = typeof value === 'number' ? [value, value, value] : value;
    for (let j = 0; j < rgba.length; j += 4) rgba.set([...rgb, 255], j);
    return { timeSec: i / 2, width: 4, height: 4, rgba };
  });
}

test('等亮度换色仍能硬切，首镜不计入切镜数，时间轴连续', () => {
  const { shots, hardCutCount, samplingMode } = detectVideoScenesPyStyle(
    frames([[200, 0, 0], [200, 0, 0], [0, 102, 0], [0, 102, 0], [0, 102, 0]]), 2.5,
  );
  assert.equal(samplingMode, 'scene_cut');
  assert.equal(hardCutCount, 1);
  assert.deepEqual(shots.map(s => [s.shotNumber, s.startSec, s.endSec, s.durationSec]), [[1, 0, 1, 1], [2, 1, 2.5, 1.5]]);
  assert.equal(shots[1].transitionType, 'hard_cut');
  assert.ok(shots[1].hsvScore >= 21 && shots[1].hsvScore <= 100);
  assert.ok(shots.every(s => s.startSec < s.captureSec && s.captureSec < s.endSec));
});

test('低于常规阈值的夜景硬切依赖局部比值，平缓变化不会连切', () => {
  const dark = frames([19, 20, 19, 20, 38, 39, 38, 39]);
  const result = detectVideoScenesPyStyle(dark, 4);
  assert.equal(result.hardCutCount, 1);
  assert.equal(result.shots[1].startSec, 2);
  assert.ok(result.shots[1].hsvScore >= 11 && result.shots[1].hsvScore < 21);
  assert.equal(detectVideoScenesPyStyle(dark, 4, { adaptiveRatio: 100 }).hardCutCount, 0);
});

test('渐暗到黑场再渐亮只在恢复时记一次渐变，缩略图避开黑帧', () => {
  const result = detectVideoScenesPyStyle(frames([150, 150, 95, 42, 7, 0, 19, 35, 120, 120, 120]), 5.5);
  assert.equal(result.hardCutCount, 0);
  assert.equal(result.fadeCount, 1);
  assert.deepEqual(result.shots.map(s => s.startSec), [0, 3.5]);
  assert.equal(result.shots[1].transitionType, 'fade');
  assert.ok(result.shots[0].captureSec < 2 && result.shots[1].captureSec >= 4);
});

test('单帧白闪和回落都不切，仍保留随后真实切点', () => {
  const result = detectVideoScenesPyStyle(frames([60, 60, 255, 60, 60, 200, 200, 200]), 4);
  assert.deepEqual(result.shots.map(s => s.startSec), [0, 2.5]);
  assert.notEqual(result.shots[0].captureSec, 1);
});

test('静态长镜均匀回退，镜数与最短间隔同时生效', () => {
  const still = frames(Array(16).fill(90));
  const result = detectVideoScenesPyStyle(still, 8);
  assert.equal(result.samplingMode, 'uniform_fallback');
  assert.equal(result.hardCutCount + result.fadeCount, 0);
  assert.deepEqual(result.shots.map(s => s.startSec), [0, 2, 4, 6]);
  assert.ok(result.shots.every(s => s.transitionType === 'uniform'));
  assert.equal(detectVideoScenesPyStyle(still, 8, { maxShots: 2 }).shots.length, 2);
  const rapid = detectVideoScenesPyStyle(frames([30, 30, 220, 220, 30, 30, 220, 220, 30, 30]), 5,
    { minShotGapSec: 1.5, maxShots: 2 });
  assert.equal(rapid.shots.length, 2);
  assert.ok(rapid.shots.every(s => s.durationSec >= 1.5));
});

const rate = 12000;
function audio(...parts: [number, number][]) {
  const samples = new Float32Array(parts.reduce((sum, [, seconds]) => sum + Math.round(seconds * rate), 0));
  let pos = 0;
  for (const [hz, seconds] of parts) {
    for (let i = 0; i < Math.round(seconds * rate); i++) samples[pos++] = 0.3 * Math.sin(2 * Math.PI * hz * i / rate);
  }
  return samples;
}

test('静音、瞬时杂音和高频噪声不产生说话人', () => {
  for (const samples of [new Float32Array(rate), audio([0, 0.4], [180, 0.08], [0, 0.6]), audio([5000, 1])]) {
    assert.deepEqual(analyzeMonoPcmVadAndSpeakers(samples, rate),
      { hasAudibleSpeech: false, speakerCount: 0, speechRatio: 0, segments: [] });
  }
});

test('低频与高频模拟语音分成两段，按首次出现分配声线', () => {
  const samples = audio([125, 1], [0, 0.5], [230, 1]);
  const result = analyzeMonoPcmVadAndSpeakers(samples, rate);
  assert.equal(result.hasAudibleSpeech, true);
  assert.equal(result.speakerCount, 2);
  assert.deepEqual(result.segments.map(s => s.speakerTag), ['说话人 A', '说话人 B']);
  const [a, b] = result.segments;
  assert.ok(Math.abs(a.pitchHz - 125) < 3 && Math.abs(b.pitchHz - 230) < 4);
  assert.ok(Math.abs(a.endSec - 1) <= 0.03 && Math.abs(b.startSec - 1.5) <= 0.03);
  assert.ok(Math.abs(result.speechRatio - 0.8) < 0.03);
  assert.deepEqual(analyzeMonoPcmVadAndSpeakers(samples, rate), result);
  assert.equal(analyzeMonoPcmVadAndSpeakers(samples, rate, { maxSpeakers: 1 }).speakerCount, 1);
});

test('句内短停顿合并，同一声线小幅变调不新增说话人', () => {
  const samples = audio([125, 0.65], [0, 0.14], [125, 0.6], [0, 0.4], [132, 1.4]);
  const result = analyzeMonoPcmVadAndSpeakers(samples, rate);
  assert.deepEqual(result.segments.map(s => s.speakerTag), ['说话人 A', '说话人 A']);
  assert.equal(analyzeMonoPcmVadAndSpeakers(samples, rate, { mergeGapSec: 0.05 }).segments.length, 3);
});

test('字幕识别字节序标记、换行、说话人、网页标签与时间轴参数', () => {
  const srt = '\uFEFF1\r\n00:00:01,025 --> 00:00:02,130\r\n<i>林默：</i>开门！\r\n\r\n2\r\n00:00:04,000 --> 00:00:03,000\r\n无效';
  assert.deepEqual(parseSubtitleText(srt), [{ index: 1, startSec: 1.025, endSec: 2.13, speaker: '林默', text: '开门！' }]);
  const vtt = 'WEBVTT\n\n场景甲\n01:01.200 --> 01:02.500 align:start\n[周宁] <b>稍等。</b>\n\n01:03.000 --> 01:04.000\n<v 林默>快！</v>';
  assert.deepEqual(parseSubtitleText(vtt).map(c => [c.startSec, c.endSec, c.speaker, c.text]),
    [[61.2, 62.5, '周宁', '稍等。'], [63, 64, '林默', '快！']]);
});

const shots = Array.from({ length: 4 }, (_, i) => ({ shotNumber: i + 1, startSec: i * 2, endSec: i * 2 + 2 }));
function voice(startSec: number, endSec: number, speakerTag: string): SpeechVadSegment {
  return { segmentIndex: 1, startSec, endSec, durationSec: endSec - startSec, speakerTag, pitchHz: 120, energyRms: 0.1 };
}

test('短跨镜台词只落最大重叠镜，字幕优先，转写匹配同一时段的声线', () => {
  const result = alignSubtitlesAndVadToShots(shots, {
    subtitles: [{ index: 1, startSec: 0.7, endSec: 2.1, text: '开门！', speaker: '林默' }],
    asrSegments: [{ startSec: 1, endSec: 1.5, text: '忽略' }, { startSec: 3.3, endSec: 4.1, text: '稍等。' }],
    vadSegments: [voice(2, 3.2, '说话人 A'), voice(3.3, 4, '说话人 B'), voice(4.5, 5.5, '说话人 A')],
  });
  assert.deepEqual(result.map(s => s.source), ['subtitle', 'vad_asr', 'vad_only', 'empty']);
  assert.deepEqual(result.map(s => s.speakerHint), ['林默', '说话人 B', '说话人 A', undefined]);
  assert.deepEqual(result.slice(0, 2).map(s => s.transcript), ['开门！', '稍等。']);
  assert.equal(result[3].transcript, '');
});

test('长跨镜台词两侧均达到 0.45 秒才保留两份', () => {
  const result = alignSubtitlesAndVadToShots(shots, {
    asrSegments: [{ startSec: 1.55, endSec: 2.45, text: '回头！' }, { startSec: 5.6, endSec: 7.2, text: '快走！' }],
  });
  assert.deepEqual(result.map(s => s.transcript), ['回头！', '回头！', '', '快走！']);
});

test('拉片字幕跳过无对白与待转写镜头，顺排编号并正确向分钟进位', () => {
  const input = [
    { ...shots[0], dialogue: '（无对白）', shotScale: '全景', hookOrBeat: '相遇' },
    { ...shots[1], dialogue: '走！', speakerHint: '林默' },
    { ...shots[2], dialogue: '检出人声（说话人 A），待转写' },
    { shotNumber: 4, startSec: 59.9999, endSec: 3600.004, dialogue: '来了。' },
  ];
  const srt = buildTeardownSrt(input);
  assert.match(srt, /^1\n00:00:02,000 --> 00:00:04,000\n林默：走！\n\n2\n00:01:00,000 --> 01:00:00,004\n来了。/u);
  assert.doesNotMatch(srt, /待转写|无对白/u);
  assert.match(buildTeardownSrt(input, 'with_shot_notes'), /全景.*相遇/u);
});

test('六个赛道各自说明付费动因、劝退点和五维核查重点', () => {
  const tracks = ['auto', 'female_romance', 'male_counterattack', 'suspense_mystery', 'urban_family', 'overseas_vertical'] as const;
  const prompts = tracks.map(resolveGenreRubricPrompt);
  assert.equal(new Set(prompts).size, 6);
  for (const prompt of prompts) {
    assert.match(prompt, /劝退|毒点/u);
    for (const dimension of ['开篇钩子', '冲突密度', '人设弧光', '台词潜台词质感', '付费卡点设计']) {
      assert.ok(prompt.includes(dimension));
    }
  }
});

test('剧本体检保留原稿行号与集场号，区分动作、舞台提示和台词', () => {
  const content = [
    '第1集', '1-2场 门厅 夜 内', '人物：林默、顾清', '', '△ 林默眼神中闪过一丝惊讶，深吸一口气。',
    '林默：（低声）' + '等'.repeat(51) + '！', '顾清：好。', '林默：走。', '顾清：慢。', '林默：来。', '顾清：行。',
    '1-3场 街 日 外', '△ 顾清嘴角勾起一抹微笑。', '林默：好。',
  ].join('\r\n');
  const metrics = analyzeDramaticHealth(content);
  assert.equal(metrics.totalDialogues, 7);
  assert.equal(metrics.totalActions, 2);
  assert.equal(metrics.maxDialogueChars, 51);
  // 57 个对白汉字、2 个动作和 1 次场切，约 19 秒。
  assert.equal(metrics.estimatedDurationSec, 19);
  assert.deepEqual(metrics.slopHits.map(h => [h.phrase, h.lineIndex, h.anchorId, h.episodeScene]), [
    ['眼神中闪过一丝', 4, 'L5', '第1集·1-2场'], ['深吸一口气', 4, 'L5', '第1集·1-2场'],
    ['嘴角勾起一抹', 12, 'L13', '第1集·1-3场'],
  ]);
  assert.ok(metrics.slopHits[0].snippet.includes('惊讶'));
  assert.deepEqual(metrics.pacingAlerts.map(a => a.kind), ['long_dialogue', 'missing_action_run', 'weak_episode_ending']);
  assert.equal(metrics.pacingAlerts[0].anchorId, 'L6');
  assert.ok(Number.isInteger(metrics.healthScore100) && metrics.healthScore100 > 0 && metrics.healthScore100 < 100);
  const summary = formatDramaticHealthForPrompt(metrics);
  assert.match(summary, /眼神中闪过一丝/u);
  assert.match(summary, /19\s*秒/u);
  assert.equal(analyzeDramaticHealth(' \n ').healthScore100, 0);
});

test('干聊不跨场累加，逐集只用末两个有效块判断悬念', () => {
  const result = analyzeDramaticHealth([
    '第1集', '1-1场 门外', '甲：' + '我'.repeat(50), '乙：来。', '甲：坐。', '1-2场 门内', '甲：看。', '乙：好。',
    '第2集', '2-1场 楼梯', '甲：谁在那儿？', '△ 灯灭了。', '第3集', '△ 枪声响起。', '乙：嘘。',
  ].join('\n'));
  assert.deepEqual(result.pacingAlerts.map(a => [a.kind, a.anchorId]), [['weak_episode_ending', 'L8']]);
  assert.equal(analyzeDramaticHealth('\n\n空气仿佛凝固。').slopHits[0].episodeScene, '第3行');
});

test('章节按原顺序装批，已分章的超长单章独占一批', () => {
  const content = [3000, 3000, 14000, 1000].map((n, i) => '第' + (i + 1) + '章\n' + '雨'.repeat(n)).join('\n');
  const result = planNovelAdaptationBatches(content);
  assert.equal(result.isAutoSegmented, false);
  assert.deepEqual(result.batches.map(b => [b.batchIndex, b.startChapter, b.endChapter, b.totalChars, b.suggestedEpisodes]),
    [[1, 1, 2, 6008, 2], [2, 3, 3, 14004, 5], [3, 4, 4, 1004, 1]]);
  assert.match(result.batches[0].titleRange, /第1章.*第2章/u);
});

test('无章号长文优先按段切分，原文、行号、字符偏移均可回查', () => {
  const source = Array.from({ length: 30 }, (_, i) => String(i).padStart(2, '0') + '夜'.repeat(497) + '。').join('\r\n\r\n');
  const { chapters, batches, isAutoSegmented } = planNovelAdaptationBatches(source, '雨巷');
  assert.equal(isAutoSegmented, true);
  assert.ok(chapters.length >= 3 && batches.length >= 2);
  assert.ok(batches.every(b => b.totalChars <= 12000 && b.suggestedEpisodes >= 1));
  assert.equal(chapters.map(ch => ch.content).join(''), source);
  for (const ch of chapters) {
    assert.equal(ch.title, '第 ' + ch.chapter + ' 段');
    assert.equal(ch.content, source.slice(ch.startOffset, ch.endOffset));
    assert.equal(ch.startLine, source.slice(0, ch.startOffset).split('\n').length);
    assert.ok(ch.content.trimEnd().endsWith('。'));
  }
});

test('单段长文只在句末切分，不拆开超限长句', () => {
  const sentence = '山'.repeat(999) + '。';
  const result = planNovelAdaptationBatches(sentence.repeat(10), '山城');
  assert.equal(result.isAutoSegmented, true);
  assert.ok(result.chapters.every(ch => ch.content.endsWith('。') && ch.length % 1000 === 0));
  const small = planNovelAdaptationBatches(sentence.repeat(4), '山城', 1500);
  assert.equal(small.batches.length, 4);
  assert.equal(planNovelAdaptationBatches(sentence, '山城', 900).chapters.length, 1);
});

test('译前术语区分人物、称谓和书名，排除泛称并遵守条数上限', () => {
  const content = [
    '人物：林默（男主）、顾清、众人、女主', '林默：顾总，找周医生。', '顾清：顾总，等周医生来了再说。',
    '旁白：《雾城》出自沈南之手。', '画外音：谁看过《雾城》？', '沈南：我。', '沈南：还有谁？',
  ].join('\n');
  const terms = extractCandidateGlossaryTerms(content);
  assert.ok(terms.every(t => t.targetTerm === ''));
  assert.deepEqual(Object.fromEntries(terms.map(t => [t.sourceTerm, t.category])), {
    林默: '人名', 顾清: '人名', 沈南: '人名', 顾总: '称谓', 周医生: '称谓', 雾城: '专有名词',
  });
  assert.equal(extractCandidateGlossaryTerms(content, 2).length, 2);
});

test('翻译长度按语种计量，匹配、偏长、超长按显式时长分级', () => {
  assert.equal(evaluateTranslationLineFit('走吧', 'Go.', '英语').status, 'fit');
  const long = evaluateTranslationLineFit('走', 'I would like to invite you to go home with me right now.', '英语', 1);
  assert.equal(long.status, 'overlong');
  assert.ok(long.ratio > 1.38 && long.maxRecommendedChars > 0);
  const jp = evaluateTranslationLineFit('等等', '待'.repeat(15), '日语', 2);
  assert.equal(jp.ratio, 1.25);
  assert.equal(jp.status, 'slightly_long');
  for (const language of ['西班牙语', '葡萄牙语', '印尼语', '阿拉伯语', '韩语', '泰语']) {
    assert.equal(evaluateTranslationLineFit('等等', '等'.repeat(40), language, 1).status, 'overlong');
  }
});

test('翻译字幕复用原时间轴、支持子集对应及上译下原，失配时按句连排', () => {
  const lines = [{ sourceText: '别走！', localizedText: 'Stay!' }, { sourceText: '等等', localizedText: 'Wait.' }];
  const cues = parseSubtitleText('1\n00:00:05,000 --> 00:00:06,100\n别走！\n\n2\n00:00:08,200 --> 00:00:09,000\n等等');
  const single = buildTranslatedSrt(lines, { cues });
  assert.match(single, /^1\n00:00:05,000 --> 00:00:06,100\nStay!\n\n2\n00:00:08,200 --> 00:00:09,000\nWait\./u);
  assert.doesNotMatch(single, /别走/u);
  const dual = buildTranslatedSrt(lines.slice(1), { bilingual: true, cues });
  assert.match(dual, /^1\n00:00:08,200 --> 00:00:09,000\nWait\.\n等等/u);
  const automatic = parseSubtitleText(buildTranslatedSrt(lines, { cues: cues.slice(0, 1) }));
  assert.equal(automatic.length, 2);
  assert.equal(automatic[0].startSec, 0);
  assert.equal(automatic[0].endSec, automatic[1].startSec);
  assert.ok(automatic[1].endSec > automatic[1].startSec);
});

test('语音窗重叠部分不计入实际发声时长或吞掉停顿', () => {
  const short = audio([0, 0.5], [125, 0.3], [0, 0.5]);
  assert.equal(analyzeMonoPcmVadAndSpeakers(short, rate).segments.length, 0);
  const exact = audio([0, 0.5], [125, 0.32], [0, 0.5]);
  assert.equal(analyzeMonoPcmVadAndSpeakers(exact, rate).segments.length, 1);
  const pause = audio([125, 0.5], [0, 0.3], [230, 0.5]);
  assert.equal(analyzeMonoPcmVadAndSpeakers(pause, rate).segments.length, 2);
});

test('未恢复至亮场的夜景仍可识别硬切，单个亮帧后的黑场不作缩略图', () => {
  const dark = detectVideoScenesPyStyle(frames([8, 8, 8, 25, 25, 25]), 3);
  assert.equal(dark.hardCutCount, 1);
  assert.equal(dark.fadeCount, 0);
  const fade = detectVideoScenesPyStyle(frames([160, 0, 0, 0, 90, 90, 90]), 3.5);
  assert.ok(fade.shots[0].captureSec < 0.5);
});

test('无效符号、片尾排版不参与体检或挤掉有效卡点', () => {
  assert.equal(analyzeDramaticHealth('第1集\n△\n……').healthScore100, 0);
  const ending = analyzeDramaticHealth('第1集\n甲：谁在外面？\n△ 灯灭了。\n（本集完）');
  assert.deepEqual(ending.pacingAlerts, []);
});

test('术语能提取少见姓氏、复姓和机构，单次对白称谓不会重复计频', () => {
  const text = '司医生：我总觉得很少见你。\n甲：殷少和上官总在云海集团。\n乙：我总觉得很少见殷少，上官总去了云海集团。';
  assert.deepEqual(extractCandidateGlossaryTerms(text).map(t => t.sourceTerm).sort(), ['殷少', '上官总', '云海集团'].sort());
});

test('长文前导空白和超长句不会生成空白批次', () => {
  const source = '\n'.repeat(100) + '雨'.repeat(6000) + '。\n' + '风'.repeat(6000) + '。';
  const { chapters } = planNovelAdaptationBatches(source);
  assert.equal(chapters.length, 2);
  assert.equal(chapters.map(c => c.content).join(''), source);
  assert.ok(chapters.every(c => c.content.trim()));
});

test('片尾持续渐暗到黑场不把亮度斜坡当作多个硬切', () => {
  const result = detectVideoScenesPyStyle(frames([140, 140, 90, 60, 30, 15, 0, 0, 0]), 4.5);
  assert.equal(result.hardCutCount, 0);
  assert.equal(result.fadeCount, 0);
  assert.equal(result.samplingMode, 'uniform_fallback');
});

test('横跨三个镜头的长字幕只落重叠最多的一镜', () => {
  const result = alignSubtitlesAndVadToShots(shots, {
    subtitles: [{ index: 1, startSec: 0.7, endSec: 5.5, text: '这一句横跨三镜。' }],
  });
  assert.deepEqual(result.map(s => s.source), ['empty', 'subtitle', 'empty', 'empty']);
});

test('口型比值在 1.18 和 1.38 两处临界点归入较短一档', () => {
  const fit = (chars: number) => evaluateTranslationLineFit('请说', '说'.repeat(chars), '韩语', 10);
  assert.equal(fit(59).status, 'fit');
  assert.equal(fit(60).status, 'slightly_long');
  assert.equal(fit(69).status, 'slightly_long');
  assert.equal(fit(70).status, 'overlong');
});

test('四大工具 HTTP 全链路接线：配对字幕与声纹拉片、赛道量表与剧本体检挂载、无章号长网文分段读取、强制锁定译名注入', async () => {
  const { createAppServer } = await import('../../server/app.ts');
  let lastRequestBody = '';

  const mockFetch: typeof fetch = async (_url, init) => {
    lastRequestBody = typeof init?.body === 'string' ? init.body : '';
    let metaJson = '';
    if (lastRequestBody.includes('剧本与视频拉片')) {
      metaJson = JSON.stringify({
        saveDocument: { title: '拉片结果', kind: 'teardown' },
        teardownReport: {
          hookType: '身份错位',
          goldenThreeSecReview: '首镜监控异常抓人',
          avgShotDurationSec: 2.0,
          payoffCliffhanger: '门锁转动',
          reusableSkeleton: '监控异象→隔门警告→屋内危机',
          shots: [
            {
              shotNumber: 1,
              timeRange: '0–2秒',
              startSec: 0,
              endSec: 2,
              shotScale: '近景',
              visualAction: '林默盯监控',
              dialogue: '别开门！',
              hookOrBeat: '开场钩子',
              emotionScore: 4,
            },
            {
              shotNumber: 2,
              timeRange: '2–4秒',
              startSec: 2,
              endSec: 4,
              shotScale: '特写',
              visualAction: '门把震动',
              dialogue: '你到底是谁？',
              hookOrBeat: '危机升级',
              emotionScore: 5,
            },
          ],
        },
        suggestions: [{ label: '平替二创', prompt: '按此骨架写新剧。', taskType: 'chat', recommended: true }],
      });
    } else if (lastRequestBody.includes('剧本评分')) {
      metaJson = JSON.stringify({
        saveDocument: { title: '五维评分', kind: 'scoring' },
        scoringReport: {
          overallScore: 84,
          verdict: '推荐推进',
          detectedGenre: '悬疑惊悚',
          logline: '雨夜镜像来客警告屋内第三人',
          summary: '钩子强，需删机器套话',
          dimensions: [
            { dimension: '开篇钩子', score: 5, maxScore: 5, anchorSummary: '首镜强悬念', episodeScene: '第1集·1-1场', quote: '别开门', issue: '无', fixSuggestion: '保持' },
            { dimension: '冲突密度', score: 4, maxScore: 5, anchorSummary: '双重威胁', episodeScene: '第1集·1-1场', quote: '眼神中闪过一丝', issue: '套话抽象', fixSuggestion: '改为手指猛扣门链' },
            { dimension: '人设弧光', score: 4, maxScore: 5, anchorSummary: '主角果断', episodeScene: '第1集·1-1场', quote: '你到底是谁', issue: '反问常规', fixSuggestion: '边退向玄关抽屉边反问' },
            { dimension: '台词潜台词质感', score: 4, maxScore: 5, anchorSummary: '短促紧张', episodeScene: '第1集·1-1场', quote: '别开门', issue: '可压低声线', fixSuggestion: '加呼吸停顿' },
            { dimension: '付费卡点设计', score: 4, maxScore: 5, anchorSummary: '悬念紧扣', episodeScene: '第1集·1-1场', quote: '你到底是谁', issue: '可补衣柜声', fixSuggestion: '补衣柜门微开画面' },
          ],
        },
        suggestions: [{ label: '定向改写', prompt: '按建议改写第1集。', taskType: 'polish', recommended: true }],
      });
    } else if (lastRequestBody.includes('剧本翻译')) {
      metaJson = JSON.stringify({
        saveDocument: { title: '英语译本', kind: 'translation', content: 'Liam: Do not open the door!' },
        translationReport: {
          config: { targetMarket: '北美', scriptLanguage: '简体中文', dialogueLanguage: '英语', promptLanguage: '英语' },
          glossary: [{ sourceTerm: '林默', targetTerm: 'Liam', category: '人名', note: '用户锁定男主译名' }],
          lines: [
            {
              anchorId: 'L1',
              speaker: 'Liam',
              sourceText: '别开门！',
              literalDraft: 'Do not open the door!',
              localizedText: "Don't touch that lock!",
              lipSyncHint: '短促有力',
            },
          ],
          culturalNotes: ['将直白劝阻改为北美悬疑片口语短句'],
        },
        suggestions: [{ label: '继续译下集', prompt: '继续翻译第2集。', taskType: 'single_translate', recommended: true }],
      });
    } else {
      metaJson = JSON.stringify({
        saveDocument: {
          title: '第2段改编剧本',
          kind: 'script',
          content: '第1集\n1-1场 书房 夜 内\n人物：林默\n△ 林默推开暗门。\n林默：果然在这。',
        },
        visualAssets: [
          {
            name: '林默',
            assetCategory: '人设',
            visualAppearance: '30岁清瘦青年，深灰风衣',
            consistencyAnchor: '深灰风衣与银框眼镜',
            sourceRef: '第2段',
          },
        ],
        suggestions: [{ label: '续写下集', prompt: '继续改编下一段。', taskType: 'chat', recommended: true }],
      });
    }

    const sse =
      `data: ${JSON.stringify({ choices: [{ delta: { content: `已完成处理\n\n\`\`\`studio-meta\n${metaJson}\n\`\`\`` }, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
      `data: [DONE]\n\n`;
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const server = createAppServer({ dbPath: ':memory:', upstreamFetch: mockFetch });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const reg = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ phone: '13800138999', password: 'Password123!', nickname: '测试编剧', agreedTerms: true }),
    });
    const cookie = reg.headers.get('set-cookie')?.split(';')[0] ?? '';
    const headers = { 'Content-Type': 'application/json', Origin: base, Cookie: cookie };

    const provRes = await fetch(`${base}/api/tapcanvas/admin/providers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'MockLLM', protocol: 'openai', baseUrl: 'https://mock.example.com/v1', apiKey: 'sk-1', enabled: true }),
    });
    const prov = (await provRes.json()) as { id: string };
    await fetch(`${base}/api/tapcanvas/admin/models`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        providerId: prov.id,
        modelName: 'mock-gpt',
        requestModelKey: 'mock-gpt',
        displayLabel: 'Mock GPT',
        kind: 'text',
        creditCost: 5,
        enabled: true,
      }),
    });

    const projRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '【工具】四合一验收', kind: 'studio', style: '真人', description: '' }),
    });
    const { project } = (await projRes.json()) as { project: { id: string } };
    const wsRes = await fetch(`${base}/api/script/projects/${project.id}/workspace`, { headers });
    const { activeSessionId } = (await wsRes.json()) as { activeSessionId: string };

    // 1) 视频拉片配对 SRT + 声纹说话人 + 转场类型保留
    const tdStream = await fetch(`${base}/api/script/sessions/${activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '拉片拆解',
        taskType: 'video_teardown',
        mainAgent: 'teardown',
        idempotencyKey: 'ut-td-1',
        videoPayload: {
          durationSec: 4,
          pairedSubtitleText: '1\n00:00:00,200 --> 00:00:01,800\n林默：别开门！\n\n2\n00:00:02,200 --> 00:00:03,800\n你到底是谁？',
          vadSegments: [{ segmentIndex: 1, startSec: 2.1, endSec: 3.9, durationSec: 1.8, speakerTag: '说话人 B', pitchHz: 220, energyRms: 0.2 }],
          coverage: { totalDurationSec: 4, analyzedDurationSec: 4, audioAnalyzedSec: 4, audioStatus: 'audible', samplingMode: 'scene_cut', speakerCount: 2 },
          shots: [
            { shotNumber: 1, startSec: 0, endSec: 2, durationSec: 2, transitionType: 'uniform', thumbnailDataUrl: 'data:image/jpeg;base64,AA==' },
            { shotNumber: 2, startSec: 2, endSec: 4, durationSec: 2, transitionType: 'fade', thumbnailDataUrl: 'data:image/jpeg;base64,BB==' },
          ],
        },
      }),
    });
    const tdText = await tdStream.text();
    assert.match(tdText, /event: done/);
    assert.match(lastRequestBody, /林默/);
    assert.match(lastRequestBody, /说话人 B/);
    assert.match(tdText, /"transitionType\\":\\"fade\\"/);

    // 2) 剧本评分：悬疑赛道量表 + 剧本体检挂载
    const matScore = await fetch(`${base}/api/script/projects/${project.id}/materials`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: '悬疑样稿.txt',
        mimeType: 'text/plain',
        kind: 'document',
        textContent: '第1集\n1-1场 玄关 夜 内\n△ 林默眼神中闪过一丝惊恐。\n监控男：别开门！\n林默：你到底是谁？',
      }),
    });
    const { material: scoreMat } = (await matScore.json()) as { material: { id: string } };
    const scStream = await fetch(`${base}/api/script/sessions/${activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '评分诊断',
        taskType: 'deep_scoring',
        mainAgent: 'scoring',
        scoringGenreTrack: 'suspense_mystery',
        materialIds: [scoreMat.id],
        idempotencyKey: 'ut-sc-1',
      }),
    });
    const scText = await scStream.text();
    assert.match(scText, /event: done/);
    assert.match(lastRequestBody, /悬疑惊悚／反转脑洞/);
    assert.match(lastRequestBody, /眼神中闪过一丝/);
    assert.match(scText, /"healthScore100\\":/);
    assert.match(scText, /"detectedGenre\\":\\"悬疑惊悚\\"/);

    // 3) 无章号长网文分段读取（第 2 段）
    const longHeaderless = '甲段开头' + '雨'.repeat(4800) + '。\n\n' + '乙段核心线索暗门开启' + '风'.repeat(4800) + '。\n\n' + '丙段收尾' + '雪'.repeat(3000) + '。';
    const matNovel = await fetch(`${base}/api/script/projects/${project.id}/materials`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '无章号长网文.txt', mimeType: 'text/plain', kind: 'document', textContent: longHeaderless }),
    });
    const { material: novelMat } = (await matNovel.json()) as { material: { id: string } };
    const nvStream = await fetch(`${base}/api/script/sessions/${activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '改编第2段',
        taskType: 'batch_episodes',
        mainAgent: 'gm3-1',
        materialIds: [novelMat.id],
        chapterWindow: { startChapter: 2, endChapter: 2 },
        idempotencyKey: 'ut-nv-1',
      }),
    });
    const nvText = await nvStream.text();
    assert.match(nvText, /event: done/);
    assert.match(lastRequestBody, /乙段核心线索暗门开启/);

    // 4) 剧本翻译：强制锁定译名最高优先级注入
    const trStream = await fetch(`${base}/api/script/sessions/${activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '翻译本集',
        taskType: 'single_translate',
        mainAgent: 'translate',
        materialIds: [scoreMat.id],
        translationConfig: {
          targetMarket: '北美',
          scriptLanguage: '简体中文',
          dialogueLanguage: '英语',
          promptLanguage: '英语',
          customGlossary: [{ sourceTerm: '林默', targetTerm: 'Liam', category: '人名' }],
        },
        idempotencyKey: 'ut-tr-1',
      }),
    });
    const trText = await trStream.text();
    assert.match(trText, /event: done/);
    assert.match(lastRequestBody, /用户强制锁定译名与术语/);
    assert.match(lastRequestBody, /林默 → Liam/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('第 1 轮审查 B01–B12 & S01–S04 全量行为防回归：5430/5500/5501 临界计费与零事前标价、旧指纹兼容与声纹指纹、空镜错轴字幕拒扣、优化稿隔离与无回执持久化、多文件全局选章、原子定向同步资产、冲突译名退分隔离、同条数无关字幕防错配与 SRT 人名预提取', async () => {
  const { createHash } = await import('node:crypto');
  const { DatabaseSync } = await import('node:sqlite');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createAppServer } = await import('../../server/app.ts');
  const { buildManuscriptDocx } = await import('../../server/script-docx.ts');
  const { validateScriptTurnContract } = await import('../../shared/script-types.ts');
  const { alignTranslationLinesWithCues } = await import('../../shared/four-tools-intelligence.ts');

  // 1) B10 & S01 & S03 纯函数回归：无关同条数字幕绝不乱配时间轴、SRT 过滤「未提取音轨」、SRT 直接提取角色人名
  const unrelatedCues = parseSubtitleText(
    '1\n00:00:45,019 --> 00:00:46,119\n天气真不错。\n\n2\n00:00:48,000 --> 00:00:49,200\n明天去散步。',
  );
  const alignedUnrelated = alignTranslationLinesWithCues(
    [
      { sourceText: '别开门！', localizedText: 'Stay back!' },
      { sourceText: '屋里还有人。', localizedText: 'Someone is inside.' },
    ],
    unrelatedCues,
  );
  assert.equal(alignedUnrelated.matchedCount, 0, '条数相同但正文无关的字幕严禁错配时间轴');
  assert.equal(alignedUnrelated.hasMatchedTimeline, false);
  const autoSrt = buildTranslatedSrt(
    [
      { sourceText: '别开门！', localizedText: 'Stay back!' },
      { sourceText: '屋里还有人。', localizedText: 'Someone is inside.' },
    ],
    { cues: unrelatedCues },
  );
  assert.doesNotMatch(autoSrt, /00:00:45/, '无关字幕不得污染导出 SRT 时间码');

  assert.equal(
    buildTeardownSrt([{ shotNumber: 1, startSec: 0, endSec: 2, dialogue: '未提取音轨' }]),
    '',
    'SRT 导出必须过滤「未提取音轨」占位词',
  );

  const srtGlossary = extractCandidateGlossaryTerms(
    '1\n00:00:01,000 --> 00:00:02,000\n林默：开门！\n\n2\n00:00:03,000 --> 00:00:04,000\n林默：快点！',
  );
  assert.deepEqual(
    srtGlossary.map((g) => g.sourceTerm),
    ['林默'],
    '原始 SRT 字幕中的高频说话人必须可被译前术语器直接提取',
  );

  // B01 契约错误零事前积分数字泄露
  const contractErr = validateScriptTurnContract({
    mainAgent: 'translate',
    taskType: 'single_translate',
    hasVideoShots: false,
    hasTranslationLanguage: true,
    isMultiEpisodeContent: true,
  });
  assert.equal(contractErr.status, 409);
  assert.doesNotMatch(contractErr.error ?? '', /\d+\s*积分/, '升档错误文案不得泄露事前积分标价');

  // 2) HTTP 与磁盘 SQLite 全链路验证
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mystic-v190-r1-'));
  const dbFile = path.join(tmpDir, 'test.sqlite');
  let upstreamCount = 0;
  let lastPromptPayload = '';
  let mockTranslateConflict = false;
  let omitSaveDocumentOnRewrite = false;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/audio/transcriptions')) {
      upstreamCount++;
      return new Response(
        JSON.stringify({
          text: '第二镜语音补齐',
          segments: [{ start: 2.2, end: 3.8, text: '第二镜语音补齐' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    upstreamCount++;
    lastPromptPayload = typeof init?.body === 'string' ? init.body : '';

    let bodyText = '处理完成';
    let metaObj: Record<string, unknown> = {
      suggestions: [{ label: '继续推进', prompt: '请继续下一步。', taskType: 'chat', recommended: true }],
    };

    if (lastPromptPayload.includes('剧本翻译与出海本土化')) {
      metaObj = {
        ...metaObj,
        saveDocument: { title: '单集译本', kind: 'translation', content: 'John: Do not open!' },
        translationReport: {
          config: { targetMarket: '北美', scriptLanguage: '简体中文', dialogueLanguage: '英语', promptLanguage: '英语' },
          glossary: [
            {
              sourceTerm: '林默',
              targetTerm: mockTranslateConflict ? 'Jack' : 'John',
              category: '人名',
              note: '男主',
            },
          ],
          lines: [
            {
              anchorId: 'L1',
              speaker: mockTranslateConflict ? 'Jack' : 'John',
              sourceText: '别开门！',
              literalDraft: 'Do not open the door!',
              localizedText: mockTranslateConflict ? 'Jack, wait!' : "Don't open it, John!",
            },
          ],
          culturalNotes: ['口语化处理'],
        },
      };
    } else if (lastPromptPayload.includes('剧本与视频拉片')) {
      metaObj = {
        ...metaObj,
        teardownReport: {
          hookType: '身份错位',
          goldenThreeSecReview: '监控悬念',
          avgShotDurationSec: 2,
          payoffCliffhanger: '门把转动',
          reusableSkeleton: '异象→警告→反杀',
          shots: [
            {
              shotNumber: 1,
              timeRange: '0–2秒',
              startSec: 0,
              endSec: 2,
              shotScale: '近景',
              visualAction: '看屏幕',
              dialogue: '第一镜字幕台词',
              hookOrBeat: '钩子',
              emotionScore: 4,
            },
            {
              shotNumber: 2,
              timeRange: '2–4秒',
              startSec: 2,
              endSec: 4,
              shotScale: '特写',
              visualAction: '握门把',
              dialogue: '第二镜语音补齐',
              hookOrBeat: '升级',
              emotionScore: 5,
            },
          ],
        },
      };
    } else if (omitSaveDocumentOnRewrite) {
      bodyText = '第1集\n1-1场 玄关 夜 内\n人物：林默\n△ 林默猛地扣死防盗门链。\n林默：屋里到底还有谁？';
    } else {
      metaObj = {
        ...metaObj,
        saveDocument: {
          title: '分批改编剧本',
          kind: 'script',
          content: '第1集\n1-1场 天台 夜 外\n人物：沈夜\n△ 沈夜推开天台铁门。\n沈夜：找到了。',
        },
        visualAssets: [
          {
            name: '沈夜',
            assetCategory: '人设',
            visualAppearance: '黑色风衣短发青年',
            consistencyAnchor: '黑色风衣',
            sourceRef: '第3章',
          },
        ],
      };
    }

    const sse =
      `data: ${JSON.stringify({ choices: [{ delta: { content: `${bodyText}\n\n\`\`\`studio-meta\n${JSON.stringify(metaObj)}\n\`\`\`` }, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
      `data: [DONE]\n\n`;
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const server = createAppServer({ dbPath: dbFile, upstreamFetch: mockFetch });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const base = `http://127.0.0.1:${port}`;

  try {
    const reg = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ phone: '13900139001', password: 'Password123!', nickname: '复审验证员', agreedTerms: true }),
    });
    const cookie = reg.headers.get('set-cookie')?.split(';')[0] ?? '';
    const headers = { 'Content-Type': 'application/json', Origin: base, Cookie: cookie };

    const provRes = await fetch(`${base}/api/tapcanvas/admin/providers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'MockCh', protocol: 'openai', baseUrl: 'https://mock.example.com/v1', apiKey: 'sk-test', enabled: true }),
    });
    const prov = (await provRes.json()) as { id: string };
    await fetch(`${base}/api/tapcanvas/admin/models`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        providerId: prov.id,
        modelName: 'mock-pro',
        requestModelKey: 'mock-pro',
        displayLabel: 'Mock Pro',
        kind: 'text',
        creditCost: 5,
        enabled: true,
      }),
    });

    const getCredits = async () => {
      const r = await fetch(`${base}/api/auth/me`, { headers });
      const d = (await r.json()) as { user: { credits: number } };
      return d.user.credits;
    };

    // --- B01：5430 字与 5500 字单集原稿走 5 分单集翻译（不误升档 15 分），5501 字才返回 409 升档 ---
    const transProjRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '【工具】剧本翻译', kind: 'studio', style: '真人', description: '' }),
    });
    const { project: transProj } = (await transProjRes.json()) as { project: { id: string } };
    const transWs = (await (await fetch(`${base}/api/script/projects/${transProj.id}/workspace`, { headers })).json()) as {
      activeSessionId: string;
    };

    for (const [len, expectedStatus] of [
      [5430, 200],
      [5500, 200],
      [5501, 409],
    ] as const) {
      const prefix = '第1集\n1-1场 室内 日 内\n林默：别开门！';
      const text = prefix + '啊'.repeat(len - prefix.length);
      assert.equal(text.length, len);
      const mRes = await fetch(`${base}/api/script/projects/${transProj.id}/materials`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: `单集_${len}.txt`, mimeType: 'text/plain', kind: 'document', textContent: text }),
      });
      const { material } = (await mRes.json()) as { material: { id: string } };
      const before = await getCredits();
      const sRes = await fetch(`${base}/api/script/sessions/${transWs.activeSessionId}/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          prompt: '',
          isAutoPrompt: true,
          taskType: 'single_translate',
          mainAgent: 'translate',
          materialIds: [material.id],
          translationConfig: {
            targetMarket: '北美',
            scriptLanguage: '简体中文',
            dialogueLanguage: '英语',
            promptLanguage: '英语',
          },
          idempotencyKey: `b01-len-${len}`,
        }),
      });
      assert.equal(sRes.status, expectedStatus, `${len} 字单集翻译状态应为 ${expectedStatus}`);
      const bodyStr = await sRes.text();
      if (expectedStatus === 200) {
        assert.equal(await getCredits(), before - 5, `${len} 字单集必须只扣 5 积分`);
      } else {
        assert.equal(await getCredits(), before, '5501 字升档拦截不得预扣积分');
        assert.doesNotMatch(bodyStr, /\d+\s*积分/, '409 响应文案不得包含事前积分数字');
      }
    }

    // --- B09 & B10：模型返回冲突译名 Jack（用户锁定 John）必须 502 退分且不污染后续续译；真实 SRT 时间轴随译本持久化 ---
    const srtMatRes = await fetch(`${base}/api/script/projects/${transProj.id}/materials`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'ep1.srt',
        mimeType: 'text/plain',
        kind: 'subtitle',
        textContent: '1\n00:00:05,025 --> 00:00:09,025\n林默：别开门！',
      }),
    });
    const { material: srtMat } = (await srtMatRes.json()) as { material: { id: string } };

    mockTranslateConflict = true;
    const beforeConflict = await getCredits();
    const conflictRes = await fetch(`${base}/api/script/sessions/${transWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '',
        isAutoPrompt: true,
        taskType: 'single_translate',
        mainAgent: 'translate',
        materialIds: [srtMat.id],
        translationConfig: {
          targetMarket: '北美',
          scriptLanguage: '简体中文',
          dialogueLanguage: '英语',
          promptLanguage: '英语',
          customGlossary: [{ sourceTerm: '林默', targetTerm: 'John', category: '人名' }],
        },
        idempotencyKey: 'b09-conflict-1',
      }),
    });
    const conflictSse = await conflictRes.text();
    assert.match(conflictSse, /event: error/);
    assert.match(conflictSse, /冲突译名/);
    assert.equal(await getCredits(), beforeConflict, '译名冲突拦截后必须全额退回预扣积分');

    mockTranslateConflict = false;
    const okTransRes = await fetch(`${base}/api/script/sessions/${transWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '',
        isAutoPrompt: true,
        taskType: 'single_translate',
        mainAgent: 'translate',
        materialIds: [srtMat.id],
        translationConfig: {
          targetMarket: '北美',
          scriptLanguage: '简体中文',
          dialogueLanguage: '英语',
          promptLanguage: '英语',
          customGlossary: [{ sourceTerm: '林默', targetTerm: 'John', category: '人名' }],
        },
        idempotencyKey: 'b09-ok-2',
      }),
    });
    const okTransSse = await okTransRes.text();
    assert.match(okTransSse, /event: done/);
    assert.doesNotMatch(lastPromptPayload, /Jack/, '已退分的冲突译名 Jack 绝不能混入后续请求');
    assert.match(okTransSse, /"startSec\\":5\.025/, '译本行必须持久化原 SRT 的 5.025 秒起点');
    assert.match(okTransSse, /"endSec\\":9\.025/, '译本行必须持久化原 SRT 的 9.025 秒终点');

    // --- B04：空镜头配普通无效文本或 300–301s 全错轴字幕必须 400 零扣费；部分命中 + 音轨走转写补齐 ---
    const tdProjRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '【工具】剧本拉片', kind: 'studio', style: '真人', description: '' }),
    });
    const { project: tdProj } = (await tdProjRes.json()) as { project: { id: string } };
    const tdWs = (await (await fetch(`${base}/api/script/projects/${tdProj.id}/workspace`, { headers })).json()) as {
      activeSessionId: string;
    };

    const countBeforeEmptyTd = upstreamCount;
    const creditsBeforeEmptyTd = await getCredits();
    for (const [idx, badSub] of ['不是字幕的普通文本', '1\n00:05:00,000 --> 00:05:01,000\n完全错轴台词'].entries()) {
      const badTd = await fetch(`${base}/api/script/sessions/${tdWs.activeSessionId}/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          prompt: '',
          isAutoPrompt: true,
          taskType: 'video_teardown',
          mainAgent: 'teardown',
          idempotencyKey: `b04-badsub-${idx}`,
          videoPayload: {
            durationSec: 2,
            pairedSubtitleText: badSub,
            shots: [{ shotNumber: 1, startSec: 0, endSec: 2, durationSec: 2 }],
          },
        }),
      });
      assert.equal(badTd.status, 400, '无画面无音轨且字幕未重叠命中镜头时必须 400 拒绝');
    }
    assert.equal(upstreamCount, countBeforeEmptyTd, '无效/错轴字幕空镜头不得调用任何上游');
    assert.equal(await getCredits(), creditsBeforeEmptyTd, '无效/错轴字幕空镜头不得扣减任何积分');

    // 部分字幕命中第 1 镜 + 有音轨 -> 第 2 镜自动调用 ASR 补齐；且默认报告标题不带【工具】前缀（B12）
    const partialTd = await fetch(`${base}/api/script/sessions/${tdWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '',
        isAutoPrompt: true,
        taskType: 'video_teardown',
        mainAgent: 'teardown',
        idempotencyKey: 'b04-partial-asr',
        videoPayload: {
          durationSec: 4,
          wavBase64: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA='.repeat(3),
          pairedSubtitleText: '1\n00:00:00,200 --> 00:00:01,500\n林默：第一镜字幕台词',
          coverage: {
            totalDurationSec: 4,
            analyzedDurationSec: 4,
            audioAnalyzedSec: 0,
            audioStatus: 'skipped_oversize',
            samplingMode: 'scene_cut',
            hardCutCount: 0,
            fadeCount: 1,
          },
          shots: [
            { shotNumber: 1, startSec: 0, endSec: 2, durationSec: 2, thumbnailDataUrl: 'data:image/jpeg;base64,AA==' },
            { shotNumber: 2, startSec: 2, endSec: 4, durationSec: 2, transitionType: 'fade', thumbnailDataUrl: 'data:image/jpeg;base64,BB==' },
          ],
        },
      }),
    });
    const partialTdSse = await partialTd.text();
    assert.match(partialTdSse, /event: done/);
    assert.match(lastPromptPayload, /第一镜字幕台词/);
    assert.match(lastPromptPayload, /第二镜语音补齐/);
    assert.doesNotMatch(partialTdSse, /【工具】剧本拉片 · 拉片报告/, '默认拉片报告标题须剥离【工具】保留前缀（B12）');
    assert.match(partialTdSse, /96 MB/, '超限音轨说明须使用最新 96 MB 阈值（S01）');

    // --- B03：4082e2b 历史指纹 100% 兼容重放 + vadSegments 声线变更精确区分 ---
    const db = new DatabaseSync(dbFile);
    const v180ChatFp = createHash('sha256')
      .update(
        JSON.stringify({
          sessionId: tdWs.activeSessionId,
          requestedMainAgent: 'gm3-1',
          requestedOverlays: null,
          requestedTaskType: 'chat',
          requestedModelKey: null,
          prompt: '旧版对话幂等回放测试',
          isAutoPrompt: false,
          explicitMaterialIds: null,
          explicitTargetDocId: null,
          chapterWindow: null,
          translationConfig: null,
          videoDigest: null,
        }),
      )
      .digest('hex');
    const nowTs = Date.now();
    db.prepare(
      `INSERT INTO script_messages (id, session_id, project_id, user_id, role, content, main_agent, skill_overlays_json, credit_cost, refunded, created_at)
       VALUES ('legacy-u1', ?, ?, (SELECT id FROM users LIMIT 1), 'user', '旧版对话幂等回放测试', 'gm3-1', '[]', 5, 0, ?)`,
    ).run(tdWs.activeSessionId, tdProj.id, nowTs);
    db.prepare(
      `INSERT INTO script_messages (id, session_id, project_id, user_id, role, content, main_agent, skill_overlays_json, credit_cost, refunded, created_at)
       VALUES ('legacy-a1', ?, ?, (SELECT id FROM users LIMIT 1), 'assistant', '旧版已落库回复', 'gm3-1', '[]', 0, 0, ?)`,
    ).run(tdWs.activeSessionId, tdProj.id, nowTs);
    db.prepare(
      `INSERT INTO script_tasks (id, user_id, project_id, session_id, client_task_key, request_fingerprint, task_type, main_agent, credit_cost, status, user_message_id, assistant_message_id, created_at, updated_at)
       VALUES ('legacy-t1', (SELECT id FROM users LIMIT 1), ?, ?, 'legacy-v180-key', ?, 'chat', 'gm3-1', 5, 'succeeded', 'legacy-u1', 'legacy-a1', ?, ?)`,
    ).run(tdProj.id, tdWs.activeSessionId, v180ChatFp, nowTs, nowTs);
    db.close();

    const creditsBeforeReplay = await getCredits();
    const replayRes = await fetch(`${base}/api/script/sessions/${tdWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '旧版对话幂等回放测试',
        mainAgent: 'gm3-1',
        taskType: 'chat',
        idempotencyKey: 'legacy-v180-key',
      }),
    });
    assert.equal(replayRes.status, 200, '4082e2b 旧版序列化指纹在 V1.9.0 下同键重放必须 200 兼容通过');
    const replayText = await replayRes.text();
    assert.match(replayText, /"replayed":true/);
    assert.equal(await getCredits(), creditsBeforeReplay, '同键回放绝不重复扣款');

    // vadSegments 仅改变 speakerTag 时同键必须 409 拦截
    const vadKeyConflict = await fetch(`${base}/api/script/sessions/${tdWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '',
        isAutoPrompt: true,
        taskType: 'video_teardown',
        mainAgent: 'teardown',
        idempotencyKey: 'b04-partial-asr',
        videoPayload: {
          durationSec: 4,
          wavBase64: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA='.repeat(3),
          pairedSubtitleText: '1\n00:00:00,200 --> 00:00:01,500\n林默：第一镜字幕台词',
          vadSegments: [{ segmentIndex: 1, startSec: 2.1, endSec: 3.8, durationSec: 1.7, speakerTag: '说话人 C', pitchHz: 180, energyRms: 0.2 }],
          coverage: {
            totalDurationSec: 4,
            analyzedDurationSec: 4,
            audioAnalyzedSec: 0,
            audioStatus: 'skipped_oversize',
            samplingMode: 'scene_cut',
            hardCutCount: 0,
            fadeCount: 1,
          },
          shots: [
            { shotNumber: 1, startSec: 0, endSec: 2, durationSec: 2, thumbnailDataUrl: 'data:image/jpeg;base64,AA==' },
            { shotNumber: 2, startSec: 2, endSec: 4, durationSec: 2, transitionType: 'fade', thumbnailDataUrl: 'data:image/jpeg;base64,BB==' },
          ],
        },
      }),
    });
    assert.equal(vadKeyConflict.status, 409, '声纹说话人变更必须改变幂等指纹并阻断同键误回放');

    // --- B02 & B05：评分优化稿显式空 materialIds 隔离旧原稿，无 saveDocument 回执仍原子持久化为优化稿并支持同键查账 ---
    const scProjRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '【工具】剧本评分', kind: 'studio', style: '真人', description: '' }),
    });
    const { project: scProj } = (await scProjRes.json()) as { project: { id: string } };
    const scWs = (await (await fetch(`${base}/api/script/projects/${scProj.id}/workspace`, { headers })).json()) as {
      activeSessionId: string;
    };
    await fetch(`${base}/api/script/projects/${scProj.id}/materials`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '无关旧原稿B.txt', mimeType: 'text/plain', kind: 'document', textContent: '绝不该出现的旧原稿B独有秘词9981' }),
    });
    const targetSave = await fetch(`${base}/api/script/projects/${scProj.id}/documents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: '待评剧本A',
        kind: 'script',
        content: '第1集\n1-1场 玄关 夜 内\n△ 林默开门。\n林默：谁在外面？',
        sessionId: scWs.activeSessionId,
      }),
    });
    const { document: targetDocA } = (await targetSave.json()) as { document: { id: string } };

    omitSaveDocumentOnRewrite = true;
    const creditsBeforeOpt = await getCredits();
    const optRes = await fetch(`${base}/api/script/sessions/${scWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '请按建议改写优化稿',
        isAutoPrompt: true,
        taskType: 'polish',
        mainAgent: 'gm3-1',
        skillOverlays: ['humanize'],
        materialIds: [],
        targetDocumentId: targetDocA.id,
        preferredSaveTitle: '待评剧本A · 优化稿',
        preferredSaveKind: 'script',
        idempotencyKey: 'b05-opt-1',
      }),
    });
    const optSse = await optRes.text();
    omitSaveDocumentOnRewrite = false;
    assert.match(optSse, /event: done/);
    assert.doesNotMatch(lastPromptPayload, /绝不该出现的旧原稿B独有秘词9981/, '显式传空 materialIds 时严禁混入归档桶内其他旧原稿');
    assert.match(optSse, /待评剧本A · 优化稿/, '模型省略 saveDocument 时服务端也必须在同事务内持久化优化稿标题');
    assert.equal(await getCredits(), creditsBeforeOpt - 5);

    const optCheck = (await (await fetch(`${base}/api/script/tasks/b05-opt-1`, { headers })).json()) as {
      status: string;
      document: { title: string } | null;
    };
    assert.equal(optCheck.status, 'succeeded');
    assert.equal(optCheck.document?.title, '待评剧本A · 优化稿', '断流重查与刷新后优化稿必须稳定在库');

    // --- B06 & B07 & B08：DOCX 无状态解析、多文件统一全局章节窗口切分与本稿设定原子定向入库 ---
    const docxBytes = buildManuscriptDocx({
      title: '下半部原著',
      kind: 'script',
      content: '第3章 天台追踪\n沈夜冲上天台独有标记C3。\n\n第4章 真相大白\n幕后之人现身独有标记C4。',
    });
    const parsedDocxRes = await fetch(`${base}/api/script/parse-docx`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ docxBase64: Buffer.from(docxBytes).toString('base64') }),
    });
    assert.equal(parsedDocxRes.status, 200);
    const parsedDocxJson = (await parsedDocxRes.json()) as { textContent: string };
    assert.match(parsedDocxJson.textContent, /第3章/);

    const nvProjRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '【工具】小说转剧本', kind: 'studio', style: '真人', description: '' }),
    });
    const { project: nvProj } = (await nvProjRes.json()) as { project: { id: string } };
    const nvWs = (await (await fetch(`${base}/api/script/projects/${nvProj.id}/workspace`, { headers })).json()) as {
      activeSessionId: string;
    };

    // 预置一条前一次旧小说的未确认人物提案，验证定向资产同步绝不误确认它（B08）
    const db2 = new DatabaseSync(dbFile);
    db2.prepare(
      `INSERT INTO script_story_bible (id, project_id, user_id, category, name, summary, details, status, updated_at)
       VALUES ('old-stale-prop', ?, (SELECT id FROM users LIMIT 1), 'character', '旧书无关路人', '旧书设定', '', 'proposed', ?)`,
    ).run(nvProj.id, Date.now() - 10000);
    db2.close();

    const m1 = await (
      await fetch(`${base}/api/script/projects/${nvProj.id}/materials`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: '上半部.txt',
          mimeType: 'text/plain',
          kind: 'document',
          textContent: '第1章 雨夜开端\n第一批独有标记C1。\n\n第2章 暗巷伏击\n第一批独有标记C2。',
        }),
      })
    ).json();
    const m2 = await (
      await fetch(`${base}/api/script/projects/${nvProj.id}/materials`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: '下半部.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          kind: 'document',
          docxBase64: Buffer.from(docxBytes).toString('base64'),
        }),
      })
    ).json();
    const twoMatIds = [(m1 as { material: { id: string } }).material.id, (m2 as { material: { id: string } }).material.id];

    // 第 1 批（全局第 1–2 章）：必须包含 C1、C2，且正文绝不包含 C3、C4
    await (
      await fetch(`${base}/api/script/sessions/${nvWs.activeSessionId}/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          prompt: '',
          isAutoPrompt: true,
          taskType: 'batch_episodes',
          mainAgent: 'gm3-1',
          materialIds: twoMatIds,
          chapterWindow: { startChapter: 1, endChapter: 2 },
          idempotencyKey: 'b06-batch-1',
        }),
      })
    ).text();
    assert.match(lastPromptPayload, /第一批独有标记C1/);
    assert.match(lastPromptPayload, /第一批独有标记C2/);
    assert.doesNotMatch(lastPromptPayload, /天台独有标记C3/, '全局第 1–2 章不得混入第 2 个文件的第 3–4 章正文');

    // 第 2 批（全局第 3–4 章）：必须精确命中第 3 章 C3 与第 4 章 C4（绝不漏掉第 3 章！）
    const b2Sse = await (
      await fetch(`${base}/api/script/sessions/${nvWs.activeSessionId}/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          prompt: '',
          isAutoPrompt: true,
          taskType: 'batch_episodes',
          mainAgent: 'gm3-1',
          materialIds: twoMatIds,
          chapterWindow: { startChapter: 3, endChapter: 4 },
          idempotencyKey: 'b06-batch-2',
        }),
      })
    ).text();
    assert.match(lastPromptPayload, /天台独有标记C3/, '多文件第 2 批（3–4章）绝不能漏掉第 3 章');
    assert.match(lastPromptPayload, /现身独有标记C4/);
    assert.doesNotMatch(lastPromptPayload, /第一批独有标记C1/);
    assert.match(b2Sse, /"chapterCoverage":\{"startChapter":3,"endChapter":4,"totalChapters":4/);

    // 提取本次新文档绑定的 extractedBibleIds 并执行原子定向入库（验证 old-stale-prop 保持 proposed 且不入资产库！）
    const nvAfterWs = (await (await fetch(`${base}/api/script/projects/${nvProj.id}/workspace`, { headers })).json()) as {
      documents: Array<{ structuredJson?: string | null }>;
      bible: Array<{ id: string; name: string; status: string }>;
    };
    const latestMeta = JSON.parse(nvAfterWs.documents[0].structuredJson || '{}') as { extractedBibleIds?: string[] };
    assert.ok(latestMeta.extractedBibleIds && latestMeta.extractedBibleIds.length === 1);

    // 传入不存在 ID 时整单回滚，已选提案也不得变成部分 confirmed
    const rollbackSync = await fetch(`${base}/api/script/projects/${nvProj.id}/sync-assets`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        bibleIds: [...latestMeta.extractedBibleIds!, 'non-existent-bible-id'],
        confirmProposed: true,
      }),
    });
    assert.equal(rollbackSync.status, 404);
    const checkRollbackWs = (await (await fetch(`${base}/api/script/projects/${nvProj.id}/workspace`, { headers })).json()) as {
      bible: Array<{ id: string; status: string }>;
    };
    assert.equal(
      checkRollbackWs.bible.find((b) => b.id === latestMeta.extractedBibleIds![0])?.status,
      'proposed',
      '同步事务中途失败必须完整回滚提案状态',
    );

    // 仅同步本稿绑定的沈夜设定 -> 成功入库 1 人，旧会话残留提案仍保持 proposed 未入库
    const okSyncRes = await fetch(`${base}/api/script/projects/${nvProj.id}/sync-assets`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        bibleIds: latestMeta.extractedBibleIds,
        confirmProposed: true,
      }),
    });
    assert.equal(okSyncRes.status, 200);
    const okSyncJson = (await okSyncRes.json()) as {
      total: number;
      assets: Array<{ name: string; description: string }>;
      bible: Array<{ id: string; status: string }>;
    };
    assert.equal(okSyncJson.total, 1, '定向同步只能写入本稿所选的 1 个人物，严禁连带确认旧会话提案');
    assert.equal(okSyncJson.assets.some((a) => a.name === '旧书无关路人'), false);
    assert.equal(okSyncJson.assets.some((a) => a.name === '沈夜'), true);
    assert.doesNotMatch(okSyncJson.assets[0].description, /【工具】/, '入库资产来源说明须剥离内部【工具】前缀');
    assert.equal(okSyncJson.bible.find((b) => b.id === 'old-stale-prop')?.status, 'proposed');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('第 2 轮复审全部边界回归：补充要求不丢专项指令、preferredSaveKind 指纹、超长单章偏移续读、同名设定跨作品隔离、对白错名退分与多字幕去重', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createAppServer } = await import('../../server/app.ts');
  const { combineNormalizedNovelMaterials, planNovelAdaptationBatches } = await import(
    '../../shared/four-tools-intelligence.ts'
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mystic-v190-r2-'));
  const dbFile = path.join(tmpDir, 'test.sqlite');
  let lastUpstreamBody = '';
  let mockMode:
    | 'novel_a'
    | 'novel_b'
    | 'outline_no_savedoc'
    | 'trans_glossary_ok_dialogue_wrong'
    | 'trans_no_glossary_dialogue_wrong'
    | 'trans_valid'
    | 'teardown_ok' = 'novel_a';

  const mockFetch: typeof fetch = async (_input, init) => {
    lastUpstreamBody = typeof init?.body === 'string' ? init.body : '';
    let replyText = '第1集 细纲正文\n1. 开篇暴雨夜悬念。';
    let metaObj: Record<string, unknown> = {
      suggestions: [{ label: '继续', prompt: '继续', taskType: 'chat', recommended: true }],
    };

    if (mockMode === 'novel_a') {
      replyText = '第1集\n1-1场 书房 夜 内\n人物：林默\n△ 林默合上古籍。\n林默：开始了。';
      metaObj = {
        ...metaObj,
        saveDocument: { title: '甲书剧本', kind: 'script', content: replyText },
        visualAssets: [
          {
            name: '林默',
            assetCategory: '人设',
            visualAppearance: '甲书银发修仙少年',
            consistencyAnchor: '银发白袍',
            sourceRef: '甲书第1章',
          },
        ],
      };
    } else if (mockMode === 'novel_b') {
      replyText = '第1集\n1-1场 机库 夜 内\n人物：林默\n△ 林默启动机甲。\n林默：出击。';
      metaObj = {
        ...metaObj,
        saveDocument: { title: '乙书剧本', kind: 'script', content: replyText },
        visualAssets: [
          {
            name: '林默',
            assetCategory: '人设',
            visualAppearance: '乙书黑甲科幻机师',
            consistencyAnchor: '黑色重型机甲',
            sourceRef: '乙书第1章',
          },
        ],
      };
    } else if (mockMode === 'outline_no_savedoc') {
      // 模拟模型省略 saveDocument、仅输出细纲正文 + visualAssets（B08 第3点）
      replyText = '第1集 改编细纲：女主雨夜归宅发现监控异常。\n第2集 改编细纲：地下室暗门开启。';
      metaObj = {
        ...metaObj,
        visualAssets: [
          {
            name: '苏晚',
            assetCategory: '人设',
            visualAppearance: '红色长裙卷发女子',
            consistencyAnchor: '红色长裙',
            sourceRef: '第1章',
          },
        ],
      };
    } else if (mockMode === 'trans_glossary_ok_dialogue_wrong') {
      metaObj = {
        ...metaObj,
        translationReport: {
          config: { targetMarket: '北美', scriptLanguage: '简体中文', dialogueLanguage: '英语', promptLanguage: '英语' },
          glossary: [{ sourceTerm: '林默', targetTerm: 'John', category: '人名', note: '锁定' }],
          lines: [
            {
              anchorId: 'L1',
              speaker: 'Shen Qing',
              sourceText: '林默，快回来！',
              literalDraft: 'Jack, come back quickly!',
              localizedText: 'Jack, come back!',
            },
          ],
          culturalNotes: [],
        },
      };
    } else if (mockMode === 'trans_no_glossary_dialogue_wrong') {
      metaObj = {
        ...metaObj,
        translationReport: {
          config: { targetMarket: '北美', scriptLanguage: '简体中文', dialogueLanguage: '英语', promptLanguage: '英语' },
          glossary: [],
          lines: [
            {
              anchorId: 'L1',
              speaker: 'Shen Qing',
              sourceText: '林默，快回来！',
              literalDraft: 'Jack, come back!',
              localizedText: 'Jack, come back!',
            },
          ],
          culturalNotes: [],
        },
      };
    } else if (mockMode === 'trans_valid') {
      metaObj = {
        ...metaObj,
        translationReport: {
          config: { targetMarket: '北美', scriptLanguage: '简体中文', dialogueLanguage: '英语', promptLanguage: '英语' },
          glossary: [],
          lines: [
            {
              anchorId: 'L1',
              speaker: 'Shen Qing',
              sourceText: '林默，快回来！',
              literalDraft: 'John, come back quickly!',
              localizedText: 'John, come back!',
            },
            {
              anchorId: 'L2',
              speaker: '林默',
              sourceText: '快走！',
              literalDraft: 'Go quickly!',
              localizedText: "Let's go!",
            },
          ],
          culturalNotes: [],
        },
      };
    } else if (mockMode === 'teardown_ok') {
      metaObj = {
        ...metaObj,
        teardownReport: {
          hookType: '悬念',
          goldenThreeSecReview: '开门反转',
          avgShotDurationSec: 2,
          payoffCliffhanger: '黑影现身',
          reusableSkeleton: '警告→反转',
          shots: [
            {
              shotNumber: 1,
              timeRange: '0–2秒',
              startSec: 0,
              endSec: 2,
              shotScale: '近景',
              visualAction: '推门',
              dialogue: '重复字幕去重测试句',
              hookOrBeat: '钩子',
              emotionScore: 4,
            },
          ],
        },
      };
    }

    const ssePayload =
      `data: ${JSON.stringify({
        choices: [{ delta: { content: `${replyText}\n\n\`\`\`studio-meta\n${JSON.stringify(metaObj)}\n\`\`\`` }, finish_reason: null }],
      })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
      `data: [DONE]\n\n`;
    return new Response(ssePayload, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const server = createAppServer({ dbPath: dbFile, upstreamFetch: mockFetch });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const regRes = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ phone: '13900008899', password: 'Password123!', nickname: '二轮核验员', agreedTerms: true }),
    });
    const cookie = (regRes.headers.get('set-cookie') || '').split(';')[0];
    const headers = { 'Content-Type': 'application/json', Origin: base, Cookie: cookie };
    const adjRes = await fetch(`${base}/api/credits/admin-adjust`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetPhone: '13900008899', delta: 300, note: '测试额度', idempotencyKey: 'adj-r2' }),
    });
    assert.equal(adjRes.status, 200);

    const prov = (await (
      await fetch(`${base}/api/tapcanvas/admin/providers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Ch', protocol: 'openai', baseUrl: 'https://mock.example.com/v1', apiKey: 'sk-1', enabled: true }),
      })
    ).json()) as { id: string };
    await fetch(`${base}/api/tapcanvas/admin/models`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        providerId: prov.id,
        modelName: 'mock-pro',
        requestModelKey: 'mock-pro',
        displayLabel: 'Mock Pro',
        kind: 'text',
        creditCost: 5,
        enabled: true,
      }),
    });

    const getCredits = async () => {
      const r = await fetch(`${base}/api/auth/me`, { headers });
      return ((await r.json()) as { user: { credits: number } }).user.credits;
    };

    // 1) B01 回归 + B08 同名人物跨作品隔离 + B03 preferredSaveKind 指纹 + B08 省略 saveDocument 仍原子落库设定
    const nvProj = (
      (await (
        await fetch(`${base}/api/projects`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: '【工具】小说转剧本', kind: 'studio', style: '真人', description: '' }),
        })
      ).json()) as { project: { id: string } }
    ).project;
    const nvWs = (await (await fetch(`${base}/api/script/projects/${nvProj.id}/workspace`, { headers })).json()) as {
      activeSessionId: string;
    };

    const matARes = await fetch(`${base}/api/script/projects/${nvProj.id}/materials`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '甲书.txt', kind: 'document', textContent: '第1章 灵山\n林默盘膝而坐。' }),
    });
    const matA = ((await matARes.json()) as { material: { id: string } }).material;

    mockMode = 'novel_a';
    const turnARes = await fetch(`${base}/api/script/sessions/${nvWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '节奏快一点',
        isAutoPrompt: false,
        taskType: 'batch_episodes',
        mainAgent: 'gm3-1',
        materialIds: [matA.id],
        preferredSaveKind: 'script',
        sourceSignature: 'sig-book-a',
        idempotencyKey: 'r2-book-a-1',
      }),
    });
    assert.equal(turnARes.status, 200);
    const turnAText = await turnARes.text();
    assert.match(lastUpstreamBody, /标准分场剧本/, '填写补充要求「节奏快一点」后绝不能冲掉小说转剧本的核心专项任务指令');
    assert.match(lastUpstreamBody, /visualAssets/, '补充要求存在时仍须包含设定提取要求');
    assert.match(lastUpstreamBody, /节奏快一点/, '用户补充要求必须一并送达上游');

    // B03：不传 preferredSaveTitle，同键仅把 preferredSaveKind 从 script 改为 outline 必须返回 409 拒绝错回放
    const conflictKindRes = await fetch(`${base}/api/script/sessions/${nvWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '节奏快一点',
        isAutoPrompt: false,
        taskType: 'batch_episodes',
        mainAgent: 'gm3-1',
        materialIds: [matA.id],
        preferredSaveKind: 'outline',
        sourceSignature: 'sig-book-a',
        idempotencyKey: 'r2-book-a-1',
      }),
    });
    assert.equal(conflictKindRes.status, 409, '仅修改 preferredSaveKind 也必须触发幂等参数冲突 409');

    // 另一部小说乙书同样提取同名角色「林默」，绝不得覆写甲书待确认的「林默」
    const sessB = (
      (await (
        await fetch(`${base}/api/script/projects/${nvProj.id}/sessions`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ title: '乙书会话' }),
        })
      ).json()) as { session: { id: string } }
    ).session;
    const matB = (
      (await (
        await fetch(`${base}/api/script/projects/${nvProj.id}/materials`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: '乙书.txt', kind: 'document', textContent: '第1章 星港\n林默登上机甲。' }),
        })
      ).json()) as { material: { id: string } }
    ).material;

    mockMode = 'novel_b';
    const turnBRes = await fetch(`${base}/api/script/sessions/${sessB.id}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '',
        isAutoPrompt: true,
        taskType: 'batch_episodes',
        mainAgent: 'gm3-1',
        materialIds: [matB.id],
        preferredSaveKind: 'script',
        sourceSignature: 'sig-book-b',
        idempotencyKey: 'r2-book-b-1',
      }),
    });
    assert.equal(turnBRes.status, 200);
    await turnBRes.text();

    const wsAfterAB = (await (await fetch(`${base}/api/script/projects/${nvProj.id}/workspace`, { headers })).json()) as {
      documents: Array<{ id: string; title: string; structuredJson: string | null }>;
      bible: Array<{ id: string; name: string; summary: string }>;
    };
    const docA = wsAfterAB.documents.find((d) => d.title === '甲书剧本')!;
    const docB = wsAfterAB.documents.find((d) => d.title === '乙书剧本')!;
    const metaA = JSON.parse(docA.structuredJson || '{}') as { extractedBibleIds: string[]; sourceSignature?: string };
    const metaB = JSON.parse(docB.structuredJson || '{}') as { extractedBibleIds: string[]; sourceSignature?: string };
    assert.notDeepEqual(metaA.extractedBibleIds, metaB.extractedBibleIds, '两部书的同名角色必须拥有彼此隔离的提案 ID');
    assert.equal(metaA.sourceSignature, 'sig-book-a');
    assert.equal(metaB.sourceSignature, 'sig-book-b');

    // 重载甲书并同步甲书绑定的「林默」，入库资产必须是「甲书银发修仙少年」而非乙书的机师！
    const syncARes = await fetch(`${base}/api/script/projects/${nvProj.id}/sync-assets`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ bibleIds: metaA.extractedBibleIds, confirmProposed: true }),
    });
    assert.equal(syncARes.status, 200);
    const syncAData = (await syncARes.json()) as { assets: Array<{ name: string; description: string }> };
    const linMoAsset = syncAData.assets.find((a) => a.name === '林默')!;
    assert.match(linMoAsset.description, /甲书银发修仙少年/, '同步历史甲书设定时严禁串存乙书同名人物外观');
    assert.doesNotMatch(linMoAsset.description, /乙书黑甲科幻机师/);

    // B08 第3点：模型省略 saveDocument 但输出细纲正文 + visualAssets，服务端仍在同事务保存 outline 文稿并绑定 extractedBibleIds
    mockMode = 'outline_no_savedoc';
    const noSaveDocRes = await fetch(`${base}/api/script/sessions/${nvWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '',
        isAutoPrompt: true,
        taskType: 'novel_breakdown',
        mainAgent: 'novel-1-2',
        materialIds: [matA.id],
        preferredSaveKind: 'outline',
        sourceSignature: 'sig-book-a',
        idempotencyKey: 'r2-outline-nosavedoc',
      }),
    });
    assert.equal(noSaveDocRes.status, 200);
    const noSaveSse = await noSaveDocRes.text();
    assert.match(noSaveSse, /"kind":"outline"/, '省略 saveDocument 时服务端也必须在同事务落库 outline 文稿');
    assert.match(noSaveSse, /extractedBibleIds/, '省略 saveDocument 的细纲文稿必须持久绑定本轮提取的资产 ID');
    void turnAText;

    // 2) B06（前导空白多文件跨 5000 字边界选第 2 段精确命中乙段）+ B07（47000 字超长首章按 nextOffset 续读到首章尾标）
    const leadFile1 = '  ' + '甲'.repeat(2499) + '\n\n' + '乙'.repeat(2499) + '\n\n' + '丙'.repeat(4500);
    const leadFile2 = '丁'.repeat(3200) + '\n\n' + '戊'.repeat(3200);
    const expectedPlan = planNovelAdaptationBatches(
      combineNormalizedNovelMaterials([leadFile1, leadFile2]),
      '上卷.txt',
      12000,
    );
    assert.ok(expectedPlan.chapters[1].content.includes('乙'.repeat(50)), '客户端第 2 段应为乙段');

    const upF1 = (
      (await (
        await fetch(`${base}/api/script/projects/${nvProj.id}/materials`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: '上卷.txt', kind: 'document', textContent: leadFile1 }),
        })
      ).json()) as { material: { id: string } }
    ).material;
    const upF2 = (
      (await (
        await fetch(`${base}/api/script/projects/${nvProj.id}/materials`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: '下卷.txt', kind: 'document', textContent: leadFile2 }),
        })
      ).json()) as { material: { id: string } }
    ).material;

    mockMode = 'novel_a';
    const seg2Res = await fetch(`${base}/api/script/sessions/${nvWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '',
        isAutoPrompt: true,
        taskType: 'novel_breakdown',
        mainAgent: 'novel-1-2',
        materialIds: [upF1.id, upF2.id],
        chapterWindow: { startChapter: 2, endChapter: 2 },
        idempotencyKey: 'r2-b06-seg2',
      }),
    });
    assert.equal(seg2Res.status, 200);
    await seg2Res.text();
    assert.ok(lastUpstreamBody.includes('乙'.repeat(100)), '选第 2 段必须命中乙段正文');
    assert.equal(lastUpstreamBody.includes('丙'.repeat(100)), false, '选第 2 段绝不得错发丙段正文');

    // B07：第 1 章 47200 字（末尾含【首章尾部专属标记】）+ 第 2 章
    const hugeChap1Book = `第1章 漫长雨夜\n${'雨'.repeat(47000)}【首章尾部专属标记】\n\n第2章 破晓\n天亮了。`;
    const hugeMat = (
      (await (
        await fetch(`${base}/api/script/projects/${nvProj.id}/materials`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: '超长首章.txt', kind: 'document', textContent: hugeChap1Book }),
        })
      ).json()) as { material: { id: string } }
    ).material;

    const part1Res = await fetch(`${base}/api/script/sessions/${nvWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '',
        isAutoPrompt: true,
        taskType: 'novel_breakdown',
        mainAgent: 'novel-1-2',
        materialIds: [hugeMat.id],
        chapterWindow: { startChapter: 1, endChapter: 1 },
        idempotencyKey: 'r2-huge-ch1-p1',
      }),
    });
    assert.equal(part1Res.status, 200);
    const part1Sse = await part1Res.text();
    assert.equal(lastUpstreamBody.includes('【首章尾部专属标记】'), false);
    assert.match(part1Sse, /"nextChapter":1,"nextOffset":46000/, '超长首章未读完时 nextChapter 必须停留在第 1 章并返回偏移 46000');

    const part2Res = await fetch(`${base}/api/script/sessions/${nvWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '',
        isAutoPrompt: true,
        taskType: 'novel_breakdown',
        mainAgent: 'novel-1-2',
        materialIds: [hugeMat.id],
        chapterWindow: { startChapter: 1, endChapter: 1, startOffset: 46000 },
        idempotencyKey: 'r2-huge-ch1-p2',
      }),
    });
    assert.equal(part2Res.status, 200);
    const part2Sse = await part2Res.text();
    assert.equal(lastUpstreamBody.includes('【首章尾部专属标记】'), true, '按 nextOffset 续读第 1 章必须完整送达首章末尾内容');
    assert.match(part2Sse, /"nextChapter":2,"nextOffset":0/, '首章尾段读完后才推进到第 2 章');

    // 3) B09：词表正确但对白错名、省略词表且对白错名均必须 502 拦截并全额退分；正常译名通过
    const trProj = (
      (await (
        await fetch(`${base}/api/projects`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: '【工具】剧本翻译', kind: 'studio', style: '真人', description: '' }),
        })
      ).json()) as { project: { id: string } }
    ).project;
    const trWs = (await (await fetch(`${base}/api/script/projects/${trProj.id}/workspace`, { headers })).json()) as {
      activeSessionId: string;
    };
    const trMat = (
      (await (
        await fetch(`${base}/api/script/projects/${trProj.id}/materials`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: '待译台词.txt', kind: 'document', textContent: '沈清：林默，快回来！\n林默：快走！' }),
        })
      ).json()) as { material: { id: string } }
    ).material;

    for (const badMode of ['trans_glossary_ok_dialogue_wrong', 'trans_no_glossary_dialogue_wrong'] as const) {
      mockMode = badMode;
      const beforeBal = await getCredits();
      const badRes = await fetch(`${base}/api/script/sessions/${trWs.activeSessionId}/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          prompt: '',
          isAutoPrompt: true,
          taskType: 'single_translate',
          mainAgent: 'translate',
          materialIds: [trMat.id],
          translationConfig: {
            targetMarket: '北美',
            scriptLanguage: '简体中文',
            dialogueLanguage: '英语',
            promptLanguage: '英语',
            customGlossary: [{ sourceTerm: '林默', targetTerm: 'John', category: '人名', locked: true }],
          },
          idempotencyKey: `r2-b09-${badMode}`,
        }),
      });
      const badSse = await badRes.text();
      assert.match(badSse, /event: error/, `${badMode} 对白未采用已锁定译名 John 时必须拦截报错`);
      assert.equal(await getCredits(), beforeBal, `${badMode} 拦截后积分必须全额退回`);
    }

    mockMode = 'trans_valid';
    const balBeforeOk = await getCredits();
    const goodTrRes = await fetch(`${base}/api/script/sessions/${trWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '',
        isAutoPrompt: true,
        taskType: 'single_translate',
        mainAgent: 'translate',
        materialIds: [trMat.id],
        translationConfig: {
          targetMarket: '北美',
          scriptLanguage: '简体中文',
          dialogueLanguage: '英语',
          promptLanguage: '英语',
          customGlossary: [{ sourceTerm: '林默', targetTerm: 'John', category: '人名', locked: true }],
        },
        idempotencyKey: 'r2-b09-valid',
      }),
    });
    const goodTrSse = await goodTrRes.text();
    assert.match(goodTrSse, /event: done/);
    assert.equal(await getCredits(), balBeforeOk - 5);

    // 4) B04/B11 建议项：多份字幕与配对文本含同时间同文条目时，服务端按条目去重，上游仅收到一次
    const tdProj = (
      (await (
        await fetch(`${base}/api/projects`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: '【工具】剧本拉片', kind: 'studio', style: '真人', description: '' }),
        })
      ).json()) as { project: { id: string } }
    ).project;
    const tdWs = (await (await fetch(`${base}/api/script/projects/${tdProj.id}/workspace`, { headers })).json()) as {
      activeSessionId: string;
    };
    const dupSrt = '1\n00:00:00,200 --> 00:00:01,800\n林默：重复字幕去重测试句';
    const subM1 = (
      (await (
        await fetch(`${base}/api/script/projects/${tdProj.id}/materials`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: 'a.srt', kind: 'subtitle', textContent: dupSrt }),
        })
      ).json()) as { material: { id: string } }
    ).material;
    const subM2 = (
      (await (
        await fetch(`${base}/api/script/projects/${tdProj.id}/materials`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: 'b.srt', kind: 'subtitle', textContent: `${dupSrt}\n\n2\n00:00:05,000 --> 00:00:06,000\n后句` }),
        })
      ).json()) as { material: { id: string } }
    ).material;

    mockMode = 'teardown_ok';
    const tdRes = await fetch(`${base}/api/script/sessions/${tdWs.activeSessionId}/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '',
        isAutoPrompt: true,
        taskType: 'video_teardown',
        mainAgent: 'teardown',
        materialIds: [subM1.id, subM2.id],
        videoPayload: {
          durationSec: 2,
          pairedSubtitleText: dupSrt,
          shots: [{ shotNumber: 1, startSec: 0, endSec: 2, durationSec: 2 }],
        },
        idempotencyKey: 'r2-sub-dedup',
      }),
    });
    assert.equal(tdRes.status, 200);
    await tdRes.text();
    const matchesInPrompt = lastUpstreamBody.match(/重复字幕去重测试句/g) ?? [];
    assert.equal(matchesInPrompt.length, 1, '多渠道传入的重复字幕条目必须去重，仅向上游发送 1 次');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

import { analyzeScriptManuscript, splitManuscriptIntoChapters, type BookChapterSlice } from './script-manuscript-core.ts';
import type { ScriptLineBlock } from './script-types.ts';
import { buildTeardownSrt, parseSubtitleText } from './video-audio-teardown-core.ts';
import type {
  DramaticHealthMetrics, GlossaryLockEntry, LineFitAssessment, NovelAdaptationPlan,
  NovelChapterPlanItem, PacingAlertItem, ScoringGenreTrack, SlopHitItem, SubtitleCue,
} from './four-tools-types.ts';

function rubric(
  genre: string, driver: string, pitfalls: string,
  focus: [string, string, string, string, string],
): string {
  const dimensions = ['开篇钩子', '冲突密度', '人设弧光', '台词潜台词质感', '付费卡点设计'];
  return [
    '【' + genre + '】观众付费动因是' + driver + '。常见劝退点包括' + pitfalls + '。',
    '按下列权重分配五维核查篇幅，保留原评分尺度与总分公式。逐项引用剧本原句和集场号。',
    ...dimensions.map((name, i) => name + focus[i] + '。'),
  ].join('\n');
}

export const SCORING_GENRE_RUBRICS: Record<ScoringGenreTrack, string> = {
  auto: rubric('自动识别题材', '追看主角如何兑现开篇承诺。先从主角欲望、核心阻力和集尾悬念判断主赛道，再说明判断依据',
    '题材承诺错位、反复铺垫却迟迟没有回报', [
      '（20%）核对首个事件承诺了哪类情绪回报', '（20%）追踪每次对抗让谁失去了什么',
      '（20%）核对人物的关键选择和代价', '（15%）区分人物口吻及言外诉求', '（25%）核对悬念与下一集兑现路径',
    ]),
  female_romance: rubric('女频情感／虐恋甜宠', '看关系失衡后的偏爱、追悔与女主主动选择',
    '用羞辱代替情感张力、误会只靠拒绝沟通、伤害无代价', [
      '（15%）找出打破亲密关系平衡的动作', '（20%）看每轮试探如何改变信任与主动权',
      '（25%）核对女主边界和对方修复关系的实际代价', '（15%）检查嘴硬与行动间的反差', '（25%）判断身份揭晓或关系抉择是否迫在眉睫',
    ]),
  male_counterattack: rubric('男频逆袭／战神都市', '看被低估的主角凭实力翻盘并夺回尊严',
    '连续受辱不反击、反派失智、靠临时外挂解围', [
      '（20%）核对受压处境和隐藏底牌', '（25%）逐次检查反制如何升级对手与赌注',
      '（15%）查验能力来源与出手动机', '（10%）判断挑衅和回应能否改变权力关系', '（30%）检查亮牌前的期待和亮牌后的新危机',
    ]),
  suspense_mystery: rubric('悬疑惊悚／反转脑洞', '验证推理、重读旧线索并追查迫近的危险',
    '故意隐瞒视点信息、巧合破案、结尾临时改规则', [
      '（25%）定位第一个违背常理且可验证的细节', '（20%）确认每条线索如何排除或推翻假设',
      '（15%）核对各人的动机和知情范围', '（10%）比对证词、隐瞒与行动矛盾', '（30%）检验反转有无前置证据及更紧迫的疑问',
    ]),
  urban_family: rubric('家庭伦理／年代世情', '追看真实利益纠葛中的公平、亲情与个人出路',
    '全员脸谱化、只吵不做、年代条件前后矛盾', [
      '（15%）看具体家事如何暴露利益分配', '（25%）查钱、照料和名分冲突的实际后果',
      '（25%）看亲属立场与时代约束下的艰难选择', '（15%）从称谓与家常话辨认权力变化', '（20%）确认家族秘密或分配决定将改写谁的生活',
    ]),
  overseas_vertical: rubric('海外付费竖屏短剧', '用首屏可读的强处境换取即时情绪回报，追看下一次身份或关系翻转',
    '需要长篇背景才能入戏、直译腔、付费后重复前情', [
      '（25%）查前三秒近景能否独立交代危机', '（20%）看短场内动作对抗与情绪兑现的间隔',
      '（10%）核对人物目标是否符合目标地区生活逻辑', '（15%）检查短句、称谓和潜台词能否自然说出口', '（30%）对照付费前的未完动作和下一集首屏回报',
    ]),
};

export function resolveGenreRubricPrompt(track: ScoringGenreTrack): string {
  return SCORING_GENRE_RUBRICS[track];
}

const slopPhrases: Record<SlopHitItem['category'], string[]> = {
  机器套话: [
    '眼神中闪过一丝', '眼底闪过一丝', '不易察觉的', '在这一刻展现得淋漓尽致', '仿佛在诉说着',
    '这一刻他终于明白', '如同一把利剑', '嘴角微微上扬', '深吸一口气', '久久不能平静',
  ],
  空泛情绪: [
    '空气仿佛凝固', '时间仿佛静止', '心中五味杂陈', '心中百感交集', '内心掀起了惊涛骇浪',
    '心中涌起一股', '难以言喻的', '心头一震', '心中一阵酸楚', '说不出的滋味',
  ],
  网文陈词: [
    '嘴角勾起一抹', '三分凉薄', '命运的齿轮', '瞳孔猛地一缩', '倒吸一口凉气',
    '邪魅一笑', '眸色一沉', '骨节分明的手指', '薄唇轻启', '浑身散发着',
  ],
};
const phraseCategories = new Map<string, SlopHitItem['category']>();
for (const category of Object.keys(slopPhrases) as SlopHitItem['category'][]) {
  for (const phrase of slopPhrases[category]) phraseCategories.set(phrase, category);
}
const slopPattern = new RegExp([...phraseCategories.keys()].join('|'), 'gu');
const cliffhanger = /[?？]|突然|猛然|骤然|竟然|反转|真相|揭开|曝光|揭穿|原来|没想到|倒计时|威胁|背叛|绑架|撞破|破门|闯入|枪声|开枪|刀光|爆炸|坠落|倒地|身亡|失踪|鲜血|撕毁|扇了|耳光|跪下|杀死|别动|住手|救命/u;
const hanCount = (text: string) => text.match(/\p{Script=Han}/gu)?.length ?? 0;

function locationOf(block: ScriptLineBlock) {
  const labels = [];
  if (block.episodeNumber !== undefined) labels.push('第' + block.episodeNumber + '集');
  if (block.sceneCode) labels.push(block.sceneCode + '场');
  return labels.join('·') || '第' + (block.lineIndex + 1) + '行';
}

export function analyzeDramaticHealth(content: string): DramaticHealthMetrics {
  const { blocks, stats } = analyzeScriptManuscript(content);
  const slopHits: SlopHitItem[] = [];
  const pacingAlerts: PacingAlertItem[] = [];
  let totalDialogues = 0;
  let totalActions = 0;
  let dialogueChars = 0;
  let maxDialogueChars = 0;
  let dialogueRun = 0;
  let hasBody = false;
  const ending: ScriptLineBlock[] = [];

  function alert(kind: PacingAlertItem['kind'], block: ScriptLineBlock, detail: string) {
    pacingAlerts.push({ kind, anchorId: block.anchorId, episodeScene: locationOf(block), detail });
  }
  function checkEnding() {
    const last = ending.at(-1);
    if (last && !ending.some(b => cliffhanger.test(b.dialogue ?? b.text))) {
      alert('weak_episode_ending', last, '集尾卡点偏弱，末两段未见明确冲突、反转或未解问题。');
    }
    ending.length = 0;
  }

  for (const block of blocks) {
    if (block.kind === 'episode_heading') checkEnding();
    if (block.kind !== 'dialogue') dialogueRun = 0;
    if (block.kind !== 'dialogue' && block.kind !== 'action' && block.kind !== 'paragraph') continue;
    if (!/[\p{L}\p{N}]/u.test(block.text)) continue;
    if (block.kind === 'paragraph' && /^(?:[（(【]?(?:本集完|本集结束|未完待续|全剧终)[）)】]?|(?:时间|地点|字数|说明|备注|场景|标题|集数|时长|出场人物)[：:].*)$/u.test(block.text.trim())) continue;
    hasBody = true;
    ending.push(block);
    if (ending.length > 2) ending.shift();
    for (const hit of block.text.matchAll(slopPattern)) {
      const phrase = hit[0];
      slopHits.push({
        phrase, category: phraseCategories.get(phrase)!, lineIndex: block.lineIndex, anchorId: block.anchorId,
        episodeScene: locationOf(block), snippet: block.text.slice(Math.max(0, hit.index - 16), hit.index + phrase.length + 16).trim(),
      });
    }
    if (block.kind === 'action') totalActions++;
    if (block.kind === 'dialogue') {
      totalDialogues++;
      const chars = hanCount(block.dialogue ?? '');
      dialogueChars += chars;
      maxDialogueChars = Math.max(maxDialogueChars, chars);
      if (chars > 50) alert('long_dialogue', block, '单句台词含 ' + chars + ' 个汉字，建议分句或用动作换气。');
      if (++dialogueRun === 5) alert('missing_action_run', block, '同场连续五句对白没有动作或视觉反应，注意站桩干聊。');
    }
  }
  checkEnding();
  const estimatedDurationSec = Math.round(dialogueChars / 4.2 + totalActions * 2.2 + Math.max(0, stats.sceneCount - 1) * 1.5);
  // 按段落密度折算扣分，避免同一质量的长篇仅因篇幅更长而失分更多。
  const penalty = slopHits.length * 3 + pacingAlerts.reduce((sum, a) => sum + (a.kind === 'weak_episode_ending' ? 8 : 5), 0);
  const scale = Math.max(1, (totalDialogues + totalActions) / 20, stats.episodeCount);
  return {
    totalDialogues, totalActions, actionToDialogueRatio: totalDialogues ? Math.round(totalActions * 100 / totalDialogues) / 100 : 0,
    estimatedDurationSec, maxDialogueChars, slopHits, pacingAlerts,
    healthScore100: hasBody ? Math.max(0, 100 - Math.round(penalty / scale)) : 0,
  };
}

export function formatDramaticHealthForPrompt(metrics: DramaticHealthMetrics): string {
  const m = metrics;
  return [
    '剧本体检参考分 ' + m.healthScore100 + '/100，预估演出 ' + m.estimatedDurationSec + ' 秒。',
    '对白 ' + m.totalDialogues + ' 句，动作 ' + m.totalActions + ' 处，动作对白比 ' + m.actionToDialogueRatio
      + '，最长台词 ' + m.maxDialogueChars + ' 个汉字。',
    '疑似套话 ' + m.slopHits.length + ' 处，节奏预警 ' + m.pacingAlerts.length + ' 处。以下为抽样，请结合原文复核。',
    ...m.slopHits.slice(0, 5).map(h => h.episodeScene + '（' + h.anchorId + '）' + h.category + '「' + h.phrase + '」'),
    ...m.pacingAlerts.slice(0, 5).map(a => a.episodeScene + '（' + a.anchorId + '）' + a.detail),
  ].join('\n');
}

// 记录原文边界，换行符留在前段中，保证按偏移拼接时保留原稿的所有字符。
function segmentNovel(content: string, maxBatchChars: number): BookChapterSlice[] {
  const target = Math.min(4500, maxBatchChars);
  const upper = Math.min(5000, maxBatchChars);
  const boundaries: { end: number; rank: number }[] = [];
  const breaks = /(?:[。！？!?…]+[”’」』）】"]*|\.(?=\s|$))[ \t]*(?:(?:\r\n?|\n)[ \t]*)*|(?:(?:\r\n?|\n)[ \t]*)+/gu;
  const firstText = content.search(/\S/u);
  for (const match of content.matchAll(breaks)) {
    if (match.index < firstText) continue;
    const count = match[0].match(/\r\n?|\n/gu)?.length ?? 0;
    boundaries.push({ end: match.index + match[0].length, rank: Math.min(count, 2) });
  }
  boundaries.push({ end: content.length, rank: 0 });
  const chapters: BookChapterSlice[] = [];
  let startOffset = 0;
  let startLine = 1;
  let cursor = 0;
  while (startOffset < content.length) {
    while (boundaries[cursor].end <= startOffset) cursor++;
    let endOffset = content.length;
    if (content.length - startOffset > upper) {
      // 优先目标长度附近的空行，其次自然段，最后用句末。单句超限时完整保留。
      endOffset = boundaries[cursor].end;
      let best = -Infinity;
      for (let j = cursor; j < boundaries.length; j++) {
        const { end, rank } = boundaries[j];
        const size = end - startOffset;
        if (size > upper) break;
        const score = (size >= target * 0.8 ? rank : 0) - Math.abs(size - target) / target;
        if (score > best) {
          endOffset = end;
          best = score;
        }
      }
    }
    const slice = content.slice(startOffset, endOffset);
    const newlines = slice.match(/\r\n?|\n/gu)?.length ?? 0;
    const chapter = chapters.length + 1;
    chapters.push({
      chapter, title: '第 ' + chapter + ' 段', content: slice, startLine,
      endLine: startLine + newlines - (/[\r\n]$/u.test(slice) ? 1 : 0),
      startOffset, endOffset, length: slice.length, summary: slice.trim().slice(0, 140),
    });
    startLine += newlines;
    startOffset = endOffset;
  }
  return chapters;
}

export function combineNormalizedNovelMaterials(texts: readonly string[]): string {
  return texts
    .map((t) => t.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim())
    .filter((t) => t.length > 0)
    .join('\n\n');
}

export function computeFullTextSignature(text: string): string {
  const norm = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  let fnv = 2166136261;
  let djb = 5381;
  for (let i = 0; i < norm.length; i++) {
    const code = norm.charCodeAt(i);
    fnv ^= code;
    fnv = Math.imul(fnv, 16777619);
    djb = (Math.imul(djb, 33) ^ code) | 0;
  }
  return `${norm.length}:${(fnv >>> 0).toString(36)}:${(djb >>> 0).toString(36)}`;
}

export function planNovelAdaptationBatches(
  content: string, fallbackTitle = '第 1 章', maxBatchChars = 12000,
): NovelAdaptationPlan {
  const limit = Number.isFinite(maxBatchChars) && maxBatchChars >= 1 ? Math.floor(maxBatchChars) : 12000;
  let chapters = splitManuscriptIntoChapters(content, fallbackTitle);
  let isAutoSegmented = false;
  if (chapters.length === 1 && chapters[0].length > Math.min(limit, 9000)) {
    const virtual = segmentNovel(content, limit);
    if (virtual.length > 1) {
      chapters = virtual;
      isAutoSegmented = true;
    }
  }
  const batches: NovelChapterPlanItem[] = [];
  for (let start = 0; start < chapters.length;) {
    const first = chapters[start];
    let end = start;
    let totalChars = first.length;
    while (end + 1 < chapters.length && totalChars + chapters[end + 1].length <= limit) {
      totalChars += chapters[++end].length;
    }
    const last = chapters[end];
    if (totalChars) {
      batches.push({
        batchIndex: batches.length + 1, startChapter: first.chapter, endChapter: last.chapter,
        titleRange: first === last ? first.title : first.title + ' 至 ' + last.title,
        totalChars, suggestedEpisodes: Math.max(1, Math.round(totalChars / 3000)),
      });
    }
    start = end + 1;
  }
  return { chapters, batches, isAutoSegmented };
}

const genericSpeaker = /^(?:旁白|众人|众|画外音|内心独白|独白|男主角?|女主角?|男女主|男声|女声|路人[甲乙丙丁]?|群众|所有人|男|女|OS|VO)$/iu;
const titleSuffix = /(?:总|爷|夫人|医生|少|总裁|小姐|先生|太太|老师|董事长|教授|律师|警官)$/u;

export function extractCandidateGlossaryTerms(content: string, limit = 24): GlossaryLockEntry[] {
  const parsedSubCues = content.includes('-->') ? parseSubtitleText(content) : [];
  const normalizedForScan = parsedSubCues.length
    ? parsedSubCues.map(c => (c.speaker ? `${c.speaker}：${c.text}` : c.text)).join('\n')
    : content.replace(/^\s*\[\d+(?:\.\d+)?s\s*-\s*\d+(?:\.\d+)?s\]\s*/gmu, '');
  const { blocks } = analyzeScriptManuscript(normalizedForScan);
  const candidates = new Map<string, { category: GlossaryLockEntry['category']; count: number; cast: boolean }>();
  function record(term: string, category: GlossaryLockEntry['category'], cast = false) {
    if (!term || genericSpeaker.test(term)) return;
    const previous = candidates.get(term);
    if (previous) {
      previous.count++;
      previous.cast ||= cast;
    } else {
      candidates.set(term, { category, count: 1, cast });
    }
  }
  function person(raw: string, cast: boolean) {
    const role = /^([^（(]+)[（(]([^）)]+)[）)]/u.exec(raw);
    const name = role && genericSpeaker.test(role[1]) ? role[2] : raw.replace(/[（(].*$/u, '').trim();
    if (!/^[\p{L}·]{1,16}$/u.test(name)) return;
    record(name, titleSuffix.test(name) ? '称谓' : '人名', cast);
  }
  const titles = /(?:欧阳|司马|慕容|上官|南宫|诸葛|[\p{Script=Han}A-Z])(?:总裁|董事长|夫人|医生|小姐|先生|太太|老师|教授|律师|警官|总|爷|少)/gu;
  for (const block of blocks) {
    if (block.kind === 'cast_line') {
      const names = block.text.replace(/^\s*人物[：:]/u, '').split(/[\s、,，/；;|]+/u);
      for (const name of names) person(name, true);
      continue;
    }
    if (block.speaker) person(block.speaker, false);
    // 单独统计对白正文，避免重复累计冒号前已提取的称谓。
    for (const match of (block.dialogue ?? block.text).matchAll(titles)) {
      if (/^(?:[我你他她它们这那也又还就都可很太不多至缺减极更最甚几稀较]|爷爷|太太)/u.test(match[0])) continue;
      record(match[0], '称谓');
    }
  }
  for (const match of normalizedForScan.matchAll(/《([^《》\r\n]{1,32})》/gu)) record(match[1].trim(), '专有名词');
  for (const match of normalizedForScan.matchAll(/([\p{Script=Han}]{1,6}?(?:集团|公司|医院|大学|酒店|基金会|研究所))/gu)) {
    const term = match[1].replace(/^.*(?:来到|走进|前往|回到|在|到|去|是|的|了|给|和)/u, '');
    if (term.length > 2) record(term, '专有名词');
  }
  return [...candidates.entries()]
    .filter(([, item]) => item.cast || item.count >= 2)
    .sort(([, a], [, b]) => Number(b.cast) - Number(a.cast) || b.count - a.count)
    .slice(0, Math.max(0, limit))
    .map(([sourceTerm, item]) => ({ sourceTerm, targetTerm: '', category: item.category }));
}

// 配音语速仅用于译前估算。按词计的语种同时限制字母数，避免长单词被当作一个短音节。
function speakingRate(language: string) {
  const name = language.trim().toLowerCase().split(/[-_]/u)[0];
  switch (name) {
    case '西班牙语': case 'es': case 'spanish': return { words: 2.9, chars: 13.5 };
    case '葡萄牙语': case 'pt': case 'portuguese': return { words: 2.7, chars: 12.5 };
    case '印尼语': case '印度尼西亚语': case 'id': case 'indonesian': return { words: 2.5, chars: 13 };
    case '阿拉伯语': case 'ar': case 'arabic': return { words: 2.3, chars: 10 };
    case '日语': case 'ja': case 'japanese': return { words: 0, chars: 6 };
    case '韩语': case 'ko': case 'korean': return { words: 0, chars: 5 };
    case '泰语': case 'th': case 'thai': return { words: 0, chars: 9 };
    default: return { words: 2.6, chars: 12 };
  }
}

function readingSeconds(text: string, rate: ReturnType<typeof speakingRate>) {
  const chars = text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  const words = rate.words ? text.match(/[\p{L}\p{N}\p{M}]+(?:['’][\p{L}\p{N}\p{M}]+)*/gu)?.length ?? 0 : 0;
  return Math.max(chars / rate.chars, rate.words ? words / rate.words : 0);
}

function sourceSeconds(text: string) {
  const other = text.replace(/\p{Script=Han}/gu, ' ');
  return Math.max(0.8, hanCount(text) / 4.2 + readingSeconds(other, speakingRate('英语')));
}

export function evaluateTranslationLineFit(
  sourceText: string, localizedText: string, targetLanguage: string, durationSec?: number,
): LineFitAssessment {
  const available = durationSec && durationSec > 0 && Number.isFinite(durationSec) ? durationSec : sourceSeconds(sourceText);
  const rate = speakingRate(targetLanguage);
  const ratio = Math.round(readingSeconds(localizedText, rate) / available * 100) / 100;
  const status = ratio <= 1.18 ? 'fit' : ratio <= 1.38 ? 'slightly_long' : 'overlong';
  const extra = Math.round((ratio - 1) * 100);
  const hint = status === 'fit' ? '口型时长匹配' : '译文偏长约 ' + extra + '%，' + (status === 'overlong' ? '建议压缩或拆句' : '配音建议精简');
  return { ratio, maxRecommendedChars: Math.max(1, Math.floor(available * rate.chars)), status, hint };
}

function normalizeForCueMatch(text: string): string {
  return text.replace(/^(?:\[[^\]\n]{1,24}\]\s*[：:]?|[\p{L}\p{M}·.' -]{1,16}[：:])\s*/u, '').replace(/[\s\p{P}]/gu, '').toLowerCase();
}

function scoreCueTextMatch(lineSource: string, cueText: string): number {
  const a = normalizeForCueMatch(lineSource);
  const b = normalizeForCueMatch(cueText);
  if (!a || !b) return 0;
  if (a === b) return 1000;
  const minLen = Math.min(a.length, b.length);
  const maxLen = Math.max(a.length, b.length);
  // 短至 1–3 字的词句（如「开门」与「别开门」）仅接受精确匹配，严禁被否定前缀子串抢占
  if (minLen <= 3) return 0;
  if ((b.includes(a) || a.includes(b)) && minLen / maxLen >= 0.6) {
    return 750 + Math.round((minLen / maxLen) * 100);
  }
  const counts = new Map<string, number>();
  for (const ch of a) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let shared = 0;
  for (const ch of b) {
    const left = counts.get(ch) ?? 0;
    if (left > 0) {
      shared++;
      counts.set(ch, left - 1);
    }
  }
  const dice = (2 * shared) / (a.length + b.length);
  return dice >= 0.65 ? Math.round(dice * 700) : 0;
}

/**
 * 严格按原文单调顺序执行全局最优对齐（动态规划优先精确匹配，杜绝前序模糊子串抢占后序精确锚点，且绝不因等条数错配无关字幕）。
 */
export function alignTranslationLinesWithCues<
  T extends { sourceText: string; startSec?: number; endSec?: number },
>(
  lines: readonly T[],
  cues: readonly SubtitleCue[],
): { lines: T[]; matchedCount: number; hasMatchedTimeline: boolean } {
  const valid = cues.filter(
    c => Number.isFinite(c.startSec) && Number.isFinite(c.endSec) && c.startSec >= 0 && c.endSec > c.startSec,
  );
  const M = lines.length;
  const N = valid.length;
  if (!M || !N || M > N) {
    return { lines: lines.map(l => ({ ...l })), matchedCount: 0, hasMatchedTimeline: false };
  }

  const NEG_INF = -1e9;
  const dp: Int32Array[] = Array.from({ length: M }, () => new Int32Array(N).fill(NEG_INF));
  const prevIdx: Int32Array[] = Array.from({ length: M }, () => new Int32Array(N).fill(-1));

  for (let j = 0; j <= N - M; j++) {
    const sc = scoreCueTextMatch(lines[0].sourceText, valid[j].text);
    if (sc > 0) dp[0][j] = sc;
  }

  for (let i = 1; i < M; i++) {
    let bestPrevScore = NEG_INF;
    let bestPrevJ = -1;
    const maxJ = N - (M - i);
    for (let j = i; j <= maxJ; j++) {
      if (dp[i - 1][j - 1] > bestPrevScore) {
        bestPrevScore = dp[i - 1][j - 1];
        bestPrevJ = j - 1;
      }
      if (bestPrevScore <= 0) continue;
      const sc = scoreCueTextMatch(lines[i].sourceText, valid[j].text);
      if (sc > 0) {
        dp[i][j] = bestPrevScore + sc;
        prevIdx[i][j] = bestPrevJ;
      }
    }
  }

  let bestFinalScore = NEG_INF;
  let bestFinalJ = -1;
  for (let j = M - 1; j < N; j++) {
    if (dp[M - 1][j] > bestFinalScore) {
      bestFinalScore = dp[M - 1][j];
      bestFinalJ = j;
    }
  }

  if (bestFinalScore <= 0 || bestFinalJ < 0) {
    return { lines: lines.map(l => ({ ...l })), matchedCount: 0, hasMatchedTimeline: false };
  }

  const chosenCueIndices = new Array<number>(M);
  let curJ = bestFinalJ;
  for (let i = M - 1; i >= 0; i--) {
    chosenCueIndices[i] = curJ;
    curJ = prevIdx[i][curJ];
  }

  const aligned = lines.map((line, idx) => {
    const hit = valid[chosenCueIndices[idx]];
    return {
      ...line,
      startSec: Math.round(hit.startSec * 1000) / 1000,
      endSec: Math.round(hit.endSec * 1000) / 1000,
    };
  });
  return {
    lines: aligned,
    matchedCount: M,
    hasMatchedTimeline: true,
  };
}

export function buildTranslatedSrt(
  lines: readonly { speaker?: string; sourceText: string; localizedText: string; startSec?: number; endSec?: number }[],
  options: { bilingual?: boolean; cues?: readonly SubtitleCue[] } = {},
): string {
  const withCues = options.cues?.length ? alignTranslationLinesWithCues(lines, options.cues).lines : lines;
  let cursor = 0;
  const shots = withCues.map((line, i) => {
    const source = line.sourceText.trim();
    const translated = line.localizedText.trim();
    const hasOwnTiming =
      typeof line.startSec === 'number' &&
      typeof line.endSec === 'number' &&
      Number.isFinite(line.startSec) &&
      Number.isFinite(line.endSec) &&
      line.startSec >= 0 &&
      line.endSec > line.startSec;
    const startSec = hasOwnTiming ? line.startSec! : cursor;
    const endSec = hasOwnTiming ? line.endSec! : startSec + sourceSeconds(source || translated);
    cursor = Math.max(cursor, endSec);
    const dialogue = options.bilingual && translated && source ? translated + '\n' + source : translated;
    return { shotNumber: i + 1, startSec, endSec, dialogue, speakerHint: line.speaker };
  });
  return buildTeardownSrt(shots);
}

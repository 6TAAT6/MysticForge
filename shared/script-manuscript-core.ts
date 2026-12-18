/**
 * 前后端同构的剧本标准格式解析、章节目录提取、原句锚点定位与分集章节切分纯函数（零 Node 依赖）。
 */
import type {
  EpisodeCharStat,
  ScriptLineBlock,
  ScriptTextStats,
  ScriptTocItem,
} from './script-types.ts';

const EPISODE_PATTERN = /^第\s*([0-9零一二三四五六七八九十百]+)\s*集(?:\s+.*)?$/u;
const SCENE_PATTERN = /^(\d+)\s*[-－]\s*(\d+)(?:\s*场)?\s+(.+)$/u;
const METADATA_KEYS = new Set([
  '人物',
  '时间',
  '地点',
  '字数',
  '说明',
  '备注',
  '场景',
  '标题',
  '集数',
  '时长',
  '出场人物',
]);

export function parseChineseEpisodeNumber(value: string): number {
  let total = 0;
  let digits = 0;
  for (const char of value) {
    if (char === '十' || char === '百') {
      total += (digits || 1) * (char === '十' ? 10 : 100);
      digits = 0;
    } else {
      digits = digits * 10 + (/[0-9]/.test(char) ? Number(char) : '零一二三四五六七八九'.indexOf(char));
    }
  }
  return total + digits;
}

function classifyBodyLine(block: ScriptLineBlock, text: string): void {
  if (/^人物[：:]\s*.+$/u.test(text)) {
    block.kind = 'cast_line';
  } else if (/^△\s*.+$/u.test(text)) {
    block.kind = 'action';
  } else if (/^#{1,4}\s+.+$/u.test(text)) {
    block.kind = 'section_heading';
  } else {
    const speech = /^([^\s：:△#]{1,16})[：:]\s*(?:[（(]([^）)]+)[）)]\s*)?(.+)$/u.exec(text);
    if (speech && !METADATA_KEYS.has(speech[1])) {
      block.kind = 'dialogue';
      block.speaker = speech[1];
      if (speech[2]) block.stageDirection = speech[2];
      block.dialogue = speech[3];
    }
  }
}

export function analyzeScriptManuscript(content: string): {
  stats: ScriptTextStats;
  toc: ScriptTocItem[];
  blocks: ScriptLineBlock[];
} {
  const lines = content ? content.split(/\r\n?|\n/) : [];
  const stats: ScriptTextStats = {
    hanCharacters: 0,
    netCharacters: 0,
    lineCount: lines.length,
    episodeCount: 0,
    sceneCount: 0,
    episodes: [],
  };
  const toc: ScriptTocItem[] = [];
  const blocks: ScriptLineBlock[] = [];
  const anchors = new Set<string>();
  let episode: EpisodeCharStat | undefined;
  let sceneCode: string | undefined;

  for (const [lineIndex, original] of lines.entries()) {
    const text = original.trim();
    if (!text) continue;
    const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
    const net = text.match(/\S/gu)?.length ?? 0;
    stats.hanCharacters += han;
    stats.netCharacters += net;

    const block: ScriptLineBlock = {
      lineIndex,
      anchorId: `L${lineIndex + 1}`,
      kind: 'paragraph',
      text: original,
    };
    const heading = EPISODE_PATTERN.exec(text);
    const scene = SCENE_PATTERN.exec(text);

    if (heading) {
      const episodeNumber = parseChineseEpisodeNumber(heading[1]);
      episode = { episodeNumber, title: text, hanCharacters: 0, netCharacters: 0, sceneCount: 0 };
      stats.episodes.push(episode);
      sceneCode = undefined;
      block.kind = 'episode_heading';
      block.anchorId = `ep${episodeNumber}`;
    } else {
      if (episode) {
        episode.hanCharacters += han;
        episode.netCharacters += net;
      }
      if (scene) {
        sceneCode = `${scene[1]}-${scene[2]}`;
        stats.sceneCount++;
        if (episode) episode.sceneCount++;
        block.kind = 'scene_heading';
        block.anchorId = `sc${sceneCode}`;
      } else {
        classifyBodyLine(block, text);
      }
    }

    if (episode) block.episodeNumber = episode.episodeNumber;
    if (sceneCode) block.sceneCode = sceneCode;
    if (anchors.has(block.anchorId)) block.anchorId += `-L${lineIndex + 1}`;
    anchors.add(block.anchorId);
    blocks.push(block);

    const level = heading ? 'episode' : scene ? 'scene' : block.kind === 'section_heading' ? 'section' : null;
    if (level) {
      const item: ScriptTocItem = {
        anchorId: block.anchorId,
        lineIndex,
        level,
        label: text.replace(/^#+\s+/, ''),
      };
      if (episode) item.episodeNumber = episode.episodeNumber;
      if (sceneCode) item.sceneCode = sceneCode;
      toc.push(item);
    }
  }
  stats.episodeCount = stats.episodes.length;
  return { stats, toc, blocks };
}

export function locateQuoteAnchorInBlocks(
  blocks: readonly ScriptLineBlock[],
  quote: string,
  episodeSceneHint = '',
): { anchorId: string; lineIndex: number; matchedText: string } | null {
  if (!quote.trim()) return null;
  const scene = /(\d+)\s*[-－]\s*(\d+)/.exec(episodeSceneHint);
  const episode = /第\s*([0-9零一二三四五六七八九十百]+)\s*集/u.exec(episodeSceneHint);
  const episodeNumber = episode && parseChineseEpisodeNumber(episode[1]);
  const sceneCode = scene && `${scene[1]}-${scene[2]}`;
  const normalize = (text: string) => text.replace(/[\p{P}\s]/gu, '');
  const needle = normalize(quote);

  function find(lines: readonly ScriptLineBlock[]) {
    return (
      lines.find((line) => line.text.includes(quote)) ??
      (needle ? lines.find((line) => normalize(line.text).includes(needle)) : undefined)
    );
  }

  const local =
    (scene || episode) &&
    blocks.filter(
      (line) => (!scene || line.sceneCode === sceneCode) && (!episode || line.episodeNumber === episodeNumber),
    );
  const match = (local && find(local)) ?? find(blocks);
  return match ? { anchorId: match.anchorId, lineIndex: match.lineIndex, matchedText: match.text } : null;
}

export function locateQuoteAnchor(
  content: string,
  quote: string,
  episodeSceneHint = '',
): { anchorId: string; lineIndex: number; matchedText: string } | null {
  if (!quote.trim()) return null;
  const { blocks } = analyzeScriptManuscript(content);
  return locateQuoteAnchorInBlocks(blocks, quote, episodeSceneHint);
}

export interface BookChapterSlice {
  chapter: number;
  title: string;
  content: string;
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
  length: number;
  summary: string;
}

/**
 * 将剧本或大纲按集或一级标题切分为章节列表（供智能画布书稿索引与章节读取复用）。
 */
export function splitManuscriptIntoChapters(content: string, fallbackTitle = '第 1 集'): BookChapterSlice[] {
  const lines = content ? content.split(/\r\n?|\n/) : [];
  if (!lines.length || !content.trim()) {
    return [
      {
        chapter: 1,
        title: fallbackTitle,
        content: '',
        startLine: 1,
        endLine: 1,
        startOffset: 0,
        endOffset: 0,
        length: 0,
        summary: '',
      },
    ];
  }

  const lineOffsets: number[] = [];
  let cursor = 0;
  for (const line of lines) {
    lineOffsets.push(cursor);
    cursor += line.length + 1;
  }

  const starts: Array<{ lineIdx: number; title: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (EPISODE_PATTERN.test(t) || /^#{1,2}\s+.+$/u.test(t) || /^第\s*[0-9零一二三四五六七八九十百]+\s*章/u.test(t)) {
      starts.push({ lineIdx: i, title: t.replace(/^#+\s+/, '') });
    }
  }

  if (!starts.length) {
    return [
      {
        chapter: 1,
        title: fallbackTitle,
        content,
        startLine: 1,
        endLine: lines.length,
        startOffset: 0,
        endOffset: content.length,
        length: content.length,
        summary: content.trim().slice(0, 140),
      },
    ];
  }

  return starts.map((st, idx) => {
    const endIdx = idx + 1 < starts.length ? starts[idx + 1].lineIdx - 1 : lines.length - 1;
    const rawSlice = lines.slice(st.lineIdx, endIdx + 1).join('\n');
    const sliceText = rawSlice.trim();
    const startOffset = lineOffsets[st.lineIdx] ?? 0;
    const endOffset = Math.min(content.length, startOffset + rawSlice.length);
    return {
      chapter: idx + 1,
      title: st.title,
      content: sliceText,
      startLine: st.lineIdx + 1,
      endLine: Math.max(st.lineIdx + 1, endIdx + 1),
      startOffset,
      endOffset,
      length: sliceText.length,
      summary: sliceText.slice(0, 140),
    };
  });
}

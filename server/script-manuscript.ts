import { crc32, inflateRawSync } from 'node:zlib';
import { AppError } from './db.ts';
import type { TeardownShotAnalysis } from '../shared/script-types.ts';
import {
  analyzeScriptManuscript,
  locateQuoteAnchor,
  locateQuoteAnchorInBlocks,
  splitManuscriptIntoChapters,
} from '../shared/script-manuscript-core.ts';

export {
  analyzeScriptManuscript,
  locateQuoteAnchor,
  locateQuoteAnchorInBlocks,
  splitManuscriptIntoChapters,
};

const scenePattern = /^(\d+)\s*[-－]\s*(\d+)(?:\s*场)?\s+(.+)$/u;

interface ShotUnit {
  label: string;
  description: string;
}

function manuscriptShots(manuscript: string): ShotUnit[] {
  const { blocks } = analyzeScriptManuscript(manuscript);
  const hasScenes = blocks.some(block => block.kind === 'scene_heading');
  const shots: ShotUnit[] = [];
  let scene = '';
  let cast = '';
  let lines: string[] = [];
  function finish() {
    if (lines.length || scene) {
      shots.push({ label: scene || '动作与对白', description: [scene, cast, ...lines].filter(Boolean).join('\n') });
    }
    lines = [];
  }
  for (const block of blocks) {
    const text = block.text.trim();
    if (block.kind === 'episode_heading' || block.kind === 'scene_heading') {
      finish();
      cast = '';
      const header = scenePattern.exec(text);
      scene = header ? block.sceneCode + '场 ' + header[3].replace(/\s+/gu, ' ') : '';
    } else if (block.kind === 'cast_line') {
      cast = text;
    } else if (block.kind === 'action' || block.kind === 'dialogue'
      || (block.kind === 'paragraph' && (!hasScenes || scene || lines.length))) {
      if (!scene && block.kind === 'action') finish();
      lines.push(text);
    }
  }
  finish();
  return shots;
}

export function buildCanvasFlowFromScript(input: {
  projectId: string; title: string; manuscript?: string; shots?: TeardownShotAnalysis[];
  assets?: Array<{ id: string; name: string; category: string; description: string }>;
}): { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>>; shotCount: number } {
  const units = input.shots?.length ? input.shots.map(shot => ({
    label: shot.timeRange + ' · ' + shot.shotScale,
    description: [
      '景别与动作：' + shot.shotScale + '，' + shot.visualAction,
      '台词参考：' + shot.dialogue, '情绪：' + shot.emotionScore + '分，' + shot.hookOrBeat,
    ].join('\n'),
  })) : manuscriptShots(input.manuscript ?? '');

  const nodes: Array<Record<string, unknown>> = [];
  const edges: Array<Record<string, unknown>> = [];
  function node(key: string, kind: 'text' | 'image', label: string, prompt: string, x: number, y: number) {
    const id = input.projectId + '-' + key;
    nodes.push({ id, type: 'taskNode', position: { x, y }, data: { kind, label, prompt } });
    return id;
  }
  function connect(source: string, target: string) {
    edges.push({ id: input.projectId + '-edge-' + edges.length, source, target });
  }
  let previous = node('overview', 'text', input.title,
    input.manuscript?.trim() || units.map(unit => unit.label + '\n' + unit.description).join('\n\n') || input.title, 0, 0);
  const assets = (input.assets ?? []).filter(asset =>
    ['人设', '场景', '道具'].includes(asset.category) && asset.name.trim());
  const references = new Map<string, string>();
  for (const [index, unit] of units.entries()) {
    const matched = assets.filter(asset => unit.description.includes(asset.name));
    for (const asset of matched) {
      if (!references.has(asset.id)) {
        const id = node('asset-' + asset.id, 'text', asset.category + ' · ' + asset.name, asset.description,
          0, (references.size + 1) * 600);
        references.set(asset.id, id);
      }
    }
    const label = '镜 #' + String(index + 1).padStart(2, '0') + ' · ' + unit.label;
    const prompt = [
      '画面构图：突出主体与环境的空间关系，延续相邻镜头的视线和光向。',
      '人物外观与场景一致性：' + (matched.map(asset => asset.name + '（' + asset.description + '）').join('、')
        || '保持人物穿着、道具位置与场景陈设连贯。'),
      '动作神态与台词参考：', unit.description,
    ].join('\n');
    const id = node('shot-' + (index + 1), 'image', label, prompt, (index % 3 + 1) * 520, Math.floor(index / 3) * 600);
    connect(previous, id);
    for (const asset of matched) connect(references.get(asset.id)!, id);
    previous = id;
  }
  return { nodes, edges, shotCount: units.length };
}

const maxDocumentBytes = 25 * 1024 * 1024;

function invalidDocx(): never {
  throw new AppError(400, '无法解析该 Word 文档，请确认是有效的 .docx 文件');
}

function readDocumentXml(zip: Buffer): string {
  if (zip.readUInt32LE(0) !== 0x04034b50) invalidDocx();
  // 从有效注释长度内找目录尾，数据描述符模式的大小以中央目录为准。
  let end = zip.length - 22;
  const limit = Math.max(0, end - 0xffff);
  while (end >= limit && (zip.readUInt32LE(end) !== 0x06054b50 || end + 22 + zip.readUInt16LE(end + 20) !== zip.length)) {
    end--;
  }
  if (end < limit || zip.readUInt32LE(end + 4) !== 0) invalidDocx();
  const count = zip.readUInt16LE(end + 10);
  const directory = zip.readUInt32LE(end + 16);
  if (count !== zip.readUInt16LE(end + 8) || directory + zip.readUInt32LE(end + 12) !== end) invalidDocx();
  let cursor = directory;
  let document: Buffer | undefined;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || zip.readUInt32LE(cursor) !== 0x02014b50) invalidDocx();
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const checksum = zip.readUInt32LE(cursor + 16);
    const size = zip.readUInt32LE(cursor + 20);
    const rawSize = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLength);
    const local = zip.readUInt32LE(cursor + 42);
    cursor += 46 + nameLength + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32);
    if (cursor > end || local + 30 > directory || zip.readUInt32LE(local) !== 0x04034b50
      || zip.readUInt16LE(local + 6) !== flags || zip.readUInt16LE(local + 8) !== method
      || zip.readUInt16LE(local + 26) !== nameLength
      || !name.equals(zip.subarray(local + 30, local + 30 + nameLength))) invalidDocx();
    const start = local + 30 + nameLength + zip.readUInt16LE(local + 28);
    if (start + size > directory) invalidDocx();
    if (name.toString() !== 'word/document.xml') continue;
    if (document || (flags & 1) || rawSize > maxDocumentBytes || (method !== 0 && method !== 8)) invalidDocx();
    if (!(flags & 8) && (zip.readUInt32LE(local + 14) !== checksum
      || zip.readUInt32LE(local + 18) !== size || zip.readUInt32LE(local + 22) !== rawSize)) invalidDocx();
    const data = zip.subarray(start, start + size);
    document = method === 0 ? data : inflateRawSync(data, { maxOutputLength: maxDocumentBytes });
    if (document.length !== rawSize || crc32(document) !== checksum) invalidDocx();
  }
  if (cursor !== end || !document) invalidDocx();
  return new TextDecoder('utf-8', { fatal: true }).decode(document);
}

const entities: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decodeXml(text: string) {
  return text.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[\da-fA-F]+);|&/g, (_, key: string) => {
    if (!key) invalidDocx();
    if (key[0] !== '#') return entities[key];
    const code = key[1] === 'x' ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
    if ((code < 32 && ![9, 10, 13].includes(code)) || (code >= 0xd800 && code <= 0xdfff)
      || code === 0xfffe || code === 0xffff) invalidDocx();
    return String.fromCodePoint(code);
  });
}

function paragraphsFromXml(xml: string): string {
  // 仅收集正文文本，忽略域指令、格式属性、注释等内容，不解析外部实体。
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u.test(xml)) invalidDocx();
  const tokens = /<\?[^?]*\?>|<!--[\s\S]*?-->|<(\/?)([\w:.-]+)(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?>|[^<]+/gy;
  const stack: string[] = [];
  const parts: string[] = [];
  let hasBody = false;
  let paragraphs = 0;
  let depth = 0;
  while (tokens.lastIndex < xml.length) {
    const token = tokens.exec(xml);
    if (!token) invalidDocx();
    const [raw, closing, name] = token;
    if (!name) {
      if (raw.startsWith('<')) continue;
      if (!stack.length && raw.trim()) invalidDocx();
      if (depth && stack.at(-1) === 'w:t') parts.push(decodeXml(raw));
      continue;
    }
    if (closing) {
      if (stack.pop() !== name) invalidDocx();
      if (name === 'w:p') depth--;
      continue;
    }
    const empty = raw.endsWith('/>');
    if (!stack.length && (name !== 'w:document' || empty || hasBody)) invalidDocx();
    if (name === 'w:body') {
      if (stack.length !== 1 || hasBody) invalidDocx();
      hasBody = true;
    }
    if (name === 'w:p') {
      if (stack[1] !== 'w:body') invalidDocx();
      if (paragraphs++) parts.push('\n');
      if (!empty) depth++;
    } else if (depth && name === 'w:tab') {
      parts.push('\t');
    } else if (depth && (name === 'w:br' || name === 'w:cr')) {
      parts.push('\n');
    }
    if (!empty) stack.push(name);
  }
  if (stack.length || !hasBody) invalidDocx();
  return parts.join('');
}

export function extractDocxPlainText(docxBuffer: Buffer): string {
  try {
    return paragraphsFromXml(readDocumentXml(docxBuffer));
  } catch {
    return invalidDocx();
  }
}

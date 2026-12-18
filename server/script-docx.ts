import { deflateRawSync } from 'node:zlib';
import type { ScriptDocumentKind, ScriptLineBlock } from '../shared/script-types.ts';
import { analyzeScriptManuscript } from './script-manuscript.ts';

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return value;
});

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

function pack(parts: Record<string, string>): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  let directorySize = 0;
  const entries = Object.entries(parts);
  for (const [path, xml] of entries) {
    const name = Buffer.from(path);
    const raw = Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + xml);
    const compressed = deflateRawSync(raw);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(0x21, 12); // ZIP 日期从 1980 年 1 月 1 日起算。
    header.writeUInt32LE(crc32(raw), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(name.length, 26);
    files.push(header, name, compressed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    header.copy(entry, 6, 4);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, name);
    offset += header.length + name.length + compressed.length;
    directorySize += entry.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, ...directory, end]);
}

function escapeXml(text: string): string {
  return text.replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const pkg = 'http://schemas.openxmlformats.org/package/2006';
const fonts = '<w:rFonts w:ascii="SimSun" w:hAnsi="SimSun" w:eastAsia="宋体" w:cs="SimSun"/>';
const styles = `<w:styles xmlns:w="${word}">
  <w:docDefaults>
    <w:rPrDefault><w:rPr>${fonts}<w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:rPrDefault>
    <w:pPrDefault><w:pPr><w:spacing w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="正文"/></w:style>
</w:styles>`;

function paragraph(line: string, block: ScriptLineBlock | undefined, nextLine?: string): string {
  const heading = /^(#{1,4})\s+(.+)$/.exec(line.trim());
  const episode = block?.kind === 'episode_heading';
  const scene = block?.kind === 'scene_heading' || block?.kind === 'cast_line';
  const speech = block?.kind === 'action' || block?.kind === 'dialogue';
  const bold = episode || scene || heading;
  const level = heading ? heading[1].length - 1 : undefined;
  const size = episode ? 28 : level === undefined ? 24 : 32 - level * 2;
  const before = episode || heading ? 240 : 0;
  const after = nextLine?.trim() === '' ? 0 : episode || speech ? 240 : heading ? 120 : 0;
  const text = escapeXml(line).replaceAll('\t', '</w:t><w:tab/><w:t xml:space="preserve">');
  return `<w:p><w:pPr>${bold ? '<w:keepNext/>' : ''}
    <w:spacing w:before="${before}" w:after="${after}"/><w:jc w:val="${episode ? 'center' : 'left'}"/>
    ${level === undefined ? '' : `<w:outlineLvl w:val="${level}"/>`}</w:pPr>
    <w:r><w:rPr>${fonts}${bold ? '<w:b/>' : ''}<w:sz w:val="${size}"/></w:rPr>
    <w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
}

export function buildManuscriptDocx(input: { title: string; kind: ScriptDocumentKind; content: string }): Buffer {
  const blocks = input.kind === 'script' ? analyzeScriptManuscript(input.content).blocks : [];
  const byLine = new Map(blocks.map(block => [block.lineIndex, block]));
  const lines = input.content.split(/\r\n?|\n/);
  const body = lines.map((line, index) => paragraph(line, byLine.get(index), lines[index + 1])).join('');
  return pack({
    '[Content_Types].xml': `<Types xmlns="${pkg}/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
    </Types>`,
    '_rels/.rels': `<Relationships xmlns="${pkg}/relationships">
      <Relationship Id="rId1" Type="${rel}/officeDocument" Target="word/document.xml"/>
      <Relationship Id="rId2" Type="${pkg}/relationships/metadata/core-properties" Target="docProps/core.xml"/>
    </Relationships>`,
    'docProps/core.xml': `<cp:coreProperties xmlns:cp="${pkg}/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <dc:title>${escapeXml(input.title)}</dc:title></cp:coreProperties>`,
    'word/_rels/document.xml.rels': `<Relationships xmlns="${pkg}/relationships">
      <Relationship Id="rId1" Type="${rel}/styles" Target="styles.xml"/>
      <Relationship Id="rId2" Type="${rel}/footer" Target="footer1.xml"/>
    </Relationships>`,
    'word/styles.xml': styles,
    'word/document.xml': `<w:document xmlns:w="${word}" xmlns:r="${rel}"><w:body>${body}
      <w:sectPr><w:footerReference w:type="default" r:id="rId2"/>
        <w:pgSz w:w="11906" w:h="16838"/>
        <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>
      </w:sectPr></w:body></w:document>`,
    'word/footer1.xml': `<w:ftr xmlns:w="${word}"><w:p><w:pPr><w:jc w:val="center"/></w:pPr>
      <w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p></w:ftr>`,
  });
}

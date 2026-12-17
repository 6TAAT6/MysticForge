"""将已复制的小说章节索引规则接入独立工作台，不读取任何正式运行路径。"""

from functools import lru_cache
import importlib.util
import os
from pathlib import Path
import re
import hashlib


NATIVE_SCRIPT = Path('formal/extensions/jubao-drama/skills/jubao-agent-novel-adaptation/references/modules/short-drama-novel-analyze/scripts/novel_index.py')


@lru_cache(maxsize=1)
def _native_index():
    default_root = Path(__file__).resolve().parents[1] / 'docs/workflow-rules'
    rules_root = Path(os.environ.get('WORKFLOW_RULES_DIR') or default_root).resolve()
    source = rules_root / NATIVE_SCRIPT
    try:
        resolved = source.resolve(strict=True)
        resolved.relative_to(rules_root)
        spec = importlib.util.spec_from_file_location('jubao_workbench_novel_index', resolved)
        if spec is None or spec.loader is None:
            raise ValueError()
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    except (OSError, ValueError, ImportError):
        raise RuntimeError('独立副本的章节索引规则未正确配置。') from None


def _warning(message):
    if message.startswith('no chapter heading matched'):
        return '未识别到原规则支持的章节标题，暂按全文保留，请人工核对章节边界。'
    if message.startswith('unreadable chapter numbers: '):
        return '章号无法解析，请核对：' + message.split(': ', 1)[1]
    if message.startswith('chapters with almost no body text at sequence '):
        return '以下章节正文过少，请检查是否目录残留或空章节：' + message.rsplit('sequence ', 1)[1]
    match = re.fullmatch(r'chapter numbering jumps from (\d+) to (\d+)(?: in volume (\d+))?', message)
    if match:
        volume = f'第{match[3]}卷' if match[3] else ''
        return f'{volume}章号从{match[1]}跳到{match[2]}，存在跳号，请核对原稿是否缺章。'
    match = re.fullmatch(r'duplicate chapter number (\d+)(?: in volume (\d+))?', message)
    if match:
        return f'发现重复章号{match[1]}，请核对是否存在误识别或重复正文。'
    match = re.match(r'numbering restarts after only (\d+) chapter\(s\) at sequence (\d+);', message)
    if match:
        return f'编号在序号{match[2]}附近重新开始，但分卷仅有{match[1]}章，请核对是否真实分卷或重复标题。'
    return '章节索引需要人工核对：' + message


def index_source(text: str, source_kind: str = 'novel') -> dict:
    if not isinstance(text, str) or not text.lstrip('\ufeff').strip():
        raise ValueError('请提供非空的原文。')
    try:
        raw = text.encode('utf-8')
    except UnicodeError:
        raise ValueError('原文含有无效文本编码。') from None
    if source_kind not in {'novel', 'script', 'outline'}:
        raise ValueError('来源类型不正确。')
    if source_kind != 'novel':
        # 集/幕标题归属对应分段正文；拼接正文可逐字符还原上传内容。
        pattern = re.compile(r'(?m)^[ \t]*(?:#{1,6}[ \t]+)?(?:第[零〇一二三四五六七八九十百千两\d]+[集幕回]|(?:Episode|EP|Act)[ .]*\d+)[^\n]*', re.I)
        matches = list(pattern.finditer(text))
        if not matches:
            return {'chapters': [{'id': 'chapter-1', 'title': '全文', 'body': text, 'number': 1}],
                    'warnings': ['未识别到集或幕标题，全文完整保留，可直接继续处理。'], 'sourceSha256': hashlib.sha256(raw).hexdigest()}
        rows = []
        if matches[0].start() > 0:
            rows.append(('前言', 0, matches[0].start()))
        for index, match in enumerate(matches):
            rows.append((match.group().strip().lstrip('#').strip(), match.start(), matches[index + 1].start() if index + 1 < len(matches) else len(text)))
        return {'chapters': [{'id': f'chapter-{i}', 'title': title, 'body': text[start:end], 'number': i}
                             for i, (title, start, end) in enumerate(rows, 1)], 'warnings': [], 'sourceSha256': hashlib.sha256(raw).hexdigest()}
    native = _native_index()
    lines = text.split('\n')
    # 原版 build_index 的公开函数链，章节判定和验证逻辑均来自同一份副本。
    headings, _ = native.find_heading_lines(lines)
    unit, _ = native.select_chapter_unit(headings)
    selected = [heading for heading in headings if heading['unit'] == unit]
    headings, dropped = native.drop_leading_table_of_contents(selected)
    rows = native.build_chapters(lines, headings, text)
    problems = native.validate_chapters(rows, native.segment_by_restart(rows))
    warnings = [_warning(problem) for problem in problems]
    digest = native.sha256_bytes(raw)
    if not rows:
        return {'chapters': [{'id': 'chapter-1', 'title': '全文', 'body': text, 'number': 1}],
                'warnings': warnings, 'sourceSha256': digest}

    # 保留原索引第一章之前的前言；仅去掉算法已确认的目录标题行和目录标签。
    dropped_lines = {heading['line_index'] for heading in selected[:dropped]}
    first_line = rows[0]['line_start'] - 1
    preface = []
    for index in range(first_line):
        if index in dropped_lines:
            continue
        if dropped and lines[index].strip().lstrip('\ufeff') in {'目录', '目 录', '目次', '章节目录'}:
            continue
        preface.append(lines[index] + '\n')
    prefix = ''.join(preface)
    chapters = []
    if prefix.lstrip('\ufeff').strip():
        chapters.append({'id': 'chapter-1', 'title': '前言', 'body': prefix, 'number': 1})

    offsets, cursor = [], 0
    for line in lines:
        offsets.append(cursor)
        cursor += len(line) + 1
    for row in rows:
        number = len(chapters) + 1
        start = offsets[row['line_start']] if row['line_start'] < len(offsets) else len(text)
        end = offsets[row['line_end']] if row['line_end'] < len(offsets) else len(text)
        chapters.append({'id': f'chapter-{number}', 'title': row['heading'],
                         'body': text[start:end], 'number': number})
    return {'chapters': chapters, 'warnings': warnings, 'sourceSha256': digest}

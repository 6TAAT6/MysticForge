"""独立文稿解析：完整返回文本，损坏、加密、超时或资源不足时整份失败。"""
from __future__ import annotations

import csv
from html.parser import HTMLParser
import io
import json
import logging
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import signal
import stat
import subprocess
import sys
import tempfile
from urllib.parse import unquote, urlsplit
import zipfile

MAX_FILE_BYTES = 128 * 1024 * 1024
MAX_TEXT_BYTES = 128 * 1024 * 1024
MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
MAX_ARCHIVE_MEMBERS = 10000
EXTRACTION_TIMEOUT_SECONDS = 180
SUPPORTED_EXTENSIONS = frozenset({'txt', 'md', 'markdown', 'docx', 'pdf', 'doc', 'rtf', 'odt', 'epub', 'csv', 'tsv', 'xlsx', 'xlsm', 'xls'})


class FileImportError(Exception):
    """只包含可安全显示给用户的中文说明。"""


def _filename(filename):
    if (not isinstance(filename, str) or not filename or len(filename) > 255
            or '/' in filename or '\\' in filename or ':' in filename
            or any(ord(char) < 32 or ord(char) == 127 for char in filename)):
        raise FileImportError('文件名无效，请使用不含路径的普通文件名。')
    try:
        filename.encode('utf-8')
    except UnicodeError:
        raise FileImportError('文件名含有无法识别的字符。') from None
    extension = filename.rsplit('.', 1)[-1].lower() if '.' in filename else ''
    if extension not in SUPPORTED_EXTENSIONS:
        raise FileImportError('暂不支持此文件格式，请导出为 TXT、DOCX、PDF、RTF、ODT 或 EPUB。')
    return extension


def _text(raw):
    if raw.startswith((b'\xff\xfe\x00\x00', b'\x00\x00\xfe\xff')):
        encodings = ['utf-32']
    elif raw.startswith((b'\xff\xfe', b'\xfe\xff')):
        encodings = ['utf-16']
    else:
        encodings = ['utf-8-sig', 'gb18030', 'big5']
    candidates = []
    for encoding in encodings:
        try:
            text = raw.decode(encoding, errors='strict')
            if any(ord(char) < 32 and char not in '\r\n\t\f' for char in text):
                continue
            if encoding in {'gb18030', 'big5'} and any(0xe000 <= ord(char) <= 0xf8ff for char in text):
                continue
            candidate = (text.replace('\r\n', '\n').replace('\r', '\n'), encoding)
            if encoding.startswith('utf-'):
                return candidate
            candidates.append(candidate)
        except UnicodeError:
            pass
    if len({candidate[0] for candidate in candidates}) == 1:
        return candidates[0]
    if candidates:
        # 旧中文文件优先按 GB18030；调用方必须显示编码警告和完整预览。
        return candidates[0]
    raise FileImportError('无法完整识别文本编码，请用 UTF-8 重新保存后导入；未替换或截断原文。')


def _zip(raw):
    if not raw.startswith(b'PK'):
        raise FileImportError('文档格式与扩展名不符，或压缩结构已经损坏。')
    archive = zipfile.ZipFile(io.BytesIO(raw))
    entries = archive.infolist()
    if len(entries) > MAX_ARCHIVE_MEMBERS or sum(item.file_size for item in entries) > MAX_ARCHIVE_BYTES:
        raise FileImportError('文档解压后的体积或条目数量过大，请拆分文件后导入。')
    seen = set()
    for item in entries:
        name = item.filename
        parts = PurePosixPath(name).parts
        if (name in seen or not name or name.startswith('/') or '\\' in name or ':' in name
                or '..' in parts or any(ord(char) < 32 for char in name)
                or stat.S_ISLNK(item.external_attr >> 16)):
            raise FileImportError('文档压缩包包含重复条目、链接或不安全的文件路径。')
        seen.add(name)
        if item.flag_bits & 1:
            raise FileImportError('文档已加密，请先解除密码保护后再导入。')
        if item.file_size > MAX_FILE_BYTES:
            raise FileImportError('文档内部条目过大，请拆分文件后导入。')
    return archive


def _xml(archive, name):
    from defusedxml.ElementTree import fromstring
    try:
        return fromstring(archive.read(name), forbid_dtd=True)
    except KeyError:
        raise FileImportError('文档缺少必要的正文或目录，无法完整导入。') from None


def _local(tag):
    return tag.rsplit('}', 1)[-1]


def _docx(raw):
    parts = []
    warnings = []
    with _zip(raw) as archive:
        names = archive.namelist()
        ordered = ['word/document.xml'] + sorted(name for name in names if re.fullmatch(r'word/(footnotes|endnotes|header\d+|footer\d+)\.xml', name))
        for name in ordered:
            root = _xml(archive, name)
            if any(_local(node.tag) == 'altChunk' for node in root.iter()):
                raise FileImportError('DOCX 含有嵌入式外部正文，请用 Word 另存为普通 DOCX 后导入，以免遗漏内容。')
            for paragraph in root.iter():
                if _local(paragraph.tag) != 'p':
                    continue
                pieces = []
                def paragraph_nodes(parent):
                    for child in parent:
                        # 文本框等嵌套段落由外层遍历单独处理，不能重复并入父段落。
                        if _local(child.tag) != 'p':
                            yield child
                            yield from paragraph_nodes(child)
                for node in paragraph_nodes(paragraph):
                    kind = _local(node.tag)
                    if kind == 't':
                        pieces.append(node.text or '')
                    elif kind == 'tab':
                        pieces.append('\t')
                    elif kind in {'br', 'cr'}:
                        pieces.append('\n')
                parts.append(''.join(pieces))
            if name != 'word/document.xml':
                warnings.append('文档的脚注、尾注或页眉页脚已附加在正文后，请核对顺序。')
        if any(name.startswith('word/media/') for name in names):
            warnings.append('已提取可编辑文字；文档内图片中的文字未做 OCR。')
    return '\n'.join(parts), list(dict.fromkeys(warnings))


def _odt(raw):
    with _zip(raw) as archive:
        if 'META-INF/manifest.xml' in archive.namelist():
            if any(_local(node.tag) == 'encryption-data' for node in _xml(archive, 'META-INF/manifest.xml').iter()):
                raise FileImportError('ODT 文档已加密，请先解除密码保护。')
        root = _xml(archive, 'content.xml')
        def content(node):
            kind = _local(node.tag)
            if kind == 's':
                size = int(next((value for key, value in node.attrib.items() if _local(key) == 'c'), '1'))
                if not 0 < size <= 100000:
                    raise FileImportError('ODT 空白字符结构异常，无法安全读取。')
                return ' ' * size
            if kind == 'tab':
                return '\t'
            if kind == 'line-break':
                return '\n'
            return (node.text or '') + ''.join(content(child) + (child.tail or '') for child in node)
        return '\n'.join(content(node) for node in root.iter() if _local(node.tag) in {'p', 'h'}), []


class _BookHTML(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.hidden = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in {'script', 'style', 'head'}:
            self.hidden += 1
        if not self.hidden and tag in {'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr', 'br', 'hr'}:
            self.parts.append('\n')

    def handle_endtag(self, tag):
        if tag in {'script', 'style', 'head'}:
            self.hidden = max(0, self.hidden - 1)
        if not self.hidden and tag in {'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr'}:
            self.parts.append('\n')

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)

    def text(self):
        return '\n'.join(line.strip() for line in ''.join(self.parts).splitlines() if line.strip())


def _member_target(base, target):
    parsed = urlsplit(target)
    path = unquote(parsed.path)
    if (parsed.scheme or parsed.netloc or parsed.query or not path or path.startswith('/')
            or '\\' in path or any(ord(char) < 32 for char in path)):
        raise FileImportError('文档目录引用了外部地址或不安全路径，未访问该地址。')
    result = posixpath.normpath(posixpath.join(posixpath.dirname(base), path))
    if result == '..' or result.startswith('../'):
        raise FileImportError('文档目录引用超出压缩包范围。')
    return result


def _epub(raw):
    with _zip(raw) as archive:
        if 'META-INF/encryption.xml' in archive.namelist():
            raise FileImportError('EPUB 含有加密资源，请导出为无 DRM 的文本版本后导入。')
        container = _xml(archive, 'META-INF/container.xml')
        roots = [node.get('full-path') for node in container.iter() if _local(node.tag) == 'rootfile']
        if len(roots) != 1 or not roots[0]:
            raise FileImportError('EPUB 目录不完整或包含多个版本，请导出单一版本后导入。')
        package = _member_target('', roots[0])
        root = _xml(archive, package)
        manifest = {node.get('id'):node for node in root.iter() if _local(node.tag) == 'item'}
        spine = [node.get('idref') for node in root.iter() if _local(node.tag) == 'itemref']
        if not spine:
            raise FileImportError('EPUB 缺少正文阅读顺序，无法完整导入。')
        chapters = []
        for ident in spine:
            item = manifest.get(ident)
            if item is None or item.get('media-type') not in {'application/xhtml+xml', 'text/html'}:
                raise FileImportError('EPUB 正文包含无法读取的章节，未返回不完整内容。')
            name = _member_target(package, item.get('href', ''))
            text, _ = _text(archive.read(name))
            parser = _BookHTML()
            parser.feed(text)
            parser.close()
            chapters.append(parser.text())
        return '\n\n'.join(chapters), ['已按 EPUB 阅读顺序提取文字；插图中的文字未做 OCR。']


def _tool(name):
    directory = os.environ.get('WORKFLOW_DOCUMENT_TOOLS_DIR', '')
    if not directory:
        return None
    root = Path(directory).resolve()
    for relative in [Path('bin') / name, Path('usr/bin') / name]:
        candidate = root / relative
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def _run(command, directory, timeout=45):
    result = subprocess.run(command, cwd=directory, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=timeout, check=False)
    if result.returncode != 0:
        raise FileImportError('文档转换失败，可能已损坏、加密或缺少解析依赖；未导入部分内容。')
    return result.stdout


def _ocr_page(source, page, directory):
    renderer, ocr = _tool('pdftoppm'), _tool('tesseract')
    if not renderer or not ocr:
        raise FileImportError('PDF 第 %d 页需要 OCR 识别，当前未安装完整 OCR 工具；请先开启 OCR 或上传可选中文字的 PDF。' % page)
    available = _run([ocr, '--list-langs'], directory, 10).decode('utf-8', 'replace').splitlines()
    languages = [lang for lang in ['chi_sim', 'chi_tra', 'eng'] if lang in available]
    if 'chi_sim' not in languages:
        raise FileImportError('OCR 缺少简体中文识别数据，未将扫描页冒充可用正文。')
    prefix = directory / 'ocr-page'
    _run([renderer, '-f', str(page), '-l', str(page), '-singlefile', '-scale-to', '2400', '-png', str(source), str(prefix)], directory)
    image = prefix.with_suffix('.png')
    try:
        # 文稿按连续文字块识别；自动版面分析会漏掉大字号、行距较宽的扫描正文。
        return _run([ocr, str(image), 'stdout', '-l', '+'.join(languages), '--psm', '6'], directory, 60).decode('utf-8', 'strict').strip()
    finally:
        image.unlink(missing_ok=True)


def _pdf(raw, directory):
    from pypdf import PdfReader
    if not raw.startswith(b'%PDF-'):
        raise FileImportError('文件不是有效的 PDF。')
    reader = PdfReader(io.BytesIO(raw), strict=True)
    if reader.is_encrypted:
        raise FileImportError('PDF 已加密，请先解除密码保护后导入。')
    source = directory / 'source.pdf'
    source.write_bytes(raw)
    pages, recognized, blank = [], [], []
    def has_images(resources, visited=None):
        visited = set() if visited is None else visited
        if not resources:
            return False
        objects = resources.get('/XObject', {})
        objects = objects.get_object() if hasattr(objects, 'get_object') else objects
        for reference in objects.values():
            key = (getattr(reference, 'idnum', None), getattr(reference, 'generation', None))
            if key in visited:
                continue
            visited.add(key)
            value = reference.get_object()
            if value.get('/Subtype') == '/Image':
                return True
            if len(visited) > 10000:
                raise FileImportError('PDF 内部图形引用过多，无法安全完整读取。')
            if has_images(value.get('/Resources'), visited):
                return True
        return False
    for index, page in enumerate(reader.pages, 1):
        text = page.extract_text() or ''
        # 图片页即使存在可选中的页眉，也不能只取页眉而遗漏扫描正文。
        if has_images(page.get('/Resources')) or (not text.strip() and page.get('/Contents')):
            text = _ocr_page(source, index, directory)
            if not text.strip():
                raise FileImportError('PDF 第 %d 页未识别出文字，请确认页面内容；未返回可能缺页的正文。' % index)
            recognized.append(index)
        elif not text.strip():
            blank.append(index)
        pages.append(text.strip())
    warnings = ['PDF 由页面布局抽取文字，请核对多栏、表格和段落顺序。']
    if recognized:
        warnings.append('第 ' + '、'.join(map(str, recognized)) + ' 页使用本地 OCR，请核对识别文字。')
    if blank:
        warnings.append('第 ' + '、'.join(map(str, blank)) + ' 页没有可读取的正文或图形。')
    return '\n\n'.join(pages), warnings


def _rtf(raw):
    from striprtf.striprtf import rtf_to_text
    if not raw.lstrip().startswith(b'{\\rtf'):
        raise FileImportError('文件不是有效的 RTF 文档。')
    # 只统计未转义的大括号；不支持含原始二进制块的 RTF，以免误读后续正文。
    codepage = re.search(br'\\ansicpg(\d+)', raw[:1024])
    encoding = 'cp' + codepage.group(1).decode('ascii') if codepage else 'cp1252'
    text = raw.decode(encoding, errors='strict')
    if re.search(r'\\bin\d+', text):
        raise FileImportError('RTF 含有二进制嵌入内容，请另存为 DOCX 后导入。')
    depth = 0
    for token in re.finditer(r'\\.|[{}]', text):
        if token.group() == '{':
            depth += 1
        elif token.group() == '}':
            depth -= 1
        if depth < 0:
            raise FileImportError('RTF 文档结构损坏。')
    if depth != 0:
        raise FileImportError('RTF 文档不完整。')
    return rtf_to_text(text, errors='strict'), []


def _doc(raw, directory):
    if raw.lstrip().startswith(b'{\\rtf'):
        return _rtf(raw)
    if not raw.startswith(b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1'):
        raise FileImportError('文件不是有效的旧版 Word DOC 文档，请另存为 DOCX 后重试。')
    command = _tool('antiword')
    if not command:
        raise FileImportError('旧版 Word DOC 转换工具尚未安装，请暂时另存为 DOCX 或 RTF 后导入。')
    source = directory / 'source.doc'
    source.write_bytes(raw)
    return _run([command, '-m', 'UTF-8.txt', str(source)], directory).decode('utf-8', 'strict'), []


def _spreadsheet(extension, raw):
    if extension in {'csv', 'tsv'}:
        text, encoding = _text(raw)
        csv.field_size_limit(MAX_TEXT_BYTES)
        rows = csv.reader(io.StringIO(text), delimiter='\t' if extension == 'tsv' else ',', strict=True)
        return '\n'.join('\t'.join(row) for row in rows), ['表格已按行转为文本，请核对列间关系。']
    if extension == 'xls':
        import xlrd
        book = xlrd.open_workbook(file_contents=raw, on_demand=True)
        try:
            sheets = ['【' + sheet.name + '】\n' + '\n'.join('\t'.join(str(value) for value in sheet.row_values(row)) for row in range(sheet.nrows)) for sheet in book.sheets()]
            return '\n\n'.join(sheets), ['表格已按工作表和行转为文本，公式使用文件内保存的结果。']
        finally:
            book.release_resources()
    with _zip(raw) as archive:
        shared = []
        if 'xl/sharedStrings.xml' in archive.namelist():
            shared = [''.join(node.text or '' for node in item.iter() if _local(node.tag) == 't') for item in _xml(archive, 'xl/sharedStrings.xml') if _local(item.tag) == 'si']
        relations = {node.get('Id'):node.get('Target') for node in _xml(archive, 'xl/_rels/workbook.xml.rels') if node.get('TargetMode') != 'External'}
        sheets = []
        for sheet in _xml(archive, 'xl/workbook.xml').iter():
            if _local(sheet.tag) != 'sheet':
                continue
            ident = next((value for key, value in sheet.attrib.items() if _local(key) == 'id'), '')
            if ident not in relations:
                raise FileImportError('表格工作表引用缺失或指向外部，无法完整导入。')
            link = relations[ident]
            target = _member_target('', link[1:]) if link.startswith('/') and not link.startswith('//') else _member_target('xl/workbook.xml', link)
            rows = []
            for row in _xml(archive, target).iter():
                if _local(row.tag) != 'row':
                    continue
                cells = []
                for cell in row:
                    if _local(cell.tag) != 'c':
                        continue
                    value = next((item.text or '' for item in cell if _local(item.tag) == 'v'), '')
                    if cell.get('t') == 's':
                        value = shared[int(value)]
                    elif cell.get('t') == 'inlineStr':
                        value = ''.join(item.text or '' for item in cell.iter() if _local(item.tag) == 't')
                    elif not value:
                        formula = next((item.text for item in cell if _local(item.tag) == 'f'), None)
                        value = '=' + formula if formula else ''
                    position = re.fullmatch(r'([A-Z]{1,3})[1-9][0-9]*', cell.get('r', ''))
                    if position:
                        column = 0
                        for character in position.group(1):
                            column = column * 26 + ord(character) - ord('A') + 1
                        if column > 16384 or column <= len(cells):
                            raise FileImportError('工作表单元格位置异常，无法保持列顺序。')
                        cells.extend([''] * (column - len(cells) - 1))
                    cells.append(value)
                rows.append('\t'.join(cells))
            sheets.append('【' + sheet.get('name', '工作表') + '】\n' + '\n'.join(rows))
        return '\n\n'.join(sheets), ['表格已按工作表和行转为文本；宏不会运行，未缓存的公式保留为公式文本。']


def _extract(extension, raw, directory):
    if extension in {'txt', 'md', 'markdown'}:
        text, encoding = _text(raw)
        return text, [] if encoding == 'utf-8-sig' else ['原文件按 ' + encoding + ' 编码读取；旧编码可能存在歧义，请核对预览文字，必要时用 UTF-8 重新保存。']
    if extension in {'csv', 'tsv', 'xlsx', 'xlsm', 'xls'}:
        return _spreadsheet(extension, raw)
    if extension == 'pdf':
        return _pdf(raw, directory)
    if extension == 'doc':
        return _doc(raw, directory)
    return {'docx':_docx, 'odt':_odt, 'epub':_epub, 'rtf':_rtf}[extension](raw)


def _environment(directory):
    env = {'PATH':'/usr/bin:/bin', 'LANG':'C.UTF-8', 'PYTHONIOENCODING':'utf-8', 'TMPDIR':str(directory)}
    tools_dir = os.environ.get('WORKFLOW_DOCUMENT_TOOLS_DIR', '')
    if tools_dir:
        root = Path(tools_dir).resolve()
        env['WORKFLOW_DOCUMENT_TOOLS_DIR'] = str(root)
        libs = [root / 'lib', root / 'usr/lib/x86_64-linux-gnu', root / 'lib/x86_64-linux-gnu']
        env['LD_LIBRARY_PATH'] = ':'.join(str(path) for path in libs if path.is_dir())
        for path in [root / 'share/tessdata', root / 'usr/share/tesseract-ocr/5/tessdata']:
            if path.is_dir():
                env['TESSDATA_PREFIX'] = str(path)
                break
        for path in [root / 'share/antiword', root / 'usr/share/antiword']:
            if path.is_dir():
                env['ANTIWORDHOME'] = str(path)
                break
    return env


def extract_file(filename: str, raw: bytes) -> dict:
    extension = _filename(filename)
    if not isinstance(raw, bytes) or not raw:
        raise FileImportError('文件为空或无法读取。')
    if len(raw) > MAX_FILE_BYTES:
        raise FileImportError('文件超过 128 MiB，请拆分后导入；未截断文件。')
    with tempfile.TemporaryDirectory(prefix='workbench-document-') as temporary:
        directory = Path(temporary)
        (directory / 'input').write_bytes(raw)
        process = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), '--extract', extension, str(directory)],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            env=_environment(directory), cwd=directory, start_new_session=True)
        try:
            process.wait(timeout=EXTRACTION_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            raise FileImportError('文档解析超时，未导入部分内容；请按章节拆分后重试。') from None
        output = directory / 'result.json'
        if not output.is_file() or output.stat().st_size > MAX_TEXT_BYTES * 2 + 8192:
            raise FileImportError('文档解析未能完成，可能超出内存或解析资源；未导入部分内容。')
        try:
            result = json.loads(output.read_text(encoding='utf-8'))
        except (ValueError, UnicodeError):
            raise FileImportError('文档解析未能完整返回结果，请重新导出原文件。') from None
        if 'error' in result:
            raise FileImportError(result['error'])
        return {'name':filename, 'format':extension, **result}


def _worker(extension, directory):
    try:
        import resource
        resource.setrlimit(resource.RLIMIT_CPU, (EXTRACTION_TIMEOUT_SECONDS, EXTRACTION_TIMEOUT_SECONDS))
        resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_TEXT_BYTES * 2 + 8192, MAX_TEXT_BYTES * 2 + 8192))
        resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
        if sys.platform.startswith('linux'):
            resource.setrlimit(resource.RLIMIT_AS, (1536 * 1024 * 1024, 1536 * 1024 * 1024))
        logging.disable(logging.CRITICAL)
        text, warnings = _extract(extension, (directory / 'input').read_bytes(), directory)
        text = text.strip() if extension not in {'txt', 'md', 'markdown'} else text
        if not text.strip():
            raise FileImportError('未提取到可用文字；若文件是图片或扫描文档，请先进行 OCR。')
        if len(text.encode('utf-8')) > MAX_TEXT_BYTES:
            raise FileImportError('完整正文超过 128 MiB，请拆分文件后导入；没有截断正文。')
        result = {'text':text, 'warnings':warnings}
    except FileImportError as error:
        result = {'error':str(error)}
    except ModuleNotFoundError:
        result = {'error':'文档解析依赖尚未安装，请联系管理员完成独立解析环境配置。'}
    except subprocess.TimeoutExpired:
        result = {'error':'文档转换或 OCR 超时，未导入部分内容；请拆分文件后重试。'}
    except Exception:
        result = {'error':'文档无法完整解析，可能已损坏、加密或格式不符；请重新导出后导入。'}
    (directory / 'result.json').write_text(json.dumps(result, ensure_ascii=False), encoding='utf-8')


if __name__ == '__main__' and len(sys.argv) == 4 and sys.argv[1] == '--extract':
    _worker(sys.argv[2], Path(sys.argv[3]))

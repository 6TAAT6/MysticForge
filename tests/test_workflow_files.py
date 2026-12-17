"""文稿完整抽取与不可信容器文件的回归测试，均使用合成内容。"""
import io
import base64
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import unittest
import zipfile
import zlib
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import workflow_files as files


def archive(entries):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, 'w', zipfile.ZIP_DEFLATED) as out:
        for name, value in entries.items():
            out.writestr(name, value)
    return stream.getvalue()


def docx(body='<w:p><w:r><w:t>第一章 中文原文</w:t></w:r></w:p>'):
    return archive({'[Content_Types].xml': '<Types/>',
        'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + body + '</w:body></w:document>'})


def pdf(text='A complete page', encrypted=False):
    from pypdf import PdfWriter
    from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject
    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    font = DictionaryObject({NameObject('/Type'):NameObject('/Font'), NameObject('/Subtype'):NameObject('/Type1'), NameObject('/BaseFont'):NameObject('/Helvetica')})
    page[NameObject('/Resources')] = DictionaryObject({NameObject('/Font'):DictionaryObject({NameObject('/F1'):writer._add_object(font)})})
    content = DecodedStreamObject()
    content.set_data(('BT /F1 12 Tf 20 700 Td (' + text + ') Tj ET').encode())
    page[NameObject('/Contents')] = writer._add_object(content)
    if encrypted:
        writer.encrypt('synthetic-password')
    stream = io.BytesIO()
    writer.write(stream)
    return stream.getvalue()


class FileTests(unittest.TestCase):
    def extract(self, name, raw):
        result = files.extract_file(name, raw)
        self.assertEqual(result['name'], name)
        self.assertIsInstance(result['warnings'], list)
        self.assertTrue(result['text'].strip())
        return result

    def test_long_utf8_novel_is_complete_not_limited_to_100k(self):
        text = '第一章\n' + '完整内容。' * 30000 + '\n最后一章 完'
        result = self.extract('长篇.TXT', text.encode())
        self.assertEqual(result['text'], text)
        self.assertEqual(result['format'], 'txt')

    def test_common_text_encodings_do_not_replace_characters(self):
        for encoding in ['utf-8-sig', 'utf-16', 'gb18030', 'big5']:
            with self.subTest(encoding=encoding):
                result = self.extract('原稿.md', '第一章 中文內容'.encode(encoding))
                self.assertIn('第一章', result['text'])
                self.assertNotIn('\ufffd', result['text'])

    def test_invalid_binary_and_unsupported_names_are_rejected(self):
        for name, raw in [('x.exe', b'hello'), ('../原稿.txt', b'hello'), ('C:\\原稿.txt', b'hello'),
                          ('x\n.txt', b'hello'), ('x.txt', b'\x00\x01\x02'), ('x.txt', b''), ('x.txt', b'   '),
                          ('x.docx', b'not a zip'), ('x.pdf', b'not a pdf')]:
            with self.subTest(name=name, raw=raw):
                with self.assertRaises(files.FileImportError):
                    files.extract_file(name, raw)

    def test_ambiguous_legacy_encoding_defaults_to_gb18030_with_warning(self):
        result = self.extract('歧义.txt', '中文'.encode('gb18030'))
        self.assertEqual(result['text'], '中文')
        self.assertTrue(any('编码' in warning and '核对' in warning for warning in result['warnings']))

    def test_docx_paragraphs_tables_and_notes_are_preserved(self):
        data = docx('<w:p><w:r><w:t>段一</w:t><w:tab/><w:t>段二</w:t><w:br/><w:t>下一行</w:t></w:r></w:p>'
                    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>表格甲</w:t></w:r></w:p></w:tc>'
                    '<w:tc><w:p><w:r><w:t>表格乙</w:t></w:r></w:p></w:tc></w:tr></w:tbl>')
        result = self.extract('稿件.docx', data)
        self.assertIn('段一\t段二\n下一行', result['text'])
        self.assertIn('表格甲', result['text'])
        self.assertIn('表格乙', result['text'])

    def test_docx_nested_textbox_is_not_duplicated_into_parent_paragraph(self):
        raw = docx('<w:p><w:r><w:t>主段正文</w:t></w:r><w:txbxContent><w:p><w:r><w:t>文本框完整台词</w:t></w:r></w:p></w:txbxContent></w:p>')
        text = self.extract('文本框.docx', raw)['text']
        self.assertEqual(text.count('文本框完整台词'), 1)
        self.assertIn('主段正文', text)

    def test_malicious_zip_paths_duplicates_and_entities_are_rejected(self):
        entity = '<!DOCTYPE x [<!ENTITY secret SYSTEM "file:///etc/passwd">]><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">&secret;</w:document>'
        cases = [archive({'../escape': 'x', 'word/document.xml': '<x/>'}),
                 archive({'/absolute': 'x', 'word/document.xml': '<x/>'}),
                 archive({'word/document.xml': entity}), archive({'word/document.xml': '<broken'})]
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, 'w') as out:
            out.writestr('word/document.xml', '<first/>')
            with __import__('warnings').catch_warnings():
                __import__('warnings').simplefilter('ignore')
                out.writestr('word/document.xml', '<second/>')
        cases.append(stream.getvalue())
        for raw in cases:
            with self.subTest(size=len(raw)):
                with self.assertRaises(files.FileImportError):
                    files.extract_file('恶意.docx', raw)

    def test_zip_symlinks_and_expansion_overflow_are_rejected(self):
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, 'w') as out:
            info = zipfile.ZipInfo('word/document.xml')
            info.create_system = 3
            info.external_attr = (0o120777 << 16)
            out.writestr(info, '/etc/passwd')
        with self.assertRaises(files.FileImportError):
            files.extract_file('link.docx', stream.getvalue())
        with patch.object(files, 'MAX_ARCHIVE_BYTES', 32):
            with self.assertRaises(files.FileImportError):
                files._extract('docx', docx(), Path(tempfile.gettempdir()))

    def test_odt_preserves_spaces_tabs_and_paragraphs(self):
        raw = archive({'mimetype':'application/vnd.oasis.opendocument.text', 'content.xml':
            '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:h>第一章</text:h><text:p>甲<text:s text:c="3"/>乙<text:tab/>丙<text:line-break/>丁</text:p></office:text></office:body></office:document-content>'})
        result = self.extract('小说.odt', raw)
        self.assertEqual(result['text'], '第一章\n甲   乙\t丙\n丁')

    def test_epub_uses_spine_order_and_ignores_script_content(self):
        raw = archive({'mimetype':'application/epub+zip', 'META-INF/container.xml':
            '<container><rootfiles><rootfile full-path="OPS/package.opf"/></rootfiles></container>',
            'OPS/package.opf':'<package><manifest><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
            'OPS/a.xhtml':'<html><head><title>元信息</title></head><body><h1>第一章</h1><p>甲 &amp; 乙</p><script>secret()</script></body></html>',
            'OPS/b.xhtml':'<html><body><h1>第二章</h1><p>最后一行</p></body></html>'})
        result = self.extract('小说.epub', raw)
        self.assertEqual(result['text'], '第一章\n甲 & 乙\n\n第二章\n最后一行')
        self.assertNotIn('secret', result['text'])

    def test_epub_external_spine_and_encrypted_documents_fail(self):
        raw = archive({'META-INF/container.xml':'<container><rootfiles><rootfile full-path="https://evil.example/book.opf"/></rootfiles></container>'})
        with self.assertRaises(files.FileImportError):
            files.extract_file('外链.epub', raw)
        with self.assertRaises(files.FileImportError):
            files.extract_file('加密.pdf', pdf(encrypted=True))

    def test_rtf_extracts_chinese_and_skips_formatting(self):
        result = self.extract('剧本.rtf', br'{\rtf1\ansi\ansicpg1252\uc1 First\par \u20013?\u25991?\tab End}')
        self.assertIn('First\n中文\tEnd', result['text'])
        with self.assertRaises(files.FileImportError):
            files.extract_file('损坏.rtf', b'{\\rtf1 missing closing brace')

    def test_rtf_declared_chinese_codepage_handles_literal_bytes(self):
        result = self.extract('中文.rtf', b'{\\rtf1\\ansi\\ansicpg936 ' + '中文正文'.encode('gbk') + b'}')
        self.assertEqual(result['text'], '中文正文')

    def test_pdf_text_is_extracted_and_scan_does_not_silently_pass(self):
        self.assertIn('A complete page', self.extract('正文.pdf', pdf())['text'])
        from pypdf import PdfWriter
        writer = PdfWriter()
        writer.add_blank_page(width=612, height=792)
        stream = io.BytesIO()
        writer.write(stream)
        with patch.dict(os.environ, {'WORKFLOW_DOCUMENT_TOOLS_DIR': ''}):
            with self.assertRaises(files.FileImportError):
                files.extract_file('扫描.pdf', stream.getvalue())

    def test_pdf_image_body_is_not_lost_when_a_text_header_exists(self):
        from pypdf import PdfReader, PdfWriter
        from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject, NumberObject
        writer = PdfWriter()
        writer.append(PdfReader(io.BytesIO(pdf('Long selectable header only'))))
        image = DecodedStreamObject()
        image.set_data(bytes([255, 255, 255]))
        image.update({NameObject('/Type'):NameObject('/XObject'), NameObject('/Subtype'):NameObject('/Image'),
                      NameObject('/Width'):NumberObject(1), NameObject('/Height'):NumberObject(1),
                      NameObject('/ColorSpace'):NameObject('/DeviceRGB'), NameObject('/BitsPerComponent'):NumberObject(8)})
        writer.pages[0]['/Resources'][NameObject('/XObject')] = DictionaryObject({NameObject('/Im0'):writer._add_object(image)})
        stream = io.BytesIO()
        writer.write(stream)
        with patch.dict(os.environ, {'WORKFLOW_DOCUMENT_TOOLS_DIR': ''}):
            with self.assertRaisesRegex(files.FileImportError, 'OCR'):
                files.extract_file('图文混排.pdf', stream.getvalue())

    def test_csv_and_tsv_preserve_quoted_multiline_content(self):
        result = self.extract('剧本.csv', '集数,剧本\n1,"甲\n乙"\n2,结尾'.encode())
        self.assertIn('甲\n乙', result['text'])
        self.assertIn('结尾', result['text'])
        self.assertIn('甲\t乙', self.extract('剧本.tsv', '甲\t乙'.encode())['text'])

    def test_xlsx_extracts_all_sheets_shared_strings_and_inline_strings(self):
        raw = archive({'xl/workbook.xml':'<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="剧情" sheetId="1" r:id="rId1"/></sheets></workbook>',
            'xl/_rels/workbook.xml.rels':'<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
            'xl/sharedStrings.xml':'<sst><si><t>中文台词</t></si></sst>',
            'xl/worksheets/sheet1.xml':'<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>另一句</t></is></c><c r="C1"><v>42</v></c></row></sheetData></worksheet>'})
        result = self.extract('剧本.xlsx', raw)
        self.assertIn('剧情', result['text'])
        self.assertIn('中文台词\t另一句\t42', result['text'])

    def test_xlsx_absolute_package_paths_and_sparse_columns_preserve_positions(self):
        raw = archive({'xl/workbook.xml':'<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="台词" r:id="r1"/></sheets></workbook>',
            'xl/_rels/workbook.xml.rels':'<Relationships><Relationship Id="r1" Target="/xl/worksheets/sheet1.xml"/></Relationships>',
            'xl/worksheets/sheet1.xml':'<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>角色甲</t></is></c><c r="C1" t="inlineStr"><is><t>第三列台词</t></is></c></row></sheetData></worksheet>'})
        self.assertIn('角色甲\t\t第三列台词', self.extract('稀疏.xlsx', raw)['text'])

    def test_legacy_xls_reads_chinese_all_sheets_and_sparse_columns(self):
        # 合成 BIFF8 文稿，含两张工作表；固定字节避免依赖 XLS 写入器。
        raw = zlib.decompress(base64.b64decode('eNq7cF7wwcKNUg8Z0IAdAzPDv/+cDGxIYoxAzAnjCDAA5f//BzFhNAcQ/x8FQwpwcgAjko2VYTfvGXZQHILi+yEDE8MGloNAkoHhERDHMBQw+OXnpSrQETiB3ZDICHKDLSMLMO0xMcwBYj4GSbC7hMBkMpgUBpPrwWr3gEkHsEgvmLQFqn3AGMVw3t5PywKajiOYlMByfECSkWE7WM8tsIghgyjDCVA6rp/ACFHLyuBYlJmYMzgl5Fh4GJYwAGPOPTUvtSgx5wGDCDAKlzB8/a/AwPAFllcPKIyK01eckQEo/gNVnB2L+GQmFgaGBob/CYyghNgKTJAPmEEyzIw61Qx+x6aBRFxYYSI9QJE/DOoMICUQzHips6jJqJSNgVHXrz21J7ok9UPw2W6gWZfr7GK4QOU1OH8LoORvXnCq5wGSKQz8YLYgOO0LAEvwPys/XvJNCrCPB4s0gMt0SMmvCnIqw3+GRpAOoGY+uAzEMVpgHdpgsglsqjSYLQUmRYApFkirBYhCGW7NYDUtYFk1oD3GYHDZXh2JrQFkt74O3CHX+theE8he5/6wSmTddfuFDErAmigFqB8Emxl0GHUYZ80EgZ32MJoRWkbcBZOSGOUFB5MA1O3/odUbP8NfBi4wUxBMQnhMQB7Il3ZMQgzbQBqBpQsC0C+MGYdwGDNiDWMmWKgyYAvVUTAKRsEoGAWjYBSMglFAC8AIbuFCWvCgticrtP3KDh3X+QvE/0aHSYYtCGLIB8ISYLfUlSEPSBcxVJKUfsQYWBlhZjESqQc2XggC4UDbixiyGZLA7sgmOf0C+x+MyP4hWqMA9bIQqfb/I8WdNLYfAH2P8ow='))
        text = self.extract('旧剧本.xls', raw)['text']
        self.assertIn('角色甲\t\t中文完整台词', text)
        self.assertIn('【第二集】\n结尾', text)

    def test_old_doc_without_converter_has_clear_error(self):
        with patch.dict(os.environ, {'WORKFLOW_DOCUMENT_TOOLS_DIR': ''}):
            with self.assertRaisesRegex(files.FileImportError, 'DOC|Word|转换'):
                files.extract_file('旧剧本.doc', b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1' + bytes(512))

    def test_worker_timeout_is_reported_and_does_not_return_partial_text(self):
        with patch.object(files, 'EXTRACTION_TIMEOUT_SECONDS', 0.001):
            with self.assertRaisesRegex(files.FileImportError, '超时'):
                files.extract_file('原稿.txt', b'hello')

    def test_size_guard_and_plain_unicode_surrogates_fail_without_partial_result(self):
        with patch.object(files, 'MAX_FILE_BYTES', 4):
            with self.assertRaises(files.FileImportError):
                files.extract_file('原稿.txt', b'12345')
        with self.assertRaises(files.FileImportError):
            files.extract_file('原稿\ud800.txt', b'hello')


if __name__ == '__main__':
    unittest.main()

"""提取生产导出函数，在临时目录验证边界和并发，不启动服务。"""
import ast
import asyncio
from concurrent.futures import ThreadPoolExecutor
import copy
from io import BytesIO
import ntpath
import os
from pathlib import Path
import re
import shutil
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch


SOURCE = Path(os.environ.get('GROUP_EXPORT_TEST_SOURCE', Path(__file__).resolve().parents[1] / 'main.py'))


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        super().__init__(str(detail))
        self.status_code = status_code


class GroupExportSafetyTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='smart-export-test-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.output = self.root / 'output'
        self.generated = self.root / 'generated'
        self.code = self.root / 'service'
        for folder in (self.output, self.generated, self.code):
            folder.mkdir()
        self.source = self.generated / 'source.png'
        self.source.write_bytes(b'\x89PNG\r\n\x1a\n' + b'original-image-bytes')
        self.env = {
            'os': os, 're': re, 'time': time, 'shutil': shutil, 'BytesIO': BytesIO,
            'OUTPUT_DIR': str(self.output), 'OUTPUT_OUTPUT_DIR': str(self.generated),
            'HTTPException': HTTPException, 'SmartCanvasGroupExportRequest': SimpleNamespace,
            'output_file_from_url': lambda value: str(self.source) if value == '/output/source.png' else None,
        }
        functions = [copy.deepcopy(node) for node in ast.parse(SOURCE.read_text()).body
                     if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
                     and (node.name.startswith('smart_group_export_')
                          or node.name in {'export_smart_canvas_group', 'sanitize_export_filename'})]
        for node in functions:
            node.decorator_list = []
        exec(compile(ast.Module(body=functions, type_ignores=[]), str(SOURCE), 'exec'), self.env)
        env_patch = patch.dict(os.environ, {'SMART_GROUP_EXPORT_ROOTS': ''})
        env_patch.start()
        self.addCleanup(env_patch.stop)

    @staticmethod
    def item(kind='image', name='photo.png', text=''):
        return SimpleNamespace(kind=kind, name=name, text=text, url='/output/source.png')

    def export(self, folder='', items=None):
        payload = SimpleNamespace(folder=str(folder), group_name='我的分组', items=items or [self.item()])
        return asyncio.run(self.env['export_smart_canvas_group'](payload))

    def test_rejects_request_selected_server_code_folder_before_writing(self):
        target = self.code / 'main.py'
        target.write_bytes(b'original-service-code')
        with self.assertRaises(HTTPException) as result:
            self.export(self.code, [self.item(name='main.py')])
        self.assertEqual(result.exception.status_code, 400)
        self.assertEqual(target.read_bytes(), b'original-service-code')

    def test_rejects_parent_traversal_and_prefix_sibling(self):
        for folder in (self.output / '..' / 'service', self.root / 'output-outside' / 'new'):
            with self.subTest(folder=folder), self.assertRaises(HTTPException):
                self.export(folder)
        self.assertFalse((self.root / 'output-outside').exists())

    def test_rejects_symlink_escape_before_creating_nested_folder(self):
        (self.output / 'escape').symlink_to(self.code, target_is_directory=True)
        with self.assertRaises(HTTPException):
            self.export(self.output / 'escape' / 'nested')
        self.assertFalse((self.code / 'nested').exists())

    def test_default_and_configured_output_directory_still_export_full_batch(self):
        first = self.export(items=[self.item(), self.item('text', '提示词', '完整提示词')])
        target = Path(first['folder'])
        self.assertEqual(target.parent, self.output / 'smart-groups')
        self.assertEqual(first['count'], 2)
        self.assertEqual((target / 'photo.png').read_bytes(), self.source.read_bytes())
        self.assertEqual((target / '提示词.txt').read_text(), '完整提示词')
        second = self.export(self.generated / '已有输出目录')
        self.assertEqual(second['count'], 1)

    def test_admin_can_preconfigure_additional_root_but_request_cannot(self):
        configured = self.root / 'admin-export'
        configured.mkdir()
        with patch.dict(os.environ, {'SMART_GROUP_EXPORT_ROOTS': str(configured)}):
            result = self.export(configured / 'batch')
            self.assertEqual(result['count'], 1)
            with self.assertRaises(HTTPException):
                self.export(self.code)

    def test_windows_configured_roots_can_be_on_different_drives(self):
        proxy = SimpleNamespace(**vars(os))
        proxy.path = ntpath
        self.env['os'] = proxy
        self.env['OUTPUT_DIR'] = r'C:\service\output'
        self.env['OUTPUT_OUTPUT_DIR'] = r'D:\generated'
        resolved, root = self.env['smart_group_export_checked_path'](r'D:\generated\batch')
        self.assertEqual(resolved, r'D:\generated\batch')
        self.assertEqual(root, r'D:\generated')

    def test_repeated_exports_keep_existing_text_and_media_with_numbered_names(self):
        target = self.output / 'repeat'
        target.mkdir()
        (target / 'photo.png').write_bytes(b'previous-image')
        (target / 'note.txt').write_text('previous-text')
        items = [self.item(), self.item('text', 'note.txt', 'new-text')]
        for _ in range(2):
            self.assertEqual(self.export(target, items)['count'], 2)
        self.assertEqual((target / 'photo.png').read_bytes(), b'previous-image')
        self.assertEqual((target / 'note.txt').read_text(), 'previous-text')
        self.assertEqual((target / 'photo-2.png').read_bytes(), self.source.read_bytes())
        self.assertEqual((target / 'photo-3.png').read_bytes(), self.source.read_bytes())
        self.assertEqual((target / 'note-2.txt').read_text(), 'new-text')
        self.assertEqual((target / 'note-3.txt').read_text(), 'new-text')

    def test_parallel_exports_reserve_different_files_without_overwrite(self):
        target = self.output / 'parallel'
        barrier = threading.Barrier(8)
        def run(index):
            barrier.wait(timeout=3)
            return self.export(target, [self.item(), self.item('text', 'note.txt', f'text-{index}')])
        with ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(run, range(8)))
        self.assertEqual(sum(result['count'] for result in results), 16)
        self.assertEqual(len(list(target.glob('photo*.png'))), 8)
        self.assertEqual({file.read_text() for file in target.glob('note*.txt')}, {f'text-{n}' for n in range(8)})

    def test_existing_filename_symlinks_never_overwrite_their_targets(self):
        target = self.output / 'links'
        target.mkdir()
        protected = self.code / 'protected.txt'
        protected.write_bytes(b'protected')
        (target / 'photo.png').symlink_to(protected)
        (target / 'note.txt').symlink_to(protected)
        result = self.export(target, [self.item(), self.item('text', 'note.txt', 'new text')])
        self.assertEqual(result['count'], 2)
        self.assertEqual(protected.read_bytes(), b'protected')
        self.assertTrue((target / 'photo.png').is_symlink())
        self.assertEqual((target / 'photo-2.png').read_bytes(), self.source.read_bytes())
        self.assertEqual((target / 'note-2.txt').read_text(), 'new text')

    def test_failed_media_copy_removes_only_its_partial_file(self):
        target = self.output / 'failed'
        target.mkdir()
        (target / 'photo.png').write_bytes(b'previous')
        def broken_copy(source, destination, *args, **kwargs):
            if isinstance(destination, (str, os.PathLike)):
                Path(destination).write_bytes(b'half-file')
            else:
                destination.write(b'half-file')
            raise OSError('合成磁盘写入失败')
        with patch.object(shutil, 'copyfileobj', broken_copy), patch.object(shutil, 'copy2', broken_copy):
            with self.assertRaises(OSError):
                self.export(target)
        self.assertEqual((target / 'photo.png').read_bytes(), b'previous')
        self.assertEqual(sorted(file.name for file in target.iterdir()), ['photo.png'])

    def test_failed_text_copy_removes_partial_text_and_keeps_previous_file(self):
        target = self.output / 'text-failure'
        target.mkdir()
        (target / 'note.txt').write_text('previous-text')
        def broken_copy(source, destination):
            destination.write(b'partial-text')
            raise OSError('合成文本写入失败')
        with patch.object(shutil, 'copyfileobj', broken_copy), self.assertRaises(OSError):
            self.export(target, [self.item('text', 'note.txt', 'new-text')])
        self.assertEqual((target / 'note.txt').read_text(), 'previous-text')
        self.assertEqual(sorted(file.name for file in target.iterdir()), ['note.txt'])

    def test_directory_swapped_to_symlink_after_validation_is_not_followed(self):
        target = self.output / 'swapped'
        target.mkdir()
        original_open = os.open
        swapped = False
        def swapping_open(path, flags, *args, **kwargs):
            nonlocal swapped
            if path == 'swapped' and kwargs.get('dir_fd') is not None and not swapped:
                swapped = True
                target.rename(self.output / 'original-directory')
                target.symlink_to(self.code, target_is_directory=True)
            return original_open(path, flags, *args, **kwargs)
        proxy = SimpleNamespace(**vars(os))
        proxy.open = swapping_open
        proxy.supports_dir_fd = {*os.supports_dir_fd, swapping_open}
        self.env['os'] = proxy
        with self.assertRaises(HTTPException):
            self.export(target)
        self.assertTrue(swapped)
        self.assertEqual(list(self.code.iterdir()), [])

    def test_in_root_symlink_and_more_than_200_items_keep_existing_export_behavior(self):
        actual = self.output / 'actual'
        actual.mkdir()
        (self.output / 'alias').symlink_to(actual, target_is_directory=True)
        items = [self.item('text', f'{index}.txt', str(index)) for index in range(205)]
        result = self.export(self.output / 'alias', items)
        self.assertEqual(result['count'], 205)
        self.assertEqual(len(list(actual.iterdir())), 205)
        self.assertEqual((actual / '204.txt').read_text(), '204')


if __name__ == '__main__':
    unittest.main()

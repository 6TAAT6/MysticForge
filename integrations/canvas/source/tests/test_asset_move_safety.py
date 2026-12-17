"""在真实临时目录验证素材迁组后的文件保护，不启动应用或请求模型平台。"""
import ast
import copy
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
import time
from types import SimpleNamespace
import unittest
import urllib.parse
import uuid


SOURCE = Path(os.environ.get('CANVAS_TEST_SOURCE', Path(__file__).resolve().parents[1] / 'main.py'))
TREE = ast.parse(SOURCE.read_text(encoding='utf-8'))


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        super().__init__(str(detail))
        self.status_code = status_code


def asset_namespace(root):
    names = {
        'now_ms', 'default_asset_library', 'normalize_asset_library',
        'migrate_asset_item_registrations', 'load_asset_library', 'save_asset_library',
        'sort_asset_library_items', 'sanitize_asset_name', 'output_file_from_url',
        'find_asset_library', 'find_asset_category_in_library',
        'find_asset_category_with_library', 'remove_asset_library_file',
        'batch_move_asset_library_items', 'delete_asset_library_category',
    }
    nodes = [copy.deepcopy(node) for node in TREE.body
             if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names]
    for node in nodes:
        node.decorator_list = []
    constants = [copy.deepcopy(node) for node in TREE.body
                 if isinstance(node, ast.Assign)
                 and any(isinstance(target, ast.Name) and target.id == 'AVATAR_LEGACY_FLAT_FIELDS'
                         for target in node.targets)]
    namespace = {
        'os': os, 'json': json, 're': re, 'shutil': shutil, 'time': time,
        'urllib': urllib, 'uuid': uuid, 'HTTPException': HTTPException,
        'ASSETS_DIR': str(root / 'assets'),
        'ASSET_LIBRARY_DIR': str(root / 'assets' / 'library'),
        'OUTPUT_DIR': str(root / 'output'),
        'OUTPUT_OUTPUT_DIR': str(root / 'assets' / 'output'),
        'DATA_DIR': str(root / 'data'),
        'ASSET_LIBRARY_PATH': str(root / 'data' / 'asset_library.json'),
        'GLOBAL_LOOP': None,
        'log_event': lambda *args, **kwargs: None,
    }
    module = ast.Module(body=[
        ast.ImportFrom(module='__future__', names=[ast.alias(name='annotations')], level=0),
        *constants, *nodes,
    ], type_ignores=[])
    exec(compile(ast.fix_missing_locations(module), str(SOURCE), 'exec'), namespace)
    return namespace


class AssetMoveSafetyTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='canvas-asset-move-test-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.env = asset_namespace(self.root)
        self.categories = {
            key: {'id': key, 'name': key, 'type': 'image', 'dir': key, 'items': []}
            for key in ('A', 'B', 'C')
        }
        self.library = {
            'active_library_id': 'first',
            'libraries': [
                {'id': 'first', 'name': '第一个库', 'categories': [self.categories['A'], self.categories['B']]},
                {'id': 'second', 'name': '第二个库', 'categories': [self.categories['C']]},
            ],
        }

    def add_file(self, category, filename, identity, content=b'asset-content'):
        path = self.root / 'assets' / 'library' / category / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        item = {'id': identity, 'name': filename, 'kind': 'image',
                'url': '/assets/library/' + urllib.parse.quote(f'{category}/{filename}', safe='/')}
        self.categories[category]['items'].append(item)
        return path, item

    def save(self):
        self.env['save_asset_library'](self.library)

    def category(self, identity, library_id='first'):
        return self.env['find_asset_category_in_library'](
            self.env['load_asset_library'](), identity, library_id)

    async def move(self, ids, target, source_library='first', target_library='first'):
        return await self.env['batch_move_asset_library_items'](SimpleNamespace(
            ids=ids, library_id=source_library, target_library_id=target_library,
            target_category_id=target))

    async def test_moved_asset_keeps_original_url_when_source_group_is_deleted(self):
        moved_path, item = self.add_file('A', '迁组 图片.png', 'moved', b'moved-image')
        remaining_path, _ = self.add_file('A', '留在原组.png', 'remaining')
        original_url = item['url']
        self.save()

        await self.move(['moved'], 'B')
        await self.env['delete_asset_library_category']('A', 'first')

        self.assertTrue(moved_path.is_file(), '删除原分组不能删除已迁组素材')
        self.assertEqual(moved_path.read_bytes(), b'moved-image')
        self.assertEqual(self.category('B')['items'][0]['url'], original_url)
        self.assertEqual(Path(self.env['output_file_from_url'](original_url)).read_bytes(), b'moved-image')
        self.assertFalse(remaining_path.exists(), '原分组独占的素材仍应正常删除')
        self.assertIsNone(self.category('A'))

    async def test_repeated_cross_library_moves_preserve_old_canvas_reference(self):
        path, item = self.add_file('A', '图片.png', 'moved', b'cross-library-image')
        original_url = item['url']
        self.save()

        await self.move(['moved', 'moved'], 'B')
        await self.move(['moved'], 'C', target_library='second')
        await self.move(['moved'], 'C', target_library='second')
        await self.env['delete_asset_library_category']('A', 'first')
        await self.env['delete_asset_library_category']('B', 'first')

        self.assertTrue(path.is_file(), '多次跨库迁组后原 URL 必须继续可读')
        self.assertEqual(path.read_bytes(), b'cross-library-image')
        self.assertEqual([entry['url'] for entry in self.category('C', 'second')['items']], [original_url])

    async def test_previously_moved_asset_is_protected_without_new_move(self):
        path, item = self.add_file('A', '已有迁组.png', 'legacy', b'legacy-image')
        self.categories['A']['items'].clear()
        self.categories['C']['items'].append(item)
        self.save()

        await self.env['delete_asset_library_category']('A', 'first')

        self.assertTrue(path.is_file(), '已有迁组记录也应得到保护')
        self.assertEqual(path.read_bytes(), b'legacy-image')
        self.assertEqual(self.category('C', 'second')['items'][0]['url'], item['url'])

    async def test_duplicate_file_reference_in_another_library_is_retained(self):
        path, item = self.add_file('A', '共享 图片.png', 'original', b'shared-image')
        duplicate = dict(item, id='duplicate', url='/assets/library/A/共享 图片.png?preview=1')
        self.categories['C']['items'].append(duplicate)
        self.save()

        await self.env['delete_asset_library_category']('A', 'first')

        self.assertTrue(path.is_file(), '重复 URL 指向同一文件时不能破坏另一资产库')
        self.assertEqual(path.read_bytes(), b'shared-image')
        self.assertEqual(self.category('C', 'second')['items'][0]['id'], 'duplicate')

    async def test_exclusive_and_missing_assets_allow_empty_folder_cleanup(self):
        path, _ = self.add_file('A', '独占.png', 'exclusive')
        self.categories['A']['items'].append({
            'id': 'missing', 'url': '/assets/library/A/已经缺失.png', 'kind': 'image'})
        self.save()

        await self.env['delete_asset_library_category']('A', 'first')

        self.assertFalse(path.exists())
        self.assertFalse(path.parent.exists(), '没有其他文件时应移除空分组目录')
        self.assertIsNone(self.category('A'))

    async def test_unindexed_files_are_not_recursively_deleted(self):
        path, _ = self.add_file('A', '已登记.png', 'registered')
        unindexed = path.parent / '尚未登记.png'
        unindexed.write_bytes(b'unindexed-image')
        self.save()

        await self.env['delete_asset_library_category']('A', 'first')

        self.assertFalse(path.exists())
        self.assertTrue(unindexed.is_file(), '删除分组只清理其独占记录，不应递归清除其他磁盘文件')
        self.assertEqual(unindexed.read_bytes(), b'unindexed-image')


if __name__ == '__main__':
    unittest.main()

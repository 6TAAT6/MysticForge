"""验证画布内容保存不会覆盖独立修改的名称和图标，使用真实临时文件。"""
import ast
import asyncio
import copy
import json
import os
from pathlib import Path
import re
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest


SOURCE = Path(os.environ.get('CANVAS_TEST_SOURCE', Path(__file__).resolve().parents[1] / 'main.py'))
TREE = ast.parse(SOURCE.read_text())


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        super().__init__(str(detail))
        self.status_code, self.detail = status_code, detail


class CanvasMetadataOwnershipTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        self.file = self.folder / 'A.json'
        self.original = {'id': 'A', 'title': '旧名称', 'icon': 'layers', 'kind': 'classic',
                         'nodes': [{'id': 'original'}], 'connections': [], 'updated_at': 100,
                         'logs': [], 'settings': {'kept': True}, 'viewport': {'scale': 1}}
        self.file.write_text(json.dumps(self.original))
        self.clock = 200
        self.broadcasts = []

        async def broadcast(*args):
            self.broadcasts.append(args)

        self.env = dict(asyncio=asyncio, os=os, json=json, re=re, time=time,
                        HTTPException=HTTPException, CANVAS_LOCK=threading.RLock(),
                        CANVAS_DIR=str(self.folder), CANVAS_RECORD_CACHE={},
                        cache_canvas_metadata=lambda *args: None, update_canvas_index=lambda *args: None,
                        log_event=lambda *args, **kwargs: None, now_ms=lambda: self.clock,
                        normalize_canvas_kind=lambda value: value, canvas_record=dict,
                        manager=SimpleNamespace(broadcast_canvas_updated=broadcast))
        names = {'canvas_path', 'load_canvas', 'write_canvas_file', 'save_canvas',
                 'persist_canvas_update', 'update_canvas', 'update_canvas_meta'}
        functions = [copy.deepcopy(node) for node in TREE.body
                     if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names]
        for function in functions:
            function.decorator_list = []
            function.returns = None
            for arg in function.args.args:
                arg.annotation = None
        exec(compile(ast.Module(body=functions, type_ignores=[]), str(SOURCE), 'exec'), self.env)

    def read(self):
        return json.loads(self.file.read_text())

    def payload(self, **changes):
        values = {'title': '旧名称', 'icon': 'layers', 'nodes': [{'id': 'original'}, {'id': 'generated', 'url': '/output/new.png'}],
                  'connections': [{'id': 'link', 'from': 'original', 'to': 'generated'}], 'logs': [{'id': 'result'}],
                  'settings': {'quality': 'high'}, 'viewport': {'scale': 1}, 'base_updated_at': 100, 'client_id': 'test'}
        values.update(changes)
        return SimpleNamespace(**values)

    async def metadata(self, **changes):
        values = dict(title=None, icon=None, owner=None, color=None, pinned=None, project=None, board_x=None, board_y=None)
        values.update(changes)
        return await self.env['update_canvas_meta']('A', SimpleNamespace(**values))

    async def test_old_generation_snapshot_preserves_renamed_title_and_changed_icon(self):
        await self.metadata(title='已改的新名称', icon='star')
        self.assertEqual(self.read()['updated_at'], 100, '仅修改元数据不能改变列表更新时间与排序')
        response = await self.env['update_canvas']('A', self.payload())
        stored = self.read()
        self.assertEqual(stored['title'], '已改的新名称')
        self.assertEqual(stored['icon'], 'star')
        self.assertEqual([node['id'] for node in stored['nodes']], ['original', 'generated'])
        self.assertEqual(stored['connections'], [{'id': 'link', 'from': 'original', 'to': 'generated'}])
        self.assertEqual(stored['logs'], [{'id': 'result'}])
        self.assertEqual(stored['settings'], {'quality': 'high'})
        self.assertEqual(response['updated_at'], 200)

    async def test_success_response_returns_current_metadata_for_the_saving_page(self):
        await self.metadata(title='远端名称', icon='heart')
        response = await self.env['update_canvas']('A', self.payload())
        self.assertEqual(response.get('title'), '远端名称')
        self.assertEqual(response.get('icon'), 'heart')

    async def test_legacy_client_repeated_saves_cannot_revert_metadata(self):
        await self.metadata(title='独立改名', icon='star')
        first = await self.env['update_canvas']('A', self.payload())
        self.clock = 300
        await self.env['update_canvas']('A', self.payload(base_updated_at=first['updated_at']))
        self.assertEqual(self.read()['title'], '独立改名')
        self.assertEqual(self.read()['icon'], 'star')
        self.assertEqual(self.read()['updated_at'], 300)

    async def test_metadata_after_content_save_keeps_generated_nodes_and_timestamp(self):
        await self.env['update_canvas']('A', self.payload())
        await self.metadata(title='生成后改名', icon='heart')
        stored = self.read()
        self.assertEqual(stored['title'], '生成后改名')
        self.assertEqual(stored['icon'], 'heart')
        self.assertEqual(len(stored['nodes']), 2)
        self.assertEqual(stored['updated_at'], 200)

    async def test_content_version_conflicts_still_reject_stale_nodes(self):
        await self.env['update_canvas']('A', self.payload())
        with self.assertRaises(HTTPException) as caught:
            await self.env['update_canvas']('A', self.payload(nodes=[{'id': 'stale'}]))
        self.assertEqual(caught.exception.status_code, 409)
        self.assertEqual(len(self.read()['nodes']), 2)


if __name__ == '__main__':
    unittest.main()

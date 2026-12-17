"""验证管理接口在触及配置或外部服务前校验角色，共享素材与生成仍可使用。"""
import ast
import asyncio
import contextlib
import contextvars
import copy
import inspect
import json
import os
from pathlib import Path
import re
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
import urllib.parse
import uuid


SOURCE = Path(os.environ.get('CANVAS_TEST_SOURCE', Path(__file__).resolve().parents[1] / 'main.py'))
TREE = ast.parse(SOURCE.read_text(encoding='utf-8'))
ADMIN_HANDLERS = {
    'update_from_github', 'get_update_backups', 'rollback_update',
    'update_storage_settings', 'save_comfyui_instances',
    'save_providers', 'get_global_token', 'test_provider_connection',
    'probe_async_endpoint', 'fetch_upstream_models_from_payload', 'fetch_upstream_models',
    'fetch_runninghub_workflow', 'save_runninghub_workflow', 'delete_runninghub_workflow',
    'upload_workflow', 'save_workflow_config', 'delete_workflow',
    'jimeng_logout', 'jimeng_login_start', 'jimeng_login_status',
    'register_shared_folder', 'unregister_shared_folder',
}


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        super().__init__(str(detail))
        self.status_code, self.detail = status_code, detail


class Response:
    def __init__(self, content=None, status_code=200, **kwargs):
        self.content, self.status_code = content, status_code


def functions(names, env):
    nodes = []
    for node in TREE.body:
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) or node.name not in names:
            continue
        node = copy.deepcopy(node)
        node.decorator_list = []
        # 避免仅用于框架参数绑定的构造器在导入测试时读取应用配置。
        node.args.defaults = [ast.Constant(None) if isinstance(value, ast.Call) else value
                              for value in node.args.defaults]
        nodes.append(node)
    module = ast.Module(body=[ast.ImportFrom(module='__future__', names=[ast.alias(name='annotations')], level=0), *nodes], type_ignores=[])
    exec(compile(ast.fix_missing_locations(module), str(SOURCE), 'exec'), env)
    return env


class AdminBoundaryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.user = contextvars.ContextVar('admin-boundary-user', default=None)
        self.env = functions(ADMIN_HANDLERS | {
            'current_auth_user', 'require_admin', 'application_auth_middleware', '_auth_html_request',
            '_storage_abs_path', 'save_storage_settings', 'apply_storage_settings',
            'shared_resolve_register', 'shared_folders_load', 'shared_folders_save',
            'shared_folder_abs', 'sanitize_asset_name', 'now_ms',
        }, {
            'AUTH_CURRENT_USER': self.user, 'AUTH_ADMIN_ROLES': {'admin', 'super_admin'},
            'HTTPException': HTTPException, 'os': os, 'json': json, 're': re,
            'time': time, 'uuid': uuid, 'urllib': urllib,
            'JSONResponse': Response, 'HTMLResponse': Response, 'RedirectResponse': Response,
            'diagnostic_context': lambda **kwargs: contextlib.nullcontext(),
            'auth_request_user': lambda request: self.user.get(),
            'require_canvas_access': lambda *args: None,
            'require_project_access': lambda *args: None,
            'clear_storage_index_cache': lambda *args: None,
        })

    async def denied_handlers(self, actor, expected_status):
        token = self.user.set(actor)
        try:
            for name in sorted(ADMIN_HANDLERS):
                with self.subTest(handler=name, role=(actor or {}).get('role')):
                    handler = self.env[name]
                    required = [None for parameter in inspect.signature(handler).parameters.values()
                                if parameter.default is inspect.Parameter.empty]
                    error = None
                    try:
                        result = handler(*required)
                        if inspect.isawaitable(result):
                            await result
                    except Exception as exc:
                        error = exc
                    self.assertIsInstance(error, HTTPException, '管理接口必须先拒绝访问，再读取参数、文件或执行命令')
                    self.assertEqual(error.status_code, expected_status)
        finally:
            self.user.reset(token)

    async def test_members_are_denied_before_management_side_effects(self):
        await self.denied_handlers({'id': 'member', 'role': 'member'}, 403)

    async def test_leaders_are_denied_before_management_side_effects(self):
        await self.denied_handlers({'id': 'leader', 'role': 'leader'}, 403)

    async def test_unauthenticated_handler_invocation_is_denied(self):
        await self.denied_handlers(None, 401)

    async def test_admins_can_keep_configured_storage_outside_project(self):
        for role in ('admin', 'super_admin'):
            with self.subTest(role=role), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                project = root / 'project'
                external = root / 'existing-media'
                external.mkdir()
                (external / 'existing.png').write_bytes(b'existing-media')
                self.env.update(BASE_DIR=str(project), DATA_DIR=str(project / 'data'),
                    STORAGE_SETTINGS_FILE=str(project / 'data' / 'storage_settings.json'),
                    DEFAULT_STORAGE_DIRS={kind: str(project / kind) for kind in ('upload', 'generated', 'local')})
                token = self.user.set({'id': role, 'role': role})
                try:
                    response = await self.env['update_storage_settings']({'generated': str(external)})
                finally:
                    self.user.reset(token)
                self.assertEqual(response['dirs']['generated'], str(external))
                stored = json.loads(Path(self.env['STORAGE_SETTINGS_FILE']).read_text())
                self.assertEqual(stored['generated'], str(external))
                self.assertEqual((external / 'existing.png').read_bytes(), b'existing-media')

    async def test_admin_can_register_and_unregister_shared_folder(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'team-media').mkdir()
            self.env.update(BASE_DIR=str(root), DATA_DIR=str(root / 'data'),
                SHARED_FOLDERS_FILE=str(root / 'data' / 'shared_folders.json'), SHARED_FOLDERS_LOCK=threading.Lock())
            token = self.user.set({'id': 'admin', 'role': 'admin'})
            try:
                response = await self.env['register_shared_folder'](SimpleNamespace(path='team-media', name='共享素材'))
                folder_id = response['folder']['id']
                self.assertEqual(self.env['shared_folders_load']()['folders'][0]['id'], folder_id)
                await self.env['unregister_shared_folder'](folder_id)
            finally:
                self.user.reset(token)
            self.assertEqual(self.env['shared_folders_load']()['folders'], [])
            self.assertTrue((root / 'team-media').is_dir())

    async def test_member_generation_and_shared_media_routes_stay_reachable(self):
        routes = [
            ('POST', '/api/canvas-image-tasks'), ('GET', '/api/canvas-image-tasks/task'),
            ('POST', '/api/canvas-video'), ('POST', '/api/online-image'),
            ('POST', '/api/runninghub/submit'), ('POST', '/api/runninghub/workflow-submit'),
            ('POST', '/api/jimeng/query-media'), ('POST', '/api/workflows/custom/sample.json/run'),
            ('GET', '/api/providers'), ('GET', '/api/workflows/custom/sample.json'),
            ('GET', '/api/storage-settings'), ('GET', '/api/storage-files'),
            ('GET', '/api/shared-folders/team/tree'), ('GET', '/api/shared-folders/team/file'),
            ('POST', '/api/shared-folders/import'), ('POST', '/api/asset-library/items'),
            ('POST', '/api/asset-library/items/move'), ('DELETE', '/api/asset-library/items/item'),
        ]
        token = self.user.set({'id': 'member', 'role': 'member'})
        try:
            for method, route in routes:
                with self.subTest(method=method, route=route):
                    entered = []
                    async def call_next(request):
                        entered.append(request.url.path)
                        return Response({'ok': True})
                    request = SimpleNamespace(method=method, url=SimpleNamespace(path=route, query=''),
                                              state=SimpleNamespace(), headers={})
                    result = await self.env['application_auth_middleware'](request, call_next)
                    self.assertEqual(result.status_code, 200)
                    self.assertEqual(entered, [route])
        finally:
            self.user.reset(token)


if __name__ == '__main__':
    unittest.main()

"""真实 HTTP/SQLite 测试：覆盖共享权限、引用失效、并发覆盖及旧图片隔离。"""
import asyncio
import copy
from contextlib import closing
import sqlite3
import os
from unittest.mock import patch
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

from fastapi import FastAPI, HTTPException
import httpx

MODULE_PATH = Path(__file__).resolve().parents[1] / 'canvas_enhancements.py'


def module_under_test():
    if not MODULE_PATH.exists():
        return None
    spec = importlib.util.spec_from_file_location('canvas_enhancements', MODULE_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class EnhancementApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='canvas-enhancement-test-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.database = self.root / 'data' / 'enhancements.sqlite3'
        self.image = self.root / 'saved.png'
        self.image.write_bytes(b'original-image-bytes')
        self.library = {'active_library_id': 'first', 'libraries': [
            {'id': 'first', 'categories': [
                {'id': 'characters', 'type': 'image', 'items': [
                    {'id': 'face', 'name': '阿岚', 'kind': 'image', 'url': '/assets/library/a/face.png',
                     'width': 600, 'height': 800, 'registrations': {'provider': {'api_key': 'SECRET'}}},
                    {'id': 'body', 'name': '立绘', 'kind': 'image', 'url': '/assets/library/a/body.png'},
                    {'id': 'movie', 'name': '视频', 'kind': 'video', 'url': '/assets/library/a/movie.mp4'},
                ]},
            ]},
            {'id': 'second', 'categories': [{'id': 'characters', 'type': 'image', 'items': [
                {'id': 'face', 'name': '别人的阿岚', 'kind': 'image', 'url': '/assets/library/b/face.png'},
            ]}]},
        ]}
        self.user = {'id': 'alice', 'role': 'member', 'password_hash': 'SECRET'}
        self.app = FastAPI()
        self.mod = module_under_test()
        if self.mod is not None:
            self.mod.configure_canvas_enhancements(
                self.app, load_asset_library=lambda: copy.deepcopy(self.library),
                current_auth_user=self.auth, database_path=self.database)
        @self.app.get('/api/existing-image')
        def existing_image():
            return {'bytes': self.image.read_bytes().decode()}
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app),
                                       base_url='http://testserver')
        self.addAsyncCleanup(self.client.aclose)

    def auth(self):
        if not self.user:
            raise HTTPException(401, '请先登录')
        return self.user

    def suite(self, **changes):
        return dict({'name': '阿岚参考', 'kind': 'character', 'aliases': ['阿岚'], 'variant': '黑衣',
                     'members': [{'library_id': 'first', 'category_id': 'characters',
                                  'item_id': 'face', 'role': '脸部近景'}]}, **changes)

    def template(self, **changes):
        return dict({'name': '自定义模板', 'body': '{{character}}在{{scene}}，{{character}}微笑。',
                     'variables': [{'key': 'character', 'label': '角色', 'default': '阿岚'},
                                   {'key': 'scene', 'label': '场景', 'default': '茶馆'}]}, **changes)

    async def write(self, method, path, payload=None, **kwargs):
        headers = kwargs.pop('headers', {'Origin': 'http://testserver'})
        return await self.client.request(method, path, json=payload, headers=headers, **kwargs)

    async def create_suite(self, **changes):
        response = await self.write('POST', '/api/canvas-enhancements/suites', self.suite(**changes))
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()['suite']

    async def test_registered_api_returns_three_readonly_templates_and_initializes_lazily(self):
        self.assertFalse(self.database.exists())
        response = await self.client.get('/api/canvas-enhancements')
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body['schema_version'], 1)
        self.assertEqual(body['suites'], [])
        self.assertEqual(len(body['templates']), 3)
        self.assertTrue(all(row['builtin'] and row['readonly'] for row in body['templates']))
        self.assertTrue(self.database.is_file())

    async def test_suite_resolves_exact_ids_in_order_without_leaking_source_metadata(self):
        suite = await self.create_suite(members=[
            {'library_id': 'first', 'category_id': 'characters', 'item_id': 'body', 'role': '立绘'},
            {'library_id': 'first', 'category_id': 'characters', 'item_id': 'face', 'role': '近景'},
        ])
        self.assertEqual([m['url'] for m in suite['members']],
                         ['/assets/library/a/body.png', '/assets/library/a/face.png'])
        self.assertEqual(suite['members'][1]['width'], 600)
        self.assertEqual(suite['members'][1]['height'], 800)
        self.assertEqual(suite['revision'], 1)
        self.assertNotIn('SECRET', json.dumps(suite))
        self.assertNotIn('registrations', suite['members'][1])
        self.assertEqual(self.image.read_bytes(), b'original-image-bytes')

    async def test_deleted_source_stays_unavailable_despite_same_name_or_id_elsewhere(self):
        saved = await self.create_suite()
        self.library['libraries'][0]['categories'][0]['items'].pop(0)
        self.library['libraries'][0]['categories'][0]['items'].append(
            {'id': 'replacement', 'name': '阿岚', 'kind': 'image', 'url': '/assets/library/new.png'})
        response = await self.client.get('/api/canvas-enhancements')
        member = response.json()['suites'][0]['members'][0]
        self.assertEqual(member['item_id'], 'face')
        self.assertFalse(member['available'])
        self.assertEqual(member['url'], '')
        renamed = await self.write('PUT', '/api/canvas-enhancements/suites/' + saved['id'],
                                   self.suite(name='保留失效项', revision=1))
        self.assertEqual(renamed.status_code, 200, renamed.text)
        self.assertFalse(renamed.json()['suite']['members'][0]['available'])

    async def test_moved_source_requires_rebinding_exact_category(self):
        await self.create_suite()
        category = self.library['libraries'][0]['categories'][0]
        item = category['items'].pop(0)
        self.library['libraries'][0]['categories'].append({'id': 'moved', 'items': [item]})
        response = await self.client.get('/api/canvas-enhancements')
        self.assertFalse(response.json()['suites'][0]['members'][0]['available'])

    async def test_stale_update_and_delete_cannot_overwrite_another_users_changes(self):
        suite = await self.create_suite()
        self.user = {'id': 'bob', 'role': 'member'}
        path = '/api/canvas-enhancements/suites/' + suite['id']
        updated = await self.write('PUT', path, self.suite(name='同事更新', revision=1))
        self.assertEqual(updated.status_code, 200, updated.text)
        self.assertEqual(updated.json()['suite']['revision'], 2)
        conflict = await self.write('PUT', path, self.suite(name='过期覆盖', revision=1))
        self.assertEqual(conflict.status_code, 409)
        conflict = await self.write('DELETE', path + '?revision=1')
        self.assertEqual(conflict.status_code, 409)
        deleted = await self.write('DELETE', path + '?revision=2')
        self.assertEqual(deleted.status_code, 200)
        self.assertEqual((await self.client.get('/api/canvas-enhancements')).json()['suites'], [])
        self.assertEqual(self.image.read_bytes(), b'original-image-bytes')

    async def test_anonymous_cannot_read_or_write_and_does_not_initialize_database(self):
        self.user = None
        response = await self.client.get('/api/canvas-enhancements')
        self.assertEqual(response.status_code, 401)
        response = await self.write('POST', '/api/canvas-enhancements/suites', self.suite())
        self.assertEqual(response.status_code, 401)
        self.assertFalse(self.database.exists())

    async def test_cross_origin_null_origin_and_missing_origin_writes_are_rejected(self):
        for headers in ({'Origin': 'https://evil.example'}, {'Origin': 'null'}, {},
                        {'Origin': 'http://testserver.evil.example'},
                        {'Origin': 'http://testserver', 'Sec-Fetch-Site': 'cross-site'}):
            with self.subTest(headers=headers):
                response = await self.write('POST', '/api/canvas-enhancements/suites', self.suite(), headers=headers)
                self.assertEqual(response.status_code, 403, response.text)
        self.assertFalse(self.database.exists())

    async def test_same_origin_referer_fallback_allows_older_browser(self):
        response = await self.write('POST', '/api/canvas-enhancements/suites', self.suite(),
                                    headers={'Referer': 'http://testserver/static/canvas.html?id=1'})
        self.assertEqual(response.status_code, 201, response.text)

    async def test_forged_forwarded_origin_does_not_authorize_write(self):
        response = await self.write('POST', '/api/canvas-enhancements/suites', self.suite(), headers={
            'Origin': 'https://evil.example', 'X-Forwarded-Host': 'evil.example',
            'X-Forwarded-Proto': 'https'})
        self.assertEqual(response.status_code, 403)

    async def test_unknown_image_video_and_extra_url_fields_are_rejected(self):
        for member in [
            {'library_id': 'missing', 'category_id': 'characters', 'item_id': 'face', 'role': '近景'},
            {'library_id': 'first', 'category_id': 'characters', 'item_id': 'movie', 'role': '近景'},
            {'library_id': 'first', 'category_id': 'characters', 'item_id': 'face', 'role': '近景',
             'url': 'http://169.254.169.254/secret'},
        ]:
            with self.subTest(member=member):
                response = await self.write('POST', '/api/canvas-enhancements/suites', self.suite(members=[member]))
                self.assertEqual(response.status_code, 422, response.text)

    async def test_unsafe_source_url_is_not_exposed_or_accepted(self):
        for url in ('https://evil.example/image.png?token=SECRET', 'javascript:alert(1)',
                    '/assets/library/../../data/users.json', '/assets/library/%2e%2e/%2e%2e/data/users.json'):
            self.library['libraries'][0]['categories'][0]['items'][0]['url'] = url
            response = await self.write('POST', '/api/canvas-enhancements/suites', self.suite())
            self.assertEqual(response.status_code, 422, response.text)

    async def test_registered_chinese_and_percent_filename_is_preserved(self):
        self.library['libraries'][0]['categories'][0]['items'][0]['url'] = '/assets/library/a/100%25%20%E7%BA%AF%E6%A3%89.png'
        suite = await self.create_suite()
        self.assertEqual(suite['members'][0]['url'], '/assets/library/a/100%25%20%E7%BA%AF%E6%A3%89.png')

    async def test_field_and_request_limits_reject_before_persistence(self):
        for changes in ({'name': ' '}, {'name': '名' * 101}, {'kind': 'video'},
                        {'aliases': ['x'] * 11}, {'members': []},
                        {'members': self.suite()['members'] * 33},
                        {'aliases': [42]}, {'variant': {'nested': 'bad'}}, {'revision': True}):
            with self.subTest(changes=changes):
                response = await self.write('POST', '/api/canvas-enhancements/suites', self.suite(**changes))
                self.assertEqual(response.status_code, 422, response.text)
        response = await self.client.post('/api/canvas-enhancements/suites',
            content=b' ' * 70000, headers={'Origin': 'http://testserver', 'Content-Type': 'application/json'})
        self.assertEqual(response.status_code, 413)

    async def test_malformed_json_and_wrong_content_type_are_safe_errors(self):
        response = await self.client.post('/api/canvas-enhancements/suites', content='{broken',
            headers={'Origin': 'http://testserver', 'Content-Type': 'application/json'})
        self.assertEqual(response.status_code, 400)
        response = await self.client.post('/api/canvas-enhancements/suites', content='{}',
            headers={'Origin': 'http://testserver', 'Content-Type': 'text/plain'})
        self.assertEqual(response.status_code, 415)

    async def test_template_crud_uses_cas_and_builtin_templates_cannot_be_changed(self):
        created = await self.write('POST', '/api/canvas-enhancements/templates', self.template())
        self.assertEqual(created.status_code, 201, created.text)
        template = created.json()['template']
        self.assertFalse(template['readonly'])
        path = '/api/canvas-enhancements/templates/' + template['id']
        updated = await self.write('PUT', path, self.template(name='修改后', revision=1))
        self.assertEqual(updated.status_code, 200)
        self.assertEqual((await self.write('DELETE', path + '?revision=1')).status_code, 409)
        self.assertEqual((await self.write('DELETE', path + '?revision=2')).status_code, 200)
        builtin = (await self.client.get('/api/canvas-enhancements')).json()['templates'][0]
        path = '/api/canvas-enhancements/templates/' + builtin['id']
        self.assertEqual((await self.write('PUT', path, self.template(revision=1))).status_code, 403)
        self.assertEqual((await self.write('DELETE', path + '?revision=1')).status_code, 403)

    async def test_template_unknown_variables_duplicates_and_executable_fields_are_rejected(self):
        for changes in (
            {'body': '{{missing}}'},
            {'variables': self.template()['variables'] * 2},
            {'variables': [{'key': '__proto__', 'label': '危险', 'default': ''}], 'body': '{{__proto__}}'},
            {'variables': [{'key': 'x.y', 'label': '非法', 'default': ''}], 'body': '{{x.y}}'},
            {'model': 'override'}, {'body': 'x' * 20001},
        ):
            with self.subTest(changes=changes):
                response = await self.write('POST', '/api/canvas-enhancements/templates', self.template(**changes))
                self.assertEqual(response.status_code, 422, response.text)

    async def test_database_failure_is_lazy_and_cannot_break_existing_image_api(self):
        self.root.joinpath('data').write_text('not a directory', encoding='utf-8')
        response = await self.client.get('/api/existing-image')
        self.assertEqual(response.json(), {'bytes': 'original-image-bytes'})
        response = await self.client.get('/api/canvas-enhancements')
        self.assertEqual(response.status_code, 503, response.text)
        self.assertNotIn(str(self.root), response.text)
        response = await self.client.get('/api/existing-image')
        self.assertEqual(response.json(), {'bytes': 'original-image-bytes'})

    async def test_parallel_writers_have_one_winner_without_lost_update(self):
        suite = await self.create_suite()
        path = '/api/canvas-enhancements/suites/' + suite['id']
        responses = await asyncio.gather(*[
            self.write('PUT', path, self.suite(name=f'同事{i}', revision=1)) for i in range(8)
        ])
        self.assertEqual(sorted(response.status_code for response in responses), [200] + [409] * 7)
        body = (await self.client.get('/api/canvas-enhancements')).json()
        self.assertEqual(body['suites'][0]['revision'], 2)

    async def test_collection_cap_does_not_block_update_or_delete(self):
        suite = await self.create_suite()
        # 大集合夹具只写本测试独有 SQLite，检验真实 API 对已有集合的容量判断。
        with closing(sqlite3.connect(self.database)) as conn, conn:
            raw = conn.execute('SELECT payload FROM documents WHERE id=?', (suite['id'],)).fetchone()[0]
            conn.executemany('INSERT INTO documents VALUES(?,?,?,?,?,?)',
                             [(f'suite_fixture_{i}', 'suite', raw, 1, i, i) for i in range(499)])
        response = await self.write('POST', '/api/canvas-enhancements/suites', self.suite())
        self.assertEqual(response.status_code, 409, response.text)
        path = '/api/canvas-enhancements/suites/' + suite['id']
        response = await self.write('PUT', path, self.suite(name='满额时仍可编辑', revision=1))
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual((await self.write('DELETE', path + '?revision=2')).status_code, 200)
        self.assertEqual((await self.write('POST', '/api/canvas-enhancements/suites', self.suite())).status_code, 201)

    async def test_source_load_failure_is_generic_and_other_routes_continue(self):
        await self.create_suite()
        broken_app = FastAPI()
        def broken_source():
            raise RuntimeError('SECRET internal storage failure')
        self.mod.configure_canvas_enhancements(broken_app, load_asset_library=broken_source,
            current_auth_user=self.auth, database_path=self.database)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=broken_app, raise_app_exceptions=False),
                                     base_url='http://testserver') as client:
            response = await client.get('/api/canvas-enhancements')
        self.assertEqual(response.status_code, 503, response.text)
        self.assertNotIn('SECRET', response.text)
        self.assertEqual((await self.client.get('/api/existing-image')).json(), {'bytes': 'original-image-bytes'})

    async def test_default_database_uses_private_state_directory_and_version_one(self):
        self.mod.__file__ = str(self.root / 'canvas_enhancements.py')
        app = FastAPI()
        with patch.dict(os.environ, {'CANVAS_ENHANCEMENTS_DB': ''}):
            self.mod.configure_canvas_enhancements(app, load_asset_library=lambda: self.library,
                                                   current_auth_user=self.auth)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://testserver') as client:
            self.assertEqual((await client.get('/api/canvas-enhancements')).status_code, 200)
        expected = self.root / 'state' / 'canvas_enhancements.sqlite3'
        self.assertTrue(expected.exists(), '默认新增元数据应在独立 state，不进入旧素材 data 目录')
        self.assertEqual(expected.stat().st_mode & 0o777, 0o600)
        self.assertEqual(expected.parent.stat().st_mode & 0o777, 0o700)
        with closing(sqlite3.connect(expected)) as conn, conn:
            self.assertEqual(conn.execute('PRAGMA user_version').fetchone()[0], 1)

    async def test_unknown_future_schema_is_rejected_without_downgrade(self):
        self.database.parent.mkdir()
        with closing(sqlite3.connect(self.database)) as conn, conn:
            conn.execute('PRAGMA user_version=99')
        response = await self.client.get('/api/canvas-enhancements')
        self.assertEqual(response.status_code, 503, response.text)
        with closing(sqlite3.connect(self.database)) as conn, conn:
            self.assertEqual(conn.execute('PRAGMA user_version').fetchone()[0], 99)
            self.assertEqual(conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall(), [])

    async def test_database_write_lock_does_not_block_existing_image_request(self):
        suite = await self.create_suite()
        conn = sqlite3.connect(self.database)
        self.addCleanup(conn.close)
        conn.execute('BEGIN EXCLUSIVE')
        write = asyncio.create_task(self.write('PUT', '/api/canvas-enhancements/suites/' + suite['id'],
                                               self.suite(name='锁释放后保存', revision=1)))
        try:
            await asyncio.sleep(0.02)
            response = await asyncio.wait_for(self.client.get('/api/existing-image'), timeout=0.5)
            self.assertEqual(response.json(), {'bytes': 'original-image-bytes'})
        finally:
            conn.rollback()
            response = await write
        self.assertEqual(response.status_code, 200, response.text)

    async def test_chunked_oversize_request_is_rejected_without_content_length(self):
        async def chunks():
            yield b' ' * 40000
            yield b' ' * 40000
        response = await self.client.post('/api/canvas-enhancements/suites', content=chunks(),
            headers={'Origin': 'http://testserver', 'Content-Type': 'application/json'})
        self.assertEqual(response.status_code, 413, response.text)
        self.assertFalse(self.database.exists())

    async def test_sqlite_persists_across_router_recreation(self):
        await self.create_suite()
        app = FastAPI()
        self.mod.configure_canvas_enhancements(app, load_asset_library=lambda: copy.deepcopy(self.library),
            current_auth_user=self.auth, database_path=self.database)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://testserver') as client:
            body = (await client.get('/api/canvas-enhancements')).json()
        self.assertEqual(body['suites'][0]['name'], '阿岚参考')
        self.assertEqual(body['suites'][0]['members'][0]['url'], '/assets/library/a/face.png')


if __name__ == '__main__':
    unittest.main()

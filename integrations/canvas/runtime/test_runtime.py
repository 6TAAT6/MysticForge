"""在无网络临时容器中验证副本登录和直接进入画布，不调用模型。"""
import json
import os
from pathlib import Path
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

bootstrap = Path('/tmp/canvas-test-bootstrap.json')
bootstrap.write_text(json.dumps({'accounts': [
    {'username': 'canvas-admin', 'display_name': '副本管理员', 'role': 'super_admin', 'password': 'synthetic-admin-password'},
    {'username': 'canvas-creator', 'display_name': '副本创作者', 'role': 'member', 'password': 'synthetic-creator-password'},
]}))
bootstrap.chmod(0o600)
os.environ['TIANGONG_BOOTSTRAP_FILE'] = str(bootstrap)

from fastapi.testclient import TestClient
import runtime_entry


class RuntimeTests(unittest.TestCase):
    def test_unauthenticated_requests_remain_protected(self):
        with TestClient(runtime_entry.app) as client:
            self.assertEqual(client.get('/api/canvases').status_code, 401)
            response = client.get('/', follow_redirects=False)
            self.assertEqual(response.status_code, 303)
            self.assertTrue(response.headers['location'].startswith('/login'))

    def test_login_directly_enters_private_canvas_and_does_not_duplicate(self):
        with TestClient(runtime_entry.app) as client:
            response = client.post('/api/auth/login', json={'username': 'canvas-creator', 'password': 'synthetic-creator-password'})
            self.assertEqual(response.status_code, 200)
            self.assertIn('tiangong_canvas_session', response.cookies)
            before = len(client.get('/api/canvases').json()['canvases'])
            response = client.get('/', follow_redirects=False)
            self.assertEqual(response.status_code, 303)
            self.assertTrue(response.headers['location'].startswith('/static/canvas.html?id='))
            canvas_id = response.headers['location'].split('id=')[1]
            self.assertEqual(client.get(response.headers['location']).status_code, 200)
            self.assertEqual(client.get('/api/canvases/' + canvas_id).status_code, 200)
            repeated = client.get('/', follow_redirects=False)
            self.assertEqual(repeated.headers['location'], response.headers['location'])
            self.assertEqual(len(client.get('/api/canvases').json()['canvases']), max(before, 1))
            self.assertEqual(client.put('/api/providers', json=[]).status_code, 403)

    def test_cross_origin_write_is_rejected_for_logged_in_user(self):
        with TestClient(runtime_entry.app) as client:
            client.post('/api/auth/login', json={'username': 'canvas-creator', 'password': 'synthetic-creator-password'})
            response = client.post('/api/canvases', json={'title': '外站伪造请求'}, headers={'Origin': 'https://example.com'})
            self.assertEqual(response.status_code, 403)


class DirectEntryTests(unittest.TestCase):
    def client(self, **kwargs):
        client = TestClient(runtime_entry.app, **kwargs)
        self.addCleanup(client.close)
        return client

    def test_fresh_browser_enters_canvas_as_member_without_login_form(self):
        client = self.client()
        users_before = Path(runtime_entry.main.USERS_FILE).read_bytes()
        response = client.get('/')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.url.path, '/static/canvas.html')
        self.assertNotIn('type="password"', response.text)
        self.assertTrue(all(item.status_code == 303 for item in response.history))
        actor = client.get('/api/auth/me').json()['user']
        self.assertEqual((actor['username'], actor['role']), ('canvas-creator', 'member'))
        self.assertFalse(actor['can_manage_api'])
        self.assertFalse(actor['can_manage_users'])
        self.assertEqual(Path(runtime_entry.main.USERS_FILE).read_bytes(), users_before)
        self.assertEqual(client.get('/static/api-settings.html').status_code, 403)
        self.assertEqual(client.get('/api/config/token').status_code, 403)
        self.assertEqual(client.put('/api/providers', json=[]).status_code, 403)
        self.assertEqual(client.post('/api/users', json={}).status_code, 403)

    def test_canvas_and_workbench_deep_links_survive_new_session(self):
        owner = self.client()
        owner.get('/')
        canvas = owner.post('/api/canvases', json={'title': '直入测试保留节点'}).json()['canvas']
        canvas['nodes'] = [{'id': 'direct-entry-preserved'}]
        runtime_entry.main.save_canvas(canvas)
        path = Path(runtime_entry.main.canvas_path(canvas['id']))
        before = path.read_bytes()
        target = '/static/canvas.html?id=' + canvas['id']
        response = self.client().get(target)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(str(response.url), 'http://testserver' + target)
        self.assertEqual(path.read_bytes(), before)
        project = 'direct-' + uuid.uuid4().hex
        client = self.client()
        response = client.get('/workbench/project.html', params={'project_id': project, 'title': '中文 项目 & 甲'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.url.path, '/workbench/project.html')
        self.assertEqual(response.url.params['project_id'], project)
        self.assertEqual(response.url.params['title'], '中文 项目 & 甲')
        linked = client.post('/api/workbench/project-canvas', json={'project_id': project, 'title': '中文 项目 & 甲'}, headers={'Origin': 'http://testserver'})
        self.assertEqual(linked.status_code, 200)
        self.assertNotEqual(linked.json()['canvas_id'], canvas['id'])
        self.assertEqual(path.read_bytes(), before)

    def test_effective_cookie_flags_and_valid_session_are_preserved(self):
        for scheme in ['http', 'https']:
            with self.subTest(scheme=scheme):
                client = self.client(base_url=scheme + '://testserver')
                response = client.get('/login', follow_redirects=False)
                self.assertEqual(response.status_code, 303)
                self.assertEqual(response.headers['location'], '/')
                flags = response.headers['set-cookie'].lower()
                for flag in ['httponly', 'samesite=lax', 'path=/', 'max-age=604800']:
                    self.assertIn(flag, flags)
                self.assertEqual('; secure' in flags, scheme == 'https')
                self.assertEqual(response.headers['cache-control'], 'no-store')
                repeated = client.get('/login', follow_redirects=False)
                self.assertEqual(repeated.status_code, 303)
                self.assertNotIn('set-cookie', repeated.headers)
        client = self.client()
        client.post('/api/auth/login', json={'username': 'canvas-admin', 'password': 'synthetic-admin-password'})
        actor = client.get('/api/auth/me').json()['user']
        response = client.get('/login', params={'next': '/static/canvas-list.html'}, follow_redirects=False)
        self.assertEqual(response.headers['location'], '/static/canvas-list.html')
        self.assertNotIn('set-cookie', response.headers)
        self.assertEqual(client.get('/api/auth/me').json()['user'], actor)
        self.assertEqual(actor['role'], 'super_admin')

    def test_invalid_and_expired_cookie_receive_member_session(self):
        creator = runtime_entry.main.auth_user_by_username('canvas-creator')
        with patch.object(runtime_entry.main.time, 'time', return_value=1):
            expired = runtime_entry.main.auth_issue_token(creator)
        for token in ['invalid-cookie', expired]:
            client = self.client()
            client.cookies.set('tiangong_canvas_session', token, domain='testserver.local', path='/')
            response = client.get('/login', follow_redirects=False)
            self.assertEqual(response.status_code, 303)
            self.assertIn('set-cookie', response.headers)
            actor = client.get('/api/auth/me').json()['user']
            self.assertEqual((actor['id'], actor['role']), (creator['id'], 'member'))

    def test_explicit_admin_form_keeps_password_login_available(self):
        client = self.client()
        client.get('/')
        response = client.get('/login?admin=1')
        self.assertEqual(response.status_code, 200)
        self.assertIn('type="password"', response.text)
        self.assertNotIn('set-cookie', response.headers)
        response = client.post('/api/auth/login', json={'username': 'canvas-admin', 'password': 'incorrect-test-password'})
        self.assertEqual(response.status_code, 401)
        self.assertEqual(client.get('/api/auth/me').json()['user']['role'], 'member')
        response = client.post('/api/auth/login', json={'username': 'canvas-admin', 'password': 'synthetic-admin-password'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(client.get('/api/auth/me').json()['user']['role'], 'super_admin')

    def test_missing_disabled_or_privileged_creator_fail_closed(self):
        original = runtime_entry.main.load_users()
        files_before = {path.name: path.read_bytes() for path in Path(runtime_entry.main.CANVAS_DIR).glob('*.json')}
        try:
            for change in ['missing', 'disabled', 'admin', 'super_admin', 'missing-enabled']:
                with self.subTest(change=change):
                    changed = [dict(user) for user in original]
                    creator = next(user for user in changed if user['username'] == 'canvas-creator')
                    if change == 'missing':
                        changed.remove(creator)
                    elif change == 'disabled':
                        creator['enabled'] = False
                    elif change == 'missing-enabled':
                        creator.pop('enabled')
                    else:
                        creator['role'] = change
                    runtime_entry.main.save_users(changed)
                    users_before = Path(runtime_entry.main.USERS_FILE).read_bytes()
                    response = self.client().get('/login', follow_redirects=False)
                    self.assertEqual(response.status_code, 503)
                    self.assertNotIn('set-cookie', response.headers)
                    self.assertEqual(Path(runtime_entry.main.USERS_FILE).read_bytes(), users_before)
                    self.assertEqual({path.name: path.read_bytes() for path in Path(runtime_entry.main.CANVAS_DIR).glob('*.json')}, files_before)
        finally:
            runtime_entry.main.save_users(original)

    def test_account_storage_error_is_not_treated_as_anonymous(self):
        client = self.client()
        client.get('/')
        path = Path(runtime_entry.main.USERS_FILE)
        original = path.read_bytes()
        try:
            path.write_text('{broken')
            for probe in [client, self.client()]:
                response = probe.get('/login', follow_redirects=False)
                self.assertEqual(response.status_code, 503)
                self.assertNotIn('set-cookie', response.headers)
                self.assertEqual(path.read_text(), '{broken')
        finally:
            path.write_bytes(original)

    def test_unsafe_return_targets_are_rejected_before_cookie_is_issued(self):
        targets = ['https://evil.example', '//evil.example', '///evil.example', '/\\evil.example',
            '/static/canvas.html\r\nLocation: https://evil.example', '/login', '/login?admin=1',
            '/static/login.html', '/./login', '/folder/../login', '/%6cogin', '/%2f%2fevil.example',
            '/%252f%252fevil.example', '/%5cevil.example', '/%0aevil.example',
            'http://testserver@evil.example', '/static/canvas.html#unexpected', '/api/providers']
        clients = [self.client(), self.client()]
        clients[1].get('/')
        for target in targets:
            for client in clients:
                with self.subTest(target=target):
                    response = client.get('/login', params={'next': target}, follow_redirects=False)
                    self.assertEqual(response.status_code, 400)
                    self.assertNotIn('location', response.headers)
                    self.assertNotIn('set-cookie', response.headers)
        # 原管理表单与服务端对重复参数的取值顺序不同，重复 next 必须直接拒绝。
        for admin in ['0', '1']:
            for targets in [('/\\evil.example', '/'), ('/', '/\\evil.example')]:
                for client in clients:
                    with self.subTest(admin=admin, targets=targets):
                        response = client.get('/login', params=[('admin', admin), ('next', targets[0]), ('next', targets[1])], follow_redirects=False)
                        self.assertEqual(response.status_code, 400)
                        self.assertNotIn('set-cookie', response.headers)

    def test_cross_site_login_cannot_lead_to_automatic_project_creation(self):
        before = {path.name: path.read_bytes() for path in Path(runtime_entry.main.CANVAS_DIR).glob('*.json')}
        target = '/workbench/project.html?project_id=cross-site-login&title=不能创建'
        for address, params in [('/login', {'next': target}), (target, None), ('/', None)]:
            client = self.client()
            response = client.get(address, params=params, headers={'Sec-Fetch-Site': 'cross-site'})
            self.assertEqual(response.status_code, 403)
            self.assertNotIn('set-cookie', response.headers)
            self.assertNotIn('tiangong_canvas_session', client.cookies)
        same_site = self.client().get('/login', params={'next': target}, headers={'Sec-Fetch-Site': 'same-site'}, follow_redirects=False)
        self.assertEqual(same_site.status_code, 303)
        self.assertEqual({path.name: path.read_bytes() for path in Path(runtime_entry.main.CANVAS_DIR).glob('*.json')}, before)


class EmbeddingTests(unittest.TestCase):
    def test_canvas_and_bridge_allow_only_workbench_frame(self):
        with TestClient(runtime_entry.app) as client:
            response = client.get('/')
            self.assertEqual(response.status_code, 200)
            self.assertIn('/workbench/embed.js', response.text)
            self.assertEqual(response.headers['content-security-policy'], 'frame-ancestors http://192.168.10.52:18076')
            self.assertNotIn('x-frame-options', response.headers)
            before = client.get('/api/canvases').json()['canvases']
            bridge = client.get('/workbench/project.html?project_id=embed-check&title=内嵌项目')
            self.assertIn('frame-ancestors http://192.168.10.52:18076', bridge.headers['content-security-policy'])
            self.assertIn("default-src 'none'", bridge.headers['content-security-policy'])
            self.assertIn("script-src 'nonce-", bridge.headers['content-security-policy'])
            self.assertNotIn('x-frame-options', bridge.headers)
            self.assertIn('tiangong-canvas-prepare-exit', bridge.text)
            self.assertEqual(client.get('/api/canvases').json()['canvases'], before)

    def test_nested_assistant_is_only_same_origin_exception(self):
        with TestClient(runtime_entry.app) as client:
            client.get('/')
            assistant = client.get('/static/gpt-chat.html')
            self.assertEqual(assistant.headers['content-security-policy'], "frame-ancestors 'self' http://192.168.10.52:18076")
            for path in ['/static/canvas-list.html', '/login?admin=1', '/static/index.html']:
                response = client.get(path)
                self.assertEqual(response.headers['content-security-policy'], 'frame-ancestors http://192.168.10.52:18076')
            self.assertEqual(client.get('/workbench/project.html?project_id=forged&title=外站', headers={'Sec-Fetch-Site':'cross-site'}).status_code,403)

    def test_embed_script_keeps_authentication_and_fixed_message_origin(self):
        with TestClient(runtime_entry.app) as client:
            self.assertEqual(client.get('/workbench/embed.js').status_code,401)
            client.get('/')
            script = client.get('/workbench/embed.js')
            self.assertEqual(script.status_code,200)
            self.assertIn('http://192.168.10.52:18076',script.text)
            self.assertIn('saveCanvas',script.text)
            self.assertEqual(script.headers['x-content-type-options'],'nosniff')
            self.assertEqual(script.headers['referrer-policy'],'no-referrer')


class WorkbenchProjectTests(unittest.TestCase):
    def client(self, role='creator'):
        client = TestClient(runtime_entry.app)
        response = client.post('/api/auth/login', json={
            'username': 'canvas-' + role,
            'password': 'synthetic-' + role + '-password',
        })
        self.assertEqual(response.status_code, 200)
        self.addCleanup(client.close)
        return client

    def bind(self, client, project_id, title='项目甲', **extra):
        return client.post('/api/workbench/project-canvas',
            json={'project_id': project_id, 'title': title, **extra},
            headers={'Origin': 'http://testserver'})

    def test_auth_origin_and_input_fail_closed(self):
        anonymous = TestClient(runtime_entry.app)
        self.addCleanup(anonymous.close)
        response = self.bind(anonymous, 'project-auth')
        self.assertEqual(response.status_code, 401)
        page = anonymous.get('/workbench/project.html?project_id=project-auth&title=标题', follow_redirects=False)
        self.assertEqual(page.status_code, 303)
        self.assertIn('/login?next=', page.headers['location'])
        client = self.client()
        before = len(client.get('/api/canvases').json()['canvases'])
        for origin in [None, 'https://example.com', 'http://testserver.evil', 'http://192.168.10.52:18076']:
            headers = {} if origin is None else {'Origin': origin}
            response = client.post('/api/workbench/project-canvas', json={'project_id':'forged', 'title':'不能创建'}, headers=headers)
            self.assertEqual(response.status_code, 403)
        for project_id in ['../outside', 'a/b', '', 'a' * 129]:
            self.assertEqual(self.bind(client, project_id).status_code, 422)
        self.assertEqual(self.bind(client, 'forged-owner', owner_id='somebody-else').status_code, 422)
        self.assertEqual(self.bind(client, 'long-title', title='字' * 81).status_code, 422)
        self.assertEqual(len(client.get('/api/canvases').json()['canvases']), before)

    def test_repeated_projects_keep_separate_canvases_and_existing_nodes(self):
        client = self.client()
        existing = client.post('/api/canvases', json={'title':'已有两节点画布'}).json()['canvas']
        existing['nodes'] = [{'id':'preserved-one', 'type':'text'}, {'id':'preserved-two', 'type':'image'}]
        runtime_entry.main.save_canvas(existing)
        original = Path(runtime_entry.main.canvas_path(existing['id'])).read_bytes()
        a, b = 'a-' + uuid.uuid4().hex, 'b-' + uuid.uuid4().hex
        response = self.bind(client, a, '工作台项目甲')
        self.assertEqual(response.status_code, 200)
        first = response.json()
        second = self.bind(client, b, '工作台项目乙').json()
        self.assertNotEqual(first['canvas_id'], second['canvas_id'])
        self.assertNotIn(existing['id'], [first['canvas_id'], second['canvas_id']])
        self.assertEqual(self.bind(client, a, '更名不覆盖画布').json()['canvas_id'], first['canvas_id'])
        for result, title in [(first, '工作台项目甲'), (second, '工作台项目乙')]:
            saved = client.get('/api/canvases/' + result['canvas_id']).json()['canvas']
            self.assertEqual(saved['title'], title)
            self.assertEqual(saved['nodes'], [])
            self.assertEqual(result['url'], '/static/canvas.html?id=' + result['canvas_id'])
        self.assertEqual(Path(runtime_entry.main.canvas_path(existing['id'])).read_bytes(), original)
        self.assertIn(client.get('/', follow_redirects=False).headers['location'], [first['url'], second['url']])
        self.assertEqual(self.bind(self.client(), a).json()['canvas_id'], first['canvas_id'])

    def test_same_workbench_id_is_scoped_to_each_account(self):
        project_id = 'account-' + uuid.uuid4().hex
        creator = self.client()
        admin = self.client('admin')
        a = self.bind(creator, project_id)
        b = self.bind(admin, project_id)
        self.assertEqual(a.status_code, 200)
        self.assertEqual(b.status_code, 200)
        self.assertNotEqual(a.json()['canvas_id'], b.json()['canvas_id'])
        self.assertEqual(creator.get('/api/canvases/' + b.json()['canvas_id']).status_code, 404)

    def test_simultaneous_clicks_create_only_one_canvas(self):
        clients = [self.client() for _ in range(4)]
        project_id = 'parallel-' + uuid.uuid4().hex
        before = len(clients[0].get('/api/canvases').json()['canvases'])
        with ThreadPoolExecutor(max_workers=4) as pool:
            responses = list(pool.map(lambda client: self.bind(client, project_id), clients))
        self.assertEqual([r.status_code for r in responses], [200] * 4)
        self.assertEqual(len({r.json()['canvas_id'] for r in responses}), 1)
        self.assertEqual(len(clients[0].get('/api/canvases').json()['canvases']), before + 1)

    def test_missing_or_trashed_binding_is_not_silently_replaced(self):
        client = self.client()
        project_id = 'deleted-' + uuid.uuid4().hex
        response = self.bind(client, project_id)
        self.assertEqual(response.status_code, 200)
        canvas_id = response.json()['canvas_id']
        self.assertEqual(client.delete('/api/canvases/' + canvas_id).status_code, 200)
        self.assertEqual(self.bind(client, project_id).status_code, 409)
        self.assertEqual(client.post('/api/canvases/' + canvas_id + '/restore').status_code, 200)
        self.assertEqual(self.bind(client, project_id).json()['canvas_id'], canvas_id)

    def test_bridge_is_read_only_escaped_and_blocks_cross_site_navigation(self):
        client = self.client()
        before = len(client.get('/api/canvases').json()['canvases'])
        response = client.get('/workbench/project.html', params={'project_id':'html-' + uuid.uuid4().hex, 'title':'项目<script>alert(1)</script>'})
        self.assertEqual(response.status_code, 200)
        self.assertIn('项目&lt;script&gt;alert(1)&lt;/script&gt;', response.text)
        self.assertNotIn('<script>alert(1)</script>', response.text)
        self.assertEqual(len(client.get('/api/canvases').json()['canvases']), before)
        self.assertEqual(client.get('/workbench/project.html?project_id=cross-site&title=不创建', headers={'Sec-Fetch-Site':'cross-site'}).status_code, 403)

    def test_corrupted_mapping_does_not_create_or_delete_canvases(self):
        client = self.client()
        first = self.bind(client, 'corrupt-existing-' + uuid.uuid4().hex)
        self.assertEqual(first.status_code, 200)
        mapping = runtime_entry.WORKBENCH_LINKS_FILE
        original = mapping.read_bytes()
        before = client.get('/api/canvases').json()['canvases']
        try:
            mapping.write_text('{broken')
            self.assertEqual(self.bind(client, 'corrupt-new-' + uuid.uuid4().hex).status_code, 503)
            self.assertEqual(client.get('/api/canvases').json()['canvases'], before)
        finally:
            mapping.write_bytes(original)

    def test_mapping_save_failure_can_recover_without_duplicate_canvas(self):
        client = self.client()
        project_id = 'retry-' + uuid.uuid4().hex
        before = {item['id'] for item in client.get('/api/canvases').json()['canvases']}
        with patch.object(runtime_entry, 'write_workbench_links', side_effect=OSError('模拟磁盘写入失败')):
            self.assertEqual(self.bind(client, project_id).status_code, 503)
        after_failure = {item['id'] for item in client.get('/api/canvases').json()['canvases']}
        self.assertEqual(len(after_failure - before), 1)
        response = self.bind(client, project_id)
        self.assertEqual(response.status_code, 200)
        self.assertEqual({response.json()['canvas_id']}, after_failure - before)
        self.assertEqual({item['id'] for item in client.get('/api/canvases').json()['canvases']}, after_failure)

    def test_mapping_cannot_point_to_old_canvas_or_another_project(self):
        client = self.client()
        old = client.post('/api/canvases', json={'title':'不能认领的旧画布'}).json()['canvas']
        old['nodes'] = [{'id':'old-one'}, {'id':'old-two'}]
        runtime_entry.main.save_canvas(old)
        old_path = Path(runtime_entry.main.canvas_path(old['id']))
        original_old = old_path.read_bytes()
        project_id = 'wrong-map-' + uuid.uuid4().hex
        own = self.bind(client, project_id).json()['canvas_id']
        other = self.bind(client, 'other-' + uuid.uuid4().hex).json()['canvas_id']
        mapping = runtime_entry.WORKBENCH_LINKS_FILE
        original = mapping.read_bytes()
        data = json.loads(original)
        key = next(key for key in data['links'] if key.endswith(':' + project_id))
        try:
            for wrong in [old['id'], other]:
                data['links'][key] = wrong
                mapping.write_text(json.dumps(data))
                self.assertEqual(self.bind(client, project_id).status_code, 409)
                self.assertEqual(old_path.read_bytes(), original_old)
        finally:
            mapping.write_bytes(original)
        own_path = Path(runtime_entry.main.canvas_path(own))
        original_own = own_path.read_bytes()
        damaged = json.loads(original_own)
        damaged['id'] = other
        try:
            own_path.write_text(json.dumps(damaged))
            self.assertEqual(self.bind(client, project_id).status_code, 409)
        finally:
            own_path.write_bytes(original_own)

    def test_first_marked_save_failure_leaves_no_unbound_canvas(self):
        client = self.client()
        project_id = 'first-save-' + uuid.uuid4().hex
        before = {item['id'] for item in client.get('/api/canvases').json()['canvases']}
        original_save = runtime_entry.main.save_canvas
        def fail_marked_save(canvas):
            if canvas.get('workbench_project_id'):
                raise OSError('模拟带关联标记的首次保存失败')
            return original_save(canvas)
        with patch.object(runtime_entry.main, 'save_canvas', side_effect=fail_marked_save):
            self.assertEqual(self.bind(client, project_id).status_code, 503)
        self.assertEqual({item['id'] for item in client.get('/api/canvases').json()['canvases']}, before)
        response = self.bind(client, project_id)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(client.get('/api/canvases').json()['canvases']), len(before) + 1)

    def test_interrupted_first_save_recovers_without_duplicate_canvas(self):
        client = self.client()
        project_id = 'interrupted-' + uuid.uuid4().hex
        before = {item['id'] for item in client.get('/api/canvases').json()['canvases']}
        original_save = runtime_entry.main.save_canvas
        def save_then_interrupt(canvas):
            original_save(canvas)
            raise OSError('模拟首次落盘后进程中断')
        with patch.object(runtime_entry.main, 'save_canvas', side_effect=save_then_interrupt):
            self.assertEqual(self.bind(client, project_id).status_code, 503)
        created = {item['id'] for item in client.get('/api/canvases').json()['canvases']} - before
        self.assertEqual(len(created), 1)
        response = self.bind(client, project_id)
        self.assertEqual(response.status_code, 200)
        self.assertEqual({response.json()['canvas_id']}, created)
        self.assertEqual(len(client.get('/api/canvases').json()['canvases']), len(before) + 1)


if __name__ == '__main__':
    unittest.main()

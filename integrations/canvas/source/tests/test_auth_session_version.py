"""使用合成签名秘密与真实临时用户文件，验证改密只撤销目标用户的旧会话。"""
import ast
import asyncio
import base64
import contextvars
import contextlib
import copy
import hashlib
import hmac
import io
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest


SOURCE = Path(os.environ.get('CANVAS_TEST_SOURCE', Path(__file__).resolve().parents[1] / 'main.py'))
TREE = ast.parse(SOURCE.read_text(encoding='utf-8'))


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        super().__init__(str(detail))
        self.status_code, self.detail = status_code, detail


class WebSocketDisconnect(Exception):
    pass


class SyntheticSocket:
    def __init__(self, cookie='', before_accept=None):
        self.cookies = {'session-test-cookie': cookie}
        self.accepted = False
        self.closed = []
        self.messages = []
        self.before_accept = before_accept
        self.receiving = asyncio.Event()
        self.finished = asyncio.Event()
        self.before_send = None

    async def accept(self):
        if self.before_accept:
            await self.before_accept()
        self.accepted = True

    async def close(self, code=1000):
        self.closed.append(code)
        self.finished.set()

    async def receive_text(self):
        self.receiving.set()
        await self.finished.wait()
        raise WebSocketDisconnect()

    async def send_text(self, value):
        if self.before_send:
            await self.before_send(value)
        if self.closed:
            raise RuntimeError('合成连接已经关闭')
        self.messages.append(json.loads(value))


class AuthSessionVersionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='canvas-session-test-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.actor = contextvars.ContextVar('session-test-user', default=None)
        self.secret = b'synthetic-signing-secret-for-tests-only'
        self.env = dict(os=os, json=json, re=re, time=time, asyncio=asyncio, base64=base64, secrets=secrets,
                        hmac=hmac, hashlib=hashlib, HTTPException=HTTPException,
                        WebSocketDisconnect=WebSocketDisconnect, AUTH_COOKIE_NAME='session-test-cookie',
                        AUTH_LOCK=threading.Lock(), AUTH_CURRENT_USER=self.actor,
                        AUTH_ADMIN_ROLES={'admin', 'super_admin'}, AUTH_SESSION_SECONDS=604800,
                        DATA_DIR=str(self.root), USERS_FILE=str(self.root / 'users.json'),
                        USERS_CACHE=None, USERS_CACHE_SIGNATURE=None, _auth_secret=lambda: self.secret,
                        log_event=lambda *args, **kwargs: None)
        names = {'_auth_now_ms', '_auth_b64encode', '_auth_b64decode', '_load_users_unlocked',
                 'load_users', 'save_users', 'hash_auth_password', 'verify_auth_password',
                 'auth_user_by_id', 'auth_issue_token', 'auth_user_from_token', 'current_auth_user',
                 'normalize_auth_username', 'update_managed_user', 'auth_parent_role_allowed',
                 'ConnectionManager', 'websocket_endpoint'}
        nodes = [copy.deepcopy(node) for node in TREE.body
                 if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name in names]
        for node in nodes:
            node.decorator_list = []
        module = ast.Module(body=[ast.ImportFrom(module='__future__', names=[ast.alias(name='annotations')], level=0), *nodes], type_ignores=[])
        exec(compile(ast.fix_missing_locations(module), str(SOURCE), 'exec'), self.env)
        self.env['manager'] = self.env['ConnectionManager']()
        self.stdout = io.StringIO()
        output_redirect = contextlib.redirect_stdout(self.stdout)
        output_redirect.__enter__()
        self.addCleanup(output_redirect.__exit__, None, None, None)
        self.env['auth_public_user'] = lambda user: {'id': user['id'], 'display_name': user.get('display_name')}
        password_hash = self.env['hash_auth_password']('synthetic-old-password')
        self.env['save_users']([
            {'id': 'admin', 'username': 'synthetic-admin', 'role': 'admin', 'enabled': True, 'password_hash': password_hash},
            {'id': 'member', 'username': 'synthetic-member', 'role': 'member', 'enabled': True, 'created_by': 'admin', 'password_hash': password_hash},
        ])

    def user(self, identity='member'):
        return self.env['auth_user_by_id'](identity)

    def token(self, identity='member'):
        return self.env['auth_issue_token'](self.user(identity))

    def legacy_token(self, identity='member'):
        payload = {'uid': identity, 'iat': int(time.time()), 'exp': int(time.time()) + 3600, 'nonce': 'synthetic'}
        body = self.env['_auth_b64encode'](json.dumps(payload).encode())
        signature = self.env['_auth_b64encode'](hmac.new(self.secret, body.encode(), hashlib.sha256).digest())
        return body + '.' + signature

    async def update(self, values, target='member', actor='member', before_json=None):
        async def body():
            if before_json:
                await before_json()
            return values
        token = self.actor.set(self.user(actor))
        try:
            return await self.env['update_managed_user'](target, SimpleNamespace(json=body))
        finally:
            self.actor.reset(token)

    async def connect_socket(self, identity='member', client_id='browser'):
        socket = SyntheticSocket(self.token(identity))
        task = asyncio.create_task(self.env['websocket_endpoint'](socket, client_id))
        await asyncio.wait_for(socket.receiving.wait(), 1)
        self.addAsyncCleanup(self.close_socket, socket, task)
        return socket, task

    async def close_socket(self, socket, task):
        socket.finished.set()
        await asyncio.wait_for(task, 1)

    async def test_password_change_rejects_old_tokens_and_accepts_new_login_token(self):
        old, legacy = self.token(), self.legacy_token()
        await self.update({'password': 'synthetic-new-password'})
        self.assertIsNone(self.env['auth_user_from_token'](old))
        self.assertIsNone(self.env['auth_user_from_token'](legacy))
        self.assertEqual(self.user().get('session_version'), 1)
        self.assertTrue(self.env['verify_auth_password']('synthetic-new-password', self.user()['password_hash']))
        self.assertEqual(self.env['auth_user_from_token'](self.token())['id'], 'member')

    async def test_legacy_version_zero_sessions_survive_until_that_user_changes_password(self):
        self.assertEqual(self.env['auth_user_from_token'](self.legacy_token())['id'], 'member')
        self.assertEqual(self.env['auth_user_from_token'](self.token())['id'], 'member')
        await self.update({'display_name': '新显示名称'})
        self.assertEqual(self.env['auth_user_from_token'](self.legacy_token())['display_name'], '新显示名称')

    async def test_admin_reset_only_revokes_target_user(self):
        admin_token, member_token = self.token('admin'), self.token()
        await self.update({'password': 'synthetic-reset-password'}, actor='admin')
        self.assertIsNone(self.env['auth_user_from_token'](member_token))
        self.assertEqual(self.env['auth_user_from_token'](admin_token)['id'], 'admin')

    async def test_repeated_password_changes_increment_existing_version(self):
        await self.update({'password': 'synthetic-first-password'})
        intermediate = self.token()
        await self.update({'password': 'synthetic-second-password'})
        self.assertEqual(self.user().get('session_version'), 2)
        self.assertIsNone(self.env['auth_user_from_token'](intermediate))
        self.assertEqual(self.env['auth_user_from_token'](self.token())['id'], 'member')

    async def test_failed_password_validation_does_not_revoke_session(self):
        old = self.token()
        with self.assertRaises(HTTPException) as caught:
            await self.update({'password': 'short'})
        self.assertEqual(caught.exception.status_code, 400)
        self.assertEqual(self.env['auth_user_from_token'](old)['id'], 'member')

    async def test_disabled_user_still_cannot_use_existing_token(self):
        old = self.token()
        users = self.env['load_users']()
        next(user for user in users if user['id'] == 'member')['enabled'] = False
        self.env['save_users'](users)
        self.assertIsNone(self.env['auth_user_from_token'](old))

    async def test_pending_profile_request_cannot_restore_password_or_session_version(self):
        old = self.token()
        arrived, release = asyncio.Event(), asyncio.Event()
        async def wait_for_body():
            arrived.set()
            await release.wait()
        profile = asyncio.create_task(self.update({'display_name': '并发显示名称'}, before_json=wait_for_body))
        await arrived.wait()
        await self.update({'password': 'synthetic-reset-password'}, actor='admin')
        release.set()
        await profile
        self.assertIsNone(self.env['auth_user_from_token'](old), '等待请求体的旧资料请求不能重新启用已撤销会话')
        self.assertEqual(self.user().get('session_version'), 1)
        self.assertTrue(self.env['verify_auth_password']('synthetic-reset-password', self.user()['password_hash']))
        self.assertEqual(self.user()['display_name'], '并发显示名称')

    async def test_password_reset_closes_target_sockets_and_keeps_other_user_connected(self):
        first, first_task = await self.connect_socket(client_id='browser-1')
        second, second_task = await self.connect_socket(client_id='browser-2')
        other, _ = await self.connect_socket('admin', 'admin-browser')
        manager = self.env['manager']
        await self.update({'password': 'synthetic-reset-password'}, actor='admin')
        self.assertEqual(first.closed, [4401], '管理员重置密码应关闭目标用户已建立连接')
        self.assertEqual(second.closed, [4401])
        await asyncio.wait_for(asyncio.gather(first_task, second_task), 1)
        self.assertEqual(other.closed, [])
        self.assertEqual(manager.active_connections, [other])
        self.assertEqual(set(manager.connection_clients), {other})
        self.assertEqual(manager.user_connections, {'admin-browser': other})
        self.assertEqual(manager.connection_users, {other: 'admin'})
        before = len(other.messages)
        await manager.broadcast_new_image({'images': ['/output/synthetic.png']})
        self.assertEqual(len(other.messages), before + 1)

    async def test_old_cookie_cannot_open_websocket_after_password_change(self):
        old = self.token()
        await self.update({'password': 'synthetic-new-password'})
        socket = SyntheticSocket(old)
        await self.env['websocket_endpoint'](socket, 'old-browser')
        self.assertFalse(socket.accepted)
        self.assertEqual(socket.closed, [4401])
        self.assertEqual(self.env['manager'].active_connections, [])

    async def test_profile_edit_does_not_close_existing_websocket(self):
        socket, _ = await self.connect_socket()
        await self.update({'display_name': '只改显示名称'})
        self.assertEqual(socket.closed, [])
        self.assertIn(socket, self.env['manager'].active_connections)

    async def test_accept_wait_cannot_register_an_already_revoked_cookie(self):
        arrived, release = asyncio.Event(), asyncio.Event()
        async def blocked_accept():
            arrived.set()
            await release.wait()
        socket = SyntheticSocket(self.token(), before_accept=blocked_accept)
        task = asyncio.create_task(self.env['websocket_endpoint'](socket, 'slow-browser'))
        self.addAsyncCleanup(self.close_socket, socket, task)
        await arrived.wait()
        await self.update({'password': 'synthetic-new-password'})
        release.set()
        # 让握手恢复到首次读取或主动关闭，不通过取消来掩盖泄漏。
        for _ in range(20):
            if task.done() or socket.receiving.is_set():
                break
            await asyncio.sleep(0)
        self.assertEqual(socket.closed, [4401], '握手等待期间改密后也不能留下未撤销连接')
        self.assertNotIn(socket, self.env['manager'].active_connections)

    async def test_revocation_and_failed_broadcast_cleanup_are_idempotent(self):
        socket, socket_task = await self.connect_socket('member', 'shared-browser')
        other, _ = await self.connect_socket('admin', 'shared-browser')
        arrived, release = asyncio.Event(), asyncio.Event()
        async def blocked_send(value):
            if json.loads(value).get('type') == 'new_image':
                arrived.set()
                await release.wait()
        socket.before_send = blocked_send
        manager = self.env['manager']
        broadcasting = asyncio.create_task(manager.broadcast_new_image({'images': ['/output/synthetic.png']}))
        await arrived.wait()
        await self.update({'password': 'synthetic-new-password'}, actor='admin')
        release.set()
        await asyncio.wait_for(broadcasting, 1)
        self.assertEqual(socket.closed, [4401])
        await asyncio.wait_for(socket_task, 1)
        self.assertEqual(manager.active_connections, [other])
        self.assertEqual(manager.user_connections, {'shared-browser': other}, '清理旧连接不能删除同 client_id 的另一用户连接')
        self.assertNotIn(socket, manager.connection_clients)
        self.assertNotIn(socket, manager.connection_users)


if __name__ == '__main__':
    unittest.main()

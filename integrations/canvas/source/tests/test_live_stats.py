"""在线去重、到期、任务生命周期与专属账号权限的行为回归。"""
import asyncio
import ast
import json
import threading
from pathlib import Path
import unittest
from fastapi import HTTPException
from starlette.responses import JSONResponse

from live_stats import LiveActivity, LiveActivityMiddleware, can_view_live_stats


class LiveActivityTests(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        self.activity = LiveActivity(clock=lambda: self.now)

    def test_only_exact_admin_account_has_permission(self):
        self.assertTrue(can_view_live_stats({'id': 'owner', 'username': 'admin', 'role': 'super_admin'}))
        for user in [None, {}, {'username': 'other', 'role': 'super_admin'},
                     {'id': 'admin', 'display_name': 'admin', 'username': 'member', 'role': 'admin'},
                     {'username': 'admin', 'role': 'member'},
                     {'username': 'admin', 'role': 'admin', 'enabled': False}]:
            with self.subTest(user=user):
                self.assertFalse(can_view_live_stats(user))

    def test_multiple_tabs_and_requests_count_one_account(self):
        self.activity.touch('member-a')
        self.activity.touch('member-a')
        self.activity.touch('member-b')
        self.activity.touch('')
        self.assertEqual(self.activity.snapshot([])['online_users'], 2)

    def test_stale_accounts_expire_but_heartbeat_keeps_other_account_online(self):
        self.activity.touch('member-a')
        self.activity.touch('member-b')
        self.now = 145
        self.activity.touch('member-b')
        self.now = 161
        self.assertEqual(self.activity.snapshot([])['online_users'], 1)
        self.now = 206
        self.assertEqual(self.activity.snapshot([])['online_users'], 0)

    def test_queued_and_running_plus_direct_requests_do_not_count_history(self):
        token = self.activity.begin()
        tasks = [{'status': status} for status in ['queued', 'running', 'succeeded', 'failed', 'jimeng_pending']]
        self.assertEqual(self.activity.snapshot(tasks)['active_tasks'], 3)
        self.activity.end(token)
        self.activity.end(token)
        self.assertEqual(self.activity.snapshot(tasks)['active_tasks'], 2)


class MiddlewareTests(unittest.IsolatedAsyncioTestCase):
    async def test_stream_remains_counted_until_response_finishes(self):
        activity = LiveActivity()
        started, release = asyncio.Event(), asyncio.Event()
        async def app(scope, receive, send):
            await send({'type': 'http.response.start', 'status': 200, 'headers': []})
            started.set()
            await release.wait()
            await send({'type': 'http.response.body', 'body': b'done'})
        async def send(message):
            pass
        middleware = LiveActivityMiddleware(app, activity)
        scope = {'type': 'http', 'method': 'POST', 'path': '/api/chat/stream', 'state': {'user': {'id': 'one'}}}
        pending = asyncio.create_task(middleware(scope, None, send))
        await started.wait()
        try:
            self.assertEqual(activity.snapshot([])['active_tasks'], 1)
            self.assertEqual(activity.snapshot([])['online_users'], 1)
        finally:
            release.set()
            await pending
        self.assertEqual(activity.snapshot([])['active_tasks'], 0)

    async def test_errors_and_cancellation_always_remove_direct_request(self):
        for error in (ValueError, asyncio.CancelledError):
            activity = LiveActivity()
            observed = []
            async def app(scope, receive, send):
                observed.append(activity.snapshot([])['active_tasks'])
                raise error()
            middleware = LiveActivityMiddleware(app, activity)
            with self.assertRaises(error):
                await middleware({'type': 'http', 'method': 'POST', 'path': '/api/online-image', 'state': {'user': {'id': 'one'}}}, None, None)
            self.assertEqual(observed, [1])
            self.assertEqual(activity.snapshot([])['active_tasks'], 0)

    async def test_background_task_submission_and_polling_are_not_double_counted(self):
        cases = [('POST', '/api/canvas-image-tasks', True, 0),
                 ('POST', '/api/canvas-comfy-tasks', True, 0),
                 ('GET', '/api/canvas-image-tasks/one', True, 0),
                 ('GET', '/api/queue_status', True, 0),
                 ('POST', '/api/workflows/example/run', True, 1),
                 ('POST', '/api/workflows/custom/example.json/run', True, 1),
                 ('POST', '/api/online-image', False, 0)]
        for method, path, authenticated, expected in cases:
            with self.subTest(path=path):
                activity = LiveActivity()
                observed = []
                async def app(scope, receive, send):
                    observed.append(activity.snapshot([])['active_tasks'])
                state = {'user': {'id': 'one'}} if authenticated else {}
                await LiveActivityMiddleware(app, activity)({'type': 'http', 'method': method, 'path': path, 'state': state}, None, None)
                self.assertEqual(observed, [expected])
                self.assertEqual(activity.snapshot([])['active_tasks'], 0)


class EndpointTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.actor = {'username': 'admin', 'role': 'super_admin', 'id': 'owner'}
        tree = ast.parse((Path(__file__).resolve().parents[1] / 'main.py').read_text())
        function = next(node for node in tree.body if isinstance(node, ast.AsyncFunctionDef) and node.name == 'admin_live_stats')
        function.decorator_list = []
        self.activity = LiveActivity()
        self.env = {'can_view_live_stats': can_view_live_stats, 'current_auth_user': lambda: self.actor,
                    'HTTPException': HTTPException, 'JSONResponse': JSONResponse,
                    'CANVAS_TASK_LOCK': threading.Lock(), 'CANVAS_TASKS': {'one': {'status': 'running'}, 'old': {'status': 'failed'}},
                    'active_image_work_count': lambda: 3, 'IMAGE_TASK_QUERY_ACTIVE': {'query-one': object(), 'query-two': object()},
                    'live_activity': self.activity}
        exec(compile(ast.Module(body=[function], type_ignores=[]), 'main.py', 'exec'), self.env)

    async def test_endpoint_returns_counts_only_with_no_store_for_admin(self):
        self.activity.touch('member')
        response = await self.env['admin_live_stats']()
        data = json.loads(response.body)
        self.assertEqual(data['online_users'], 1)
        self.assertEqual(data['active_tasks'], 1)
        self.assertEqual(data.get('image_work_active'), 3)
        self.assertEqual(data.get('result_queries_active'), 2)
        self.assertEqual(response.headers['cache-control'], 'no-store')
        self.assertEqual(set(data), {'online_users', 'active_tasks', 'updated_at', 'presence_window_seconds', 'task_scope', 'image_work_active', 'result_queries_active'})

    async def test_other_admin_and_member_cannot_read_global_counts(self):
        for user in [{'username': 'second-admin', 'role': 'super_admin'},
                     {'username': 'member', 'display_name': 'admin', 'role': 'member'}]:
            self.actor = user
            with self.assertRaises(HTTPException) as error:
                await self.env['admin_live_stats']()
            self.assertEqual(error.exception.status_code, 403)


if __name__ == '__main__':
    unittest.main()

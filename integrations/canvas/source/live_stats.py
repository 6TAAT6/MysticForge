"""当前服务的在线账号与在途生成统计；不保存姓名、提示词或历史记录。"""
import re
import time
from threading import Lock


def can_view_live_stats(user):
    return bool(user and user.get('username') == 'admin'
                and user.get('role') in {'admin', 'super_admin'}
                and user.get('enabled', True))


class LiveActivity:
    presence_window_seconds = 60

    def __init__(self, clock=None):
        self._clock = clock or time.monotonic
        self._lock = Lock()
        self._last_seen = {}
        self._requests = set()
        self._last_prune = self._clock()

    def _prune(self, now):
        stale = [user for user, seen in self._last_seen.items()
                 if now - seen >= self.presence_window_seconds]
        for user in stale:
            self._last_seen.pop(user, None)
        self._last_prune = now

    def touch(self, user_id):
        if not user_id:
            return
        now = self._clock()
        with self._lock:
            if now - self._last_prune >= self.presence_window_seconds:
                self._prune(now)
            self._last_seen[user_id] = now

    def begin(self):
        token = object()
        with self._lock:
            self._requests.add(token)
        return token

    def end(self, token):
        with self._lock:
            self._requests.discard(token)

    def snapshot(self, tasks):
        background_count = sum(task.get('status') in {'queued', 'running'} for task in tasks)
        with self._lock:
            self._prune(self._clock())
            return {'online_users': len(self._last_seen),
                    'active_tasks': background_count + len(self._requests),
                    'updated_at': time.time(),
                    'presence_window_seconds': self.presence_window_seconds,
                    'task_scope': 'server_inflight'}


# 只统计独立生成入口的顶层请求；画布后台任务由 CANVAS_TASKS 单独计数。
_DIRECT_GENERATION_PATHS = {
    '/api/online-image', '/api/generate', '/generate', '/api/ms/generate',
    '/api/angle/generate', '/api/angle/poll_status', '/api/canvas-video',
    '/api/canvas-llm', '/api/chat', '/api/chat/agent', '/api/chat/stream',
    '/api/runninghub/submit', '/api/runninghub/workflow-submit',
}


class LiveActivityMiddleware:
    def __init__(self, app, activity):
        self.app = app
        self.activity = activity

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)
        user_id = ((scope.get('state') or {}).get('user') or {}).get('id')
        self.activity.touch(user_id)
        path = scope.get('path', '')
        is_generation = bool(user_id and scope.get('method') == 'POST'
                             and (path in _DIRECT_GENERATION_PATHS
                                  or re.fullmatch(r'/api/workflows/.+/run', path)))
        token = self.activity.begin() if is_generation else None
        try:
            # 不读取请求体、不包装响应体；流式请求结束或取消后才移除计数。
            await self.app(scope, receive, send)
        finally:
            if token is not None:
                self.activity.end(token)

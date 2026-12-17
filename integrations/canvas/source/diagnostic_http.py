"""请求关联与浏览器诊断边界；不读取业务请求正文或缓存响应流。"""
import asyncio
import json
import re
import time
import uuid

from diagnostics import diagnostic_context, log_event, safe_client_error_fields

_ID = re.compile(r'^[A-Za-z0-9_-]{1,128}$')
_OPERATION = re.compile(r'^[a-fA-F0-9-]{32,36}$')
_ROUTES = {'/api/{unknown}', '/api/canvases/{id}', '/api/canvases'}
_PAGES = {'/'}
_EVENTS = {'http_error', 'network_error', 'javascript_error', 'unhandled_rejection'}


def configure_client_routes(routes, pages=()):
    for route in routes:
        path = getattr(route, 'path', '')
        if path.startswith('/api/'):
            _ROUTES.add(re.sub(r'\{[^}]+\}', '{id}', path))
    _PAGES.update('/static/' + name for name in pages if re.fullmatch(r'[a-zA-Z0-9_-]+\.html', name))


def _safe_id(value):
    return value if isinstance(value, str) and _ID.fullmatch(value) and not value.lower().startswith(('sk-', 'bearer', 'eyj')) else ''


class DiagnosticMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)
        request_id = uuid.uuid4().hex
        operation_id = ''
        canvas_id = ''
        for key, value in scope.get('headers', []):
            if key.lower() == b'x-client-operation-id':
                candidate = value.decode('ascii', errors='ignore')
                if _OPERATION.fullmatch(candidate):
                    operation_id = candidate
            elif key.lower() == b'x-canvas-id':
                canvas_id = _safe_id(value.decode('ascii', errors='ignore'))
        state = scope.setdefault('state', {})
        state['diagnostic_request_id'] = request_id
        started = time.monotonic()
        status = 500
        response_started = False

        async def observed_send(message):
            nonlocal status, response_started
            if message['type'] == 'http.response.start':
                status = message['status']
                response_started = True
                headers = [(key, value) for key, value in message.get('headers', []) if key.lower() != b'x-request-id']
                message = {**message, 'headers': [*headers, (b'x-request-id', request_id.encode())]}
            await send(message)

        def fields():
            route = getattr(scope.get('route'), 'path', '') or ('/api/{unknown}' if scope['path'].startswith('/api/') else '/{unknown}')
            result = {'request_id':request_id, 'operation_id':operation_id,
                'method':scope.get('method', ''), 'route':route, 'status':status,
                'duration_ms':round((time.monotonic()-started)*1000, 2),
                'user_id':_safe_id((state.get('user') or {}).get('id'))}
            for key in ['canvas_id', 'task_id', 'provider_id']:
                value = _safe_id(scope.get('path_params', {}).get(key))
                if value:
                    result[key] = value
            return result

        with diagnostic_context(request_id=request_id, operation_id=operation_id, canvas_id=canvas_id):
            try:
                await self.app(scope, receive, observed_send)
            except asyncio.CancelledError as exc:
                log_event('request.cancelled', level='WARNING', error=exc, **fields())
                raise
            except Exception as exc:
                log_event('request.failed', level='ERROR', error=exc, **fields())
                if response_started:
                    # 继续终止流，但外层服务器日志不能再次打印原异常里的凭据或正文。
                    raise RuntimeError('响应流中断，请求编号：' + request_id) from None
                payload = json.dumps({'detail':'服务内部错误，请凭请求编号查询日志', 'request_id':request_id}, ensure_ascii=False).encode()
                await observed_send({'type':'http.response.start','status':500,
                    'headers':[(b'content-type',b'application/json; charset=utf-8'),(b'content-length',str(len(payload)).encode())]})
                await send({'type':'http.response.body','body':payload})
            else:
                entry = fields()
                # 成功的静态资源与高频读请求不重复落盘；所有失败和慢请求保留。
                if status >= 400 or entry['duration_ms'] >= 1500 or (
                    scope['path'].startswith('/api/') and scope.get('method') not in {'GET','HEAD','OPTIONS'}
                    and scope['path'] != '/api/diagnostics/client-events'
                ):
                    log_event('request.completed', level='ERROR' if status >= 500 else 'WARNING' if status >= 400 else 'INFO', **entry)


def validate_client_events(payload):
    if not isinstance(payload, dict) or not isinstance(payload.get('events'), list) or not 1 <= len(payload['events']) <= 10:
        raise ValueError('诊断事件数量无效')
    clean = []
    for item in payload['events']:
        if not isinstance(item, dict) or item.get('event') not in _EVENTS:
            raise ValueError('诊断事件类型无效')
        route = item.get('route')
        if route not in _ROUTES and route not in _PAGES:
            raise ValueError('诊断路由无效')
        entry = {'event':item['event'], 'route':route}
        for key in ['operation_id', 'request_id', 'canvas_id']:
            value = _safe_id(item.get(key))
            if value:
                entry[key] = value
        method = item.get('method')
        if method in {'GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'}:
            entry['method'] = method
        status = item.get('status')
        if type(status) is int and 0 <= status <= 599:
            entry['status'] = status
        entry.update(safe_client_error_fields(item))
        clean.append(entry)
    return clean


class ClientEventLimiter:
    def __init__(self, max_users=1024, max_events=60, window=60):
        self.max_users, self.max_events, self.window = max_users, max_events, window
        self.users = {}

    def allow(self, user_id, count, now=None):
        now = time.monotonic() if now is None else now
        self.users = {key:value for key,value in self.users.items() if now-value[0] < self.window}
        if user_id not in self.users and len(self.users) >= self.max_users:
            return False
        started, total = self.users.get(user_id, (now, 0))
        if total+count > self.max_events:
            return False
        self.users[user_id] = (started, total+count)
        return True

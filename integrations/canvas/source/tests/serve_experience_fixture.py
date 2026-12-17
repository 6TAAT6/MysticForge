"""在隔离 app 副本验证批量提交拒绝与任务续查；不允许任何真实出站连接。

运行方式：JUBAO_RETRY_FIXTURE=1 python tests/serve_experience_fixture.py
固定监听 127.0.0.1:13018；登录凭据只保存在副本 fixture-credentials.json。
"""
import argparse
import asyncio
import base64
from collections import Counter
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time

import serve_retry_fixture as retry_fixture


PORT = 13018
SOCKET_GUARD = {'blocked_count': 0}


def install_socket_guard():
    """在导入完整应用前禁止真实连接，监听本机端口不受影响。"""
    original_getaddrinfo = socket.getaddrinfo

    def deny_connection(*args, **kwargs):
        SOCKET_GUARD['blocked_count'] += 1
        raise RuntimeError('隔离体验验证禁止真实出站连接')

    def limited_getaddrinfo(host, *args, **kwargs):
        if host not in (None, 'localhost', '127.0.0.1', '::1', b'localhost', b'127.0.0.1', b'::1'):
            return deny_connection()
        return original_getaddrinfo(host, *args, **kwargs)

    socket.socket.connect = deny_connection
    socket.socket.connect_ex = deny_connection
    socket.create_connection = deny_connection
    socket.getaddrinfo = limited_getaddrinfo
    subprocess.Popen = deny_connection

    async def deny_subprocess(*args, **kwargs):
        return deny_connection()

    asyncio.create_subprocess_exec = deny_subprocess
    asyncio.create_subprocess_shell = deny_subprocess


class ExperienceUpstream(retry_fixture.FixtureUpstream):
    def __init__(self, png):
        super().__init__(png)
        self.reset()

    def reset(self):
        self.post_count = 0
        self.rejected_count = 0
        self.task_ids = []
        self.get_counts = Counter()
        self.get_503_count = 0
        self.get_invalid_json_count = 0
        self.image_calls = 0
        self.chat_requests = []
        self.chat_calls = 0
        self.agent_router_calls = 0
        self.blocked_count = 0
        SOCKET_GUARD['blocked_count'] = 0

    def status(self):
        return {
            'fixture': 'experience-browser-v1',
            'post_count': self.post_count,
            'accepted_count': len(self.task_ids),
            'rejected_count': self.rejected_count,
            'task_ids': list(self.task_ids),
            'task_get_counts': dict(self.get_counts),
            'get_503_count': self.get_503_count,
            'get_invalid_json_count': self.get_invalid_json_count,
            'synthetic_image_calls': self.image_calls,
            'synthetic_chat_calls': self.chat_calls,
            'synthetic_agent_router_calls': self.agent_router_calls,
            'blocked_network_count': self.blocked_count + SOCKET_GUARD['blocked_count'],
        }

    async def handle(self, request):
        import httpx

        if (request.url.scheme != 'https' or request.url.host != retry_fixture.FIXTURE_HOST
                or request.url.port not in (None, 443)):
            self.blocked_count += 1
            raise RuntimeError('隔离体验验证仅接受合成上游地址')
        await request.aread()
        if request.method == 'POST' and request.url.path == '/v1/chat/completions':
            self.chat_calls += 1
            body = json.loads(request.content)
            messages = body.get('messages') or []
            system = messages[0].get('content', '') if messages else ''
            if isinstance(system, str) and '意图路由器' in system:
                self.agent_router_calls += 1
                decision = {'action': 'chat', 'prompt': '合成创作建议', 'reply': ''}
                return httpx.Response(200, json={
                    'model': body.get('model'),
                    'choices': [{'message': {'role': 'assistant', 'content': json.dumps(decision, ensure_ascii=False)}, 'finish_reason': 'stop'}],
                })
            return await super().handle(request)
        if request.method == 'POST' and request.url.path in ('/v1/images/generations', '/v1/images/edits'):
            self.image_calls += 1
            return httpx.Response(200, json={
                'created': int(time.time()),
                'data': [{'b64_json': base64.b64encode(self.png).decode('ascii')}],
            })
        if request.method == 'GET' and request.url.path == '/v1/models':
            return httpx.Response(200, json={'object': 'list', 'data': [
                {'id': model, 'object': 'model'}
                for model in [*retry_fixture.CHAT_MODELS, retry_fixture.IMAGE_MODEL]
            ]})
        self.blocked_count += 1
        raise RuntimeError('隔离体验验证禁止调用未定义的上游接口')


class TaskFaultMiddleware:
    """只对已登录用户的合成图片任务注入故障，不读取或记录提示词。"""
    def __init__(self, app, app_module, upstream):
        self.app = app
        self.app_module = app_module
        self.upstream = upstream

    async def __call__(self, scope, receive, send):
        from starlette.requests import Request
        from starlette.responses import JSONResponse, Response

        path = scope.get('path', '')
        method = scope.get('method', '')
        if scope['type'] != 'http' or not path.startswith('/api/canvas-image-tasks'):
            return await self.app(scope, receive, send)
        if not self.app_module.auth_request_user(Request(scope)):
            return await self.app(scope, receive, send)
        if method == 'POST' and path == '/api/canvas-image-tasks':
            self.upstream.post_count += 1
            if self.upstream.post_count % 3 == 2:
                self.upstream.rejected_count += 1
                return await JSONResponse({'detail': '合成故障：本批第 2 项明确未受理'}, status_code=503)(scope, receive, send)
            if self.upstream.post_count % 3 == 0:
                # 浏览器可验证首项不会等待同批较慢的提交；默认自检不增加等待。
                delay = min(30, max(0, float(os.environ.get('JUBAO_FIXTURE_LAST_POST_DELAY', '0'))))
                await asyncio.sleep(delay)
            response_status = None
            response_body = bytearray()

            async def observe_send(message):
                nonlocal response_status
                if message['type'] == 'http.response.start':
                    response_status = message['status']
                elif message['type'] == 'http.response.body' and response_status == 200:
                    response_body.extend(message.get('body', b''))
                    if not message.get('more_body', False):
                        task_id = json.loads(response_body).get('task_id')
                        if task_id:
                            self.upstream.task_ids.append(task_id)
                await send(message)

            return await self.app(scope, receive, observe_send)
        if method == 'GET':
            task_id = path.rsplit('/', 1)[-1]
            if task_id in self.upstream.task_ids:
                self.upstream.get_counts[task_id] += 1
                attempt = self.upstream.get_counts[task_id]
                if attempt == 1:
                    self.upstream.get_503_count += 1
                    return await JSONResponse({'detail': '合成故障：查询暂时不可用'}, status_code=503)(scope, receive, send)
                if attempt == 2:
                    self.upstream.get_invalid_json_count += 1
                    return await Response('{synthetic-invalid-json', media_type='application/json')(scope, receive, send)
        return await self.app(scope, receive, send)


def build_experience_app(source):
    source = retry_fixture.validate_directory(source)
    install_socket_guard()
    retry_fixture.FixtureUpstream = ExperienceUpstream
    application = retry_fixture.build_app(source)
    app_module = sys.modules['main']
    # 原夹具的状态端点闭包持有实际合成上游，在相同对象上挂故障计数。
    status_route = next(route for route in application.routes if getattr(route, 'path', '') == '/api/fixture/status')
    upstream = next(cell.cell_contents for cell in status_route.endpoint.__closure__
                    if isinstance(cell.cell_contents, ExperienceUpstream))
    application.add_middleware(TaskFaultMiddleware, app_module=app_module, upstream=upstream)

    @application.post('/api/fixture/reset')
    async def reset_fixture_counters():
        app_module.require_admin()
        upstream.reset()
        return upstream.status()

    boot_path = source / 'boot.json'
    boot = json.loads(boot_path.read_text(encoding='utf-8'))
    if 'classic_canvas_id' not in boot:
        actor = app_module.auth_user_by_id('fixture-admin')
        token = app_module.AUTH_CURRENT_USER.set(actor)
        try:
            classic = app_module.load_canvas(boot['canvas_id'])
            classic['title'] = '隔离验证：普通画布批量恢复'
            classic['nodes'] = [{
                'id': 'experience-generator', 'type': 'generator', 'x': 150, 'y': 150,
                'w': 360, 'h': 0, 'title': '合成批量图片', 'referenceNodeKind': 'image',
                'referenceUiVersion': 3, 'inlinePrompt': '合成批量恢复验证',
                'apiProvider': 'custom-api-9', 'model': retry_fixture.IMAGE_MODEL,
                'ratio': 'square', 'resolution': '1k', 'quality': 'high', 'count': 3, 'inputs': [],
            }]
            classic['connections'] = []
            app_module.save_canvas(classic)
            smart = app_module.new_canvas('隔离验证：智能画布批量恢复', kind='smart')
            run_settings = {
                'engine': 'api', 'apiKind': 'image', 'provider_id': 'custom-api-9',
                'model': retry_fixture.IMAGE_MODEL, 'ratio': 'square',
                'resolution': '1k', 'quality': 'high', 'count': 3,
            }
            smart['settings'] = dict(run_settings)
            smart['nodes'] = [{
                'id': 'experience-prompt', 'type': 'smart-prompt', 'x': 150, 'y': 150,
                'w': 316, 'h': 240, 'title': '合成批量提示词', 'text': '合成批量恢复验证',
                'promptSeparator': ';', 'promptSplitEnabled': False, 'llmEnabled': False,
                'llmProvider': 'custom-api-6', 'llmModel': 'gpt-6-astra',
                'llmSystemEnabled': False, 'llmSystemPrompt': '', 'llmInstruction': '',
                'created_at': app_module.now_ms(), 'runSettings': dict(run_settings),
            }]
            app_module.save_canvas(smart)
            base_url = f'http://127.0.0.1:{PORT}'
            boot.update({
                'fixture': 'experience-browser-v1', 'url': base_url + '/',
                'classic_canvas_id': classic['id'], 'smart_canvas_id': smart['id'],
                'classic_url': base_url + '/static/canvas.html?id=' + classic['id'],
                'smart_url': base_url + '/static/smart-canvas.html?id=' + smart['id'],
            })
            retry_fixture.write_private_json(boot_path, boot)
        finally:
            app_module.AUTH_CURRENT_USER.reset(token)
    return application, upstream


async def self_test(application, upstream, original_client, source):
    """通过真实 ASGI 认证与任务处理器验证注入；结束后清零浏览器计数。"""
    import httpx

    credentials = json.loads((source / 'fixture-credentials.json').read_text(encoding='utf-8'))
    async with application.router.lifespan_context(application):
        async with original_client(transport=httpx.ASGITransport(app=application), base_url='http://127.0.0.1:13018') as client:
            assert (await client.get('/api/fixture/status')).status_code == 401
            login = await client.post('/api/auth/login', json=credentials)
            assert login.status_code == 200
            body = {'provider_id': 'custom-api-9', 'model': retry_fixture.IMAGE_MODEL,
                    'prompt': '合成夹具自检', 'size': '1024x1024', 'quality': 'high', 'n': 1}
            responses = [await client.post('/api/canvas-image-tasks', json=body) for _ in range(3)]
            assert [response.status_code for response in responses] == [200, 503, 200]
            for response in (responses[0], responses[2]):
                task_id = response.json()['task_id']
                path = '/api/canvas-image-tasks/' + task_id
                assert (await client.get(path)).status_code == 503
                invalid = await client.get(path)
                try:
                    invalid.json()
                except ValueError:
                    pass
                else:
                    raise AssertionError('第二次查询应返回无效 JSON')
                for _ in range(40):
                    task = (await client.get(path)).json()
                    if task['status'] == 'succeeded':
                        break
                    await asyncio.sleep(0.05)
                assert task['status'] == 'succeeded', task
                image = await client.get(task['result']['images'][0])
                assert image.status_code == 200 and image.content.startswith(b'\x89PNG')
            checked = upstream.status()
            assert checked['post_count'] == 3 and checked['accepted_count'] == 2
            assert checked['get_503_count'] == checked['get_invalid_json_count'] == 2
            assert checked['synthetic_image_calls'] == 2
            assert '合成夹具自检' not in json.dumps(checked, ensure_ascii=False)
            try:
                socket.create_connection(('192.0.2.1', 443))
            except RuntimeError:
                pass
            else:
                raise AssertionError('socket 出站连接未被拦截')
            try:
                async with httpx.AsyncClient() as external:
                    await external.get('https://example.invalid/')
            except RuntimeError:
                pass
            else:
                raise AssertionError('HTTP 出站连接未被拦截')
            reset = await client.post('/api/fixture/reset')
            assert reset.status_code == 200 and reset.json()['post_count'] == 0
    print('体验夹具自检通过：3 次提交、2 次受理、4 次查询故障、2 张 PNG、出站拦截；计数已清零', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='巨豹画布局部修复隔离体验验证')
    parser.add_argument('--self-test', action='store_true', help='执行真实 ASGI 合成自检后退出')
    args = parser.parse_args()
    import httpx

    original_client = httpx.AsyncClient
    source = Path(__file__).absolute().parents[1]
    application, upstream = build_experience_app(source)
    if args.self_test:
        asyncio.run(self_test(application, upstream, original_client, source))
    else:
        import uvicorn

        print('隔离体验服务：127.0.0.1:13018；凭据位于 fixture-credentials.json（0600）', flush=True)
        uvicorn.run(application, host='127.0.0.1', port=PORT, access_log=False, loop='asyncio')

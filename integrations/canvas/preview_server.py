"""独立画布前端预览：无上游请求、无原后端导入、无磁盘业务写入。"""
import argparse
import copy
import json
import mimetypes
import re
import time
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent
STATIC = (ROOT / 'source' / 'static').resolve()
UNAVAILABLE = '独立前端预览尚未接入生成服务，不会发送模型请求或产生费用。'
CSP = ("default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; "
       "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
       "font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self'; "
       "object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'")


def now_ms():
    return int(time.time() * 1000)


def new_canvas(canvas_id, title, kind='classic'):
    timestamp = now_ms()
    return {'id': canvas_id, 'title': title, 'kind': kind, 'icon': 'layers',
            'project': 'default', 'nodes': [], 'connections': [], 'logs': [],
            'viewport': {'x': 0, 'y': 0, 'scale': 1},
            'created_at': timestamp, 'updated_at': timestamp, 'deleted_at': None}


class PreviewHandler(BaseHTTPRequestHandler):
    def respond(self, status, content=b'', content_type='application/json; charset=utf-8', **headers):
        if isinstance(content, (dict, list)):
            content = json.dumps(content, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(content)))
        self.send_header('Content-Security-Policy', CSP)
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Cache-Control', 'no-store')
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(content)

    def fail(self, status, detail):
        self.respond(status, {'detail': detail, 'preview': True})

    @property
    def route(self):
        return unquote(urlsplit(self.path).path)

    def do_GET(self):
        route = self.route
        if route == '/':
            return self.respond(302, Location='/static/canvas.html?id=preview-canvas')
        if route == '/healthz':
            return self.respond(200, {'status': 'ok', 'mode': 'isolated-frontend-preview', 'upstream_enabled': False})
        if route == '/preview-guard.js':
            return self.respond(200, (ROOT / 'preview-guard.js').read_bytes(), 'text/javascript; charset=utf-8')
        if route.startswith('/static/'):
            candidate = (STATIC / route.removeprefix('/static/')).resolve()
            if not candidate.is_relative_to(STATIC) or not candidate.is_file():
                return self.fail(404, '副本资源不存在')
            content = candidate.read_bytes()
            mime = mimetypes.guess_type(candidate.name)[0] or 'application/octet-stream'
            if candidate.suffix == '.html':
                content = content.replace(b'<head>', b'<head><script src="/preview-guard.js"></script>', 1)
            return self.respond(200, content, mime)
        if route == '/api/auth/me':
            return self.respond(200, {'user': {'id': 'preview-user', 'username': 'preview', 'name': '副本预览', 'role': 'user'}, 'preview': True})
        if route == '/api/config':
            return self.respond(200, {'image_models': [], 'chat_models': [], 'video_models': [], 'comfy_instances': [],
                'api_providers': [{'id': 'preview-disabled', 'name': '未接入生成服务', 'enabled': False, 'primary': False,
                    'image_models': [], 'chat_models': [], 'video_models': [], 'base_url': '', 'protocol': 'openai'}]})
        if route == '/api/canvases':
            return self.respond(200, {'canvases': [item for item in self.server.canvases.values() if not item.get('deleted_at')]})
        if route == '/api/canvases/trash':
            return self.respond(200, {'canvases': [item for item in self.server.canvases.values() if item.get('deleted_at')]})
        if route == '/api/projects':
            return self.respond(200, {'projects': [{'id': 'default', 'name': '副本工作区', 'title': '副本工作区'}]})
        match = re.fullmatch(r'/api/canvases/([^/]+)(/meta)?', route)
        if match:
            item = self.server.canvases.get(match[1])
            if item is None:
                return self.fail(404, '副本中没有该画布')
            return self.respond(200, {'canvas': item, **{key: item[key] for key in ('id', 'title', 'icon', 'updated_at')}})
        empty = {
            '/api/workflows': {'workflows': []}, '/api/history': {'history': [], 'items': []},
            '/api/asset-library': {'libraries': [], 'categories': [], 'items': []},
            '/api/local-assets': {'items': [], 'tree': None}, '/api/prompt-libraries': {'library': {'libraries': []}},
            '/api/canvas-enhancements': {'suites': [], 'templates': []},
            '/api/providers': {'providers': []}, '/api/queue_status': {'queue_running': [], 'queue_pending': []},
            '/api/app-info': {'version': '独立前端预览', 'preview': True},
        }
        if route in empty:
            return self.respond(200, empty[route])
        return self.fail(503 if route.startswith('/api/') else 404, UNAVAILABLE if route.startswith('/api/') else '副本资源不存在')

    do_HEAD = do_GET

    def read_payload(self):
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if length < 0 or length > 2 * 1024 * 1024:
                self.fail(413, '副本预览单次内容不能超过 2 MiB')
                return None
            payload = json.loads(self.rfile.read(length)) if length else {}
            if not isinstance(payload, dict):
                raise ValueError('需要 JSON 对象')
            return payload
        except (ValueError, UnicodeDecodeError):
            self.fail(400, '请求内容必须为 JSON 对象')
            return None

    def mutate(self):
        origin = self.headers.get('Origin')
        if origin and origin != 'http://' + self.headers.get('Host', ''):
            return self.fail(403, '拒绝跨站修改副本')
        route = self.route
        payload = self.read_payload()
        if payload is None:
            return
        if route == '/api/diagnostics/client-events':
            return self.respond(200, {'accepted': 0, 'preview': True})
        if route == '/api/canvas-assets/check':
            return self.respond(200, {'missing': [], 'missing_urls': []})
        if route == '/api/canvases' and self.command == 'POST':
            title = payload.get('title')
            if not isinstance(title, str) or not title.strip():
                return self.fail(400, '请填写画布名称')
            item = new_canvas(uuid.uuid4().hex, title[:200], 'smart' if payload.get('kind') == 'smart' else 'classic')
            self.server.canvases[item['id']] = item
            return self.respond(200, {'canvas': item, 'preview': True})
        match = re.fullmatch(r'/api/canvases/([^/]+)(?:/(meta|touch|restore|purge))?', route)
        if match:
            item = self.server.canvases.get(match[1])
            if item is None:
                return self.fail(404, '副本中没有该画布')
            action = match[2]
            if action == 'purge':
                return self.fail(405, '前端预览不提供永久删除')
            if self.command == 'DELETE':
                item['deleted_at'] = now_ms()
            elif action == 'restore':
                item['deleted_at'] = None
            elif action != 'touch':
                base = payload.get('base_updated_at')
                if base is not None and base != item['updated_at']:
                    return self.respond(409, {'detail': {'canvas': item, 'updated_at': item['updated_at']}})
                for key in ('title', 'icon'):
                    if key in payload and isinstance(payload[key], str):
                        item[key] = payload[key][:200]
                for key in ('nodes', 'connections', 'logs'):
                    if key in payload:
                        if not isinstance(payload[key], list):
                            return self.fail(400, '画布内容格式错误')
                        item[key] = copy.deepcopy(payload[key])
                for key in ('viewport', 'settings'):
                    if key in payload and isinstance(payload[key], dict):
                        item[key] = copy.deepcopy(payload[key])
            item['updated_at'] = max(now_ms(), item['updated_at'] + 1)
            return self.respond(200, {'ok': True, 'canvas': item, 'updated_at': item['updated_at'], 'title': item['title'], 'icon': item['icon'], 'preview': True})
        return self.fail(503, UNAVAILABLE)

    do_POST = mutate
    do_PUT = mutate
    do_PATCH = mutate
    do_DELETE = mutate

    def log_message(self, *args):
        pass


def create_server(address):
    server = HTTPServer(address, PreviewHandler)
    server.canvases = {'preview-canvas': new_canvas('preview-canvas', '独立画布 · 演示')}
    return server


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='启动独立画布前端预览，不连接原服务或模型')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', default=18077, type=int)
    options = parser.parse_args()
    server = create_server((options.host, options.port))
    print(f'独立画布预览：http://{options.host}:{options.port}/；修改仅保留在本进程，生成服务未接入。', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()

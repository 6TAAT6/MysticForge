"""只提供构建产物；此服务没有账号存储、业务代理和模型执行能力。"""

import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from urllib.parse import unquote, urlsplit


class PreviewHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Content-Security-Policy', "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'self' http://192.168.10.52:18076")
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def log_message(self, format, *args):
        # 预览服务不记录请求路径、Cookie 或输入内容。
        return

    def respond_json(self, code, data):
        payload = json.dumps(data, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(payload)

    def do_GET(self):
        path = unquote(urlsplit(self.path).path)
        if path == '/studio/auth/me':
            self.respond_json(200, {'user': None})
            return
        if path == '/health':
            self.respond_json(200, {'ok': True, 'mode': 'frontend-preview', 'backend': False})
            return
        if path == '/studio' or path.startswith('/studio/') or path == '/api' or path.startswith('/api/'):
            self.respond_json(403, {'error': '当前是独立前端预览，未连接创作服务。'})
            return
        root = Path(self.directory).resolve()
        target = (root / path.lstrip('/')).resolve()
        if not target.is_relative_to(root) or any(part.startswith('.') for part in Path(path).parts if part != '/'):
            self.send_error(404)
            return
        if path != '/' and not target.is_file():
            self.send_error(404)
            return
        if self.command == 'HEAD':
            super().do_HEAD()
        else:
            super().do_GET()

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        self.close_connection = True
        self.respond_json(403, {'error': '独立前端预览不接受登录、上传或生成请求。'})

    do_PUT = do_POST
    do_PATCH = do_POST
    do_DELETE = do_POST
    do_OPTIONS = do_POST

    def list_directory(self, path):
        self.send_error(404)
        return None


def create_server(host, port, root):
    return ThreadingHTTPServer((host, port), partial(PreviewHandler, directory=str(root)))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='巨豹智能体独立前端预览')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=18079)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1] / 'apps/drama-studio/dist')
    args = parser.parse_args()
    if not (args.root / 'index.html').is_file():
        parser.error('没有前端构建产物，请先执行 npm run build。')
    server = create_server(args.host, args.port, args.root)
    print(f'独立前端预览：http://{args.host}:{args.port}/；未启动业务后端。', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()

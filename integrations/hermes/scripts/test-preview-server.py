import importlib.util
import json
from pathlib import Path
import tempfile
import threading
import unittest
import urllib.error
import urllib.request


class PreviewBoundaryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        (self.root / 'index.html').write_text('<h1>独立前端</h1>')
        (self.root / '.env').write_text('不得读取')
        spec = importlib.util.spec_from_file_location('preview_server', Path(__file__).with_name('preview-server.py'))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.server = module.create_server('127.0.0.1', 0, self.root)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.origin = f'http://127.0.0.1:{self.server.server_port}'

    def tearDown(self):
        if hasattr(self, 'server'):
            self.server.shutdown()
            self.server.server_close()
            self.thread.join()
        self.temp.cleanup()

    def request(self, path, method='GET'):
        request = urllib.request.Request(self.origin + path, method=method)
        try:
            return urllib.request.urlopen(request)
        except urllib.error.HTTPError as error:
            return error

    def test_只提供静态页面和未登录状态(self):
        with self.request('/') as response:
            self.assertEqual(response.status, 200)
            self.assertIn('独立前端', response.read().decode())
            self.assertIn("connect-src 'self'", response.headers.get('Content-Security-Policy', ''))
        with self.request('/studio/auth/me') as response:
            self.assertEqual(json.load(response), {'user': None})
            self.assertIsNone(response.headers.get('Set-Cookie'))

    def test_拒绝所有业务请求和隐藏文件(self):
        for path, method in [('/studio/auth/login', 'POST'), ('/studio/admin/users', 'GET'), ('/api/ws', 'GET'), ('/api/session/create', 'POST'), ('/.env', 'GET'), ('/../source.json', 'GET')]:
            with self.subTest(path=path, method=method), self.request(path, method) as response:
                self.assertIn(response.status, [403, 404, 405])
                self.assertIsNone(response.headers.get('Set-Cookie'))


if __name__ == '__main__':
    unittest.main()

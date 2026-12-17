"""浏览器异步异常经过正式接收函数与真实日志写入后的安全定位回归。"""
import ast
import asyncio
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

import diagnostics

ROOT = Path(__file__).resolve().parents[1]


def load_http():
    spec = importlib.util.spec_from_file_location('client_rejection_http', ROOT / 'diagnostic_http.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ClientRejectionTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.http = load_http()
        self.http.configure_client_routes([], ['canvas.html'])
        diagnostics.configure_diagnostics(self.folder.name)

    def tearDown(self):
        diagnostics.shutdown_diagnostics()
        self.folder.cleanup()

    def finish(self):
        diagnostics.shutdown_diagnostics()
        return diagnostics.query_events(self.folder.name, limit=100)

    def receive(self, payload):
        # 只提取生产接收函数；上传正文与用户采用合成对象，不导入应用启动副作用。
        tree = ast.parse((ROOT / 'main.py').read_text())
        node = next(n for n in tree.body if isinstance(n, ast.AsyncFunctionDef) and n.name == 'receive_client_diagnostics')
        node.decorator_list = []
        for argument in node.args.args:
            argument.annotation = None
        class HTTPException(Exception):
            def __init__(self, status_code, detail):
                self.status_code = status_code
        class Request:
            async def stream(self):
                yield json.dumps(payload).encode()
        env = {'current_auth_user': lambda: {'id': 'synthetic_user'}, 'json': json,
               'HTTPException': HTTPException, 'validate_client_events': self.http.validate_client_events,
               'diagnostic_client_limiter': self.http.ClientEventLimiter(), 'log_event': diagnostics.log_event}
        exec(compile(ast.Module(body=[node], type_ignores=[]), 'main.py', 'exec'), env)
        return asyncio.run(env['receive_client_diagnostics'](Request()))

    def test_frontend_payload_survives_receive_and_actual_log_query(self):
        node = shutil.which('node')
        self.assertIsNotNone(node, '前后端链路回归需要 Node.js')
        code = r'''
const vm = require('node:vm'), fs = require('node:fs');
const listeners = new Map(), emitted = [];
const context = vm.createContext({ URL, URLSearchParams,
    location: new URL('http://canvas.test/static/canvas.html?id=synthetic_canvas'),
    fetch(_url, init) { emitted.push(JSON.parse(init.body)); return Promise.resolve({ status: 200 }); },
    addEventListener(name, handler) { listeners.set(name, handler); },
    setTimeout() { return 1; }, clearTimeout() {} });
context.window = context;
vm.runInContext(fs.readFileSync('static/js/diagnostics.js', 'utf8'), context);
listeners.get('unhandledrejection')({ reason: { name: 'TypeError', message: 'PRIVATE_PROMPT',
    stack: 'TypeError: PRIVATE_KEY\n    at runSnapshot (http://canvas.test/static/js/canvas.js?token=PRIVATE_QUERY:15112:42)\n    at source (http://canvas.test/static/js/ltx-director-timeline.js:80:9)' } });
listeners.get('pagehide')({});
process.stdout.write(JSON.stringify(emitted[0]));
'''
        result = subprocess.run([node, '-e', code], cwd=ROOT, check=True, text=True, capture_output=True, timeout=10)
        payload = json.loads(result.stdout)
        self.assertEqual(self.receive(payload), {'accepted': 1})
        entry = self.finish()[0]
        self.assertEqual(entry.get('error_type'), 'TypeError')
        self.assertEqual(entry['event'], 'client.unhandled_rejection')
        self.assertEqual(entry['user_id'], 'synthetic_user')
        self.assertEqual(entry['canvas_id'], 'synthetic_canvas')
        self.assertEqual(entry['script'], '/static/js/canvas.js')
        self.assertEqual((entry['line'], entry['column']), (15112, 42))
        self.assertEqual(entry['frames'], [
            {'script': '/static/js/canvas.js', 'line': 15112, 'column': 42},
            {'script': '/static/js/ltx-director-timeline.js', 'line': 80, 'column': 9},
        ])
        self.assertNotIn('PRIVATE', json.dumps(entry))

    def test_http_boundary_discards_forged_types_paths_and_frame_details(self):
        frames = [
            {'script': '/static/js/canvas.js', 'line': 12, 'column': 9,
             'function': 'PRIVATE_ARGUMENT', 'locals': {'key': 'PRIVATE_KEY'}},
            {'script': '/static/js/canvas.js?token=PRIVATE_KEY', 'line': 12, 'column': 9},
            {'script': 'https://external.test/static/js/canvas.js', 'line': 12, 'column': 9},
            {'script': '/static/js/PRIVATE_KEY.js', 'line': 12, 'column': 9},
            {'script': '/static/js/../js/canvas.js', 'line': 12, 'column': 9},
            {'script': '/static/js/canvas.js', 'line': True, 'column': 9},
        ]
        entry = {'event': 'unhandled_rejection', 'route': '/', 'error_type': 'PRIVATE_KEY',
                 'script': '/static/js/PRIVATE_KEY.js', 'frames': frames, 'message': 'PRIVATE_PROMPT'}
        self.assertEqual(self.receive({'events': [entry]}), {'accepted': 1})
        row = self.finish()[0]
        self.assertEqual(row.get('frames'), [{'script': '/static/js/canvas.js', 'line': 12, 'column': 9}])
        self.assertNotIn('error_type', row)
        self.assertNotIn('script', row)
        self.assertNotIn('PRIVATE', json.dumps(row))

    def test_log_boundary_rechecks_frames_without_http_validation(self):
        diagnostics.log_event('client.unhandled_rejection', error_type='RangeError',
            frames=[{'script': '/static/js/smart-canvas.js', 'line': i + 1, 'column': 3,
                     'message': 'PRIVATE_PROMPT'} for i in range(100)],
            stack='PRIVATE_STACK', body='PRIVATE_BODY')
        row = self.finish()[0]
        self.assertEqual(row.get('error_type'), 'RangeError')
        self.assertEqual(len(row['frames']), 8)
        self.assertEqual(row['frames'][0], {'script': '/static/js/smart-canvas.js', 'line': 1, 'column': 3})
        self.assertNotIn('PRIVATE', json.dumps(row))


if __name__ == '__main__':
    unittest.main()

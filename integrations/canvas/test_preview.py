"""用真实本地 HTTP 请求检查副本隔离与编辑预览。"""
import http.client
import json
import threading
import unittest

from preview_server import create_server


class PreviewTests(unittest.TestCase):
    def setUp(self):
        self.server = create_server(('127.0.0.1', 0))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection(*self.server.server_address)
        data = json.dumps(body).encode() if body is not None else None
        connection.request(method, path, data, headers or {})
        response = connection.getresponse()
        status, result_headers, content = response.status, dict(response.getheaders()), response.read()
        connection.close()
        return status, result_headers, content

    def test_original_editor_is_served_with_same_origin_network_boundary(self):
        status, headers, body = self.request('GET', '/static/canvas.html?id=preview-canvas')
        self.assertEqual(status, 200)
        self.assertIn('无限画布'.encode(), body)
        self.assertIn(b'/preview-guard.js', body)
        self.assertIn("connect-src 'self'", headers['Content-Security-Policy'])
        self.assertIn("form-action 'none'", headers['Content-Security-Policy'])

    def test_source_and_path_traversal_are_not_exposed(self):
        for path in ['/source/main.py', '/source-manifest.json', '/static/../main.py', '/static/%2e%2e/main.py']:
            self.assertEqual(self.request('GET', path)[0], 404, path)

    def test_canvas_edits_are_isolated_and_generation_is_rejected(self):
        status, _, body = self.request('GET', '/api/canvases/preview-canvas')
        self.assertEqual(status, 200)
        canvas = json.loads(body)['canvas']
        self.assertEqual(canvas['title'], '独立画布 · 演示')
        status, _, body = self.request('PUT', '/api/canvases/preview-canvas', {'nodes': [{'id': 'draft', 'type': 'text', 'text': '仅副本内容'}], 'base_updated_at': canvas['updated_at']})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(self.request('GET', '/api/canvases/preview-canvas')[2])['canvas']['nodes'][0]['text'], '仅副本内容')
        status, _, body = self.request('POST', '/api/canvas-image-tasks', {'prompt': '不应发往模型'})
        self.assertEqual(status, 503)
        self.assertIn('尚未接入生成服务', json.loads(body)['detail'])

    def test_cross_origin_write_is_rejected(self):
        status, _, _ = self.request('POST', '/api/canvases', {'title': '错误来源'}, {'Origin': 'https://example.com'})
        self.assertEqual(status, 403)

    def test_new_server_does_not_reuse_previous_demo_edits(self):
        self.request('POST', '/api/canvases', {'title': '本进程新画布'})
        other = create_server(('127.0.0.1', 0))
        thread = threading.Thread(target=other.serve_forever, daemon=True)
        thread.start()
        try:
            connection = http.client.HTTPConnection(*other.server_address)
            connection.request('GET', '/api/canvases')
            response = connection.getresponse()
            self.assertEqual(response.status, 200)
            self.assertEqual(len(json.loads(response.read())['canvases']), 1)
            connection.close()
        finally:
            other.shutdown()
            other.server_close()
            thread.join()


if __name__ == '__main__':
    unittest.main()

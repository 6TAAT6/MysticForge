"""对 ASGI 响应检查活动文档隔离，保持图片、视频和正文流不变。"""
import importlib.util
from pathlib import Path
import unittest


MODULE = Path(__file__).resolve().parents[1] / 'media_security.py'


def wrap(app):
    if not MODULE.exists():
        # 修复前媒体使用原 ASGI 响应，运行同一响应场景确认安全头缺失。
        return app
    spec = importlib.util.spec_from_file_location('media_security_under_test', MODULE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.MediaResponseMiddleware(app)


class MediaSecurityTests(unittest.IsolatedAsyncioTestCase):
    async def response(self, path, content_type, status=200, extra=(), query=b'', method='GET'):
        chunks = [b'first', b'second']

        async def application(scope, receive, send):
            await send({'type': 'http.response.start', 'status': status,
                        'headers': [(b'content-type', content_type.encode()), *extra]})
            for index, chunk in enumerate(chunks):
                await send({'type': 'http.response.body', 'body': chunk, 'more_body': index == 0})

        messages = []
        async def send(message): messages.append(message)
        async def receive(): return {'type': 'http.request', 'body': b'', 'more_body': False}
        await wrap(application)({'type': 'http', 'path': path, 'method': method, 'query_string': query}, receive, send)
        headers = dict(messages[0]['headers'])
        self.assertEqual([item['body'] for item in messages[1:]], chunks, '不能缓冲、替换或压缩原媒体流')
        self.assertEqual(messages[0]['status'], status)
        return headers

    async def test_uploaded_html_and_svg_are_downloads_with_script_sandbox(self):
        for path, content_type in [('/assets/input/sample.html', 'text/html; charset=utf-8'),
                                   ('/output/legacy.svg', 'image/svg+xml'),
                                   ('/api/storage-files/generated/a.xhtml', 'application/xhtml+xml'),
                                   ('/api/shared-folders/a/file', 'text/xml')]:
            with self.subTest(path=path):
                headers = await self.response(path, content_type)
                self.assertTrue(headers.get(b'content-disposition', b'').startswith(b'attachment'))
                self.assertEqual(headers.get(b'x-content-type-options'), b'nosniff')
                self.assertIn(b'sandbox', headers.get(b'content-security-policy', b''))
                self.assertNotIn(b'allow-scripts', headers.get(b'content-security-policy', b''))
                self.assertNotIn(b'allow-same-origin', headers.get(b'content-security-policy', b''))

    async def test_download_inline_flag_cannot_turn_remote_html_into_application_page(self):
        headers = await self.response('/api/download-output', 'text/html',
            extra=[(b'content-disposition', b"inline; filename*=UTF-8''report.html")], query=b'inline=true')
        self.assertEqual(headers.get(b'content-disposition'), b"attachment; filename*=UTF-8''report.html")

    async def test_executable_extension_is_safe_even_when_content_type_is_generic(self):
        headers = await self.response('/assets/input/sample.HTML', 'application/octet-stream')
        self.assertTrue(headers.get(b'content-disposition', b'').startswith(b'attachment'))

    async def test_image_video_range_and_existing_download_headers_remain_usable(self):
        for mime in ['image/png', 'image/jpeg', 'video/mp4', 'audio/wav', 'application/pdf', 'text/plain']:
            with self.subTest(mime=mime):
                headers = await self.response('/assets/output/result.bin', mime, status=206,
                    extra=[(b'content-range', b'bytes 0-10/100'), (b'accept-ranges', b'bytes')])
                self.assertNotIn(b'content-disposition', headers)
                self.assertEqual(headers.get(b'content-range'), b'bytes 0-10/100')
                self.assertEqual(headers.get(b'accept-ranges'), b'bytes')
                self.assertEqual(headers.get(b'x-content-type-options'), b'nosniff')

    async def test_application_html_and_scripts_are_not_sandboxed(self):
        for path in ['/', '/static/index.html', '/static/js/canvas.js', '/login', '/api/providers']:
            with self.subTest(path=path):
                headers = await self.response(path, 'text/html')
                self.assertNotIn(b'content-security-policy', headers)
                self.assertNotIn(b'content-disposition', headers)

    async def test_authentication_errors_are_not_changed_to_downloads(self):
        headers = await self.response('/assets/input/private.html', 'application/json', status=401)
        self.assertNotIn(b'content-disposition', headers)

    async def test_other_success_codes_and_comfy_view_cannot_bypass_document_protection(self):
        for path, status in [('/api/download-output', 201), ('/api/download-output', 203), ('/api/view', 200)]:
            with self.subTest(path=path, status=status):
                headers = await self.response(path, 'text/html', status=status,
                                              extra=[(b'content-disposition', b'inline')])
                self.assertEqual(headers.get(b'content-disposition'), b'attachment')
                self.assertIn(b'sandbox', headers.get(b'content-security-policy', b''))


if __name__ == '__main__': unittest.main()

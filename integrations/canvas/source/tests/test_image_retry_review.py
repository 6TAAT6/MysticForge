"""回归审查发现的备用接口重投路径；全部使用合成请求。"""
import ast
from pathlib import Path
import tempfile
import types
import unittest

from test_image_retry_integration import (
    HTTPError, HTTPException, ReadTimeout, Response, namespace,
)


class UnknownImageResultTests(unittest.IsolatedAsyncioTestCase):
    async def test_non_gpt_edit_read_timeout_never_falls_back_to_generation(self):
        calls = []

        async def send(url, kwargs):
            calls.append(url)
            if len(calls) == 1:
                raise ReadTimeout('编辑已受理但回包丢失')
            return Response()

        with tempfile.TemporaryDirectory() as folder:
            image = Path(folder) / 'reference.png'
            image.write_bytes(b'IMAGE')
            env = namespace(send)
            env.update(is_gpt_image_2_model=lambda _: False,
                       reference_to_data_url=lambda *args, **kwargs: 'data:image/png;base64,SU1BR0U=')
            with self.assertRaises((HTTPError, HTTPException)):
                await env['generate_ai_image']('合成测试', '1024x1024', 'high', 'other-model',
                                               reference_images=[{'url': str(image)}])
        self.assertEqual(len(calls), 1)

    async def test_non_gpt_edit_5xx_never_falls_back_to_generation(self):
        calls = []

        async def send(url, kwargs):
            calls.append(url)
            return Response(502, {'error': {'message': '回包丢失'}}) if len(calls) == 1 else Response()

        with tempfile.TemporaryDirectory() as folder:
            image = Path(folder) / 'reference.png'
            image.write_bytes(b'IMAGE')
            env = namespace(send)
            env.update(is_gpt_image_2_model=lambda _: False,
                       reference_to_data_url=lambda *args, **kwargs: 'data:image/png;base64,SU1BR0U=')
            with self.assertRaises((HTTPError, HTTPException)):
                await env['generate_ai_image']('合成测试', '1024x1024', 'high', 'other-model',
                                               reference_images=[{'url': str(image)}])
        self.assertEqual(len(calls), 1)

    async def test_generation_5xx_unsupported_text_does_not_trigger_edit_fallback(self):
        calls = []

        async def send(url, kwargs):
            calls.append(url)
            return Response(500, {'error': {'message': 'images api is not supported'}}) if len(calls) == 1 else Response()

        env = namespace(send)
        env['images_api_unsupported'] = lambda response: 'images api is not supported' in response.text
        with self.assertRaises((HTTPError, HTTPException)):
            await env['generate_ai_image']('合成测试', '1024x1024', 'high', 'gpt-image-2.5-sunburst')
        self.assertEqual(len(calls), 1)


class ResponsesUnknownResultTests(unittest.IsolatedAsyncioTestCase):
    def load(self, name, extra):
        tree = ast.parse((Path(__file__).resolve().parents[1] / 'main.py').read_text())
        nodes = [node for node in tree.body if isinstance(node, ast.AsyncFunctionDef) and node.name == name]
        env = namespace(None)
        env['httpx'].Request = lambda *a: None
        env.update(extra)
        exec(compile(ast.Module(body=nodes, type_ignores=[]), 'main.py', 'exec'), env)
        return env[name]

    async def test_background_read_timeout_does_not_submit_stream_mode(self):
        calls = []

        class Client:
            async def request(self, method, *args, **kwargs):
                return await self.post(*args, **kwargs)
            async def post(self, *args, **kwargs):
                calls.append('background')
                raise ReadTimeout('后台任务已受理但回包丢失')

        async def stream(*args):
            calls.append('stream')
            return Response()

        function = self.load('post_openai_responses', {'post_openai_responses_stream': stream})
        with self.assertRaises(HTTPError):
            await function(Client(), 'https://gateway.invalid/v1/responses', {}, {})
        self.assertEqual(calls, ['background'])

    async def test_stream_read_error_does_not_submit_non_stream_mode(self):
        calls = []

        class Stream:
            async def __aenter__(self):
                calls.append('stream')
                raise ReadTimeout('流式请求已提交但响应头丢失')

            async def __aexit__(self, *args):
                pass

        class Client:
            def stream(self, *args, **kwargs):
                return Stream()

            async def post(self, *args, **kwargs):
                calls.append('non_stream')
                return Response()

        function = self.load('post_openai_responses_stream', {})
        with self.assertRaises(HTTPError):
            await function(Client(), 'https://gateway.invalid/v1/responses', {}, {})
        self.assertEqual(calls, ['stream'])


if __name__ == '__main__':
    unittest.main()

"""验证 Gemini 生图任务说明和全局 Key，不调用真实模型。"""
import ast
import asyncio
import base64
import contextvars
import json
import os
from pathlib import Path
import re
import tempfile
import types
import unittest
import urllib.parse
from unittest.mock import patch


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        self.status_code = status_code
        self.detail = detail


SOURCE = Path(os.environ.get('CANVAS_TEST_MAIN') or Path(__file__).resolve().parents[1] / 'main.py')


def functions(names, env):
    nodes = []
    for node in ast.parse(SOURCE.read_text()).body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names:
            node.decorator_list = []
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SOURCE), 'exec'), env)
    return env


class GeminiGlobalGenerationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.env_file = Path(self.temp.name) / '.env'
        self.env_file.write_text('API_PROVIDER_GEMINI_DIRECT_KEY=shared-test-key\n')
        env_patch = patch.dict(os.environ, {}, clear=True)
        env_patch.start()
        self.addCleanup(env_patch.stop)
        self.calls = []
        self.provider = {'id': 'gemini-direct', 'protocol': 'gemini', 'name': 'Gemini 直连', 'enabled': True, 'base_url': 'https://gateway.invalid', 'image_models': ['gemini-3.1-flash-image']}
        self.raw = {'candidates': [{'content': {'parts': [{'inlineData': {'mimeType': 'image/jpeg', 'data': 'c3ludGhldGljLWltYWdl'}}]}, 'finishReason': 'STOP'}]}
        owner = self

        class Client:
            def __init__(self, **kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                pass

            async def post(self, endpoint, **kwargs):
                owner.calls.append({'endpoint': endpoint, **kwargs})
                return types.SimpleNamespace(raise_for_status=lambda: None, json=lambda: owner.raw)

        self.env = functions({
            'generate_gemini_provider_image', 'gemini_model_name', 'gemini_endpoint_url',
            'provider_endpoint_url', 'selected_model', 'api_headers', 'provider_key_env',
            'provider_env_key_value', 'read_api_env_value', 'update_env_values', 'env_quote',
            'extract_image', 'extract_images', 'extract_image_flexible',
            'looks_like_generated_image_url', 'looks_like_image_base64', 'image_payload_from_string',
        }, {
            'os': os, 'json': json, 're': re, 'urllib': urllib, 'base64': base64,
            'HTTPException': HTTPException, 'API_ENV_FILE': str(self.env_file),
            'httpx': types.SimpleNamespace(AsyncClient=Client, Timeout=lambda **kw: None),
            'ONLINE_IMAGE_REFERENCE_MAX': 20,
            'gemini_image_config': lambda size: {'aspectRatio': '16:9', 'imageSize': '4K'},
            'gemini_reference_part': lambda ref: ref,
            'is_codex_provider': lambda p: False, 'is_gemini_cli_provider': lambda p: False,
            'effective_protocol': lambda p, model='': p['protocol'],
            'IMAGE_OUTPUT_KEY_HINTS': ('url', 'uri', 'image_url', 'imageUrl', 'output', 'result'),
            'IMAGE_BASE64_KEY_HINTS': ('b64_json', 'b64', 'base64', 'data'),
            'IMAGE_CONTAINER_KEY_HINTS': ('images', 'data', 'output', 'result', 'content', 'parts'),
            'AUTH_CURRENT_USER': contextvars.ContextVar('test-user', default=None),
        })

    async def generate(self, role='member', refs=None):
        token = self.env['AUTH_CURRENT_USER'].set({'id': role, 'role': role})
        try:
            return await self.env['generate_gemini_provider_image']('设计一个测试图案', '4096x2304', 'gemini-3.1-flash-image', reference_images=refs, provider=self.provider)
        finally:
            self.env['AUTH_CURRENT_USER'].reset(token)

    async def test_design_description_is_sent_as_image_creation_without_rewriting_user_text(self):
        await self.generate()
        body = self.calls[0]['json']
        instruction = body.get('systemInstruction', {}).get('parts', [])
        self.assertTrue(instruction, '生图入口必须明确图片任务，不能把设计描述作为普通聊天')
        self.assertIn('直接生成图片', instruction[0]['text'])
        self.assertEqual(body['contents'][0]['parts'][0]['text'], '设计一个测试图案')
        self.assertEqual(body['generationConfig']['imageConfig'], {'aspectRatio': '16:9', 'imageSize': '4K'})

    async def test_all_four_roles_use_identical_shared_key_and_endpoint(self):
        for role in ('member', 'leader', 'admin', 'super_admin'):
            result, _ = await self.generate(role)
            self.assertEqual(result, {'type': 'b64', 'value': 'c3ludGhldGljLWltYWdl', 'mime_type': 'image/jpeg'})
        self.assertEqual(len(self.calls), 4)
        for call in self.calls:
            self.assertEqual(call['endpoint'], 'https://gateway.invalid/v1beta/models/gemini-3.1-flash-image:generateContent')
            self.assertEqual(call['headers']['x-goog-api-key'], 'shared-test-key')
            self.assertNotIn('Authorization', call['headers'])
            self.assertEqual(call['json'], self.calls[0]['json'])

    async def test_admin_key_update_is_used_by_next_member_request(self):
        await self.generate('member')
        self.env['update_env_values']({'API_PROVIDER_GEMINI_DIRECT_KEY': 'rotated-test-key'})
        await self.generate('member')
        self.assertEqual(self.calls[0]['headers']['x-goog-api-key'], 'shared-test-key')
        self.assertEqual(self.calls[1]['headers']['x-goog-api-key'], 'rotated-test-key')

    async def test_reference_image_bytes_and_order_are_preserved(self):
        ref = {'inlineData': {'mimeType': 'image/png', 'data': 'c3ludGhldGljLXJlZmVyZW5jZQ=='}}
        await self.generate(refs=[ref])
        self.assertEqual(self.calls[0]['json']['contents'][0]['parts'][1], ref)

    async def test_text_only_result_is_not_success_and_is_not_automatically_resubmitted(self):
        self.raw = {'candidates': [{'content': {'parts': [{'text': '合成设计建议'}]}, 'finishReason': 'STOP'}]}
        with self.assertRaises(HTTPException) as error:
            await self.generate()
        self.assertEqual(error.exception.status_code, 502)
        self.assertEqual(len(self.calls), 1)


if __name__ == '__main__':
    unittest.main()

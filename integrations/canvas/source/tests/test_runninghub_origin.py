"""执行实际 RunningHub 地址及生图编排函数，验证平台凭据不跨域发送。"""
import ast
import copy
import json
import os
from pathlib import Path
from types import SimpleNamespace
import unittest
import urllib.parse
import httpx


SOURCE = Path(os.environ.get('CANVAS_TEST_SOURCE', Path(__file__).resolve().parents[1] / 'main.py'))


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        super().__init__(detail)
        self.status_code, self.detail = status_code, detail


def namespace():
    calls = []

    class Client:
        async def __aenter__(self): return self
        async def __aexit__(self, *args): pass
        async def post(self, url, **kwargs):
            calls.append({'url': url, **kwargs})
            return SimpleNamespace(raise_for_status=lambda: None, json=lambda: {'url': '/output/synthetic.png'})

    async def registry(*args, **kwargs): return []

    env = dict(urllib=urllib, HTTPException=HTTPException,
               RUNNINGHUB_DEFAULT_BASE_URL='https://configured.invalid', RUNNINGHUB_DEFAULT_IMAGE_MODELS=['relative-model'],
               fetch_runninghub_model_registry=registry, runninghub_model_id=lambda entry: entry.get('id'),
               runninghub_endpoint_alias_for_model=lambda _: '', classify_upstream_model=lambda _: 'image',
               runninghub_entry_config_from_model=lambda *args: None,
               runninghub_schema_field=lambda *args: None, runninghub_apply_schema_defaults=lambda *args: None,
               runninghub_size_for_aspect=lambda _: 'square', runninghub_aspect_from_size=lambda *args: '1:1',
               runninghub_resolution_from_size=lambda *args: '1k', parse_size_pair=lambda _: (1024, 1024),
               runninghub_json_headers=lambda _: {'Authorization': 'Bearer SYNTHETIC_TEST_KEY'},
               runninghub_extract_image=lambda raw: {'type': 'url', 'value': raw['url']},
               ONLINE_IMAGE_REFERENCE_MAX=20, httpx=SimpleNamespace(AsyncClient=lambda **kwargs: Client(), Timeout=lambda **kwargs: None,
                                                                   URL=httpx.URL, InvalidURL=httpx.InvalidURL))
    names = {'_runninghub_url_origin', '_validate_runninghub_url', 'runninghub_endpoint_url',
             'runninghub_openapi_base_url', 'runninghub_openapi_url', 'runninghub_task_endpoint',
             'runninghub_model_definition', 'generate_runninghub_provider_image'}
    nodes = [copy.deepcopy(node) for node in ast.parse(SOURCE.read_text()).body
             if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names]
    for node in nodes:
        node.decorator_list = []
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SOURCE), 'exec'), env)
    return env, calls


class RunningHubOriginTests(unittest.IsolatedAsyncioTestCase):
    def test_relative_paths_and_same_origin_custom_urls_keep_original_routing(self):
        env, _ = namespace()
        provider = {'base_url': 'https://configured.invalid'}
        self.assertEqual(env['runninghub_openapi_url'](provider, 'models'), 'https://configured.invalid/openapi/v2/models')
        self.assertEqual(env['runninghub_task_endpoint'](provider, '/openapi/v2/image/custom'), 'https://configured.invalid/openapi/v2/image/custom')
        same = 'https://CONFIGURED.invalid:443/openapi/v2/image/custom'
        self.assertEqual(env['runninghub_openapi_url'](provider, same), same)
        custom = {'base_url': 'http://192.0.2.9:8188/openapi/v2'}
        self.assertEqual(env['runninghub_openapi_url'](custom, 'image/custom'), 'http://192.0.2.9:8188/openapi/v2/image/custom')

    def test_foreign_origin_credentials_and_parser_ambiguity_are_rejected(self):
        env, _ = namespace()
        provider = {'base_url': 'https://configured.invalid'}
        invalid = ['https://other.invalid/collect', 'http://configured.invalid/collect',
                   'https://configured.invalid:444/collect', 'https://user@configured.invalid/collect',
                   'https://configured.invalid@other.invalid/collect', 'file:///etc/passwd',
                   'https://configured.invalid\\@other.invalid/path', 'https://configured.invalid/\r\npath',
                   'https://configured.invalid:0/collect', 'https://[invalid/collect']
        for value in invalid:
            with self.subTest(value=value):
                error = None
                try: env['runninghub_openapi_url'](provider, value)
                except HTTPException as exc: error = exc
                self.assertIsNotNone(error, '不能接受带平台凭据的跨域或歧义目标')
                self.assertEqual(error.status_code, 400)

    async def test_unknown_model_cannot_send_key_to_a_different_host(self):
        env, calls = namespace()
        error = None
        try:
            await env['generate_runninghub_provider_image']('合成提示词', '1024x1024',
                'https://other.invalid/collect', provider={'base_url': 'https://configured.invalid'})
        except HTTPException as exc:
            error = exc
        self.assertIsNotNone(error, '未知模型不能变成带凭据请求的其他主机')
        self.assertEqual(calls, [])

    async def test_valid_custom_model_still_submits_once_to_configured_host(self):
        env, calls = namespace()
        image, _ = await env['generate_runninghub_provider_image']('合成提示词', '1024x1024',
            'image/custom', provider={'base_url': 'https://configured.invalid'})
        self.assertEqual(image['value'], '/output/synthetic.png')
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]['url'], 'https://configured.invalid/openapi/v2/image/custom')
        self.assertEqual(calls[0]['headers']['Authorization'], 'Bearer SYNTHETIC_TEST_KEY')

    def test_unicode_host_uses_the_same_idna_rules_as_the_http_client(self):
        env, _ = namespace()
        with self.assertRaises(HTTPException):
            env['runninghub_openapi_url']({'base_url': 'https://fass.invalid'}, 'https://faß.invalid/collect')
        url = 'https://xn--fa-hia.invalid/openapi/v2/image'
        self.assertEqual(env['runninghub_openapi_url']({'base_url': 'https://faß.invalid'}, url), url)


if __name__ == '__main__': unittest.main()

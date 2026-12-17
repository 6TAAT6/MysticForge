"""Gemini 原生生图协议的无付费回归测试。"""

import ast
import asyncio
import base64
import json
import urllib.parse
from pathlib import Path
import unittest

try:
    from fastapi import HTTPException
except ModuleNotFoundError:  # 允许在仅有标准库的本地环境先执行协议回归
    class HTTPException(Exception):
        def __init__(self, status_code, detail=""):
            super().__init__(detail)
            self.status_code = status_code
            self.detail = detail


ROOT = Path(__file__).resolve().parents[1]


def production(names, extra=None):
    env = {
        "HTTPException": HTTPException,
        "urllib": urllib,
        "base64": base64,
        "json": json,
        "re": __import__("re"),
        "IMAGE_OUTPUT_KEY_HINTS": ("url", "uri", "image_url", "imageUrl", "output", "result"),
        "IMAGE_BASE64_KEY_HINTS": ("b64_json", "b64", "base64", "data"),
        "IMAGE_CONTAINER_KEY_HINTS": ("images", "data", "output", "result", "content", "parts"),
    }
    env.update(extra or {})
    nodes = []
    for node in ast.parse((ROOT / "main.py").read_text()).body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names:
            node.decorator_list = []
            node.returns = None
            for arg in node.args.args:
                arg.annotation = None
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(ROOT / "main.py"), "exec"), env)
    return env


class GeminiNativeProtocolTests(unittest.TestCase):
    def test_gemini_endpoint_does_not_reuse_openai_v1_suffix(self):
        env = production({"selected_model", "gemini_model_name", "provider_endpoint_url", "gemini_endpoint_url", "upstream_models_url"})
        endpoint = env["gemini_endpoint_url"](
            {"base_url": "https://cli.jubao.cc.cd/v1"},
            "gemini-3.1-flash-image",
        )
        self.assertEqual(
            endpoint,
            "https://cli.jubao.cc.cd/v1beta/models/gemini-3.1-flash-image:generateContent",
        )
        self.assertEqual(
            env["upstream_models_url"]("https://cli.jubao.cc.cd/v1", "gemini"),
            "https://cli.jubao.cc.cd/v1beta/models",
        )
        self.assertEqual(
            env["upstream_models_url"]("https://cli.jubao.cc.cd", "gemini-native"),
            "https://cli.jubao.cc.cd/v1beta/models",
        )

    def test_gemini_inline_data_is_selected_from_candidates_parts(self):
        encoded = base64.b64encode(b"synthetic-image").decode()
        env = production({"looks_like_generated_image_url", "looks_like_image_base64", "image_payload_from_string", "extract_images", "extract_image"})
        result = env["extract_image"](
            {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {"text": "已生成"},
                                {"inlineData": {"mimeType": "image/jpeg", "data": encoded}},
                            ]
                        }
                    }
                ]
            }
        )
        self.assertEqual(result, {"type": "b64", "value": encoded, "mime_type": "image/jpeg"})

    def test_model_level_gemini_override_uses_google_api_key_header(self):
        env = production(
            {
                "is_codex_provider",
                "is_gemini_cli_provider",
                "bearer_auth_value",
                "api_headers",
            },
            {
                "provider_protocol": lambda provider: provider.get("protocol", "openai"),
                "effective_protocol": lambda provider, model="": provider.get("model_protocols", {}).get(model, provider.get("protocol", "openai")),
                "is_codex_provider": lambda provider: False,
                "is_gemini_cli_provider": lambda provider: False,
                "provider_env_key_value": lambda provider_id: "test-key",
                "bearer_auth_value": lambda value: f"Bearer {value}",
            },
        )
        provider = {
            "id": "gemini-direct",
            "protocol": "openai",
            "model_protocols": {"gemini-3.1-flash-image": "gemini"},
        }
        headers = env["api_headers"](provider=provider, model="gemini-3.1-flash-image")
        self.assertEqual(headers["x-goog-api-key"], "test-key")
        self.assertNotIn("Authorization", headers)

    def test_gemini_generation_passes_model_when_building_auth_headers(self):
        calls = []

        class Response:
            def raise_for_status(self):
                return None

            def json(self):
                return {"candidates": []}

        class Client:
            def __init__(self, **kwargs):
                self.kwargs = kwargs

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return None

            async def post(self, endpoint, headers=None, json=None):
                calls.append({"endpoint": endpoint, "headers": headers, "json": json})
                return Response()

        class Httpx:
            AsyncClient = Client

            class Timeout:
                def __init__(self, **kwargs):
                    self.kwargs = kwargs

        env = production(
            {"generate_gemini_provider_image"},
            {
                "httpx": Httpx,
                "gemini_model_name": lambda model: model,
                "gemini_endpoint_url": lambda provider, model: "https://cli.jubao.cc.cd/v1beta/models/test:generateContent",
                "gemini_image_config": lambda size: {},
                "gemini_reference_part": lambda ref: None,
                "ONLINE_IMAGE_REFERENCE_MAX": 3,
                "api_headers": lambda **kwargs: calls.append({"auth": kwargs}) or {"x-goog-api-key": "test-key"},
                "extract_image": lambda raw: {"type": "b64", "value": "YQ==", "mime_type": "image/png"},
            },
        )

        async def run():
            return await env["generate_gemini_provider_image"](
                "生成测试图", "1024x1024", "gemini-3.1-flash-image", provider={"id": "gemini-direct"}
            )

        asyncio.run(run())
        auth_call = next(item["auth"] for item in calls if "auth" in item)
        self.assertEqual(auth_call.get("model"), "gemini-3.1-flash-image")

    def test_gemini_non_json_success_is_reported_as_upstream_error(self):
        class Response:
            def raise_for_status(self):
                return None

            def json(self):
                raise ValueError("not-json")

        class Client:
            def __init__(self, **kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return None

            async def post(self, *args, **kwargs):
                return Response()

        class Httpx:
            AsyncClient = Client

            class Timeout:
                def __init__(self, **kwargs):
                    pass

        env = production(
            {"generate_gemini_provider_image"},
            {
                "httpx": Httpx,
                "gemini_model_name": lambda model: model,
                "gemini_endpoint_url": lambda provider, model: "https://cli.jubao.cc.cd/v1beta/models/test:generateContent",
                "gemini_image_config": lambda size: {},
                "gemini_reference_part": lambda ref: None,
                "ONLINE_IMAGE_REFERENCE_MAX": 3,
                "api_headers": lambda **kwargs: {"x-goog-api-key": "test-key"},
                "extract_image": lambda raw: None,
            },
        )

        async def run():
            try:
                await env["generate_gemini_provider_image"](
                    "生成测试图", "1024x1024", "gemini-3.1-flash-image", provider={"id": "gemini-direct"}
                )
            except Exception as exc:
                return exc
            return None

        error = asyncio.run(run())
        self.assertIsNotNone(error)
        self.assertEqual(getattr(error, "status_code", None), 502)


if __name__ == "__main__":
    unittest.main()

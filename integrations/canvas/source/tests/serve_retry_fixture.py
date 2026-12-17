"""只在独立 app 副本启动的浏览器验证服务；所有生成均为合成响应。

运行方式：JUBAO_RETRY_FIXTURE=1 python tests/serve_retry_fixture.py
副本路径应为 /tmp/jubao-retry-fixture-任意标识/app，首次不能包含运行数据。
固定监听 127.0.0.1:13007；登录密码只写入权限为 0600 的凭据文件。
"""

import argparse
import asyncio
import base64
from collections import Counter
from email import policy
from email.parser import BytesParser
import hashlib
import io
import json
import os
from pathlib import Path
import secrets
import sys
import time


FIXTURE_HOST = "fixture-upstream.invalid"
FIXTURE_BASE_URL = "https://fixture-upstream.invalid/v1"
IMAGE_MODEL = "gpt-image-2.5-sunburst"
CHAT_MODELS = ["gpt-5.6-sol", "gpt-6-astra"]
MARKER = ".retry-fixture.json"


def validate_directory(source):
    """导入应用之前拒绝生产目录、链接和未经本脚本初始化的运行数据。"""
    if os.environ.get("JUBAO_RETRY_FIXTURE") != "1":
        raise RuntimeError("必须明确设置 JUBAO_RETRY_FIXTURE=1 才能启动隔离服务")
    source = Path(source).absolute()
    if source != source.resolve() or source.name != "app" or "retry-fixture" not in source.parent.name:
        raise RuntimeError("只允许 retry-fixture 独立目录下、无符号链接的 app 副本")
    if not (source / "main.py").is_file() or not (source / "static").is_dir():
        raise RuntimeError("隔离副本缺少 main.py 或 static")
    for path in source.rglob("*"):
        if path.is_symlink() or (path.is_file() and path.stat().st_nlink != 1):
            raise RuntimeError("隔离副本不得包含符号链接或硬链接")
    marker = source / MARKER
    if marker.exists():
        value = json.loads(marker.read_text(encoding="utf-8"))
        if value != {"fixture": "retry-browser-v1", "base_dir": str(source)}:
            raise RuntimeError("隔离副本标记不匹配，拒绝读取运行数据")
    else:
        for name in ("data", "API", "assets", "output", "diagnostic-logs"):
            path = source / name
            if path.exists() and (not path.is_dir() or any(path.iterdir())):
                raise RuntimeError("首次启动要求运行数据目录为空，不能复制生产数据")
        for name in ("history.json", "global_config.json", "fixture-credentials.json", "boot.json"):
            if (source / name).exists():
                raise RuntimeError("首次启动发现已有运行记录，拒绝覆盖")
    return source


def write_private_json(path, value):
    """原子更新本测试自己的文件，并确保只有当前用户可读写。"""
    temporary = path.with_name(path.name + ".tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        json.dump(value, handle, ensure_ascii=False, indent=2)
    os.replace(temporary, path)
    os.chmod(path, 0o600)


def synthetic_png():
    from PIL import Image, ImageDraw

    image = Image.new("RGB", (1024, 1024), "#173044")
    draw = ImageDraw.Draw(image)
    draw.rectangle((192, 192, 832, 832), fill="#71c9af")
    draw.ellipse((352, 352, 672, 672), fill="#fff2bb")
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def request_statistics(request, raw):
    """只提取模型、尺寸和参考图摘要，不留存提示词、请求头或凭据。"""
    fields, references = {}, []
    content_type = request.headers.get("content-type", "")
    if content_type.startswith("multipart/form-data"):
        message = BytesParser(policy=policy.default).parsebytes(
            ("Content-Type: " + content_type + "\r\nMIME-Version: 1.0\r\n\r\n").encode() + raw
        )
        for part in message.iter_parts():
            name = part.get_param("name", header="content-disposition")
            value = part.get_payload(decode=True) or b""
            if part.get_filename() is not None:
                references.append({"field": name, "bytes": len(value), "sha256": hashlib.sha256(value).hexdigest()})
            elif name in {"model", "size", "quality", "n"}:
                fields[name] = value.decode("utf-8", errors="replace")
    else:
        payload = json.loads(raw or b"{}")
        fields = {name: payload.get(name) for name in ("model", "size", "quality", "n", "stream") if name in payload}
    return {"method": request.method, "path": request.url.path, **fields, "references": references}


class FixtureUpstream:
    def __init__(self, png):
        self.png = png
        self.started = time.monotonic()
        self.attempts = []
        self.chat_requests = []
        self.endpoint_attempts = Counter()
        self.accepted_count = 0
        self.blocked_count = 0

    def status(self):
        return {
            "fixture": True,
            "image_attempts": list(self.attempts),
            "chat_requests": list(self.chat_requests),
            "accepted_count": self.accepted_count,
            "blocked_count": self.blocked_count,
            "image_dimensions": [1024, 1024],
        }

    async def handle(self, request):
        import httpx

        if request.url.scheme != "https" or request.url.host != FIXTURE_HOST or request.url.port not in (None, 443):
            self.blocked_count += 1
            raise RuntimeError("隔离验证禁止向非合成上游发出请求")
        raw = await request.aread()
        record = request_statistics(request, raw)
        path = request.url.path
        if request.method == "POST" and path in {"/v1/images/generations", "/v1/images/edits"}:
            self.endpoint_attempts[path] += 1
            attempt = self.endpoint_attempts[path]
            record.update(attempt=attempt, elapsed_seconds=round(time.monotonic() - self.started, 3), status=429 if attempt <= 3 else 200)
            self.attempts.append(record)
            if attempt <= 3:
                return httpx.Response(429, json={"error": {
                    "code": "gateway_concurrency_limit",
                    "type": "rate_limit_error",
                    "message": "Concurrency limit exceeded for user, please retry later",
                }})
            self.accepted_count += 1
            return httpx.Response(200, json={"created": int(time.time()), "data": [{"b64_json": base64.b64encode(self.png).decode("ascii")}]})
        if request.method == "POST" and path == "/v1/chat/completions":
            self.chat_requests.append(record)
            if record.get("stream"):
                chunks = [
                    {"choices": [{"delta": {"role": "assistant", "content": "测试成功"}, "finish_reason": None}]},
                    {"choices": [{"delta": {}, "finish_reason": "stop"}]},
                ]
                content = "".join("data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
                return httpx.Response(200, content=content.encode(), headers={"Content-Type": "text/event-stream"})
            return httpx.Response(200, json={
                "model": record.get("model"),
                "choices": [{"message": {"role": "assistant", "content": "测试成功"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            })
        if request.method == "GET" and path == "/v1/models":
            return httpx.Response(200, json={"object": "list", "data": [{"id": model, "object": "model"} for model in [*CHAT_MODELS, IMAGE_MODEL]]})
        self.blocked_count += 1
        raise RuntimeError("隔离验证禁止调用未定义的合成接口")


def install_network_guard(upstream):
    import httpx
    import requests
    import urllib.request

    original_client = httpx.AsyncClient

    class IsolatedAsyncClient(original_client):
        def __init__(self, *args, **kwargs):
            kwargs.pop("proxy", None)
            kwargs.pop("proxies", None)
            kwargs.pop("mounts", None)
            kwargs["trust_env"] = False
            kwargs["transport"] = httpx.MockTransport(upstream.handle)
            super().__init__(*args, **kwargs)

    def deny_sync_network(*args, **kwargs):
        upstream.blocked_count += 1
        raise RuntimeError("隔离验证禁止同步网络请求")

    httpx.AsyncClient = IsolatedAsyncClient
    httpx.Client.send = deny_sync_network
    requests.Session.request = deny_sync_network
    urllib.request.urlopen = deny_sync_network


def build_app(source, password=None):
    source = validate_directory(source)
    write_private_json(source / MARKER, {"fixture": "retry-browser-v1", "base_dir": str(source)})
    synthetic_env = {
        "COMFLY_BASE_URL": FIXTURE_BASE_URL,
        "COMFLY_API_KEY": "fixture-key-not-a-real-credential",
        "API_PROVIDER_CUSTOM_API_6_KEY": "fixture-key-not-a-real-credential",
        "API_PROVIDER_CUSTOM_API_9_KEY": "fixture-key-not-a-real-credential",
        "CHAT_MODEL": "gpt-6-astra", "CHAT_MODELS": ",".join(CHAT_MODELS),
        "IMAGE_MODEL": IMAGE_MODEL, "IMAGE_MODELS": IMAGE_MODEL,
        "JUBAO_LOG_DIR": str(source / "diagnostic-logs"),
    }
    # 清理可能继承的凭据，只在当前测试进程内使用合成值。
    for name in list(os.environ):
        if any(term in name.upper() for term in ("API_KEY", "TOKEN", "SECRET", "PASSWORD")):
            os.environ.pop(name)
    os.environ.update(synthetic_env)
    (source / "API").mkdir(exist_ok=True)
    env_path = source / "API" / ".env"
    env_path.write_text("\n".join(f"{name}={value}" for name, value in synthetic_env.items()) + "\n", encoding="utf-8")
    os.chmod(env_path, 0o600)
    upstream = FixtureUpstream(synthetic_png())
    install_network_guard(upstream)
    sys.path.insert(0, str(source))
    import main as app_module

    if Path(app_module.BASE_DIR).resolve() != source:
        raise RuntimeError("实际应用 BASE_DIR 不属于当前隔离副本")
    credentials_path = source / "fixture-credentials.json"
    if password is not None:
        if not 6 <= len(password) <= 128:
            raise RuntimeError("合成登录密码需为 6 至 128 位")
        credentials = {"username": "fixture-admin", "password": password}
        write_private_json(credentials_path, credentials)
    elif credentials_path.exists():
        credentials = json.loads(credentials_path.read_text(encoding="utf-8"))
    else:
        credentials = {"username": "fixture-admin", "password": secrets.token_urlsafe(24)}
        write_private_json(credentials_path, credentials)
    os.chmod(credentials_path, 0o600)
    actor = {"id": "fixture-admin", "username": "fixture-admin", "display_name": "隔离测试管理员", "role": "super_admin", "enabled": True,
             "password_hash": app_module.hash_auth_password(credentials["password"]), "created_at": app_module.now_ms()}
    app_module.save_users([actor])
    providers = [
        {"id": "custom-api-6", "name": "GPT-6.0", "chat_models": CHAT_MODELS, "image_models": [], "primary": False},
        {"id": "custom-api-9", "name": "不要钱版", "chat_models": [], "image_models": [IMAGE_MODEL], "primary": True},
    ]
    for provider in providers:
        provider.update(base_url=FIXTURE_BASE_URL, protocol="openai", enabled=True, image_request_mode="openai", video_models=[])
    app_module.save_api_providers(providers)
    reference = source / "assets" / "fixture-reference.png"
    reference.write_bytes(upstream.png)
    boot_path = source / "boot.json"
    if not boot_path.exists():
        token = app_module.AUTH_CURRENT_USER.set(actor)
        try:
            canvas = app_module.new_canvas("隔离验证：限流重试与 Astra")
            canvas["nodes"] = [
                {"id": "fixture-reference", "type": "image", "x": 60, "y": 100, "w": 260, "url": "/assets/fixture-reference.png", "name": "合成参考图.png"},
                {"id": "fixture-generator", "type": "generator", "x": 450, "y": 100, "w": 360, "h": 0,
                 "title": "图片节点 1", "referenceNodeKind": "image", "referenceUiVersion": 3, "inlinePrompt": "",
                 "apiProvider": "custom-api-9", "model": IMAGE_MODEL, "ratio": "square", "resolution": "1k", "quality": "high", "count": 1, "inputs": []},
            ]
            canvas["connections"] = [{"id": "fixture-link", "from": "fixture-reference", "to": "fixture-generator"}]
            app_module.save_canvas(canvas)
            write_private_json(boot_path, {"fixture": True, "canvas_id": canvas["id"], "reference_sha256": hashlib.sha256(upstream.png).hexdigest(), "url": "http://127.0.0.1:13007/"})
        finally:
            app_module.AUTH_CURRENT_USER.reset(token)

    @app_module.app.get("/api/fixture/status")
    async def fixture_status():
        app_module.require_admin()
        return upstream.status()

    return app_module.app


def self_test():
    """纯内存验证响应与出站限制，不导入应用、不创建账号。"""
    import httpx

    async def run():
        png = synthetic_png()
        upstream = FixtureUpstream(png)
        async with httpx.AsyncClient(transport=httpx.MockTransport(upstream.handle)) as client:
            responses = []
            for _ in range(4):
                response = await client.post(FIXTURE_BASE_URL + "/images/edits", data={"model": IMAGE_MODEL, "size": "1024x1024", "prompt": "不得进入统计的提示词"}, files={"image": ("reference.png", png, "image/png")})
                responses.append(response.status_code)
            assert responses == [429, 429, 429, 200]
            assert upstream.accepted_count == 1
            assert all(item["references"][0]["sha256"] == hashlib.sha256(png).hexdigest() for item in upstream.attempts)
            assert "不得进入统计" not in json.dumps(upstream.status(), ensure_ascii=False)
            for stream in (True, False):
                response = await client.post(FIXTURE_BASE_URL + "/chat/completions", json={"model": "gpt-6-astra", "stream": stream})
                assert "测试成功" in response.text
            try:
                await client.get("https://example.invalid/")
            except RuntimeError:
                pass
            else:
                raise AssertionError("未拦截非合成上游")
        print("合成响应自检通过：3 次拒绝、1 次受理、参考图一致、聊天双模式及出站拦截")

    asyncio.run(run())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="巨豹画布隔离浏览器验证服务")
    parser.add_argument("--self-test", action="store_true", help="只验证合成响应，不启动服务")
    parser.add_argument("--password", help="仅为隔离测试指定合成登录密码；默认随机生成")
    args = parser.parse_args()
    if args.self_test:
        self_test()
    else:
        application = build_app(Path(__file__).absolute().parents[1], password=args.password)
        import uvicorn

        print("隔离验证服务：127.0.0.1:13007；登录凭据已写入 fixture-credentials.json（0600）", flush=True)
        uvicorn.run(application, host="127.0.0.1", port=13007, access_log=False)

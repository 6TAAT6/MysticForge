#!/usr/bin/env python3
"""提供公开前端产物和独立工作流接口，不读取正式工具的账号或业务状态。"""

import argparse
import http.server
import mimetypes
import os
from pathlib import Path
import re
import shutil
import stat
import sys
from urllib.parse import unquote, urlsplit
from workflow_backend import dispatch


DEFAULT_DIRECTORY = "/home/admin/services/tiangong-workbench/current"
PUBLIC_DIRECTORIES = {"assets", "reference"}
PUBLIC_ROOT_FILES = {
    "index.html", "favicon.ico", "favicon.svg", "apple-touch-icon.png",
    "manifest.webmanifest",
}
PUBLIC_EXTENSIONS = {
    ".html", ".css", ".js", ".mjs", ".svg", ".png", ".jpg", ".jpeg",
    ".webp", ".avif", ".gif", ".ico", ".woff", ".woff2", ".ttf", ".otf",
    ".mp4", ".webm", ".mp3", ".wav", ".ogg", ".webmanifest",
}
HASHED_ASSET = re.compile(r"-[A-Za-z0-9_-]{8,}\.[^.]+$")
MIME_OVERRIDES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".webmanifest": "application/manifest+json",
}


class StaticHandler(http.server.BaseHTTPRequestHandler):
    server_version = "TiangongStatic"
    sys_version = ""

    def setup(self):
        super().setup()
        self.connection.settimeout(10)

    def version_string(self):
        return self.server_version

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'self'; object-src 'none'")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        super().end_headers()

    def log_request(self, code="-", size="-"):
        # 不把 URL、查询参数或客户端地址写入日志。
        sys.stderr.write(f"工作台请求：状态 {code}，字节 {size}\n")

    def send_error(self, code, message=None, explain=None):
        # 错误内容不回显请求路径、文件系统信息或解释器版本。
        body = ("资源不可用\n" if code == 404 else "请求无法处理\n").encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        if self.command != "HEAD":
            self.wfile.write(body)

    def public_parts(self):
        if not self.path.startswith("/") or self.path.startswith("//"):
            raise ValueError("无效请求路径")
        path = unquote(urlsplit(self.path).path, encoding="utf-8", errors="strict")
        if any(ord(char) < 32 or ord(char) == 127 for char in path):
            raise ValueError("无效路径字符")
        if "\\" in path or "%" in path:
            raise ValueError("不支持的路径编码")
        if path == "/":
            return ["index.html"]
        parts = path[1:].split("/")
        if any(not part or part.startswith(".") for part in parts):
            raise ValueError("隐藏文件或目录路径")
        if len(parts) == 1:
            if parts[0] not in PUBLIC_ROOT_FILES:
                raise ValueError("非公开根文件")
        elif parts[0] not in PUBLIC_DIRECTORIES:
            raise ValueError("非公开资源目录")
        if Path(parts[-1]).suffix.lower() not in PUBLIC_EXTENSIONS:
            raise ValueError("非公开文件类型")
        return parts

    def open_public_file(self, parts):
        # 逐级通过目录描述符打开，禁止任意一级符号链接越出发布目录。
        descriptor = os.dup(self.server.root_fd)
        try:
            for index, part in enumerate(parts):
                flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                if index < len(parts) - 1:
                    flags |= os.O_DIRECTORY
                child = os.open(part, flags, dir_fd=descriptor)
                os.close(descriptor)
                descriptor = child
            if not stat.S_ISREG(os.fstat(descriptor).st_mode):
                raise ValueError("资源不是常规文件")
            stream = os.fdopen(descriptor, "rb")
            descriptor = None
            return stream
        finally:
            if descriptor is not None:
                os.close(descriptor)

    def serve_file(self, head_only=False):
        try:
            parts = self.public_parts()
            stream = self.open_public_file(parts)
        except (OSError, ValueError, UnicodeError):
            self.send_error(404)
            return
        with stream:
            metadata = os.fstat(stream.fileno())
            suffix = Path(parts[-1]).suffix.lower()
            content_type = MIME_OVERRIDES.get(suffix) or mimetypes.guess_type(parts[-1])[0] or "application/octet-stream"
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(metadata.st_size))
            self.send_header("Last-Modified", self.date_time_string(metadata.st_mtime))
            if suffix == ".html" or parts[-1] == "manifest.webmanifest":
                cache_control = "no-cache"
            elif parts[0] == "assets" and HASHED_ASSET.search(parts[-1]):
                cache_control = "public, max-age=31536000, immutable"
            else:
                cache_control = "public, max-age=3600"
            self.send_header("Cache-Control", cache_control)
            self.end_headers()
            if not head_only:
                try:
                    shutil.copyfileobj(stream, self.wfile, length=64 * 1024)
                except (BrokenPipeError, ConnectionResetError, TimeoutError):
                    pass

    def do_GET(self):
        if dispatch(self):
            return
        self.serve_file()

    def do_POST(self):
        if dispatch(self):
            return
        self.send_error(405)

    def do_HEAD(self):
        self.serve_file(head_only=True)


def main():
    parser = argparse.ArgumentParser(description="天工工作台前端与独立工作流服务")
    parser.add_argument("--bind", default="192.168.10.52", help="监听地址")
    parser.add_argument("--port", type=int, default=18076, help="监听端口")
    parser.add_argument("--directory", default=DEFAULT_DIRECTORY, help="前端构建产物目录")
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("端口必须介于 0 与 65535 之间")
    try:
        directory = Path(args.directory).resolve(strict=True)
        index = directory / "index.html"
        if not directory.is_dir() or not index.is_file() or index.is_symlink():
            parser.error("目录必须包含常规 index.html 文件")
        root_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        parser.error("无法读取前端构建产物目录")
    try:
        # 启动时固定当前版本，切换 current 后重启服务才能启用新版本。
        with http.server.ThreadingHTTPServer((args.bind, args.port), StaticHandler) as server:
            server.root_fd = root_fd
            print(f"天工工作台服务：http://{args.bind}:{server.server_port}", flush=True)
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                pass
    finally:
        os.close(root_fd)


if __name__ == "__main__":
    main()

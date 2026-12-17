"""隔离用户上传或代理返回的文档；不修改媒体正文及分块传输。"""
import os
import re
from urllib.parse import quote, unquote


_ACTIVE_TYPES = {
    'text/html', 'application/xhtml+xml', 'image/svg+xml', 'application/xml', 'text/xml',
    'text/javascript', 'application/javascript', 'application/ecmascript', 'text/ecmascript',
    'application/x-shockwave-flash', 'multipart/x-mixed-replace',
}
_ACTIVE_EXTENSIONS = {'.html', '.htm', '.xhtml', '.svg', '.svgz', '.xml', '.xsl', '.xslt', '.js', '.mjs', '.swf'}
_SANDBOX = b"sandbox; default-src 'none'; style-src 'unsafe-inline'"


def _media_route(path):
    return (path.startswith(('/assets/', '/output/', '/api/storage-files/'))
            or path in {'/api/download-output', '/api/view'}
            or re.fullmatch(r'/api/shared-folders/[^/]+/file', path) is not None)


class MediaResponseMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        path = scope.get('path', '')
        if (scope['type'] != 'http' or scope.get('method') not in {'GET', 'HEAD'}
                or not _media_route(path)):
            return await self.app(scope, receive, send)

        async def protect(message):
            if message['type'] == 'http.response.start' and (200 <= message['status'] < 300 or message['status'] == 304):
                original = message.get('headers', [])
                values = {key.lower(): value for key, value in original}
                media_type = values.get(b'content-type', b'').decode('latin-1').split(';', 1)[0].strip().lower()
                extension = os.path.splitext(unquote(path).lower())[1]
                active = media_type in _ACTIVE_TYPES or extension in _ACTIVE_EXTENSIONS
                replaced = {b'content-security-policy', b'x-content-type-options'}
                extra = [(b'content-security-policy', _SANDBOX), (b'x-content-type-options', b'nosniff')]
                if active:
                    disposition = values.get(b'content-disposition', b'')
                    if disposition:
                        # 保留原文件名编码，仅将 inline 改成下载。
                        suffix = disposition.partition(b';')[2]
                        disposition = b'attachment' + (b';' + suffix if suffix else b'')
                    else:
                        name = os.path.basename(unquote(path)) or 'download'
                        disposition = ("attachment; filename*=UTF-8''" + quote(name, safe='')).encode('ascii')
                    replaced.add(b'content-disposition')
                    extra.append((b'content-disposition', disposition))
                message = {**message, 'headers': [(key, value) for key, value in original if key.lower() not in replaced] + extra}
            await send(message)

        return await self.app(scope, receive, protect)

"""远程媒体下载：服务端可信来源、逐跳验证和固定已验证 IP 的流式连接。"""
from dataclasses import dataclass
import ipaddress
import os
import re
import socket
import ssl
import tempfile
from urllib.parse import quote, urljoin, urlsplit

import requests
import urllib3


_ERROR_REASONS = frozenset({
    'download_failed', 'invalid_url', 'address_blocked', 'dns_error',
    'connect_timeout', 'read_timeout', 'connection_error', 'tls_error',
    'upstream_http_error', 'redirect_error', 'stream_interrupted',
})


class RemoteMediaError(Exception):
    def __init__(self, message='远程文件下载失败', status_code=502, *, reason='download_failed', upstream_status=None):
        super().__init__(message)
        self.status_code = status_code
        # 日志仅接收受控分类和状态，不携带签名地址、响应头或底层异常原文。
        self.reason = reason if isinstance(reason, str) and reason in _ERROR_REASONS else 'download_failed'
        self.upstream_status = upstream_status if type(upstream_status) is int and 100 <= upstream_status <= 599 else None


def _network_error_reason(error, *, streaming=False):
    for _ in range(3):
        if not isinstance(error, urllib3.exceptions.MaxRetryError):
            break
        error = error.reason
    if isinstance(error, socket.gaierror):
        return 'dns_error'
    if isinstance(error, urllib3.exceptions.ReadTimeoutError):
        return 'read_timeout'
    # NewConnectionError 继承 ConnectTimeoutError，连接失败须先于超时判断。
    if isinstance(error, urllib3.exceptions.NewConnectionError):
        return 'connection_error'
    if isinstance(error, urllib3.exceptions.ConnectTimeoutError):
        return 'connect_timeout'
    if isinstance(error, (urllib3.exceptions.SSLError, ssl.SSLError)):
        return 'tls_error'
    if isinstance(error, TimeoutError):
        return 'read_timeout' if streaming else 'connect_timeout'
    return 'stream_interrupted' if streaming else 'connection_error'


@dataclass(frozen=True)
class _Target:
    scheme: str
    host: str
    port: int
    authority: str
    path: str

    @property
    def origin(self):
        return self.scheme, self.host, self.port


def _target(value):
    if not isinstance(value, str) or not value or len(value) > 16384:
        raise RemoteMediaError('无效的媒体地址', 400, reason='invalid_url')
    if any(ord(char) < 32 or ord(char) == 127 for char in value) or '\\' in value:
        raise RemoteMediaError('无效的媒体地址', 400, reason='invalid_url')
    try:
        parsed = urlsplit(value.strip())
        if parsed.scheme not in ('http', 'https') or not parsed.netloc or parsed.username is not None or parsed.password is not None:
            raise ValueError()
        host = parsed.hostname or ''
        if not host or '%' in host or any(char.isspace() for char in host):
            raise ValueError()
        host = host.encode('idna').decode('ascii').lower().rstrip('.')
        if not host or not re.fullmatch(r'[a-z0-9.:-]+', host):
            raise ValueError()
        port = parsed.port if parsed.port is not None else (443 if parsed.scheme == 'https' else 80)
        if not 1 <= port <= 65535:
            raise ValueError()
    except (ValueError, UnicodeError):
        raise RemoteMediaError('无效的媒体地址', 400, reason='invalid_url') from None
    authority = f'[{host}]' if ':' in host else host
    if port != (443 if parsed.scheme == 'https' else 80):
        authority += f':{port}'
    path = quote(parsed.path or '/', safe="/%:@!$&'()*+,;=-._~")
    if parsed.query:
        path += '?' + quote(parsed.query, safe="/%?:@!$&'()*+,;=-._~[]")
    return _Target(parsed.scheme, host, port, authority, path)


def trusted_media_origins(provider_urls=(), comfy_addresses=()):
    """仅由服务端已保存配置构建；路径不扩大信任范围，协议和端口均精确匹配。"""
    origins = set()
    for value in provider_urls:
        try:
            origins.add(_target(value).origin)
        except RemoteMediaError:
            continue
    for address in comfy_addresses:
        try:
            value = str(address or '').strip()
            if '://' not in value:
                value = 'http://' + value
            origins.add(_target(value).origin)
        except RemoteMediaError:
            continue
    return frozenset(origins)


def _resolved_addresses(target, trusted_origins):
    try:
        literal = ipaddress.ip_address(target.host)
        addresses = [literal]
    except ValueError:
        try:
            answers = socket.getaddrinfo(target.host, target.port, type=socket.SOCK_STREAM)
            addresses = list(dict.fromkeys(ipaddress.ip_address(item[4][0]) for item in answers))
        except (OSError, ValueError):
            raise RemoteMediaError('无法解析媒体地址', reason='dns_error') from None
    if not addresses:
        raise RemoteMediaError('无法解析媒体地址', reason='dns_error')
    trusted = target.origin in trusted_origins
    for address in addresses:
        # 即使系统将 IPv4 放入 IPv6 地址，仍按实际 IPv4 判断可达范围。
        actual = address.ipv4_mapped if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped else address
        public = actual.is_global and not actual.is_multicast and not actual.is_unspecified
        if isinstance(actual, ipaddress.IPv6Address):
            # is_global 对部分保留及旧 site-local 网段也返回 True，不能据此放行。
            nat64 = actual in ipaddress.ip_network('64:ff9b::/96')
            public = public and (not actual.is_reserved or nat64) and not actual.is_site_local
            if nat64:
                embedded = ipaddress.IPv4Address(int(actual) & 0xffffffff)
                public = public and embedded.is_global and not embedded.is_multicast
            # Python 3.12 的特殊地址表较旧；这些转换/协议保留网段不能按普通公网目标处理。
            if any(actual in ipaddress.ip_network(network) for network in ('64:ff9b:1::/48', '2002::/16', '2001::/32', '3fff::/20', '5f00::/16')):
                public = False
        elif actual in ipaddress.ip_network('192.0.0.0/24') and str(actual) not in {'192.0.0.9', '192.0.0.10'}:
            public = False
        if not trusted and not public:
            raise RemoteMediaError('不允许访问此媒体地址', 400, reason='address_blocked')
    return [str(address) for address in addresses]


class RemoteMediaResponse:
    def __init__(self, response, pool):
        self._response, self._pool = response, pool
        self.status_code = response.status
        self.headers = response.headers

    def iter_content(self, chunk_size=256 * 1024):
        try:
            yield from self._response.stream(amt=chunk_size, decode_content=True)
        except Exception as exc:
            raise RemoteMediaError(reason=_network_error_reason(exc, streaming=True), upstream_status=self.status_code) from None

    def close(self):
        try:
            self._response.close()
        finally:
            self._pool.close()


def open_remote_media(url, *, trusted_origins=(), headers=None, connect_timeout=10, read_timeout=60, max_redirects=5):
    """返回流式响应。每跳重新验证；连接池只收到 IP，Host、TLS SNI 和证书名使用原域名。"""
    request_headers = {'User-Agent': 'Infinite-Canvas-Media/1.0', 'Accept-Encoding': 'identity'}
    for key, value in (headers or {}).items():
        if key.lower() in {'user-agent', 'range', 'accept'} and isinstance(value, str) and not any(ord(char) < 32 or ord(char) == 127 for char in value):
            request_headers[key] = value
    current_url = url
    for hop in range(max_redirects + 1):
        target = _target(current_url)
        addresses = _resolved_addresses(target, trusted_origins)
        upstream = None
        failure_reason = 'connection_error'
        for address in addresses:
            pool = None
            try:
                options = {'host': address, 'port': target.port, 'timeout': urllib3.Timeout(connect=connect_timeout, read=read_timeout), 'retries': False}
                if target.scheme == 'https':
                    # 固定连接地址的同时，保持 SNI 与证书校验；不能把证书名换成 IP 或关闭验证。
                    options.update(server_hostname=target.host, assert_hostname=target.host, cert_reqs=ssl.CERT_REQUIRED, ca_certs=requests.certs.where())
                    pool = urllib3.HTTPSConnectionPool(**options)
                else:
                    pool = urllib3.HTTPConnectionPool(**options)
                raw = pool.urlopen('GET', target.path, headers={**request_headers, 'Host': target.authority}, redirect=False, retries=False, preload_content=False)
                upstream = RemoteMediaResponse(raw, pool)
                break
            except Exception as exc:
                failure_reason = _network_error_reason(exc)
                if pool is not None:
                    pool.close()
        if upstream is None:
            raise RemoteMediaError(reason=failure_reason) from None
        if upstream.status_code in {301, 302, 303, 307, 308}:
            location = upstream.headers.get('location')
            upstream.close()
            if hop >= max_redirects or not location:
                raise RemoteMediaError('媒体地址重定向无效', reason='redirect_error', upstream_status=upstream.status_code)
            try:
                current_url = urljoin(current_url, location)
                _target(current_url)
            except (ValueError, RemoteMediaError):
                raise RemoteMediaError('媒体地址重定向无效', reason='redirect_error', upstream_status=upstream.status_code) from None
            continue
        if not 200 <= upstream.status_code < 300:
            upstream.close()
            raise RemoteMediaError('远程文件暂时不可用', reason='upstream_http_error', upstream_status=upstream.status_code)
        return upstream
    raise RemoteMediaError('媒体地址重定向无效', reason='redirect_error')


def download_remote_media_to_temp(url, directory, *, trusted_origins=(), connect_timeout=20, read_timeout=120, cancel_event=None):
    """分块写入同目录临时文件，完整下载后交由调用方按原命名规则发布。"""
    if cancel_event is not None and cancel_event.is_set():
        raise RemoteMediaError('素材下载已取消')
    upstream = open_remote_media(url, trusted_origins=trusted_origins, connect_timeout=connect_timeout, read_timeout=read_timeout)
    temporary_path = ''
    try:
        with tempfile.NamedTemporaryFile(prefix='.remote_media_', suffix='.tmp', dir=directory, delete=False) as file:
            temporary_path = file.name
            head = b''
            total = 0
            for chunk in upstream.iter_content():
                if cancel_event is not None and cancel_event.is_set():
                    raise RemoteMediaError('素材下载已取消')
                if not chunk:
                    continue
                file.write(chunk)
                total += len(chunk)
                if len(head) < 16:
                    head += chunk[:16 - len(head)]
        if not total:
            raise RemoteMediaError('素材内容为空', 400)
        return temporary_path, upstream.headers.get('content-type', ''), head
    except Exception as exc:
        if temporary_path:
            try:
                os.remove(temporary_path)
            except OSError:
                pass
        if isinstance(exc, RemoteMediaError):
            raise exc from None
        raise RemoteMediaError('素材下载失败') from None
    finally:
        upstream.close()

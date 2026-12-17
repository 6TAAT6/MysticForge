"""执行远程媒体边界，DNS、连接池和响应使用受控替身，不访问任何生产地址。"""
import ast
import asyncio
import base64
import io
import json
from pathlib import Path
import socket
import ssl
import os
import re
import shutil
import subprocess
import tempfile
import threading
import types
import unittest
import urllib.parse
import uuid
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import remote_media


def dns_answer(address):
    family = socket.AF_INET6 if ':' in address else socket.AF_INET
    return family, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', (address, 443)


class FakeResponse:
    def __init__(self, status=200, headers=None, chunks=(b'image',)):
        self.status = status
        self.headers = headers or {'content-type': 'image/png'}
        self.chunks = chunks
        self.closed = False
        self.read_sizes = []

    def stream(self, amt, decode_content):
        self.read_sizes.append(amt)
        for chunk in self.chunks:
            if isinstance(chunk, Exception):
                raise chunk
            yield chunk

    def close(self):
        self.closed = True


class PoolHarness:
    def __init__(self, *responses):
        self.responses = list(responses)
        self.pools = []
        self.requests = []

    def pool(self, **options):
        owner = self
        class Pool:
            closed = False
            def urlopen(self, method, path, **kwargs):
                owner.requests.append((method, path, kwargs))
                value = owner.responses.pop(0)
                if isinstance(value, Exception):
                    raise value
                return value
            def close(self):
                self.closed = True
        pool = Pool()
        self.pools.append((options, pool))
        return pool


class RemoteMediaTests(unittest.TestCase):
    def test_rejects_nonpublic_addresses_and_unsafe_url_forms_before_connecting(self):
        urls = ['http://127.0.0.1/a', 'http://10.0.0.1/a', 'http://172.16.0.1/a',
                'http://192.168.1.1/a', 'http://169.254.169.254/latest/meta-data',
                'http://100.64.0.1/a', 'http://0.0.0.0/a', 'http://224.0.0.1/a',
                'http://[::1]/a', 'http://[fc00::1]/a', 'http://[fe80::1]/a',
                'http://[::ffff:127.0.0.1]/a', 'file:///etc/passwd', 'ftp://public.test/a',
                'http://[64:ff9b::7f00:1]/a', 'http://[2002:7f00:1::]/a',
                'http://user:secret@public.test/a', 'http://public.test\\@127.0.0.1/a',
                'http://public.test/\nprivate', 'http://[fe80::1%25en0]/a']
        with patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=RuntimeError('已发出不安全连接')) as pool:
            for url in urls:
                with self.subTest(url=url), self.assertRaises(remote_media.RemoteMediaError):
                    remote_media.open_remote_media(url)
            pool.assert_not_called()

    def test_all_dns_answers_must_be_public_and_legacy_numeric_hosts_are_checked(self):
        with patch.object(remote_media.socket, 'getaddrinfo', return_value=[dns_answer('93.184.216.34'), dns_answer('127.0.0.1')]), patch.object(remote_media.urllib3, 'HTTPConnectionPool') as pool:
            for url in ['http://mixed.test/a', 'http://2130706433/a', 'http://0177.0.0.1/a']:
                with self.assertRaises(remote_media.RemoteMediaError):
                    remote_media.open_remote_media(url)
            pool.assert_not_called()

    def test_public_download_pins_ip_preserves_host_tls_validation_and_streams(self):
        raw = FakeResponse(chunks=[b'first', b'second'])
        harness = PoolHarness(raw)
        with patch.object(remote_media.socket, 'getaddrinfo', return_value=[dns_answer('93.184.216.34')]) as resolver, patch.object(remote_media.urllib3, 'HTTPSConnectionPool', side_effect=harness.pool):
            result = remote_media.open_remote_media('https://media.test:8443/图.png?token=synthetic', headers={'Range': 'bytes=10-', 'Authorization': 'synthetic', 'Host': '127.0.0.1'})
            self.assertEqual(raw.read_sizes, [], '返回响应头时不得预先读取文件')
            self.assertEqual(list(result.iter_content(1024)), [b'first', b'second'])
            result.close()
        self.assertEqual(resolver.call_count, 1)
        options, pool = harness.pools[0]
        self.assertEqual(options['host'], '93.184.216.34')
        self.assertEqual(options['server_hostname'], 'media.test')
        self.assertEqual(options['assert_hostname'], 'media.test')
        self.assertEqual(options['cert_reqs'], ssl.CERT_REQUIRED)
        method, path, request = harness.requests[0]
        self.assertEqual(method, 'GET')
        self.assertEqual(path, '/%E5%9B%BE.png?token=synthetic')
        self.assertEqual(request['headers']['Host'], 'media.test:8443')
        self.assertEqual(request['headers']['Range'], 'bytes=10-')
        self.assertNotIn('Authorization', request['headers'])
        self.assertFalse(request['redirect'])
        self.assertFalse(request['preload_content'])
        self.assertTrue(pool.closed and raw.closed)

    def test_configured_origins_allow_private_only_for_exact_scheme_host_and_port(self):
        trusted = remote_media.trusted_media_origins(['https://provider.test:9443/v1'], ['127.0.0.1:8188'])
        harness = PoolHarness(FakeResponse(), FakeResponse())
        with patch.object(remote_media.socket, 'getaddrinfo', return_value=[dns_answer('10.0.0.8')]), patch.object(remote_media.urllib3, 'HTTPSConnectionPool', side_effect=harness.pool), patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
            remote_media.open_remote_media('https://provider.test:9443/image.png', trusted_origins=trusted).close()
            remote_media.open_remote_media('http://127.0.0.1:8188/view?filename=a.png', trusted_origins=trusted).close()
            for url in ['http://provider.test:9443/a', 'https://provider.test:9444/a', 'https://other.test:9443/a', 'http://127.0.0.1:8189/a']:
                with self.subTest(url=url), self.assertRaises(remote_media.RemoteMediaError):
                    remote_media.open_remote_media(url, trusted_origins=trusted)
        self.assertEqual(len(harness.requests), 2)

    def test_zero_port_does_not_alias_the_trusted_default_port(self):
        trusted = remote_media.trusted_media_origins(['http://127.0.0.1'])
        harness = PoolHarness(FakeResponse())
        with patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
            with self.assertRaises(remote_media.RemoteMediaError):
                remote_media.open_remote_media('http://127.0.0.1:0/private', trusted_origins=trusted)
        self.assertEqual(harness.requests, [])

    def test_reserved_and_site_local_ipv6_cannot_be_mistaken_for_public_addresses(self):
        for host in ['::127.0.0.1', 'fec0::1', '4000::1']:
            with self.subTest(host=host), patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=RuntimeError('不得尝试连接')) as pool:
                with self.assertRaises(remote_media.RemoteMediaError):
                    remote_media.open_remote_media(f'http://[{host}]/image')
                pool.assert_not_called()

    def test_public_ipv6_and_exact_configured_private_ipv6_remain_usable(self):
        harness = PoolHarness(FakeResponse(), FakeResponse())
        trusted = remote_media.trusted_media_origins(['http://[fec0::1]:8188/v1'])
        with patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
            remote_media.open_remote_media('http://[2606:4700:4700::1111]/image').close()
            remote_media.open_remote_media('http://[fec0::1]:8188/image', trusted_origins=trusted).close()
            with self.assertRaises(remote_media.RemoteMediaError):
                remote_media.open_remote_media('http://[fec0::1]:8189/image', trusted_origins=trusted)
        self.assertEqual([options['host'] for options, _pool in harness.pools], ['2606:4700:4700::1111', 'fec0::1'])

    def test_nat64_with_public_ipv4_keeps_public_media_compatibility(self):
        harness = PoolHarness(FakeResponse())
        with patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
            remote_media.open_remote_media('http://[64:ff9b::5db8:d822]/image').close()
        self.assertEqual(harness.pools[0][0]['host'], '64:ff9b::5db8:d822')

    def test_redirects_revalidate_each_origin_and_close_original_response(self):
        first = FakeResponse(302, {'location': 'http://169.254.169.254/private'})
        harness = PoolHarness(first)
        with patch.object(remote_media.socket, 'getaddrinfo', return_value=[dns_answer('93.184.216.34')]), patch.object(remote_media.urllib3, 'HTTPSConnectionPool', side_effect=harness.pool):
            with self.assertRaises(remote_media.RemoteMediaError):
                remote_media.open_remote_media('https://public.test/image')
        self.assertTrue(first.closed and harness.pools[0][1].closed)
        self.assertEqual(len(harness.requests), 1)

    def test_trusted_origin_redirect_does_not_extend_private_access(self):
        harness = PoolHarness(FakeResponse(302, {'location': 'http://127.0.0.1:54321/private'}))
        trusted = remote_media.trusted_media_origins([], ['127.0.0.1:8188'])
        with patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
            with self.assertRaises(remote_media.RemoteMediaError):
                remote_media.open_remote_media('http://127.0.0.1:8188/view', trusted_origins=trusted)
        self.assertEqual(len(harness.requests), 1)

    def test_safe_relative_redirect_and_range_are_preserved(self):
        harness = PoolHarness(FakeResponse(302, {'location': '/new.png?signature=synthetic'}), FakeResponse(206, {'content-type': 'image/png', 'content-range': 'bytes 1-2/3'}, [b'ab']))
        with patch.object(remote_media.socket, 'getaddrinfo', return_value=[dns_answer('93.184.216.34')]), patch.object(remote_media.urllib3, 'HTTPSConnectionPool', side_effect=harness.pool):
            result = remote_media.open_remote_media('https://public.test/old.png', headers={'Range': 'bytes=1-2'})
            self.assertEqual(result.status_code, 206)
            self.assertEqual(list(result.iter_content()), [b'ab'])
            result.close()
        self.assertEqual(harness.requests[-1][1], '/new.png?signature=synthetic')
        self.assertEqual(harness.requests[-1][2]['headers']['Range'], 'bytes=1-2')

    def test_connection_and_stream_errors_hide_upstream_credentials(self):
        secret = 'https://secret-user:secret-password@internal.invalid/private?key=private-key'
        harness = PoolHarness(RuntimeError(secret))
        with patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
            with self.assertRaises(remote_media.RemoteMediaError) as caught:
                remote_media.open_remote_media('http://93.184.216.34/a')
        self.assertNotIn('secret', str(caught.exception))
        self.assertTrue(harness.pools[0][1].closed)

    def test_temp_import_is_streamed_and_partial_file_removed_after_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            for chunks, success in [([b'first', b'second'], True), ([b'first', RuntimeError('private-key')], False)]:
                raw = FakeResponse(chunks=chunks)
                harness = PoolHarness(raw)
                with patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
                    if success:
                        path, content_type, head = remote_media.download_remote_media_to_temp('http://93.184.216.34/a', directory)
                        self.assertEqual(Path(path).read_bytes(), b'firstsecond')
                        self.assertEqual(head, b'firstsecond')
                        self.assertEqual(content_type, 'image/png')
                        os.remove(path)
                    else:
                        with self.assertRaises(remote_media.RemoteMediaError):
                            remote_media.download_remote_media_to_temp('http://93.184.216.34/a', directory)
                        self.assertEqual(os.listdir(directory), [])
                self.assertTrue(raw.closed and harness.pools[0][1].closed)

    def test_cancelled_import_stops_stream_and_removes_temporary_file(self):
        cancelled = threading.Event()
        attempted_chunks = []
        class CancelResponse(FakeResponse):
            def stream(self, amt, decode_content):
                attempted_chunks.append(1)
                yield b'first'
                cancelled.set()
                attempted_chunks.append(2)
                yield b'second'
                attempted_chunks.append(3)
                raise AssertionError('取消后不得继续下载后续块')
        raw = CancelResponse()
        harness = PoolHarness(raw)
        with tempfile.TemporaryDirectory() as directory, patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
            with self.assertRaises(remote_media.RemoteMediaError):
                remote_media.download_remote_media_to_temp('http://93.184.216.34/a', directory, cancel_event=cancelled)
            self.assertEqual(os.listdir(directory), [])
            self.assertEqual(attempted_chunks, [1, 2])
        self.assertTrue(raw.closed and harness.pools[0][1].closed)

    @unittest.skipUnless(shutil.which('openssl'), '本机未安装生成合成 TLS 证书所需的 openssl')
    def test_real_local_tls_keeps_sni_validates_certificate_and_never_resolves_hostname_twice(self):
        with tempfile.TemporaryDirectory() as directory:
            cert = Path(directory) / 'cert.pem'
            key = Path(directory) / 'key.pem'
            config = Path(directory) / 'openssl.cnf'
            config.write_text('[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=media.synthetic.test\n[ext]\nsubjectAltName=DNS:media.synthetic.test\nbasicConstraints=critical,CA:TRUE\n')
            subprocess.run([shutil.which('openssl'), 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', str(key), '-out', str(cert), '-config', str(config)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            seen_hosts, seen_sni, lookups = [], [], []
            class Handler(BaseHTTPRequestHandler):
                def do_GET(self):
                    seen_hosts.append(self.headers.get('Host'))
                    self.send_response(206)
                    self.send_header('Content-Type', 'image/png')
                    self.send_header('Content-Length', '5')
                    self.send_header('Content-Range', 'bytes 0-4/5')
                    self.end_headers()
                    self.wfile.write(b'image')
                def log_message(self, *args): pass
            class Server(ThreadingHTTPServer):
                def handle_error(self, request, address):
                    # 错误证书名用例会主动断开 TLS 连接，无需输出预期的连接重置堆栈。
                    pass
            server = Server(('127.0.0.1', 0), Handler)
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(cert, key)
            context.set_servername_callback(lambda _socket, name, _context: seen_sni.append(name))
            server.socket = context.wrap_socket(server.socket, server_side=True)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            port = server.server_address[1]
            real_resolver = socket.getaddrinfo
            def resolver(host, target_port, *args, **kwargs):
                lookups.append(host)
                if host in {'media.synthetic.test', 'wrong.synthetic.test'}:
                    if lookups.count(host) > 1:
                        raise AssertionError('原域名被二次解析，存在 DNS 重绑定窗口')
                    return real_resolver('127.0.0.1', target_port, *args, **kwargs)
                return real_resolver(host, target_port, *args, **kwargs)
            origins = remote_media.trusted_media_origins([f'https://media.synthetic.test:{port}', f'https://wrong.synthetic.test:{port}'])
            try:
                with patch.object(remote_media.socket, 'getaddrinfo', side_effect=resolver), patch.object(remote_media.requests.certs, 'where', return_value=str(cert)):
                    result = remote_media.open_remote_media(f'https://media.synthetic.test:{port}/image', trusted_origins=origins, connect_timeout=2, read_timeout=2)
                    self.assertEqual(result.status_code, 206)
                    self.assertEqual(b''.join(result.iter_content(2)), b'image')
                    result.close()
                    with self.assertRaises(remote_media.RemoteMediaError):
                        remote_media.open_remote_media(f'https://wrong.synthetic.test:{port}/image', trusted_origins=origins, connect_timeout=2, read_timeout=2)
                self.assertEqual(seen_hosts, [f'media.synthetic.test:{port}'])
                self.assertIn('media.synthetic.test', seen_sni)
                self.assertIn('wrong.synthetic.test', seen_sni)
                self.assertEqual(lookups.count('media.synthetic.test'), 1)
                self.assertEqual(lookups.count('wrong.synthetic.test'), 1)
                self.assertIn('127.0.0.1', lookups, '连接阶段只能使用已验证的数字 IP')
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)


class RemoteRouteBaselineTests(unittest.TestCase):
    def test_download_private_origin_is_rejected_before_network(self):
        source = ast.parse((Path(__file__).resolve().parents[1] / 'main.py').read_text())
        node = next(node for node in source.body if isinstance(node, ast.FunctionDef) and node.name == 'download_output')
        node.decorator_list = []
        calls = []
        class HTTPException(Exception):
            def __init__(self, status_code, detail):
                self.status_code, self.detail = status_code, detail
        def unsafe_get(*args, **kwargs):
            calls.append(args)
            raise RuntimeError('网络边界被绕过')
        env = dict(Request=object, HTTPException=HTTPException, log_event=lambda *args, **kwargs: None,
                   rewrite_runninghub_file_url=lambda value: value, output_file_from_url=lambda value: None,
                   local_media_file_by_basename=lambda value: None, filename_from_media_url=lambda value, fallback: fallback,
                   requests=types.SimpleNamespace(get=unsafe_get, RequestException=RuntimeError),
                   urllib=__import__('urllib'), remote_media_trusted_origins=lambda: set())
        try:
            import remote_media
        except ImportError:
            pass
        else:
            env.update(open_remote_media=remote_media.open_remote_media, RemoteMediaError=remote_media.RemoteMediaError)
        exec(compile(ast.Module(body=[node], type_ignores=[]), 'main.py', 'exec'), env)
        with self.assertRaises(HTTPException):
            env['download_output'](types.SimpleNamespace(headers={}), 'http://127.0.0.1:54321/private')
        self.assertEqual(calls, [], '不可信私网地址必须在发出请求前被拒绝')

    def test_url_import_rejects_private_before_network_or_file_publication(self):
        source = ast.parse((Path(__file__).resolve().parents[1] / 'main.py').read_text())
        node = next(node for node in source.body if isinstance(node, ast.AsyncFunctionDef) and node.name == 'import_local_assets_from_urls')
        node.decorator_list = []
        calls = []
        class Client:
            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass
            async def get(self, url):
                calls.append(url)
                raise RuntimeError('private-key 不应泄露')
        class HTTPException(Exception):
            def __init__(self, status_code, detail): self.status_code, self.detail = status_code, detail
        with tempfile.TemporaryDirectory() as directory:
            env = dict(LocalAssetUrlImportRequest=object, _local_upload_safe_folder=lambda folder: ('', directory),
                       os=os, httpx=types.SimpleNamespace(AsyncClient=lambda **kw: Client(), Timeout=lambda **kw: None),
                       HTTPException=HTTPException, RemoteMediaError=remote_media.RemoteMediaError,
                       remote_media_trusted_origins=lambda: frozenset(), download_remote_media_to_temp=remote_media.download_remote_media_to_temp,
                       asyncio=asyncio, Event=threading.Event)
            exec(compile(ast.Module(body=[node], type_ignores=[]), 'main.py', 'exec'), env)
            payload = types.SimpleNamespace(folder='', items=[types.SimpleNamespace(url='http://127.0.0.1:54321/private', data='')])
            result = asyncio.run(env['import_local_assets_from_urls'](payload))
            self.assertEqual(result['count'], 0)
            self.assertEqual(calls, [], '私网 URL 导入不得先发送网络请求')
            self.assertNotIn('private-key', result['items'][0]['error'])
            self.assertEqual(os.listdir(directory), [])

    def test_url_import_preserves_remote_and_inline_image_bytes_and_existing_naming(self):
        source = ast.parse((Path(__file__).resolve().parents[1] / 'main.py').read_text())
        names = {'import_local_assets_from_urls', '_local_upload_kind_ext', '_sniff_image_ext_bytes'}
        nodes = [node for node in source.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names]
        for node in nodes:
            node.decorator_list = []
        class HTTPException(Exception):
            def __init__(self, status_code, detail): self.status_code, self.detail = status_code, detail
        image = b'\x89PNG\r\n\x1a\n' + b'synthetic-image' * 40
        response = FakeResponse(headers={'content-type': 'image/png'}, chunks=[image[:23], image[23:]])
        harness = PoolHarness(response)
        with tempfile.TemporaryDirectory() as directory:
            env = dict(LocalAssetUrlImportRequest=object, _local_upload_safe_folder=lambda folder: ('', directory),
                       os=os, re=re, urllib=urllib, uuid=uuid, base64=base64, HTTPException=HTTPException,
                       RemoteMediaError=remote_media.RemoteMediaError, remote_media_trusted_origins=lambda: frozenset(),
                       download_remote_media_to_temp=remote_media.download_remote_media_to_temp, asyncio=asyncio, Event=threading.Event,
                       _local_upload_item=lambda name: {'name': name, 'url': '/assets/local/' + name})
            exec(compile(ast.Module(body=nodes, type_ignores=[]), 'main.py', 'exec'), env)
            payload = types.SimpleNamespace(folder='', classify=False, items=[
                types.SimpleNamespace(url='http://93.184.216.34/photo.jpg', data='', name='remote.png'),
                types.SimpleNamespace(url='https://source.invalid/inline.png', data='data:image/png;base64,' + base64.b64encode(image).decode(), content_type='', name='inline.png'),
            ])
            with patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
                result = asyncio.run(env['import_local_assets_from_urls'](payload))
            self.assertEqual(result['count'], 2)
            self.assertEqual(len(harness.requests), 1, '内联 base64 不应触发远端请求')
            for item in result['items']:
                self.assertTrue(item['ok'], item['error'])
                self.assertEqual(Path(directory, item['file']).read_bytes(), image)
                self.assertTrue(item['file'].endswith('.png'))
                self.assertFalse(item['file'].endswith('.png.png'))
            self.assertEqual(len(os.listdir(directory)), 2, '完整下载后不得遗留临时文件')


if __name__ == '__main__':
    unittest.main()

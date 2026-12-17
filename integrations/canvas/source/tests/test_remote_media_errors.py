"""下载失败保留可诊断类别，同时不泄露地址签名或改变流式下载边界。"""
import socket
import tempfile
import traceback
import unittest
from pathlib import Path
from unittest.mock import patch

import remote_media
from test_remote_media import FakeResponse, PoolHarness


SECRET = 'https://signed.example/image?token=PRIVATE_SIGNATURE'


class RemoteMediaErrorTests(unittest.TestCase):
    def assert_safe_error(self, error, reason, upstream_status=None):
        self.assertEqual(getattr(error, 'reason', None), reason)
        self.assertEqual(getattr(error, 'upstream_status', None), upstream_status)
        rendered = ''.join(traceback.format_exception(error))
        self.assertNotIn('PRIVATE_SIGNATURE', rendered)
        self.assertNotIn('signed.example', rendered)

    def test_error_metadata_is_controlled_and_old_positional_call_remains_valid(self):
        legacy = remote_media.RemoteMediaError('原有中文提示', 400)
        self.assertEqual(legacy.status_code, 400)
        self.assertEqual(str(legacy), '原有中文提示')
        self.assertEqual(getattr(legacy, 'reason', None), 'download_failed')
        for status in ['503', True, 99, 600]:
            with self.subTest(status=status):
                error = remote_media.RemoteMediaError(reason=SECRET, upstream_status=status)
                self.assert_safe_error(error, 'download_failed')

    def test_dns_failure_is_distinct_and_does_not_connect(self):
        with patch.object(remote_media.socket, 'getaddrinfo', side_effect=socket.gaierror(SECRET)), patch.object(remote_media.urllib3, 'HTTPSConnectionPool') as pool:
            with self.assertRaises(remote_media.RemoteMediaError) as caught:
                remote_media.open_remote_media(SECRET)
        self.assert_safe_error(caught.exception, 'dns_error')
        pool.assert_not_called()

    def test_connection_errors_are_classified_without_retrying_or_leaking_signatures(self):
        errors = remote_media.urllib3.exceptions
        cases = [
            (errors.ConnectTimeoutError(SECRET), 'connect_timeout'),
            (errors.ReadTimeoutError(None, SECRET, SECRET), 'read_timeout'),
            (errors.NewConnectionError(None, SECRET), 'connection_error'),
            (errors.SSLError(SECRET), 'tls_error'),
            (errors.MaxRetryError(None, SECRET, errors.ConnectTimeoutError(SECRET)), 'connect_timeout'),
            (RuntimeError(SECRET), 'connection_error'),
        ]
        for cause, reason in cases:
            with self.subTest(reason=reason, cause=type(cause).__name__):
                harness = PoolHarness(cause)
                with patch.object(remote_media.urllib3, 'HTTPSConnectionPool', side_effect=harness.pool):
                    with self.assertRaises(remote_media.RemoteMediaError) as caught:
                        remote_media.open_remote_media('https://93.184.216.34/image?token=PRIVATE_SIGNATURE')
                self.assert_safe_error(caught.exception, reason)
                self.assertEqual(len(harness.requests), 1)
                self.assertTrue(harness.pools[0][1].closed)
                self.assertFalse(harness.requests[0][2]['retries'])

    def test_non_success_http_preserves_only_status_and_closes_response(self):
        for status in [403, 404, 429, 503]:
            with self.subTest(status=status):
                raw = FakeResponse(status, {'x-private': SECRET})
                harness = PoolHarness(raw)
                with patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
                    with self.assertRaises(remote_media.RemoteMediaError) as caught:
                        remote_media.open_remote_media('http://93.184.216.34/image')
                self.assert_safe_error(caught.exception, 'upstream_http_error', status)
                self.assertTrue(raw.closed and harness.pools[0][1].closed)
                self.assertEqual(len(harness.requests), 1)

    def test_invalid_redirect_is_classified_without_requesting_next_target(self):
        for location in [None, 'http://[invalid', SECRET]:
            with self.subTest(location=location):
                raw = FakeResponse(302, {'location': location} if location else {})
                harness = PoolHarness(raw)
                with patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
                    with self.assertRaises(remote_media.RemoteMediaError) as caught:
                        remote_media.open_remote_media('http://93.184.216.34/image', max_redirects=0 if location == SECRET else 5)
                self.assert_safe_error(caught.exception, 'redirect_error', 302)
                self.assertEqual(len(harness.requests), 1)
                self.assertTrue(raw.closed and harness.pools[0][1].closed)

    def test_stream_failures_preserve_received_bytes_and_distinguish_timeout(self):
        errors = remote_media.urllib3.exceptions
        for cause, reason in [(errors.ReadTimeoutError(None, SECRET, SECRET), 'read_timeout'), (errors.ProtocolError(SECRET), 'stream_interrupted')]:
            with self.subTest(reason=reason):
                raw = FakeResponse(206, chunks=[b'first', cause])
                harness = PoolHarness(raw)
                with patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
                    response = remote_media.open_remote_media('http://93.184.216.34/image', headers={'Range': 'bytes=10-'})
                    stream = response.iter_content(chunk_size=4096)
                    self.assertEqual(next(stream), b'first')
                    with self.assertRaises(remote_media.RemoteMediaError) as caught:
                        next(stream)
                    response.close()
                self.assert_safe_error(caught.exception, reason, 206)
                self.assertEqual(raw.read_sizes, [4096])
                self.assertEqual(harness.requests[0][2]['headers']['Range'], 'bytes=10-')
                self.assertTrue(raw.closed and harness.pools[0][1].closed)

    def test_temp_download_preserves_failure_metadata_and_removes_partial_file(self):
        raw = FakeResponse(chunks=[b'first', remote_media.urllib3.exceptions.ReadTimeoutError(None, SECRET, SECRET)])
        harness = PoolHarness(raw)
        with tempfile.TemporaryDirectory() as directory, patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
            with self.assertRaises(remote_media.RemoteMediaError) as caught:
                remote_media.download_remote_media_to_temp('http://93.184.216.34/image', directory)
            self.assertEqual(list(Path(directory).iterdir()), [])
        self.assert_safe_error(caught.exception, 'read_timeout', 200)
        self.assertTrue(raw.closed and harness.pools[0][1].closed)

    def test_redirect_still_rejects_private_ip_before_opening_second_connection(self):
        raw = FakeResponse(302, {'location': 'http://127.0.0.1/private?token=PRIVATE_SIGNATURE'})
        harness = PoolHarness(raw)
        with patch.object(remote_media.urllib3, 'HTTPConnectionPool', side_effect=harness.pool):
            with self.assertRaises(remote_media.RemoteMediaError) as caught:
                remote_media.open_remote_media('http://93.184.216.34/image')
        self.assert_safe_error(caught.exception, 'address_blocked')
        self.assertEqual(len(harness.requests), 1)


if __name__ == '__main__':
    unittest.main()

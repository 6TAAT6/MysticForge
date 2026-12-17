"""使用合成上游验证安全重试，不访问网络或提交真实生成。"""
import asyncio
from datetime import datetime, timezone
from email.utils import format_datetime
import io
import json
import unittest
from unittest.mock import patch

import upstream_retry


class Response:
    def __init__(self, status=200, payload=None, headers=None, content=None):
        self.status_code = status
        self.content = content if content is not None else json.dumps(payload or {}).encode()
        self.headers = headers or {}
        self.closed = False

    async def aclose(self):
        self.closed = True


def rejected(headers=None):
    return Response(429, {'error': {'code': 'gateway_concurrency_limit',
                                   'type': 'rate_limit_error'}}, headers)


class ConnectError(Exception):
    pass


class ConnectTimeout(Exception):
    pass


class PoolTimeout(Exception):
    pass


class ReadTimeout(Exception):
    pass


class Upstream:
    """区分上游拒绝与已经受理但回包丢失，防止重复计费回归。"""
    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.calls = 0
        self.accepted = 0

    async def send(self):
        outcome = self.outcomes[self.calls]
        self.calls += 1
        if isinstance(outcome, ReadTimeout) or getattr(outcome, 'status_code', 0) == 200:
            self.accepted += 1
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


class SafeRetryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.waits = []
        self.logs = []

        async def record_sleep(delay):
            self.waits.append(delay)
        self.sleep_patch = patch.object(upstream_retry.asyncio, 'sleep', record_sleep)
        self.sleep_patch.start()
        self.addCleanup(self.sleep_patch.stop)
        self.jitter_patch = patch.object(upstream_retry.random, 'uniform', return_value=0)
        self.jitter_patch.start()
        self.addCleanup(self.jitter_patch.stop)

    async def run_request(self, send, **kwargs):
        return await upstream_retry.request_with_safe_retries(
            send, log=lambda event, **fields: self.logs.append((event, fields)), **kwargs)

    async def test_three_explicit_rejections_then_success_create_only_one_generation(self):
        failures = [rejected(), rejected(), rejected()]
        success = Response(200, {'data': [{'url': 'synthetic-image'}]})
        upstream = Upstream([*failures, success])
        result = await self.run_request(upstream.send)
        self.assertIs(result, success)
        self.assertEqual((upstream.calls, upstream.accepted), (4, 1))
        self.assertEqual(self.waits, [5, 15, 30])
        self.assertTrue(all(response.closed for response in failures))
        self.assertFalse(success.closed)
        self.assertEqual([fields['attempt'] for _, fields in self.logs], [2, 3, 4])

    async def test_four_rejections_return_last_without_fifth_submission(self):
        responses = [rejected() for _ in range(5)]
        upstream = Upstream(responses)
        self.assertIs(await self.run_request(upstream.send), responses[3])
        self.assertEqual((upstream.calls, upstream.accepted), (4, 0))
        self.assertFalse(responses[3].closed)

    async def test_uncertain_read_timeout_is_never_resubmitted(self):
        error = ReadTimeout('已受理，但回包中断')
        upstream = Upstream([error, Response()])
        with self.assertRaises(ReadTimeout) as caught:
            await self.run_request(upstream.send, connect_retry_exceptions=(ConnectError,))
        self.assertIs(caught.exception, error)
        self.assertEqual((upstream.calls, upstream.accepted), (1, 1))
        self.assertEqual(self.waits, [])

    async def test_quota_auth_invalid_model_generic_429_and_5xx_are_not_retried(self):
        for status, code in [(429, 'insufficient_quota'), (429, 'rate_limit_exceeded'),
                             (401, 'gateway_concurrency_limit'), (400, 'invalid_model'),
                             (500, 'gateway_concurrency_limit'), (502, ''), (503, '')]:
            with self.subTest(status=status, code=code):
                response = Response(status, {'error': {'code': code}})
                upstream = Upstream([response, Response()])
                self.assertIs(await self.run_request(upstream.send), response)
                self.assertEqual(upstream.calls, 1)
                self.assertFalse(response.closed)
        self.assertEqual(self.waits, [])

    async def test_invalid_or_large_error_bodies_are_not_parsed_as_rejection(self):
        bodies = [b'not-json', b'[]', b'{"error":"gateway_concurrency_limit"}',
                  b'{"code":"gateway_concurrency_limit"}',
                  b'{"error":{"code":"gateway_concurrency_limit_extra"}}',
                  b'[' * 10000,
                  rejected().content + b' ' * (64 * 1024)]
        for body in bodies:
            with self.subTest(body_length=len(body)):
                response = Response(429, content=body)
                upstream = Upstream([response, Response()])
                self.assertIs(await self.run_request(upstream.send), response)
                self.assertEqual(upstream.calls, 1)

    async def test_injected_preconnect_errors_retry_and_preserve_last_exception(self):
        for cls, reason in [(ConnectError, 'connect_error'),
                            (ConnectTimeout, 'connect_timeout'), (PoolTimeout, 'pool_timeout')]:
            with self.subTest(kind=cls.__name__):
                self.logs.clear()
                errors = [cls('凭据与URL不能进入日志') for _ in range(4)]
                upstream = Upstream(errors)
                with self.assertRaises(cls) as caught:
                    await self.run_request(upstream.send, connect_retry_exceptions=(cls,))
                self.assertIs(caught.exception, errors[3])
                self.assertEqual((upstream.calls, upstream.accepted), (4, 0))
                self.assertEqual(self.logs[0][1]['reason'], reason)

    async def test_same_exception_name_without_injected_type_is_not_retried(self):
        ForeignConnectError = type('ConnectError', (Exception,), {})
        upstream = Upstream([ForeignConnectError('同名异常'), Response()])
        with self.assertRaises(ForeignConnectError):
            await self.run_request(upstream.send, connect_retry_exceptions=(ConnectError,))
        self.assertEqual(upstream.calls, 1)

    async def test_retry_after_seconds_and_http_date_are_respected(self):
        for value, expected in [('0', 5), ('2', 5), ('60', 60),
                                ('Wed, 09 Sep 2026 10:00:22 GMT', 22)]:
            with self.subTest(value=value):
                self.waits.clear()
                upstream = Upstream([rejected({'Retry-After': value}), Response()])
                with patch.object(upstream_retry.time, 'time', return_value=1788948000):
                    await self.run_request(upstream.send)
                self.assertEqual(self.waits, [expected])

    async def test_retry_after_longer_than_budget_never_retries_early(self):
        values = ['61', '999999999999999999999999', '9' * 129,
                  'Wed, 09 Sep 2026 10:01:01 GMT']
        for value in values:
            with self.subTest(value=value):
                response = rejected({'Retry-After': value})
                upstream = Upstream([response, Response()])
                with patch.object(upstream_retry.time, 'time', return_value=1788948000):
                    self.assertIs(await self.run_request(upstream.send), response)
                self.assertEqual(upstream.calls, 1)
                self.assertFalse(response.closed)
        self.assertEqual(self.waits, [])

    async def test_invalid_retry_after_uses_default_backoff(self):
        for value in ['invalid', '-1', '1.5', 'NaN', '']:
            with self.subTest(value=value):
                self.waits.clear()
                await self.run_request(Upstream([rejected({'Retry-After': value}), Response()]).send)
                self.assertEqual(self.waits, [5])

    async def test_past_retry_after_date_preserves_local_backoff(self):
        old_date = format_datetime(datetime(2020, 1, 1, tzinfo=timezone.utc), usegmt=True)
        await self.run_request(Upstream([rejected({'Retry-After': old_date}), Response()]).send)
        self.assertEqual(self.waits, [5])

    async def test_jitter_adds_wait_and_never_breaks_maximum(self):
        with patch.object(upstream_retry.random, 'uniform', return_value=0.25):
            await self.run_request(Upstream([rejected(), Response()]).send)
            await self.run_request(Upstream([rejected({'Retry-After': '60'}), Response()]).send)
        self.assertEqual(self.waits, [5.25, 60])

    async def test_each_send_can_rebuild_complete_multipart_content(self):
        upstream = Upstream([rejected(), Response()])
        sent_bytes = []
        original_image = b'\x89PNG\r\n\x1a\n' + b'original-image-pixels' * 40

        async def send():
            with io.BytesIO(original_image) as upload:
                sent_bytes.append(upload.read())
                return await upstream.send()

        await self.run_request(send)
        self.assertEqual(sent_bytes, [original_image, original_image])
        self.assertEqual(upstream.accepted, 1)

    async def test_cancelling_during_backoff_stops_before_next_submission(self):
        entered = asyncio.Event()
        never = asyncio.Event()

        async def blocked_sleep(delay):
            entered.set()
            await never.wait()

        first = rejected()
        upstream = Upstream([first, Response()])
        with patch.object(upstream_retry.asyncio, 'sleep', blocked_sleep):
            task = asyncio.create_task(self.run_request(upstream.send))
            await asyncio.wait_for(entered.wait(), 0.2)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertEqual(upstream.calls, 1)
        self.assertTrue(first.closed)

    async def test_retry_log_contains_only_safe_classification_and_counters(self):
        response = Response(429, {'error': {'code': 'gateway_concurrency_limit',
                                           'message': 'Bearer sk-secret https://private/?key=x'}})
        await self.run_request(Upstream([response, Response()]).send)
        event, fields = self.logs[0]
        self.assertEqual(event, 'upstream.retry')
        self.assertEqual(fields, {'level': 'WARNING', 'method': 'POST',
                                 'reason': 'concurrency_limit', 'attempt': 2,
                                 'wait_ms': 5000, 'status': 429})

    async def test_nested_retry_wrappers_do_not_multiply_attempts(self):
        upstream = Upstream([rejected() for _ in range(17)])

        async def nested_send():
            return await self.run_request(upstream.send)

        await self.run_request(nested_send)
        self.assertEqual(upstream.calls, 4)

    async def test_concurrent_requests_keep_separate_retry_budgets(self):
        first = Upstream([rejected(), rejected(), Response()])
        second = Upstream([rejected(), Response()])
        await asyncio.gather(self.run_request(first.send), self.run_request(second.send))
        self.assertEqual((first.calls, second.calls), (3, 2))
        self.assertEqual((first.accepted, second.accepted), (1, 1))

    async def test_excessive_custom_delays_cannot_allow_more_than_three_retries(self):
        upstream = Upstream([rejected() for _ in range(10)])
        await self.run_request(upstream.send, retry_delays=(0, 0, 0, 0, 0, 0))
        self.assertEqual(upstream.calls, 4)

    async def test_invalid_delay_is_rejected_before_any_submission(self):
        for delay in [-1, float('inf'), float('nan'), 61]:
            with self.subTest(delay=delay):
                upstream = Upstream([Response()])
                with self.assertRaises(ValueError):
                    await self.run_request(upstream.send, retry_delays=(delay,))
                self.assertEqual(upstream.calls, 0)

    async def test_retry_context_is_reset_after_uncertain_failure(self):
        with self.assertRaises(ReadTimeout):
            await self.run_request(Upstream([ReadTimeout('已受理')]).send)
        recovery = Upstream([rejected(), Response()])
        await self.run_request(recovery.send)
        self.assertEqual((recovery.calls, recovery.accepted), (2, 1))

    async def test_unread_stream_is_returned_without_consuming_or_retrying(self):
        class UnreadResponse(Response):
            def __init__(self):
                self.status_code = 429
                self.closed = False
                self.headers = {}

            @property
            def content(self):
                raise RuntimeError('响应未缓冲')

        response = UnreadResponse()
        upstream = Upstream([response, Response()])
        self.assertIs(await self.run_request(upstream.send), response)
        self.assertEqual(upstream.calls, 1)
        self.assertFalse(response.closed)


if __name__ == '__main__':
    unittest.main()

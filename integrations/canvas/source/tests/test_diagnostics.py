"""诊断日志的真实文件、并发隔离与故障降级回归。"""
import asyncio
import contextlib
from datetime import datetime, timedelta, timezone
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import tempfile
import threading
import time
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('canvas_diagnostics_test', ROOT / 'diagnostics.py')


class DiagnosticsTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue((ROOT / 'diagnostics.py').exists(), '诊断模块尚未实现')
        self.d = importlib.util.module_from_spec(SPEC)
        SPEC.loader.exec_module(self.d)
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self.tmp.name) / 'logs'

    def tearDown(self):
        if hasattr(self, 'd'):
            self.d.shutdown_diagnostics()
        if hasattr(self, 'tmp'):
            self.tmp.cleanup()

    def start(self, **options):
        self.d.configure_diagnostics(self.folder, **options)

    def finish(self):
        self.d.shutdown_diagnostics()
        return self.d.query_events(self.folder, limit=500)

    def test_sensitive_input_and_exception_message_never_reach_disk(self):
        self.start()
        try:
            raise OSError(5, 'Bearer SUPER_SECRET_TOKEN https://evil.invalid/?api_key=secret')
        except OSError as error:
            self.d.log_event('request.failed', level='ERROR', error=error,
                request_id='req-123', method='POST', route='/api/canvases/{canvas_id}',
                model='gpt-image-2.5-sunburst', prompt='秘密提示词', api_key='secret',
                url='https://evil.invalid/?api_key=secret', body={'password': 'secret'},
                canvas_id='Bearer SUPER_SECRET_TOKEN', upstream_host='evil.invalid/?key=secret')
        rows = self.finish()
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row['request_id'], 'req-123')
        self.assertEqual(row['model'], 'gpt-image-2.5-sunburst')
        self.assertEqual(row['error']['class'], 'OSError')
        self.assertEqual(row['error']['errno'], 5)
        self.assertEqual(set(row['error']['frames'][0]), {'file', 'line', 'function'})
        raw = (self.folder / 'events.jsonl').read_text()
        for secret in ('SUPER_SECRET_TOKEN', '秘密提示词', 'secret', 'Bearer', 'evil.invalid'):
            self.assertNotIn(secret, raw)
        for field in ('prompt', 'api_key', 'url', 'body', 'canvas_id', 'upstream_host'):
            self.assertNotIn(field, row)

    def test_context_is_captured_before_background_write_and_isolated_between_tasks(self):
        self.start()
        async def task(number):
            with self.d.diagnostic_context(request_id=f'req-{number}', user_id=f'user-{number}'):
                await asyncio.sleep(0)
                with self.d.diagnostic_context(canvas_id=f'canvas-{number}'):
                    self.d.log_event('canvas.saved', node_count=number)
                self.assertNotIn('canvas_id', self.d.current_diagnostic_context())
        async def run():
            await asyncio.gather(*(task(i) for i in range(30)))
        asyncio.run(run())
        rows = self.finish()
        self.assertEqual(len(rows), 30)
        for row in rows:
            number = row['node_count']
            self.assertEqual((row['request_id'], row['user_id'], row['canvas_id']),
                             (f'req-{number}', f'user-{number}', f'canvas-{number}'))
        self.assertEqual(self.d.current_diagnostic_context(), {})

    def test_real_rotation_preserves_newest_and_private_permissions(self):
        self.start(max_bytes=700, backup_count=2)
        for number in range(30):
            self.d.log_event('canvas.saved', node_count=number, request_id=f'req-{number}')
        rows = self.finish()
        self.assertEqual(rows[0]['node_count'], 29)
        self.assertGreater(len(rows), 1)
        self.assertLess(len(rows), 30)
        self.assertLessEqual(len(list(self.folder.iterdir())), 3)
        self.assertEqual(stat.S_IMODE(self.folder.stat().st_mode), 0o700)
        for path in self.folder.iterdir():
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertLessEqual(path.stat().st_size, 700)

    def test_filters_newest_first_and_invalid_query_rejected(self):
        self.start()
        for number in range(4):
            self.d.log_event('canvas.saved', level='ERROR' if number % 2 else 'INFO',
                request_id='req-shared', canvas_id=f'canvas-{number % 2}',
                node_count=number, status=500 if number % 2 else 200)
        self.finish()
        rows = self.d.query_events(self.folder, canvas_id='canvas-1', level='ERROR',
                                   status=500, limit=1)
        self.assertEqual([r['node_count'] for r in rows], [3])
        now = datetime.now(timezone.utc)
        self.assertEqual(self.d.query_events(self.folder, since=(now + timedelta(seconds=1)).isoformat()), [])
        self.assertEqual(len(self.d.query_events(self.folder, until=now.isoformat())), 4)
        for options in ({'limit': 501}, {'limit': 0}, {'limit': True}, {'since': 'yesterday'},
                        {'canvas_id': '../secrets'}, {'prompt': 'x'}, {'level': 'INVALID'}):
            with self.assertRaises(ValueError, msg=str(options)):
                self.d.query_events(self.folder, **options)

    def test_symlink_file_is_never_followed_for_writing_or_query(self):
        self.folder.mkdir()
        target = Path(self.tmp.name) / 'private.txt'
        target.write_text('秘密内容')
        (self.folder / 'events.jsonl').symlink_to(target)
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            self.start()
            self.d.log_event('request.failed', request_id='req-symlink')
            self.d.shutdown_diagnostics()
        self.assertEqual(target.read_text(), '秘密内容')
        self.assertEqual(self.d.query_events(self.folder), [])
        self.assertGreater(self.d.diagnostics_status()['write_failures'], 0)
        self.assertNotIn('秘密内容', stderr.getvalue())

    def test_symlink_directory_is_rejected_without_touching_target(self):
        target = Path(self.tmp.name) / 'target'
        target.mkdir(mode=0o755)
        self.folder.symlink_to(target, target_is_directory=True)
        with contextlib.redirect_stderr(io.StringIO()):
            self.start()
            self.d.log_event('request.completed')
            self.d.shutdown_diagnostics()
        self.assertEqual(list(target.iterdir()), [])
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o755)
        self.assertEqual(self.d.query_events(self.folder), [])

    def test_writer_failure_falls_back_to_safe_json_and_business_call_returns(self):
        self.start()
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), mock.patch.object(self.d._Writer, '_write_line', side_effect=OSError(28, 'SECRET PATH')):
            self.d.log_event('request.failed', error=ValueError('SECRET REQUEST'), request_id='req-failed')
            self.d.shutdown_diagnostics()
        status = self.d.diagnostics_status()
        self.assertEqual(status['write_failures'], 1)
        self.assertIn('req-failed', stderr.getvalue())
        self.assertNotIn('SECRET', stderr.getvalue())
        self.assertEqual(json.loads(stderr.getvalue())['event'], 'request.failed')

    def test_full_queue_drops_without_blocking_and_counts_loss(self):
        self.start(queue_size=1)
        entered, release = threading.Event(), threading.Event()
        original = self.d._Writer._write_line
        def stalled(writer, line):
            entered.set()
            release.wait(2)
            return original(writer, line)
        with mock.patch.object(self.d._Writer, '_write_line', stalled):
            self.d.log_event('request.completed', request_id='req-first')
            self.assertTrue(entered.wait(1))
            self.d.log_event('request.completed', request_id='req-second')
            start = time.monotonic()
            self.d.log_event('request.completed', request_id='req-dropped')
            self.assertLess(time.monotonic() - start, 0.1)
            self.assertEqual(self.d.diagnostics_status()['dropped_events'], 1)
            release.set()
            rows = self.finish()
        self.assertEqual({r['request_id'] for r in rows}, {'req-first', 'req-second'})

    def test_expired_rotations_are_removed_and_partial_line_is_ignored(self):
        self.folder.mkdir()
        old = self.folder / 'events.jsonl.1'
        old.write_text('{"event":"expired"}\n')
        timestamp = time.time() - 15 * 24 * 60 * 60
        os.utime(old, (timestamp, timestamp))
        self.start()
        self.d.log_event('canvas.saved', request_id='req-live')
        rows = self.finish()
        self.assertEqual([r['request_id'] for r in rows], ['req-live'])
        self.assertFalse(old.exists())
        with (self.folder / 'events.jsonl').open('a') as handle:
            handle.write('{"broken":')
        self.assertEqual(len(self.d.query_events(self.folder)), 1)

    def test_environment_directory_and_explicit_override_are_consistent(self):
        fallback = Path(self.tmp.name) / 'fallback'
        with mock.patch.dict(os.environ, {'JUBAO_LOG_DIR': str(self.folder)}), mock.patch.object(self.d, '_DEFAULT_DIR', fallback):
            self.d.configure_diagnostics()
            self.assertEqual(self.d.diagnostics_status()['log_dir'], str(self.folder))
            self.d.log_event('request.completed', request_id='req-environment')
            self.d.shutdown_diagnostics()
            self.assertEqual(self.d.query_events()[0]['request_id'], 'req-environment')
            explicit = Path(self.tmp.name) / 'explicit'
            self.d.configure_diagnostics(explicit)
            self.d.log_event('request.completed', request_id='req-explicit')
            self.d.shutdown_diagnostics()
            self.assertEqual(self.d.query_events(explicit)[0]['request_id'], 'req-explicit')
            self.assertFalse(fallback.exists())

    def test_invalid_configuration_disables_logging_with_explicit_state(self):
        self.start()
        self.d.configure_diagnostics(self.folder, queue_size=0)
        state = self.d.diagnostics_status()
        self.assertFalse(state['enabled'])
        self.assertEqual(state.get('configuration_error'), 'invalid_configuration')
        self.start()
        self.assertIsNone(self.d.diagnostics_status().get('configuration_error'))

    def test_exception_causes_keep_safe_network_details_and_bound_cycles(self):
        class NeverStringify(Exception):
            def __str__(self):
                raise AssertionError('不允许读取异常正文')
        cause = ConnectionResetError(104, '秘密地址和访问密钥')
        top = NeverStringify('秘密提示词')
        top.__cause__ = cause
        cause.__cause__ = top
        summary = self.d.safe_error(top)
        self.assertEqual(summary.get('causes'), [{'class': 'ConnectionResetError', 'errno': 104}])
        self.assertNotIn('秘密', json.dumps(summary, ensure_ascii=False))
        current = top = NeverStringify('秘密')
        for index in range(10):
            child = OSError(index, '秘密')
            current.__cause__ = child
            current = child
        bounded = self.d.safe_error(top)
        self.assertEqual(len(bounded['causes']), 4)
        self.assertEqual([item['errno'] for item in bounded['causes']], [0, 1, 2, 3])
        hidden = NeverStringify('秘密')
        hidden.__context__ = cause
        hidden.__suppress_context__ = True
        self.assertNotIn('causes', self.d.safe_error(hidden))

    def test_signal_exit_codes_remain_available_for_failure_diagnosis(self):
        self.start()
        self.d.log_event('cli.failed', exit_code=-9, task_id='task-signal')
        self.d.log_event('cli.failed', exit_code=2 ** 40, task_id='task-invalid')
        rows = self.finish()
        self.assertEqual(rows[1].get('exit_code'), -9)
        self.assertNotIn('exit_code', rows[0])

    def test_initial_cleanup_runs_when_monotonic_clock_is_near_zero(self):
        self.folder.mkdir()
        old = self.folder / 'events.jsonl.1'
        old.write_text('{"event":"expired"}\n')
        expired = time.time() - 15 * 24 * 60 * 60
        os.utime(old, (expired, expired))
        with mock.patch.object(self.d.time, 'monotonic', return_value=1):
            self.start()
            threading.Event().wait(0.3)
            self.assertFalse(old.exists(), '系统刚启动时也要执行首次过期清理')

    def test_corrupt_deep_json_does_not_prevent_querying_valid_records(self):
        self.start()
        self.d.log_event('request.completed', request_id='req-valid')
        self.finish()
        with (self.folder / 'events.jsonl').open('a') as handle:
            handle.write('[' * 5000 + '0' + ']' * 5000 + '\n')
        rows = self.d.query_events(self.folder)
        self.assertEqual([row['request_id'] for row in rows], ['req-valid'])

    def test_idle_service_cleans_expired_files_without_business_events(self):
        self.folder.mkdir()
        old = self.folder / 'events.jsonl.1'
        old.write_text('{"event":"expired"}\n')
        expired = time.time() - 15 * 24 * 60 * 60
        os.utime(old, (expired, expired))
        self.start()
        deadline = time.monotonic() + 0.5
        while old.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertFalse(old.exists(), '空闲服务也必须清理超过保留期限的日志')

    def test_public_error_helper_and_script_fields_are_safe(self):
        self.assertTrue(hasattr(self.d, 'safe_error'), '缺少安全异常摘要接口')
        class RequestError(Exception):
            status_code = 502
        failure = self.d.safe_error(RequestError('绝不落盘的异常正文'))
        self.assertEqual(failure, {'class': 'RequestError', 'status': 502})
        self.start()
        self.d.log_event('client.javascript_error', script='canvas.js', bytes_written=123)
        self.d.log_event('client.javascript_error', script='/secret/file.js?key=secret')
        rows = self.finish()
        self.assertEqual(rows[1]['script'], 'canvas.js')
        self.assertEqual(rows[1]['bytes_written'], 123)
        self.assertNotIn('script', rows[0])

    def test_thread_context_isolated_and_queue_drained_during_shutdown(self):
        self.start(queue_size=2048)
        gate = threading.Barrier(5)
        def send(number):
            with self.d.diagnostic_context(request_id=f'thread-{number}'):
                gate.wait()
                for index in range(30):
                    self.d.log_event('request.completed', node_count=number, attempt=index)
        threads = [threading.Thread(target=send, args=(number,)) for number in range(4)]
        for thread in threads:
            thread.start()
        gate.wait()
        for thread in threads:
            thread.join()
        rows = self.finish()
        self.assertEqual(len(rows), 120)
        self.assertEqual(self.d.diagnostics_status()['accepted_events'], 120)
        self.assertEqual(self.d.diagnostics_status()['written_events'], 120)
        for row in rows:
            self.assertEqual(row['request_id'], f"thread-{row['node_count']}")

    def test_invalid_fields_cannot_escape_jsonl_or_inject_tokens(self):
        self.start()
        self.d.log_event('request.completed', request_id='a\nsecret', route='/api/foo?key=secret',
                         duration_ms=float('nan'), node_count=-1, status='secret',
                         model='Bearer-secret', stage='x<script>', method='TRACE SECRET')
        self.d.log_event('invalid event\nSECRET')
        rows = self.finish()
        self.assertEqual(len(rows), 1)
        self.assertEqual(set(rows[0]), {'timestamp', 'event', 'level', 'process_id'})
        self.assertEqual(rows[0]['process_id'], os.getpid())


if __name__ == '__main__':
    unittest.main()

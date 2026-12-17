"""仅用合成网络、临时成品和生产函数验证性能与恢复边界。"""
import ast
import asyncio
import base64
import copy
import io
import json
import os
from pathlib import Path
import threading
import time
import types
import unittest
import uuid
import tempfile

import httpx
import diagnostics
from fastapi import HTTPException
from PIL import Image

from test_image_retry_integration import namespace as image_namespace, Response
import test_experience_backend


ROOT = Path(__file__).resolve().parents[1]


def production(names, env):
    env = dict(asyncio=asyncio, base64=base64, os=os, json=json, time=time, uuid=uuid,
               httpx=httpx, HTTPException=HTTPException, Image=Image, **env)
    try:
        from image_work import run_image_work, write_image_payload
        env.update(run_image_work=run_image_work, write_image_payload=write_image_payload)
    except ImportError:
        pass
    env.setdefault('log_event', lambda *args, **kwargs: None)
    nodes = []
    for node in ast.parse((ROOT / 'main.py').read_text()).body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names:
            node.decorator_list = []
            node.returns = None
            for arg in node.args.args:
                arg.annotation = None
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(ROOT / 'main.py'), 'exec'), env)
    return env


class ImageOutputTests(unittest.IsolatedAsyncioTestCase):
    async def test_executor_submit_failure_releases_slot_without_hiding_cause(self):
        import image_work
        from unittest.mock import patch
        with patch.object(image_work._EXECUTOR, 'submit', side_effect=RuntimeError('合成线程提交失败')):
            with self.assertRaisesRegex(RuntimeError, '合成线程提交失败'):
                await image_work.run_image_work(lambda: 'never')
        self.assertEqual(image_work.active_image_work_count(), 0)
        self.assertEqual(await image_work.run_image_work(lambda: 'recovered'), 'recovered')
        self.assertEqual(image_work.active_image_work_count(), 0)

    async def test_cancellation_does_not_release_a_still_running_output_job(self):
        from image_work import run_image_work, active_image_work_count
        import contextvars
        tag = contextvars.ContextVar('synthetic-tag', default='missing')
        tag.set('request-synthetic')
        release = threading.Event()
        lock = threading.Lock()
        counts = {'active': 0, 'peak': 0, 'finished': 0}
        def work(index):
            with lock:
                counts['active'] += 1
                counts['peak'] = max(counts['peak'], counts['active'])
            try:
                release.wait(2)
                return tag.get()
            finally:
                with lock:
                    counts['active'] -= 1
                    counts['finished'] += 1
        jobs = [asyncio.create_task(run_image_work(work, index)) for index in range(10)]
        try:
            deadline = time.monotonic() + 1
            while counts['active'] < 4 and time.monotonic() < deadline:
                await asyncio.sleep(0.005)
            self.assertEqual(counts['active'], 4)
            self.assertEqual(active_image_work_count(), 10)
            for job in jobs[:2]: job.cancel()
            await asyncio.sleep(0.015)
            self.assertEqual(counts['active'], 4)
            self.assertEqual(active_image_work_count(), 10)
            self.assertTrue(all(job.cancelled() for job in jobs[:2]))
        finally:
            release.set()
        completed = await asyncio.gather(*jobs, return_exceptions=True)
        self.assertEqual(completed[2:], ['request-synthetic'] * 8)
        self.assertLessEqual(counts['peak'], 4)
        self.assertEqual(counts['finished'], 10)
        self.assertEqual(active_image_work_count(), 0)

    async def test_failed_atomic_write_keeps_existing_output_and_cleans_partial(self):
        from image_work import run_image_work, write_image_payload
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / 'original.png'
            output.write_bytes(b'previous-output')
            with patch('image_work.os.replace', side_effect=OSError(5, '合成写入失败')):
                with self.assertRaises(OSError):
                    await run_image_work(write_image_payload, str(output), b'new-output')
            self.assertEqual(output.read_bytes(), b'previous-output')
            self.assertEqual([item.name for item in Path(folder).iterdir()], ['original.png'])

    async def test_base64_decode_and_write_do_not_stall_other_requests(self):
        image = io.BytesIO()
        Image.new('RGB', (17, 23), '#abcdef').save(image, 'PNG')
        original = image.getvalue()
        ticks = []
        with tempfile.TemporaryDirectory() as folder:
            env = production({'save_ai_image_to_output'}, {
                'output_path_for': lambda filename, _: str(Path(folder) / filename),
                'output_url_for': lambda filename, _: '/output/' + filename,
            })
            decode = base64.b64decode
            def slow_decode(value):
                time.sleep(0.08)
                return decode(value)
            async def heartbeat():
                started = time.monotonic()
                while time.monotonic() - started < 0.13:
                    ticks.append(time.monotonic())
                    await asyncio.sleep(0.005)
            from unittest.mock import patch
            # 在真正的解码边界注入慢操作；读写与字节仍由生产路径完成。
            with patch.object(base64, 'b64decode', slow_decode):
                pulse = asyncio.create_task(heartbeat())
                await asyncio.sleep(0)
                url = await env['save_ai_image_to_output']({'type': 'b64', 'value': base64.b64encode(original).decode()})
                await pulse
            self.assertEqual((Path(folder) / url.rsplit('/', 1)[1]).read_bytes(), original)
            self.assertLess(max(b - a for a, b in zip(ticks, ticks[1:])), 0.055)

    async def test_jpeg_and_webp_keep_exact_bytes_and_extensions(self):
        with tempfile.TemporaryDirectory() as folder:
            env = production({'save_ai_image_to_output'}, {
                'output_path_for': lambda filename, _: str(Path(folder) / filename),
                'output_url_for': lambda filename, _: '/output/' + filename,
            })
            for format_, extension, mime in [('JPEG', '.jpg', 'image/jpeg'), ('WEBP', '.webp', 'image/webp')]:
                image = io.BytesIO()
                Image.new('RGB', (31, 19), '#123456').save(image, format_)
                original = image.getvalue()
                url = await env['save_ai_image_to_output']({'type': 'b64', 'mime_type': mime, 'value': base64.b64encode(original).decode()})
                self.assertTrue(url.endswith(extension))
                self.assertEqual((Path(folder) / url.rsplit('/', 1)[1]).read_bytes(), original)


class TaskRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_repeated_successful_query_reuses_saved_output_and_history(self):
        history = []
        requests = []
        encoded = base64.b64encode(b'original-output-bytes').decode()
        async def transport(request):
            requests.append(request.method)
            await asyncio.sleep(0.015)
            return httpx.Response(200, json={'status': 'SUCCESS', 'images': [{'type': 'b64', 'value': encoded}]})
        original_client = httpx.AsyncClient
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as folder:
            env = production({'query_image_task', 'query_image_task_once', 'completed_image_task_query',
                              'fetch_image_task_payload', 'httpx_request_with_transient_retries',
                              'save_ai_image_to_output', 'image_output_meta'}, {
                'get_api_provider': lambda provider_id: {'id': provider_id}, 'is_runninghub_provider': lambda _: False,
                'current_auth_user': lambda: {'id': 'owner-one'},
                'image_task_url_for_provider': lambda *args: 'https://synthetic.invalid/tasks/one',
                'api_headers': lambda **kwargs: {}, 'image_task_status': lambda raw: raw['status'],
                'extract_images': lambda raw: raw['images'], 'GLOBAL_LOOP': None,
                'save_to_history': lambda record: history.append(copy.deepcopy(record)),
                'output_path_for': lambda filename, _: str(Path(folder) / filename),
                'output_url_for': lambda filename, _: '/output/' + filename,
                'output_file_from_url': lambda value: str(Path(folder) / value.rsplit('/', 1)[1]),
                'urllib': __import__('urllib'), 'IMAGE_TASK_QUERY_ACTIVE': {},
                'HISTORY_LOCK': threading.Lock(), '_load_history_cache_locked': lambda: history,
            })
            payload = types.SimpleNamespace(provider_id='synthetic', task_id='one')
            with patch.object(httpx, 'AsyncClient', lambda **kwargs: original_client(transport=httpx.MockTransport(transport), **kwargs)):
                first, second = await asyncio.gather(env['query_image_task'](payload), env['query_image_task'](payload))
                # 历史仍在时，即使内存中的在途表清空，也不能重复下载和追加历史。
                env['IMAGE_TASK_QUERY_ACTIVE'].clear()
                third = await env['query_image_task'](payload)
                (Path(folder) / first['images'][0].rsplit('/', 1)[1]).unlink()
                recovered = await env['query_image_task'](payload)
                env['current_auth_user'] = lambda: {'id': 'owner-two'}
                other_owner = await env['query_image_task'](payload)
                other_provider = await env['query_image_task'](types.SimpleNamespace(provider_id='other-provider', task_id='one'))
            self.assertEqual(first['images'], second['images'])
            self.assertEqual(first['images'], third['images'])
            self.assertNotEqual(first['images'], recovered['images'])
            self.assertNotEqual(first['images'], other_owner['images'])
            self.assertNotEqual(other_owner['images'], other_provider['images'])
            self.assertEqual(len(history), 4)
            self.assertEqual(requests, ['GET', 'GET', 'GET', 'GET'])

    async def test_remote_fallback_is_not_a_completed_local_result(self):
        remote = {'status': 'succeeded', 'type': 'online', 'provider_id': 'synthetic',
                  'task_id': 'one', 'query_user_id': 'owner', 'images': ['https://synthetic.invalid/image?expired=1']}
        env = production({'completed_image_task_query', 'output_file_from_url'}, {
            'HISTORY_LOCK': threading.Lock(), '_load_history_cache_locked': lambda: [remote],
            'urllib': __import__('urllib'),
        })
        self.assertIsNone(env['completed_image_task_query']('synthetic', 'one', 'owner'))

    async def test_accepted_task_survives_poll_transport_error_without_another_post(self):
        posts = []
        async def send(url, kwargs):
            posts.append(url)
            return Response(payload={'task_id': 'upstream-one'})
        env = image_namespace(send)
        def extract(raw):
            raise env['HTTPException'](502, '异步任务尚无图片')
        async def poll(*args):
            raise env['httpx'].ReadTimeout('查询中断')
        env.update(extract_image=extract, extract_task_id=lambda raw: raw.get('task_id'), wait_for_image_task=poll)
        with self.assertRaises(Exception) as caught:
            await env['generate_ai_image']('合成测试', '1024x1024', 'high', 'gpt-image-2.5-sunburst')
        self.assertEqual(getattr(caught.exception, 'upstream_task_id', ''), 'upstream-one')
        self.assertEqual(len(posts), 1)

    async def test_error_wrapper_and_partial_batch_keep_accepted_task_id(self):
        fixture = test_experience_backend.OnlineBatchTests()
        async def generate(index):
            error = httpx.RemoteProtocolError('签名地址和提示词不能写入诊断')
            error.upstream_task_id = 'upstream-two'
            error.upstream_stage = 'query'
            raise error
        env, payload, history, saved, calls = fixture.namespace(generate)
        env['httpx'] = httpx
        with self.assertRaises(Exception) as caught:
            await env['build_online_image_result'](payload)
        self.assertEqual(getattr(caught.exception, 'upstream_task_id', ''), 'upstream-two')
        self.assertEqual(getattr(caught.exception, 'upstream_stage', ''), 'query')
        self.assertEqual(len(calls), 2)
        self.assertEqual(history, [])

    async def test_poll_read_is_clipped_to_remaining_task_deadline(self):
        observed = []
        class Client:
            async def request(self, method, url, **kwargs):
                observed.append(kwargs.get('timeout'))
                await asyncio.sleep(0.2)
                return httpx.Response(200, json={'status': 'running'}, request=httpx.Request(method, url))
        env = production({'httpx_request_with_transient_retries', 'fetch_image_task_payload', 'wait_for_image_task'}, {
            'is_apimart_provider': lambda _: False, 'IMAGE_TASK_TIMEOUT': 0.025,
            'IMAGE_POLL_INTERVAL': 0.001, 'APIMART_IMAGE_TASK_TIMEOUT': 1,
            'APIMART_IMAGE_POLL_INTERVAL': 0.001, 'APIMART_IMAGE_INITIAL_POLL_DELAY': 0,
            'image_task_url_for_provider': lambda *args: 'https://synthetic.invalid/tasks/one',
            'api_headers': lambda **kwargs: {}, 'image_task_status': lambda raw: raw.get('status', ''),
            'IMAGE_TASK_SUCCESS_STATUSES': {'SUCCESS'}, 'IMAGE_TASK_FAILED_STATUSES': {'FAILED'},
        })
        started = time.monotonic()
        with self.assertRaises(Exception):
            await env['wait_for_image_task'](Client(), 'upstream-one')
        self.assertLess(time.monotonic() - started, 0.12)
        self.assertIsInstance(observed[0], httpx.Timeout)
        self.assertLessEqual(observed[0].read, 0.025)

    async def test_missing_jimeng_cli_is_rejected_before_acceptance(self):
        tasks = {}
        started = []
        async def run(*args):
            started.append(args)
        env = production({'create_canvas_image_task', 'validate_image_provider_available'}, {
            'get_api_provider': lambda _: {'id': 'jimeng', 'protocol': 'jimeng'},
            'is_jimeng_provider': lambda _: True, 'jimeng_cli_executable': lambda: '',
            'CANVAS_TASK_LOCK': threading.Lock(), 'CANVAS_TASKS': tasks,
            'prune_canvas_tasks_locked': lambda: None, 'run_canvas_image_task': run,
        })
        rejected = None
        try:
            await env['create_canvas_image_task'](types.SimpleNamespace(provider_id='jimeng', model='jimeng-image'))
        except HTTPException as exc:
            rejected = exc
        await asyncio.sleep(0)
        self.assertIsNotNone(rejected)
        self.assertEqual(tasks, {})
        self.assertEqual(started, [])


class SaveAndDiagnosticTests(unittest.IsolatedAsyncioTestCase):
    async def test_shutdown_waits_for_accepted_query_then_image_output(self):
        from image_work import run_image_work
        import image_work
        query_release = asyncio.Event()
        write_release = threading.Event()
        write_started = threading.Event()
        stages = []
        async def query():
            await query_release.wait()
            stages.append('query')
        def write():
            write_started.set()
            write_release.wait(2)
            stages.append('write')
        query_task = asyncio.create_task(query())
        active_queries = {'one': query_task}
        query_task.add_done_callback(lambda _: active_queries.pop('one', None))
        write_task = asyncio.create_task(run_image_work(write))
        env = production({'shutdown_event'}, {
            'IMAGE_TASK_QUERY_ACTIVE': active_queries,
            'drain_image_work': getattr(image_work, 'drain_image_work', None),
            'save_canvas_index_snapshot': lambda: stages.append('snapshot'),
            'shutdown_diagnostics': lambda: stages.append('diagnostics'),
        })
        shutdown = asyncio.create_task(env['shutdown_event']())
        try:
            await asyncio.sleep(0.02)
            self.assertFalse(shutdown.done(), '已受理查询尚未完成，不能结束停机钩子')
            query_release.set()
            await query_task
            await asyncio.sleep(0.02)
            self.assertTrue(write_started.is_set())
            self.assertFalse(shutdown.done(), '写盘线程仍在执行，不能关闭诊断或声明排空')
        finally:
            query_release.set()
            write_release.set()
            await asyncio.gather(query_task, write_task, shutdown, return_exceptions=True)
        self.assertEqual(stages, ['query', 'write', 'snapshot', 'diagnostics'])

    async def test_large_canvas_write_avoids_thousands_of_small_writes(self):
        canvas = {'id': 'synthetic', 'nodes': [{'id': str(index), 'text': '中文' * 30, 'x': index} for index in range(1300)]}
        writes = []
        real_open = open
        class Writer:
            def __init__(self, path, *args, **kwargs): self.file = real_open(path, *args, **kwargs)
            def __enter__(self): return self
            def __exit__(self, *args): self.file.close()
            def flush(self): self.file.flush()
            def write(self, value):
                writes.append(len(value))
                return self.file.write(value)
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / 'synthetic.json'
            env = production({'write_canvas_file'}, {
                'open': Writer, 'canvas_path': lambda _: str(output),
                'CANVAS_LOCK': threading.RLock(), 'cache_canvas_metadata': lambda *args: None,
                'CANVAS_RECORD_CACHE': {}, 'update_canvas_index': lambda *args: None,
            })
            env['write_canvas_file'](canvas)
            self.assertEqual(json.loads(output.read_text()), canvas)
            self.assertLess(len(writes), 100, '大画布内容应成块写入，避免把每个 JSON 标点都送到文件对象')

    async def test_network_diagnostics_preserve_phase_and_safe_recovery_identifier(self):
        import re
        import urllib.parse
        with tempfile.TemporaryDirectory() as folder:
            diagnostics.configure_diagnostics(folder)
            env = production({'log_net_error'}, {
                're': re, 'urllib': __import__('urllib'), 'log_event': diagnostics.log_event,
            })
            request = httpx.Request('GET', 'https://user:SECRET@gateway.invalid/tasks/one?token=SECRET')
            for error in [httpx.RemoteProtocolError('SECRET', request=request),
                          httpx.HTTPStatusError('SECRET', request=request, response=httpx.Response(502, request=request))]:
                error.upstream_task_id = 'upstream-safe'
                error.upstream_stage = 'query'
                env['log_net_error']('合成诊断', error)
            diagnostics.shutdown_diagnostics()
            rows = diagnostics.query_events(folder, limit=10)
            self.assertEqual({row.get('reason') for row in rows}, {'protocol_error', 'http_status'})
            self.assertTrue(all(row.get('stage') == 'query' for row in rows))
            self.assertTrue(all(row.get('upstream_task_id') == 'upstream-safe' for row in rows))
            self.assertEqual(sorted(row.get('upstream_status', 0) for row in rows), [0, 502])
            self.assertNotIn('SECRET', json.dumps(rows))


class ChatStreamTests(unittest.IsolatedAsyncioTestCase):
    async def run_stream(self, mode):
        saved = []
        posts = []
        class Stream:
            status_code = 200
            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass
            async def aiter_lines(self):
                yield 'data: ' + json.dumps({'choices': [{'delta': {'content': '已收到的中文内容'}}]})
                if mode == 'error':
                    raise httpx.RemoteProtocolError('上游中断')
                if mode == 'complete':
                    yield 'data: [DONE]'
        class Client:
            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass
            def stream(self, *args, **kwargs):
                posts.append(args)
                return Stream()
        from unittest.mock import patch
        env = production({'chat_stream', 'text_delta_from_chat_chunk', 'chat_finish_reason', 'continuation_delta', 'unwrap_apimart_response'}, {
            'Header': lambda **kwargs: None, 'safe_user_id': lambda *args: 'synthetic-user',
            'new_conversation': lambda *args: {'id': 'synthetic-chat', 'messages': []},
            'display_title': lambda text: text, 'now_ms': lambda: 1,
            'save_conversation': lambda uid, value: saved.append(copy.deepcopy(value)),
            'get_api_provider': lambda _: {}, 'is_codex_provider': lambda _: False,
            'is_gemini_cli_provider': lambda _: False,
            'resolve_chat_provider': lambda *args: ('https://synthetic.invalid', {}, 'synthetic-model'),
            'MAX_HISTORY_MESSAGES': 30, 'chat_system_prompt': lambda _: '',
            'upstream_message_from_record': lambda value: value, 'AI_REQUEST_TIMEOUT': 30,
            'chat_request_body': lambda *args, **kwargs: {}, 'log_net_error': lambda *args, **kwargs: None,
            'chat_hit_length_limit': lambda _: False, 'merge_chat_usages': lambda _: {},
            'StreamingResponse': lambda iterator, **kwargs: iterator, 'sse_event': lambda value: value,
        })
        payload = types.SimpleNamespace(mode='chat', provider='synthetic', model='', ms_model='',
                                        conversation_id='', message='合成问题', reference_images=[])
        with patch.object(httpx, 'AsyncClient', lambda **kwargs: Client()):
            stream = await env['chat_stream'](payload, object(), '')
            events = [event async for event in stream]
        return saved, events, posts

    async def test_partial_stream_is_saved_as_incomplete_on_protocol_error(self):
        saved, events, posts = await self.run_stream('error')
        self.assertEqual([event['type'] for event in events], ['meta', 'delta', 'error'])
        self.assertEqual(saved[-1]['messages'][-1]['role'], 'assistant')
        self.assertIn('已收到的中文内容', saved[-1]['messages'][-1]['content'])
        self.assertTrue(saved[-1]['messages'][-1].get('incomplete'))
        self.assertEqual(len(posts), 1)

    async def test_unmarked_eof_is_not_a_successful_reply(self):
        saved, events, posts = await self.run_stream('eof')
        self.assertEqual(events[-1]['type'], 'error')
        self.assertTrue(saved[-1]['messages'][-1].get('incomplete'))
        self.assertEqual(len(posts), 1)

    async def test_done_marker_still_completes_reply(self):
        saved, events, posts = await self.run_stream('complete')
        self.assertEqual(events[-1]['type'], 'done')
        self.assertEqual(saved[-1]['messages'][-1]['content'], '已收到的中文内容')
        self.assertFalse(saved[-1]['messages'][-1].get('incomplete'))


if __name__ == '__main__':
    unittest.main()

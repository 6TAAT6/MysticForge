"""以真实临时文件和原函数验证保存并发、批量部分失败；不启动应用。"""
import ast
from image_work import run_image_work
import asyncio
import copy
import json
import os
from pathlib import Path
import re
import tempfile
import threading
import time
import types
import unittest


SOURCE = Path(os.environ.get('CANVAS_TEST_SOURCE', Path(__file__).resolve().parents[1] / 'main.py'))
TREE = ast.parse(SOURCE.read_text())


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        super().__init__(str(detail))
        self.status_code, self.detail = status_code, detail


class HTTPError(Exception):
    pass


class HTTPStatusError(HTTPError):
    def __init__(self, status, text):
        self.response = types.SimpleNamespace(status_code=status, text=text)


class JimengPendingError(Exception):
    def __init__(self, submit_id, kind='image'):
        self.submit_id, self.kind = submit_id, kind
        super().__init__('任务仍在排队：' + submit_id)


def production_functions(names, env):
    functions = [copy.deepcopy(node) for node in TREE.body
                 if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names]
    for node in functions:
        node.decorator_list = []
        node.returns = None
        for arg in node.args.args + node.args.kwonlyargs:
            arg.annotation = None
    env.update(asyncio=asyncio, json=json, os=os, re=re, time=time,
               HTTPException=HTTPException, JimengPendingError=JimengPendingError,
               log_event=lambda *args, **kwargs: None)
    exec(compile(ast.Module(body=functions, type_ignores=[]), str(SOURCE), 'exec'), env)
    return env


class CanvasMetadataTests(unittest.TestCase):
    def test_metadata_read_modify_write_cannot_undo_saved_nodes_or_version(self):
        loaded, release, editor_entered = threading.Event(), threading.Event(), threading.Event()
        errors = []
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / 'A.json'
            file.write_text(json.dumps({'id': 'A', 'title': '画布', 'kind': 'classic',
                                       'nodes': [{'id': 'old'}], 'connections': [], 'updated_at': 10}))
            lock = threading.RLock()
            env = production_functions({'canvas_path', 'load_canvas', 'write_canvas_file', 'save_canvas',
                                        'persist_canvas_update', 'update_canvas_meta'}, {
                'CANVAS_DIR': folder, 'CANVAS_LOCK': lock, 'CANVAS_RECORD_CACHE': {},
                'cache_canvas_metadata': lambda *args: None, 'update_canvas_index': lambda *args: None,
                'now_ms': lambda: 20, 'normalize_canvas_kind': lambda value: value, 'canvas_record': dict,
            })
            read = env['load_canvas']

            def paused_read(canvas_id):
                value = read(canvas_id)
                if threading.current_thread().name == 'metadata':
                    loaded.set()
                    if not release.wait(2):
                        raise TimeoutError('元数据读取等待未释放')
                return value

            env['load_canvas'] = paused_read
            meta = types.SimpleNamespace(title=None, icon=None, owner=None, color=None, pinned=True,
                                         project=None, board_x=None, board_y=None)
            payload = types.SimpleNamespace(base_updated_at=10, title='画布', icon='layers',
                                            nodes=[{'id': 'saved'}], connections=[{'from': 'saved'}],
                                            logs=[], settings={})

            def metadata():
                try:
                    asyncio.run(env['update_canvas_meta']('A', meta))
                except BaseException as exc:
                    errors.append(exc)

            def edit():
                try:
                    with lock:
                        editor_entered.set()
                        env['persist_canvas_update']('A', payload)
                except BaseException as exc:
                    errors.append(exc)

            meta_thread = threading.Thread(target=metadata, name='metadata')
            edit_thread = threading.Thread(target=edit, name='editor')
            meta_thread.start()
            try:
                self.assertTrue(loaded.wait(1))
                edit_thread.start()
                # 旧实现让编辑先完成，再由元数据回写旧图；正确实现将编辑挡在同一事务锁外。
                editor_entered.wait(0.1)
                if editor_entered.is_set():
                    edit_thread.join(1)
            finally:
                release.set()
                meta_thread.join(2)
                if edit_thread.ident is not None:
                    edit_thread.join(2)
            self.assertFalse(meta_thread.is_alive() or edit_thread.is_alive())
            self.assertEqual(errors, [])
            stored = json.loads(file.read_text())
            self.assertEqual(stored['nodes'], [{'id': 'saved'}])
            self.assertEqual(stored['connections'], [{'from': 'saved'}])
            self.assertEqual(stored['updated_at'], 20)
            self.assertTrue(stored['pinned'])

    def test_metadata_keeps_content_timestamp_and_updates_requested_fields(self):
        canvas = {'id': 'A', 'title': '原名', 'updated_at': 123, 'nodes': [{'id': 'image'}]}
        written = []
        env = production_functions({'update_canvas_meta'}, {
            'CANVAS_LOCK': threading.RLock(), 'load_canvas': lambda _: copy.deepcopy(canvas),
            'write_canvas_file': lambda value: written.append(copy.deepcopy(value)), 'canvas_record': dict,
        })
        meta = types.SimpleNamespace(title='新名', icon=None, owner=None, color=None, pinned=True,
                                     project=None, board_x=12, board_y=34)
        asyncio.run(env['update_canvas_meta']('A', meta))
        self.assertEqual(written[0]['updated_at'], 123)
        self.assertEqual(written[0]['nodes'], [{'id': 'image'}])
        self.assertEqual((written[0]['title'], written[0]['board_x'], written[0]['board_y']), ('新名', 12, 34))


class OnlineBatchTests(unittest.IsolatedAsyncioTestCase):
    def namespace(self, generate):
        history, saved, calls = [], [], []

        async def invoke(*args):
            index = len(calls)
            calls.append(args)
            return await generate(index)

        async def save_image(item, prefix):
            url = '/output/' + item['value'] + '.png'
            saved.append(url)
            return url

        env = production_functions({'build_online_image_result'}, {
            'get_api_provider': lambda _: {'id': 'test', 'name': '合成平台', 'image_models': ['image']},
            'IMAGE_MODEL': 'image', 'selected_model': lambda a, b: a or b,
            'snap_size_to_multiple': lambda size, _: size, 'is_gpt_image_2_model': lambda _: False,
            'image_references': lambda values: values, 'generate_ai_image': invoke,
            'extract_images': lambda raw: raw['images'], 'save_ai_image_to_output': save_image,
            'run_image_work': run_image_work,
            'image_output_meta': lambda url, _: {'url': url, 'natural_w': 1024, 'natural_h': 1024},
            'parse_size_pair': lambda _: (1024, 1024), 'extract_task_id': lambda raw: raw.get('task_id'),
            'save_to_history': lambda result: history.append(copy.deepcopy(result)), 'GLOBAL_LOOP': None,
            'httpx': types.SimpleNamespace(HTTPStatusError=HTTPStatusError, HTTPError=HTTPError),
            'log_net_error': lambda *args: None, 'friendly_image_error_detail': lambda *args: '',
        })
        payload = types.SimpleNamespace(provider_id='test', model='image', size='1024x1024',
                                        quality='high', reference_images=[], n=2, prompt='合成测试')
        return env, payload, history, saved, calls

    async def test_failed_child_does_not_discard_later_success_or_repeat_generation(self):
        async def generate(index):
            if index == 0:
                raise HTTPException(503, '首项未受理')
            await asyncio.sleep(0.01)
            return {'value': 'second'}, {'images': [{'value': 'second'}]}

        env, payload, history, saved, calls = self.namespace(generate)
        failure = None
        try:
            result = await env['build_online_image_result'](payload)
        except Exception as exc:
            failure = exc
        self.assertIsNone(failure, '一项失败不能让已经受理的其他子项丢失结果')
        self.assertEqual(result['images'], ['/output/second.png'])
        self.assertEqual(saved, ['/output/second.png'])
        self.assertEqual(len(calls), 2)
        self.assertEqual(history[0]['images'], ['/output/second.png'])
        self.assertTrue(result['partial_failure'])
        self.assertEqual(result['failed_count'], 1)
        self.assertEqual(result['errors'][0]['index'], 0)
        self.assertEqual(result['errors'][0]['status_code'], 503)
        self.assertEqual(result['params']['n'], 2)

    async def test_success_order_and_all_success_response_remain_compatible(self):
        async def generate(index):
            await asyncio.sleep(0.01 if index == 0 else 0)
            value = ['first', 'second'][index]
            return {'value': value}, {'images': [{'value': value}]}

        env, payload, history, _, calls = self.namespace(generate)
        result = await env['build_online_image_result'](payload)
        self.assertEqual(result['images'], ['/output/first.png', '/output/second.png'])
        self.assertFalse(result.get('partial_failure', False))
        self.assertEqual(len(history), 1)
        self.assertEqual(len(calls), 2)

    async def test_one_response_with_a_failed_download_keeps_its_saved_image(self):
        async def generate(index):
            return {'value': 'first'}, {'images': [{'value': 'first'}, {'value': 'second'}]}

        env, payload, history, saved, calls = self.namespace(generate)
        payload.n = 1
        original_save = env['save_ai_image_to_output']

        async def save_image(item, prefix):
            if item['value'] == 'second':
                raise HTTPError('第二张下载失败')
            return await original_save(item, prefix)

        env['save_ai_image_to_output'] = save_image
        failure = None
        try:
            result = await env['build_online_image_result'](payload)
        except Exception as exc:
            failure = exc
        self.assertIsNone(failure, '同一响应的后续图片保存失败不能丢弃已落盘的图片')
        self.assertEqual(result['images'], ['/output/first.png'])
        self.assertTrue(result['partial_failure'])
        self.assertEqual(history[0]['images'], saved)
        self.assertEqual(len(calls), 1)

    async def test_all_failures_keep_http_status_and_leave_no_success_history(self):
        async def generate(index):
            raise HTTPStatusError(402, '余额不足')

        env, payload, history, _, calls = self.namespace(generate)
        with self.assertRaises(HTTPException) as caught:
            await env['build_online_image_result'](payload)
        self.assertEqual(caught.exception.status_code, 402)
        self.assertIn('余额不足', caught.exception.detail)
        self.assertEqual(history, [])
        self.assertEqual(len(calls), 2)

    async def test_single_pending_task_still_uses_existing_recovery_exception(self):
        pending = JimengPendingError('云端仍在排队')

        async def generate(index):
            raise pending

        env, payload, history, _, calls = self.namespace(generate)
        payload.n = 1
        with self.assertRaises(JimengPendingError) as caught:
            await env['build_online_image_result'](payload)
        self.assertIs(caught.exception, pending)
        self.assertEqual(history, [])
        self.assertEqual(len(calls), 1)

    async def test_batch_pending_children_are_queried_without_another_generation(self):
        for first_failed in (False, True):
            with self.subTest(first_failed=first_failed):
                pending = JimengPendingError('accepted-second')

                async def generate(index):
                    if index == 1:
                        raise pending
                    if first_failed:
                        raise HTTPException(503, '第一项未受理')
                    return {'value': 'first'}, {'images': [{'value': 'first'}]}

                env, payload, history, _, calls = self.namespace(generate)
                queries = []

                async def query(submit_id, kind):
                    queries.append((submit_id, kind))
                    return {'ready': len(queries) >= 2}

                async def store_outputs(raw, kind, allow_query):
                    self.assertFalse(allow_query, '续查不能重新提交生成')
                    if not raw['ready']:
                        raise pending
                    return ['/output/accepted-second.png']

                async def no_wait(seconds):
                    await asyncio.sleep(0)

                env.update(jimeng_query_result=query, jimeng_store_outputs=store_outputs,
                           asyncio=types.SimpleNamespace(gather=asyncio.gather, sleep=no_wait))
                failure = None
                try:
                    result = await env['build_online_image_result'](payload)
                except Exception as exc:
                    failure = exc
                self.assertIsNone(failure, '不能把仍在排队的已受理子任务随其他失败项一起丢弃')
                expected = ['/output/accepted-second.png'] if first_failed else ['/output/first.png', '/output/accepted-second.png']
                self.assertEqual(result['images'], expected)
                self.assertEqual(history[0]['images'], expected)
                self.assertEqual(queries, [('accepted-second', 'image'), ('accepted-second', 'image')])
                self.assertEqual(len(calls), 2)
                self.assertEqual(bool(result.get('partial_failure')), first_failed)

    async def test_cancellation_is_not_converted_into_partial_success(self):
        started = asyncio.Event()
        cancelled = []

        async def generate(index):
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.append(index)

        env, payload, history, _, calls = self.namespace(generate)
        task = asyncio.create_task(env['build_online_image_result'](payload))
        await started.wait()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(history, [])
        self.assertEqual(sorted(cancelled), [0, 1])
        self.assertEqual(len(calls), 2)


if __name__ == '__main__':
    unittest.main()

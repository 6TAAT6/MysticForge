"""从生产源码提取函数，在临时目录验证并发；不启动应用或调用生成平台。"""
import ast
import asyncio
import concurrent.futures
import copy
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sys
import tempfile
import threading
import time
import unittest
import uuid
from diagnostics import log_event, diagnostic_context

SOURCE = Path(os.environ.get('CANVAS_TEST_SOURCE', Path(__file__).resolve().parents[1] / 'main.py'))
TREE = ast.parse(SOURCE.read_text())


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        super().__init__(str(detail))
        self.status_code = status_code


def load(names, env):
    env.setdefault('log_event', log_event)
    env.setdefault('diagnostic_context', diagnostic_context)
    env.setdefault('time', time)
    env.setdefault('contextvars', __import__('contextvars'))
    nodes = [copy.deepcopy(n) for n in TREE.body
             if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name in names]
    for node in nodes:
        node.decorator_list = []
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SOURCE), 'exec'), env)
    return env


class HistoryTests(unittest.TestCase):
    def namespace(self, folder, executor):
        return load({'_load_history_cache_locked', '_write_history_snapshot',
                     '_history_write_finished', '_schedule_history_write_locked', 'save_to_history'}, {
            'os': os, 'json': json, 'time': time, 'HISTORY_FILE': str(Path(folder) / 'history.json'),
            'HISTORY_CACHE': None, 'HISTORY_LOCK': threading.Lock(),
            'HISTORY_WRITE_FUTURE': None, 'HISTORY_WRITE_PENDING': False, 'HISTORY_WRITER': executor,
        })

    def test_completed_future_does_not_deadlock(self):
        class ImmediateExecutor:
            def submit(self, fn, *args):
                future = concurrent.futures.Future()
                fn(*args)
                future.set_result(None)
                return future
        with tempfile.TemporaryDirectory() as folder:
            env = self.namespace(folder, ImmediateExecutor())
            thread = threading.Thread(target=lambda: env['save_to_history']({'id': '完成结果'}), daemon=True)
            thread.start()
            thread.join(0.5)
            self.assertFalse(thread.is_alive(), '已完成 Future 的同步回调不能卡死历史写入')
            self.assertEqual(json.loads(Path(env['HISTORY_FILE']).read_text())[0]['id'], '完成结果')
            self.assertIsNone(env['HISTORY_WRITE_FUTURE'])

    def test_burst_writes_preserve_latest_snapshot_and_coalesce(self):
        started, release = threading.Event(), threading.Event()
        with tempfile.TemporaryDirectory() as folder, concurrent.futures.ThreadPoolExecutor(1) as executor:
            env = self.namespace(folder, executor)
            write = env['_write_history_snapshot']
            snapshots = []
            def paused_write(snapshot):
                snapshots.append(snapshot)
                if len(snapshots) == 1:
                    started.set()
                    self.assertTrue(release.wait(2))
                write(snapshot)
            env['_write_history_snapshot'] = paused_write
            env['save_to_history']({'id': 0})
            self.assertTrue(started.wait(1))
            for number in range(1, 100):
                env['save_to_history']({'id': number})
            release.set()
            deadline = time.monotonic() + 2
            while env['HISTORY_WRITE_FUTURE'] is not None and time.monotonic() < deadline:
                time.sleep(0.005)
            self.assertIsNone(env['HISTORY_WRITE_FUTURE'])
            records = json.loads(Path(env['HISTORY_FILE']).read_text())
            self.assertEqual([r['id'] for r in records], list(range(99, -1, -1)))
            self.assertEqual(len(snapshots), 2)

    def test_failed_writer_allows_next_save(self):
        class RecoveringExecutor:
            calls = 0
            def submit(self, fn, *args):
                self.calls += 1
                future = concurrent.futures.Future()
                if self.calls == 1:
                    future.set_exception(OSError('模拟写入失败'))
                else:
                    fn(*args)
                    future.set_result(None)
                return future
        with tempfile.TemporaryDirectory() as folder:
            env = self.namespace(folder, RecoveringExecutor())
            def saving():
                env['save_to_history']({'id': '首次'})
                env['save_to_history']({'id': '再次'})
            thread = threading.Thread(target=saving, daemon=True)
            thread.start(); thread.join(0.5)
            self.assertFalse(thread.is_alive())
            self.assertEqual([r['id'] for r in json.loads(Path(env['HISTORY_FILE']).read_text())], ['再次', '首次'])


class CanvasTouchTests(unittest.TestCase):
    def test_touch_cannot_overwrite_a_concurrent_save(self):
        loaded, release, edited = threading.Event(), threading.Event(), threading.Event()
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / 'canvas.json'
            file.write_text(json.dumps({'id': 'A', 'nodes': ['旧节点']}))
            lock = threading.RLock()
            def read(_):
                canvas = json.loads(file.read_text())
                if threading.current_thread().name == 'touch':
                    loaded.set()
                    release.wait(2)
                return canvas
            def save(canvas):
                with lock:
                    canvas['updated_at'] = 10
                    file.write_text(json.dumps(canvas))
            env = load({'touch_canvas_record'}, {
                'CANVAS_LOCK': lock, 'load_canvas': read, 'save_canvas': save, 'canvas_record': dict,
            })
            touching = threading.Thread(target=env['touch_canvas_record'], args=('A',), name='touch')
            def editing():
                with lock:
                    canvas = read('A')
                    canvas['nodes'] = ['新节点']
                    save(canvas)
                    edited.set()
            touching.start(); self.assertTrue(loaded.wait(1))
            editor = threading.Thread(target=editing); editor.start()
            edited.wait(0.1)
            release.set(); touching.join(2); editor.join(2)
            self.assertFalse(touching.is_alive() or editor.is_alive())
            self.assertEqual(json.loads(file.read_text())['nodes'], ['新节点'])


class GeminiOutputTests(unittest.IsolatedAsyncioTestCase):
    async def test_concurrent_tasks_only_publish_their_own_images(self):
        with tempfile.TemporaryDirectory() as folder:
            arrived = asyncio.Event()
            task_dirs = []
            async def refs(_):
                return [], []
            async def run(prompt, **kwargs):
                directory = prompt.split('请把最终图片保存到这个本地目录：', 1)[1].splitlines()[0]
                task_dirs.append(directory)
                identity = '甲' if '任务：甲' in prompt else '乙'
                Path(directory, identity + '.png').write_bytes(identity.encode())
                if len(task_dirs) == 2:
                    arrived.set()
                await asyncio.wait_for(arrived.wait(), 1)
                return {'text': '完成'}
            env = load({'generate_gemini_cli_provider_image', 'codex_output_image_files',
                        'codex_output_url_from_path'}, {
                'os': os, 'time': time, 'tempfile': tempfile, 'shutil': shutil, 'uuid': uuid, 're': re,
                'OUTPUT_OUTPUT_DIR': folder, 'gemini_cli_reference_paths': refs, 'run_gemini_cli': run,
                'gemini_cli_image_size_instruction': lambda *a: '保持原分辨率',
                'gemini_cli_executable': lambda: 'fake', 'is_antigravity_cli': lambda _: False,
                'gemini_cli_timeout': lambda: 1, 'GEMINI_CLI_DEFAULT_IMAGE_MODELS': ['fake'],
                'codex_postprocess_image_to_requested_size': lambda *a: '',
                'output_url_for': lambda name, category: '/output/' + name,
                'HTTPException': HTTPException, 'gemini_cli_display_name': lambda: 'Gemini CLI',
            })
            results = await asyncio.gather(*(env['generate_gemini_cli_provider_image'](p, '2048x2048', 'fake') for p in ['甲', '乙']))
            for identity, (_, result) in zip(['甲', '乙'], results):
                self.assertEqual(len(result['images']), 1, '不能认领同一时间其他任务的图片')
                self.assertEqual(Path(folder, result['images'][0].split('/')[-1]).read_bytes(), identity.encode())
            self.assertEqual(len(set(task_dirs)), 2)
            self.assertFalse(any(Path(p).exists() for p in task_dirs))

    async def test_task_internal_symlink_publishes_real_image_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            async def refs(_):
                return [], []
            async def run(prompt, **kwargs):
                directory = prompt.split('请把最终图片保存到这个本地目录：', 1)[1].splitlines()[0]
                Path(directory, 'original.bin').write_bytes(b'original-image-bytes')
                Path(directory, 'result.png').symlink_to(Path(directory, 'original.bin'))
                return {'text': '完成'}
            env = load({'generate_gemini_cli_provider_image', 'codex_output_image_files',
                        'codex_output_url_from_path'}, {
                'os': os, 'time': time, 'tempfile': tempfile, 'shutil': shutil, 'uuid': uuid, 're': re,
                'OUTPUT_OUTPUT_DIR': folder, 'gemini_cli_reference_paths': refs, 'run_gemini_cli': run,
                'gemini_cli_image_size_instruction': lambda *a: '保持原分辨率',
                'gemini_cli_executable': lambda: 'fake', 'is_antigravity_cli': lambda _: False,
                'gemini_cli_timeout': lambda: 1, 'GEMINI_CLI_DEFAULT_IMAGE_MODELS': ['fake'],
                'codex_postprocess_image_to_requested_size': lambda *a: '',
                'output_url_for': lambda name, category: '/output/' + name,
                'HTTPException': HTTPException, 'gemini_cli_display_name': lambda: 'Gemini CLI',
            })
            _, result = await env['generate_gemini_cli_provider_image']('合成图片', '2048x2048', 'fake')
            published = Path(folder, result['images'][0].split('/')[-1])
            self.assertTrue(published.is_file(), '任务目录清理后结果不能成为悬空链接')
            self.assertFalse(published.is_symlink())
            self.assertEqual(published.read_bytes(), b'original-image-bytes')


class CliCleanupTests(unittest.IsolatedAsyncioTestCase):
    async def check_cleanup(self, kind, cancel):
        from types import SimpleNamespace
        processes = []
        spawned = asyncio.Event()
        async def spawn(*args, **kwargs):
            process = await asyncio.create_subprocess_exec(
                sys.executable, '-c', 'import time; time.sleep(60)', **kwargs)
            processes.append(process)
            spawned.set()
            return process
        with tempfile.TemporaryDirectory() as folder:
            env = load({'run_codex_cli', 'run_gemini_cli', 'run_jimeng_cli', '_stop_cli_process'}, {
                'os': os, 'signal': signal, 'tempfile': tempfile, 'BASE_DIR': folder, 'OUTPUT_OUTPUT_DIR': folder,
                'asyncio': SimpleNamespace(create_subprocess_exec=spawn, subprocess=asyncio.subprocess,
                    wait_for=asyncio.wait_for, TimeoutError=asyncio.TimeoutError, CancelledError=asyncio.CancelledError),
                'HTTPException': HTTPException,
                'codex_cli_executable': lambda: 'fake', 'codex_model_for_exec': lambda _: '',
                'gemini_cli_executable': lambda: 'fake', 'is_antigravity_cli': lambda _: False,
                'gemini_cli_model': lambda _: 'fake', 'gemini_cli_display_name': lambda _: 'Gemini CLI',
                'jimeng_cli_executable': lambda: 'fake', 'jimeng_command': lambda args, exe: [exe, *args],
            })
            operation = env['run_' + kind + '_cli']([] if kind == 'jimeng' else '合成测试', timeout=60 if cancel else 0.03)
            task = asyncio.create_task(operation)
            try:
                await asyncio.wait_for(spawned.wait(), 2)
                if cancel:
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await task
                else:
                    with self.assertRaises(HTTPException) as error:
                        await task
                    self.assertEqual(error.exception.status_code, 504)
                self.assertIsNotNone(processes[0].returncode, '结束等待时必须终止并回收直接子进程')
                self.assertEqual(list(Path(folder).glob('codex_last_*')), [])
            finally:
                for process in processes:
                    if process.returncode is None:
                        process.kill()
                    await process.wait()

    async def test_codex_timeout(self):
        await self.check_cleanup('codex', False)

    async def test_codex_cancel(self):
        await self.check_cleanup('codex', True)

    async def test_gemini_timeout(self):
        await self.check_cleanup('gemini', False)

    async def test_gemini_cancel(self):
        await self.check_cleanup('gemini', True)

    async def test_jimeng_timeout(self):
        await self.check_cleanup('jimeng', False)

    async def test_jimeng_cancel(self):
        await self.check_cleanup('jimeng', True)

    @unittest.skipIf(os.name == 'nt', '进程组测试针对 macOS/Linux')
    async def test_timeout_stops_cli_descendants_in_process_group(self):
        from types import SimpleNamespace
        processes = []
        with tempfile.TemporaryDirectory() as folder:
            marker = Path(folder, 'child-finished')
            child_code = 'import time,pathlib; time.sleep(0.25); pathlib.Path(' + repr(str(marker)) + ').write_text("仍存活")'
            async def spawn(*args, **kwargs):
                parent_code = 'import subprocess,sys,time; subprocess.Popen([sys.executable,"-c",' + repr(child_code) + ']); print("ready",flush=True); time.sleep(60)'
                process = await asyncio.create_subprocess_exec(sys.executable, '-c', parent_code, **kwargs)
                processes.append(process)
                await process.stdout.readline()
                return process
            env = load({'run_jimeng_cli', '_stop_cli_process'}, {
                'os': os, 'signal': signal, 'BASE_DIR': folder, 'HTTPException': HTTPException,
                'asyncio': SimpleNamespace(create_subprocess_exec=spawn, subprocess=asyncio.subprocess,
                    wait_for=asyncio.wait_for, TimeoutError=asyncio.TimeoutError, CancelledError=asyncio.CancelledError),
                'jimeng_cli_executable': lambda: 'fake', 'jimeng_command': lambda args, exe: [exe, *args],
            })
            with self.assertRaises(HTTPException):
                await env['run_jimeng_cli']([], timeout=0.03)
            await asyncio.sleep(0.35)
            self.assertFalse(marker.exists(), '超时后同一进程组内的子孙任务不能继续写结果')


if __name__ == '__main__':
    unittest.main()

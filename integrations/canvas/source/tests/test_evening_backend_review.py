"""使用真实临时子进程验证 CLI 检测、帮助和图片助手的超时及取消回收。"""
import ast
import asyncio
import copy
import os
from pathlib import Path
import signal
import sys
import tempfile
import types
import unittest
import uuid

SOURCE = Path(os.environ.get('CANVAS_TEST_SOURCE', Path(__file__).resolve().parents[1] / 'main.py'))
TREE = ast.parse(SOURCE.read_text())


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        super().__init__(str(detail))
        self.status_code = status_code


def load_functions(names, env):
    nodes = [copy.deepcopy(node) for node in TREE.body
             if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names]
    for node in nodes:
        node.decorator_list = []
        for arg in node.args.args + node.args.kwonlyargs:
            arg.annotation = None
        node.returns = None
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SOURCE), 'exec'), env)
    return env


@unittest.skipIf(os.name == 'nt', '本测试验证 macOS/Linux 服务的同组子进程清理')
class CliAuxiliaryCleanupTests(unittest.IsolatedAsyncioTestCase):
    async def check_cleanup(self, function_name, cancel):
        processes, descendants = [], []
        started = asyncio.Event()
        with tempfile.TemporaryDirectory() as folder:
            marker = Path(folder, 'late-output')
            child_code = f'import time,pathlib; time.sleep(0.2); pathlib.Path({str(marker)!r}).write_text("迟到输出")'
            parent_code = (
                'import subprocess,sys,time; '
                f'p=subprocess.Popen([sys.executable,"-c",{child_code!r}]); '
                'print("ready:"+str(p.pid),flush=True); time.sleep(60)'
            )

            async def spawn(*args, **kwargs):
                process = await asyncio.create_subprocess_exec(sys.executable, '-c', parent_code, **kwargs)
                processes.append(process)
                ready = await process.stdout.readline()
                descendants.append(int(ready.decode().strip().split(':')[1]))
                started.set()
                return process

            async def short_wait(awaitable, timeout):
                return await asyncio.wait_for(awaitable, 60 if cancel else 0.02)

            env = load_functions({function_name, '_stop_cli_process', '_communicate_cli_process', 'codex_decode_output'}, {
                'asyncio': types.SimpleNamespace(create_subprocess_exec=spawn, subprocess=asyncio.subprocess,
                    wait_for=short_wait, TimeoutError=asyncio.TimeoutError, CancelledError=asyncio.CancelledError),
                'os': os, 'signal': signal, 'BASE_DIR': folder, 'OUTPUT_OUTPUT_DIR': folder,
                'HTTPException': HTTPException, 'uuid': uuid,
                'codex_cli_executable': lambda: '临时 CLI',
                'gpt_image_2_skill_executable': lambda: '临时图片助手',
                'gemini_cli_executable': lambda: '临时 CLI',
                'gemini_cli_display_name': lambda *args: '临时 CLI',
                'is_antigravity_cli': lambda *args: True,
                'gpt_image_2_skill_auth_file': lambda: '',
                'gpt_image_2_skill_auth_json': lambda *args: {},
                'gpt_image_2_skill_provider_args': lambda *args: ([], 'openai'),
                'gpt_image_2_skill_api_key': lambda *args: '',
                'gpt_image_2_skill_prompt_arg': lambda *args: '合成验证',
                'gpt_image_2_skill_model_arg': lambda *args: 'synthetic',
                'gpt_image_2_skill_size_arg': lambda *args: '1024x1024',
                'codex_timeout': lambda: 1,
            })
            if function_name.endswith('_help'):
                call = env[function_name](types.SimpleNamespace(command=''))
            elif function_name.endswith('_status'):
                call = env[function_name]()
            else:
                call = env[function_name]('合成验证', '1024x1024', 'synthetic')
            task = asyncio.create_task(call)
            try:
                await asyncio.wait_for(started.wait(), 2)
                if cancel:
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await task
                else:
                    try:
                        result = await task
                    except (asyncio.TimeoutError, HTTPException):
                        pass
                    else:
                        self.assertFalse(result.get('installed', True))
                self.assertIsNotNone(processes[0].returncode, '请求结束后直接 CLI 子进程必须已回收')
                await asyncio.sleep(0.25)
                self.assertFalse(marker.exists(), '请求结束后 CLI 后代不能继续写入结果')
            finally:
                if not task.done():
                    task.cancel()
                for pid in descendants:
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                for process in processes:
                    if process.returncode is None:
                        process.kill()
                    await process.wait()

    async def test_codex_status_timeout(self):
        await self.check_cleanup('codex_status', False)

    async def test_codex_status_cancel(self):
        await self.check_cleanup('codex_status', True)

    async def test_codex_help_timeout(self):
        await self.check_cleanup('codex_help', False)

    async def test_codex_help_cancel(self):
        await self.check_cleanup('codex_help', True)

    async def test_gemini_status_timeout(self):
        await self.check_cleanup('gemini_cli_status', False)

    async def test_gemini_status_cancel(self):
        await self.check_cleanup('gemini_cli_status', True)

    async def test_gemini_help_timeout(self):
        await self.check_cleanup('gemini_cli_help', False)

    async def test_gemini_help_cancel(self):
        await self.check_cleanup('gemini_cli_help', True)

    async def test_image_helper_timeout(self):
        await self.check_cleanup('generate_codex_provider_image_via_gpt_image_2_skill', False)

    async def test_image_helper_cancel(self):
        await self.check_cleanup('generate_codex_provider_image_via_gpt_image_2_skill', True)


if __name__ == '__main__':
    unittest.main()

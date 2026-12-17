"""只用合成流执行画布副本的真实聊天函数，不调用模型。"""
import ast
import copy
import json
from pathlib import Path
import types
import unittest
import uuid

SOURCE = Path(__file__).resolve().parents[1] / 'integrations/canvas/runtime-source/main.py'


class CanvasChatStreamTests(unittest.IsolatedAsyncioTestCase):
    async def run_stream(self, rows):
        saved, logs, posts = [], [], []
        class HTTPError(Exception):
            pass
        class RemoteProtocolError(HTTPError):
            pass
        class Stream:
            status_code = 200
            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass
            async def aiter_lines(self):
                for row in rows:
                    yield 'data: ' + (row if isinstance(row, str) else json.dumps(row))
        class Client:
            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass
            def stream(self, *args, **kwargs): posts.append(args); return Stream()
        httpx = types.SimpleNamespace(HTTPError=HTTPError, RemoteProtocolError=RemoteProtocolError, AsyncClient=lambda **_: Client())
        env = dict(json=json, uuid=uuid, httpx=httpx, Header=lambda **_: None,
            safe_user_id=lambda *_: 'synthetic-user', new_conversation=lambda *_: {'id': 'synthetic-chat', 'messages': []},
            display_title=lambda text: text, now_ms=lambda: 1, save_conversation=lambda uid, value: saved.append(copy.deepcopy(value)),
            get_api_provider=lambda _: {}, is_codex_provider=lambda _: False, is_gemini_cli_provider=lambda _: False,
            resolve_chat_provider=lambda *_: ('https://synthetic.invalid', {}, 'synthetic-model'), MAX_HISTORY_MESSAGES=30,
            chat_system_prompt=lambda _: '', upstream_message_from_record=lambda value: value, AI_REQUEST_TIMEOUT=30,
            chat_request_body=lambda *args, **kwargs: {}, log_net_error=lambda *args, **kwargs: logs.append({'reason': 'transport'}),
            log_event=lambda *args, **kwargs: logs.append({key: value for key, value in kwargs.items() if key != 'error'}),
            chat_hit_length_limit=lambda _: False, merge_chat_usages=lambda _: {},
            StreamingResponse=lambda iterator, **kwargs: iterator, sse_event=lambda value: value)
        names = {'chat_stream', 'text_delta_from_chat_chunk', 'chat_finish_reason', 'continuation_delta',
                 'unwrap_apimart_response', 'chat_stream_provider_error', 'ChatStreamProviderError'}
        nodes = []
        for node in ast.parse(SOURCE.read_text()).body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name in names:
                if not isinstance(node, ast.ClassDef):
                    node.decorator_list = []; node.returns = None
                    for arg in node.args.args: arg.annotation = None
                nodes.append(node)
        exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SOURCE), 'exec'), env)
        payload = types.SimpleNamespace(mode='chat', provider='synthetic', model='', ms_model='', conversation_id='', message='合成问题', reference_images=[])
        stream = await env['chat_stream'](payload, object(), '')
        return saved, [event async for event in stream], logs, posts

    async def test_http200_stream_error_is_reported_as_provider_failure_not_transport_eof(self):
        rows = [{'choices': [{'index': 0, 'delta': {'role': 'assistant'}, 'finish_reason': None}]},
                {'error': {'code': 'invalid_api_key', 'message': 'PRIVATE_KEY_AND_PROMPT'}}]
        saved, events, logs, posts = await self.run_stream(rows)
        self.assertEqual([row['type'] for row in events], ['meta', 'error'])
        self.assertIn('认证', events[-1]['detail'])
        self.assertNotIn('连接中断', events[-1]['detail'])
        self.assertNotIn('PRIVATE', json.dumps(events))
        self.assertEqual(logs[-1]['reason'], 'authentication_failed')
        self.assertEqual(len(saved[-1]['messages']), 1)
        self.assertEqual(len(posts), 1)

    async def test_partial_provider_error_preserves_real_text_once_and_never_completes(self):
        saved, events, logs, posts = await self.run_stream([
            {'choices': [{'delta': {'content': '已收到正文'}}]},
            {'error': {'type': 'rate_limit_exceeded', 'message': 'PRIVATE_QUOTA_DETAILS'}}, '[DONE]'])
        self.assertEqual([row['type'] for row in events], ['meta', 'delta', 'error'])
        partial = saved[-1]['messages'][-1]
        self.assertEqual(partial['content'], '已收到正文')
        self.assertTrue(partial['incomplete'])
        self.assertEqual(partial['finish_reason'], 'provider_error')
        self.assertIn('限流', events[-1]['detail'])
        self.assertEqual(len(posts), 1)

    async def test_unknown_error_is_safe_and_missing_terminal_still_fails(self):
        _, events, _, _ = await self.run_stream([{'error': {'code': 'PRIVATE_CODE', 'message': 'PRIVATE_MESSAGE'}}])
        self.assertIn('模型服务', events[-1]['detail'])
        self.assertNotIn('PRIVATE', json.dumps(events))
        _, events, _, _ = await self.run_stream([{'choices': [{'delta': {'content': '未完成正文'}}]}])
        self.assertEqual(events[-1]['type'], 'error')
        self.assertIn('连接中断', events[-1]['detail'])
        _, events, _, _ = await self.run_stream([{'choices': [{'delta': {'content': '完整正文'}, 'finish_reason': 'stop'}]}])
        self.assertEqual(events[-1]['type'], 'done')


if __name__ == '__main__':
    unittest.main()

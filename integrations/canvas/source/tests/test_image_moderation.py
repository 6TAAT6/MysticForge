"""执行真实图像请求分支，审核拒绝必须停止并准确说明原因。全部使用合成响应。"""
import json
from pathlib import Path
import tempfile
import unittest
import ast
import diagnostics

from test_image_retry_integration import HTTPException, Response, namespace


REQUEST_ID = 'ed2e4880-0074-487a-af28-314de4248d1f'


class ImageModerationTests(unittest.IsolatedAsyncioTestCase):
    async def test_refusal_writes_safe_task_diagnostic_once(self):
        async def send(url, kwargs):
            return Response(400, {'error': {'code': 'moderation_blocked', 'message': 'PRIVATE PROMPT'}})
        env = namespace(send)
        with tempfile.TemporaryDirectory() as folder:
            diagnostics.configure_diagnostics(folder)
            env['log_event'] = diagnostics.log_event
            try:
                with diagnostics.diagnostic_context(task_id='test-moderation-task'):
                    with self.assertRaises(HTTPException):
                        await env['generate_ai_image']('PRIVATE PROMPT', '1024x1024', 'high', 'image-model')
            finally:
                diagnostics.shutdown_diagnostics()
            rows = diagnostics.query_events(folder)
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]['event'], 'upstream.rejected')
            self.assertEqual(rows[0]['task_id'], 'test-moderation-task')
            self.assertEqual(rows[0]['reason'], 'content_moderation')
            self.assertEqual(rows[0]['attempt'], 1)
            self.assertFalse(rows[0]['retryable'])
            self.assertNotIn('PRIVATE PROMPT', json.dumps(rows))

    async def test_responses_stream_refusal_does_not_post_nonstream_fallback(self):
        class Stream:
            status_code = 400
            headers = {'content-type':'application/json'}
            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass
            async def aread(self):
                return json.dumps({'error':{'code':'moderation_blocked'}}).encode()
        class Client:
            def stream(self, *args, **kwargs): return Stream()
        env = namespace(None)
        env['httpx'].Request = lambda *args: None
        calls = []
        async def fallback(*args, **kwargs):
            calls.append('non_stream')
            return Response()
        env['post_image_with_retries'] = fallback
        tree = ast.parse((Path(__file__).resolve().parents[1] / 'main.py').read_text())
        node = next(n for n in tree.body if isinstance(n, ast.AsyncFunctionDef) and n.name == 'post_openai_responses_stream')
        exec(compile(ast.Module(body=[node], type_ignores=[]), 'main.py', 'exec'), env)
        with self.assertRaises(HTTPException) as failure:
            await env['post_openai_responses_stream'](Client(), 'https://gateway.invalid/v1/responses', {}, {})
        self.assertIn('上游内容审核未通过', failure.exception.detail)
        self.assertEqual(calls, [])

    async def test_explicit_moderation_reports_category_without_fallback_or_retries(self):
        for gpt_model in (True, False):
            with self.subTest(gpt_model=gpt_model), tempfile.TemporaryDirectory() as folder:
                calls = []
                image = Path(folder) / 'reference.png'
                image.write_bytes(b'CONTROLLED_REFERENCE')

                async def send(url, kwargs):
                    calls.append(url)
                    return Response(400, {'error': {'code': 'moderation_blocked',
                        'message': f'Your request was rejected by the safety system. request ID {REQUEST_ID}. safety_violations=[sexual].',
                        'type': 'image_generation_user_error'}})

                env = namespace(send)
                env['is_gpt_image_2_model'] = lambda _: gpt_model
                env['reference_to_data_url'] = lambda *args, **kwargs: 'data:image/png;base64,VEVTVA=='
                with self.assertRaises(HTTPException) as failure:
                    await env['generate_ai_image']('受控样例', '1024x1024', 'high', 'image-model',
                        reference_images=[{'url': str(image)}])
                self.assertEqual(failure.exception.status_code, 400)
                self.assertIn('上游内容审核未通过', failure.exception.detail)
                self.assertIn('性相关内容', failure.exception.detail)
                self.assertIn(REQUEST_ID, failure.exception.detail)
                self.assertNotIn('已扣费', failure.exception.detail)
                self.assertEqual(calls, ['https://gateway.invalid/v1/images/edits'])

    async def test_text_to_image_moderation_is_also_terminal(self):
        calls = []

        async def send(url, kwargs):
            calls.append(url)
            return Response(403, {'error': {'code': 'moderation_blocked', 'message': 'Blocked'}})

        env = namespace(send)
        with self.assertRaises(HTTPException) as failure:
            await env['generate_ai_image']('受控样例', '1024x1024', 'high', 'image-model')
        self.assertIn('上游内容审核未通过', failure.exception.detail)
        self.assertNotIn('性相关内容', failure.exception.detail)
        self.assertEqual(len(calls), 1)

    async def test_low_moderation_is_scoped_to_selected_provider_and_models(self):
        tree = ast.parse((Path(__file__).resolve().parents[1] / 'main.py').read_text())
        predicate = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == 'is_gpt_image_2_model')
        cases = [
            ('custom-api-9', 'gpt-image-2', 'low'),
            ('custom-api-9', 'gpt-image-2.5-sunburst', 'low'),
            ('custom-api-9', 'gpt-image-2.5-flare', 'low'),
            ('other-provider', 'gpt-image-2.5-sunburst', None),
            ('custom-api-9', 'dall-e-3', None),
        ]
        with tempfile.TemporaryDirectory() as folder:
            image = Path(folder) / 'reference.png'
            mask = Path(folder) / 'reference_mask.png'
            image.write_bytes(b'CONTROLLED_REFERENCE')
            mask.write_bytes(b'CONTROLLED_MASK')
            for provider_id, model, expected in cases:
                for edit in (False, True):
                    with self.subTest(provider=provider_id, model=model, edit=edit):
                        calls = []

                        async def send(url, kwargs):
                            bodies = [(key, value[1].read()) for key, value in kwargs.get('files', [])]
                            calls.append((url, kwargs.get('data') if edit else kwargs['json'], bodies))
                            return Response()

                        env = namespace(send)
                        env['get_api_provider'] = lambda _: {'id': provider_id, 'base_url': 'https://gateway.invalid/v1'}
                        exec(compile(ast.Module(body=[predicate], type_ignores=[]), 'main.py', 'exec'), env)
                        refs = [{'url': str(image)}, {'url': str(mask), 'role': 'mask'}] if edit else None
                        await env['generate_ai_image']('普通受控样例', '1024x1024', 'high', model,
                            reference_images=refs, provider_id=provider_id)
                        self.assertEqual(len(calls), 1)
                        url, fields, bodies = calls[0]
                        self.assertTrue(url.endswith('/images/edits' if edit else '/images/generations'))
                        self.assertEqual(fields.get('moderation'), expected)
                        self.assertEqual(fields['model'], model)
                        self.assertEqual(fields['quality'], 'high')
                        if edit:
                            self.assertEqual(bodies, [('image', b'CONTROLLED_REFERENCE'), ('mask', b'CONTROLLED_MASK')])
                        if expected is None:
                            self.assertNotIn('moderation', fields)

    def test_only_explicit_error_is_classified_and_no_raw_body_is_exposed(self):
        helper = namespace(None).get('image_moderation_error_detail')
        self.assertIsNotNone(helper)
        self.assertEqual(helper('not JSON'), '')
        self.assertEqual(helper(json.dumps({'error': {'code': 'invalid_size', 'message': 'sexual is a word in context'}})), '')
        text = helper(json.dumps({'error': {'code': 'moderation_blocked', 'message': 'PRIVATE PROMPT',
            'safety_violations': ['sexual'], 'request_id': REQUEST_ID}}))
        self.assertIn('性相关内容', text)
        self.assertIn(REQUEST_ID, text)
        self.assertNotIn('PRIVATE PROMPT', text)
        self.assertNotIn('Azure', text)
        self.assertEqual(helper('x' * 65537), '')


if __name__ == '__main__':
    unittest.main()

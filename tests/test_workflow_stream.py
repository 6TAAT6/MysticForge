"""逐字节合成事件验证流式正文，不请求任何模型。"""
import importlib
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from workflow_backend import ProviderError


class WorkflowStreamTests(unittest.TestCase):
    def parser(self, mode='codex_responses', content_type='text/event-stream'):
        try:
            parser = importlib.import_module('workflow_stream').ProviderResponse
        except ImportError:
            self.fail('需要增量事件解析器，在终态前发布已收到的正文。')
        deltas = []
        return parser(content_type, mode, on_delta=deltas.append), deltas

    def feed_bytes(self, parser, raw):
        for byte in raw:
            parser.feed(bytes([byte]))

    def test_utf8_crlf_multiline_event_and_reasoning_are_handled_incrementally(self):
        parser, deltas = self.parser()
        wire = ('\ufeff: 心跳\r\n\r\nevent: response.output_text.delta\r\n'
                'data: {"delta":\r\ndata: "第一段中文🙂"}\r\n\r\n'
                'data: {"type":"response.reasoning_text.delta","delta":"不公开思考"}\r\n\r\n')
        self.feed_bytes(parser, wire.encode())
        self.assertEqual(deltas, ['第一段中文🙂'])
        self.feed_bytes(parser, b'data: {"type":"response.output_text.delta","delta":"B"}\n\n')
        self.assertEqual(''.join(deltas), '第一段中文🙂B')
        terminal = {'type': 'response.completed', 'response': {'status': 'completed', 'output': [
            {'type': 'message', 'content': [{'type': 'output_text', 'text': '第一段中文🙂B'}]}]}}
        self.feed_bytes(parser, ('data: ' + json.dumps(terminal) + '\r\n\r\n').encode())
        self.assertEqual(parser.finish(), '第一段中文🙂B')
        self.assertEqual(''.join(deltas), '第一段中文🙂B')

    def test_chat_only_choice_zero_content_is_previewed_and_terminal_is_required(self):
        parser, deltas = self.parser('chat_completions')
        first = {'choices': [{'index': 0, 'delta': {'content': '正文', 'reasoning_content': '隐藏'}},
                             {'index': 1, 'delta': {'content': '另一候选'}}]}
        self.feed_bytes(parser, ('data: ' + json.dumps(first) + '\r\r').encode())
        parser.feed(b'\n')
        self.assertEqual(deltas, ['正文'])
        with self.assertRaisesRegex(ProviderError, '未完成'):
            parser.finish()
        parser, deltas = self.parser('chat_completions')
        parser.feed(('data: ' + json.dumps(first) + '\n\n' +
                     'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n').encode())
        self.assertEqual(parser.finish(), '正文')

    def test_failed_terminal_keeps_emitted_preview_without_returning_success(self):
        parser, deltas = self.parser()
        parser.feed('data: {"type":"response.output_text.delta","delta":"尚未完成的正文"}\n\n'.encode())
        with self.assertRaises(ProviderError) as error:
            parser.feed(b'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n')
        self.assertEqual(error.exception.code, 'output_limit')
        self.assertEqual(deltas, ['尚未完成的正文'])

    def test_json_fallback_and_split_stream_sniffing_preserve_completed_content(self):
        parser, deltas = self.parser(content_type='application/json')
        self.feed_bytes(parser, b'  data: {"type":"response.output_text.delta","delta":"A"}\n\n')
        parser.feed(b'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n')
        self.assertEqual(parser.finish(), 'A')
        self.assertEqual(deltas, ['A'])
        parser, deltas = self.parser('chat_completions', 'application/json')
        self.feed_bytes(parser, json.dumps({'choices': [{'message': {'content': '完整非流式正文'}, 'finish_reason': 'stop'}]}).encode())
        self.assertEqual(deltas, [])
        self.assertEqual(parser.finish(), '完整非流式正文')


if __name__ == '__main__':
    unittest.main()

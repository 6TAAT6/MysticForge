"""增量解码模型事件，只发布正文；完整终态仍由统一校验器判定。"""

import codecs
import json
import re

from workflow_backend import MAX_RESPONSE_BYTES, ProviderError, _response_terminal, _response_text


class ProviderResponse:
    def __init__(self, content_type, api_mode, diagnostic_sink=None, on_delta=None):
        self.mode, self.diagnostic_sink, self.on_delta = api_mode, diagnostic_sink, on_delta
        self.decoder = codecs.getincrementaldecoder('utf-8-sig')()
        self.streaming = True if 'text/event-stream' in content_type.lower() else None
        self.pending, self.data, self.event_name = '', [], ''
        self.chunks, self.final, self.completed = [], '', False
        self.bytes = 0

    def _append(self, text):
        if not text:
            return
        text.encode('utf-8')
        self.chunks.append(text)
        if self.on_delta is not None:
            self.on_delta(text)

    def _event(self):
        data, name = '\n'.join(self.data), self.event_name
        self.data, self.event_name = [], ''
        if not data or data == '[DONE]':
            return
        event = json.loads(data)
        if self.mode == 'codex_responses':
            kind = event.get('type') or name
            if kind in {'response.failed', 'response.incomplete', 'error'}:
                outer_error = event.get('error') if isinstance(event.get('error'), dict) else event
                _response_terminal(kind, event.get('response'), outer_error, self.diagnostic_sink)
            if kind == 'response.output_text.delta' and isinstance(event.get('delta'), str) and not self.completed:
                self._append(event['delta'])
            if kind == 'response.completed':
                response = event.get('response', {})
                _response_terminal(kind, response, diagnostic_sink=self.diagnostic_sink)
                self.final, self.completed = _response_text(response), True
        else:
            if event.get('error'):
                raise ProviderError('模型服务未能完成请求，请稍后重试。')
            for choice in event.get('choices', []):
                if choice.get('index', 0) != 0:
                    continue
                content = choice.get('delta', {}).get('content')
                if isinstance(content, str) and not self.completed:
                    self._append(content)
                reason = choice.get('finish_reason')
                if reason in {'stop', 'end_turn'}:
                    self.completed = True
                elif reason:
                    raise ProviderError('模型输出未完整完成，请缩小本次生成范围后重试。')

    def _line(self, line):
        if not line:
            self._event()
            return
        if line.startswith(':'):
            return
        field, _, value = line.partition(':')
        if value.startswith(' '):
            value = value[1:]
        if field == 'data':
            self.data.append(value)
        elif field == 'event':
            self.event_name = value

    def _consume(self, final=False):
        if self.streaming is None:
            candidate = self.pending.lstrip()
            prefixes = ('data:', 'event:', ':', 'id:', 'retry:')
            if not final and (not candidate or any(prefix.startswith(candidate) for prefix in prefixes)):
                return
            self.streaming = candidate.startswith(prefixes)
            if self.streaming:
                self.pending = candidate
        if not self.streaming:
            return
        while match := re.search(r'\r\n|\r|\n', self.pending):
            # CRLF 可能恰好跨两个网络块；不能把其尾部 LF 当成空事件。
            if not final and match.group() == '\r' and match.end() == len(self.pending):
                break
            line, self.pending = self.pending[:match.start()], self.pending[match.end():]
            self._line(line)
        if final:
            if self.pending:
                self._line(self.pending)
                self.pending = ''
            self._event()

    def feed(self, chunk):
        try:
            self.bytes += len(chunk)
            if self.bytes > MAX_RESPONSE_BYTES:
                raise ProviderError('模型响应超过安全大小上限，本次任务未完成。')
            self.pending += self.decoder.decode(chunk)
            self._consume()
        except (ValueError, KeyError, IndexError, TypeError, AttributeError, UnicodeError):
            raise ProviderError('模型返回内容无法解析，本次任务未完成。') from None

    def finish(self):
        try:
            self.pending += self.decoder.decode(b'', final=True)
            self._consume(final=True)
            if self.streaming:
                if not self.completed:
                    raise ProviderError('模型连接在完整结果返回前结束，本次任务未完成。')
                result = self.final or ''.join(self.chunks)
            else:
                parsed = json.loads(self.pending)
                if self.mode == 'codex_responses':
                    _response_terminal('response.json', parsed, diagnostic_sink=self.diagnostic_sink)
                    result = _response_text(parsed)
                else:
                    choice = parsed['choices'][0]
                    if choice.get('finish_reason') not in {'stop', 'end_turn'}:
                        raise ProviderError('模型输出未完整完成，请缩小本次生成范围后重试。')
                    result = choice['message']['content']
            if not isinstance(result, str) or not result.strip() or len(result.encode('utf-8')) > MAX_RESPONSE_BYTES:
                raise ProviderError('模型没有返回可用正文，或正文超过安全长度上限。')
            return result.strip()
        except (ValueError, KeyError, IndexError, TypeError, AttributeError, UnicodeError):
            raise ProviderError('模型返回内容无法解析，本次任务未完成。') from None

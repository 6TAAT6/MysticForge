"""只重试明确未受理的上游请求，避免重复生成或计费。

调用方提供一次请求的 send；文件必须在每次 send 中从原字节重新构造。
连接异常类型由调用方显式传入，模块本身不依赖特定 HTTP 客户端。
"""
import asyncio
from contextvars import ContextVar
from email.utils import parsedate_to_datetime
from itertools import islice
import json
import math
import random
import re
import time

from diagnostics import log_event


_MAX_ERROR_BYTES = 64 * 1024
_MAX_WAIT_SECONDS = 60
_retry_active = ContextVar('canvas_upstream_retry_active', default=False)


def is_concurrency_rejection(response):
    if response.status_code != 429:
        return False
    try:
        # 只看已缓冲的错误体，不读取或消耗流式响应。
        content = response.content
        if not isinstance(content, bytes) or len(content) > _MAX_ERROR_BYTES:
            return False
        payload = json.loads(content)
    except (ValueError, UnicodeError, RecursionError, RuntimeError, AttributeError):
        return False
    error = payload.get('error') if isinstance(payload, dict) else None
    return isinstance(error, dict) and error.get('code') == 'gateway_concurrency_limit'


def _retry_after_seconds(response):
    raw = response.headers.get('Retry-After')
    if not isinstance(raw, str):
        return None
    if len(raw) > 128:
        # 无法有界解析的等待要求保守结束，不能退回短等待后提前请求。
        return math.inf
    raw = raw.strip()
    if re.fullmatch(r'[0-9]+', raw):
        return int(raw)
    try:
        target = parsedate_to_datetime(raw)
        if target.tzinfo is None:
            return None
        return max(0, target.timestamp() - time.time())
    except (TypeError, ValueError, OverflowError):
        return None


def _connection_reason(error):
    # 类型是否允许重试已由显式元组判定；这里只生成无敏感内容的分类标签。
    names = {cls.__name__ for cls in type(error).__mro__}
    if 'ConnectTimeout' in names:
        return 'connect_timeout'
    if 'PoolTimeout' in names:
        return 'pool_timeout'
    return 'connect_error'


async def request_with_safe_retries(send, *, method='POST', retry_delays=(5, 15, 30),
                                   connect_retry_exceptions=(), log=log_event):
    """最多追加三次请求；最后的响应或异常原样交还调用方处理。

    只有 429/gateway_concurrency_limit 和调用方列明的建连前异常可重试。
    读取超时、写入失败、普通限额错误及 5xx 均不能证明上游没有受理。
    Retry-After 是最短等待时间；超过一分钟则结束，不能截短后提前请求。
    """
    if _retry_active.get():
        # 包装层误嵌套时，由最外层统一控制次数，避免四次乘四次。
        return await send()
    delays = tuple(islice(retry_delays, 3))
    if any(type(delay) not in (int, float) or not math.isfinite(delay)
           or not 0 <= delay <= _MAX_WAIT_SECONDS for delay in delays):
        raise ValueError('重试等待时间必须在 0 到 60 秒之间')
    token = _retry_active.set(True)
    try:
        for attempt in range(len(delays) + 1):
            response = None
            try:
                response = await send()
            except connect_retry_exceptions as error:
                if attempt == len(delays):
                    raise
                reason = _connection_reason(error)
            else:
                if attempt == len(delays) or not is_concurrency_rejection(response):
                    return response
                reason = 'concurrency_limit'

            wait_seconds = delays[attempt]
            if response is not None:
                retry_after = _retry_after_seconds(response)
                if retry_after is not None:
                    if retry_after > _MAX_WAIT_SECONDS:
                        return response
                    wait_seconds = max(wait_seconds, retry_after)
                await response.aclose()
            wait_seconds = min(_MAX_WAIT_SECONDS, wait_seconds + random.uniform(0, 0.5))
            fields = {'method': method.upper(), 'reason': reason,
                      'attempt': attempt + 2, 'wait_ms': wait_seconds * 1000}
            if response is not None:
                fields['status'] = response.status_code
            log('upstream.retry', level='WARNING', **fields)
            await asyncio.sleep(wait_seconds)
    finally:
        _retry_active.reset(token)

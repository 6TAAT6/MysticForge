"""为图片成品处理提供独立、有界的线程执行，保持原始图片字节。"""
import asyncio
import base64
import contextvars
import functools
import os
import time
import uuid
import weakref
from concurrent.futures import ThreadPoolExecutor

from diagnostics import log_event


_WORKERS = 4
_EXECUTOR = ThreadPoolExecutor(max_workers=_WORKERS, thread_name_prefix='image-output')
_LOOP_SLOTS = weakref.WeakKeyDictionary()
_ACTIVE_FUTURES = set()
_WAITING = 0


def active_image_work_count():
    """供停服排空核验，包含取消等待后仍在执行的写盘。"""
    return len(_ACTIVE_FUTURES) + _WAITING


async def drain_image_work():
    """等待已进入成品处理的工作实际完成，不取消正在写盘的线程。"""
    while active_image_work_count():
        pending = tuple(_ACTIVE_FUTURES)
        if pending:
            await asyncio.gather(*(asyncio.shield(future) for future in pending), return_exceptions=True)
        else:
            await asyncio.sleep(0.01)


async def run_image_work(function, *args):
    global _WAITING
    # 只限制本地成品处理；不改变生成请求、批量数或模型并发。
    loop = asyncio.get_running_loop()
    slots = _LOOP_SLOTS.get(loop)
    if slots is None:
        slots = _LOOP_SLOTS[loop] = asyncio.Semaphore(_WORKERS)
    _WAITING += 1
    try:
        await slots.acquire()
    finally:
        _WAITING -= 1
    try:
        context = contextvars.copy_context()
        future = loop.run_in_executor(_EXECUTOR, context.run, functools.partial(function, *args))
        _ACTIVE_FUTURES.add(future)
    except BaseException:
        slots.release()
        raise

    def settled(done):
        # 取消等待者不能提前释放仍在写盘的槽位，也不把后台写入认作业务完成。
        slots.release()
        _ACTIVE_FUTURES.discard(done)
        if not done.cancelled():
            done.exception()

    future.add_done_callback(settled)
    return await asyncio.shield(future)


def write_image_payload(path, payload, encoded=False):
    started = time.monotonic()
    temporary = f'{path}.{uuid.uuid4().hex}.part'
    try:
        data = base64.b64decode(payload) if encoded else payload
        # 同目录替换；失败时不会让半张图片以正式文件名出现。
        with open(temporary, 'xb') as output:
            output.write(data)
            output.flush()
        os.replace(temporary, path)
        log_event('image.output_stored', stage='write', byte_count=len(data),
                  duration_ms=(time.monotonic() - started) * 1000)
    except Exception as exc:
        log_event('image.output_failed', level='ERROR', stage='write', error=exc,
                  reason='storage_io' if isinstance(exc, OSError) else 'image_decode',
                  duration_ms=(time.monotonic() - started) * 1000)
        raise
    finally:
        try:
            os.remove(temporary)
        except FileNotFoundError:
            pass

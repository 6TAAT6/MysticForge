"""可降级的结构化诊断日志，不接收正文、凭据或异常原文。

请求上下文在入队前复制，后台线程仅处理已过滤的 JSON 行。
日志上限为单文件 10 MiB、5 个轮转副本，并按日轮转且最长保留 14 天。
"""
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timedelta, timezone
import json
import math
import os
from pathlib import Path
import queue
import re
import stat
import sys
import threading
import time

_DEFAULT_DIR = Path(__file__).resolve().parent / 'diagnostic-logs'
_FILENAME = 'events.jsonl'
_RETENTION_SECONDS = 14 * 24 * 60 * 60
_MAX_RECORD_BYTES = 16 * 1024
_MAX_QUERY_BYTES = 64 * 1024 * 1024
_MAX_QUERY_LINES = 50000
_LEVELS = {'DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL'}
_ID_FIELDS = {'request_id', 'operation_id', 'user_id', 'canvas_id', 'node_id',
              'task_id', 'provider_id', 'image_id', 'document_id', 'workflow_id',
              'client_id', 'session_id', 'parent_request_id', 'upstream_task_id'}
_LABEL_FIELDS = {'stage', 'source', 'reason', 'operation', 'protocol', 'error_code',
                 'save_result', 'transport', 'component'}
_INT_FIELDS = {'node_count', 'connection_count', 'attempt', 'output_count',
               'input_count', 'item_count', 'success_count', 'failure_count',
               'retry_count', 'byte_count', 'version', 'expected_version',
               'actual_version', 'queue_depth', 'line', 'column', 'bytes_written'}
_FLOAT_FIELDS = {'duration_ms', 'elapsed_ms', 'wait_ms', 'queue_ms', 'lock_wait_ms',
                 'read_ms', 'prepare_ms', 'persist_ms', 'serialize_ms', 'write_ms', 'index_ms'}
_BOOL_FIELDS = {'retryable', 'cancelled', 'sampled', 'has_upstream_task'}
_FILTER_FIELDS = {'level', 'event', 'request_id', 'operation_id', 'user_id',
                  'canvas_id', 'node_id', 'task_id', 'provider_id', 'status',
                  'source', 'stage', 'model', 'image_id', 'document_id', 'workflow_id'}
_ID_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}\Z')
_LABEL_RE = re.compile(r'[A-Za-z][A-Za-z0-9_.-]{0,79}\Z')
_EVENT_RE = re.compile(r'[a-z][a-z0-9_.]{0,79}\Z')
_MODEL_RE = re.compile(r'[\w][\w ./@:+-]{0,127}\Z', re.UNICODE)
_HOST_RE = re.compile(r'(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9a-fA-F:]{2,39}\])(?::[0-9]{1,5})?\Z')
_ROUTE_RE = re.compile(r'/[A-Za-z0-9_./{}:-]{0,191}\Z')
_SECRET_RE = re.compile(r'(?:^|[\s/:])(?:bearer|basic)(?:[\s:_-]|$)|^sk[-_]|api[_-]?key[=:]|token[=:]', re.I)
_CLIENT_ERROR_TYPES = frozenset({
    'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError',
    'EvalError', 'AggregateError', 'DOMException', 'AbortError', 'DataCloneError',
    'InvalidStateError', 'NetworkError', 'QuotaExceededError', 'NotAllowedError',
    'NotFoundError', 'SecurityError', 'TimeoutError', 'OperationError', 'NotSupportedError',
    'StringRejection', 'UnknownRejection',
})
_CLIENT_SCRIPT_PATHS = frozenset(
    ['/static/' + name + '.html' for name in (
        'angle', 'api-settings', 'asset-manager', 'canvas-list', 'canvas', 'comfyui-settings',
        'enhance', 'gpt-chat', 'index', 'klein', 'login', 'online', 'smart-canvas',
        'user-management', 'video-stylize', 'zimage')]
    + ['/static/js/' + name + '.js' for name in (
        'admin-live-stats', 'api-settings', 'asset-manager', 'canvas-list', 'canvas',
        'comfyui-settings', 'diagnostics', 'history-bulk-manager', 'i18n-core', 'i18n',
        'image-preview', 'ltx-director-timeline', 'release-notice', 'smart-canvas',
        'theme', 'touch-mouse', 'video-stylize')]
    + ['/static/js/i18n/' + name + '.js' for name in (
        'api-settings', 'canvas', 'comfyui-settings', 'common', 'smart-canvas', 'studio', 'validate-i18n')]
    + ['/static/vendor/js/' + name + '.js' for name in ('lucide', 'tailwindcss-cdn', 'three-0.160.0.module')]
)
_CLIENT_SCRIPTS = _CLIENT_SCRIPT_PATHS | frozenset(path.rsplit('/', 1)[-1] for path in _CLIENT_SCRIPT_PATHS)
_context = ContextVar('canvas_diagnostic_context', default=None)
_manager_lock = threading.Lock()
_writer = None
_last_writer = None
_configuration_error = None


def _safe_string(value, pattern):
    return (value if isinstance(value, str) and len(value) <= 256
            and pattern.fullmatch(value) and not _SECRET_RE.search(value) else None)


def _client_frames(value):
    """浏览器帧只保留已知相对脚本与行列，拒绝原始堆栈及额外字段。"""
    if not isinstance(value, list):
        return None
    frames = []
    for item in value[:32]:
        if not isinstance(item, dict):
            continue
        script, line, column = item.get('script'), item.get('line'), item.get('column')
        if (type(script) is str and script in _CLIENT_SCRIPT_PATHS
                and type(line) is int and 0 < line <= 10_000_000
                and type(column) is int and 0 < column <= 10_000_000):
            frames.append({'script': script, 'line': line, 'column': column})
        if len(frames) == 8:
            break
    return frames or None


def _clean_field(name, value):
    if name in _ID_FIELDS:
        if type(value) is int and 0 <= value <= 2 ** 63 - 1:
            value = str(value)
        return _safe_string(value, _ID_RE)
    if name in _LABEL_FIELDS:
        return _safe_string(value, _LABEL_RE)
    if name == 'exit_code':
        return value if type(value) is int and -(2 ** 31) <= value < 2 ** 31 else None
    if name in _INT_FIELDS:
        return value if type(value) is int and 0 <= value <= 2 ** 63 - 1 else None
    if name in _FLOAT_FIELDS:
        return round(float(value), 3) if type(value) in (float, int) and math.isfinite(value) and 0 <= value <= 10 ** 12 else None
    if name in _BOOL_FIELDS:
        return value if type(value) is bool else None
    if name in {'status', 'http_status', 'upstream_status'}:
        return value if type(value) is int and 100 <= value <= 599 else None
    if name == 'method':
        return value if type(value) is str and value in {'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'CONNECT', 'TRACE', 'WEBSOCKET'} else None
    if name == 'model':
        return _safe_string(value, _MODEL_RE)
    if name == 'upstream_host':
        return _safe_string(value, _HOST_RE)
    if name == 'script':
        return value if type(value) is str and value in _CLIENT_SCRIPTS else None
    if name == 'error_type':
        return value if type(value) is str and value in _CLIENT_ERROR_TYPES else None
    if name == 'frames':
        return _client_frames(value)
    if name == 'route':
        return _safe_string(value, _ROUTE_RE)
    return None


def safe_client_error_fields(fields):
    """HTTP 接收和日志落盘共用字段规则，不信任浏览器传入的脱敏结果。"""
    clean = {}
    for name in ('error_type', 'script', 'frames'):
        value = _clean_field(name, fields.get(name))
        if value is not None:
            clean[name] = value
    for name in ('line', 'column'):
        value = fields.get(name)
        if type(value) is int and 0 <= value <= 10_000_000:
            clean[name] = value
    return clean


def _clean_fields(fields):
    clean = {}
    for name, value in fields.items():
        result = _clean_field(name, value)
        if result is not None:
            clean[name] = result
    return clean


@contextmanager
def diagnostic_context(**fields):
    """为当前异步任务或线程暂存标识，退出时恢复上一层。"""
    merged = dict(_context.get() or {})
    merged.update(_clean_fields(fields))
    token = _context.set(merged)
    try:
        yield
    finally:
        _context.reset(token)


def current_diagnostic_context():
    return dict(_context.get() or {})


def _single_error(error):
    """刻意不调用 str(error)，也不读取 traceback 源代码或局部变量。"""
    if not isinstance(error, BaseException):
        return None
    result = {'class': _safe_string(type(error).__name__, _LABEL_RE) or 'Exception'}
    for source, target in (('errno', 'errno'), ('status_code', 'status')):
        try:
            value = getattr(error, source, None)
        except Exception:
            value = None
        if type(value) is int and 0 <= value <= 65535:
            result[target] = value
    frames = []
    tb = error.__traceback__
    while tb is not None:
        code = tb.tb_frame.f_code
        filename = Path(code.co_filename).name
        function = code.co_name
        frames.append({'file': filename[:128] if re.fullmatch(r'[\w.<> -]{1,128}', filename) else 'unknown',
                       'line': tb.tb_lineno,
                       'function': function[:96] if re.fullmatch(r'[\w<>]{1,96}', function) else 'unknown'})
        frames = frames[-8:]
        tb = tb.tb_next
    if frames:
        result['frames'] = frames
    return result


def safe_error(error):
    """异常摘要保留最多四层原因，抑制循环与隐式已隐藏的异常上下文。"""
    result = _single_error(error)
    if result is None:
        return None
    seen = {id(error)}
    causes = []
    current = error
    for _ in range(4):
        try:
            cause = current.__cause__
            if cause is None and not current.__suppress_context__:
                cause = current.__context__
        except Exception:
            break
        if not isinstance(cause, BaseException) or id(cause) in seen:
            break
        seen.add(id(cause))
        causes.append(_single_error(cause))
        current = cause
    if causes:
        result['causes'] = causes
    return result


def _default_directory():
    return Path(os.getenv('JUBAO_LOG_DIR') or _DEFAULT_DIR).absolute()


def _utc_now():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def log_event(event, level='INFO', error=None, **fields):
    """非阻塞入队；非法字段、日志故障与队列满均不打断业务。"""
    writer = _writer
    if writer is None or writer.stop.is_set():
        return
    try:
        if not isinstance(event, str) or not _EVENT_RE.fullmatch(event) or level not in _LEVELS:
            writer.count('invalid_events')
            return
        record = current_diagnostic_context()
        record.update(_clean_fields(fields))
        record.update(timestamp=_utc_now(), event=event, level=level, process_id=os.getpid())
        failure = safe_error(error)
        if failure:
            record['error'] = failure
        line = json.dumps(record, ensure_ascii=False, separators=(',', ':'), allow_nan=False) + '\n'
        if len(line.encode('utf-8')) > _MAX_RECORD_BYTES:
            writer.count('invalid_events')
            return
        with writer.acceptance_lock:
            if writer.stop.is_set():
                return
            try:
                writer.events.put_nowait(line)
                writer.count('accepted_events')
            except queue.Full:
                writer.count('dropped_events')
    except Exception:
        writer.count('invalid_events')


def _checked_regular(directory_fd, name):
    try:
        info = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise OSError('诊断文件必须为普通文件且不能有硬链接')
    return info


def _open_directory(folder, create=False):
    if create:
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    if folder.is_symlink():
        raise OSError('诊断目录不能是符号链接')
    fd = os.open(str(folder), os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0))
    if create:
        os.fchmod(fd, 0o700)
    return fd


class _Writer:
    def __init__(self, folder, max_bytes, backup_count, queue_size):
        self.folder = folder
        self.max_bytes = max_bytes
        self.backup_count = backup_count
        self.events = queue.Queue(maxsize=queue_size)
        self.stop = threading.Event()
        self.lock = threading.Lock()
        self.acceptance_lock = threading.Lock()
        self.counters = {key: 0 for key in ('accepted_events', 'written_events', 'dropped_events',
                         'invalid_events', 'write_failures', 'stderr_failures')}
        self.last_write_at = None
        self.directory_fd = None
        self.file_fd = None
        self.file_size = 0
        self.file_day = None
        self.last_prune = 0
        self.last_maintenance = -60
        self.thread = threading.Thread(target=self.run, name='canvas-diagnostic-writer', daemon=True)

    def count(self, name):
        with self.lock:
            self.counters[name] += 1

    def status(self):
        with self.lock:
            status = dict(self.counters)
            status['last_write_at'] = self.last_write_at
        status.update(enabled=not self.stop.is_set(), writer_alive=self.thread.is_alive(),
                      queue_depth=self.events.qsize(), queue_capacity=self.events.maxsize,
                      max_bytes=self.max_bytes, backup_count=self.backup_count, retention_days=14,
                      log_dir=str(self.folder))
        return status

    def _close(self):
        for attr in ('file_fd', 'directory_fd'):
            fd = getattr(self, attr)
            setattr(self, attr, None)
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass

    def _prune(self):
        now = time.time()
        if now - self.last_prune < 3600:
            return
        for index in range(self.backup_count + 1):
            name = _FILENAME if index == 0 else f'{_FILENAME}.{index}'
            info = _checked_regular(self.directory_fd, name)
            if info is not None and info.st_mtime < now - _RETENTION_SECONDS:
                if index == 0 and self.file_fd is not None:
                    os.close(self.file_fd)
                    self.file_fd = None
                os.unlink(name, dir_fd=self.directory_fd)
        self.last_prune = now

    def _rotate(self):
        if self.file_fd is not None:
            os.close(self.file_fd)
            self.file_fd = None
        # 先检查全部目标，避免轮转途中跟随符号链接或破坏未知文件。
        for index in range(self.backup_count + 1):
            _checked_regular(self.directory_fd, _FILENAME if not index else f'{_FILENAME}.{index}')
        if not self.backup_count:
            if _checked_regular(self.directory_fd, _FILENAME) is not None:
                os.unlink(_FILENAME, dir_fd=self.directory_fd)
        else:
            last = f'{_FILENAME}.{self.backup_count}'
            if _checked_regular(self.directory_fd, last) is not None:
                os.unlink(last, dir_fd=self.directory_fd)
            for index in range(self.backup_count - 1, -1, -1):
                source = _FILENAME if not index else f'{_FILENAME}.{index}'
                if _checked_regular(self.directory_fd, source) is not None:
                    os.rename(source, f'{_FILENAME}.{index + 1}', src_dir_fd=self.directory_fd,
                              dst_dir_fd=self.directory_fd)
        self.file_size = 0
        self.file_day = None

    def _open_file(self):
        _checked_regular(self.directory_fd, _FILENAME)
        self.file_fd = os.open(_FILENAME, os.O_WRONLY | os.O_APPEND | os.O_CREAT |
                               getattr(os, 'O_NOFOLLOW', 0), 0o600, dir_fd=self.directory_fd)
        info = os.fstat(self.file_fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise OSError('诊断文件不是独立普通文件')
        os.fchmod(self.file_fd, 0o600)
        self.file_size = info.st_size
        self.file_day = datetime.fromtimestamp(info.st_mtime, timezone.utc).date()

    def _write_line(self, line):
        data = line.encode('utf-8')
        if len(data) > self.max_bytes:
            raise OSError('诊断记录超过单文件上限')
        if self.directory_fd is None:
            self.directory_fd = _open_directory(self.folder, create=True)
        self._prune()
        if self.file_fd is None:
            self._open_file()
        today = datetime.now(timezone.utc).date()
        if self.file_size and (self.file_size + len(data) > self.max_bytes or self.file_day != today):
            self._rotate()
            self._open_file()
        remaining = memoryview(data)
        while remaining:
            written = os.write(self.file_fd, remaining)
            if written <= 0:
                raise OSError('诊断日志写入未完成')
            remaining = remaining[written:]
        self.file_size += len(data)
        self.file_day = today

    def run(self):
        try:
            while not self.stop.is_set() or not self.events.empty():
                try:
                    line = self.events.get(timeout=0.1)
                except queue.Empty:
                    if time.monotonic() - self.last_maintenance >= 60:
                        self.last_maintenance = time.monotonic()
                        try:
                            if self.directory_fd is None:
                                self.directory_fd = _open_directory(self.folder, create=True)
                            self._prune()
                        except Exception:
                            self.count('write_failures')
                            self._close()
                    continue
                try:
                    self._write_line(line)
                    self.count('written_events')
                    with self.lock:
                        self.last_write_at = _utc_now()
                except Exception:
                    self.count('write_failures')
                    self._close()
                    try:
                        sys.stderr.write(line)
                    except Exception:
                        self.count('stderr_failures')
                finally:
                    self.events.task_done()
        finally:
            self._close()


def configure_diagnostics(log_dir=None, max_bytes=10 * 1024 * 1024, backup_count=5, queue_size=2048):
    """启动唯一后台写线程；错误配置仅禁用日志，不使服务启动失败。"""
    global _writer, _last_writer, _configuration_error
    shutdown_diagnostics()
    _configuration_error = None
    try:
        if type(max_bytes) is not int or not 128 <= max_bytes <= 50 * 1024 * 1024:
            raise ValueError('单文件大小超出范围')
        if type(backup_count) is not int or not 0 <= backup_count <= 10:
            raise ValueError('备份数量超出范围')
        if type(queue_size) is not int or not 1 <= queue_size <= 100000:
            raise ValueError('队列大小超出范围')
        folder = Path(log_dir).absolute() if log_dir is not None else _default_directory()
        with _manager_lock:
            if _last_writer is not None and _last_writer.thread.is_alive():
                _configuration_error = 'previous_writer_still_running'
                return
            writer = _Writer(folder, max_bytes, backup_count, queue_size)
            _writer = _last_writer = writer
            writer.thread.start()
    except Exception:
        # 此接口用于应用启动，不能让日志的配置错误变成业务停机。
        _configuration_error = 'invalid_configuration'
        return


def shutdown_diagnostics():
    """限时排空；磁盘或 stderr 卡住时不阻止服务退出。"""
    global _writer, _last_writer
    with _manager_lock:
        writer = _writer
        _writer = None
        if writer is not None:
            _last_writer = writer
            with writer.acceptance_lock:
                writer.stop.set()
    if writer is not None and writer.thread is not threading.current_thread():
        writer.thread.join(timeout=2)


def diagnostics_status():
    writer = _writer or _last_writer
    if writer is not None:
        status = writer.status()
        status['configuration_error'] = _configuration_error
        return status
    return {'enabled': False, 'writer_alive': False, 'queue_depth': 0, 'queue_capacity': 0,
            'accepted_events': 0, 'written_events': 0, 'dropped_events': 0,
            'invalid_events': 0, 'write_failures': 0, 'stderr_failures': 0,
            'last_write_at': None, 'log_dir': str(_default_directory()),
            'configuration_error': _configuration_error,
            'max_bytes': 10 * 1024 * 1024, 'backup_count': 5, 'retention_days': 14}


def _parse_time(value):
    if not isinstance(value, str) or len(value) > 40:
        raise ValueError('时间必须为 ISO 8601 字符串')
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        raise ValueError('时间必须为 ISO 8601 字符串') from None
    if parsed.tzinfo is None:
        raise ValueError('时间必须包含时区')
    return parsed.astimezone(timezone.utc)


def _reverse_lines(fd, budget):
    position = os.lseek(fd, 0, os.SEEK_END)
    leftover = b''
    while position > 0 and budget['bytes'] > 0 and budget['lines'] > 0:
        count = min(position, 64 * 1024, budget['bytes'])
        position -= count
        os.lseek(fd, position, os.SEEK_SET)
        chunk = os.read(fd, count)
        budget['bytes'] -= count
        parts = (chunk + leftover).split(b'\n')
        leftover = parts[0]
        for line in reversed(parts[1:]):
            if budget['lines'] <= 0:
                return
            budget['lines'] -= 1
            if 0 < len(line) <= _MAX_RECORD_BYTES:
                yield line
        if len(leftover) > _MAX_RECORD_BYTES:
            # 日志格式不允许巨型行；仍保留边界标记以避免把行片段误作记录。
            leftover = b' ' * (_MAX_RECORD_BYTES + 1)
    if position == 0 and 0 < len(leftover) <= _MAX_RECORD_BYTES and budget['lines'] > 0:
        budget['lines'] -= 1
        yield leftover


def query_events(log_dir=None, limit=100, **filters):
    """有界逆序读取，路径只能由受信任调用者提供，接口层不可透传用户路径。"""
    if type(limit) is not int or not 1 <= limit <= 500:
        raise ValueError('每次查询条数必须在 1 到 500 之间')
    clean = {}
    since = datetime.now(timezone.utc) - timedelta(seconds=_RETENTION_SECONDS)
    until = None
    for name, value in filters.items():
        if value is None or value == '':
            continue
        if name in {'since', 'until'}:
            parsed = _parse_time(value)
            if name == 'since':
                since = max(since, parsed)
            else:
                until = parsed
        elif name not in _FILTER_FIELDS:
            raise ValueError('不支持的诊断查询字段')
        else:
            if name == 'level':
                result = value if isinstance(value, str) and value in _LEVELS else None
            elif name == 'event':
                result = _safe_string(value, _EVENT_RE)
            else:
                result = _clean_field(name, value)
            if result is None:
                raise ValueError('诊断查询字段格式无效')
            clean[name] = result
    folder = Path(log_dir).absolute() if log_dir is not None else Path(diagnostics_status()['log_dir'])
    try:
        directory_fd = _open_directory(folder)
    except OSError:
        return []
    result = []
    budget = {'bytes': _MAX_QUERY_BYTES, 'lines': _MAX_QUERY_LINES}
    try:
        for index in range(11):
            name = _FILENAME if not index else f'{_FILENAME}.{index}'
            try:
                info = _checked_regular(directory_fd, name)
                if info is None or info.st_mtime < time.time() - _RETENTION_SECONDS:
                    continue
                fd = os.open(name, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0), dir_fd=directory_fd)
            except OSError:
                continue
            try:
                current = os.fstat(fd)
                if not stat.S_ISREG(current.st_mode) or current.st_nlink != 1:
                    continue
                for line in _reverse_lines(fd, budget):
                    try:
                        record = json.loads(line)
                        if not isinstance(record, dict):
                            continue
                        timestamp = _parse_time(record.get('timestamp'))
                        if timestamp < since or (until is not None and timestamp > until):
                            continue
                        if not all(record.get(key) == value for key, value in clean.items()):
                            continue
                        result.append(record)
                        if len(result) >= limit:
                            return result
                    except (ValueError, UnicodeError, TypeError, RecursionError):
                        continue
            finally:
                os.close(fd)
            if budget['bytes'] <= 0 or budget['lines'] <= 0:
                break
    finally:
        os.close(directory_fd)
    return result

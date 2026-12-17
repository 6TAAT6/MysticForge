#!/usr/bin/env python3
"""只读查询画布诊断日志；可从任意工作目录执行，不启动应用。"""
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import sys


ROOT = Path(__file__).resolve().parents[1]
FILTERS = ("since", "until", "level", "event", "request_id", "operation_id",
           "user_id", "canvas_id", "node_id", "task_id", "provider_id", "status")


class QueryParser(argparse.ArgumentParser):
    def error(self, message):
        self.print_usage(sys.stderr)
        self.exit(2, f"参数错误：{message}\n")


def bounded_limit(value):
    try:
        limit = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("查询条数必须是整数") from None
    if not 1 <= limit <= 500:
        raise argparse.ArgumentTypeError("查询条数必须在 1 到 500 之间")
    return limit


def iso_time(value):
    try:
        if len(value) > 40:
            raise ValueError
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            raise ValueError
    except ValueError:
        raise argparse.ArgumentTypeError("时间必须为带时区的 ISO 8601，例如 2026-09-09T18:00:00+08:00") from None
    return value


def build_parser():
    parser = QueryParser(description="只读查询画布诊断日志，按最新事件优先输出。", add_help=False)
    parser._optionals.title = "选项"
    parser.add_argument("-h", "--help", action="help", help="显示帮助并退出")
    parser.add_argument("--log-dir", type=Path, help="日志目录；默认使用 JUBAO_LOG_DIR 或项目内 diagnostic-logs")
    parser.add_argument("--since", type=iso_time, help="开始时间，包含边界，必须带时区")
    parser.add_argument("--until", type=iso_time, help="结束时间，包含边界，必须带时区")
    parser.add_argument("--level", type=str.upper, choices=("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"), help="精确匹配级别")
    for name, description in (("event", "事件名"), ("request_id", "请求标识"),
                              ("operation_id", "操作标识"), ("user_id", "用户标识"),
                              ("canvas_id", "画布标识"), ("node_id", "节点标识"),
                              ("task_id", "任务标识"), ("provider_id", "平台标识")):
        parser.add_argument("--" + name.replace("_", "-"), help="精确匹配" + description)
    parser.add_argument("--status", type=int, help="精确匹配 HTTP 状态码，范围 100 到 599")
    parser.add_argument("--limit", type=bounded_limit, default=100, help="最多输出条数，范围 1 到 500，默认 100")
    parser.add_argument("--json", action="store_true", help="逐行输出完整 JSON 事件，便于重定向保存")
    return parser


def format_event(record):
    # 所有值都经 JSON 转义，日志中的换行或终端控制字符不能改写显示。
    ordered = [name for name in ("timestamp", "level", "event") if name in record]
    ordered.extend(name for name in record if name not in ordered)
    return " ".join(f"{json.dumps(name, ensure_ascii=False)}={json.dumps(record[name], ensure_ascii=False, separators=(',', ':'))}"
                    for name in ordered)


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.since and args.until and datetime.fromisoformat(args.since.replace("Z", "+00:00")) > datetime.fromisoformat(args.until.replace("Z", "+00:00")):
        parser.error("开始时间不能晚于结束时间")
    if args.status is not None and not 100 <= args.status <= 599:
        parser.error("HTTP 状态码必须在 100 到 599 之间")
    directory = (args.log_dir or Path(os.environ.get("JUBAO_LOG_DIR") or ROOT / "diagnostic-logs")).expanduser().absolute()
    try:
        if directory.is_symlink() or not directory.is_dir():
            print(f"日志目录不存在、不是目录或是符号链接：{directory}", file=sys.stderr)
            return 1
        # 提前读取目录以区分“没有匹配事件”和无权限；不创建目录或日志文件。
        with os.scandir(directory):
            pass
    except OSError as error:
        print(f"无法读取日志目录（{type(error).__name__}）：{directory}", file=sys.stderr)
        return 1
    sys.path.insert(0, str(ROOT))
    # 只读查询也不应因首次导入而在应用目录创建 __pycache__。
    sys.dont_write_bytecode = True
    try:
        from diagnostics import query_events
        records = query_events(log_dir=directory, limit=args.limit,
                               **{name: getattr(args, name) for name in FILTERS if getattr(args, name) is not None})
    except ValueError as error:
        parser.error(str(error))
    except (ImportError, OSError) as error:
        print(f"诊断日志查询失败（{type(error).__name__}），请核对工具与应用版本及目录权限。", file=sys.stderr)
        return 1
    if not records:
        print("没有找到匹配的诊断事件。请核对时间、筛选条件与日志保留范围。", file=sys.stderr)
    for record in records:
        print(json.dumps(record, ensure_ascii=False, separators=(",", ":")) if args.json else format_event(record))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except BrokenPipeError:
        # 允许管道读取方提前结束；避免打印与业务无关的堆栈。
        try:
            sys.stdout.close()
        except BrokenPipeError:
            pass
        raise SystemExit(0)

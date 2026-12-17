"""稿件写在回复里流式显示，保存时由宿主取用刚写出的正文，模型不在工具参数里再写一遍。

实测模型把整集正文写进 drama_agent_document 的 content 参数时，工具参数不会流式显示，用户要等
一到五分钟才看到第一个字，且模型常在保存后把全文再复述一遍。现在模型先在回复中写出稿件，
随后调用 save/check 并传 from_reply=true；Hermes 的 post_api_request 钩子在工具执行前提供本次回复
原文，这里记下最新一段，工具执行中间件把它填进 content，后续保存、导出与核验流程不变。
"""

from __future__ import annotations

import json
import re
import threading

from hermes_constants import hermes_home_key

_TOOL = "drama_agent_document"
_LOCK = threading.Lock()
_LATEST: dict[tuple[str, str], str] = {}
_USED: dict[tuple[str, str], str] = {}  # 工具执行后钩子拿到的是原始参数，用这里取实际保存的正文
_NAMES: dict[tuple[str, str], str] = {}  # 本会话上一次从回复保存的稿件名称，局部返修合并后沿用
# 只去掉明显的开场白（如“好的，以下是第1集正文：”）；稿件可能用 HTML、Markdown 或自定义格式开头，拿不准就整段保留。
_PREAMBLE = re.compile(r"^\s*(?:好的|好|以下是|以下为|下面是|下面为|这是|现在|正在|根据|按照|已为你|已为您|我将|接下来)[^\n<△▲【]{0,80}[：:。]?\s*$")


def _text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(part.get("text", "") for part in content if isinstance(part, dict) and isinstance(part.get("text"), str))
    return ""


def post_api_request(*, session_id="", assistant_message=None, **_kwargs):
    text = _text(getattr(assistant_message, "content", None))
    if session_id and text.strip():
        with _LOCK:
            _LATEST[(hermes_home_key(), session_id)] = text


def manuscript(session_id: str) -> str:
    """取出本会话最近一次回复中的稿件正文并清空，避免下一次保存误用旧文。"""
    with _LOCK:
        text = _LATEST.pop((hermes_home_key(), session_id), "")
    return _manuscript_text(text)


def _manuscript_text(text):
    from .agent_delivery import _clean
    text = _clean(re.sub(r"(?s)<think>.*?</think>", "", text))  # _clean 先把粘在进度说明后的标题拆到新行
    lines = text.splitlines()
    while lines and (not lines[0].strip() or _PREAMBLE.match(lines[0])):
        lines = lines[1:]
    return "\n".join(lines).strip()


_USER_KINDS = {"script", "outline", "novel", "analysis"}
_NOT_STREAMED = ("用户稿件要先在回复中从标题开始完整写出，让用户实时看到生成过程，再调用 drama_agent_document(action=\"save\", "
                 "kind=…, name=…, from_reply=true) 保存；不要只把正文写在工具参数里。")
_DUPLICATE_NOTE = "正文已在回复中写出，下次保存直接传 from_reply=true，不要在 content 里再写一遍（重复生成会让用户多等）。"


def _compact(text: str) -> str:
    return re.sub(r"\s+", "", text or "")


def _creative(session_id) -> bool:
    from agent.delegation_context import is_delegated_child_context
    from .capability_selection import creative_session
    return not is_delegated_child_context() and creative_session(session_id)


def _content_save(args, next_call, session_id):
    """创作对话中直接用 content 保存用户稿件：正文已在回复里流式写出则照常保存，否则要求先写在回复里。"""
    key = (hermes_home_key(), session_id)
    with _LOCK:
        latest = _LATEST.get(key, "")
    probe = _compact(args["content"])
    from .delivery_authorization import historical_save_allowed
    historical = bool(probe and probe not in _compact(latest) and historical_save_allowed(session_id, args["content"]))
    if not probe or probe not in _compact(latest) and not historical:
        return json.dumps({"ok": False, "error": _NOT_STREAMED, "blocked_reason": "manuscript_not_streamed",
                           "required_user_action": "在回复中写出完整稿件后，用 from_reply=true 保存。", "retryable": True,
                           "tool": _TOOL}, ensure_ascii=False)
    # content 明确选定本次稿件；只共用返修预算处理，不扩张成整条回复中的其他独立方案。
    result = next_call(_reply_arguments(args, session_id, args["content"]))
    try:
        data = json.loads(result) if isinstance(result, str) else None
    except ValueError:
        data = None
    if isinstance(data, dict) and data.get("ok") is not False:
        data["note"] = "已复用本对话中展示过的原稿保存，无需再次输出全文。" if historical else _DUPLICATE_NOTE
        return json.dumps(data, ensure_ascii=False, indent=2)
    return result


_SUBMIT_KINDS = {"core", "outline_batch", "script_batch"}


def _submit_from_reply(args, next_call, session_id):
    """OA6.1 的阶段产物同样先在回复中写出，提交时把正文填入 data.content，其余字段保持模型给出的值。"""
    rest = {key: value for key, value in args.items() if key != "from_reply"}
    content = manuscript(session_id) if args.get("kind") in _SUBMIT_KINDS else ""
    if len(content) < 20 and args.get("kind") in _SUBMIT_KINDS:
        # 模型常先用稿件工具保存、再把同一份正文提交到 OA6.1 项目：沿用刚保存的那份正文。
        with _LOCK:
            content = _USED.get((hermes_home_key(), session_id), "")
    if len(content) < 20:
        return next_call(rest)
    with _LOCK:
        _USED[(hermes_home_key(), session_id)] = content
    data = rest.get("data") if isinstance(rest.get("data"), dict) else {}
    return next_call({**rest, "data": {**data, "content": content}})


def tool_execution(tool_name, args, next_call, *, session_id="", **_kwargs):
    if tool_name == "drama_submit" and isinstance(args, dict) and args.get("from_reply") is True:
        return _submit_from_reply(args, next_call, session_id)
    if tool_name != _TOOL or not isinstance(args, dict):
        return next_call(args)
    if (args.get("from_reply") is not True and args.get("action") == "save" and args.get("kind") in _USER_KINDS
            and isinstance(args.get("content"), str) and session_id and _creative(session_id)):
        return _content_save(args, next_call, session_id)
    if args.get("from_reply") is not True:
        return next_call(args)
    rest = {key: value for key, value in args.items() if key != "from_reply"}
    content = manuscript(session_id) if args.get("action") in {"save", "check"} else ""
    if content:
        from .requirement_control import _current
        from .continuation_context import merge_unfinished_reply
        try:
            content = merge_unfinished_reply((_current(session_id) or {}).get("contract", {}), content)
        except ValueError as exc:
            return json.dumps({"ok": False, "error": str(exc), "blocked_reason": "continuation_scope",
                "required_user_action": "只续写当前集未完位置之后的正文，保留已经展示的前段。",
                "retryable": True, "tool": _TOOL}, ensure_ascii=False)
    if len(content) < 40:
        # 中间件自身抛错会被跳过；交给业务处理器按缺少正文返回可执行的错误说明。
        return next_call(rest)
    return next_call(_reply_arguments(rest, session_id, content))


def _reply_arguments(args, session_id, content):
    """两种流式保存入口共用稿件与名称处理，只有明确失败稿才进入既有返修合并。"""
    from . import requirement_control
    rest = dict(args)
    key = (hermes_home_key(), session_id)
    last = (requirement_control._current(session_id) or {}).get("last") or {}
    if (last.get("report") or {}).get("status") == "fail":
        merged = _merge_partial(session_id, rest.get("kind", "script"), content)
        if merged:
            content = merged
        if merged or _revises_last_draft(session_id, rest.get("kind", "script"), content):
            # 同一轮失败稿的返修沿用原名；仅待核验的独立稿不因此被合并。
            with _LOCK:
                if _NAMES.get(key):
                    rest["name"] = _NAMES[key]
    with _LOCK:
        _USED[key] = content
        if rest.get("action") == "save" and isinstance(rest.get("name"), str):
            _NAMES[key] = rest["name"]
    return {**rest, "content": content}


def _revises_last_draft(session_id, kind, content):
    """本轮上一稿未通过、这次稿件写的是同一批集：属于返修。"""
    from . import requirement_control
    from .requirement_checks import _episodes
    base = requirement_control.revision_base(session_id, kind)
    if not base:
        return False
    old = {row["episode_number"] for row in _episodes(base)}
    new = {row["episode_number"] for row in _episodes(content)}
    return bool(old and new and old & new)


def _merge_partial(session_id, kind, content):
    """本轮上一稿未通过核验、这次只重写了其中几集时，把重写的集替换进上一稿，按整批保存与核验。

    批量稿件（如第8—17集）常只有一两集字数不达标；整批重写会让用户再看一遍全部正文、等待翻倍，
    且返修次数有限时其他集也可能被改坏。
    """
    from . import requirement_control
    from .requirement_checks import merge_revised_episodes
    base = requirement_control.revision_base(session_id, kind)
    merged = merge_revised_episodes(base, content) if base else None
    return merged


def content_of(args, session_id) -> str | None:
    """工具参数中的正文；from_reply 调用返回宿主实际填入的正文。"""
    if isinstance(args, dict) and isinstance(args.get("content"), str):
        return args["content"]
    if isinstance(args, dict) and args.get("from_reply") is True:
        with _LOCK:
            return _USED.get((hermes_home_key(), session_id))
    return None

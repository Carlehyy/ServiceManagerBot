# -*- coding: utf-8 -*-
"""日志与回复格式域（T16-E1：自 earobot.py 迁移，行为/日志文案不变）。

涵盖：时间戳 now、chat/questions 落盘（log_msg/log_qa/_append_jsonl）、
信息红线 info_redline（内部白名单群豁免）、业务文件完整性监控
（biz_refresh_baseline/biz_check_integrity，只告警不阻断）、
oncall（get_oncall_name）与群回复格式渲染（format_group_reply）。

依赖经 init 注入（earobot import 时装配）；live/internal_group_ids 为
闭包——调用时读 earobot 热加载快照，mock.patch(earobot._live) 语义不变。
"""
import json
from datetime import date, datetime
from pathlib import Path

from eabot.duty import get_oncall_name as _oncall_impl
from eabot.template import render as _render_tpl

_BASE_DIR: Path = None            # earobot.BASE_DIR
_RECORDS_DIR: Path = None        # earobot.RECORDS_DIR（chat.jsonl 目录）
_PROMPTS = None                  # PromptStore（shared 红线文本）
_INTERNAL_GROUP_IDS = None       # getter：调用时读 earobot._internal_group_ids()
_LIVE = None                     # 闭包：调用时读 earobot._live（测试可 patch）
_STRIP_BOT_MENTION = None        # eabot.messaging.strip_bot_mention
_REPLY_FORMATS: dict = {}
_FALLBACK_REPLY_TPL = ""
_BOT_DISPLAY_NAME = ""
BIZ_FILES: tuple = ()
_BIZ_BASELINE: "dict[str, float]" = {}


def init(*, base_dir, records_dir, prompts, internal_group_ids, live,
         strip_bot_mention, reply_formats, fallback_reply_tpl,
         bot_display_name, biz_files) -> None:
    """装配点：earobot import 时注入依赖（闭包调用时解析，保持可 patch）。"""
    global _BASE_DIR, _RECORDS_DIR, _PROMPTS, _INTERNAL_GROUP_IDS, _LIVE, \
        _STRIP_BOT_MENTION, _REPLY_FORMATS, _FALLBACK_REPLY_TPL, \
        _BOT_DISPLAY_NAME, BIZ_FILES
    _BASE_DIR = base_dir
    _RECORDS_DIR = records_dir
    _PROMPTS = prompts
    _INTERNAL_GROUP_IDS = internal_group_ids
    _LIVE = live
    _STRIP_BOT_MENTION = strip_bot_mention
    _REPLY_FORMATS = reply_formats
    _FALLBACK_REPLY_TPL = fallback_reply_tpl
    _BOT_DISPLAY_NAME = bot_display_name
    BIZ_FILES = tuple(biz_files)


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _append_jsonl(path: Path, record: dict) -> None:
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")


def log_msg(sender: str, content: str, msg_id: str = "", chat_key: str = "",
            quoted: str = "") -> None:
    record = {"ts": now(), "msgId": msg_id, "sender": sender, "content": content,
              "answered": False, "chatKey": chat_key}
    if quoted:
        # 引用回复：同时落盘被引用的原文（重检定位/进度扫描的依据）
        record["quoted"] = quoted
    _append_jsonl(_RECORDS_DIR / "chat.jsonl", record)


def log_qa(sender: str, question: str, answer: str, from_kb: bool = False,
           chat_key: str = "") -> None:
    record = {"ts": now(), "sender": sender, "question": question,
              "answer": answer, "from_kb": from_kb, "chatKey": chat_key}
    _append_jsonl(_RECORDS_DIR / "questions.jsonl", record)


def info_redline(chat_key: str = "") -> str:
    """按会话来源返回信息红线：内部白名单群豁免，其余（含私聊/无人值守）完整红线。

    无人值守场景（sched:/watch: 等非群 chat_key）一律完整红线——
    输出可能被转发到任何地方。
    """
    from eabot.conv_keys import group_id_from_key, is_group_key, normalize_id
    if is_group_key(chat_key):
        gid = group_id_from_key(chat_key)
        internal = {normalize_id(x) for x in (_INTERNAL_GROUP_IDS() or ())}
        if gid and gid in internal:
            return _PROMPTS.shared("info-redline-internal")
    return _PROMPTS.shared("info-redline")


def biz_refresh_baseline() -> None:
    """bot 自己改完文件后调用，刷新基线。"""
    for name in BIZ_FILES:
        p = _BASE_DIR / name
        try:
            _BIZ_BASELINE[name] = p.stat().st_mtime if p.exists() else 0.0
        except OSError:
            _BIZ_BASELINE[name] = 0.0


def biz_check_integrity() -> list[str]:
    """比对基线，返回被外部改动的文件名列表，并刷新基线。只告警不阻断。"""
    changed = []
    for name in BIZ_FILES:
        p = _BASE_DIR / name
        try:
            cur = p.stat().st_mtime if p.exists() else 0.0
        except OSError:
            continue
        if name in _BIZ_BASELINE and cur != _BIZ_BASELINE[name]:
            changed.append(name)
        _BIZ_BASELINE[name] = cur
    if changed:
        print(f"[{now()}] [完整性] ⚠️ 业务文件被外部改动: {', '.join(changed)}")
    return changed


def get_oncall_name(d: date | None = None) -> str:
    return _oncall_impl(d, base_dir=_BASE_DIR)


def format_group_reply(question: str, answer: str, intent: str = "qa") -> str:
    oncall = get_oncall_name()
    oncall_line = (f"💬 若您对回答不满意，请直接联系 oncall 同学【{oncall}】进行调整，感谢~"
                   if oncall else
                   "💬 若您对回答不满意，请直接联系 oncall 同学进行调整，感谢~")
    shown_question = _STRIP_BOT_MENTION(question)
    # 十二章：问题回显截断（L1 热加载；0=不截断回退原行为；评审定案默认 100、省略号 …）
    qmax = int(_LIVE("reply_question_max_chars", 100) or 0)
    if qmax > 0 and len(shown_question) > qmax:
        shown_question = shown_question[:qmax] + "…"
    tpl = _REPLY_FORMATS.get(intent) or _FALLBACK_REPLY_TPL
    try:
        return _render_tpl(tpl, {
            "q": shown_question, "a": answer, "oncall": oncall_line,
            "bot_display_name": _BOT_DISPLAY_NAME})
    except Exception as e:
        # 模板渲染失败时退化为纯文本回答，绝不因模板问题吞掉答案
        print(f"[{now()}] [模板] reply-formats 渲染失败({e})，退化纯文本")
        return f"🤖【{_BOT_DISPLAY_NAME}】\n{answer}"

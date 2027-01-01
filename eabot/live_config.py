# -*- coding: utf-8 -*-
"""L1 热加载访问层（T16-E6b：自 earobot.py 迁移，行为不变）。

白名单/阈值/@ 名单等读当前配置快照——改 config 后无需重启即生效
（frozen 快照整体替换，无半更新状态）。live 为闭包——调用时读
earobot._live（测试可 patch，热加载语义不变）。
"""
from eabot import behavior as _behavior

_LIVE = None                # 闭包：调用时读 earobot._live（测试可 patch）
_BOT_DISPLAY_NAME = ""
_LEGACY_BOT_NAMES = ("服务经理Bot", "服务经理智能团队", "ServiceManagerBot", "ServiceManager")
_ADMIN_ACCT = ""
_MAX_REPLY_LEN = 6000
_BOT_MENTION_NAMES: list = []


def init(*, live, bot_display_name, admin_acct, max_reply_len,
         bot_mention_names) -> None:
    """装配点：earobot import 时注入依赖（live 为闭包，调用时解析）。"""
    global _LIVE, _BOT_DISPLAY_NAME, _ADMIN_ACCT, _MAX_REPLY_LEN, \
        _BOT_MENTION_NAMES
    _LIVE = live
    _BOT_DISPLAY_NAME = bot_display_name
    _ADMIN_ACCT = admin_acct
    _MAX_REPLY_LEN = max_reply_len
    _BOT_MENTION_NAMES = bot_mention_names


def group_ids() -> frozenset:
    return frozenset(_LIVE("group_ids", ()))


def group_behaviors() -> dict:
    """十六章：群→行为模式映射（L1 热加载）。"""
    try:
        return dict(_LIVE("group_behaviors", {}) or {})
    except Exception:
        return {}


def group_behavior(group_id: str) -> str:
    """群的行为模式；未配置/非法值回退 default（失效方向安全）。"""
    return _behavior.resolve_behavior(group_behaviors(), group_id)


def internal_group_ids() -> frozenset:
    return frozenset(_LIVE("internal_group_ids", ()))


def mr_review_group_ids() -> list:
    """三十七章：全部 MR 检视群（group_ids ∪ group_behaviors=mr_review 的群）。"""
    ids = {str(g) for g in (group_ids() or ()) if str(g).strip()}
    for gid, beh in (group_behaviors() or {}).items():
        if str(beh).strip().lower() == "mr_review" and str(gid).strip():
            ids.add(str(gid))
    return sorted(ids)


def display_bot_name(value) -> str:
    name = str(value or "").strip()
    return "团队助手" if not name or name in _LEGACY_BOT_NAMES else name


def bot_display_name() -> str:
    return display_bot_name(_LIVE("bot_display_name", "") or _BOT_DISPLAY_NAME)


def admin_acct() -> str:
    return _LIVE("admin_acct", _ADMIN_ACCT)


def max_reply_len() -> int:
    return int(_LIVE("max_reply_len", _MAX_REPLY_LEN))


def public_sender_max_rounds() -> int:
    return int(_LIVE("public_sender_max_rounds", 5))


def bot_mention_names() -> list[str]:
    """@ 识别名（阶段四 4.2 热加载）：config bot_mention_names 优先，留空回退
    硬编码兼容名单（防热改清空后 @ 失效）。"""
    live = list(_LIVE("bot_mention_names", ()) or ())
    return live or _BOT_MENTION_NAMES


def sender_whitelist():
    """已弃用的全局名单（运行时不再使用）。"""
    return _LIVE("sender_whitelist", ()) or ()


def sender_blacklist():
    """已弃用的全局名单（运行时不再使用）。"""
    return _LIVE("sender_blacklist", ()) or ()


def dm_whitelist():
    return _LIVE("dm_whitelist", ()) or ()


def dm_blacklist():
    return _LIVE("dm_blacklist", ()) or ()


def group_whitelist():
    return _LIVE("group_whitelist", ()) or ()


def group_blacklist():
    return _LIVE("group_blacklist", ()) or ()


def group_member_whitelist():
    return dict(_LIVE("group_member_whitelist", {}) or {})


def group_member_blacklist():
    return dict(_LIVE("group_member_blacklist", {}) or {})


def session_idle_sec() -> int:
    return int(_LIVE("session_idle_sec", 1800) or 1800)


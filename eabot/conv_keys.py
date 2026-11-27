# -*- coding: utf-8 -*-
"""可写会话键：一人一场所。

格式（只用稳定 ID，不用昵称；比较前去空白并忽略大小写）：
- 群聊：group_{群}_{人} — 同一群里两个人互不共享上下文
- 私聊：dm_{人} — 切勿写成 group__{人}

同时兼容历史键 g:{群}（整群共用，已弃用）和 p:{人}，避免旧测试与旧状态直接崩溃。
"""
from __future__ import annotations

from collections.abc import Iterable

__all__ = [
    "normalize_id", "normalize_id_list", "is_private_chat",
    "writable_conv_key", "parse_conv_key",
    "is_dm_key", "is_group_key", "group_id_from_key", "person_id_from_key",
    "reply_target",
]


def normalize_id(value) -> str:
    return str(value or "").strip().lower()


def normalize_id_list(ids: Iterable | None) -> frozenset[str]:
    if not ids:
        return frozenset()
    return frozenset(nid for nid in (normalize_id(x) for x in ids) if nid)


def is_private_chat(group_id) -> bool:
    gid = str(group_id or "").strip()
    return (not gid) or gid == "0"


def writable_conv_key(group_id, sender) -> str:
    """当前消息对应的可写会话键。群与私聊、以及同一人的不同群，彼此独立。"""
    sid = normalize_id(sender)
    if is_private_chat(group_id):
        return f"dm_{sid}"
    return f"group_{normalize_id(group_id)}_{sid}"


def parse_conv_key(key: str | None) -> dict:
    """解析会话键。未知格式时 kind='unknown'。"""
    k = str(key or "").strip()
    if k.startswith("dm_"):
        return {"kind": "dm", "group_id": "", "person": k[3:], "legacy": False}
    if k.startswith("p:"):
        return {"kind": "dm", "group_id": "", "person": normalize_id(k[2:]), "legacy": True}
    if k.startswith("group_"):
        rest = k[6:]
        # 群号在本项目中为纯数字/不含下划线；人员工号可能含下划线（如 p_xxx）
        if "_" not in rest:
            return {"kind": "unknown", "group_id": "", "person": "", "legacy": False}
        gid, _, person = rest.partition("_")
        return {"kind": "group", "group_id": normalize_id(gid),
                "person": normalize_id(person), "legacy": False}
    if k.startswith("g:"):
        return {"kind": "group", "group_id": normalize_id(k[2:]),
                "person": "", "legacy": True}
    return {"kind": "unknown", "group_id": "", "person": "", "legacy": False}


def is_dm_key(key: str | None) -> bool:
    return parse_conv_key(key)["kind"] == "dm"


def is_group_key(key: str | None) -> bool:
    return parse_conv_key(key)["kind"] == "group"


def group_id_from_key(key: str | None) -> str:
    return parse_conv_key(key)["group_id"]


def person_id_from_key(key: str | None) -> str:
    return parse_conv_key(key)["person"]


def reply_target(chat_key: str, sender: str = "") -> str:
    """回复目标：群会话回群，私聊回发送者。"""
    info = parse_conv_key(chat_key)
    if info["kind"] == "group" and info["group_id"]:
        return info["group_id"]
    return sender or info["person"]

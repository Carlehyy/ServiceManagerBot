# -*- coding: utf-8 -*-
"""收消息工号白名单 / 黑名单判定（纯函数，供 handle_message 与测试使用）。

规则：
- 工号比较前去空白、忽略大小写（h00914276 / H00914276 视为同一人）
- 黑名单优先：命中则拒绝（不回「收到」、不回文字）
- 白名单非空时，只允许名单中的工号（私聊与群内 @ 都走此规则）
- 白名单为空时，除黑名单外都允许（与空的 group_ids 语义一致）
- admin_acct 始终允许，即使误写入黑名单，或不在白名单中
- 跳过自身消息（self_sender）不是本函数的职责
"""
from __future__ import annotations

from collections.abc import Iterable


def normalize_sender_id(value) -> str:
    return str(value or "").strip().lower()


def normalize_sender_list(ids: Iterable | None) -> frozenset[str]:
    if not ids:
        return frozenset()
    out = set()
    for item in ids:
        nid = normalize_sender_id(item)
        if nid:
            out.add(nid)
    return frozenset(out)


def sender_is_allowed(sender, *, whitelist, blacklist, admin_acct) -> bool:
    """是否应对该发件人作答。admin 优先于黑/白名单。"""
    sid = normalize_sender_id(sender)
    admin = normalize_sender_id(admin_acct)
    if admin and sid == admin:
        return True
    if sid in normalize_sender_list(blacklist):
        return False
    allowed = normalize_sender_list(whitelist)
    if not allowed:
        return True
    return sid in allowed

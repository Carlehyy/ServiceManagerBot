# -*- coding: utf-8 -*-
"""按消息来源的访问控制（私聊名单 / 群名单 / 群内人员名单）。

确认规则：
- 群必须在群白名单中才会响应；空的群白名单 = 所有群都不回
  （改变旧版「空 group_ids=响应所有群」的行为）。
- 私聊、以及已允许群里的人员：空的人员白名单 = 除对应黑名单外都允许。
- 群权限不自动等于私聊权限，反之亦然。
- 人员被拒：回「没有权限」，不贴「收到」，不写入可写会话。
- 未登记 / 未允许的群保持静默（不回「没有权限」）。
- admin_acct 始终放行。
- 同一来源下同一对象既白又黑：保存时拒绝；运行时若遇脏数据，黑名单优先并记日志。
"""
from __future__ import annotations

from collections.abc import Iterable, Mapping

from eabot.conv_keys import is_private_chat, normalize_id, normalize_id_list

DENY_NO_PERM_TEXT = "没有权限"
ALLOW = "allow"
DENY_SILENT = "deny_silent"
DENY_NO_PERM = "deny_no_perm"


def find_list_conflicts(whitelist, blacklist) -> list[str]:
    return sorted(normalize_id_list(whitelist) & normalize_id_list(blacklist))


def _normalize_map(mapping: Mapping | None) -> dict[str, frozenset[str]]:
    out: dict[str, frozenset[str]] = {}
    if not mapping:
        return out
    for key, ids in dict(mapping).items():
        gid = normalize_id(key)
        if not gid:
            continue
        out[gid] = normalize_id_list(ids if isinstance(ids, Iterable) and not isinstance(ids, (str, bytes)) else [ids])
    return out


def find_map_conflicts(white_map, black_map) -> list[tuple[str, str]]:
    conflicts = []
    white = _normalize_map(white_map)
    black = _normalize_map(black_map)
    for gid in set(white) | set(black):
        for pid in sorted(white.get(gid, frozenset()) & black.get(gid, frozenset())):
            conflicts.append((gid, pid))
    return conflicts


def validate_acl_values(values: dict) -> list[str]:
    """保存前冲突检测。返回错误文案列表，空表示可通过。"""
    errors = []
    c = find_list_conflicts(values.get("dm_whitelist"), values.get("dm_blacklist"))
    if c:
        errors.append("私聊名单冲突，同一工号不能同时在白名单和黑名单： " + ", ".join(c))
    c = find_list_conflicts(values.get("group_whitelist"), values.get("group_blacklist"))
    if c:
        errors.append("群名单冲突，同一群不能同时在白名单和黑名单： " + ", ".join(c))
    mc = find_map_conflicts(values.get("group_member_whitelist"),
                            values.get("group_member_blacklist"))
    if mc:
        detail = ", ".join(f"{g}/{p}" for g, p in mc)
        errors.append("群内人员名单冲突，同一工号不能在同一群既白又黑： " + detail)
    # 旧全局名单若仍被提交，同样拦截
    c = find_list_conflicts(values.get("sender_whitelist"), values.get("sender_blacklist"))
    if c:
        errors.append("旧版全局工号名单冲突： " + ", ".join(c))
    return errors


def _person_allowed(person, *, whitelist, blacklist, admin_acct,
                    source: str = "") -> bool:
    sid = normalize_id(person)
    admin = normalize_id(admin_acct)
    if admin and sid == admin:
        return True
    white = normalize_id_list(whitelist)
    black = normalize_id_list(blacklist)
    if sid in black:
        if sid in white:
            print(f"[访问控制] 脏数据：{source} 中 {sid} 同时在白/黑名单，以黑名单为准")
        return False
    if not white:
        return True
    return sid in white


def effective_group_whitelist(group_whitelist, group_ids_legacy=None) -> frozenset[str]:
    """群白名单：新字段与历史 group_ids 取并集；两者都空 = 不响应任何群。"""
    return normalize_id_list(group_whitelist) | normalize_id_list(group_ids_legacy)


def member_lists_for_group(group_id, white_map, black_map) -> tuple[frozenset[str], frozenset[str]]:
    gid = normalize_id(group_id)
    white = _normalize_map(white_map)
    black = _normalize_map(black_map)
    return white.get(gid, frozenset()), black.get(gid, frozenset())


def evaluate_inbound(*, is_private: bool, sender, group_id="",
                     admin_acct="",
                     dm_whitelist=(), dm_blacklist=(),
                     group_whitelist=(), group_blacklist=(),
                     group_ids_legacy=(),
                     member_whitelist_map=None, member_blacklist_map=None) -> str:
    """判定一条入站消息。返回 ALLOW / DENY_SILENT / DENY_NO_PERM。"""
    sid = normalize_id(sender)
    admin = normalize_id(admin_acct)
    if admin and sid == admin:
        if is_private or is_private_chat(group_id):
            return ALLOW
        # 管理员在未登记的群里仍可对话（绕过）
        return ALLOW

    if is_private or is_private_chat(group_id):
        if _person_allowed(sender, whitelist=dm_whitelist, blacklist=dm_blacklist,
                           admin_acct=admin_acct, source="dm"):
            return ALLOW
        return DENY_NO_PERM

    gid = normalize_id(group_id)
    allowed_groups = effective_group_whitelist(group_whitelist, group_ids_legacy)
    blocked_groups = normalize_id_list(group_blacklist)
    if gid in blocked_groups:
        if gid in allowed_groups:
            print(f"[访问控制] 脏数据：群 {gid} 同时在白/黑名单，以黑名单为准")
        return DENY_SILENT
    if gid not in allowed_groups:
        return DENY_SILENT

    mw, mb = member_lists_for_group(gid, member_whitelist_map, member_blacklist_map)
    if _person_allowed(sender, whitelist=mw, blacklist=mb,
                       admin_acct=admin_acct, source=f"group:{gid}"):
        return ALLOW
    return DENY_NO_PERM


def apply_global_block(person, *, dm_blacklist, member_blacklist_map,
                       group_ids=()) -> tuple[list, dict]:
    """可选辅助：把某人写入私聊黑名单，以及给定/已有群的人员黑名单。"""
    sid = normalize_id(person)
    dm = list(normalize_id_list(dm_blacklist) | ({sid} if sid else set()))
    mapping = {k: list(v) for k, v in _normalize_map(member_blacklist_map).items()}
    for gid in normalize_id_list(group_ids) | set(mapping):
        cur = set(mapping.get(gid, ()))
        if sid:
            cur.add(sid)
        mapping[gid] = sorted(cur)
    return sorted(dm), mapping

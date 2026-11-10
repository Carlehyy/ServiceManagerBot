# -*- coding: utf-8 -*-
"""账号格式校验（设计 4.7 单一事实来源）。

现状：账号正则存在 3 份拷贝（earobot.py 回调 / send_msg.py / watcher.py），
阶段三（3.1）将把三处调用统一到本模块；正则本体来自 config 的
account_patterns（L1 策略层，热加载）。

默认正则与现状逐字一致：
  person: ``^[a-zA-Z](?:wx\\d+|\\d{8})$``   ①拼音首字母+8位数字 ②拼音首字母+wx+数字
  group:  ``^\\d{10,}$``                     ≥10 位纯数字视为群 ID
"""
from __future__ import annotations

import re

__all__ = ["DEFAULT_PATTERNS", "valid_account", "account_kind"]

DEFAULT_PATTERNS: dict[str, str] = {
    "person": r"^[a-zA-Z](?:wx\d+|\d{8})$",
    "group": r"^\d{10,}$",
}


def _compiled(patterns: dict[str, str] | None) -> dict[str, re.Pattern]:
    src = patterns if patterns else DEFAULT_PATTERNS
    out = {}
    for kind, pat in src.items():
        try:
            out[kind] = re.compile(pat)
        except re.error as e:
            raise ValueError(f"account_patterns.{kind} 正则非法: {pat!r} ({e})") from e
    return out


def account_kind(account: str, patterns: dict[str, str] | None = None) -> str | None:
    """返回账号类型 "person" / "group"；不匹配返回 None。"""
    acct = (account or "").strip()
    if not acct:
        return None
    for kind, rx in _compiled(patterns).items():
        if rx.match(acct):
            return kind
    return None


def valid_account(account: str, patterns: dict[str, str] | None = None) -> bool:
    """个人账号或群 ID 均视为有效（与 send_msg.py / 回调口径一致）。"""
    return account_kind(account, patterns) is not None

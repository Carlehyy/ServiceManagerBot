# -*- coding: utf-8 -*-
"""回复方式：群聊必须引用原消息，私聊直接回复、不引用。"""
from __future__ import annotations

REPLY_QUOTE = "quote"
REPLY_DIRECT = "direct"


def reply_mode(is_private: bool) -> str:
    """群聊用引用回复标明在回谁；私聊对面只有一人，直接回复。"""
    return REPLY_DIRECT if is_private else REPLY_QUOTE

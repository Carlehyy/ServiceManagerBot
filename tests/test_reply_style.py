# -*- coding: utf-8 -*-
"""群聊引用回复；私聊直接回复；未登记群不发送。"""
from __future__ import annotations

import asyncio
import unittest
from unittest.mock import AsyncMock, patch

from eabot.access_control import (
    ALLOW, DENY_NO_PERM, DENY_NO_PERM_TEXT, DENY_SILENT, evaluate_inbound,
)
from eabot.reply_style import REPLY_DIRECT, REPLY_QUOTE, reply_mode
from eabot.wsbot import WSBot


ADMIN = "h00914276"
TEAM = "t00100001"
OTHER = "z00804913"
GID = "490481024"


def _decision(is_private, sender, group_id="", **kw):
    base = dict(
        is_private=is_private, sender=sender, group_id=group_id,
        admin_acct=ADMIN,
        dm_whitelist=(), dm_blacklist=(),
        group_whitelist=(GID,), group_blacklist=(),
        group_ids_legacy=(),
        member_whitelist_map={}, member_blacklist_map={},
    )
    base.update(kw)
    return evaluate_inbound(**base)


def planned_send(is_private, decision):
    """与 handle_message 一致：静默不发；否则按场所选择引用或直接回复。"""
    if decision == DENY_SILENT:
        return None
    text = DENY_NO_PERM_TEXT if decision == DENY_NO_PERM else "ok"
    return reply_mode(is_private), text


class TestReplyMode(unittest.TestCase):
    def test_group_quotes_dm_direct(self):
        self.assertEqual(reply_mode(False), REPLY_QUOTE)
        self.assertEqual(reply_mode(True), REPLY_DIRECT)


class TestPolicyMatrix(unittest.TestCase):
    def test_group_success_and_no_perm_use_quote(self):
        d = _decision(False, TEAM, GID)
        self.assertEqual(d, ALLOW)
        self.assertEqual(planned_send(False, d), (REPLY_QUOTE, "ok"))

        d = _decision(False, OTHER, GID, member_blacklist_map={GID: [OTHER]})
        self.assertEqual(d, DENY_NO_PERM)
        self.assertEqual(planned_send(False, d), (REPLY_QUOTE, "没有权限"))

    def test_dm_success_and_no_perm_are_direct(self):
        d = _decision(True, TEAM, "")
        self.assertEqual(d, ALLOW)
        self.assertEqual(planned_send(True, d), (REPLY_DIRECT, "ok"))

        d = _decision(True, OTHER, "", dm_blacklist=(OTHER,))
        self.assertEqual(d, DENY_NO_PERM)
        self.assertEqual(planned_send(True, d), (REPLY_DIRECT, "没有权限"))

    def test_unregistered_group_sends_nothing(self):
        d = _decision(False, TEAM, "999")
        self.assertEqual(d, DENY_SILENT)
        self.assertIsNone(planned_send(False, d))


class TestSendUserReplyPath(unittest.TestCase):
    def _bot(self):
        bot = object.__new__(WSBot)
        bot.send_reply_with_quote = AsyncMock()
        bot.send_group_message = AsyncMock()
        return bot

    def test_group_success_and_denial_quote(self):
        bot = self._bot()
        with patch("eabot.wsbot._group_context") as gc, patch("eabot.wsbot._bot_display_name", return_value="Bot"):
            gc.get_buffer.return_value.append = lambda *a, **k: None
            asyncio.run(bot.send_user_reply(False, GID, "m1", "你好"))
            asyncio.run(bot.send_user_reply(False, GID, "m2", DENY_NO_PERM_TEXT))
        bot.send_reply_with_quote.assert_any_call(GID, "m1", "你好", "")
        bot.send_reply_with_quote.assert_any_call(GID, "m2", "没有权限", "")
        bot.send_group_message.assert_not_called()

    def test_dm_success_and_denial_direct(self):
        bot = self._bot()
        with patch("eabot.wsbot._group_context") as gc:
            gc.get_buffer.return_value.append = lambda *a, **k: None
            asyncio.run(bot.send_user_reply(True, TEAM, "m3", "你好"))
            asyncio.run(bot.send_user_reply(True, OTHER, "m4", DENY_NO_PERM_TEXT))
        bot.send_group_message.assert_any_call("你好", TEAM)
        bot.send_group_message.assert_any_call("没有权限", OTHER)
        bot.send_reply_with_quote.assert_not_called()

    def test_handle_message_source_silent_and_log_after_acl(self):
        from pathlib import Path
        src = (Path(__file__).resolve().parents[1] / "eabot" / "wsbot.py").read_text(encoding="utf-8")
        # 未登记群在发「没有权限」和写入可写会话之前就 return
        silent = src.find('if decision == DENY_SILENT:')
        no_perm = src.find('if decision == DENY_NO_PERM:')
        log_pos = src.find("log_msg(sender, text, msg_id, chat_key")
        self.assertGreater(silent, 0)
        self.assertGreater(no_perm, silent)
        self.assertGreater(log_pos, no_perm)
        self.assertIn("未登记或已拉黑的群，静默", src)
        self.assertIn("通过 ACL 后才写入可写会话", src)


if __name__ == "__main__":
    unittest.main()

# -*- coding: utf-8 -*-
"""sender_is_allowed：空名单、仅白、仅黑、黑优先、大小写/空白、管理员绕过。"""
from __future__ import annotations

import unittest

from eabot.sender_filter import sender_is_allowed, normalize_sender_id, normalize_sender_list

ADMIN = "h00914276"
TEAM = "t00100001"
OTHER = "z00804913"
PUBLIC = "p_Someone"


class TestNormalize(unittest.TestCase):
    def test_id_strip_case(self):
        self.assertEqual(normalize_sender_id("  H00914276  "), "h00914276")
        self.assertEqual(normalize_sender_id(""), "")
        self.assertEqual(normalize_sender_id(None), "")

    def test_list_drops_blank(self):
        self.assertEqual(normalize_sender_list([" T00100001 ", "", "  "]), frozenset({"t00100001"}))
        self.assertEqual(normalize_sender_list(None), frozenset())
        self.assertEqual(normalize_sender_list([]), frozenset())


class TestSenderIsAllowed(unittest.TestCase):
    def test_empty_lists_allow_everyone(self):
        self.assertTrue(sender_is_allowed(OTHER, whitelist=[], blacklist=[], admin_acct=ADMIN))
        self.assertTrue(sender_is_allowed(PUBLIC, whitelist=(), blacklist=(), admin_acct=ADMIN))

    def test_whitelist_only(self):
        wl = [TEAM]
        self.assertTrue(sender_is_allowed(TEAM, whitelist=wl, blacklist=[], admin_acct=ADMIN))
        self.assertFalse(sender_is_allowed(OTHER, whitelist=wl, blacklist=[], admin_acct=ADMIN))
        self.assertFalse(sender_is_allowed(PUBLIC, whitelist=wl, blacklist=[], admin_acct=ADMIN))

    def test_blacklist_only(self):
        bl = [OTHER]
        self.assertFalse(sender_is_allowed(OTHER, whitelist=[], blacklist=bl, admin_acct=ADMIN))
        self.assertTrue(sender_is_allowed(TEAM, whitelist=[], blacklist=bl, admin_acct=ADMIN))

    def test_both_blacklist_wins(self):
        # 同时在白名单和黑名单 → 拒绝（管理员除外）
        ids = [TEAM]
        self.assertFalse(sender_is_allowed(TEAM, whitelist=ids, blacklist=ids, admin_acct=ADMIN))
        self.assertFalse(sender_is_allowed(OTHER, whitelist=ids, blacklist=ids, admin_acct=ADMIN))

    def test_case_and_whitespace(self):
        self.assertTrue(sender_is_allowed("  T00100001 ", whitelist=["t00100001"], blacklist=[], admin_acct=ADMIN))
        self.assertFalse(sender_is_allowed("  Z00804913 ", whitelist=["t00100001"], blacklist=[], admin_acct=ADMIN))
        self.assertFalse(sender_is_allowed("z00804913", whitelist=[], blacklist=["  Z00804913  "], admin_acct=ADMIN))

    def test_admin_bypass_whitelist(self):
        self.assertTrue(sender_is_allowed(ADMIN, whitelist=[TEAM], blacklist=[], admin_acct=ADMIN))
        self.assertTrue(sender_is_allowed("  H00914276 ", whitelist=[TEAM], blacklist=[], admin_acct="h00914276"))

    def test_admin_bypass_blacklist(self):
        self.assertTrue(sender_is_allowed(ADMIN, whitelist=[], blacklist=[ADMIN], admin_acct=ADMIN))
        self.assertTrue(sender_is_allowed(ADMIN, whitelist=[TEAM], blacklist=[ADMIN], admin_acct="H00914276"))

    def test_empty_admin_does_not_bypass(self):
        # 未配置管理员时，空字符串不能当成“人人都是管理员”
        self.assertFalse(sender_is_allowed("", whitelist=[TEAM], blacklist=[], admin_acct=""))
        self.assertFalse(sender_is_allowed(OTHER, whitelist=[TEAM], blacklist=[], admin_acct=""))


if __name__ == "__main__":
    unittest.main()

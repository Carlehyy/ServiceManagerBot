# -*- coding: utf-8 -*-
"""可写会话键：一人一场所，兼容历史 g:/p: 键。"""
from __future__ import annotations

import unittest

from eabot.conv_keys import (
    group_id_from_key, is_dm_key, is_group_key, is_private_chat,
    normalize_id, parse_conv_key, person_id_from_key, reply_target,
    writable_conv_key,
)


class TestWritableConvKey(unittest.TestCase):
    def test_dm_key(self):
        self.assertEqual(writable_conv_key("", "H00914276"), "dm_h00914276")
        self.assertEqual(writable_conv_key("0", "  p_AutoFixBot  "), "dm_p_autofixbot")
        self.assertTrue(is_private_chat(""))
        self.assertTrue(is_private_chat("0"))
        self.assertFalse(is_private_chat("490481024"))

    def test_group_key_person_may_have_underscore(self):
        k = writable_conv_key("490481024", "p_Someone")
        self.assertEqual(k, "group_490481024_p_someone")
        self.assertNotIn("group__", k)
        self.assertEqual(group_id_from_key(k), "490481024")
        self.assertEqual(person_id_from_key(k), "p_someone")
        self.assertTrue(is_group_key(k))
        self.assertFalse(is_dm_key(k))

    def test_same_person_two_groups_are_distinct(self):
        a = writable_conv_key("111", "u1")
        b = writable_conv_key("222", "u1")
        c = writable_conv_key("", "u1")
        self.assertEqual(a, "group_111_u1")
        self.assertEqual(b, "group_222_u1")
        self.assertEqual(c, "dm_u1")
        self.assertEqual(len({a, b, c}), 3)

    def test_legacy_keys(self):
        g = parse_conv_key("g:490481024")
        self.assertEqual(g["kind"], "group")
        self.assertEqual(g["group_id"], "490481024")
        self.assertEqual(g["person"], "")
        self.assertTrue(g["legacy"])
        p = parse_conv_key("p:H00914276")
        self.assertEqual(p["kind"], "dm")
        self.assertEqual(p["person"], "h00914276")
        self.assertTrue(is_dm_key("p:H00914276"))
        self.assertTrue(is_group_key("g:490481024"))

    def test_reply_target(self):
        self.assertEqual(reply_target("group_490481024_u1", "u1"), "490481024")
        self.assertEqual(reply_target("dm_u1", "u1"), "u1")
        self.assertEqual(normalize_id("  AB_C  "), "ab_c")


if __name__ == "__main__":
    unittest.main()

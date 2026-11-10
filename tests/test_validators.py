# -*- coding: utf-8 -*-
"""eabot.validators 账号校验测试（口径与 earobot/send_msg/watcher 现状一致）。"""
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from eabot.validators import (  # noqa: E402
    account_kind, valid_account, DEFAULT_PATTERNS)


class TestAccountKind(unittest.TestCase):
    def test_person_8digit(self):
        self.assertEqual(account_kind("l30026134"), "person")

    def test_person_wx(self):
        self.assertEqual(account_kind("twx1159283"), "person")

    def test_group_10plus(self):
        self.assertEqual(account_kind("1028026356555883083"), "group")

    def test_9digit_not_group(self):
        # 490481024 是 9 位——按现状口径不是群 ID
        self.assertIsNone(account_kind("490481024"))

    def test_rejects_bad(self):
        self.assertIsNone(account_kind("bad"))
        self.assertIsNone(account_kind(""))

    def test_whitespace_stripped(self):
        self.assertEqual(account_kind("  l30026134  "), "person")

    def test_valid_account(self):
        self.assertTrue(valid_account("l30026134"))
        self.assertTrue(valid_account("1028026356555883083"))
        self.assertFalse(valid_account("wx123"))
        self.assertFalse(valid_account(""))

    def test_custom_patterns(self):
        pats = {"person": "^P-\\d+$", "group": "^G\\d+$"}
        self.assertEqual(account_kind("P-123", pats), "person")
        self.assertIsNone(account_kind("l30026134", pats))
        self.assertEqual(account_kind("G99", pats), "group")

    def test_default_patterns_match_current_code(self):
        # 与 earobot.py / send_msg.py / watcher.py 三处现状逐字一致
        self.assertEqual(DEFAULT_PATTERNS["person"], r"^[a-zA-Z](?:wx\d+|\d{8})$")
        self.assertEqual(DEFAULT_PATTERNS["group"], r"^\d{10,}$")
        self.assertTrue(re.match(DEFAULT_PATTERNS["person"], "l30026134"))
        self.assertFalse(re.match(DEFAULT_PATTERNS["person"], "l30026"))
        self.assertTrue(re.match(DEFAULT_PATTERNS["group"], "1234567890"))

    def test_invalid_regex_raises(self):
        with self.assertRaises(ValueError):
            account_kind("x", {"person": "([unclosed"})


if __name__ == "__main__":
    unittest.main()

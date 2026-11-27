# -*- coding: utf-8 -*-
"""MR ② 阶段 C 测试：/会话 命令族 + 模板 + help/命令注册。

设计来源：docs/architecture/multi-group-memory-design.md 3.5（权限定案：新话题/切槽
全员可用、重置管理员或发起人；UI 不带话题提示噪音）。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import earobot  # noqa: E402
from eabot.session import Scene  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


class TestCommandRouting(unittest.TestCase):

    def test_rules_registered(self):
        self.assertEqual(earobot.match_command("/会话"), "session")
        self.assertEqual(earobot.match_command("/会话列表"), "session")
        self.assertEqual(earobot.match_command("/会话切 t1"), "session")
        self.assertEqual(earobot.match_command("/会话重置"), "session")
        self.assertEqual(earobot.match_command("/新话题"), "session")
        # /新话题 不得被 /监听 或其它规则截胡
        self.assertIsNone(earobot.match_command("普通聊天"))

    def test_intent_handlers_registered(self):
        self.assertEqual(earobot.INTENT_HANDLERS.get("session"),
                         "handle_session")

    def test_help_mentions_session(self):
        self.assertIn("/新话题", earobot.HELP_TEXT)
        self.assertIn("/会话", earobot.HELP_TEXT)


class TestHandleSession(unittest.TestCase):
    CK = "g:unit_session_cmd"

    def setUp(self):
        earobot.ROUTER._set_cursor(self.CK, Scene.CHAT, 0)
        earobot.STATE.setdefault("sessions", {})

    def tearDown(self):
        earobot.ROUTER._set_cursor(self.CK, Scene.CHAT, 0)
        for k in [k for k in earobot.STATE["sessions"]
                  if self.CK in k]:
            earobot.STATE["sessions"].pop(k, None)

    def _run(self, question, sender="anyone"):
        return earobot.handle_session(
            question, "", "", self.CK, sender, None)

    def test_new_topic_rotates(self):
        r = self._run("/新话题")
        self.assertIn("新话题", r.answer)
        self.assertIn("t1", r.answer)
        self.assertEqual(
            earobot.ROUTER.current_topic(self.CK, Scene.CHAT), "t1")

    def test_topic_disabled(self):
        from tests.test_stage_b_wiring import _patch_live
        restore = _patch_live({"session_topic_enabled": False})
        try:
            r = self._run("/新话题")
        finally:
            restore()
        self.assertIn("关闭", r.answer)
        self.assertEqual(
            earobot.ROUTER.current_topic(self.CK, Scene.CHAT), "main")

    def test_switch_topic(self):
        earobot.ROUTER._set_cursor(self.CK, Scene.CHAT, 2)
        r = self._run("/会话切 t1")
        self.assertIn("t1", r.answer)
        self.assertEqual(
            earobot.ROUTER.current_topic(self.CK, Scene.CHAT), "t1")

    def test_switch_topic_invalid(self):
        r = self._run("/会话切 t99")
        self.assertIn("无效", r.answer)
        r2 = self._run("/会话切 xyz")
        self.assertIn("无效", r2.answer)

    def test_reset_by_admin(self):
        key = earobot.skey(self.CK, Scene.CHAT)
        earobot.STATE["sessions"][key] = "uuid-x"
        r = self._run("/会话重置", sender="l30026134")   # admin_acct
        self.assertIn("重置", r.answer)
        self.assertNotIn(key, earobot.STATE["sessions"])

    def test_reset_by_stranger_denied_in_group(self):
        key = earobot.skey(self.CK, Scene.CHAT)
        earobot.STATE["sessions"][key] = "uuid-x"
        r = self._run("/会话重置", sender="stranger")
        # 群聊陌生人不可重置
        self.assertIn("管理员", r.answer)
        self.assertIn(key, earobot.STATE["sessions"])

    def test_reset_private_anyone(self):
        key = earobot.skey("p:l30026134", Scene.CHAT)
        earobot.STATE["sessions"][key] = "uuid-p"
        r = earobot.handle_session(
            "/会话重置", "", "", "p:l30026134", "l30026134", None)
        self.assertIn("重置", r.answer)
        self.assertNotIn(key, earobot.STATE["sessions"])

    def test_list_renders_rows(self):
        key = earobot.skey(self.CK, Scene.CHAT)
        earobot.STATE["sessions"][key] = "uuid-l"
        earobot.SESSION_STORE.set(key, "uuid-l", kind="chat")
        r = self._run("/会话")
        self.assertIn("会话", r.answer)
        self.assertIn("chat", r.answer)
        self.assertIn(self.CK, r.answer)
        earobot.SESSION_STORE.drop(key)

    def test_list_empty_friendly(self):
        r = self._run("/会话")
        self.assertTrue(r.answer)   # 有文案（空态提示）不抛错

    def test_usage_renders(self):
        # /会话 裸命令也走 list 分支（同 /监听 先例），usage 模板可渲染
        from eabot.template import render as render_tpl
        from earobot import _session_tpl
        out = render_tpl(_session_tpl("usage"),
                         {"bot_display_name": "WeITSMbot"})
        self.assertIn("/新话题", out)
        self.assertIn("/会话重置", out)


class TestSessionTemplatesGolden(unittest.TestCase):
    """模板渲染与文案结构一致（golden：关键字段全出现）。"""

    def test_tpl_file_loads(self):
        import json
        data = json.loads(
            (ROOT / "templates" / "session-formats.json").read_text(
                encoding="utf-8-sig"))
        for key in ("list_header", "list_item", "list_empty", "list_footer",
                    "usage", "topic_rotated", "topic_switched",
                    "topic_invalid", "topic_disabled",
                    "reset_done", "reset_denied", "reset_empty"):
            self.assertIn(key, data, f"缺少模板键 {key}")

    def test_no_uinoise_in_templates(self):
        # 评审点 3：切话题后不带"（已开新话题）"类正文脚注——
        # topic_rotated 只作为命令回执出现（非回复正文模板）
        import json
        data = json.loads(
            (ROOT / "templates" / "session-formats.json").read_text(
                encoding="utf-8-sig"))
        reply_tpls = (ROOT / "templates" / "reply-formats.json").read_text(
            encoding="utf-8-sig")
        self.assertNotIn("话题", reply_tpls)   # 回复正文模板不掺话题标记


if __name__ == "__main__":
    unittest.main()

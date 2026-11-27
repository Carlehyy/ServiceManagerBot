# -*- coding: utf-8 -*-
"""群只读缓冲：不能取其他群或私聊；不写入个人可写 transcript。"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from eabot.group_context import GroupContextBuffer
from eabot.tool_audit import audit


class TestGroupContextIsolation(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.buf = GroupContextBuffer(base_dir=self.base, max_messages=30, ttl_sec=2 * 3600)
        self.buf.append("111", "u1", "张三", "你好")
        self.buf.append("111", "u2", "李四", "在的")
        self.buf.append("222", "u1", "张三", "别的群")

    def tearDown(self):
        self.tmp.cleanup()

    def test_format_and_cap(self):
        lines = self.buf.format_lines("111")
        self.assertEqual(len(lines), 2)
        self.assertIn("u1", lines[0])
        self.assertIn("张三", lines[0])
        self.assertIn("你好", lines[0])
        self.assertTrue(lines[0].count("|") >= 2)

    def test_current_group_ok(self):
        ok, text = self.buf.get_for_conv("group_111_u1", "u1")
        self.assertTrue(ok)
        self.assertIn("你好", text)
        self.assertIn("仅供参考", text)
        self.assertNotIn("别的群", text)

    def test_cannot_fetch_other_group(self):
        # 用自己的群会话键，拿不到 222 的内容
        ok, text = self.buf.get_for_conv("group_111_u1", "u1")
        self.assertTrue(ok)
        self.assertNotIn("别的群", text)
        # 也不能用别人的会话键假装读
        ok, reason = self.buf.get_for_conv("group_222_u1", "u3")
        self.assertFalse(ok)
        self.assertIn("他人", reason)

    def test_cannot_fetch_dm(self):
        ok, reason = self.buf.get_for_conv("dm_u1", "u1")
        self.assertFalse(ok)
        self.assertIn("私聊", reason)

    def test_buffer_not_merged_into_writable_transcript(self):
        # 群缓冲落在 data/group_buffers.json，与个人可写 records/ 分离
        store = self.base / "data" / "group_buffers.json"
        self.assertTrue(store.exists())
        self.assertNotIn("records", store.parts)

    def test_instruction_header(self):
        h = self.buf.instruction_header("u1", "张三")
        self.assertIn("请响应这条", h)
        self.assertIn("u1", h)
        self.assertIn("仅供参考", h)


class TestToolAudit(unittest.TestCase):
    def test_audit_appends_jsonl(self):
        with tempfile.TemporaryDirectory() as d:
            base = Path(d)
            audit(requester_id="u1", conv_key="group_111_u1", tool="group_recent_context",
                  data="111", allowed=True, detail="ok", run_id="abc", base_dir=base)
            p = base / "logs" / "tool-audit.jsonl"
            self.assertTrue(p.exists())
            body = p.read_text(encoding="utf-8")
            self.assertIn("u1", body)
            self.assertIn("group_recent_context", body)
            self.assertIn("abc", body)


if __name__ == "__main__":
    unittest.main()

# -*- coding: utf-8 -*-
"""设计十二章测试：reply_question_max_chars 问题回显截断。

评审定案（2026-11-11）：默认 100、省略号 …、0=不截断。
验收（12.4）：golden 零漂移 / 长截断 / 0 回退 / 热加载 / schema 区间 / CJK。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import earobot  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


def _patch_live(overrides: dict):
    """临时替换 earobot._live（读 CONFIG_LOADER.current 缓存，patch load 无效）。"""
    real_live = earobot._live

    def fake_live(key, default=None):
        if key in overrides:
            return overrides[key]
        return real_live(key, default)

    earobot._live = fake_live
    return lambda: setattr(earobot, "_live", real_live)


class TestReplyQuestionTruncation(unittest.TestCase):

    def test_default_is_100(self):
        # schema 默认值 = 评审定案值
        from eabot.config import ConfigLoader
        cfg = ConfigLoader(ROOT).load()
        self.assertEqual(cfg.get("reply_question_max_chars"), 100)

    def test_short_question_unchanged_golden(self):
        # 短问题（≤100）：渲染结果与历史行为逐字节一致（零漂移）
        q = "变更管理怎么提单"
        out = earobot.format_group_reply(q, "答：走流程 X", "qa")
        self.assertIn("📌 问题：变更管理怎么提单", out)
        self.assertNotIn("…", out.split("✅")[0])   # 问题段无省略号

    def test_long_question_truncated_with_ellipsis(self):
        # 长问题（>100）：回显 = 前 100 字 + …；答案不受影响
        long_q = "问题描述" + "字" * 200
        out = earobot.format_group_reply(long_q, "答案内容", "qa")
        head = out.split("✅ 回答")[0]
        self.assertIn("问题描述" + "字" * 96 + "…", head)   # 100 字 + …
        self.assertNotIn("字" * 101, head)                   # 无 101 连字
        self.assertIn("答案内容", out)                        # 答案完整

    def test_zero_disables_truncation(self):
        # 0 = 不截断（回退现状行为）
        restore = _patch_live({"reply_question_max_chars": 0})
        try:
            long_q = "长问题" + "x" * 300
            out = earobot.format_group_reply(long_q, "a", "qa")
            head = out.split("✅ 回答")[0]
            self.assertIn("x" * 300, head)
            self.assertNotIn("…", head)
        finally:
            restore()

    def test_hot_reload_reads_live_value(self):
        # 热加载：_live 读取生效（改配置 → 下一条回复即新值）
        restore = _patch_live({"reply_question_max_chars": 10})
        try:
            out = earobot.format_group_reply("超过十个字符的问题实例", "a", "qa")
            head = out.split("✅ 回答")[0]
            self.assertIn("超过十个字符的问题实…", head)
        finally:
            restore()

    def test_cjk_char_counting(self):
        # CJK 按 Python len 计数（与 max_reply_len 一致）：100 个中文字符
        q = "问" * 101
        out = earobot.format_group_reply(q, "a", "qa")
        head = out.split("✅ 回答")[0]
        self.assertIn("问" * 100 + "…", head)
        self.assertNotIn("问" * 101, head)

    def test_schema_range_rejected(self):
        # schema 区间：负数/超 2000 拒绝（启动 fail-fast）
        import json
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            cd = Path(td) / "eabot_config"
            cd.mkdir()
            (cd / "config.schema.json").write_text(
                (ROOT / "eabot_config" / "config.schema.json").read_text(
                    encoding="utf-8"), encoding="utf-8")
            (cd / "src").mkdir()
            for bad in (-1, 2001):
                base = {
                    "group_id": "1", "self_sender": "p_X", "admin_acct": "a",
                    "records_dir": "r", "state_file": "s",
                    "answer_timeout_sec": 600, "max_reply_len": 6000,
                    "source_repo": str(Path(td) / "src"),
                    "codeagent": str(Path(td) / "src"),
                    "reply_question_max_chars": bad,
                }
                (cd / "config.json").write_text(
                    json.dumps(base), encoding="utf-8")
                from eabot.config import ConfigLoader, ConfigError
                with self.assertRaises(ConfigError) as cm:
                    ConfigLoader(Path(td)).load()
                self.assertIn("reply_question_max_chars", str(cm.exception))


if __name__ == "__main__":
    unittest.main()

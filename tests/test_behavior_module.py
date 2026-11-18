# -*- coding: utf-8 -*-
"""十六章：行为模式模块单测（设计 docs/design_behavior-module.md）。"""
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from eabot import behavior as B

ROOT = Path(__file__).resolve().parent.parent


class TestResolveBehavior(unittest.TestCase):
    def test_unconfigured_default(self):
        self.assertEqual(B.resolve_behavior({}, "123"), "default")
        self.assertEqual(B.resolve_behavior(None, "123"), "default")

    def test_configured_mr_review(self):
        self.assertEqual(B.resolve_behavior({"123": "mr_review"}, "123"), "mr_review")

    def test_invalid_falls_back(self):
        self.assertEqual(B.resolve_behavior({"123": "bogus"}, "123"), "default")


class TestExtractLink(unittest.TestCase):
    def test_codehub_g(self):
        r = B.extract_mr_link(
            "看下 https://codehub-g.huawei.com/IT_Environment_Control/engage-grc/"
            "engage-task-portal/merge_requests/282 谢谢")
        self.assertIsNotNone(r)
        url, repo, mid = r
        self.assertEqual(mid, "282")
        self.assertEqual(repo, "IT_Environment_Control/engage-grc/engage-task-portal")
        self.assertTrue(url.startswith("https://codehub-g.huawei.com/"))

    def test_codehub_dg(self):
        r = B.extract_mr_link("https://codehub-dg-g.huawei.com/a/b/merge_requests/7")
        self.assertIsNotNone(r)
        self.assertEqual(r[2], "7")

    def test_non_codehub_domain_rejected(self):
        self.assertIsNone(B.extract_mr_link("https://evil.example.com/a/b/merge_requests/1"))
        self.assertIsNone(
            B.extract_mr_link("https://codehub-g.huawei.com.evil.com/a/merge_requests/1"))

    def test_non_mr_path_rejected(self):
        self.assertIsNone(B.extract_mr_link("https://codehub-g.huawei.com/a/b/tree/master"))


class TestEmoji(unittest.TestCase):
    def test_map_defaults(self):
        self.assertEqual(B.map_risk_emoji("high"), "叉")
        self.assertEqual(B.map_risk_emoji("medium_func"), "叉")   # 功能性 medium 细分
        for lvl in ("medium", "low", "none"):
            self.assertEqual(B.map_risk_emoji(lvl), "勾")

    def test_map_override_and_fail(self):
        self.assertEqual(B.map_risk_emoji("high", {"high": "叉"}), "叉")
        self.assertEqual(B.map_risk_emoji(""), "叉")        # 未知 → fail
        self.assertEqual(B.map_risk_emoji("bogus"), "叉")
        self.assertEqual(B.map_risk_emoji("medium_func", {"medium_func": "叹号"}), "叹号")

    def test_payload(self):
        self.assertEqual(B.emoji_payload("勾"), "\u2060[勾]")
        self.assertEqual(B.emoji_payload(""), "")


class TestMediumFuncParse(unittest.TestCase):
    """medium 细分（用户 2026-11-18 定案）：medium_func 须优先于 medium 匹配。"""

    def test_parse_medium_func(self):
        self.assertEqual(B.parse_quick_result("RISK:medium_func"), "medium_func")
        self.assertEqual(B.parse_quick_result("RISK: MEDIUM_FUNC"), "medium_func")
        self.assertEqual(B.parse_quick_result("RISK：medium_func"), "medium_func")

    def test_plain_medium_still_works(self):
        self.assertEqual(B.parse_quick_result("RISK:medium"), "medium")
        self.assertNotEqual(B.parse_quick_result("RISK:medium"), "medium_func")


class TestProductRead(unittest.TestCase):
    def test_coordinator_path(self):
        p = B.product_coordinator_path("A/B/c", "42")
        self.assertEqual(p.name, "mr_coordinator.json")
        self.assertEqual(p.parent.name, "mr_A_B_c_42")

    def test_read_risk(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "mr_coordinator.json"
            p.write_text(json.dumps({"risk_level": "medium"}), encoding="utf-8")
            self.assertEqual(B.read_product_risk(p), "medium")
            p.write_text("{bad", encoding="utf-8")
            self.assertEqual(B.read_product_risk(p), "")
            self.assertEqual(B.read_product_risk(Path(d) / "missing.json"), "")


class TestQuickParse(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(B.parse_quick_result("...\nRISK:high"), "high")
        self.assertEqual(B.parse_quick_result("RISK：MEDIUM"), "medium")
        self.assertEqual(B.parse_quick_result("无标记"), "")


class TestTaskDataclass(unittest.TestCase):
    def test_key_and_state(self):
        t = B.MRReviewTask(mr_url="u", repo="a/b", mr_id="1", trigger_by="x",
                           group_id="g", msg_id="m", receiver_id="r")
        self.assertEqual(t.dedup_key, "a/b#1")
        s = t.to_state()
        for k in ("mr_url", "status", "risk_level", "emoji_sent", "trigger_by"):
            self.assertIn(k, s)


class TestSkipReason(unittest.TestCase):
    def test_states(self):
        import earobot
        bot = object.__new__(earobot.WSBot)
        bot._mr_tasks = {}
        with mock.patch.object(earobot, "STATE", {"mr_reviews": {}}), \
                mock.patch.object(earobot, "_live",
                                  side_effect=lambda k, d=None:
                                  {"mr_review_dedup_window_sec": 100}.get(k, d)):
            self.assertEqual(bot._mr_skip_reason("k"), "")
            bot._mr_tasks["k"] = {"status": "running"}
            self.assertEqual(bot._mr_skip_reason("k"), "进行中")
            bot._mr_tasks["k"] = {"status": "done", "finished_ts": 0}
            self.assertEqual(bot._mr_skip_reason("k"), "")   # 远超窗口
            bot._mr_tasks["k"] = {"status": "done", "finished_ts": time.time()}
            self.assertEqual(bot._mr_skip_reason("k"), "窗口内已检视")


class TestRepoMutex(unittest.TestCase):
    """K6：同 repo 互斥（clone 工作目录共享，并行会串改代码）。"""

    def test_repo_busy(self):
        import earobot
        bot = object.__new__(earobot.WSBot)
        bot._mr_tasks = {
            "repoA/x#1": {"status": "running", "repo": "repoA/x"},
            "repoA/x#2": {"status": "done", "repo": "repoA/x"},
            "repoB/y#3": {"status": "done", "repo": "repoB/y"},
        }
        self.assertTrue(bot._mr_repo_busy("repoA/x"))    # 有 running → 互斥
        self.assertFalse(bot._mr_repo_busy("repoB/y"))   # 仅 done → 放行
        self.assertFalse(bot._mr_repo_busy("repoC/z"))   # 无记录 → 放行


class TestWiringStatic(unittest.TestCase):
    """静态防回退：接线位置与实测表情名。"""

    def test_branch_before_mention_check(self):
        """回归（2026-11-18 实盘 bug）：链接分支必须早于 @检测，
        否则未 @ 的链接消息在 @检测处直接 return，永远走不到。"""
        src = ROOT.joinpath("earobot.py").read_text(encoding="utf-8")
        i_branch = src.find('_group_behavior(group_id) == "mr_review"')
        i_mention = src.find("群消息未@机器人，忽略")
        self.assertGreater(i_branch, 0)
        self.assertGreater(i_mention, 0)
        self.assertLess(i_branch, i_mention)   # 链接分支必须先于 @检测

    def test_emoji_names_measured(self):
        src = ROOT.joinpath("eabot/behavior.py").read_text(encoding="utf-8")
        self.assertIn("勾", src)
        self.assertIn("叉", src)
        self.assertIn("U+2060", src)


if __name__ == "__main__":
    unittest.main()
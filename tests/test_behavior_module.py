# -*- coding: utf-8 -*-
"""十六章：行为模式模块单测（设计 docs/architecture/design_behavior-module.md）。"""
import importlib.util
import json
import os
import sys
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

    def test_recheck_fields(self):
        """十八章：recheck 字段进 to_state（state.json 兼容）。"""
        t = B.MRReviewTask(mr_url="u", repo="a/b", mr_id="1", trigger_by="x",
                           group_id="g", msg_id="m", receiver_id="r",
                           is_recheck=True, recheck_seq=2,
                           history_summary="- 【high】旧发现")
        self.assertTrue(t.is_recheck)
        self.assertEqual(t.recheck_seq, 2)
        s = t.to_state()
        self.assertTrue(s["is_recheck"])
        self.assertEqual(s["recheck_seq"], 2)


class TestRecheckIntent(unittest.TestCase):
    """十八章 K1：重检意图词（7 类说法全覆盖 + 边界）。"""

    def test_variants(self):
        for text in (
            "修复了，再检一下 https://codehub-g.huawei.com/a/b/merge_requests/1",
            "重新检视 https://codehub-g.huawei.com/a/b/merge_requests/1",
            "https://codehub-g.huawei.com/a/b/merge_requests/1 再看一遍",
            "https://codehub-g.huawei.com/a/b/merge_requests/1 复检",
            "修复了的是这个 https://codehub-g.huawei.com/a/b/merge_requests/1",
            "已修复 https://codehub-g.huawei.com/a/b/merge_requests/1",
            "问题解决的是 https://codehub-g.huawei.com/a/b/merge_requests/1",
            "重检一下",          # 2026-11-18 实盘缺口：最自然的说法
            "重新检一下",
            "再检一次",
        ):
            self.assertTrue(B.has_recheck_intent(text), text)

    def test_plain_url_no_intent(self):
        self.assertFalse(B.has_recheck_intent(
            "https://codehub-g.huawei.com/a/b/merge_requests/1"))
        self.assertFalse(B.has_recheck_intent(""))
        self.assertFalse(B.has_recheck_intent(None))

    def test_history_summary(self):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "mr_risks.json"
            f.write_text(json.dumps({
                "risks": [
                    {"id": 1, "risk_level": "high", "problem": "确定性缺陷",
                     "file_path": "a.vue", "line_number": 58},
                    {"id": 2, "risk_level": "medium", "problem": "规范问题",
                     "file_path": "b.vue", "line_number": 3},
                ]}, ensure_ascii=False), encoding="utf-8")
            s = B.build_history_summary(f)
            self.assertIn("【high】确定性缺陷（a.vue:58）", s)
            self.assertIn("【medium】规范问题（b.vue:3）", s)
            self.assertEqual(B.build_history_summary(Path(d) / "missing"), "")
            f.write_text("{bad", encoding="utf-8")
            self.assertEqual(B.build_history_summary(f), "")


class TestFindOpenTargets(unittest.TestCase):
    """八点五：按发送者账号找未闭环 MR（无链接重检动线的定位依据）。"""

    def test_filter(self):
        reviews = {
            "a/x#1": {"trigger_by": "cWX1013929", "status": "done",
                      "risk_level": "medium_func", "finished_ts": 100},
            "a/x#2": {"trigger_by": "cwx1013929", "status": "done",
                      "risk_level": "none", "finished_ts": 200},
            "b/y#3": {"trigger_by": "cwx1013929", "status": "done",
                      "risk_level": "high", "finished_ts": 300},
            "c/z#4": {"trigger_by": "cwx1013929", "status": "running",
                      "risk_level": "high", "finished_ts": 400},
            "d/w#5": {"trigger_by": "other", "status": "done",
                      "risk_level": "high", "finished_ts": 500},
        }
        hits = B.find_open_review_targets(reviews, "cwx1013929")
        keys = [k for k, _ in hits]
        self.assertIn("a/x#1", keys)          # 大小写忽略 + medium_func 未闭环
        self.assertIn("b/y#3", keys)          # high 未闭环
        self.assertNotIn("a/x#2", keys)       # none 已闭环
        self.assertNotIn("c/z#4", keys)       # 进行中不算已完成
        self.assertNotIn("d/w#5", keys)       # 别人触发的
        self.assertEqual(keys[0], "b/y#3")    # finished_ts 降序（300 最新）
        self.assertEqual(B.find_open_review_targets({}, "x"), [])
        self.assertEqual(B.find_open_review_targets(reviews, ""), [])


class TestProgressQuery(unittest.TestCase):
    """十九章：MR 检视进度汇总查询（时间解析 / chat 扫描 / 归类）。"""

    def test_time_range(self):
        from datetime import datetime
        now = datetime(2026, 11, 18, 15, 0, 0)  # 周三
        dt, _ = B.parse_progress_time_range("今天下午的还有多少MR", now)
        self.assertEqual((dt.hour, dt.minute), (13, 30))
        for text in ("今天的", "上午的"):
            dt, _ = B.parse_progress_time_range(text, now)
            self.assertEqual((dt.hour, dt.minute), (9, 0))
        dt, _ = B.parse_progress_time_range("本周的", now)
        self.assertEqual((dt.hour, dt.minute), (9, 0))
        self.assertEqual(dt.weekday(), 0)          # 周一
        dt, _ = B.parse_progress_time_range("还有多少MR没闭环", now)
        self.assertEqual((dt.hour, dt.minute), (9, 0))  # 无时间词默认今天9:00

    def test_scan_chat(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "chat.jsonl"
            lines = [
                {"ts": "2026-11-18 13:00:00", "sender": "u1", "chatKey": "g:123",
                 "content": "https://codehub-g.huawei.com/a/b/merge_requests/1"},
                {"ts": "2026-11-18 14:00:00", "sender": "u2", "chatKey": "g:123",
                 "content": "看看 https://codehub-g.huawei.com/a/b/merge_requests/2 谢谢"},
                {"ts": "2026-11-18 14:05:00", "sender": "p_servicemanager", "chatKey": "g:123",
                 "content": "MR 检视完成：https://codehub-g.huawei.com/a/b/merge_requests/2"},
                {"ts": "2026-11-18 14:10:00", "sender": "u1", "chatKey": "g:999",
                 "content": "https://codehub-g.huawei.com/a/b/merge_requests/3"},
                {"ts": "2026-11-18 12:00:00", "sender": "u1", "chatKey": "g:123",
                 "content": "https://codehub-g.huawei.com/a/b/merge_requests/4"},
            ]
            p.write_text("\n".join(json.dumps(x, ensure_ascii=False) for x in lines),
                         encoding="utf-8")
            from datetime import datetime
            res = B.scan_chat_mrs(p, "123", datetime(2026, 11, 18, 13, 30), "p_servicemanager")
            self.assertEqual([r[2] for r in res], ["2"])   # 时间窗/群/去重/bot 自身排除
            res2 = B.scan_chat_mrs(p, "123", datetime(2026, 11, 18, 9, 0), "p_servicemanager")
            # 9:00 起：4(12:00)、1(13:00)、2(14:00) 按时间升序；bot 自身仍排除
            self.assertEqual([r[2] for r in res2], ["4", "1", "2"])

    def test_scan_chat_quoted_fallback(self):
        """引用回复：正文无链接时从 quoted 提取（2026-11-19 邓运发实盘）。"""
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "chat.jsonl"
            lines = [
                {"ts": "2026-11-19 09:20:00", "sender": "u1", "chatKey": "g:123",
                 "content": "https://codehub-g.huawei.com/a/b/merge_requests/7"},
                {"ts": "2026-11-19 10:06:44", "sender": "u1", "chatKey": "g:123",
                 "content": "@bot 处理完成了",
                 "quoted": "MR 检视完成：https://codehub-g.huawei.com/a/b/merge_requests/8"},
            ]
            p.write_text("\n".join(json.dumps(x, ensure_ascii=False) for x in lines),
                         encoding="utf-8")
            from datetime import datetime
            res = B.scan_chat_mrs(p, "123", datetime(2026, 11, 19, 9, 0), "p_servicemanager")
            self.assertEqual([r[2] for r in res], ["7", "8"])

    def test_list_followup(self):
        """清单追问（用户 2026-11-18 优化：追问时列清单）。"""
        self.assertTrue(B.wants_list("检视了多少个MR，提了多少个issue，列一下"))
        self.assertTrue(B.wants_list("展开看看"))
        self.assertTrue(B.wants_list("哪些没闭环"))
        self.assertTrue(B.wants_list("清单发我"))
        self.assertFalse(B.wants_list("还有多少MR没闭环"))
        self.assertTrue(B.is_list_followup("列一下"))
        self.assertTrue(B.is_list_followup("展开"))
        self.assertFalse(B.is_list_followup("今天下午还有多少MR没闭环"))  # 长句非追问

    def test_stats_query(self):
        """统计型问法（用户 2026-11-18 反馈：答非所问）。"""
        self.assertTrue(B.is_stats_query("从今天下午到现在，你检视了多少个MR，提了多少个issue"))
        self.assertTrue(B.is_stats_query("今天检视了多少个MR"))
        self.assertTrue(B.is_stats_query("提了多少个issue"))
        self.assertFalse(B.is_stats_query("还有多少MR没闭环"))
        self.assertFalse(B.is_stats_query("还有多少MR已检视闭环尚未合入"))

    def test_sections_for_query(self):
        """问法决定展示段（用户 2026-11-18 优化定案）。"""
        self.assertEqual(
            B.progress_sections_for_query("还有多少MR已检视闭环尚未合入"), {"已闭环"})
        self.assertEqual(
            B.progress_sections_for_query("今天下午还有多少MR没闭环"),
            {"未检视", "未闭环"})
        self.assertEqual(
            B.progress_sections_for_query("有多少MR已合入"), {"已合入"})
        self.assertEqual(
            B.progress_sections_for_query("多少MR"),
            {"未检视", "未闭环", "已闭环", "已合入"})

    def test_classify(self):
        self.assertEqual(B.classify_mr(None)[0], "未检视")
        cat, reason = B.classify_mr({"risk_level": "high"}, 2)
        self.assertEqual(cat, "未闭环")
        self.assertIn("2个issue", reason)
        self.assertEqual(B.classify_mr({"risk_level": "medium_func"}, None)[0], "未闭环")
        cat, reason = B.classify_mr({"risk_level": "medium"}, 0)
        self.assertEqual(cat, "已闭环")
        self.assertIn("尚未合入", reason)
        self.assertEqual(B.classify_mr({"risk_level": "high"}, 1, "merged")[0], "已合入")
        # MR 关闭（合并请求撤销）：遗留 issue 无需关注（用户 2026-11-18 定案）
        cat, reason = B.classify_mr({"risk_level": "high"}, 1, "closed")
        self.assertEqual(cat, "已关闭")
        self.assertIn("无需关注", reason)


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
        # T16-E5 迁移：handle_message 实现在 eabot/wsbot.py（路径切换，语义不变）
        src = (ROOT / "eabot" / "wsbot.py").read_text(encoding="utf-8")
        i_branch = src.find('_group_behavior(group_id) == "mr_review"')
        i_mention = src.find("群消息未@机器人，仅记入只读缓冲")
        self.assertGreater(i_branch, 0)
        self.assertGreater(i_mention, 0)
        self.assertLess(i_branch, i_mention)   # 链接分支必须先于 @检测

    def test_emoji_names_measured(self):
        src = ROOT.joinpath("eabot/behavior.py").read_text(encoding="utf-8")
        self.assertIn("勾", src)
        self.assertIn("叉", src)
        self.assertIn("U+2060", src)


class TestRecheckIntentPhrases(unittest.TestCase):
    """重检意图词覆盖作者常见说法（2026-11-19 实盘：邓运发「处理完成了」走了答疑）。"""

    def test_author_reply_phrases(self):
        for t in ("处理完成了", "处理好了", "已处理", "改完了", "改好了",
                  "修改完成", "已修改", "修复完成", "完成修复",
                  "修复了，再检一下", "重检一下", "已修复", "解决了"):
            self.assertTrue(B.has_recheck_intent(t), t)

    def test_plain_chat_not_intent(self):
        for t in ("今天天气不错", "这个怎么用", "好的", "收到"):
            self.assertFalse(B.has_recheck_intent(t), t)


class TestIssueVerdicts(unittest.TestCase):
    """二十一章：ISSUE 判定解析（自动关闭依据）。"""

    VALID = ["da5329495c493941252242960de0b354db2dba3d",
             "be9f2da02b7d89d7ee677dc1061b9d5ba0f4d965"]

    def test_parse_and_filter(self):
        text = (
            "ISSUE:da5329495c493941252242960de0b354db2dba3d|已解决|svg-icon 已改条件绑定\n"
            "ISSUE:be9f2da02b7d89d7ee677dc1061b9d5ba0f4d965|部分解决|仅修了 1/4\n"
            "ISSUE:deadbeefdeadbeefdeadbeefdeadbeefdeadbeef|已解决|编造 id\n"
            "ISSUE:be9f2da02b7d89d7ee677dc1061b9d5ba0f4d965|乱写状态|x\n"
        )
        out = B.parse_issue_verdicts(text, self.VALID)
        self.assertEqual(set(out), {self.VALID[0], self.VALID[1]})
        self.assertEqual(out[self.VALID[0]]["status"], "已解决")
        self.assertIn("svg-icon", out[self.VALID[0]]["evidence"])
        self.assertEqual(out[self.VALID[1]]["status"], "部分解决")

    def test_empty_and_invalid(self):
        self.assertEqual(B.parse_issue_verdicts("", self.VALID), {})
        self.assertEqual(B.parse_issue_verdicts("普通文本", self.VALID), {})

    def test_format_open_issues(self):
        s = B.format_open_issues([
            {"id": "abc12345", "file_path": "a/b.js", "line": 7,
             "summary": "接口契约需验证"}])
        self.assertIn("ISSUE:abc12345", s)
        self.assertIn("a/b.js:7", s)
        self.assertIn("接口契约需验证", s)


class TestClassifyIssuesClosed(unittest.TestCase):
    """回归（2026-11-19）：risk 为叉但 issue 全部关闭 → 应判已闭环。"""

    def test_all_issues_closed_is_closed(self):
        entry = {"status": "done", "risk_level": "medium_func"}
        cat, reason = B.classify_mr(entry, 0, "")
        self.assertEqual(cat, "已闭环")
        self.assertIn("意见已全部关闭", reason)

    def test_open_issues_still_open(self):
        entry = {"status": "done", "risk_level": "medium_func"}
        cat, reason = B.classify_mr(entry, 2, "")
        self.assertEqual(cat, "未闭环")
        self.assertIn("2 个issue" .replace(" ", ""), reason.replace(" ", ""))

    def test_no_remote_keeps_open(self):
        entry = {"status": "done", "risk_level": "high"}
        cat, _ = B.classify_mr(entry, None, "")
        self.assertEqual(cat, "未闭环")


class TestClassifyForbidden(unittest.TestCase):
    """回归（2026-11-19）：403 无权限不能算「未闭环」。"""

    def test_forbidden_category(self):
        entry = {"status": "done", "risk_level": "fail"}
        cat, reason = B.classify_mr(entry, None, "", forbidden=True)
        self.assertEqual(cat, "无法访问")
        self.assertIn("403", reason)

    def test_forbidden_overrides_state(self):
        entry = {"status": "done", "risk_level": "high"}
        cat, _ = B.classify_mr(entry, 5, "", forbidden=True)
        self.assertEqual(cat, "无法访问")


class TestAutoResolveReplyFallback(unittest.TestCase):
    """回归（2026-11-19，MR 171）：agent 判部分解决但作者回复"非问题" → 应关闭。"""

    def test_reply_keyword_overrides_agent_verdict(self):
        import earobot
        bot = object.__new__(earobot.WSBot)
        resolved = []

        def fake_resolve(repo, mid, did):
            resolved.append(did)
            return True

        bot._resolve_issue = fake_resolve
        bot._record_ignore_reason = lambda *a, **k: None
        issues = [
            {"id": "aaaa1111", "file_path": "a.js", "line": 1, "summary": "x",
             "risk_level": "medium",
             "replies": [{"author": "z00947573", "body": "非问题"}]},
            {"id": "bbbb2222", "file_path": "b.js", "line": 2, "summary": "y",
             "risk_level": "medium", "replies": []},
        ]
        reply = ("ISSUE:aaaa1111|部分解决|部分改了\n"
                 "ISSUE:bbbb2222|未解决|仍未改\n"
                 "RISK:medium_func")
        res = bot._auto_resolve_issues(
            "r/x", "1", reply, issues, True, "z00947573")
        self.assertIn("aaaa1111", resolved)      # 回复"非问题" → 兜底关闭
        self.assertNotIn("bbbb2222", resolved)   # 无回复 → 保持
        self.assertEqual(len(res["resolved"]), 1)

    def test_ignore_reason_requires_substance(self):
        import earobot
        bot = object.__new__(earobot.WSBot)
        called = []
        bot._record_ignore_reason = lambda *a, **k: called.append(1)
        bot._resolve_issue = lambda *a: True
        issues = [{"id": "cccc3333", "file_path": "c.js", "line": 3,
                   "risk_level": "low",
                   "replies": [{"author": "u", "body": "忽略该问题"}]}]
        bot._auto_resolve_issues(
            "r/x", "1", "RISK:medium_func", issues, True, "u")
        self.assertEqual(called, [1])  # 兜底关闭时仍调用知识库写入（内部会因无实质理由跳过）

    def test_keyword_fallback_protects_high_levels(self):
        """三十/三十一章：关键词兜底同受白名单约束——作者回复"非问题"
        不得关闭 high/medium_func 意见（LLM 判定失败时的兜底路径）。"""
        import earobot
        bot = object.__new__(earobot.WSBot)
        resolved = []
        bot._resolve_issue = lambda repo, mid, did: resolved.append(did) or True
        bot._record_ignore_reason = lambda *a, **k: None
        issues = [
            {"id": "high0001", "file_path": "h.js", "line": 1, "summary": "h",
             "risk_level": "high",
             "replies": [{"author": "u", "body": "非问题，忽略"}]},
            {"id": "mfunc002", "file_path": "m.js", "line": 2, "summary": "m",
             "risk_level": "medium_func",
             "replies": [{"author": "u", "body": "非问题"}]},
            {"id": "low0003", "file_path": "l.js", "line": 3, "summary": "l",
             "risk_level": "low",
             "replies": [{"author": "u", "body": "非问题"}]},
        ]
        bot._auto_resolve_issues(  # agent 无 ISSUE 判定 → 关键词兜底启用
            "r/x", "1", "RISK:high", issues, True, "u")
        self.assertIn("low0003", resolved)          # 低风险可兜底关闭
        self.assertNotIn("high0001", resolved)      # high 受保护
        self.assertNotIn("mfunc002", resolved)      # medium_func 受保护


class TestRecheckQuoteMultiLinks(unittest.TestCase):
    """回归（2026-11-19）：引用消息含多个 MR 时，重检必须处理全部。"""

    def test_quote_branch_uses_multi_extract(self):
        # T08 迁移：无链接重检动线的引用分支在 eabot/mr_review/service.py
        ssrc = (ROOT / "eabot" / "mr_review" / "service.py"
                ).read_text(encoding="utf-8")
        # 无链接重检动线的引用分支必须用 extract_mr_links（复数）
        self.assertIn("extract_mr_links(quoted", ssrc)
        # 补检命令的引用/msgId 分支同样支持多链接（T07 迁移至 resume.py）
        rsrc = (ROOT / "eabot" / "mr_review" / "resume.py"
                ).read_text(encoding="utf-8")
        self.assertIn("extract_mr_links(rec[", rsrc)


class TestFilterClosedRisks(unittest.TestCase):
    """二十六章回归（MR 173）：已关闭位置的相同 issue 不得反复重提。"""

    def test_filter_by_position(self):
        risks = [
            {"file_path": "a/X.java", "line_number": 87, "problem": "p1"},
            {"file_path": "a/X.java", "line_number": 90, "problem": "p2"},
            {"file_path": "b/Y.java", "line_number": "87", "problem": "p3"},
        ]
        kept, dropped = B.filter_risks_by_positions(
            risks, {("a/X.java", "87"), ("a/X.java", "90")})
        self.assertEqual(dropped, 2)
        self.assertEqual([r["problem"] for r in kept], ["p3"])

    def test_no_closed_positions(self):
        risks = [{"file_path": "a/X.java", "line_number": 87}]
        kept, dropped = B.filter_risks_by_positions(risks, set())
        self.assertEqual(dropped, 0)
        self.assertEqual(len(kept), 1)


class TestQueueQuery(unittest.TestCase):
    """二十三章：队列状态查询触发词。"""

    def test_matches(self):
        for t in ("列出当前待检队列", "检视队列有哪些", "现在有哪些在排队",
                  "哪些 MR 在检视中", "正在检视的有哪些"):
            self.assertTrue(B.QUEUE_QUERY_RE.search(t), t)

    def test_not_matches(self):
        for t in ("今天检视了多少个MR", "还有多少MR没闭环", "这个MR怎么改"):
            self.assertFalse(B.QUEUE_QUERY_RE.search(t), t)


class TestReplay(unittest.TestCase):
    """二十章：存量消息补触发（msgId 定位 + 启动补偿扫描筛选）。"""

    def test_find_chat_msg(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "chat.jsonl"
            rows = [
                {"ts": "2026-11-19 10:00:00", "msgId": "111", "sender": "u1",
                 "chatKey": "g:123", "content": "https://codehub-g.huawei.com/a/b/merge_requests/1"},
                {"ts": "2026-11-19 10:01:00", "msgId": "222", "sender": "u2",
                 "chatKey": "g:999", "content": "x"},
            ]
            p.write_text("\n".join(json.dumps(x, ensure_ascii=False) for x in rows),
                         encoding="utf-8")
            rec = B.find_chat_msg(p, "123", "111")
            self.assertIsNotNone(rec)
            self.assertEqual(rec["sender"], "u1")
            self.assertIsNone(B.find_chat_msg(p, "123", "222"))  # 别的群
            self.assertIsNone(B.find_chat_msg(p, "123", "999"))  # 不存在

    def test_scan_replay_candidates(self):
        from datetime import datetime
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "chat.jsonl"
            L = "https://codehub-g.huawei.com/a/b/merge_requests/{}"
            rows = [
                # 应命中：链接 + 意图词，未检视
                {"ts": "2026-11-19 10:10:00", "msgId": "1", "sender": "u1",
                 "chatKey": "g:123", "content": f"修复了，再检一下 {L.format(1)}"},
                # 排除：bot 自身
                {"ts": "2026-11-19 10:11:00", "msgId": "2", "sender": "p_servicemanager",
                 "chatKey": "g:123", "content": f"修复了 {L.format(2)}"},
                # 排除：无意图词
                {"ts": "2026-11-19 10:12:00", "msgId": "3", "sender": "u1",
                 "chatKey": "g:123", "content": f"看下 {L.format(3)}"},
                # 排除：已闭环（勾）
                {"ts": "2026-11-19 10:13:00", "msgId": "4", "sender": "u1",
                 "chatKey": "g:123", "content": f"已修复 {L.format(4)}"},
                # 命中：已检视但结论叉
                {"ts": "2026-11-19 10:14:00", "msgId": "5", "sender": "u1",
                 "chatKey": "g:123", "content": f"改好了 {L.format(5)}"},
                # 排除：时间窗外
                {"ts": "2026-11-19 09:00:00", "msgId": "6", "sender": "u1",
                 "chatKey": "g:123", "content": f"修复了 {L.format(6)}"},
            ]
            p.write_text("\n".join(json.dumps(x, ensure_ascii=False) for x in rows),
                         encoding="utf-8")
            state = {"a/b#4": {"status": "done", "risk_level": "medium"},
                     "a/b#5": {"status": "done", "risk_level": "high"}}
            got = B.scan_chat_replay_candidates(
                p, "123", datetime(2026, 11, 19, 10, 0), "p_servicemanager", state)
            self.assertEqual([c["mr_id"] for c in got], ["1", "5"])


class TestMultiLinks(unittest.TestCase):
    """多链接消息（实盘：许宏程一条消息贴了 2 个 MR，只处理了第 1 个）。"""

    def test_extract_all_dedup_ordered(self):
        text = ("https://codehub-g.huawei.com/Intelligence_Operation_Service/eops/"
                "heds_eOps/heds-eops-config-management/merge_requests/706\n"
                "https://codehub-g.huawei.com/Intelligence_Operation_Service/eops/"
                "heds_eOps/heds-eops-worker/merge_requests/530\n"
                "https://codehub-g.huawei.com/Intelligence_Operation_Service/eops/"
                "heds_eOps/heds-eops-config-management/merge_requests/706")
        links = B.extract_mr_links(text)
        self.assertEqual([x[2] for x in links], ["706", "530"])
        self.assertEqual(links[0][1],
                         "Intelligence_Operation_Service/eops/heds_eOps/"
                         "heds-eops-config-management")

    def test_single_link_compat(self):
        self.assertEqual(len(B.extract_mr_links(
            "看 https://codehub-g.huawei.com/a/b/merge_requests/1")), 1)
        self.assertEqual(B.extract_mr_links("没有链接"), [])


class TestDiscussionReplies(unittest.TestCase):
    """二十二章：Discussion 回复识别 + 知识库追加。"""

    def test_format_with_replies(self):
        issues = [{
            "id": "a0e2a569ad10", "file_path": "a/InfoDialog.vue", "line": 7,
            "summary": "aui-dialog-box 属性可能被丢弃",
            "replies": [{"author": "d30049018", "body": "忽略该问题"},
                        {"author": "x1", "body": "该组件由后端配置控制，不会渲染此属性"}],
        }]
        s = B.format_open_issues(issues)
        self.assertIn("已有回复：d30049018「忽略该问题」", s)
        self.assertIn("含忽略语义，强信号", s)
        self.assertIn("该组件由后端配置控制", s)

    def test_ignore_regex(self):
        for t in ("忽略该问题", "非问题", "不是问题", "不需要处理", "误报", "可忽略"):
            self.assertTrue(B.REPLY_IGNORE_RE.search(t), t)
        self.assertFalse(B.REPLY_IGNORE_RE.search("已经修复了，请看新提交"))

    def test_append_knowledge_dedup_and_cap(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "mr-knowledge.md"
            p.write_text("# 服务经理Bot MR 知识库\n\n- [MR a#1 2026-11-19] 旧条目\n",
                         encoding="utf-8")
            self.assertTrue(B.append_mr_knowledge(p, "- [MR a#2 2026-11-19] 新条目"))
            self.assertFalse(B.append_mr_knowledge(p, "- [MR a#2 2026-11-19] 新条目"))
            txt = p.read_text(encoding="utf-8")
            self.assertIn("旧条目", txt)
            self.assertIn("新条目", txt)
            # 上限淘汰最旧
            for i in range(60):
                B.append_mr_knowledge(p, f"- [MR b#{i} 2026-11-19] 条目{i}", max_items=5)
            txt = p.read_text(encoding="utf-8")
            self.assertLessEqual(txt.count("- [MR "), 5)


class TestProgressAllowedByGroup(unittest.TestCase):
    """进度查询权限：按群配置优先，未配置群回退全局（用户 2026-11-19 定案）。"""

    CFG = {
        "mr_progress_allowed": ("h00914276",),
        "mr_progress_allowed_by_group": {
            "812115498060886761": ["h00914276", "z00804913"],
            "1009370256319407149": ["h00914276", "q00807353"],
        },
    }

    def _bot(self):
        import earobot
        return object.__new__(earobot.WSBot)

    def test_group_override(self):
        import earobot
        with mock.patch.object(earobot, "_live",
                               side_effect=lambda k, d=None: self.CFG.get(k, d)):
            bot = self._bot()
            self.assertEqual(bot._mr_progress_allowed("812115498060886761"),
                             ("h00914276", "z00804913"))
            self.assertEqual(bot._mr_progress_allowed("1009370256319407149"),
                             ("h00914276", "q00807353"))

    def test_fallback_to_global(self):
        import earobot
        with mock.patch.object(earobot, "_live",
                               side_effect=lambda k, d=None: self.CFG.get(k, d)):
            bot = self._bot()
            self.assertEqual(bot._mr_progress_allowed("995260277618623347"),
                             ("h00914276",))
            self.assertEqual(bot._mr_progress_allowed(""), ("h00914276",))


class TestReplyJudge(unittest.TestCase):
    """二十七章：LLM 回复语义判定（纯函数）。"""

    ISSUES = [
        {"id": "ac155c2854", "file_path": "a/B.java", "line": 103,
         "summary": "isShare 是否影响审批",
         "replies": [
             {"author": "someone", "body": "这里再看看"},
             {"author": "z00886471", "body": "不影响审批操作，无影响"},
         ]},
        {"id": "be9f2da011", "file_path": "c/D.vue", "line": 19,
         "summary": "第三方组件属性落点",
         "replies": [{"author": "someone", "body": "非问题"}]},
    ]

    def test_parse_valid(self):
        text = ("REPLY:ac155c2854|NON_ISSUE|不影响审批操作\n"
                "REPLY:be9f2da011|DISCUSSION|证据不足")
        out = B.parse_reply_verdicts(text, ["ac155c2854", "be9f2da011"])
        self.assertEqual(out["ac155c2854"]["verdict"], "NON_ISSUE")
        self.assertEqual(out["be9f2da011"]["verdict"], "DISCUSSION")

    def test_parse_rejects_unknown_id(self):
        text = "REPLY:deadbeef99|NON_ISSUE|编造"
        out = B.parse_reply_verdicts(text, ["ac155c2854"])
        self.assertEqual(out, {})

    def test_parse_ignores_unknown_verdict(self):
        text = "REPLY:ac155c2854|CLOSE|非法结论"
        out = B.parse_reply_verdicts(text, ["ac155c2854"])
        self.assertEqual(out, {})

    def test_has_author_reply(self):
        self.assertTrue(B.has_author_reply(self.ISSUES[0], "z00886471"))
        self.assertTrue(B.has_author_reply(self.ISSUES[0], "Z00886471"))
        self.assertFalse(B.has_author_reply(self.ISSUES[1], "z00886471"))
        self.assertFalse(B.has_author_reply(self.ISSUES[0], ""))

    def test_format_marks_author_and_other(self):
        text = B.format_reply_judge_input(self.ISSUES, "z00886471")
        self.assertIn("ISSUE:ac155c2854", text)
        self.assertIn("z00886471（MR作者）", text)
        self.assertIn("someone（其他角色，仅上下文）", text)

    def test_format_truncates(self):
        issues = [{"id": "a1", "file_path": "x", "line": 1, "summary": "s",
                   "replies": [{"author": "u", "body": "x" * 1000}]}]
        text = B.format_reply_judge_input(issues, "u", max_chars=50)
        self.assertIn("x" * 50 + "…", text)

    def test_format_limits_reply_count(self):
        issues = [{"id": "a1", "file_path": "x", "line": 1, "summary": "s",
                   "replies": [{"author": "u", "body": f"r{i}"}
                               for i in range(10)]}]
        text = B.format_reply_judge_input(issues, "u", max_replies=3)
        self.assertNotIn("r6", text)
        self.assertIn("r9", text)


_NOTE_POSTER_PATH = (Path.home() / ".cac" / "skills" / "mr-reviewer" / "scripts"
                     / "4-submit-review" / "mr_note_poster.py")


def _load_note_poster():
    """加载 mr-reviewer 的 Note 渲染模块（不存在则返回 None）。"""
    if not _NOTE_POSTER_PATH.exists():
        return None
    spec = importlib.util.spec_from_file_location(
        "mr_note_poster_under_test", _NOTE_POSTER_PATH)
    mod = importlib.util.module_from_spec(spec)
    old_stdout = sys.stdout
    common_dir = str((_NOTE_POSTER_PATH.parent.parent / "common"))
    try:
        spec.loader.exec_module(mod)
    finally:
        # 模块导入时替换了 sys.stdout（utf-8 包装）：恢复并 detach，
        # 否则包装器被 GC 时会关闭底层 buffer，导致后续测试 I/O 失败
        wrapped = sys.stdout
        sys.stdout = old_stdout
        if wrapped is not old_stdout:
            try:
                wrapped.detach()
            except Exception:
                pass
        # 清理模块插入的 sys.path（避免污染其他测试的导入）
        for p in (common_dir, os.path.normpath(common_dir)):
            while p in sys.path:
                sys.path.remove(p)
    return mod


@unittest.skipUnless(_NOTE_POSTER_PATH.exists(), "mr-reviewer skill 未安装")
class TestNoteSlimming(unittest.TestCase):
    """二十八章：汇总 Note 瘦身（行级风险只留索引）。"""

    STAGE2 = {
        "high_risks": [],
        "medium_risks": [{
            "problem": "P-medium", "file_path": "a/B.java", "line_number": 103,
            "description": "D-medium", "mitigation": "M-medium"}],
        "low_risks": [{
            "problem": "P-low", "file_path": "a/B.java", "line_number": 104,
            "description": "D-low", "mitigation": "M-low"}],
    }

    @classmethod
    def setUpClass(cls):
        cls.mod = _load_note_poster()
        cls.poster = cls.mod.MRNotePoster()

    def _build(self, **kw):
        return self.poster.build_note_content(
            {"mr_info": {"title": "T", "web_url": "URL"}, "risk_level": "medium"},
            stage2=self.STAGE2, **kw)

    def test_auto_indexes_line_risk_and_keeps_note_only_detail(self):
        text = self._build(note_mode="auto",
                           discussion_levels=["high", "medium"])
        self.assertIn("共 2 项", text)
        self.assertIn("其中 1 条已作为行级意见提交", text)
        self.assertIn("行级意见索引（1 条）", text)
        self.assertIn("P-medium", text)
        self.assertIn("已提交行级意见", text)
        self.assertNotIn("D-medium", text)      # 行级详情不重复
        self.assertNotIn("M-medium", text)
        self.assertIn("未提交行级意见的详情（1 项）", text)
        self.assertIn("D-low", text)            # 非行级详情保留
        self.assertIn("M-low", text)

    def test_full_mode_keeps_old_behavior(self):
        text = self._build(note_mode="full",
                           discussion_levels=["high", "medium"])
        self.assertIn("检视风险详情（共 2 项）", text)
        self.assertIn("D-medium", text)
        self.assertIn("D-low", text)

    def test_summary_mode_counts_only(self):
        text = self._build(note_mode="summary")
        self.assertIn("共 2 项风险", text)
        self.assertNotIn("D-medium", text)
        self.assertNotIn("D-low", text)
        self.assertNotIn("行级意见索引", text)

    def test_line_posted_rule(self):
        lp = self.mod.MRNotePoster._line_posted
        levels = ["high", "medium"]
        self.assertTrue(lp({"risk_level": "medium", "file_path": "a", "line_number": 1}, levels))
        self.assertFalse(lp({"risk_level": "low", "file_path": "a", "line_number": 1}, levels))
        self.assertFalse(lp({"risk_level": "medium", "file_path": "", "line_number": 1}, levels))
        self.assertFalse(lp({"risk_level": "medium", "file_path": "a", "line_number": 0}, levels))

    def test_max_items_truncates(self):
        stage2 = {"high_risks": [], "low_risks": [], "medium_risks": [
            {"problem": f"P{i}", "file_path": "a", "line_number": i + 1}
            for i in range(3)]}
        text = self.poster.build_note_content(
            {"mr_info": {"title": "T", "web_url": "U"}, "risk_level": "medium"},
            stage2=stage2, note_mode="auto",
            discussion_levels=["high", "medium"], max_items=2)
        self.assertIn("其余 1 条省略", text)


class TestProgressIntent(unittest.TestCase):
    """二十九章：进度查询意图（LLM 结构化输出解析）。"""

    FULL = ("INTENT:PROGRESS_LIST\n"
            "TIME:TODAY_PM\n"
            "SECTIONS:未闭环,已合入,非法段\n"
            "LIST:YES\n"
            "EVIDENCE:用户要未闭环清单")

    def test_parse_valid(self):
        d = B.parse_progress_intent(self.FULL)
        self.assertTrue(d["ok"])
        self.assertEqual(d["intent"], "PROGRESS_LIST")
        self.assertEqual(d["time"], "TODAY_PM")
        self.assertEqual(d["sections"], {"未闭环", "已合入"})
        self.assertTrue(d["list"])

    def test_sections_all(self):
        d = B.parse_progress_intent(
            "INTENT:PROGRESS\nTIME:TODAY\nSECTIONS:ALL\nLIST:NO\nEVIDENCE:x")
        self.assertEqual(d["sections"], set(B.PROGRESS_SECTIONS))

    def test_missing_intent_not_ok(self):
        d = B.parse_progress_intent("TIME:TODAY\nLIST:NO")
        self.assertFalse(d["ok"])

    def test_invalid_intent_not_ok(self):
        d = B.parse_progress_intent("INTENT:FOO\nTIME:TODAY")
        self.assertFalse(d["ok"])

    def test_not_progress(self):
        d = B.parse_progress_intent(
            "INTENT:NOT_PROGRESS\nTIME:UNKNOWN\nSECTIONS:ALL\nLIST:NO\nEVIDENCE:配置问题")
        self.assertTrue(d["ok"])
        self.assertEqual(d["intent"], "NOT_PROGRESS")
        self.assertFalse(d["list"])

    def test_prefilter(self):
        self.assertTrue(B.progress_intent_prefilter("今天检视了几个"))
        self.assertTrue(B.progress_intent_prefilter("还有哪些没处理"))
        self.assertTrue(B.progress_intent_prefilter("待检队列"))
        self.assertTrue(B.progress_intent_prefilter("MR 检视进度怎么配置"))
        self.assertFalse(B.progress_intent_prefilter("这个接口怎么调用"))
        self.assertFalse(B.progress_intent_prefilter(""))

    def test_time_tokens(self):
        from datetime import datetime
        now = datetime(2026, 11, 20, 16, 0, 0)  # 周五
        dt, label = B.progress_time_from_token("TODAY_PM", now)
        self.assertEqual((dt.hour, dt.minute), (13, 30))
        self.assertIn("下午", label)
        dt, label = B.progress_time_from_token("THIS_WEEK", now)
        self.assertEqual(dt.weekday(), 0)
        self.assertEqual(dt.hour, 9)
        self.assertIn("本周", label)
        dt, label = B.progress_time_from_token("UNKNOWN", now)
        self.assertEqual(dt.hour, 9)
        self.assertIn("今天", label)


class TestProgressCompact(unittest.TestCase):
    """进度清单紧凑输出（只列非零分类 + 简短状态）。"""

    def test_header_parts_hides_zero(self):
        import earobot
        parts = earobot.WSBot._progress_header_parts({
            "未检视": 0, "未闭环": 0, "已闭环": 1,
            "已合入": 1, "已关闭": 0, "无法访问": 0})
        self.assertEqual(parts, "已闭环 1 / 已合入 1")

    def test_header_parts_keeps_actionable(self):
        import earobot
        parts = earobot.WSBot._progress_header_parts({
            "未检视": 1, "未闭环": 2, "已闭环": 0,
            "已合入": 0, "已关闭": 0, "无法访问": 0})
        self.assertEqual(parts, "未检视 1 / 未闭环 2")

    def test_compact_reason(self):
        import earobot
        f = earobot.WSBot._compact_progress_reason
        self.assertEqual(f("未检视", "尚未检视"), "")
        self.assertEqual(f("已合入", "已合入"), "")
        self.assertEqual(f("未闭环", "当前MR还有2个issue尚未闭环"),
                         "还有2个issue尚未闭环")
        self.assertEqual(
            f("已闭环", "已检视已闭环（检视意见已全部关闭），尚未合入"),
            "意见已全部关闭，待合入")
        self.assertEqual(f("已闭环", "已检视已闭环，尚未合入"), "待合入")
        self.assertEqual(f("已关闭", "MR 已关闭（合并请求撤销），无需关注"),
                         "MR 已关闭")
        self.assertEqual(f("无法访问", "无权限访问（403），请联系管理员开通读权限"),
                         "无权限（403）")


class TestOwnerDigestFormat(unittest.TestCase):
    """定时摘要（赵博涵/邱昌华）紧凑格式。"""

    def _state(self):
        return {"repo/a#1": {"status": "done", "group_id": "g",
                             "finished_ts": time.time(), "risk_level": "medium"}}

    def test_compact_format(self):
        import earobot
        with mock.patch.object(earobot, "STATE",
                               {"mr_reviews": self._state()}), \
             mock.patch.object(
                 earobot.WSBot, "_query_mr_remote",
                 return_value={"state": "open",
                               "unresolved_discussions_count": 0,
                               "title": "修复导入重复值判定"}):
            out = earobot.action_mr_owner_digest(
                groups=["g"], label="截至目前")
        self.assertIn("📊 截至目前，您名下 1 个 MR 待合入：", out)
        self.assertIn("**a（1）**", out)
        self.assertIn("- #1 🟡 修复导入重复值判定", out)
        self.assertIn(
            "https://codehub-g.huawei.com/repo/a/merge_requests/1", out)
        self.assertNotIn("已闭环 1 个 / 待合入 1 个", out)
        self.assertNotIn("**已闭环（1）：**", out)

    def test_grouped_by_repo(self):
        import earobot
        now = time.time()
        state = {
            "repo/a#1": {"status": "done", "group_id": "g",
                         "finished_ts": now, "risk_level": "low"},
            "repo/b#2": {"status": "done", "group_id": "g",
                         "finished_ts": now - 10, "risk_level": "high"},
        }

        def fake_query(repo, mid):
            return {"state": "open", "unresolved_discussions_count": 0,
                    "title": f"标题{mid}"}

        with mock.patch.object(earobot, "STATE", {"mr_reviews": state}), \
             mock.patch.object(earobot.WSBot, "_query_mr_remote",
                               side_effect=fake_query):
            out = earobot.action_mr_owner_digest(
                groups=["g"], label="截至目前")
        self.assertLess(out.index("**a（1）**"), out.index("**b（1）**"))
        self.assertIn("- #1 🔵 标题1", out)
        self.assertIn("- #2 🔴 标题2", out)

    def test_no_pending_returns_empty(self):
        import earobot
        with mock.patch.object(earobot, "STATE",
                               {"mr_reviews": self._state()}), \
             mock.patch.object(
                 earobot.WSBot, "_query_mr_remote",
                 return_value={"state": "merged"}):
            out = earobot.action_mr_owner_digest(
                groups=["g"], label="截至目前")
        self.assertEqual(out, "")


class TestMrNumCommand(unittest.TestCase):
    """「补跑/补检/重检/复检/检视 + MR编号」短命令识别。"""

    def test_matches(self):
        for text, num in (
                ("补跑 184", "184"),
                ("补检 184", "184"),
                ("重检 184", "184"),
                ("复检一下 184", "184"),
                ("检视 61", "61"),
                ("@服务经理Bot 重检 184", "184")):
            m = B.MR_NUM_CMD_RE.match(text)
            self.assertIsNotNone(m, text)
            self.assertEqual(m.group(2), num)

    def test_rejects(self):
        for text in (
                "重检是什么意思",
                "补检 89752700028590367",   # 长数字是 msgId，不是 MR 编号
                "补检 184 和 61",
                "检视意见怎么改"):
            self.assertIsNone(B.MR_NUM_CMD_RE.match(text), text)

    def test_resolve_unique(self):
        import earobot
        state = {"repo/a#184": {
            "status": "done", "group_id": "g",
            "mr_url": "https://codehub-g.huawei.com/repo/a/merge_requests/184"}}
        with mock.patch.object(earobot, "STATE", {"mr_reviews": state}):
            links, err = earobot.WSBot._resolve_mr_number("184", "g")
        self.assertEqual(err, "")
        self.assertEqual(links[0][1:], ("repo/a", "184"))

    def test_resolve_multiple(self):
        import earobot
        state = {"repo/a#184": {"status": "done", "group_id": "g"},
                 "repo/b#184": {"status": "done", "group_id": "g"}}
        with mock.patch.object(earobot, "STATE", {"mr_reviews": state}):
            links, err = earobot.WSBot._resolve_mr_number("184", "g")
        self.assertEqual(links, [])
        self.assertIn("找到多个 MR#184", err)


class TestPrivateReplayRouting(unittest.TestCase):
    """私聊管理员「补跑 <MR编号>」必须走正式检视流程，不落答疑。"""

    def test_private_mr_number_routes_to_formal(self):
        import asyncio
        import earobot
        bot = object.__new__(earobot.WSBot)
        bot._mr_tasks = {}
        sent, started = [], []

        async def fake_send(to, mid, text, **kw):
            sent.append((to, mid, text))

        async def fake_start(sender, group, url, repo, mid, msg_id, text, **kw):
            started.append((group, repo, mid, msg_id, kw.get("force_recheck")))
            return {}

        bot.send_reply_with_quote = fake_send
        bot._start_mr_review = fake_start
        state = {"repo/a#184": {
            "status": "done", "group_id": "812",
            "mr_url": "https://codehub-g.huawei.com/repo/a/merge_requests/184"}}
        with mock.patch.object(earobot, "STATE", {"mr_reviews": state}):
            handled = asyncio.run(bot._handle_mr_replay_cmd(
                "h00914276", "", "补跑 184", "msg1", "",
                reply_to="h00914276"))
        self.assertTrue(handled)
        self.assertEqual(sent[0][0], "h00914276")       # ack 回私聊
        self.assertEqual(started[0][0], "812")          # 检视结果回原群
        self.assertEqual(started[0][1:3], ("repo/a", "184"))
        self.assertEqual(started[0][3], "")             # 私聊 msgId 不用于群引用
        self.assertTrue(started[0][4])                  # 已检视过 → 重检


class TestHighRiskReplyGuard(unittest.TestCase):
    """三十章：高风险问题不允许仅凭作者回复关闭。"""

    def test_parse_issue_risk_level(self):
        self.assertEqual(
            B.parse_issue_risk_level("⚠️ 🔴 high risk\n问题"), "high")
        self.assertEqual(
            B.parse_issue_risk_level("⚠️ 🟡 medium risk\n问题"), "medium")
        self.assertEqual(
            B.parse_issue_risk_level(
                "⚠️ 🟡 medium risk", "a/B.java", 10,
                {("a/B.java", 10): "medium_func"}),
            "medium_func")
        self.assertEqual(B.parse_issue_risk_level("普通文本"), "unknown")

    def test_format_marks_risk(self):
        s = B.format_open_issues([
            {"id": "abc12345", "file_path": "a/b.js", "line": 7,
             "summary": "问题", "risk_level": "high",
             "replies": [{"author": "u", "body": "非问题"}]}])
        self.assertIn("[high]", s)
        self.assertIn("高风险：需代码证据", s)

    def test_apply_protects_high_and_unknown(self):
        import earobot
        bot = object.__new__(earobot.WSBot)
        bot._audit_reply_judge = lambda *a, **k: None
        bot._record_ignore_reason = lambda *a, **k: None
        resolved = []
        bot._resolve_issue = lambda repo, mid, did: resolved.append(did) or True
        issues = [
            {"id": "aaaa1111", "file_path": "a", "line": 1,
             "risk_level": "high",
             "replies": [{"author": "u", "body": "非问题"}]},
            {"id": "bbbb2222", "file_path": "b", "line": 2,
             "risk_level": "medium",
             "replies": [{"author": "u", "body": "非问题"}]},
            {"id": "cccc3333", "file_path": "c", "line": 3,
             "risk_level": "unknown",
             "replies": [{"author": "u", "body": "非问题"}]},
        ]
        verdicts = {
            "aaaa1111": {"verdict": "NON_ISSUE", "evidence": "x"},
            "bbbb2222": {"verdict": "NON_ISSUE", "evidence": "x"},
            "cccc3333": {"verdict": "NON_ISSUE", "evidence": "x"},
        }
        with mock.patch.object(
                earobot, "_live",
                side_effect=lambda k, d=None: (
                    ["medium", "low", "none"]
                    if k == "mr_reply_judge_auto_close_levels" else d)):
            res = bot._apply_reply_verdicts(
                "r", "1", verdicts, issues, "u")
        self.assertEqual(resolved, ["bbbb2222"])
        self.assertEqual({x[0] for x in res["protected"]},
                         {"aaaa1111", "cccc3333"})


class TestMrFaqScope(unittest.TestCase):
    """三十一章：MR FAQ 只在 mr_review 群生效。"""

    def test_mr_group(self):
        import earobot
        p = earobot._mr_faq_path_for("g:812115498060886761")
        self.assertTrue(p.endswith("FAQ_MR_REVIEW.md"), p)

    def test_other_group_and_private(self):
        import earobot
        self.assertEqual(earobot._mr_faq_path_for("g:490481024"), "")
        self.assertEqual(earobot._mr_faq_path_for("p:h00914276"), "")
        self.assertEqual(earobot._mr_faq_path_for(""), "")


class TestBadSmellArchive(unittest.TestCase):
    """三十一章：high/medium_func 案例归档进 mr-knowledge.md。"""

    def _case(self, key="r#1 a.py:1", reply="暂无"):
        return {"key": key, "repo": "r", "mr_id": "1",
                "file_path": "a.py", "line": "1", "level": "high",
                "problem": "空指针风险", "issue": "空指针风险",
                "code": "foo()", "reply": reply, "date": "2026-11-20"}

    def _kb(self, tmp: Path, content: str = "") -> Path:
        p = tmp / "kb.md"
        p.write_text(content, encoding="utf-8")
        return p

    def test_upsert_creates_section(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._kb(Path(td))
            self.assertTrue(B.upsert_bad_smell_case(p, self._case()))
            t = p.read_text(encoding="utf-8")
            self.assertIn(B.BAD_SMELL_SECTION, t)
            self.assertIn("- [坏味道] [r#1 a.py:1]（high）a.py:1", t)
            self.assertIn("空指针风险", t)
            self.assertIn("作者回复：暂无", t)

    def test_upsert_same_key_replaces(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._kb(Path(td))
            B.upsert_bad_smell_case(p, self._case())
            B.upsert_bad_smell_case(p, self._case(reply="历史遗留，下版本改"))
            t = p.read_text(encoding="utf-8")
            self.assertEqual(t.count("- [坏味道] [r#1 a.py:1]"), 1)
            self.assertIn("历史遗留，下版本改", t)
            self.assertNotIn("作者回复：暂无", t)

    def test_upsert_different_key_appends(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._kb(Path(td))
            B.upsert_bad_smell_case(p, self._case(key="r#1 a.py:1"))
            B.upsert_bad_smell_case(p, self._case(key="r#2 b.py:9"))
            t = p.read_text(encoding="utf-8")
            self.assertEqual(t.count("- [坏味道] ["), 2)

    def test_upsert_links_rendered(self):
        """三十一章：块内「问题」前输出 MR链接/检视意见链接（无 note_id 只给 MR 链接）。"""
        with tempfile.TemporaryDirectory() as td:
            p = self._kb(Path(td))
            c = self._case()
            c["note_id"] = "abc123"
            self.assertTrue(B.upsert_bad_smell_case(p, c))
            t = p.read_text(encoding="utf-8")
            self.assertIn(
                "  - MR链接：https://codehub-g.huawei.com/r/merge_requests/1", t)
            self.assertIn(
                "  - 检视意见链接：https://codehub-g.huawei.com/r/merge_requests/1#note_abc123",
                t)
            # 链接行在「问题：」之前
            self.assertLess(t.index("MR链接："), t.index("问题："))
            # 无 note_id 的案例只有 MR 链接行
            self.assertTrue(B.upsert_bad_smell_case(p, self._case(key="r#2 b.py:9")))
            t = p.read_text(encoding="utf-8")
            self.assertEqual(t.count("  - MR链接："), 2)
            self.assertEqual(t.count("#note_"), 1)

    def test_eviction_block_aware(self):
        with tempfile.TemporaryDirectory() as td:
            kb = (
                "# 服务经理Bot MR 知识库\n\n"
                f"{B.BAD_SMELL_SECTION}\n\n"
                "- [坏味道] [old1]（high）a.py:1\n"
                "  - 问题：p1\n"
                "  - 代码：`c1`\n"
                "  - 意见：i1\n"
                "  - 作者回复：暂无\n"
                "  - 更新：2026-11-20\n"
                "\n"
                "## 历史误报反馈（不得再报）\n\n"
                "- [MR x] 非问题\n"
            )
            p = self._kb(Path(td), kb)
            # 此时 2 条 → 追加前先淘汰第一条（坏味道块整块）
            B.append_mr_knowledge(p, "- [MR new] 占位", max_items=2)
            t = p.read_text(encoding="utf-8")
            self.assertNotIn("[坏味道] [old1]", t)
            self.assertNotIn("问题：p1", t)      # 无孤行残留
            self.assertIn("- [MR x] 非问题", t)  # 后面的条目保留
            self.assertIn("- [MR new] 占位", t)

    def test_evict_then_upsert(self):
        with tempfile.TemporaryDirectory() as td:
            kb = (
                "# 服务经理Bot MR 知识库\n\n"
                f"{B.BAD_SMELL_SECTION}\n\n"
                "- [坏味道] [old1]（high）a.py:1\n"
                "  - 问题：p1\n"
                "  - 代码：`c1`\n"
                "  - 意见：i1\n"
                "  - 作者回复：暂无\n"
                "  - 更新：2026-11-20\n"
                "\n"
                "## 历史误报反馈（不得再报）\n\n"
                "- [MR x] 非问题\n"
            )
            p = self._kb(Path(td), kb)
            # 满额淘汰（追加一条触发淘汰旧块）后再 upsert 新案例
            B.append_mr_knowledge(p, "- [MR new] 占位", max_items=2)
            self.assertTrue(B.upsert_bad_smell_case(p, self._case(key="new2")))
            t = p.read_text(encoding="utf-8")
            self.assertIn("[坏味道] [new2]", t)
            self.assertNotIn("old1", t)
            self.assertIn("- [MR x] 非问题", t)


class TestCh34ResumeAndInject(unittest.TestCase):
    """三十四章：中断恢复分流 + /review 注入频控（纯函数）。"""

    def test_classify_resume_action(self):
        import earobot
        self.assertEqual(earobot._classify_resume_action(
            "auto", True, True), "output")       # stage2 已产出 → 续跑
        self.assertEqual(earobot._classify_resume_action(
            "auto", False, True), "requeue")     # 无产出 → 重排队
        self.assertEqual(earobot._classify_resume_action(
            "auto", True, False), "skip")        # 名额满 → 仅通知
        self.assertEqual(earobot._classify_resume_action(
            "notify_only", True, True), "notify")  # 仅通知模式

    def test_review_inject_rate_limit(self):
        import earobot
        ok, w = earobot._review_inject_allow(100.0, [], 5)
        self.assertTrue(ok)
        self.assertEqual(len(w), 1)
        # 窗口内第 5 次允许、第 6 次拒绝
        w = [98.0, 99.0, 99.5, 99.9]
        ok, w2 = earobot._review_inject_allow(100.0, w, 5)
        self.assertTrue(ok)
        self.assertEqual(len(w2), 5)
        ok, w3 = earobot._review_inject_allow(100.5, w2, 5)
        self.assertFalse(ok)
        self.assertEqual(len(w3), 5)             # 拒绝时不追加
        # 窗口滑动：60s 前的记录被剔除
        ok, w4 = earobot._review_inject_allow(165.0, w2, 5)
        self.assertTrue(ok)
        self.assertTrue(all(t >= 105.0 for t in w4))

    def test_running_status_persisted_on_start(self):
        """running 落盘：_run_mr_review 开跑后 STATE 有 running 条目（带 pid）。"""
        src = ROOT.joinpath("earobot.py").read_text(encoding="utf-8")
        self.assertIn("STATE_LOCK", src)
        # T08 迁移：_run_mr_review 实现在 eabot/mr_review/service.py
        ssrc = (ROOT / "eabot" / "mr_review" / "service.py"
                ).read_text(encoding="utf-8")
        self.assertIn('"status": "running", "started_at": now()', ssrc)
        self.assertIn('"pid": os.getpid()', ssrc)

    def test_resume_pending_wired_on_auth(self):
        """认证成功后挂 _resume_interrupted；/review 路由已注册。"""
        # T16-E5 迁移：_on_raw_message 实现在 eabot/wsbot.py（路径切换，语义不变）
        src = (ROOT / "eabot" / "wsbot.py").read_text(encoding="utf-8")
        self.assertIn("if self._resume_pending:", src)
        # T16-E3 迁移：HTTP 回调实现在 eabot/callback_server.py（路径切换，语义不变）
        cbsrc = (ROOT / "eabot" / "callback_server.py"
                 ).read_text(encoding="utf-8")
        self.assertIn('app.router.add_post("/review", handle_callback_review)',
                      cbsrc)


class TestCh35ResumeScan(unittest.TestCase):
    """三十五章：重启后补检扫描（分流判定 + 启动补偿接线）。"""

    def test_classify_resume_scan_all_branches(self):
        import earobot
        classify = earobot._classify_resume_scan
        # entry 缺失/为空 → 走正式检视
        self.assertEqual(classify(None, None), "review")
        self.assertEqual(classify({}, None), "review")
        # 上次仍在跑 → 续跑
        self.assertEqual(classify({"status": "running"}, None), "resume")
        # 本进程正在跑（pid 相同）→ 跳过（2026-11-23 重复入队 bug 回归）
        import os
        self.assertEqual(
            classify({"status": "running", "pid": os.getpid()}, None), "skip")
        # 上次失败 → 重检
        self.assertEqual(classify({"status": "fail"}, None), "review")
        # 已完成且无未完成步骤 → 跳过
        self.assertEqual(classify({"status": "done"}, None), "skip")
        self.assertEqual(classify({"status": "done"}, {}), "skip")
        self.assertEqual(
            classify({"status": "done"},
                     {"stage1": {"ok": True}, "stage2": {"ok": True}}),
            "skip")
        # 已完成但仍有步骤未完成 → 重检
        self.assertEqual(
            classify({"status": "done"},
                     {"stage1": {"ok": True}, "stage2": {"ok": False}}),
            "review")
        self.assertEqual(
            classify({"status": "done"}, {"stage1": {"ok": None}}),
            "review")
        # 其他未知状态 → 保守走正式检视
        self.assertEqual(classify({"status": "queued"}, None), "review")
        self.assertEqual(classify({"status": "unknown"}, None), "review")

    def test_replay_scan_defaults_wired(self):
        """源码级：补检分流函数、群历史回查、陈旧网关清理、补检记录键已接线。"""
        src = ROOT.joinpath("earobot.py").read_text(encoding="utf-8")
        self.assertIn("_query_group_history", src)
        self.assertIn("_cleanup_stale_gateways", src)
        # T07 迁移：补检分流函数与启动扫描实现在 eabot/mr_review/resume.py
        rsrc = (ROOT / "eabot" / "mr_review" / "resume.py"
                ).read_text(encoding="utf-8")
        self.assertIn("def _classify_resume_scan(", rsrc)
        self.assertIn("_query_group_history", rsrc)
        # _replay_scan_on_startup 内使用补检历史去重键
        self.assertIn("mr_resume_scan_history", rsrc)
        start = rsrc.index("async def _replay_scan_on_startup(")
        end = rsrc.find("\n    async def ", start + 1)
        body = rsrc[start:end if end != -1 else len(rsrc)]
        self.assertIn("mr_resume_scan_history", body)


class TestCh37ProgressSinceDate(unittest.TestCase):
    """三十七章：进度查询支持「上周五到现在」等具体日期表达。"""

    def test_parse_progress_time_range_last_weekday(self):
        from datetime import datetime
        now = datetime(2026, 11, 23, 9, 17)  # 周一
        start, label = B.parse_progress_time_range(
            "列出上周五到现在所有待合入的MR清单", now_dt=now)
        self.assertEqual(start, datetime(2026, 11, 20, 0, 0))
        self.assertIn("11-20", label)
        self.assertIn("上周五", label)

    def test_parse_progress_time_range_two_weeks_ago(self):
        from datetime import datetime
        now = datetime(2026, 11, 23, 9, 17)
        start, label = B.parse_progress_time_range(
            "上上周三的检视情况", now_dt=now)
        self.assertEqual(start, datetime(2026, 11, 11, 0, 0))
        self.assertIn("上上周三", label)

    def test_parse_progress_time_range_keeps_existing(self):
        from datetime import datetime
        now = datetime(2026, 11, 23, 15, 0)
        s1, _ = B.parse_progress_time_range("今天下午的情况", now_dt=now)
        self.assertEqual(s1.hour, 13)
        s2, _ = B.parse_progress_time_range("本周的进展", now_dt=now)
        self.assertEqual(s2, datetime(2026, 11, 23, 9, 0))
        s3, _ = B.parse_progress_time_range("随便问问", now_dt=now)
        self.assertEqual(s3, datetime(2026, 11, 23, 9, 0))

    def test_progress_time_from_token_since(self):
        from datetime import datetime
        start, label = B.progress_time_from_token(
            "SINCE:2026-11-20", now_dt=datetime(2026, 11, 23, 9, 0))
        self.assertEqual(start, datetime(2026, 11, 20, 0, 0))
        self.assertIn("11-20", label)
        # 非法日期回落今天
        s2, _ = B.progress_time_from_token(
            "SINCE:bad", now_dt=datetime(2026, 11, 23, 9, 0))
        self.assertEqual(s2, datetime(2026, 11, 23, 9, 0))

    def test_parse_progress_intent_accepts_since(self):
        text = ("INTENT:PROGRESS_LIST\nTIME:SINCE:2026-11-20\n"
                "SECTIONS:已闭环\nLIST:YES\nEVIDENCE:上周五到现在")
        decision = B.parse_progress_intent(text)
        self.assertIsNotNone(decision)
        self.assertEqual(decision.get("time"), "SINCE:2026-11-20")

    def test_intent_prompt_has_today_var(self):
        src = ROOT.joinpath("prompts", "mr-progress-intent.md").read_text(
            encoding="utf-8")
        self.assertIn("{{today}}", src)
        self.assertIn("SINCE:YYYY-MM-DD", src)


class TestCh37PrivateProgress(unittest.TestCase):
    """三十七章：私聊管理员进度查询（聚合有权限的 MR 群）。"""

    def test_mr_review_group_ids(self):
        import earobot
        ids = earobot._mr_review_group_ids()
        self.assertIn("812115498060886761", ids)
        self.assertIn("1009370256319407149", ids)

    def test_target_groups_filter_by_permission(self):
        import earobot
        bot = object.__new__(earobot.WSBot)
        # h00914276 在 812 群有专属权限 → 命中该群
        gs = bot._mr_progress_target_groups("h00914276")
        self.assertIn("812115498060886761", gs)
        # 无专属配置的人 → 回退全部 MR 群（管理员视角）
        gs2 = bot._mr_progress_target_groups("nobody999")
        self.assertEqual(gs2, earobot._mr_review_group_ids())

    def test_private_branch_wired(self):
        # T16-E6b 迁移：_mr_review_group_ids 实现在 eabot/live_config.py
        lsrc = (ROOT / "eabot" / "live_config.py").read_text(encoding="utf-8")
        self.assertIn("def mr_review_group_ids(", lsrc)
        # T16-E5 迁移：handle_message 实现在 eabot/wsbot.py（路径切换，语义不变）
        wsrc = (ROOT / "eabot" / "wsbot.py").read_text(encoding="utf-8")
        self.assertIn(
            'await self._handle_mr_progress(sender, "", text, msg_id)', wsrc)
        # T10 迁移：进度查询入口实现在 eabot/mr_review/digest.py
        # （私聊聚合仍经 bot._mr_progress_target_groups(sender)）
        dsrc = (ROOT / "eabot" / "mr_review" / "digest.py"
                ).read_text(encoding="utf-8")
        self.assertIn("bot._mr_progress_target_groups(sender)", dsrc)


if __name__ == "__main__":
    unittest.main()
# -*- coding: utf-8 -*-
"""阶段六：监听配置化测试（设计 11.6 验收标准）。

golden：9 组模板渲染结果与改造前硬编码文案逐字节一致；
语义：L1 热加载接线、build_watcher 快照化、TTL 联动换算。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import earobot  # noqa: E402
from eabot import watcher as watcher_mod  # noqa: E402
from eabot.template import render as render_tpl  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


class TestSchemaFields(unittest.TestCase):
    """6.1：9 个新 L1 字段默认值 = 原硬编码值（零漂移）。"""

    def setUp(self):
        from eabot.config import ConfigLoader
        self.cfg = ConfigLoader(ROOT).load()

    def test_defaults_match_originals(self):
        self.assertEqual(self.cfg.get("watcher_default_cooldown_sec"), 300)
        self.assertEqual(self.cfg.get("watcher_default_timeout_sec"), 1800)
        self.assertEqual(self.cfg.get("watcher_parse_timeout_sec"), 120)
        self.assertEqual(self.cfg.get("watcher_min_confidence"), 0.6)
        self.assertEqual(self.cfg.get("watcher_label_max_chars"), 20)
        self.assertEqual(self.cfg.get("watcher_trigger_ctx_max_chars"), 500)
        self.assertEqual(self.cfg.get("watcher_answer_max_chars"), 1500)
        self.assertEqual(self.cfg.get("watcher_notify_timeout_sec"), 60)
        self.assertEqual(
            self.cfg.get("watcher_usage_example"),
            "有人问「变更管理怎么提单」时，记录到 FAQ_pending")

    def test_float_type(self):
        self.assertIsInstance(self.cfg.get("watcher_min_confidence"), float)

    def test_out_of_range_rejected(self):
        import json as _json
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            cd = Path(td) / "eabot_config"
            cd.mkdir()
            (cd / "config.schema.json").write_text(
                (ROOT / "eabot_config" / "config.schema.json").read_text(
                    encoding="utf-8"), encoding="utf-8")
            (cd / "src").mkdir()
            base = {
                "group_id": "1", "self_sender": "p_X", "admin_acct": "a1",
                "records_dir": "r", "state_file": "s",
                "answer_timeout_sec": 600, "max_reply_len": 6000,
                "source_repo": str(Path(td) / "src"),
                "codeagent": str(Path(td) / "src"),
                "watcher_min_confidence": 1.5,   # 超 [0,1]
            }
            (cd / "config.json").write_text(_json.dumps(base), encoding="utf-8")
            from eabot.config import ConfigLoader, ConfigError
            with self.assertRaises(ConfigError) as cm:
                ConfigLoader(Path(td)).load()
            self.assertIn("watcher_min_confidence", str(cm.exception))


class TestWatcherTemplatesGolden(unittest.TestCase):
    """6.2：模板渲染与改造前硬编码逐字节一致（TTL 用例固定 5）。"""

    def test_list_empty_golden(self):
        original = ("🤖【WeITSMbot·监听】你还没有配置监听规则。\n"
                    "用法：/监听 有人问「变更管理怎么提单」时，记录到 FAQ_pending")
        rendered = render_tpl(watcher_mod._watcher_tpl("list_empty"), {
            "bot_display_name": "WeITSMbot",
            "usage_example": "有人问「变更管理怎么提单」时，记录到 FAQ_pending"})
        self.assertEqual(rendered, original)
        # 通过 format_watcher_list 走真实链路
        self.assertEqual(watcher_mod.format_watcher_list("nobody_test"), original)

    def test_preview_golden(self):
        plan = {"label": "发布监听", "from": ["l30026134"],
                "keywords": ["已发布"], "keywords_any": [],
                "regex": "", "instruction": "记录发布信息"}
        original = (
            "🤖【WeITSMbot·监听】请确认下面的规则：\n\n"
            "📌 标题：发布监听\n"
            "👀 监听群：490481024\n"
            "👤 发送人：l30026134\n"
            "🔍 条件：且包含 「已发布」\n"
            "⚙️ 命中后执行：记录发布信息\n\n"
            "回复「是」创建，「否」取消，「修改 <新描述>」调整"
            "（只改触发条件或只改动作都可以，未提到的部分沿用原规则，5 分钟内有效）"
        )
        self.assertEqual(watcher_mod.format_preview(plan, "490481024"), original)

    def test_preview_ttl_min_follows_config(self):
        # TTL 联动：pending_ttl_sec=120 → 2 分钟（根治"5 分钟"写死）
        plan = {"label": "x", "from": [], "keywords": ["k"],
                "keywords_any": [], "regex": "", "instruction": "i"}
        out = watcher_mod.format_preview(plan, "")
        # 真实 config pending_ttl_sec=300 → 5；模板变量由代码换算
        self.assertIn("5 分钟内有效", out)  # 当前配置 300s

    def test_bare_watch_shows_empty_list_with_example(self):
        # 裸 /监听 → 「列表」分支 → list_empty（含实时示例）
        r = earobot.handle_watch("/监听", "", "", "p:l30026134", "l30026134", None)
        self.assertIn("还没有配置监听规则", r.answer)
        self.assertIn("有人问「变更管理怎么提单」", r.answer)

    def test_usage_template_renders(self):
        # usage 模板虽不经 handle_watch 触发（裸 /监听 走列表分支），
        # 保留为可渲染资产（未来若需详细帮助可直接接线）
        rendered = render_tpl(watcher_mod._watcher_tpl("usage"), {
            "bot_display_name": "WeITSMbot",
            "usage_example": "有人问「变更管理怎么提单」时，记录到 FAQ_pending"})
        self.assertIn("/监听 有人问「变更管理怎么提单」", rendered)
        self.assertIn("/监听列表", rendered)

    def test_limit_exceeded_golden(self):
        original = ("你已有 10 条监听规则，上限 10 条。"
                    "请先用 /监听删除 <id> 清理。")
        rendered = render_tpl(watcher_mod._watcher_tpl("limit_exceeded"),
                              {"count": 10, "limit": 10})
        self.assertEqual(rendered, original)

    def test_parse_failed_golden(self):
        original = (
            "🤖【WeITSMbot·监听】没能理解这个触发规则：置信度不足\n"
            "请说清楚：谁（可省略）、说什么关键词、命中后做什么。"
        )
        rendered = render_tpl(watcher_mod._watcher_tpl("parse_failed"), {
            "bot_display_name": "WeITSMbot", "ambiguity": "置信度不足"})
        self.assertEqual(rendered, original)

    def test_notify_result_golden(self):
        original = (
            "✅【监听触发】发布监听\n"
            "触发人：l30026134\n"
            "耗时 1234ms\n\n"
            "答案内容"
        )
        rendered = render_tpl(watcher_mod._watcher_tpl("notify_result"), {
            "icon": "✅", "label": "发布监听", "sender": "l30026134",
            "cost": 1234, "answer": "答案内容"})
        self.assertEqual(rendered, original)

    def test_list_with_items_golden(self):
        w = {"id": "watch_x", "label": "规则A", "enabled": True,
             "regex": "", "keywords": ["发布", "完成"],
             "keywords_any": [], "group_id": "490481024",
             "cooldown_sec": 300}
        watcher_mod._PENDING.pop("golden_test", None)
        # 借 monkeypatch 注入一条规则
        orig_list = watcher_mod.list_watchers
        watcher_mod.list_watchers = lambda owner="": [w]
        try:
            out = watcher_mod.format_watcher_list("who")
        finally:
            watcher_mod.list_watchers = orig_list
        original = (
            "🤖【WeITSMbot·监听】共 1 条：\n"
            "\n▸ `watch_x`  规则A\n"
            "   启用 | 条件=`发布/完成` | 群=490481024\n"
            "   冷却 300s\n\n"
            "详情：/监听详情 <id>"
        )
        self.assertEqual(out, original)

    def test_detail_golden(self):
        w = {"id": "watch_x", "label": "规则A", "enabled": False,
             "group_id": "", "from": [], "regex": "", "keywords": [],
             "keywords_any": ["发布"], "cooldown_sec": 300,
             "action": "agent", "instruction": "记录到 FAQ",
             "notify": {"type": "group", "id": "490481024"}}
        watcher_mod.find_watcher = lambda wid, owner="": w
        out = watcher_mod.format_watcher_detail("watch_x", "who")
        original = (
            "🤖【WeITSMbot·监听】规则A\n"
            "状态：已暂停\n"
            "群：（全部群）\n"
            "发送人：（任何人）\n"
            "正则：-\n"
            "关键词(全部)：-\n"
            "关键词(任一)：['发布']\n"
            "冷却：300 秒\n"
            "动作：agent\n"
            "指令：记录到 FAQ\n"
            "结果发送：group=490481024"
        )
        self.assertEqual(out, original)

    def test_trigger_context_golden(self):
        ctx = watcher_mod.build_instruction(
            {"group_id": "490481024", "instruction": "做某事"},
            "l30026134", "EA.30已发布，请查收")
        original = (
            "触发来源：WeLink 群 490481024，"
            "发送人 l30026134，消息内容：\nEA.30已发布，请查收\n\n"
            "做某事"
        )
        self.assertEqual(ctx, original)

    def test_trigger_context_truncated_by_config(self):
        # 截断长度走 L1：长文本按 watcher_trigger_ctx_max_chars(默认500) 截断
        long_text = "x" * 600
        ctx = watcher_mod.build_instruction(
            {"group_id": "g", "instruction": "i"}, "s", long_text)
        self.assertIn("x" * 500, ctx)
        self.assertNotIn("x" * 501, ctx)


class TestBuildWatcherSnapshot(unittest.TestCase):
    """6.3：build_watcher 默认值快照化（读当前 L1）。"""

    def test_defaults_from_live_config(self):
        plan = {"label": "L", "from": [], "keywords": ["k"],
                "keywords_any": [], "regex": "",
                "instruction": "i", "notify": {}}
        w = watcher_mod.build_watcher(plan, "490481024", "l30026134",
                                      {"type": "group", "id": "490481024"})
        self.assertEqual(w["cooldown_sec"], 300)
        self.assertEqual(w["timeout_sec"], 1800)
        self.assertEqual(w["action"], "agent")   # 有意保留：唯一动作类型
        self.assertTrue(w["id"].startswith("watch_l30026134_"))
        self.assertTrue(w["enabled"])


class TestLiveWiring(unittest.TestCase):
    """6.3/6.4：L1 接线点存在且读当前快照。"""

    def test_watcher_live_reads_config(self):
        self.assertEqual(watcher_mod._live("watcher_min_confidence", 9), 0.6)
        self.assertEqual(watcher_mod._live("no_such_key", "dft"), "dft")

    def test_earobot_live_watcher_fields(self):
        self.assertEqual(earobot._live("watcher_answer_max_chars"), 1500)
        self.assertEqual(earobot._live("watcher_notify_timeout_sec"), 60)
        self.assertEqual(earobot._live("watcher_usage_example"),
                         "有人问「变更管理怎么提单」时，记录到 FAQ_pending")


class TestHardcodesRemoved(unittest.TestCase):
    """验收 6：监听链路无残留硬编码（有意保留项除外）。"""

    def test_no_ea_examples_in_readme(self):
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        self.assertNotIn("l00619703", readme)
        self.assertNotIn('"EA."', readme)

    def test_no_hardcoded_thresholds_in_watcher(self):
        # 只查代码行：去掉模块 docstring（示例 JSON 是文档，允许带值）
        src = (ROOT / "eabot" / "watcher.py").read_text(encoding="utf-8")
        end_doc = src.index('"""', src.index('"""') + 3) + 3
        code = src[end_doc:]
        # 置信度/截断/超时不再以字面量出现在判定处
        self.assertNotIn("< 0.6", code)
        self.assertNotIn("[:20]", code)
        self.assertNotIn("[:500]", code)
        self.assertNotIn("timeout=120", code)
        # build_watcher 落盘默认不再字面量
        self.assertNotIn('"cooldown_sec": 300', code)
        self.assertNotIn('"timeout_sec": 1800', code)

    def test_5min_not_hardcoded(self):
        src = (ROOT / "eabot" / "watcher.py").read_text(encoding="utf-8")
        # "5 分钟" 只允许出现在 golden/fallback 之外——fallback 用 {ttl_min} 变量
        self.assertNotIn("，5 分钟内有效）\"", src)


if __name__ == "__main__":
    unittest.main()

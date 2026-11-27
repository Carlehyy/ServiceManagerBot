# -*- coding: utf-8 -*-
"""MR ② 阶段 B 测试：handler 接线 / chitchat 拆分 / 红线漂移 / agent_client 兼容。

设计来源：docs/architecture/multi-group-memory-design.md 3.2/3.6/3.8。
"""
import io
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import earobot  # noqa: E402
from eabot.session import Scene  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


def _patch_live(overrides: dict):
    """临时替换 earobot._live 读 override 值（未 override 的键走原逻辑）。

    返回恢复函数。直接 patch earobot._live 是唯一可靠路径——
    它读 CONFIG_LOADER.current（模块级单例缓存），patch load 不生效。
    """
    real_live = earobot._live

    def fake_live(key, default=None):
        if key in overrides:
            return overrides[key]
        return real_live(key, default)

    earobot._live = fake_live
    return lambda: setattr(earobot, "_live", real_live)


class TestSchemaFieldsB(unittest.TestCase):

    def test_defaults(self):
        from eabot.config import ConfigLoader
        cfg = ConfigLoader(ROOT).load()
        self.assertTrue(cfg.get("session_topic_enabled"))
        self.assertEqual(cfg.get("session_topic_max"), 5)
        self.assertTrue(cfg.get("session_chitchat_split"))
        self.assertTrue(cfg.get("session_migration_enabled"))
        self.assertTrue(cfg.get("session_audit_enabled"))


class TestSkeyRouting(unittest.TestCase):

    def test_chat_internal_group(self):
        self.assertEqual(
            earobot.skey("g:490481024", Scene.CHAT),
            "chat|g:490481024|internal|main")

    def test_chat_public_group(self):
        self.assertEqual(
            earobot.skey("g:999", Scene.CHAT),
            "chat|g:999|public|main")

    def test_private(self):
        self.assertEqual(
            earobot.skey("p:h00914276", Scene.CHAT),
            "chat|p:h00914276|public|main")

    def test_default_group_fallback(self):
        # chat_key 为空 → 兜底 g:{GROUP_ID}（与原行为一致）
        k = earobot.skey("", Scene.CHAT)
        self.assertTrue(k.startswith("chat|g:"))
        self.assertTrue(k.endswith("|main"))

    def test_topic_follows_cursor(self):
        earobot.ROUTER.rotate_topic("g:unittest_t1", Scene.CHAT)
        try:
            k = earobot.skey("g:unittest_t1", Scene.CHAT)
            self.assertTrue(k.endswith("|t1"))
        finally:
            earobot.SESSION_STORE.set_topic("chat@g:unittest_t1", 0)

    def test_topic_disabled_locks_main(self):
        # session_topic_enabled=false → 固定 main（游标 t3 被绕过）
        earobot.SESSION_STORE.set_topic("chat@g:unit_t2", 3)
        restore = _patch_live({"session_topic_enabled": False})
        try:
            k = earobot.skey("g:unit_t2", Scene.CHAT)
        finally:
            restore()
            earobot.SESSION_STORE.set_topic("chat@g:unit_t2", 0)
        self.assertTrue(k.endswith("|main"))


class TestChitchatSplit(unittest.TestCase):

    def test_chitchat_scene_on(self):
        self.assertEqual(earobot.chitchat_scene(), Scene.CHITCHAT)

    def test_chitchat_scene_off(self):
        restore = _patch_live({"session_chitchat_split": False})
        try:
            self.assertEqual(earobot.chitchat_scene(), Scene.CHAT)
        finally:
            restore()

    def test_chitchat_key_isolated_from_chat(self):
        ck = "g:490481024"
        k_chat = earobot.skey(ck, Scene.CHAT)
        k_chi = earobot.skey(ck, earobot.chitchat_scene())
        self.assertEqual(k_chat, "chat|g:490481024|internal|main")
        self.assertEqual(k_chi, "chitchat|g:490481024|internal|main")


class TestTierDriftWarn(unittest.TestCase):

    def test_drift_warn_printed(self):
        earobot.STATE.setdefault("sessions", {})
        pub_key = "chat|g:drift_test|public|main"
        int_key = "chat|g:drift_test|internal|main"
        earobot.STATE["sessions"][pub_key] = "uuid-pub"
        try:
            # drift_test 不在白名单 → 推导 public，与会话一致 → 无 WARN
            buf = io.StringIO()
            with redirect_stdout(buf):
                earobot.skey("g:drift_test", Scene.CHAT)
            self.assertNotIn("漂移", buf.getvalue())
            # 伪造 internal 会话（与 public 推导不一致）→ WARN
            earobot.STATE["sessions"][int_key] = "uuid-int"
            buf = io.StringIO()
            with redirect_stdout(buf):
                earobot.skey("g:drift_test", Scene.CHAT)
            self.assertIn("漂移", buf.getvalue())
        finally:
            earobot.STATE["sessions"].pop(pub_key, None)
            earobot.STATE["sessions"].pop(int_key, None)

    def test_no_warn_same_tier(self):
        earobot.STATE.setdefault("sessions", {})
        key = "chat|g:490481024|internal|main"
        earobot.STATE["sessions"][key] = "u1"
        try:
            buf = io.StringIO()
            with redirect_stdout(buf):
                earobot.skey("g:490481024", Scene.CHAT)
            self.assertNotIn("漂移", buf.getvalue())
        finally:
            earobot.STATE["sessions"].pop(key, None)


class TestAgentClientCompat(unittest.TestCase):
    """agent_client 兼容性：_ns 前缀对新 key 结构天然兼容。

    「零改动」承诺已被十四章（docs/architecture/design_agent-fallback-fix.md，经评审）
    取代——agent_client.py 现允许有意修改，其安全性由行为测试承接
    （tests/test_agent_fallback.py：transport_uncertain/stream_lost 不降级、
    connect_failed/stream_down 降级）。
    """

    def test_ns_prefix_on_namespace_key(self):
        # 新 key 加 sdk: 前缀后仍是合法存储槽位（4 段结构不变）
        k = "chat|g:490481024|internal|main"
        ns = f"sdk:{k}"
        self.assertEqual(ns.count("|"), 3)
        self.assertTrue(ns.startswith("sdk:chat|g:"))

    def test_conservative_errors_not_in_degrade_whitelist(self):
        """核心安全不变量：可能已受理的失败绝不进入可降级白名单。

        两道防线缺一不可（解析 _retry_on_fallback 源码验证）：
        1. `if res.accepted:` 拒绝分支存在——transport_uncertain 等
           「已发出、结果未知」靠它拦截（防重复副作用）
        2. 标签拒绝名单含 stream_lost/closed 等在途/异常关闭态，
           且不含 stream_down/connect_failed（可证明未受理 → 可降级）
        """
        import inspect
        import re
        from eabot import agent_client
        src = inspect.getsource(agent_client.FallbackAgent._retry_on_fallback)
        # 防线 1：accepted 标志守卫
        self.assertIn("if res.accepted:", src)
        # 防线 2：标签拒绝名单
        conditions = re.findall(r"res\.error in \(([^)]*)\)", src)
        refused = set(re.findall(r'"([a-z_]+)"', ",".join(conditions)))
        for dangerous in ("stream_lost", "closed",
                          "queue_timeout", "session_busy", "agent_not_ready"):
            self.assertIn(dangerous, refused,
                          f"{dangerous} 被移出拒绝名单将导致重复副作用")
        for safe in ("stream_down", "connect_failed"):
            self.assertNotIn(safe, refused,
                             f"{safe} 是可证明未受理，不应被拒绝降级")


class TestHandlerKeyCallSites(unittest.TestCase):
    """handler 调用点已带 scene 参数（源码静态检查——防止回退）。

    T12 迁移后 handler 族在 eabot/intent/handlers.py（源文件路径切换，断言不变）。
    """

    def test_call_sites_wired(self):
        src = (ROOT / "earobot.py").read_text(encoding="utf-8")
        # T12：handler 族已迁 eabot/intent/handlers.py
        handlers_src = (ROOT / "eabot" / "intent" / "handlers.py").read_text(
            encoding="utf-8")
        # T16-E2：调度/监听动作族已迁 eabot/scheduler_tasks.py
        sched_src = (ROOT / "eabot" / "scheduler_tasks.py").read_text(
            encoding="utf-8")
        self.assertIn("scene=Scene.CHAT", handlers_src)   # answer_question/skill
        self.assertIn("scene=chitchat_scene()", handlers_src)  # handle_chitchat
        self.assertIn("skey(ck, Scene.LOG)", handlers_src)      # handle_log_analysis
        self.assertIn("skey(ck, Scene.TEAMWORK)", handlers_src)  # handle_teamwork
        self.assertIn("_watch_key(w, wid)", sched_src)     # run_watcher_action
        self.assertIn("Scene.SCHED.value", sched_src)      # action_agent

    def test_no_raw_fstring_keys_left(self):
        for rel in ("earobot.py", "eabot/intent/handlers.py",
                    "eabot/scheduler_tasks.py", "eabot/wsbot.py"):
            src = (ROOT / rel).read_text(encoding="utf-8")
            self.assertNotIn('chat_key or f"g:{GROUP_ID}",', src)
            self.assertNotIn('f"log:{ck}"', src)
            self.assertNotIn('f"teamwork:{ck}"', src)


if __name__ == "__main__":
    unittest.main()

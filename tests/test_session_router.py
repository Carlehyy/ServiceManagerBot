# -*- coding: utf-8 -*-
"""MR ② 阶段 A 测试：SessionKey 构造 / SessionRouter 轮换 / 旧 key 迁移。

设计来源：docs/architecture/multi-group-memory-design.md 3.1/3.3/3.4/3.6.1。
"""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from eabot.session import (  # noqa: E402
    Scene, session_key, parse_session_key, derive_tier,
    SessionRouter, migrate_legacy_sessions)

INTERNAL = {"490481024", "716089821474505176"}


# ── 测试用 store（StateSessionStore 协议的最小实现） ──────────

class _MemStore:
    def __init__(self):
        self.sessions = {}
        self.meta = {}
        self.topics = {}
        self.saved = 0

    def get(self, key):
        return self.sessions.get(key, "")

    def set(self, key, session_id, kind="chat"):
        self.sessions[key] = session_id
        self.meta[key] = {"kind": kind, "created_at": 1, "updated_at": 2}
        self.saved += 1

    def drop(self, key):
        self.sessions.pop(key, None)
        self.meta.pop(key, None)

    def get_topics(self):
        return dict(self.topics)

    def set_topic(self, slot_id, n):
        self.topics[slot_id] = int(n)

    def all_session_meta(self):
        return {k: dict(v) for k, v in self.meta.items()}


class TestSessionKey(unittest.TestCase):

    def test_format(self):
        self.assertEqual(
            session_key(scene="chat", scope="g:490481024",
                        tier="internal", topic="main"),
            "chat|g:490481024|internal|main")

    def test_rejects_pipe_injection(self):
        base = {"scene": "chat", "scope": "g:1", "tier": "public",
                "topic": "main"}
        for k, v in (("scene", "chat|x"), ("scope", "g:1|2"),
                     ("tier", "public|x"), ("topic", "t1|2")):
            kw = dict(base)
            kw[k] = v
            with self.assertRaises(ValueError):
                session_key(**kw)

    def test_topic_slot_format(self):
        base = {"scene": "chat", "scope": "g:1", "tier": "public"}
        self.assertEqual(session_key(topic="main", **base).split("|")[3], "main")
        self.assertEqual(session_key(topic="t12", **base).split("|")[3], "t12")
        with self.assertRaises(ValueError):
            session_key(topic="x1", **base)
        with self.assertRaises(ValueError):
            session_key(topic="t", **base)

    def test_tier_whitelist(self):
        base = {"scene": "chat", "scope": "g:1", "topic": "main"}
        with self.assertRaises(ValueError):
            session_key(tier="secret", **base)

    def test_parse_roundtrip(self):
        k = "log|p:l30026134|internal|t3"
        p = parse_session_key(k)
        self.assertEqual(p, {"scene": "log", "scope": "p:l30026134",
                             "tier": "internal", "topic": "t3"})
        self.assertIsNone(parse_session_key("g:490481024"))
        self.assertIsNone(parse_session_key("a|b|c"))
        self.assertIsNone(parse_session_key("a|b|c|d|e"))

    def test_derive_tier(self):
        self.assertEqual(derive_tier("g:490481024", INTERNAL), "internal")
        self.assertEqual(derive_tier("g:999", INTERNAL), "public")
        self.assertEqual(derive_tier("p:l30026134", INTERNAL), "public")
        self.assertEqual(derive_tier("sched:xx", INTERNAL), "public")
        self.assertEqual(derive_tier("g:490481024", None), "public")


class TestSessionRouter(unittest.TestCase):

    def setUp(self):
        self.store = _MemStore()
        self.router = SessionRouter(self.store, topic_max=3)

    def test_key_default_main_and_live_tier(self):
        k = self.router.key("g:490481024", Scene.CHAT,
                            internal_group_ids=INTERNAL)
        self.assertEqual(k, "chat|g:490481024|internal|main")
        k2 = self.router.key("g:999", Scene.CHAT, internal_group_ids=INTERNAL)
        self.assertEqual(k2, "chat|g:999|public|main")

    def test_key_explicit_tier(self):
        k = self.router.key("g:999", Scene.CHAT, tier="internal")
        self.assertEqual(k, "chat|g:999|internal|main")

    def test_rotate_and_switch(self):
        ck = "g:490481024"
        self.assertEqual(self.router.current_topic(ck, Scene.CHAT), "main")
        self.assertEqual(self.router.rotate_topic(ck, Scene.CHAT), "t1")
        self.assertEqual(self.router.current_topic(ck, Scene.CHAT), "t1")
        self.assertEqual(self.router.rotate_topic(ck, Scene.CHAT), "t2")
        # 上限回卷：t3 → 超 topic_max=3 → 回 t1
        self.router.rotate_topic(ck, Scene.CHAT)          # t3
        self.assertEqual(self.router.rotate_topic(ck, Scene.CHAT), "t1")
        # 切回
        self.assertTrue(self.router.switch_topic(ck, Scene.CHAT, "t2"))
        self.assertEqual(self.router.current_topic(ck, Scene.CHAT), "t2")
        self.assertFalse(self.router.switch_topic(ck, Scene.CHAT, "main"))
        self.assertFalse(self.router.switch_topic(ck, Scene.CHAT, "t99"))
        self.assertFalse(self.router.switch_topic(ck, Scene.CHAT, "x1"))

    def test_scene_isolated_slots(self):
        ck = "g:490481024"
        self.router.rotate_topic(ck, Scene.CHAT)          # chat → t1
        self.assertEqual(self.router.current_topic(ck, Scene.TEAMWORK), "main")
        self.router.rotate_topic(ck, Scene.TEAMWORK)      # teamwork → t1
        self.assertEqual(self.router.current_topic(ck, Scene.CHAT), "t1")

    def test_key_follows_current_topic(self):
        ck = "g:490481024"
        self.router.rotate_topic(ck, Scene.CHAT)
        k = self.router.key(ck, Scene.CHAT, tier="internal")
        self.assertEqual(k, "chat|g:490481024|internal|t1")

    def test_list_sessions(self):
        for key, kind in [("chat|g:490481024|internal|main", "chat"),
                          ("chat|g:490481024|internal|t1", "chat"),
                          ("chitchat|g:999|public|main", "chitchat"),
                          ("g:legacy_key", "chat")]:           # 旧格式不列
            self.store.set(key, "uuid-x", kind=kind)
        rows = self.router.list_sessions("g:490481024")
        self.assertEqual(len(rows), 2)
        self.assertTrue(all(r["scope"] == "g:490481024" for r in rows))
        self.assertEqual(len(self.router.list_sessions()), 3)   # 全部（去 legacy）
        self.assertEqual(self.router.list_sessions("p:nobody"), [])


class TestMigration(unittest.TestCase):
    """旧 key 一次性幂等迁移（设计 3.4：改指向保 uuid）。"""

    def _state(self):
        return {"sessions": {
            "g:490481024": "uuid-1",            # 裸键 internal 群
            "g:999": "uuid-2",                  # 裸键 public 群
            "p:l30026134": "uuid-3",            # 私聊
            "log:g:490481024": "uuid-4",
            "teamwork:p:l30026134": "uuid-5",
            "watch:watch_w12": "uuid-6",
            "sched:abc123": "uuid-7",
            "sdk:g:490481024": "uuid-8",        # 带后端前缀
            "print:log:p:l30026134": "uuid-9",
        }, "session_meta": {
            "g:490481024": {"kind": "chat", "created_at": 1, "updated_at": 2},
            "log:g:490481024": {"kind": "log", "created_at": 1, "updated_at": 2},
        }}

    def test_migration_rules(self):
        st = self._state()
        moved = migrate_legacy_sessions(st, internal_group_ids=INTERNAL)
        self.assertEqual(moved, 9)
        s = st["sessions"]
        self.assertEqual(s["chat|g:490481024|internal|main"], "uuid-1")
        self.assertEqual(s["chat|g:999|public|main"], "uuid-2")
        self.assertEqual(s["chat|p:l30026134|public|main"], "uuid-3")
        self.assertEqual(s["log|g:490481024|internal|main"], "uuid-4")
        self.assertEqual(s["teamwork|p:l30026134|public|main"], "uuid-5")
        self.assertEqual(s["watch|watch_w12|public|main"], "uuid-6")
        self.assertEqual(s["sched|abc123|public|main"], "uuid-7")
        self.assertEqual(s["sdk:chat|g:490481024|internal|main"], "uuid-8")
        self.assertEqual(s["print:log|p:l30026134|public|main"], "uuid-9")
        # meta 同步迁移
        self.assertIn("chat|g:490481024|internal|main", st["session_meta"])
        self.assertIn("log|g:490481024|internal|main", st["session_meta"])
        self.assertNotIn("g:490481024", st["session_meta"])

    def test_idempotent(self):
        st = self._state()
        migrate_legacy_sessions(st, internal_group_ids=INTERNAL)
        self.assertEqual(
            migrate_legacy_sessions(st, internal_group_ids=INTERNAL), 0)

    def test_disabled(self):
        st = self._state()
        self.assertEqual(
            migrate_legacy_sessions(st, internal_group_ids=INTERNAL,
                                    enabled=False), 0)
        self.assertIn("g:490481024", st["sessions"])

    def test_unknown_keys_untouched(self):
        st = {"sessions": {"weird_key": "u0"}}
        migrate_legacy_sessions(st, internal_group_ids=INTERNAL)
        self.assertEqual(st["sessions"]["weird_key"], "u0")

    def test_audit_written(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "logs" / "session-audit.jsonl"
            st = {"sessions": {"g:490481024": "u1"}}
            migrate_legacy_sessions(st, internal_group_ids=INTERNAL,
                                    audit_path=p)
            import json
            lines = p.read_text(encoding="utf-8").strip().splitlines()
            rec = json.loads(lines[-1])
            self.assertEqual(rec["event"], "migrate")
            self.assertEqual(rec["changes"]["from"], "g:490481024")
            self.assertEqual(rec["changes"]["to"],
                             "chat|g:490481024|internal|main")


class TestEarobotWiring(unittest.TestCase):
    """earobot 模块级接线：ROUTER 存在、启动迁移已跑（幂等）。"""

    def test_router_wired(self):
        import earobot
        self.assertIsInstance(earobot.ROUTER, SessionRouter)
        self.assertEqual(earobot.ROUTER._topic_max, 5)

    def test_real_state_already_migrated(self):
        import earobot
        # 真实 state.json：导入 earobot 已跑一次迁移 → 再跑应 0 条
        again = migrate_legacy_sessions(
            earobot.STATE, internal_group_ids=earobot._internal_group_ids())
        self.assertEqual(again, 0)


if __name__ == "__main__":
    unittest.main()

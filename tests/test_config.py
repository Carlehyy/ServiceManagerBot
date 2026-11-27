# -*- coding: utf-8 -*-
"""eabot.config ConfigLoader 测试：校验/默认值/凭据合并/dict 兼容/路径解析/审计。"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from eabot.config import ConfigLoader, ConfigError  # noqa: E402

# 真实 schema（阶段一交付物，测试同时校验它存在且可解析）
SCHEMA_PATH = Path(__file__).resolve().parent.parent / "eabot_config" / "config.schema.json"

# 最小合法配置（required 全给；路径由 fixture 填真实存在的目录）
MINIMAL = {
    "group_id": "490481024",
    "self_sender": "p_ServiceManager",
    "admin_acct": "h00914276",
    "records_dir": "records",
    "state_file": "state.json",
    "answer_timeout_sec": 600,
    "max_reply_len": 6000,
}


class _Env:
    """临时目录环境：config/ + 真实 schema + 真实存在的 source_repo/codeagent。"""

    def __init__(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="eabot-cfg-"))
        self.config_dir = self.tmp / "eabot_config"
        self.config_dir.mkdir()
        (self.config_dir / "config.schema.json").write_text(
            SCHEMA_PATH.read_text(encoding="utf-8"), encoding="utf-8")
        self.src = self.tmp / "src"
        self.src.mkdir()
        self.bin = self.tmp / "bin"
        self.bin.mkdir()

    def write_main(self, data: dict):
        base = dict(MINIMAL)
        base.update(data)
        base.setdefault("source_repo", str(self.src))
        base.setdefault("codeagent", str(self.bin))
        (self.config_dir / "config.json").write_text(
            json.dumps(base, ensure_ascii=False), encoding="utf-8")
        return base

    def write_local(self, data: dict):
        (self.config_dir / "local.json").write_text(
            json.dumps(data, ensure_ascii=False), encoding="utf-8")

    def write_secrets(self, data: dict):
        (self.config_dir / "secrets.json").write_text(
            json.dumps(data, ensure_ascii=False), encoding="utf-8")

    def loader(self) -> ConfigLoader:
        return ConfigLoader(self.tmp)


class TestLoad(unittest.TestCase):
    def setUp(self):
        self.env = _Env()

    def test_minimal_with_defaults(self):
        self.env.write_main({})
        cfg = self.env.loader().load()
        # 默认值与改造前运行值逐字一致（验收：行为不变）
        self.assertEqual(cfg["context_window"], 8)
        self.assertEqual(cfg["public_sender_max_rounds"], 5)
        self.assertEqual(cfg["ws_url"], "ws://127.0.0.1:4080")
        self.assertEqual(cfg["router_timeout_sec"], 60)
        self.assertEqual(cfg["callback_port"], 4081)
        self.assertEqual(cfg["agent_backend"], "print")
        self.assertEqual(cfg["agent_global_slots"], 3)
        self.assertEqual(cfg["send_chunk_chars"], 1200)
        self.assertTrue(cfg["enable_intent_router"])
        self.assertEqual(cfg["agent_log_session_ttl_sec"], 600)
        self.assertEqual(cfg["self_sender"], "p_ServiceManager")
        # 路径解析到真实存在的目录
        self.assertEqual(cfg["source_repo"], str(self.env.src))
        self.assertEqual(cfg["codeagent"], str(self.env.bin))

    def test_missing_main_raises_with_hint(self):
        with self.assertRaises(ConfigError) as cm:
            self.env.loader().load()
        self.assertIn("migrate_config", str(cm.exception))

    def test_blank_required_raises(self):
        self.env.write_main({"group_id": ""})
        with self.assertRaises(ConfigError) as cm:
            self.env.loader().load()
        self.assertIn("group_id", str(cm.exception))

    def test_wrong_type_raises(self):
        self.env.write_main({"answer_timeout_sec": "abc"})
        with self.assertRaises(ConfigError) as cm:
            self.env.loader().load()
        self.assertIn("answer_timeout_sec", str(cm.exception))

    def test_digit_string_coerced(self):
        self.env.write_main({"answer_timeout_sec": "600"})
        cfg = self.env.loader().load()
        self.assertEqual(cfg["answer_timeout_sec"], 600)

    def test_bool_string_coerced(self):
        self.env.write_main({"enable_intent_router": "false"})
        cfg = self.env.loader().load()
        self.assertFalse(cfg["enable_intent_router"])

    def test_out_of_range_raises(self):
        self.env.write_main({"agent_global_slots": 99})
        with self.assertRaises(ConfigError):
            self.env.loader().load()

    def test_unknown_fields_go_to_extra(self):
        self.env.write_main({"session_id": "legacy-123"})
        cfg = self.env.loader().load()
        self.assertEqual(cfg.get("session_id"), "legacy-123")
        with self.assertRaises(KeyError):
            cfg["no_such_key"]

    def test_missing_required_path_raises(self):
        base = dict(MINIMAL)
        base["source_repo"] = str(self.env.tmp / "nope")
        base["codeagent"] = str(self.env.bin)
        (self.env.config_dir / "config.json").write_text(
            json.dumps(base), encoding="utf-8")
        with self.assertRaises(ConfigError) as cm:
            self.env.loader().load()
        self.assertIn("source_repo", str(cm.exception))


class TestMerges(unittest.TestCase):
    def setUp(self):
        self.env = _Env()

    def test_local_overlay_wins(self):
        self.env.write_main({"context_window": 8})
        self.env.write_local({"context_window": 4})
        cfg = self.env.loader().load()
        self.assertEqual(cfg["context_window"], 4)

    def test_deep_merge_data_files(self):
        self.env.write_main({})
        self.env.write_local({"data_files": {"duty": "my-duty.json"}})
        cfg = self.env.loader().load()
        # 覆盖项生效，未覆盖项保留 schema 默认
        self.assertEqual(cfg["data_files"]["duty"], "my-duty.json")
        self.assertEqual(cfg["data_files"]["faq"], "data/FAQ.md")

    def test_secrets_merged_and_win(self):
        self.env.write_main({})
        self.env.write_secrets({"ws_secret": "s3cret",
                                "agent_app_id": "app", "agent_api_key": "key"})
        cfg = self.env.loader().load()
        self.assertEqual(cfg["ws_secret"], "s3cret")
        self.assertEqual(cfg["agent_app_id"], "app")


class TestDictCompat(unittest.TestCase):
    def setUp(self):
        self.env = _Env()
        self.env.write_main({"group_ids": ["1", "", "2"]})
        self.cfg = self.env.loader().load()

    def test_getitem(self):
        self.assertEqual(self.cfg["group_id"], "490481024")

    def test_get_default(self):
        self.assertEqual(self.cfg.get("nope", "dft"), "dft")

    def test_contains(self):
        self.assertIn("group_id", self.cfg)
        self.assertNotIn("nope", self.cfg)
        self.assertNotIn("_extra", self.cfg)

    def test_immutable(self):
        with self.assertRaises(Exception):
            self.cfg["group_id"] = "x"

    def test_frozenset_fields(self):
        self.assertIsInstance(self.cfg["group_ids"], frozenset)
        self.assertEqual(self.cfg["group_ids"], frozenset({"1", "2"}))
        self.assertIsInstance(self.cfg["schedule_allowed"], frozenset)

    def test_bot_mention_names_tuple(self):
        self.assertIsInstance(self.cfg["bot_mention_names"], tuple)


class TestPathsOptional(unittest.TestCase):
    def setUp(self):
        self.env = _Env()

    def test_optional_missing_kept(self):
        self.env.write_main({"welinkbot_exe": str(self.env.tmp / "nope.exe")})
        cfg = self.env.loader().load()  # 只告警不抛
        self.assertEqual(cfg["welinkbot_exe"], str(self.env.tmp / "nope.exe"))

    def test_hint_glob_probes(self):
        (self.env.tmp / "WeLinkBot_9.9.exe").write_text("x", encoding="utf-8")
        self.env.write_main({"welinkbot_exe": ""})
        self.env.write_local(
            {"path_search_hints": {"welinkbot_exe": ["{base}/WeLinkBot*.exe"]}})
        cfg = self.env.loader().load()
        self.assertEqual(cfg["welinkbot_exe"],
                         str(self.env.tmp / "WeLinkBot_9.9.exe"))

    def test_empty_optional_no_hint(self):
        self.env.write_main({"welinkbot_exe": ""})
        cfg = self.env.loader().load()
        self.assertEqual(cfg["welinkbot_exe"], "")


class TestAudit(unittest.TestCase):
    def setUp(self):
        self.env = _Env()

    def test_reload_writes_audit(self):
        self.env.write_main({"group_id": "111"})
        loader = self.env.loader()
        loader.load()
        self.env.write_main({"group_id": "222"})
        loader.load()
        log = self.env.tmp / "logs" / "config-audit.jsonl"
        self.assertTrue(log.exists())
        rec = json.loads(log.read_text(encoding="utf-8").strip().splitlines()[-1])
        self.assertEqual(rec["changes"]["group_id"],
                         {"old": "111", "new": "222"})

    def test_identical_reload_no_audit(self):
        self.env.write_main({"group_id": "111"})
        loader = self.env.loader()
        loader.load()
        loader.load()
        log = self.env.tmp / "logs" / "config-audit.jsonl"
        self.assertFalse(log.exists())


class TestCurrent(unittest.TestCase):
    def test_current_loads_once(self):
        env = _Env()
        env.write_main({})
        loader = env.loader()
        c1 = loader.current
        c2 = loader.current
        self.assertIs(c1, c2)


if __name__ == "__main__":
    unittest.main()

# -*- coding: utf-8 -*-
"""scripts/migrate_config.py 一次性迁移测试：备份/凭据归并/幂等/--force。"""
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

_spec = importlib.util.spec_from_file_location(
    "migrate_config", ROOT / "scripts" / "migrate_config.py")
migrate_config = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(migrate_config)


def _migrate(env, force=False):
    # 脚本用模块级 BASE_DIR，测试里换成临时目录
    migrate_config.BASE_DIR = env.tmp
    return migrate_config.migrate(force=force)


class _Env:
    def __init__(self, with_secrets=True):
        self.tmp = Path(tempfile.mkdtemp(prefix="eabot-mig-"))
        old = {
            "group_id": "111",
            "ws_secret": "sec-config",
            "source_repo": str(self.tmp),
            "codeagent": str(self.tmp),
            "answer_timeout_sec": 600,
            "max_reply_len": 6000,
            "records_dir": "records",
            "state_file": "state.json",
            "self_sender": "p_ServiceManager",
            "admin_acct": "a123",
        }
        (self.tmp / "config.json").write_text(
            json.dumps(old, ensure_ascii=False), encoding="utf-8")
        if with_secrets:
            (self.tmp / "secrets.json").write_text(
                json.dumps({"agent_app_id": "app", "agent_api_key": "key"},
                           ensure_ascii=False), encoding="utf-8")


class TestMigrate(unittest.TestCase):
    def test_full_flow(self):
        env = _Env()
        rc = _migrate(env)
        self.assertEqual(rc, 0)
        new_main = env.tmp / "eabot_config" / "config.json"
        new_sec = env.tmp / "eabot_config" / "secrets.json"
        self.assertTrue(new_main.exists())
        self.assertTrue(new_sec.exists())
        cfg = json.loads(new_main.read_text(encoding="utf-8"))
        sec = json.loads(new_sec.read_text(encoding="utf-8"))
        # 凭据字段从 config 剥离、并入 secrets
        self.assertNotIn("ws_secret", cfg)
        self.assertEqual(sec.get("ws_secret"), "sec-config")
        self.assertEqual(sec.get("agent_app_id"), "app")
        # 业务字段保留
        self.assertEqual(cfg["group_id"], "111")

    def test_backup_created(self):
        env = _Env()
        _migrate(env)
        baks = list(env.tmp.glob("config.json.bak.*"))
        self.assertEqual(len(baks), 1)
        # 备份内容 = 原文件（含 ws_secret）
        bak = json.loads(baks[0].read_text(encoding="utf-8"))
        self.assertEqual(bak["ws_secret"], "sec-config")
        self.assertFalse((env.tmp / "config.json").exists())

    def test_idempotent(self):
        env = _Env()
        _migrate(env)
        # 第二次（无 --force）：跳过，不再产生新备份
        baks_before = list(env.tmp.glob("config.json.bak.*"))
        rc = _migrate(env)
        self.assertEqual(rc, 0)
        self.assertEqual(len(list(env.tmp.glob("config.json.bak.*"))), len(baks_before))

    def test_force_overwrites(self):
        env = _Env()
        _migrate(env)
        # 旧文件已被 replace 走；手工放回一个内容不同的旧 config.json，
        # --force 应基于它重新生成（覆盖 config/ 现有文件）
        bak = next(env.tmp.glob("config.json.bak.*"))
        old_data = json.loads(bak.read_text(encoding="utf-8"))
        old_data["group_id"] = "333"
        (env.tmp / "config.json").write_text(
            json.dumps(old_data, ensure_ascii=False), encoding="utf-8")
        rc = _migrate(env, force=True)
        self.assertEqual(rc, 0)
        cfg = json.loads((env.tmp / "eabot_config" / "config.json")
                         .read_text(encoding="utf-8"))
        self.assertEqual(cfg["group_id"], "333")

    def test_no_old_but_new_exists(self):
        env = _Env()
        _migrate(env)
        # 旧文件已被 replace 走，再跑：直接就绪
        rc = _migrate(env)
        self.assertEqual(rc, 0)

    def test_nothing_to_migrate(self):
        env = _Env(with_secrets=False)
        (env.tmp / "config.json").unlink()
        rc = _migrate(env)
        self.assertEqual(rc, 2)

    def test_secrets_only_no_old_secrets(self):
        env = _Env(with_secrets=False)
        _migrate(env)
        sec = env.tmp / "eabot_config" / "secrets.json"
        # config.json 里的 ws_secret 仍归并出 secrets.json
        self.assertTrue(sec.exists())
        data = json.loads(sec.read_text(encoding="utf-8"))
        self.assertEqual(data.get("ws_secret"), "sec-config")


if __name__ == "__main__":
    unittest.main()

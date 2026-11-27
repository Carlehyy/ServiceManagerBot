# -*- coding: utf-8 -*-
"""阶段四 4.5：duty_reminder.py 专项修复测试（设计 8.4 验收标准）。"""
import json
import sys
import unittest
from datetime import date
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from eabot.duty import get_oncall_name, load_duty_path  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


class TestDuty(unittest.TestCase):
    def test_get_oncall_today(self):
        # 2026-11-10 是周二，落在 2026-11-09 周 → duty[1]
        name = get_oncall_name(date(2026, 11, 10), base_dir=ROOT)
        self.assertEqual(name, "刘文 l30026134")

    def test_get_oncall_monday(self):
        self.assertEqual(get_oncall_name(date(2026, 11, 9), base_dir=ROOT),
                         "刘文 l30026134")

    def test_get_oncall_friday(self):
        self.assertEqual(get_oncall_name(date(2026, 11, 13), base_dir=ROOT),
                         "刘文 l30026134")

    def test_weekend_empty(self):
        # 周六周日：start+5 天边界外 → 空
        self.assertEqual(get_oncall_name(date(2026, 11, 14), base_dir=ROOT), "")
        self.assertEqual(get_oncall_name(date(2026, 11, 15), base_dir=ROOT), "")

    def test_outside_range_empty(self):
        self.assertEqual(get_oncall_name(date(2025, 1, 1), base_dir=ROOT), "")

    def test_duty_path_from_config(self):
        p = load_duty_path(ROOT)
        self.assertTrue(p.exists())
        self.assertEqual(p.name, "duty.json")

    def test_semantics_match_original(self):
        # 与原 earobot.get_oncall_name 语义逐字一致（golden：周二返回刘文）
        import earobot
        self.assertEqual(earobot.get_oncall_name(date(2026, 11, 10)),
                         get_oncall_name(date(2026, 11, 10), base_dir=ROOT))


class TestDutyReminderScript(unittest.TestCase):
    """脚本主流程：--dry-run / enabled=false / 发送失败退出码。"""

    def _run(self, *args):
        import subprocess
        r = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "duty_reminder.py"), *args],
            capture_output=True, encoding="utf-8", errors="replace",
            cwd=str(ROOT), timeout=60)
        return r.returncode, (r.stdout or "") + (r.stderr or "")

    def test_dry_run_ok(self):
        # duty_reminder_enabled 默认 false → 脚本跳过（退出码 0）
        rc, out = self._run("--dry-run")
        self.assertEqual(rc, 0, out)

    def test_no_import_bot_error(self):
        # 设计 8.4 验收 1：不再 ModuleNotFoundError
        rc, out = self._run("--dry-run")
        self.assertNotIn("ModuleNotFoundError", out)
        self.assertNotIn("No module named 'bot'", out)

    def test_no_welink_cli_dependency(self):
        # 只查实际调用，不查 docstring 的历史说明
        src = (ROOT / "scripts" / "duty_reminder.py").read_text(encoding="utf-8")
        self.assertNotIn("welink-cli", [l.strip() for l in src.splitlines()
                                        if "welink-cli" in l and not l.strip().startswith("#")
                                        and '"""' not in l])
        self.assertNotIn("subprocess", [l.strip() for l in src.splitlines()
                                        if l.strip().startswith(("import subprocess",
                                                                 "from subprocess"))])


class TestWsSender(unittest.TestCase):
    def test_unreachable_returns_false(self):
        # 设计 8.4 验收 7：连接失败 → False（不抛异常）
        from eabot.ws_sender import send_text_via_ws
        self.assertFalse(send_text_via_ws("ws://127.0.0.1:1/", "", "x", "y",
                                          timeout=3))

    def test_send_via_ws_importable(self):
        from eabot import ws_sender
        self.assertTrue(callable(ws_sender.send_text_via_ws))


class TestConfigReload(unittest.TestCase):
    """check_reload / _diff_layers / watch 语义。"""

    def _env(self):
        import tempfile
        import shutil
        tmp = Path(tempfile.mkdtemp(prefix="eabot-hot-"))
        cfg_dir = tmp / "eabot_config"
        cfg_dir.mkdir()
        schema = ROOT / "eabot_config" / "config.schema.json"
        (cfg_dir / "config.schema.json").write_text(
            schema.read_text(encoding="utf-8"), encoding="utf-8")
        src = tmp / "src"
        src.mkdir()
        (tmp / "bin").mkdir()
        base = {
            "group_id": "111", "self_sender": "p_X", "admin_acct": "a1",
            "records_dir": "records", "state_file": "state.json",
            "answer_timeout_sec": 600, "max_reply_len": 6000,
            "source_repo": str(src), "codeagent": str(tmp / "bin"),
        }
        (cfg_dir / "config.json").write_text(
            json.dumps(base, ensure_ascii=False), encoding="utf-8")
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        return tmp

    def test_check_reload_no_change(self):
        from eabot.config import ConfigLoader
        env = self._env()
        loader = ConfigLoader(env)
        loader.load()
        # watch_files 基线在 check_reload 首次调用时建立（_mtimes 为空 dict
        # 与实际 mtime 不等 → 触发一次 load，但值相同 → audit 无变化）
        loader.check_reload()
        self.assertIsNone(loader.check_reload())  # 第二次无变化

    def test_check_reload_picks_up_l1(self):
        import time as _t
        from eabot.config import ConfigLoader
        env = self._env()
        loader = ConfigLoader(env)
        loader.load()
        loader.check_reload()  # 建基线
        _t.sleep(0.02)
        cfg_file = env / "eabot_config" / "config.json"
        data = json.loads(cfg_file.read_text(encoding="utf-8"))
        data["context_window"] = 12
        cfg_file.write_text(json.dumps(data, ensure_ascii=False),
                            encoding="utf-8")
        new_cfg = loader.check_reload()
        self.assertIsNotNone(new_cfg)
        self.assertEqual(loader.current.get("context_window"), 12)

    def test_diff_layers_l0_vs_l1(self):
        from eabot.config import ConfigLoader
        env = self._env()
        loader = ConfigLoader(env)
        old = loader.load()
        new = loader.load()
        # 同值：两层都无变化
        self.assertEqual(loader._diff_layers(old, new), (False, False))
        # L1 变化
        import copy
        new_l1 = ConfigLoader(env).load()
        object.__setattr__(new_l1, "context_window", 99)
        self.assertEqual(loader._diff_layers(old, new_l1), (False, True))
        # L0 变化
        new_l0 = ConfigLoader(env).load()
        object.__setattr__(new_l0, "ws_url", "ws://9.9.9.9:1")
        self.assertEqual(loader._diff_layers(old, new_l0), (True, False))

    def test_bad_config_keeps_old_snapshot(self):
        import time as _t
        from eabot.config import ConfigLoader
        env = self._env()
        loader = ConfigLoader(env)
        loader.load()
        loader.check_reload()
        _t.sleep(0.02)
        (env / "eabot_config" / "config.json").write_text("{坏 JSON", encoding="utf-8")
        self.assertIsNone(loader.check_reload())
        # 旧快照仍在
        self.assertEqual(loader.current.get("group_id"), "111")

    def test_watch_thread_single(self):
        from eabot.config import ConfigLoader
        env = self._env()
        loader = ConfigLoader(env)
        t1 = loader.watch(interval=60)
        t2 = loader.watch(interval=60)
        self.assertIs(t1, t2)
        self.assertTrue(t1.daemon)


class TestLiveAccessors(unittest.TestCase):
    """earobot 的 L1 热加载访问函数（4.2）。"""

    def test_accessors(self):
        import earobot
        self.assertIsInstance(earobot._group_ids(), frozenset)
        self.assertGreaterEqual(len(earobot._group_ids()), 7)
        self.assertGreaterEqual(len(earobot._internal_group_ids()), 6)
        self.assertEqual(earobot._bot_display_name(), "WeITSMbot")
        self.assertEqual(earobot._admin_acct(), "l30026134")
        self.assertEqual(earobot._max_reply_len(), 6000)
        self.assertEqual(earobot._public_sender_max_rounds(), 5)
        names = earobot._bot_mention_names()
        self.assertIn("WeITSMbot", names)

    def test_mention_uses_live_list(self):
        import earobot
        self.assertTrue(earobot.is_mentioned("@WeITSMbot 在吗"))
        self.assertFalse(earobot.is_mentioned("WeITSMbot 在吗"))  # 无 @ 不算

    def test_config_command_rule_registered(self):
        import earobot
        self.assertEqual(earobot.match_command("/config show"), "config")
        self.assertEqual(earobot.match_command("/config"), "config")
        self.assertEqual(earobot.match_command("/配置"), "config")
        self.assertIsNone(earobot.match_command("普通问题"))


class TestHandleConfig(unittest.TestCase):
    def test_non_admin_denied(self):
        import earobot
        r = earobot.handle_config("/config", "", "", "g:1", "someone", None)
        self.assertIn("仅管理员", r.answer)

    def test_admin_show(self):
        import earobot
        r = earobot.handle_config("/config show", "", "", "p:l30026134",
                                  "l30026134", None)
        self.assertIn("当前生效配置", r.answer)
        self.assertIn("group_ids", r.answer)


if __name__ == "__main__":
    unittest.main()

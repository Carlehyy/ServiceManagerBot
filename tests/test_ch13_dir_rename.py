# -*- coding: utf-8 -*-
"""十三章测试：config/ → eabot_config/ 目录改名 + 启动时自动迁移 + 防误伤。

验收来源：docs/architecture/config-driven-design.md 13.8。
"""
import json
import sys
import tempfile
import unittest
import shutil
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from eabot.config import ConfigLoader, ConfigError  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SCHEMA = ROOT / "eabot_config" / "config.schema.json"

BASE = {
    "group_id": "1", "self_sender": "p_X", "admin_acct": "a",
    "records_dir": "r", "state_file": "s",
    "answer_timeout_sec": 600, "max_reply_len": 6000,
}


def _make_env(with_new: bool = False, with_old: bool = False,
              polluted: bool = False) -> Path:
    """构造临时环境：可同时建旧 config/ 与新 eabot_config/ 目录。"""
    tmp = Path(tempfile.mkdtemp(prefix="eabot-ch13-"))
    (tmp / "src").mkdir()
    base = dict(BASE)
    base["source_repo"] = str(tmp / "src")
    base["codeagent"] = str(tmp / "src")
    if polluted:
        base = {"robot_api_key": "xxx", "ws_port": 4080,
                "config_path": str(tmp)}
    if with_old:
        d = tmp / "config"
        d.mkdir()
        (d / "config.json").write_text(
            json.dumps(base, ensure_ascii=False), encoding="utf-8")
        (d / "secrets.json").write_text(
            json.dumps({"agent_app_id": "app"}), encoding="utf-8")
        (d / "config.schema.json").write_text(
            SCHEMA.read_text(encoding="utf-8"), encoding="utf-8")
    if with_new:
        d = tmp / "eabot_config"
        d.mkdir()
        (d / "config.json").write_text(
            json.dumps(base, ensure_ascii=False), encoding="utf-8")
        (d / "config.schema.json").write_text(
            SCHEMA.read_text(encoding="utf-8"), encoding="utf-8")
    return tmp


class TestDirRename(unittest.TestCase):

    def setUp(self):
        self._dirs: list[Path] = []
        self._orig_cwd = Path.cwd()

    def tearDown(self):
        import os
        os.chdir(self._orig_cwd)
        for d in self._dirs:
            shutil.rmtree(d, ignore_errors=True)

    def _env(self, **kw) -> Path:
        tmp = _make_env(**kw)
        self._dirs.append(tmp)
        return tmp

    def test_loader_reads_new_dir(self):
        # 验收 1：ConfigLoader 只认 eabot_config/
        tmp = self._env(with_new=True)
        cfg = ConfigLoader(tmp).load()
        self.assertEqual(cfg["group_id"], "1")
        self.assertTrue((tmp / "eabot_config" / "config.json").exists())

    def test_auto_migration_from_old_dir(self):
        # 验收 2：旧 config/ 自动迁移 → eabot_config/（文件搬迁、旧目录保留）
        tmp = self._env(with_old=True)
        cfg = ConfigLoader(tmp).load()          # __init__ 触发迁移
        self.assertEqual(cfg["group_id"], "1")
        new = tmp / "eabot_config"
        self.assertTrue((new / "config.json").exists())
        self.assertTrue((new / "secrets.json").exists())
        self.assertTrue((new / "config.schema.json").exists())
        # 评审定案：旧目录保留不删（WeLinkBot 有地方写）
        self.assertTrue((tmp / "config").exists())
        # 旧目录文件已搬走
        self.assertFalse((tmp / "config" / "config.json").exists())

    def test_migration_idempotent(self):
        tmp = self._env(with_old=True)
        ConfigLoader(tmp).load()
        # 二次实例化：新目录已有 config.json → 不再迁移、不报错
        cfg = ConfigLoader(tmp).load()
        self.assertEqual(cfg["group_id"], "1")

    def test_polluted_old_config_rejected(self):
        # 验收 4：旧配置含 WeLinkBot 标记字段 → 拒绝自动迁移
        tmp = self._env(with_old=True, polluted=True)
        with self.assertRaises(ConfigError):
            ConfigLoader(tmp).load()            # 迁移被拒 → 新目录无配置 → 报错
        # 旧目录原样保留（未被搬动）
        self.assertTrue((tmp / "config" / "config.json").exists())
        self.assertFalse((tmp / "eabot_config").exists())

    def test_both_dirs_new_wins(self):
        # 新旧并存 → 不迁移，直接读新（幂等分支：new_main 存在即跳过）
        tmp = self._env(with_old=True, with_new=True)
        cfg = ConfigLoader(tmp).load()
        self.assertEqual(cfg["group_id"], "1")
        # 旧目录文件未被搬动（新目录已就绪，迁移不触发）
        self.assertTrue((tmp / "config" / "config.json").exists())

    def test_welinkbot_write_immune(self):
        # 验收 3：WeLinkBot 拷入启动（往 config/ 写自己的配置）→ 服务经理Bot 免疫
        tmp = self._env(with_new=True)
        cfg = ConfigLoader(tmp).load()
        # 模拟 WeLinkBot 在项目根目录写入 config/config.json（污染）
        wb = tmp / "config"
        wb.mkdir(exist_ok=True)
        (wb / "config.json").write_text(
            json.dumps({"robot_api_key": "stolen!", "ws_port": 4080}),
            encoding="utf-8")
        # 再次实例化：新目录有配置 → 不迁移、不读 config/ → 正常
        cfg2 = ConfigLoader(tmp).load()
        self.assertEqual(cfg2["group_id"], "1")
        # 污染文件还在 config/（git 可见，起提示作用）——但 服务经理Bot 不读它
        self.assertTrue((wb / "config.json").exists())

    def test_real_project_uses_new_dir(self):
        # 真实仓库：eabot_config/ 存在且能加载（本机验收）
        cfg = ConfigLoader(ROOT).load()
        self.assertEqual(cfg["group_id"], "490481024")

    def test_no_unprefixed_config_refs_left(self):
        # 验收 5：源码/模板无残留 config/ 目录引用（注释/文档中的
        # 历史说明除外——只查会构造路径的字符串）
        import re
        for py in (ROOT / "eabot").glob("*.py"):
            src = py.read_text(encoding="utf-8")
            # 匹配 / "config" 形式的路径拼接（目录字面量）
            hits = re.findall(r'/\s*"config"', src)
            self.assertEqual(hits, [], f"{py.name} 残留 config 目录拼接")
        # gitignore 已切换（裸 config/ 规则不再出现——逐行比对防子串误判）
        gi = (ROOT / ".gitignore").read_text(encoding="utf-8")
        self.assertIn("eabot_config/config.json", gi)
        bare = [ln for ln in gi.splitlines()
                if ln.strip().startswith("config/") or ln.strip() == "config/"]
        self.assertEqual(bare, [], f"gitignore 残留裸 config/ 规则: {bare}")


if __name__ == "__main__":
    unittest.main()

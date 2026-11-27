# -*- coding: utf-8 -*-
"""T04/T05/T21（DD-006 / DTC-901/902/1101）：ConfigLoader schema mtime 缓存测试。

- DTC-901：schema 只解析一次——连续多次 load，schema 文件 read_text 计数 == 1；
- DTC-902：schema 变更（mtime 变化）后缓存失效，新规则（default）生效；
- 多次 load 的配置快照相等（Config dataclass 语义，_loaded_at/_source 不参与相等）；
- T05 锚点（DTC-1101 前置）：config.json 不写 mr_replay_on_startup 时，
  loader 有效默认为 true（来源 schema default，非实现代码）。
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from eabot.config import ConfigLoader  # noqa: E402

# 真实 schema（阶段一交付物，测试同时校验它存在且可解析）
SCHEMA_PATH = (Path(__file__).resolve().parent.parent / "eabot_config"
               / "config.schema.json")

# 最小合法配置（与 tests/test_config.py 同口径；路径由 fixture 填真实目录）
MINIMAL = {
    "group_id": "490481024",
    "self_sender": "p_ServiceManager",
    "admin_acct": "h00914276",
    "records_dir": "records",
    "state_file": "state.json",
    "answer_timeout_sec": 600,
    "max_reply_len": 6000,
}


class _CountingPath:
    """包装真实 Path：统计 read_text 调用次数（schema 解析读点计数）。"""

    def __init__(self, path):
        self._p = Path(path)
        self.read_count = 0

    def stat(self):
        return self._p.stat()

    def read_text(self, **kwargs):
        self.read_count += 1
        return self._p.read_text(**kwargs)


class _Env:
    """临时目录环境：eabot_config/ + 真实 schema + 最小合法配置。"""

    def __init__(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="eabot-cfg-cache-"))
        self.config_dir = self.tmp / "eabot_config"
        self.config_dir.mkdir()
        (self.config_dir / "config.schema.json").write_text(
            SCHEMA_PATH.read_text(encoding="utf-8"), encoding="utf-8")
        self.src = self.tmp / "src"
        self.src.mkdir()
        self.bin = self.tmp / "bin"
        self.bin.mkdir()
        self.schema_path = self.config_dir / "config.schema.json"

    def write_main(self, data: dict):
        base = dict(MINIMAL)
        base.update(data)
        base.setdefault("source_repo", str(self.src))
        base.setdefault("codeagent", str(self.bin))
        (self.config_dir / "config.json").write_text(
            json.dumps(base, ensure_ascii=False), encoding="utf-8")
        return base

    def rewrite_schema_default(self, key: str, value):
        """改写 schema 某 key 的 default 并显式前移 mtime（时间戳粒度防护）。"""
        schema = json.loads(self.schema_path.read_text(encoding="utf-8-sig"))
        schema["properties"][key]["default"] = value
        self.schema_path.write_text(
            json.dumps(schema, ensure_ascii=False), encoding="utf-8")
        st = self.schema_path.stat()
        os.utime(self.schema_path, (st.st_atime + 10.0, st.st_mtime + 10.0))

    def loader(self) -> ConfigLoader:
        loader = ConfigLoader(self.tmp)
        # schema 读点计数：包装真实 schema 路径（仅统计，不改语义）
        loader.schema_path = _CountingPath(self.schema_path)
        return loader


class TestSchemaCache(unittest.TestCase):
    def setUp(self):
        self.env = _Env()

    def test_schema_parsed_once_across_loads(self):
        """DTC-901：连续 3 次 load，schema 只读 1 次。"""
        self.env.write_main({})
        loader = self.env.loader()
        loader.load()
        loader.load()
        loader.load()
        self.assertEqual(loader.schema_path.read_count, 1)

    def test_repeated_loads_equal_snapshot(self):
        """多次 load 的配置快照相等（缓存不改变校验结果）。"""
        self.env.write_main({})
        loader = self.env.loader()
        self.assertEqual(loader.load(), loader.load())

    def test_schema_change_invalidates_cache(self):
        """DTC-902：schema default 变更（mtime 变化）后新规则生效。"""
        self.env.write_main({})
        loader = self.env.loader()
        cfg = loader.load()
        self.assertEqual(cfg["context_window"], 8)  # 真实 schema 现值
        self.assertEqual(loader.schema_path.read_count, 1)
        # 改 schema default：8 → 12（配置侧未写该键，生效值应随 schema 变）
        self.env.rewrite_schema_default("context_window", 12)
        cfg2 = loader.load()
        self.assertEqual(cfg2["context_window"], 12)
        self.assertEqual(loader.schema_path.read_count, 2)

    def test_hot_reload_uses_cache_until_schema_changes(self):
        """热加载轮询路径：config 未变时多次 check_reload 不重载、不重复解析 schema。"""
        self.env.write_main({})
        loader = self.env.loader()
        loader.load()
        loader.check_reload()  # 首帧建立 mtime 基线（既有语义：首帧即一次重载）
        before = loader.schema_path.read_count
        self.assertIsNone(loader.check_reload())  # config mtime 未变 → 不重载
        self.assertIsNone(loader.check_reload())
        self.assertEqual(loader.schema_path.read_count, before)


class TestReplayOnStartupAnchor(unittest.TestCase):
    """T05 锚点（现状 Green，防 T26 修复时行为翻转）。"""

    def setUp(self):
        self.env = _Env()

    def test_default_true_from_schema(self):
        """config.json 不写 mr_replay_on_startup → 有效默认 true（schema default）。"""
        self.env.write_main({})  # 不含 mr_replay_on_startup
        cfg = self.env.loader().load()
        self.assertTrue(cfg["mr_replay_on_startup"])


if __name__ == "__main__":
    unittest.main()

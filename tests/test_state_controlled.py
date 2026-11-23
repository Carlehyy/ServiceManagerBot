# -*- coding: utf-8 -*-
"""T02/T17（DD-003/DD-101）：eabot/state.py STATE 受控访问测试。

- DTC-801 state.update 并发串行化：10 个并发 update("counter", +1)，
  终值=初值+10、save_state 调用计数=10、无异常；
- DTC-802 写后内存与落盘一致：update("mr_reviews", fn) 修改嵌套字段后
  state.json 内容与内存快照相等；
- 装配锚点：earobot.STATE 与 eabot.state.STATE 同一对象（薄委托不改语义）。

fixture：_Env 临时目录承载真实 state.json（test_config.py 模式）。
"""
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from eabot import state as state_mod  # noqa: E402


class _Env:
    """临时目录 + 真实 state.json；用例结束恢复模块全局（STATE_FILE/STATE）。"""

    def __init__(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.state_file = Path(self._tmp.name) / "state.json"
        self._saved_file = state_mod.STATE_FILE
        self._saved_state = state_mod.STATE

    def load(self, initial: dict) -> None:
        self.state_file.write_text(
            json.dumps(initial, ensure_ascii=False, indent=2), encoding="utf-8")
        state_mod.STATE_FILE = self.state_file
        state_mod.STATE = state_mod.load_state()

    def restore(self) -> None:
        state_mod.STATE_FILE = self._saved_file
        state_mod.STATE = self._saved_state
        self._tmp.cleanup()


class TestStateUpdateConcurrent(unittest.TestCase):
    """DTC-801：state.update 并发串行化无丢失更新。"""

    def test_10_concurrent_updates_no_lost_write(self):
        env = _Env()
        env.load({"counter": 0})
        self.addCleanup(env.restore)

        errors = []

        def _bump():
            try:
                state_mod.update("counter", lambda cur: (cur or 0) + 1)
            except Exception as e:  # 记录异常，交由断言暴露（不裸吞）
                errors.append(e)

        with mock.patch.object(state_mod, "save_state",
                                wraps=state_mod.save_state) as save_mock:
            threads = [threading.Thread(target=_bump) for _ in range(10)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()

        self.assertEqual(errors, [])
        self.assertEqual(state_mod.STATE["counter"], 10)   # 终值 = 初值 + 10
        self.assertEqual(save_mock.call_count, 10)         # 每次 update 均落盘


class TestStateUpdateDiskConsistency(unittest.TestCase):
    """DTC-802：update 写后内存与 state.json 落盘内容一致。"""

    def test_update_nested_field_memory_equals_disk(self):
        env = _Env()
        env.load({"mr_reviews": {"repo_a#1": {"status": "running"}}})
        self.addCleanup(env.restore)

        def _finish(cur):
            cur = cur if isinstance(cur, dict) else {}
            entry = cur.setdefault("repo_a#1", {})
            entry["status"] = "done"
            entry["risk_level"] = "high"
            return cur

        new_val = state_mod.update("mr_reviews", _finish)
        self.assertEqual(new_val["repo_a#1"]["status"], "done")
        disk = json.loads(env.state_file.read_text(encoding="utf-8"))
        self.assertEqual(disk, state_mod.STATE)            # 内存 == 落盘
        self.assertEqual(disk["mr_reviews"]["repo_a#1"]["risk_level"], "high")


class TestEarobotStateWiring(unittest.TestCase):
    """装配锚点：earobot.STATE 与 eabot.state.STATE 同一对象（T17 薄委托）。"""

    def test_state_identity_and_reexports(self):
        import earobot
        self.assertIs(earobot.STATE, state_mod.STATE)
        self.assertIs(earobot.STATE_LOCK, state_mod.STATE_LOCK)
        self.assertIs(earobot.save_state, state_mod.save_state)
        self.assertIs(earobot.load_state, state_mod.load_state)


if __name__ == "__main__":
    unittest.main()

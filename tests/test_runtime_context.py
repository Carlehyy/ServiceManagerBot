# -*- coding: utf-8 -*-
"""T14（DD-002）：RuntimeContext 依赖注入容器可用性锚点。

- live()/state()/sender() 可用（T14 验收口径）；
- live 读当前配置快照（loader.current 优先、装载快照兜底），与 _live 同源；
- state() 指向 eabot.state 受控访问模块；sender/agent 注册后可取回；
- earobot 装配点已接入（RUNTIME 存在且与既有全局等价）。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from eabot.runtime import RuntimeContext  # noqa: E402


class _FakeLoader:
    def __init__(self, snapshot):
        self.current = snapshot


class _BrokenLoader:
    @property
    def current(self):
        raise RuntimeError("loader down")


class TestRuntimeContext(unittest.TestCase):

    def test_live_reads_current_snapshot(self):
        rc = RuntimeContext(loader=_FakeLoader({"max_reply_len": 100}),
                            fallback={"max_reply_len": 50})
        self.assertEqual(rc.live("max_reply_len"), 100)
        self.assertEqual(rc.live("missing_key", 7), 7)

    def test_live_falls_back_to_loaded_cfg(self):
        rc = RuntimeContext(loader=_BrokenLoader(), fallback={"max_reply_len": 50})
        self.assertEqual(rc.live("max_reply_len", 9), 50)

    def test_state_sender_agent_secrets_paths(self):
        from eabot import state as state_mod
        rc = RuntimeContext(state_module=state_mod,
                            secrets={"agent_app_id": "x"},
                            paths={"records_dir": "records"})
        self.assertIs(rc.state(), state_mod)
        self.assertIsNone(rc.sender())
        bot = object()
        rc.register_sender(bot)
        self.assertIs(rc.sender(), bot)
        agent = object()
        rc.register_agent(agent)
        self.assertIs(rc.agent(), agent)
        self.assertEqual(rc.secrets(), {"agent_app_id": "x"})
        self.assertEqual(rc.path("records_dir"), "records")
        self.assertIsNone(rc.path("missing"))


class TestEarobotRuntimeWiring(unittest.TestCase):
    """earobot 装配点：RUNTIME 已接入且与既有全局等价（T14 验收锚点）。"""

    def test_runtime_wired_and_equivalent(self):
        import earobot
        from eabot import runtime as runtime_mod
        self.assertIsInstance(earobot.RUNTIME, runtime_mod.RuntimeContext)
        # live 与 _live 同源同值（当前配置快照优先）
        self.assertEqual(earobot.RUNTIME.live("group_id"),
                         earobot._live("group_id"))
        # state() 即 eabot.state 受控访问模块
        self.assertIs(earobot.RUNTIME.state(), earobot._state)
        # 数据路径经容器可取（与模块常量同对象）
        self.assertIs(earobot.RUNTIME.path("records_dir"), earobot.RECORDS_DIR)


if __name__ == "__main__":
    unittest.main()

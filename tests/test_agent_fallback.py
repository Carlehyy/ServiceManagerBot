# -*- coding: utf-8 -*-
"""agent 传输失败分级降级修复的单元测试（设计文档 docs/architecture/design_agent-fallback-fix.md）。

核心断言：
- ConnectError/ConnectTimeout（TCP 连接阶段，请求未发出）→ accepted=False，
  FallbackAgent 降级 -p；
- ReadTimeout/其他异常（请求已发出，结果未知）→ accepted=True 保守，不降级；
- pre-check 流断 → stream_down（可降级），与在途唤醒的 stream_lost（不可降级）
  严格区分。
"""
import sys
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import httpx  # noqa: E402  SDK 依赖，本机已装

from eabot import agent_client  # noqa: E402
from eabot.agent_client import AgentResult, ConcurrencyGate, FallbackAgent, SdkAgent  # noqa: E402


def make_sdk(*, stream_alive: bool = True) -> SdkAgent:
    """绕过 _start（不拉 serve），手工装配 _prompt 所需的最小属性集。"""
    sdk = SdkAgent.__new__(SdkAgent)
    sdk._cwd = "."
    sdk._perm = "default"
    sdk._client = None            # sync_detailed 被 mock，不会真正用到
    sdk._results = {}
    sdk._waiters = {}
    sdk._results_lock = threading.Lock()
    sdk._stream_alive = stream_alive
    return sdk


class StubAgent:
    """primary/fallback 桩：返回预置结果或抛异常，并记录调用。"""

    backend = "stub"

    def __init__(self, ask_result=None, once_result=None):
        self.ask_result = ask_result
        self.once_result = once_result
        self.ask_calls = []
        self.once_calls = []

    def ask(self, prompt, *, chat_key, timeout, kind="chat"):
        self.ask_calls.append((prompt, chat_key))
        if isinstance(self.ask_result, Exception):
            raise self.ask_result
        return self.ask_result

    def ask_once(self, prompt, *, timeout):
        self.once_calls.append(prompt)
        if isinstance(self.once_result, Exception):
            raise self.once_result
        return self.once_result

    def has_session(self, key):
        return False

    def session_age(self, key):
        return float("inf")

    def drop_session(self, key):
        pass

    def close(self):
        pass

    def health(self):
        return False


def patch_prompt_sdk(exc: Exception):
    """把 SDK 的 session_prompt_async.sync_detailed 替换为抛指定异常。

    session_prompt_async 是 codeagent_sdk.v2.api.prompt 包下的**子模块**，
    _prompt 在调用时 `from ... import session_prompt_async` 拿到的是同一个
    模块对象（已在 sys.modules），patch 其 sync_detailed 属性即可生效。
    """
    from codeagent_sdk.v2.api.prompt import session_prompt_async as spa
    return mock.patch.object(spa, "sync_detailed", side_effect=exc)


class PromptErrorClassificationTests(unittest.TestCase):
    """Fix 1 / 1b：_prompt 的异常分级与 pre-check 标签。"""

    def test_01_connect_error_not_accepted(self):
        sdk = make_sdk()
        with patch_prompt_sdk(httpx.ConnectError("connection refused")):
            slot = sdk._prompt("sid-x", "hi", 30)
        self.assertFalse(slot["accepted"])
        self.assertEqual(slot["error"], "connect_failed")
        self.assertIn("ConnectError", slot["error_detail"])
        # 异常路径必须清理挂等结构，避免泄漏
        self.assertNotIn("sid-x", sdk._waiters)
        self.assertNotIn("sid-x", sdk._results)

    def test_02_connect_timeout_not_accepted(self):
        sdk = make_sdk()
        with patch_prompt_sdk(httpx.ConnectTimeout("connect timed out")):
            slot = sdk._prompt("sid-x", "hi", 30)
        self.assertFalse(slot["accepted"])
        self.assertEqual(slot["error"], "connect_failed")

    def test_03_read_timeout_conservative(self):
        sdk = make_sdk()
        with patch_prompt_sdk(httpx.ReadTimeout("read timed out")):
            slot = sdk._prompt("sid-x", "hi", 30)
        # 请求已发出、结果未知 → 保守按已受理，不允许降级
        self.assertTrue(slot["accepted"])
        self.assertEqual(slot["error"], "transport_uncertain")

    def test_04_generic_exception_conservative(self):
        sdk = make_sdk()
        with patch_prompt_sdk(RuntimeError("unexpected")):
            slot = sdk._prompt("sid-x", "hi", 30)
        self.assertTrue(slot["accepted"])
        self.assertEqual(slot["error"], "transport_uncertain")

    def test_05_stream_down_precheck(self):
        sdk = make_sdk(stream_alive=False)
        slot = sdk._prompt("sid-x", "hi", 30)
        # pre-check 命中 = POST 从未发出 → stream_down（可降级）
        self.assertFalse(slot["accepted"])
        self.assertEqual(slot["error"], "stream_down")

    def test_06_classifier_guard_when_httpx_missing(self):
        # httpx 不可用的环境语义：空元组 → 永不匹配 → 保守（失效方向安全）
        with mock.patch.object(agent_client, "_CONNECT_PHASE_ERRORS", ()):
            self.assertFalse(
                agent_client._is_connect_phase_error(httpx.ConnectError("x")))


class FallbackGateTests(unittest.TestCase):
    """Fix 1c：FallbackAgent 按「可证明未受理」放行降级。"""

    def _ask_via_fallback(self, primary_result):
        primary = StubAgent(ask_result=primary_result)
        fallback = StubAgent(ask_result=AgentResult(text="via -p"))
        agent = FallbackAgent(primary, fallback,
                              enabled=True, gate=ConcurrencyGate(3))
        res = agent.ask("问题", chat_key="g:t1", timeout=30, kind="chat")
        return res, primary, fallback

    def test_07_fallback_on_stream_down(self):
        res, primary, fallback = self._ask_via_fallback(
            AgentResult(ok=False, error="stream_down", accepted=False))
        self.assertEqual(len(fallback.ask_calls), 1, "stream_down 必须降级 -p")
        self.assertTrue(res.ok)
        self.assertEqual(res.text, "via -p")
        self.assertTrue(res.meta.get("degraded"))

    def test_08_fallback_on_connect_failed(self):
        res, primary, fallback = self._ask_via_fallback(
            AgentResult(ok=False, error="connect_failed", accepted=False))
        self.assertEqual(len(fallback.ask_calls), 1, "connect_failed 必须降级 -p")
        self.assertTrue(res.ok)
        self.assertTrue(res.meta.get("degraded"))

    def test_09_no_fallback_on_transport_uncertain(self):
        res, primary, fallback = self._ask_via_fallback(
            AgentResult(ok=False, error="transport_uncertain", accepted=True))
        self.assertEqual(len(fallback.ask_calls), 0,
                         "已受理的失败绝不重发（防重复副作用）")
        self.assertFalse(res.ok)
        self.assertFalse(res.meta.get("degraded", False))

    def test_10_no_fallback_on_stream_lost(self):
        res, primary, fallback = self._ask_via_fallback(
            AgentResult(ok=False, error="stream_lost", accepted=True))
        self.assertEqual(len(fallback.ask_calls), 0,
                         "在途被断流唤醒的请求可能已在服务端执行，不降级")
        self.assertFalse(res.ok)

    def test_11_regression_session_create_failed_still_degrades(self):
        res, primary, fallback = self._ask_via_fallback(
            AgentResult(ok=False, error="session_create_failed", accepted=False))
        self.assertEqual(len(fallback.ask_calls), 1,
                         "既有 session_create_failed 降级路径不回归（11-12 事故中路由靠它存活）")
        self.assertTrue(res.ok)


if __name__ == "__main__":
    unittest.main()

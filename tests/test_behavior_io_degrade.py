# -*- coding: utf-8 -*-
"""T06/T25（DD-006 / DTC-1001）：behavior IO 触达点异常→日志→不崩溃→降级。

对 T24 排查产出的 behavior IO 触达点清单逐点断言（arch-refactor-and-bugfix-audit
治理线）：chat.jsonl 坏行跳过（messaging/behavior/service/resume 读点）、审计
落盘失败（digest/protection）、排队超时通知发送失败（service）、state.json
解析失败（state）、serve 子进程清理失败（agent_client）、补检启动扫描坏行
（resume._replay_scan_on_startup 内 _scan_local）。

每点契约：异常被捕获 + 一行 WARN/ERROR 日志（类型+消息）+ 不向上抛 +
返回既有降级值（skip 语义不变）。

纪律：本文件触及的模块级全局量（messaging/service/digest/protection/resume/
state 的装配点）全部经 save-restore 管理，跑完全量套件不留污染。
"""
import asyncio
import contextlib
import io
import json
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from eabot import behavior as B  # noqa: E402
from eabot import messaging  # noqa: E402
from eabot import state as state_mod  # noqa: E402
from eabot.mr_review import digest as digest_mod  # noqa: E402
from eabot.mr_review import protection as protection_mod  # noqa: E402
from eabot.mr_review import resume as resume_mod  # noqa: E402
from eabot.mr_review import service as service_mod  # noqa: E402

L = "https://codehub-g.huawei.com/a/b/merge_requests/{}"

# 各模块装配点全局量名（save-restore 用）
_MESSAGING_GLOBALS = ("_RECORDS_DIR", "_CONTEXT_WINDOW", "_SEND_CHUNK_CHARS")
_SERVICE_GLOBALS = ("_RECORDS_DIR", "_LIVE")
_DIGEST_GLOBALS = ("_LIVE", "_BASE_DIR")
_PROTECTION_GLOBALS = ("_LIVE", "_BASE_DIR")
_RESUME_GLOBALS = ("_LIVE", "_BOT_DISPLAY_NAME", "_BEHAVIOR_FORMATS", "_CONFIG",
                   "_RECORDS_DIR", "_SELF_SENDER", "_GROUP_BEHAVIOR",
                   "_GROUP_BEHAVIORS")
_STATE_GLOBALS = ("STATE_FILE", "STATE")


def _save_restore(case, module, names):
    """save-restore 纪律：登记模块全局量并在用例结束后恢复。"""
    saved = {n: getattr(module, n) for n in names}
    case.addCleanup(lambda: [setattr(module, n, v) for n, v in saved.items()])


def _write_chat(records_dir: Path, rows):
    """写 chat.jsonl：rows 里 str 类型原样写（坏行），dict 序列化写。"""
    lines = [r if isinstance(r, str) else json.dumps(r, ensure_ascii=False)
             for r in rows]
    (records_dir / "chat.jsonl").write_text("\n".join(lines), encoding="utf-8")


def _capture(fn, *args, **kwargs):
    """运行 fn 并捕获 stdout，返回 (结果, 输出)。"""
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        out = fn(*args, **kwargs)
    return out, buf.getvalue()


async def _noop_coro():
    return None


class TestChatJsonlBadLineDegrade(unittest.TestCase):
    """chat.jsonl 坏行：跳过 + 一行 WARN + 其余记录不受影响。"""

    def setUp(self):
        _save_restore(self, messaging, _MESSAGING_GLOBALS)
        _save_restore(self, service_mod, _SERVICE_GLOBALS)
        _save_restore(self, state_mod, _STATE_GLOBALS)
        self._td = tempfile.TemporaryDirectory()
        self.addCleanup(self._td.cleanup)
        self.records = Path(self._td.name)
        # ts 取当前时间前 1 分钟（补检窗口默认 10 分钟内）
        ts = (datetime.now() - timedelta(minutes=1)
              ).strftime("%Y-%m-%d %H:%M:%S")
        self.rows = [
            "{ 不是 JSON 的坏行",
            {"ts": ts, "msgId": "1", "sender": "u1",
             "chatKey": "g:123", "content": f"修复了，再检一下 {L.format(1)}"},
        ]
        _write_chat(self.records, self.rows)

    def test_recent_context_skips_bad_line_and_logs(self):
        messaging._RECORDS_DIR = self.records
        messaging._CONTEXT_WINDOW = 50
        messaging._SEND_CHUNK_CHARS = 4000
        ctx, out = _capture(messaging.recent_context, 10, "g:123")
        self.assertIn("u1", ctx)                       # 好行仍命中
        self.assertIn("chat.jsonl 跳过 1 条无法解析的行", out)   # 一行 WARN
        self.assertNotIn("Traceback", out)               # 不向上抛

    def test_scan_chat_mrs_skips_bad_line_and_logs(self):
        got, out = _capture(
            B.scan_chat_mrs, self.records / "chat.jsonl", "123",
            datetime.now() - timedelta(minutes=10), "p_servicemanager")
        self.assertEqual([g[2] for g in got], ["1"])
        self.assertIn("chat.jsonl 跳过 1 条无法解析的行", out)

    def test_find_chat_msg_skips_bad_line_and_logs(self):
        got, out = _capture(
            B.find_chat_msg, self.records / "chat.jsonl", "123", "1")
        self.assertEqual(got["msgId"], "1")
        # 命中提前 return 也补 WARN（finally 出口覆盖）
        self.assertIn("chat.jsonl 跳过 1 条无法解析的行", out)

    def test_find_chat_msg_miss_bad_line_only_still_clean(self):
        # 无命中（只有坏行）→ None + WARN，不崩溃
        (self.records / "chat.jsonl").write_text("不是 JSON", encoding="utf-8")
        got, out = _capture(
            B.find_chat_msg, self.records / "chat.jsonl", "123", "404")
        self.assertIsNone(got)
        self.assertIn("chat.jsonl 跳过 1 条无法解析的行", out)

    def test_scan_replay_candidates_skips_bad_line_and_logs(self):
        got, out = _capture(
            B.scan_chat_replay_candidates,
            self.records / "chat.jsonl", "123",
            datetime.now() - timedelta(minutes=10), "p_servicemanager", {})
        self.assertEqual([c["mr_id"] for c in got], ["1"])
        self.assertIn("chat.jsonl 跳过 1 条无法解析的行", out)

    def test_resolve_mr_number_skips_bad_line_and_logs(self):
        service_mod._RECORDS_DIR = self.records
        state_mod.init(self.records / "state.json")
        res, out = _capture(service_mod._resolve_mr_number, "1", "123",
                            {"mr_reviews": {}})
        self.assertEqual(res[0][0][2], "1")               # 好行仍可定位
        self.assertEqual(res[1], "")
        self.assertIn("chat.jsonl 跳过 1 条无法解析的行", out)

    def test_resolve_mr_number_internal_error_logged_not_masked(self):
        # chat.jsonl 为目录 → 读抛 OSError → 一行 WARN + 降级"未找到"
        td2 = tempfile.TemporaryDirectory()
        self.addCleanup(td2.cleanup)
        bad_dir = Path(td2.name)
        (bad_dir / "chat.jsonl").mkdir()
        service_mod._RECORDS_DIR = bad_dir
        state_mod.init(bad_dir / "state.json")
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            res, err = service_mod._resolve_mr_number("1", "123",
                                                      {"mr_reviews": {}})
        self.assertEqual(res, [])
        self.assertIn("未找到", err)
        self.assertIn("MR 编号回查异常", buf.getvalue())

    def test_replay_scan_startup_skips_bad_line_and_logs(self):
        """resume._scan_local（闭包经 _replay_scan_on_startup 全流程驱动）。"""
        _save_restore(self, resume_mod, _RESUME_GLOBALS)
        resume_mod.init(live=lambda k, d=None: {
            "mr_replay_scan_minutes": 10, "mr_replay_max_per_scan": 3,
            "mr_resume_scan_history": False, "mr_resume_scan_groups": (),
            "group_ids": (),
        }.get(k, d), bot_display_name=lambda: "bot", behavior_formats={},
            config={}, records_dir=self.records, self_sender="p_servicemanager",
            group_behavior=lambda g: "mr_review",
            group_behaviors=lambda: {"123": "mr_review"})
        state_mod.init(self.records / "state.json")

        class _Bot:
            def __init__(self):
                self._resume_pending = []
                self._mr_tasks = {}
                self.started = []

            async def send_reply_with_quote(self, *a, **k):
                return True

            async def send_group_message(self, *a, **k):
                return True

            async def send_emoji_reply(self, *a, **k):
                return True

            async def _start_mr_review(self, sender, gid, url, repo, mid,
                                        msg_id, text, **k):
                self.started.append((repo, mid))

        bot = _Bot()
        buf = io.StringIO()
        with mock.patch.object(resume_mod.asyncio, "sleep",
                               new=lambda *_a, **_k: _noop_coro()):
            with contextlib.redirect_stdout(buf):
                asyncio.run(resume_mod._replay_scan_on_startup(bot))
        # 坏行不阻断：好行仍被补检（entry 无 → review → _start_mr_review）
        self.assertEqual(bot.started, [("a/b", "1")])
        self.assertIn("chat.jsonl 跳过 1 条无法解析的行", buf.getvalue())


class TestAuditWriteFailureDegrade(unittest.TestCase):
    """审计 jsonl 落盘失败：一行 WARN + 不向上抛（审计为旁路，不影响主流程）。"""

    def _base_dir_with_logs_as_file(self):
        _save_restore(self, digest_mod, _DIGEST_GLOBALS)
        _save_restore(self, protection_mod, _PROTECTION_GLOBALS)
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        base = Path(td.name)
        (base / "logs").write_text("占位文件使 mkdir 失败", encoding="utf-8")
        return base

    def test_progress_intent_audit_failure_logged(self):
        base = self._base_dir_with_logs_as_file()
        digest_mod._LIVE = lambda k, d=None: True
        digest_mod._BASE_DIR = base
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            digest_mod._audit_progress_intent("123", "u1", "进度",
                                              {"intent": "list"}, "hit")
        self.assertIn("审计落盘失败", buf.getvalue())
        self.assertIn("Error", buf.getvalue())  # 类型信息留痕

    def test_reply_judge_audit_failure_logged(self):
        base = self._base_dir_with_logs_as_file()
        protection_mod._LIVE = lambda k, d=None: True
        protection_mod._BASE_DIR = base
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            protection_mod._audit_reply_judge("a", "1", "d1",
                                             {"verdict": "NON_ISSUE"}, "close")
        self.assertIn("审计落盘失败", buf.getvalue())


class TestQueueExpiryNotifyFailureDegrade(unittest.TestCase):
    """排队超时通知发送失败：一行 WARN + 丢弃流程继续。"""

    def test_expiry_notify_failure_logged(self):
        _save_restore(self, service_mod, _SERVICE_GLOBALS)
        _save_restore(self, state_mod, _STATE_GLOBALS)
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        state_mod.init(Path(td.name) / "state.json")
        service_mod._LIVE = lambda k, d=None: {
            "mr_queue_ttl_sec": 1, "mr_review_max_concurrent": 1,
        }.get(k, d)

        class _Bot:
            def __init__(self):
                self._mr_queue = [{"key": "a#1", "group_id": "123",
                                    "msg_id": "m1",
                                    "mr_url": L.format(1),
                                    "enqueued_ts": time.time() - 9999}]
                self._mr_tasks = {}

            async def send_reply_with_quote(self, *a, **k):
                raise RuntimeError("WS 未连接")

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            asyncio.run(service_mod._drain_mr_queue(_Bot()))
        out = buf.getvalue()
        self.assertIn("排队超时通知发送失败", out)
        self.assertIn("RuntimeError", out)
        self.assertIn("排队超时丢弃", out)               # 丢弃流程继续


class TestLoadStateCorruptDegrade(unittest.TestCase):
    """state.json 解析失败：一行 ERROR + 按空状态启动 + 原文件保留。"""

    def test_corrupt_state_json_logged_and_default(self):
        _save_restore(self, state_mod, _STATE_GLOBALS)
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        f = Path(td.name) / "state.json"
        f.write_text("{ 损坏的 JSON", encoding="utf-8")
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            st = state_mod.init(f)
        self.assertEqual(st, {"last_msg_id": 0, "answered_ids": [],
                              "sessions": {}})
        self.assertIn("state.json 解析失败", buf.getvalue())
        self.assertIn("按空状态启动", buf.getvalue())
        # 原文件保留（人工恢复排查用），不被重写删除
        self.assertTrue(f.exists())
        self.assertIn("损坏", f.read_text(encoding="utf-8"))


class TestAgentCleanupFailureDegrade(unittest.TestCase):
    """agent_client serve 子进程清理失败：一行 WARN + _server 置 None。"""

    def test_close_server_only_failure_logged(self):
        import importlib.util
        name = "_agent_client_under_test"
        spec = importlib.util.spec_from_file_location(
            name, ROOT / "eabot" / "agent_client.py")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[name] = mod   # dataclass 解析需要模块已注册
        self.addCleanup(sys.modules.pop, name, None)
        spec.loader.exec_module(mod)

        class _Boom:
            def close(self):
                raise RuntimeError("serve 已死")

        agent = mod.SdkAgent.__new__(mod.SdkAgent)
        agent._server = _Boom()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            agent._close_server_only()
        self.assertIsNone(agent._server)
        self.assertIn("serve 子进程清理失败", buf.getvalue())
        self.assertIn("RuntimeError", buf.getvalue())


class TestReplayFallbackConfigSymmetry(unittest.TestCase):
    """T26（AC-04）：`mr_replay_on_startup` 代码兜底与 schema 默认对称（true）。

    T05 锚点（loader 有效默认 true）见 test_config_schema_cache.py；
    本断言防兜底不对称复发（schema 默认变更时此测试同步更新）。
    """

    def test_wsbot_fallback_matches_schema_default(self):
        src = (ROOT / "eabot" / "wsbot.py").read_text(encoding="utf-8")
        self.assertIn('_live("mr_replay_on_startup", True)', src)
        schema = json.loads(
            (ROOT / "eabot_config" / "config.schema.json")
            .read_text(encoding="utf-8"))
        props = schema.get("properties", schema)
        self.assertIs(props["mr_replay_on_startup"]["default"], True)


if __name__ == "__main__":
    unittest.main()

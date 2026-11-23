# -*- coding: utf-8 -*-
"""SDDP codecheck 阶段回归测试（R-01 / R-02，DD-002/DD-003 关联）。

R-01：handle_message 协作分支（带任务描述）引用了尚未赋值的局部变量
      loop —— 该分支位于意图路由段 `loop = asyncio.get_event_loop()`
      之前，UnboundLocalError 会被 _safe_handle 兜底成错误回执（带任务
      描述的 /teamwork 首条消息永远失败）。基线 earobot.py（L6394 引用、
      L6434 赋值）同款存量缺陷，T16-E5 原样迁移。
R-02：_resume_interrupted 的 4 处 _notify_resume(...)（async 函数）调用
      既无 await 也无 create_task —— 协程从未被调度，DD-003 设计的恢复
      双通道通知（群引用回复 + 私信触发人）从未真正发送，仅遗留
      "coroutine was never awaited"。基线 L5197/5201/5205/5209 同款
      存量缺陷，T07 原样迁移。
"""
import asyncio
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import earobot  # noqa: E402


class TestTeamworkWithTaskLoopBound(unittest.TestCase):
    """R-01：/teamwork <任务描述> 首条消息不再 UnboundLocalError。"""

    def test_teamwork_with_task_uses_running_loop(self):
        from eabot import wsbot as W

        async def drive():
            bot = object.__new__(earobot.WSBot)
            bot.ws = None
            bot.authenticated = False
            bot._loop = None
            bot._recent = {}
            bot._dedup_window = 5.0
            bot._public_rounds = {}
            bot._teamwork_sessions = {}
            bot._pending_log_analysis = {}
            bot.send_emoji_reply = mock.AsyncMock()
            bot.send_group_message = mock.AsyncMock()
            bot._save_teamwork_state = lambda: None
            # 私聊进度查询预筛（实例属性遮蔽类薄委托，防走真实权限配置）
            bot._mr_progress_allowed = lambda group_id="": ()
            # 任务描述避开 REPLAY_CMD_RE 关键词（补检/补跑），防止误入
            # 私聊管理员补检命令分支；_admin_acct 指到别处防 admin 短路
            parsed = {"sender": "l30026134", "groupId": "0",
                      "text": "/teamwork 帮我梳理协作模式流程", "msgId": "m-r01",
                      "quoted_content": ""}
            with mock.patch.object(W, "log_msg", lambda *a, **k: None), \
                 mock.patch.object(W, "strip_bot_mention", lambda t: t), \
                 mock.patch.object(W, "recent_context", lambda **k: ""), \
                 mock.patch.object(W, "match_command", lambda q: "teamwork"), \
                 mock.patch.object(W, "_pending_verdict", lambda q: ""), \
                 mock.patch.object(W, "_load_review_queue", lambda: []), \
                 mock.patch.object(W, "_admin_acct", lambda: "nobody"), \
                 mock.patch.object(W, "_agent_getter", lambda: None), \
                 mock.patch.object(W, "handle_teamwork",
                                   lambda *a: ("已处理", True, False)), \
                 mock.patch.object(W, "format_group_reply",
                                   lambda q, a, i: a), \
                 mock.patch.object(
                     W, "schedule_user",
                     mock.Mock(pending_owner=lambda ck: None)), \
                 mock.patch.object(
                     W, "watcher",
                     mock.Mock(pending_owner=lambda ck: None)):
                # 修复前：UnboundLocalError（local variable 'loop' referenced
                # before assignment）；修复后：正常走线程池执行并回群消息
                await bot.handle_message(parsed)
            return bot

        bot = asyncio.run(drive())
        # 进场提示 + 任务回答两条群消息都已发出（不再被异常兜底替代）
        self.assertGreaterEqual(bot.send_group_message.await_count, 2)


class TestResumeNotifyScheduled(unittest.TestCase):
    """R-02：恢复通知协程被真实调度（create_task），不再裸调用。"""

    @staticmethod
    def _fast_asyncio():
        async def _zero_sleep(_delay, *a, **k):
            return None
        return types.SimpleNamespace(create_task=asyncio.create_task,
                                     sleep=_zero_sleep)

    def test_notify_branch_schedules_notify(self):
        """mode=notify_only：_notify_resume 必须被调度执行（修复前 0 次调用）。"""
        from eabot.mr_review import resume as R
        notified = []

        async def fake_notify(bot, gid, msg_id, trigger, url, action, entry):
            notified.append(action)

        async def drive():
            bot = object.__new__(earobot.WSBot)
            bot._resume_pending = [{
                "key": "repoA/x#1", "group_id": "g:123", "receiver_id": "123",
                "msg_id": "m1", "trigger_by": "u1",
                "mr_url": "https://codehub-g.huawei.com/repoA/x/merge_requests/1"}]
            await R._resume_interrupted(bot)
            await asyncio.sleep(0)   # 让 create_task 派发的协程有机会执行
            await asyncio.sleep(0)

        with mock.patch.object(
                R, "_LIVE", lambda k, d=None:
                {"mr_review_resume_mode": "notify_only"}.get(k, d)), \
             mock.patch.object(R, "_notify_resume", fake_notify), \
             mock.patch.object(R, "asyncio", self._fast_asyncio()):
            asyncio.run(drive())
        self.assertEqual(notified, ["notify_only"])

    def test_requeue_branch_schedules_notify_and_enqueue(self):
        """mode=auto + 无 stage2：通知与重新入队都必须被调度。"""
        from eabot.mr_review import resume as R
        notified = []

        async def fake_notify(bot, gid, msg_id, trigger, url, action, entry):
            notified.append(action)

        async def drive():
            bot = object.__new__(earobot.WSBot)
            bot._resume_pending = [{
                "key": "repoA/x#2", "group_id": "g:123", "receiver_id": "123",
                "msg_id": "m2", "trigger_by": "u1",
                "mr_url": "https://codehub-g.huawei.com/repoA/x/merge_requests/2"}]
            bot._enqueue_mr = mock.AsyncMock()
            await R._resume_interrupted(bot)
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            return bot

        state_stub = types.SimpleNamespace(update=lambda key, fn: fn({}))

        with mock.patch.object(
                R, "_LIVE", lambda k, d=None:
                {"mr_review_resume_mode": "auto",
                 "mr_review_resume_max": 3}.get(k, d)), \
             mock.patch.object(R, "_notify_resume", fake_notify), \
             mock.patch.object(R, "_state", state_stub), \
             mock.patch.object(R, "asyncio", self._fast_asyncio()):
            bot = asyncio.run(drive())
        self.assertEqual(notified, ["requeue"])
        bot._enqueue_mr.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()

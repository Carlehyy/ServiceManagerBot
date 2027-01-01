# -*- coding: utf-8 -*-
"""WS 客户端域（T16-E5：WSBot 全量实现自 earobot.py 迁移，行为不变）。

涵盖：WS 连接/认证/消息泵（_on_raw_message）/去重窗口 5s/批量缓冲 3.0s
骨架，发送通道（send_action/send_group_message/send_reply_with_quote/
send_emoji_reply/download_file），MR 检视委托（_mr_* → mr_review 各域），
消息编排（handle_message）与监听检查（_check_watchers）。

依赖经 init 注入（earobot import 时装配）；live/state/agent 为闭包——
调用时读 earobot 当前值（mock.patch(earobot.STATE / earobot._live) 与
晚绑定 AGENT 语义不变；earobot.WSBot 为本模块 WSBot 的入口薄壳子类）。
"""
import asyncio
import json
import os
import re
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import websockets

from eabot import behavior as _behavior
from eabot import state as _state
from eabot.intent import handlers as _intent_handlers
from eabot.mr_review import digest as _mr_digest
from eabot.mr_review import protection as _mr_protection
from eabot.mr_review import resume as _mr_resume
from eabot.mr_review import service as _mr_service
from eabot.scheduler_tasks import run_watcher_action
from eabot.session import Scene
from eabot.access_control import (
    ALLOW, DENY_NO_PERM, DENY_NO_PERM_TEXT, DENY_SILENT, evaluate_inbound,
)
from eabot.conv_keys import is_private_chat, normalize_id, writable_conv_key
from eabot.reply_style import REPLY_QUOTE, reply_mode
from eabot import group_context as _group_context
from eabot.tool_audit import audit
from eabot.sender_filter import normalize_sender_id

# ── 注入依赖（earobot 经 init 装配；名字与调用点一致，方法体原位搬迁）──
_live = None                     # 闭包：调用时读 earobot._live（测试可 patch）
_state_getter = None             # 闭包：调用时读 earobot.STATE（测试可 patch）
_agent_getter = None             # 闭包：调用时读 earobot.AGENT（晚绑定）
CFG = {}
RECORDS_DIR = None
WS_URL = ""
WS_SECRET = ""
SELF_SENDER = ""
BOT_MENTION_NAMES = []
ENABLE_ROUTER = True
LOG_SESSION_TTL = 600
INTENT_HANDLERS = {}
_bot_display_name = None
_group_behavior = None
_group_ids = None
_admin_acct = None
_public_sender_max_rounds = None
_mr_review_group_ids = None
_split_message = None
strip_bot_mention = None
is_mentioned = None
parse_ws_message = None
parse_image_from_content = None
image_text_part = None
recent_context = None
log_msg = None
log_qa = None
format_group_reply = None
biz_check_integrity = None
biz_refresh_baseline = None
match_command = None
match_chitchat = None
classify_intent = None
handle_teamwork = None
answer_question = None
write_kb = None
apply_review_reply = None
_load_review_queue = None
_parse_review_reply = None
_pending_verdict = None
_schedule_receiver = None
chat_id_is_group = None
_is_large_log_zip = None
_unpack_result = None
skey = None
schedule_user = None
watcher = None


def init(*, live, state_getter, agent_getter, cfg, records_dir, ws_url,
         ws_secret, self_sender, bot_mention_names, bot_display_name,
         group_behavior, group_ids, admin_acct, public_sender_max_rounds,
         mr_review_group_ids, enable_router, log_session_ttl, split_message,
         strip_bot_mention_dep, is_mentioned_dep, parse_ws_message_dep,
         parse_image_from_content_dep, image_text_part_dep, recent_context_dep, log_msg_dep,
         log_qa_dep, format_group_reply_dep, biz_check_integrity_dep,
         biz_refresh_baseline_dep, match_command_dep, match_chitchat_dep,
         classify_intent_dep, intent_handlers_map, handle_teamwork_dep,
         answer_question_dep, write_kb_dep, apply_review_reply_dep, load_review_queue,
         parse_review_reply, pending_verdict, schedule_receiver,
         chat_id_is_group_dep, is_large_log_zip, unpack_result, skey_dep,
         schedule_user_mod, watcher_mod) -> None:
    """装配点：earobot import 时注入依赖（闭包调用时解析，保持可 patch）。"""
    global _live, _state_getter, _agent_getter, CFG, RECORDS_DIR, WS_URL, \
        WS_SECRET, SELF_SENDER, BOT_MENTION_NAMES, ENABLE_ROUTER, \
        LOG_SESSION_TTL, INTENT_HANDLERS, _bot_display_name, \
        _group_behavior, _group_ids, _admin_acct, \
        _public_sender_max_rounds, _mr_review_group_ids, _split_message, \
        strip_bot_mention, is_mentioned, parse_ws_message, \
        parse_image_from_content, image_text_part, recent_context, log_msg, \
        log_qa, format_group_reply, biz_check_integrity, \
        biz_refresh_baseline, match_command, match_chitchat, \
        classify_intent, handle_teamwork, answer_question, write_kb, \
        apply_review_reply, _load_review_queue, _parse_review_reply, \
        _pending_verdict, _schedule_receiver, chat_id_is_group, \
        _is_large_log_zip, _unpack_result, skey, schedule_user, watcher
    _live = live
    _state_getter = state_getter
    _agent_getter = agent_getter
    CFG = cfg
    RECORDS_DIR = records_dir
    WS_URL = ws_url
    WS_SECRET = ws_secret
    SELF_SENDER = self_sender
    BOT_MENTION_NAMES = bot_mention_names
    ENABLE_ROUTER = enable_router
    LOG_SESSION_TTL = log_session_ttl
    INTENT_HANDLERS = intent_handlers_map
    _bot_display_name = bot_display_name
    _group_behavior = group_behavior
    _group_ids = group_ids
    _admin_acct = admin_acct
    _public_sender_max_rounds = public_sender_max_rounds
    _mr_review_group_ids = mr_review_group_ids
    _split_message = split_message
    strip_bot_mention = strip_bot_mention_dep
    is_mentioned = is_mentioned_dep
    parse_ws_message = parse_ws_message_dep
    parse_image_from_content = parse_image_from_content_dep
    image_text_part = image_text_part_dep
    recent_context = recent_context_dep
    log_msg = log_msg_dep
    log_qa = log_qa_dep
    format_group_reply = format_group_reply_dep
    biz_check_integrity = biz_check_integrity_dep
    biz_refresh_baseline = biz_refresh_baseline_dep
    match_command = match_command_dep
    match_chitchat = match_chitchat_dep
    classify_intent = classify_intent_dep
    handle_teamwork = handle_teamwork_dep
    answer_question = answer_question_dep
    write_kb = write_kb_dep
    apply_review_reply = apply_review_reply_dep
    _load_review_queue = load_review_queue
    _parse_review_reply = parse_review_reply
    _pending_verdict = pending_verdict
    _schedule_receiver = schedule_receiver
    chat_id_is_group = chat_id_is_group_dep
    _is_large_log_zip = is_large_log_zip
    _unpack_result = unpack_result
    skey = skey_dep
    schedule_user = schedule_user_mod
    watcher = watcher_mod


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")



def _acl_decision(sender: str, group_id: str) -> str:
    """按消息来源判定：私聊名单 / 群名单 / 群内人员名单（L1 热加载）。"""
    return evaluate_inbound(
        is_private=is_private_chat(group_id),
        sender=sender,
        group_id=group_id,
        admin_acct=_admin_acct(),
        dm_whitelist=_live("dm_whitelist", ()),
        dm_blacklist=_live("dm_blacklist", ()),
        group_whitelist=_live("group_whitelist", ()),
        group_blacklist=_live("group_blacklist", ()),
        group_ids_legacy=_live("group_ids", ()),
        member_whitelist_map=_live("group_member_whitelist", {}) or {},
        member_blacklist_map=_live("group_member_blacklist", {}) or {},
    )


def _is_reset_command(question: str) -> bool:
    q = (question or "").strip()
    return q in ("新任务", "/新任务") or q.startswith("/新任务") or q.startswith("/会话重置")


def _is_cancel_command(question: str) -> bool:
    q = (question or "").strip()
    return q in ("取消任务", "/取消", "/cancel") or q.startswith("/取消") or q.startswith("/cancel")



def _prompt_context(chat_key: str, sender: str, quoted: str = "", *, run_id: str = "") -> str:
    """个人可写上下文 + 当前群只读近况（仅供参考）。不把群缓冲写入 transcript。"""
    personal = recent_context(chat_key=chat_key)
    parts: list[str] = []
    try:
        buf = _group_context.get_buffer()
        ok, group_text = buf.get_for_conv(chat_key, sender, run_id=run_id)
        if ok and group_text:
            parts.append(buf.instruction_header(sender))
            parts.append(group_text)
    except Exception as e:
        print(f"[{now()}] [群上下文] 读取失败: {e}")
    if quoted:
        parts.append(f"【用户引用的消息】\n{quoted}\n【用户引用的消息结束】")
    if personal:
        parts.append(personal)
    return "\n\n".join(p for p in parts if p)

class WSBot:
    def __init__(self):
        self.ws = None
        self.authenticated = False
        self.running = False
        # 消息去重：5秒内相同 sender+text 只处理一次
        self._recent = {}  # key -> timestamp
        self._dedup_window = 5.0
        # bot↔bot 防死循环：p_ 开头的公共账号（本 bot 除外）在同一 chat 连续触发回复的轮次计数，
        # 超过 PUBLIC_SENDER_MAX_ROUNDS 拒绝应答；任何真人（非 p_ 账号）发言即清零。
        self._public_rounds: dict[str, int] = {}  # chat_key → 连续公共账号回复轮次
        # 同一可写会话串行排队；不同会话键（不同人/不同场所）可并行。
        self._conv_locks: dict[str, asyncio.Lock] = {}
        self._conv_last_active: dict[str, float] = {}
        self._runs: dict[str, dict] = {}  # conv_key -> {run_id, requester_id, task}
        # 消息聚合：按 sender 攒 1 秒内的消息，避免文本+图片被拆成两次回答
        self._msg_buffers: dict[str, list[dict]] = {}
        self._msg_timers: dict[str, asyncio.TimerHandle] = {}
        self._batch_debounce = 3.0
        # WS action 请求/响应关联：req_id → (action, Future)，避免单例 future 并发错位
        self._pending_actions: dict[str, tuple[str, asyncio.Future]] = {}
        # 日志分析：用户先发 /日志分析 文本，后发文件，间隔可能很长
        # pending_log_analysis: {sender: {"question": str, "ts": float}}
        self._pending_log_analysis: dict[str, dict] = {}
        # 日志分析会话由 agent 层按 "log:<chat_key>" 统一管理（AGENT.has_session /
    # drop_session / session_age），这里不再单独维护内存字典。
# 自动修复：后台子进程句柄（单实例互斥）+ 主事件循环引用（供工作线程回群消息）
        self._autofix_proc = None
        self._loop = None
        # 协作模式：/teamwork 进入，独立 session，/teamwork 再按退出
        # _teamwork_sessions: {chat_key: {"session_id": str, "ts": float, "task": str}}
        self._teamwork_sessions: dict[str, dict] = {}
        self._load_teamwork_state()
        # 十六章：MR 检视任务表（内存 + STATE["mr_reviews"] 持久化）
        # {dedup_key: {"status", "finished_ts", ...}}；进行中/窗口内去重
        self._mr_tasks: dict[str, dict] = {}
        self._mr_running = 0  # 兼容保留（实际并发计数以 _mr_tasks 为准）
        # 二十三章：检视排队（内存 FIFO + state["mr_queue"] 持久化）
        self._mr_queue: list[dict] = list(_state_getter().get("mr_queue") or [])
        # 二十四章：检视专属线程池（隔离长阻塞调用，防挤占答疑默认池）
        from concurrent.futures import ThreadPoolExecutor
        # 每个检视任务可能同时占用 agent 调用 + skill 脚本两类线程，
        # 池大小取并发上限的 2 倍，避免自身排队
        self._mr_executor = ThreadPoolExecutor(
            max_workers=max(4, int(CFG.get("mr_review_max_concurrent", 5)) * 2),
            thread_name_prefix="mr-review")
        # 三十四章：重启孤儿清理——上次运行中中断的检视标记为 interrupted，
        # 并收集待恢复清单（实际恢复延迟到 WS 认证成功后，见 _resume_interrupted）
        # （T07 迁移：收集逻辑在 eabot/mr_review/resume.py，行为不变）
        self._resume_pending: list[dict] = _mr_resume.collect_resume_pending()
        # 二十四章：日志备份轮转——仅保留最近 5 个 *.bak-*（防无限增长）
        try:
            _baks = sorted((RECORDS_DIR.parent / "logs").glob("*.bak-*"),
                           key=lambda p: p.stat().st_mtime, reverse=True)
            for _p in _baks[5:]:
                _p.unlink(missing_ok=True)
            if len(_baks) > 5:
                print(f"[{now()}] [日志] 清理旧备份: 删除 {len(_baks) - 5} 个，保留 5 个")
        except Exception as _e:
            print(f"[{now()}] [日志] 备份清理失败: {type(_e).__name__}: {_e}")
        # 十九章：进度查询上下文（清单追问复用最近一次查询的时间范围）
        # {group_id: {"ts": float, "start_dt": datetime, "label": str}}
        self._mr_progress_ctx: dict[str, dict] = {}

    def _load_teamwork_state(self):
        """从 STATE["teamwork"] 恢复协作模式状态。"""
        self._teamwork_sessions = dict(_state_getter().get("teamwork", {}))

    def _save_teamwork_state(self):
        """把协作模式状态写回 STATE["teamwork"]。

        该方法会被工作线程（handler）和事件循环线程同时调用，
        字典替换必须在锁内（T17 起经 _state.update 受控串行化），
        否则两个快照会互相覆盖。
        """
        _state.update("teamwork", lambda cur: dict(self._teamwork_sessions))

    def is_teamwork_active(self, chat_key: str) -> bool:
        """检查该 chat_key 是否处于协作模式。

        只要内存态或持久化里任一有会话就算活跃：首次 ask 失败时
        内存的 session_id 可能还没来得及写入，但会话已经建出来了。
        """
        info = self._teamwork_sessions.get(chat_key)
        if info and info.get("session_id"):
            return True
        return bool(_agent_getter() and _agent_getter().has_session(f"teamwork:{chat_key}"))

    def _is_duplicate(self, sender: str, text: str) -> bool:
        key = f"{sender}:{text[:100]}"
        t = time.time()
        # 清理过期
        self._recent = {k: v for k, v in self._recent.items() if t - v < self._dedup_window}
        if key in self._recent:
            return True
        self._recent[key] = t
        return False

    async def send_action(self, action: str, params: dict) -> dict | None:
        """通过 WS 发送 action（发消息/下载文件等），返回响应或 None。"""
        if not self.ws or not self.authenticated:
            print(f"[{now()}] WS 未连接/未认证，跳过 action={action}")
            return None
        msg = {"type": "action", "action": action, "params": params}
        try:
            await self.ws.send(json.dumps(msg, ensure_ascii=False))
            return None  # 响应异步到达，不在这里等
        except Exception as e:
            print(f"[{now()}] WS send_action 失败: {e}")
            return None

    async def send_group_message(self, text: str, group_id: str) -> bool:
        """发消息到群/个人。

        企业消息单条消息过长会被截断（实测 4800+ 字符只剩第一行），
        因此超过 SEND_CHUNK_CHARS 时按行切片分多条发送。
        """
        chunks = _split_message(text)
        print(f"[{now()}] 发群消息: receiver={group_id} "
              f"{len(text)}字符/{len(chunks)}片 text={text[:60]}...")
        for i, chunk in enumerate(chunks, 1):
            part = chunk
            if len(chunks) > 1:
                part = f"({i}/{len(chunks)})\n{chunk}"
            await self.send_action(
                "im_send_text_message_to_single", {"account": group_id, "text": part})
            if i < len(chunks):
                await asyncio.sleep(0.4)  # 分片间稍作间隔，避免乱序/限流
        return True

    async def send_reply_with_quote(self, receiver_id: str, msg_id: str, text: str,
                                    at_account: str = "") -> None:
        """带引用发送回复（im_send_combine_forward_message_reply）。
        没有 msgId 时退化为普通消息。"""
        if not msg_id:
            await self.send_group_message(text, receiver_id)
            return
        print(f"[{now()}] 发引用回复: receiver={receiver_id} msgId={msg_id} text={text[:60]}...")
        await self.send_action("im_send_combine_forward_message_reply", {
            "receiverId": receiver_id,
            "msgId": msg_id,
            "replyContent": text,
        })

    async def send_user_reply(self, is_private: bool, receiver_id: str, msg_id: str,
                              text: str, at_account: str = "") -> None:
        """群聊引用原消息（标明在回谁）；私聊直接回复、不引用。"""
        if reply_mode(is_private) == REPLY_QUOTE:
            await self.send_reply_with_quote(receiver_id, msg_id, text, at_account)
        else:
            await self.send_group_message(text, receiver_id)
        if (not is_private) and receiver_id:
            try:
                _group_context.get_buffer().append(
                    receiver_id, SELF_SENDER, _bot_display_name(), text)
            except Exception as e:
                print(f"[{now()}] [群上下文] 写入机器人回复失败: {e}")

    def _lock_for(self, conv_key: str) -> asyncio.Lock:
        lock = self._conv_locks.get(conv_key)
        if lock is None:
            lock = asyncio.Lock()
            self._conv_locks[conv_key] = lock
        return lock

    def _maybe_idle_reset(self, conv_key: str) -> None:
        idle = int(_live("session_idle_sec", 1800) or 1800)
        last = self._conv_last_active.get(conv_key, 0)
        now_ts = time.time()
        if last and idle > 0 and (now_ts - last) > idle:
            print(f"[{now()}] 会话空闲超时，重置: {conv_key} idle={int(now_ts-last)}s")
            agent = _agent_getter() if _agent_getter else None
            if agent:
                try:
                    agent.drop_session(conv_key)
                except Exception:
                    pass
        self._conv_last_active[conv_key] = now_ts

    async def _cancel_run(self, conv_key: str, requester: str, arg: str = "") -> str:
        admin = normalize_id(requester) == normalize_id(_admin_acct())
        target_key = (arg or "").strip() or conv_key
        # 管理员可用 run_id 或 conv_key 取消任意任务
        info = self._runs.get(target_key)
        if info is None and admin:
            for k, v in list(self._runs.items()):
                if v.get("run_id") == target_key or k == target_key:
                    info, target_key = v, k
                    break
        if not info:
            return "没有正在进行的任务可以取消。"
        owner = normalize_id(info.get("requester_id"))
        if not admin and owner != normalize_id(requester):
            return "只能取消自己的任务。"
        task = info.get("task")
        if task is not None and not task.done():
            task.cancel()
        self._runs.pop(target_key, None)
        return f"已取消任务 {info.get('run_id') or target_key}。"

    async def send_emoji_reply(self, receiver_id: str, msg_id: str, emoji_id: str = "\u2060[收到]") -> None:
        """给某条消息回复表情（im_add_emoji_reply），表示已收到。失败不阻塞主流程。"""
        if not msg_id:
            return
        _name = emoji_id.strip("\u2060").strip("[]") or "?"
        print(f"[{now()}] 发[{_name}]表情: receiver={receiver_id} msgId={msg_id}")
        await self.send_action("im_add_emoji_reply", {
            "receiverId": receiver_id,
            "msgId": msg_id,
            "emojiId": emoji_id,
        })

    # ── 十六章：MR 检视行为（mr_review 模式；设计 docs/architecture/design_behavior-module.md）──

    def _mr_state(self) -> dict:
        """MR 任务状态表（STATE["mr_reviews"] 持久化表，启动时按需创建）。

        （T15 迁移：实现在 eabot/mr_review/service.py，行为不变；state 经
        薄委托调用时传入——保持 mock.patch(earobot.STATE) 兼容。）
        """
        return _mr_service._mr_state(_state_getter())

    def _mr_entry(self, key: str) -> dict:
        """MR 任务条目：内存优先，STATE 兜底（重启后窗口去重仍有效）。

        （T15 迁移：实现在 eabot/mr_review/service.py，行为不变。）
        """
        return _mr_service._mr_entry(self, key, _state_getter())

    def _mr_skip_reason(self, key: str) -> str:
        """（T15 迁移：实现在 eabot/mr_review/service.py，行为不变；
        state/live 经薄委托调用时传入——保持 mock.patch 兼容。）"""
        return _mr_service._mr_skip_reason(self, key, _state_getter(), _live)

    @staticmethod
    def _build_mr_risks_file(coord_dir: Path):
        """从 analysis_stage2.json 合并三组风险生成 mr_risks.json（Discussion 入参）。

        （T15 迁移：实现在 eabot/mr_review/service.py，行为/日志文案不变。）
        """
        return _mr_service._build_mr_risks_file(coord_dir)

    async def _execute_mr_output(self, task, coord: Path) -> dict:
        """两阶段提交的阶段 2：bot 统一执行检视产出（Note/Discussion/通知）。

        （T08 迁移：实现在 eabot/mr_review/service.py——产出事务/_step 重试/
        幂等跳过行为与[MR检视]/[复检覆盖]日志文案不变。）
        """
        return await _mr_service._execute_mr_output(self, task, coord)

    def _mr_progress_allowed(self, group_id: str = "") -> tuple:
        """十九章：进度查询权限白名单（小写）。按群配置优先，未配置回退全局。

        （T15 迁移：实现在 eabot/mr_review/digest.py，行为不变；
        live 经薄委托调用时传入。）
        """
        return _mr_digest._mr_progress_allowed(group_id, _live)

    def _mr_progress_target_groups(self, sender: str) -> list:
        """三十七章：私聊进度查询的目标群。

        优先：mr_progress_allowed_by_group 中该 sender 有权限的 MR 群；
        无专属配置时回退全部 MR 检视群（全局白名单管理员视角）。
        （T15 迁移：实现在 eabot/mr_review/digest.py，聚合口径不变；
        live/mr_review_group_ids 经薄委托调用时传入。）
        """
        return _mr_digest._mr_progress_target_groups(
            sender, _live, _mr_review_group_ids)

    @staticmethod
    def _query_mr_remote(repo: str, mr_id: str) -> dict:
        """十九章：查 MR 的 state + unresolved_discussions_count + title（失败返回 {}）。

        （T15 迁移：实现在 eabot/mr_review/digest.py，行为/日志文案不变。）
        """
        return _mr_digest._query_mr_remote(repo, mr_id)

    @staticmethod
    def _count_mr_issues(repo: str, mr_id: str) -> dict:
        """十九章：统计某 MR 的 issue（行级 Discussion，individual_note=False）。

        （T15 迁移：实现在 eabot/mr_review/digest.py，行为/日志文案不变。）
        """
        return _mr_digest._count_mr_issues(repo, mr_id)

    @staticmethod
    def _check_mr_access(repo: str, mr_id: str) -> str:
        """二十章补漏：检视前预检 MR 读权限。

        （T15 迁移：实现在 eabot/mr_review/service.py，行为/日志文案不变。）
        """
        return _mr_service._check_mr_access(repo, mr_id)

    @staticmethod
    def _fetch_discussions(repo: str, mr_id: str) -> list:
        """二十六章：用 CodeHub API 拉取**全部** discussions（含所有页）。

        （T15 迁移：实现在 eabot/mr_review/protection.py，行为/日志文案不变。）
        """
        return _mr_protection._fetch_discussions(repo, mr_id)

    @staticmethod
    def _discussion_note(r: dict) -> dict:
        """（T15 迁移：实现在 eabot/mr_review/protection.py，行为不变。）"""
        return _mr_protection._discussion_note(r)

    @staticmethod
    def _note_resolved(note: dict) -> bool:
        """（T15 迁移：实现在 eabot/mr_review/protection.py，行为不变。）"""
        return _mr_protection._note_resolved(note)

    @staticmethod
    def _fetch_open_issues(repo: str, mr_id: str) -> list:
        """二十一章：拉取该 MR 未关闭的行级 issue（仅 bot 自己创建的）。

        （T15 迁移：实现在 eabot/mr_review/protection.py，行为/日志文案不变。）
        """
        return _mr_protection._fetch_open_issues(repo, mr_id)

    @staticmethod
    def _fetch_mr_author(repo: str, mr_id: str) -> str:
        """二十七章：取 MR 作者工号（username）。失败返回空串（不做回复判定）。

        （T15 迁移：实现在 eabot/mr_review/protection.py，行为/日志文案不变。）
        """
        return _mr_protection._fetch_mr_author(repo, mr_id)

    def _judge_replies_llm(self, repo: str, mr_id: str, mr_url: str,
                           open_issues: list, mr_author: str):
        """二十七章：独立 LLM 判定 MR 作者回复语义。

        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        return _mr_protection._judge_replies_llm(
            self, repo, mr_id, mr_url, open_issues, mr_author)

    @staticmethod
    def _audit_reply_judge(repo: str, mr_id: str, discussion_id: str,
                           verdict: dict, action: str) -> None:
        """二十七章：回复判定审计日志（便于复核误关闭）。

        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        _mr_protection._audit_reply_judge(repo, mr_id, discussion_id,
                                          verdict, action)

    def _apply_reply_verdicts(self, repo: str, mr_id: str, verdicts: dict,
                              open_issues: list, mr_author: str) -> dict:
        """二十七/三十章：按 LLM 判定关闭 NON_ISSUE（仅限 MR 作者回复）。

        三十章：只有 auto_close_levels 内的级别允许关闭；high/medium_func/fail/
        unknown 保留（需代码证据或 committer/管理员手动 resolve）。
        （T09 迁移：实现在 eabot/mr_review/protection.py，
        PROTECTED_RISK_LEVELS 四级口径不变。）
        """
        return _mr_protection._apply_reply_verdicts(
            self, repo, mr_id, verdicts, open_issues, mr_author, live=_live)

    @staticmethod
    def _resolve_issue(repo: str, mr_id: str, discussion_id: str) -> bool:
        """二十一章：resolve 一条 Discussion（关闭 issue）。失败重试 1 次。

        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        return _mr_protection._resolve_issue(repo, mr_id, discussion_id)

    def _auto_resolve_issues(self, repo: str, mr_id: str, reply: str,
                             open_issues: list, keyword_fallback: bool = True,
                             mr_author: str = "") -> dict:
        """二十一章：按 agent 的 ISSUE 判定关闭「已解决 / 不成立」的意见。

        返回 {"resolved": [(id, 位置)], "kept": N, "failed": N, "parsed": N}。
        只处理注入清单内的 id（防编造）；失败不影响检视主流程。

        二十七章：keyword_fallback=False 表示 LLM 回复判定已成功——
        关键词兜底不再覆盖 LLM 结论（避免「这不是问题吗？」被误关）；
        且兜底只认 MR 作者回复（mr_author 为空则不做兜底）。

        三十章/三十一章：关键词兜底同受 mr_reply_judge_auto_close_levels
        白名单约束（与 _apply_reply_verdicts 一致）——high/medium_func/fail/
        unknown 不允许仅凭作者回复关闭，需代码证据或 committer 手动 resolve。
        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        return _mr_protection._auto_resolve_issues(
            self, repo, mr_id, reply, open_issues,
            keyword_fallback=keyword_fallback, mr_author=mr_author, live=_live)

    @staticmethod
    def _delete_old_recheck_notes(repo: str, mr_id: str, state_entry: dict) -> dict:
        """二十二章：删除旧复检 Note（保留首检 Note）。

        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        return _mr_protection._delete_old_recheck_notes(repo, mr_id, state_entry)

    @staticmethod
    def _read_repo_line(repo: str, file_path: str, line) -> str:
        """从本地 clone 读取指定文件第 line 行（用于行号漂移时的内容比对）。

        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        return _mr_protection._read_repo_line(repo, file_path, line)

    @staticmethod
    def _fetch_closed_issue_positions(repo: str, mr_id: str) -> list:
        """二十六章：拉取**已关闭**（resolved=True）的 bot 意见位置。

        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        return _mr_protection._fetch_closed_issue_positions(
            repo, mr_id, fetch_discussions=WSBot._fetch_discussions)

    @staticmethod
    def _close_duplicate_positions(repo: str, mr_id: str) -> int:
        """二十六章兜底：复检提交后，若新意见与「已关闭位置」重复（同文件同行），
        直接关闭——初检已确认过（作者回复/已解决），重复确认体验很差。

        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        return _mr_protection._close_duplicate_positions(
            repo, mr_id, fetch_discussions=WSBot._fetch_discussions)

    def _filter_closed_risks(self, repo: str, mr_id: str, risks_path: Path):
        """二十六章：复检时剔除「已关闭位置」的重复风险。

        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        return _mr_protection._filter_closed_risks(self, repo, mr_id, risks_path)

    def _build_filtered_history(self, repo: str, risks_path: Path,
                                closed_positions):
        """二十六章：过滤「已关闭位置」后重建历史摘要。

        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        return _mr_protection._build_filtered_history(
            self, repo, risks_path, closed_positions)

    @staticmethod
    def _latest_recheck_note_ids(repo: str, mr_id: str, seq: int) -> list:
        """二十二章：查询本轮复检 Note 的 note_id（发布成功后记录到 state）。

        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        return _mr_protection._latest_recheck_note_ids(repo, mr_id, seq)

    def _archive_bad_smells_from_risks(self, risks_file, repo: str,
                                       mr_id: str) -> int:
        """三十一章（首检）：mr_risks.json 中 high/medium_func 归档坏味道案例。

        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        return _mr_protection._archive_bad_smells_from_risks(
            self, risks_file, repo, mr_id)

    def _archive_bad_smell_cases(self, repo: str, mr_id: str,
                                 open_issues: list, mr_author: str) -> int:
        """三十一章（复检）：high/medium_func 意见归档（含作者最新回复）。

        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        return _mr_protection._archive_bad_smell_cases(
            self, repo, mr_id, open_issues, mr_author)

    def _record_ignore_reason(self, repo: str, mr_id: str, issue: dict,
                              reason: str = "") -> None:
        """二十二章 + 三十一章：结构化误报条目写入团队助手 MR 知识库。

        （T09 迁移：实现在 eabot/mr_review/protection.py，行为不变。）
        """
        _mr_protection._record_ignore_reason(self, repo, mr_id, issue,
                                              reason=reason)

    async def _build_mr_stats_line(self, group_id: str, start_dt, label: str) -> str:
        """统计行：检视了多少 MR / 提了多少 issue（CodeHub 实时统计）。

        （T10 迁移：实现在 eabot/mr_review/digest.py，行为不变。）
        """
        return await _mr_digest._build_mr_stats_line(self, group_id,
                                                     start_dt, label)

    @staticmethod
    def _progress_header_parts(counts: dict) -> str:
        """二十八/二十九章：统计头只列非零分类（零值不占篇幅）。

        （T10 迁移：实现在 eabot/mr_review/digest.py，行为不变。）
        """
        return _mr_digest._progress_header_parts(counts)

    @staticmethod
    def _compact_progress_reason(cat: str, reason: str) -> str:
        """进度清单条目的简短状态（与段标题不重复）。

        （T10 迁移：实现在 eabot/mr_review/digest.py，行为不变。）
        """
        return _mr_digest._compact_progress_reason(cat, reason)

    async def _build_mr_progress_list(self, group_id: str, start_dt, label: str,
                                      sections: set) -> str:
        """进度清单：扫描 chat.jsonl + 逐 MR 分类，按 sections 展示明细段。

        （T10 迁移：实现在 eabot/mr_review/digest.py，行为不变。）
        """
        return await _mr_digest._build_mr_progress_list(
            self, group_id, start_dt, label, sections)

    @staticmethod
    def _audit_progress_intent(group_id: str, sender: str, text: str,
                               decision: dict, action: str,
                               fallback: bool = False) -> None:
        """二十九章：进度意图判定审计（便于复核误判）。

        （T10 迁移：实现在 eabot/mr_review/digest.py，行为不变。）
        """
        _mr_digest._audit_progress_intent(
            group_id, sender, text, decision, action, fallback=fallback)

    def _judge_progress_intent(self, group_id: str, text: str, ctx: dict):
        """二十九章：LLM 判定进度查询意图。返回 (decision|None, ok)。

        （T10 迁移：实现在 eabot/mr_review/digest.py——_agent_getter() 句柄经装配
        晚绑定读取，行为不变。）
        """
        return _mr_digest._judge_progress_intent(group_id, text, ctx)

    async def _handle_mr_progress(self, sender: str, group_id: str, text: str,
                                  msg_id: str) -> bool:
        """十九章 + 二十九章：MR 检视进度查询（仅 MR 专用群 + 白名单用户）。

        （T10 迁移：实现在 eabot/mr_review/digest.py——意图判定/权限拒绝/
        私聊聚合口径不变。）
        """
        return await _mr_digest._handle_mr_progress(
            self, sender, group_id, text, msg_id)

    def _mr_repo_busy(self, repo: str) -> bool:
        """同 repo 互斥判定（K6）：同 repo 的 MR 共享 clone 工作目录，
        并行会互相 checkout 串改——同 repo 同时只允许 1 个检视。

        （T15 迁移：实现在 eabot/mr_review/service.py，语义不变。）"""
        return _mr_service._mr_repo_busy(self, repo)

    # ── 二十三章：检视排队（T08 迁移：实现在 eabot/mr_review/service.py，
    #    行为/[MR队列] 日志文案不变）────────────────────────────────
    def _mr_queue_save(self) -> None:
        """把内存队列持久化到 state（重启恢复用）。失败不影响主流程。"""
        _mr_service._mr_queue_save(self)

    def _mr_queue_expire(self) -> list:
        """移除排队超时项，返回被移除的项（供群内提示）。"""
        return _mr_service._mr_queue_expire(self)

    def _mr_queue_position(self, key: str) -> int:
        """key 在队列中的 1-based 位置；不在队列返回 0。"""
        return _mr_service._mr_queue_position(self, key)

    async def _enqueue_mr(self, sender: str, group_id: str, mr_url: str,
                          repo: str, mr_id: str, msg_id: str, text: str,
                          force_recheck: bool, reason: str) -> dict:
        """入队（同 repo 忙 / 并发满）。返回与 _start_mr_review 一致的 dict。"""
        return await _mr_service._enqueue_mr(
            self, sender, group_id, mr_url, repo, mr_id, msg_id, text,
            force_recheck, reason)

    async def _drain_mr_queue(self) -> None:
        """调度队列：清理超时 → 并发有空位且同 repo 空闲时逐个启动。"""
        await _mr_service._drain_mr_queue(self)

    def _mr_queue_status_text(self) -> str:
        """二十三章：队列状态清单（检视中 + 排队中）。"""
        return _mr_service._mr_queue_status_text(self)

    @staticmethod
    def _resolve_mr_number(num: str, group_id: str = ""):
        """按 MR 编号定位（state 优先，同群优先；其次 chat.jsonl 链接）。

        返回 (target_links, error)；target_links = [(url, repo, mid)]。
        （T08 迁移：实现在 eabot/mr_review/service.py，行为不变。）
        """
        return _mr_service._resolve_mr_number(num, group_id, state=_state_getter())

    async def _handle_mr_replay_cmd(self, sender: str, group_id: str, text: str,
                                    msg_id: str, quoted: str = "",
                                    reply_to: str = "") -> bool:
        """二十章：管理员补检命令（存量消息补触发）。

        （T07 迁移：实现在 eabot/mr_review/resume.py，签名/行为/日志文案不变。）
        """
        return await _mr_resume._handle_mr_replay_cmd(
            self, sender, group_id, text, msg_id, quoted=quoted,
            reply_to=reply_to)

    async def _resume_mr_queue(self) -> None:
        """二十三章：重启恢复——延迟后继续调度持久化的队列（过滤过期项）。

        （T07 迁移：实现在 eabot/mr_review/resume.py，行为/日志文案不变。）
        """
        await _mr_resume._resume_mr_queue(self)

    async def _resume_interrupted(self) -> None:
        """三十四章：恢复重启时中断的检视（__init__ 已收集 self._resume_pending）。

        （T07 迁移：实现在 eabot/mr_review/resume.py，
        分流/上限/双通道通知行为与[恢复]日志文案不变。）
        """
        await _mr_resume._resume_interrupted(self)

    async def _resume_output(self, entry: dict) -> None:
        """三十四章：agent 分析已完成（stage2 存在）的中断任务——只重跑产出阶段。

        （T07 迁移：实现在 eabot/mr_review/resume.py，
        幂等产出事务与收尾行为不变。）
        """
        await _mr_resume._resume_output(self, entry)

    async def _replay_scan_on_startup(self) -> None:
        """三十五章：重启后补检扫描（窗口内全部 MR 链接 × state 四类异常判定）。

        （T07 迁移：实现在 eabot/mr_review/resume.py——数据源①本地 chat.jsonl
        + ②可选网关历史消息（mr_resume_scan_history）、四类 state 判定、
        单轮上限/引用回执/幂等截断 100/静默降级全部不变。）
        """
        await _mr_resume._replay_scan_on_startup(self)

    async def _handle_mr_link(self, sender: str, group_id: str, text: str,
                              msg_id: str, quoted: str = "",
                              mentioned: bool = False) -> bool:
        """mr_review 模式：识别 MR 链接并触发检视。返回 True 表示消息已被消费。

        （T08 迁移：实现在 eabot/mr_review/service.py——多链接逐条判定/
        引用多链接提取回归面保留，[MR检视] 日志文案不变。）
        """
        return await _mr_service._handle_mr_link(
            self, sender, group_id, text, msg_id, quoted=quoted,
            mentioned=mentioned)

    async def _start_mr_review(self, sender: str, group_id: str, mr_url: str,
                               repo: str, mr_id: str, msg_id: str, text: str,
                               force_recheck: bool = False,
                               send_emoji: bool = True) -> dict:
        """单个 MR 的受理判定与启动（多链接复用）。

        返回 {"consumed": bool, "emoji": bool}——consumed=消息已被本 MR 消费
        （跳过/提示也算），emoji=已对原消息回过「收到」表情。
        （T08 迁移：实现在 eabot/mr_review/service.py，
        force_recheck/send_emoji 语义不变。）
        """
        return await _mr_service._start_mr_review(
            self, sender, group_id, mr_url, repo, mr_id, msg_id, text,
            force_recheck=force_recheck, send_emoji=send_emoji)

    async def _run_mr_review(self, task: "_behavior.MRReviewTask") -> None:
        """执行一次检视（异步，不阻塞消息泵）：full→skill 产物读取；quick→RISK 解析。

        （T08 迁移：实现在 eabot/mr_review/service.py——结论→表情→概要→状态
        落盘、任何异常按 fail 处理的行为不变。）
        """
        await _mr_service._run_mr_review(self, task)

    async def download_file(self, um_url: str, access_code: str, filename: str) -> str:
        """通过 WS action 下载文件到本地，返回本地路径。"""
        print(f"[{now()}] 下载文件: {filename} url={um_url} code={access_code}")
        # im_download_file 返回 {result: "本地路径"}
        # WS action 的响应异步到达，用请求 id 关联 future，避免并发/超时错位
        req_id = uuid.uuid4().hex
        fut = asyncio.get_event_loop().create_future()
        self._pending_actions[req_id] = ("im_download_file", fut)
        await self.send_action("im_download_file", {
            "umUrl": um_url,
            "umPlainAccessCode": access_code,
            "fileName": filename,
            "_reqId": req_id,
        })
        try:
            result = await asyncio.wait_for(fut, timeout=60)
            print(f"[{now()}] 下载响应: {str(result)[:300]}")
            local_path = result.get("result", "") if isinstance(result, dict) else ""
            if local_path:
                # 消息网关先返回路径再异步写盘：等文件出现且非空。
                # 写盘可能分块、带停顿，无法靠"大小稳定"判完成，
                # 完整性由下游 _extract_zip 的多次重试兜底（qa 路径 codeagent 晚读也天然避让）。
                for _ in range(150):  # 最多等 15s
                    try:
                        if os.path.exists(local_path) and os.path.getsize(local_path) > 0:
                            break
                    except OSError:
                        pass
                    time.sleep(0.1)
            return local_path
        except asyncio.TimeoutError:
            print(f"[{now()}] 下载文件超时（60s 内未收到消息网关响应）")
            return ""
        finally:
            self._pending_actions.pop(req_id, None)

    async def handle_message(self, parsed: dict):
        """处理一条收到的群消息。"""
        sender = parsed["sender"]
        group_id = parsed["groupId"]
        text = parsed["text"]
        msg_id = parsed["msgId"]

        is_private = is_private_chat(group_id)
        display_name = parsed.get("senderName") or sender
        # 可写会话：一人一场所。群=group_{群}_{人}，私聊=dm_{人}，互不共享。
        chat_key = writable_conv_key(group_id, sender)
        mentioned = (not is_private) and is_mentioned(text)
        decision = _acl_decision(sender, group_id)

        # 跳过机器人自己的消息（防自激循环）。企业消息推送的 sender 大小写不稳定
        # （配置 p_AutoFixBot vs 实际 p_autofixbot），必须忽略大小写比较。
        is_self = bool(SELF_SENDER and sender.lower() == SELF_SENDER.lower())
        _b = _bot_display_name()
        configured_name = _live("bot_display_name", "") or CFG.get("bot_display_name") or SELF_SENDER.removeprefix("p_")
        is_self_prefix = any(
            name and text.startswith((f"🤖【{name}", f"【{name}】"))
            for name in (_b, configured_name)
        )
        if (is_self or is_self_prefix) and (not is_private) and decision != DENY_SILENT:
            # 机器人自己的回复也写入该群只读缓冲；不写入个人可写会话。
            try:
                _group_context.get_buffer().append(
                    group_id, sender, display_name or _b, text)
            except Exception as e:
                print(f"[{now()}] [群上下文] 写入自身消息失败: {e}")
        if is_self:
            print(f"[{now()}] 跳过自身消息: sender={sender} group={group_id or '私聊'}")
            return
        if is_self_prefix:
            print(f"[{now()}] 跳过自身前缀消息: sender={sender} group={group_id or '私聊'}")
            return

        # 已允许的群：未 @ 的消息只写入只读缓冲、不跑任务（若平台会推未 @ 的群消息）。
        # 未登记的群保持静默，也不积累缓冲。
        if (not is_private) and decision != DENY_SILENT:
            try:
                _group_context.get_buffer().append(
                    group_id, sender, display_name, text)
            except Exception as e:
                print(f"[{now()}] [群上下文] 写入失败: {e}")

        # 十六章：mr_review 行为模式——免 @ 识别 MR 链接。须先过群+人员 ACL。
        if (not is_private) and _group_behavior(group_id) == "mr_review":
            if decision == DENY_SILENT:
                print(f"[{now()}] 未登记或已拉黑的群，静默: group={group_id} sender={sender}")
                return
            if decision == DENY_NO_PERM:
                print(f"[{now()}] 群内人员无权限: group={group_id} sender={sender}")
                await self.send_user_reply(is_private, False, group_id, msg_id, DENY_NO_PERM_TEXT)
                return
            if await self._handle_mr_replay_cmd(
                    sender, group_id, text, msg_id,
                    parsed.get("quoted_content", "")):
                return
            if await self._handle_mr_link(sender, group_id, text, msg_id,
                                          parsed.get("quoted_content", ""),
                                          mentioned):
                return

        # 群消息必须 @ 才跑任务；私聊不需要 @。未 @ 的已写入只读缓冲。
        if not is_private and not mentioned:
            print(f"[{now()}] 群消息未@机器人，仅记入只读缓冲: group={group_id} sender={sender} text={text[:40]}")
            return

        if decision == DENY_SILENT:
            print(f"[{now()}] 未登记或已拉黑的群，静默: group={group_id} sender={sender}")
            return
        if decision == DENY_NO_PERM:
            why = "私聊无权限" if is_private else "群内人员无权限"
            print(f"[{now()}] {why}: sender={sender} group={group_id or '私聊'}")
            receiver_id = sender if is_private else group_id
            await self.send_user_reply(is_private, receiver_id, msg_id, DENY_NO_PERM_TEXT)
            return

        # bot↔bot 防死循环：p_ 开头的公共账号连续对话超过上限轮次后不再应答；
        # 真人（非 p_ 账号）发言时计数清零——真人一插话循环自然断开。
        # （阶段四 4.2：轮次上限热加载）
        max_rounds = _public_sender_max_rounds()
        is_public_sender = sender.lower().startswith("p_") and sender.lower() != SELF_SENDER.lower()
        if is_public_sender:
            rounds = self._public_rounds.get(chat_key, 0) + 1
        else:
            rounds = 0
        self._public_rounds[chat_key] = rounds
        if is_public_sender and rounds > max_rounds:
            print(f"[{now()}] [防死循环] 公共账号 {sender} 在 {chat_key} 已连续 {rounds} 轮"
                  f"（上限 {max_rounds}），本轮不再应答")
            return

        # 去重
        if self._is_duplicate(sender, text):
            print(f"[{now()}] 重复消息跳过: {sender} → {text[:50]}")
            return


        receiver_id = group_id if (not is_private) else sender
        receiver = receiver_id
        q0 = strip_bot_mention(text).strip()
        if _is_cancel_command(q0):
            arg = q0.split(None, 1)[1] if q0.split(None, 1)[1:] else ""
            result = await self._cancel_run(chat_key, sender, arg)
            await self.send_user_reply(
                is_private, receiver_id, msg_id,
                f"🤖【{_bot_display_name()}】{result}")
            return
        if _is_reset_command(q0):
            agent = _agent_getter() if _agent_getter else None
            if agent:
                try:
                    agent.drop_session(chat_key)
                except Exception:
                    pass
            self._conv_last_active.pop(chat_key, None)
            await self.send_user_reply(
                is_private, receiver_id, msg_id,
                f"🤖【{_bot_display_name()}】已开启新任务，本会话上下文已重置。")
            return

        # 通过 ACL 后才写入可写会话；被拒绝的消息不会出现在个人 transcript。
        log_msg(sender, text, msg_id, chat_key, parsed.get("quoted_content", ""))

        lock = self._lock_for(chat_key)
        await lock.acquire()
        run_id = uuid.uuid4().hex[:12]
        self._runs[chat_key] = {
            "run_id": run_id, "requester_id": sender,
            "task": asyncio.current_task(),
        }
        try:
            self._maybe_idle_reset(chat_key)
            audit(requester_id=sender, conv_key=chat_key, tool="session_start",
                  data="", allowed=True, run_id=run_id)

            # 已确认要处理 → 先回一个“收到”表情
            # receiver：回复目标 id；receiver_dict：结构化目标（调度/监听确认分支用）
            await self.send_emoji_reply(receiver_id, msg_id)

            # 二十九章补充：私聊管理员「补跑/补检/重检/复检/检视 <MR编号>」
            # 走正式补检/重检流程（state/私信/群回执/表情齐全），不落答疑。
            if is_private and sender.lower() == _admin_acct().lower():
                if await self._handle_mr_replay_cmd(
                        sender, "", text, msg_id,
                        parsed.get("quoted_content", ""), reply_to=sender):
                    return

            # 十九章：MR 检视进度汇总查询（仅 MR 专用群 + 白名单用户）
            if (not is_private and group_id and _group_behavior(group_id) == "mr_review"
                    and await self._handle_mr_progress(sender, group_id, text, msg_id)):
                return
            # 三十七章：私聊管理员也支持进度查询（聚合其有权限的 MR 群；
            # 预筛不命中直接返回 False，不会误吞普通答疑）
            if (is_private
                    and sender.lower() in self._mr_progress_allowed("")
                    and await self._handle_mr_progress(sender, "", text, msg_id)):
                return

            # 管理员私聊且有待审核队列：先按 FAQ 审核批复处理，不走正常答疑。
            # 仅 ADMIN_ACCT 本人可触发，其他用户私聊照常走答疑。
            # sender 大小写不稳定（企业消息推送差异），须忽略大小写比较。
            if is_private and sender.lower() == _admin_acct().lower() and _load_review_queue():
                # 先判断这条消息是否真的是批复；不是则继续走正常答疑，不吞消息。
                if _parse_review_reply(text, _load_review_queue())[0] is not None:
                    try:
                        loop = asyncio.get_running_loop()
                        result = await loop.run_in_executor(None, apply_review_reply, text)
                    except Exception as e:
                        print(f"[{now()}] [审核] 处理异常: {type(e).__name__}: {e}")
                        result = f"审核批复处理失败：{type(e).__name__}: {e}"
                    await self.send_group_message(result, sender)
                    print(f"[{now()}] [审核] 管理员批复已处理: {text[:60]}")
                    return
                print(f"[{now()}] [审核] 非批复消息，继续正常答疑: {text[:40]}")

            # 提取问题
            is_image_msg = "/:um_begin" in text and "|Img|" in text
            is_file_msg = "/:um_begin" in text and "|File|" in text
            if "/:um_begin" in text:
                # debounce 合并后，文本可能在 /:um_begin 之前（如 "/日志分析 ... /:um_begin{...}/:um_end"）
                # 需同时保留命令前缀（/:um_begin 之前）和图片说明（/:um_end 之后）
                um_idx = text.find("/:um_begin")
                before_um = strip_bot_mention(text[:um_idx]).strip()
                after_um = strip_bot_mention(image_text_part(text)).strip()
                question = (before_um + " " + after_um).strip()
            else:
                question = strip_bot_mention(text)
            if not question:
                if is_image_msg:
                    question = "请分析这张图片"
                elif is_file_msg:
                    _, _, fname = parse_image_from_content(text)
                    question = f"请分析这个文件：{fname}" if fname else "请分析这个文件"
                else:
                    question = ""

            print(f"[{now()}] 被@，开始答疑: sender={sender} q={question[:60]}")

            # 定时任务 / 监听规则确认：只有"是/否/修改"这类明确批复才拦截，
            # 其他消息照常答疑（否则待确认期间任何提问都会被吞掉）。
            # 且只有发起这条待确认任务的人能操作。
            _sch_owner = schedule_user.pending_owner(chat_key)
            _verdict_kind = _pending_verdict(question)
            if _sch_owner and _verdict_kind and _sch_owner != sender:
                await self.send_user_reply(
                    is_private, receiver, msg_id,
                    f"🤖【{_bot_display_name()}·定时】这条待确认任务由 {_sch_owner} 发起，"
                    f"只有发起人可以确认/修改/取消。")
                print(f"[{now()}] [定时] 非发起人（{sender}）尝试批复，已拒绝")
                return
            if _verdict_kind and not _sch_owner and not watcher.pending_owner(chat_key):
                # 定时、监听都没有待确认项 → 明确告知，别让用户以为没反应
                await self.send_user_reply(
                    is_private, receiver, msg_id,
                    f"🤖【{_bot_display_name()}·定时/监听】当前没有待确认的任务或规则"
                    "（待确认有效期 5 分钟）。请重新发送创建命令。")
                print(f"[{now()}] [定时] 无待确认项，批复已提示")
                return
            if _sch_owner and _sch_owner == sender and _verdict_kind:
                verdict = re.sub(r"^[@\s]+", "", question).strip()
                low_v = verdict.lower()
                if re.match(r"^(修改|改一下|调整|revise|edit|modify)\b", low_v):
                    # 用户要改："修改 <新描述>" 重新解析；只说"修改"则提示补充
                    new_body = re.sub(r"^(修改|改一下|调整|revise|edit|modify)[\s:：]*",
                                      "", verdict, flags=re.I).strip()
                    orig = schedule_user.pop_pending(chat_key, sender)
                    if not new_body:
                        if orig:
                            # 没给新描述，把原任务放回待确认，避免丢失
                            schedule_user.stash_pending(chat_key, orig["plan"],
                                                        orig["sender"], orig["receiver"])
                            reply = (f"🤖【{_bot_display_name()}·定时】请把新的时间描述发我，例如：\n"
                                     "「修改 每天 9 点」「修改 每 2 小时」\n"
                                     "原预览：\n" + schedule_user.format_preview(
                                         orig["plan"], orig["receiver"]))
                        else:
                            reply = f"🤖【{_bot_display_name()}·定时】待确认任务已失效，请重新创建。"
                        await self.send_user_reply(is_private, receiver, msg_id, reply)
                        return
                    plan = schedule_user.parse_schedule(
                        new_body, base=orig["plan"] if orig else None)
                    if not plan.get("ok"):
                        if orig:
                            schedule_user.stash_pending(chat_key, orig["plan"],
                                                        orig["sender"], orig["receiver"])
                        reply = (f"🤖【{_bot_display_name()}·定时】没理解这次修改：{plan.get('ambiguity')}\n"
                                 "可只改时间（「每天 9 点」）或只改内容（「改成查待我检视的 MR」），"
                                 "未提到的部分会沿用原配置。原任务还在待确认。")
                        await self.send_user_reply(is_private, receiver, msg_id, reply)
                        return
                    receiver_c = orig["receiver"] if orig else _schedule_receiver(chat_key, sender)
                    schedule_user.stash_pending(chat_key, plan, sender, receiver_c)
                    reply = (f"🤖【{_bot_display_name()}·定时】已按新描述更新，请再次确认：\n"
                             + schedule_user.format_preview(plan, receiver_c))
                    await self.send_user_reply(is_private, receiver, msg_id, reply)
                    print(f"[{now()}] [定时] 用户修改待确认任务")
                    return
                if _verdict_kind == "yes":
                    item = schedule_user.pop_pending(chat_key, sender)
                    if item:
                        task = schedule_user.build_task(
                            item["plan"], item["sender"], item["receiver"])
                        schedule_user.add_task(task)
                        reply = (f"🤖【{_bot_display_name()}·定时】✅ 已创建\n"
                                 f"📌 {task['label']}\n"
                                 f"⏰ {schedule_user.next_run_of(task['cron'])} 起\n"
                                 f"ID：{task['id']}\n"
                                 f"用 /定时详情 {task['id']} 查看，/定时删除 {task['id']} 删除")
                        await self.send_user_reply(is_private, receiver, msg_id, reply)
                        print(f"[{now()}] [定时] 已创建 {task['id']}")
                        return
                elif _verdict_kind == "no":
                    schedule_user.pop_pending(chat_key, sender)
                    reply = f"🤖【{_bot_display_name()}·定时】已取消，未创建任务。"
                    await self.send_user_reply(is_private, receiver, msg_id, reply)
                    print(f"[{now()}] [定时] 用户取消创建")
                    return
                else:
                    reply = (f"🤖【{_bot_display_name()}·定时】未识别这个批复，任务仍在待确认。\n"
                             "可用：「是」创建　「否」取消　「修改 <新描述>」调整"
                             "（有效期 5 分钟）")
                    await self.send_user_reply(is_private, receiver, msg_id, reply)
                    return

            # 监听规则确认同样只认发起人
            _watch_owner = watcher.pending_owner(chat_key)
            if _watch_owner and _verdict_kind and _watch_owner != sender:
                await self.send_user_reply(
                    is_private, receiver, msg_id,
                    f"🤖【{_bot_display_name()}·监听】这条待确认规则由 {_watch_owner} 发起，"
                    f"只有发起人可以确认/修改/取消。")
                print(f"[{now()}] [监听] 非发起人（{sender}）尝试批复，已拒绝")
                return
            if _watch_owner and _watch_owner == sender and _verdict_kind:
                verdict = re.sub(r"^[@\s]+", "", question).strip()
                low_v = verdict.lower()
                if re.match(r"^(修改|改一下|调整|revise|edit|modify)\b", low_v):
                    new_body = re.sub(r"^(修改|改一下|调整|revise|edit|modify)[\s:：]*",
                                      "", verdict, flags=re.I).strip()
                    orig = watcher.pop_pending(chat_key, sender)
                    if not new_body:
                        if orig:
                            watcher.stash_pending(chat_key, orig["plan"],
                                                  orig["sender"], orig["group_id"],
                                                  orig["notify"])
                            reply = (f"🤖【{_bot_display_name()}·监听】请把新的监听描述发我，例如：\n"
                                     "「修改 有人说到 MR 检视时提醒我」\n"
                                     "原预览：\n" + watcher.format_preview(
                                         orig["plan"], orig["group_id"]))
                        else:
                            reply = f"🤖【{_bot_display_name()}·监听】待确认规则已失效，请重新创建。"
                        await self.send_user_reply(is_private, receiver, msg_id, reply)
                        return
                    gid = orig["group_id"] if orig else ""
                    plan = watcher.parse_watcher(
                        new_body, gid, base=orig["plan"] if orig else None)
                    if not plan.get("ok"):
                        if orig:
                            watcher.stash_pending(chat_key, orig["plan"],
                                                  orig["sender"], orig["group_id"],
                                                  orig["notify"])
                        reply = (f"🤖【{_bot_display_name()}·监听】没理解这次修改："
                                 f"{plan.get('ambiguity') or plan.get('error') or '描述不明确'}\n"
                                 "可只改触发条件或只改动作，未提到的部分会沿用原规则。"
                                 "原规则还在待确认。")
                        await self.send_user_reply(is_private, receiver, msg_id, reply)
                        return
                    notify_c = orig["notify"] if orig else (
                        {"type": "group", "id": chat_key[2:]} if chat_id_is_group(chat_key)
                        else {"type": "private", "id": sender})
                    sender_c = orig["sender"] if orig else sender
                    watcher.stash_pending(chat_key, plan, sender_c, gid, notify_c)
                    reply = (f"🤖【{_bot_display_name()}·监听】已按新描述更新，请再次确认：\n"
                             + watcher.format_preview(plan, gid))
                    await self.send_user_reply(is_private, receiver, msg_id, reply)
                    print(f"[{now()}] [监听] 用户修改待确认规则")
                    return
                if _verdict_kind == "yes":
                    item = watcher.pop_pending(chat_key, sender)
                    if item:
                        w = watcher.build_watcher(
                            item["plan"], item["group_id"],
                            item["sender"], item["notify"])
                        watcher.add_watcher(w)
                        reply = (f"🤖【{_bot_display_name()}·监听】✅ 已创建\n"
                                 f"📌 {w['label']}\n"
                                 f"🔍 条件：{w.get('keywords') or w.get('keywords_any') or w.get('regex')}\n"
                                 f"ID：{w['id']}\n"
                                 f"用 /监听详情 {w['id']} 查看，/监听删除 {w['id']} 删除")
                        await self.send_user_reply(is_private, receiver, msg_id, reply)
                        print(f"[{now()}] [监听] 已创建 {w['id']}")
                        return
                elif _verdict_kind == "no":
                    watcher.pop_pending(chat_key, sender)
                    reply = f"🤖【{_bot_display_name()}·监听】已取消，未创建规则。"
                    await self.send_user_reply(is_private, receiver, msg_id, reply)
                    print(f"[{now()}] [监听] 用户取消创建")
                    return
                else:
                    reply = (f"🤖【{_bot_display_name()}·监听】未识别这个批复，规则仍在待确认。\n"
                             "可用：「是」创建　「否」取消　「修改 <新描述>」调整"
                             "（有效期 5 分钟）")
                    await self.send_user_reply(is_private, receiver, msg_id, reply)
                    return

            # 图片/文件消息处理：都下载到本地，传路径给 LLM
            image_path = ""
            if "/:um_begin" in text:
                um_url, access_code, filename = parse_image_from_content(text)
                if um_url:
                    image_path = await self.download_file(um_url, access_code, filename)
                    if not image_path:
                        print(f"[{now()}] 图片下载失败，跳过")
                        return
                    if not question or all(n in question for n in BOT_MENTION_NAMES):
                        question = "请分析这张图片"

            # /teamwork 切换：第一次进入 → 开新 session；第二次 → 退出
            cmd = match_command(question)
            if cmd == "teamwork":
                ck = chat_key
                is_bare = not re.sub(r"^/(teamwork|协作)\s*", "", question.strip(), flags=re.IGNORECASE).strip()
                if is_bare and ck in self._teamwork_sessions and self._teamwork_sessions[ck].get("session_id"):
                    # 第二次 /teamwork → 退出
                    self._teamwork_sessions.pop(ck, None)
                    if _agent_getter():
                        _agent_getter().drop_session(skey(ck, Scene.TEAMWORK))   # 退出即释放会话
                    self._save_teamwork_state()
                    reply = f"🤖【{_bot_display_name()}·协作】已退出协作模式，后续消息恢复正常路由。"
                    await self.send_user_reply(is_private, receiver_id, msg_id, reply)
                    return
                # 第一次 /teamwork（或带任务描述）→ 进入
                user_task = re.sub(r"^/(teamwork|协作)\s*", "", question.strip(), flags=re.IGNORECASE).strip()
                # 每次进入协作模式都开新会话：先丢弃上次残留的（含内存缓存）
                if _agent_getter():
                    _agent_getter().drop_session(skey(ck, Scene.TEAMWORK))
                self._teamwork_sessions[ck] = {"session_id": "", "ts": time.time(), "task": user_task}
                self._save_teamwork_state()
                # 上下文（用于 handle_teamwork 首次 prompt）
                quoted = parsed.get("quoted_content", "")
                context = _prompt_context(chat_key, sender, quoted, run_id=run_id)
                if user_task:
                    wait_msg = f"🤖【{_bot_display_name()}·协作】已进入协作模式。"
                    await self.send_user_reply(is_private, receiver_id, msg_id, wait_msg)
                    # 立刻把任务发给 codeagent（开新 session）
                    # R-01（2026-11-23 codecheck 复检）：本分支位于下方意图路由段
                    # `loop = asyncio.get_event_loop()` 之前——原实现引用未赋值的
                    # 局部变量 loop（UnboundLocalError 被 _safe_handle 兜底成错误
                    # 回执，带任务描述的 /teamwork 首条消息必失败）。基线存量
                    # 缺陷（earobot.py 原 L6394 引用 / L6434 赋值），随迁移原样
                    # 带入；改读当前运行循环，行为与设计意图一致（DD-002）。
                    result = await asyncio.get_running_loop().run_in_executor(
                        None, handle_teamwork, user_task, context, image_path, chat_key, sender, self
                    )
                    answer, from_kb, write_kb_flag = _unpack_result(result)
                    reply = format_group_reply(question, answer, "teamwork")
                    await self.send_user_reply(is_private, receiver_id, msg_id, reply)
                else:
                    wait_msg = f"🤖【{_bot_display_name()}·协作】已进入协作模式，请描述你要做的任务。"
                    await self.send_user_reply(is_private, receiver_id, msg_id, wait_msg)
                return

            # 日志分析两步处理：文本先到没文件 → 存住等文件；文件后到没命令 → 查是否有待处理
            if cmd == "log_analysis" and not image_path:
                # /日志分析 来了但没文件 → 存住，提示用户发文件
                self._pending_log_analysis[chat_key] = {"question": question, "ts": time.time()}
                print(f"[{now()}] 日志分析等待文件: sender={sender}")
                wait_msg = f"🤖【{_bot_display_name()}】请发送日志压缩包（zip）或截图，我将为您分析。"
                await self.send_user_reply(is_private, receiver_id, msg_id, wait_msg)
                return
            if not cmd and image_path and chat_key in self._pending_log_analysis:
                # 文件来了，且该用户有待处理的 /日志分析 → 合并
                pending = self._pending_log_analysis.pop(chat_key)
                if time.time() - pending["ts"] < 300:  # 5 分钟内有效
                    question = pending["question"]
                    print(f"[{now()}] 文件与待处理日志分析合并: sender={sender} q={question[:60]}")
                else:
                    del self._pending_log_analysis[chat_key]

            # 个人可写上下文 + 当前群只读近况（仅供参考，不写入 transcript）
            quoted = parsed.get("quoted_content", "")
            context = _prompt_context(chat_key, sender, quoted, run_id=run_id)

            # 意图路由
            loop = asyncio.get_event_loop()
            if self._loop is None:
                self._loop = loop   # 供 autofix 等后台线程 run_coroutine_threadsafe 回群消息
            intent = "qa"
            if ENABLE_ROUTER:
                intent = match_command(question) or "qa"
                # 规则优先：明显问候/闲聊短句直接走 chitchat，省一次 LLM 分类调用
                if intent == "qa" and match_chitchat(question):
                    intent = "chitchat"
                    print(f"[{now()}] 规则命中闲聊: {question[:30]}")
                if intent == "qa":
                    # ① 协作模式 → 直接走协作 handler（跳过 LLM 分类）
                    if self.is_teamwork_active(chat_key):
                        intent = "teamwork"
                        print(f"[{now()}] 协作模式直连: {chat_key}")
                    # ② 日志分析追问 → 延续日志分析会话
                    elif _agent_getter() and _agent_getter().has_session(f"log:{chat_key}") and \
                         _agent_getter().session_age(f"log:{chat_key}") < LOG_SESSION_TTL:
                        intent = "log_analysis"
                        print(f"[{now()}] 延续日志分析会话: {chat_key}")
                    # ③ 正常 LLM 分类
                    else:
                        if _agent_getter() and _agent_getter().has_session(f"log:{chat_key}"):
                            _agent_getter().drop_session(f"log:{chat_key}")   # 过期清理
                        intent = await loop.run_in_executor(None, classify_intent, question, context)
                handler_name = INTENT_HANDLERS.get(intent, "answer_question")
                handler = _intent_handlers.resolve_handler(handler_name)
                print(f"[{now()}] 意图路由: {intent} → {handler_name}")
            else:
                # 路由器关闭时，teamwork 仍生效
                if self.is_teamwork_active(chat_key):
                    handler = handle_teamwork
                else:
                    handler = answer_question

            # 日志分析：先发一条"请稍候"提示，因为分析耗时较长
            if intent == "log_analysis":
                if _is_large_log_zip(image_path):
                    wait_msg = f"🤖【{_bot_display_name()}】识别到压缩包较大，分析需要更多时间，请耐心等待…"
                else:
                    wait_msg = f"🤖【{_bot_display_name()}】日志分析需要一些时间，敬请耐心等待…"
                await self.send_user_reply(is_private, receiver_id, msg_id, wait_msg)

            # 执行 handler（在线程池里跑；并发由 agent_client 内部控制）
            result = await loop.run_in_executor(
                None, handler, question, context, image_path, chat_key, sender, self
            )

            # 统一后处理
            # handler 里可能调过 codeagent（有文件权限），先核对业务文件是否被动过；
            # 若被外部改动只告警不阻断，然后刷新基线避免重复报警。
            biz_check_integrity()
            answer, from_kb, write_kb_flag = _unpack_result(result)
            if write_kb_flag and not from_kb and "抱歉" not in answer:
                write_kb(question, answer, sender)
            biz_refresh_baseline()

            # 记录问答
            log_qa(sender, question, answer, from_kb, chat_key)

            # 发回复：群消息回群，私聊回私聊（用 sender 工号），带引用
            reply = format_group_reply(question, answer, intent)
            if group_id and group_id != "0":
                receiver_id = group_id
                at_account = sender  # 群聊 @ 提问人
            else:
                receiver_id = sender  # 私聊：用发送者工号
                at_account = ""
            await self.send_user_reply(is_private, receiver_id, msg_id, reply, at_account)

            print(f"[{now()}] 处理完成: intent={intent} q={question[:40]} a={answer[:200]}")

        finally:
            cur = self._runs.get(chat_key) or {}
            if cur.get("run_id") == run_id:
                self._runs.pop(chat_key, None)
            lock.release()

    async def _safe_handle(self, parsed: dict):
        """handle_message 的安全包装：捕获异常并回消息告知，不能静默无响应。"""
        try:
            await self.handle_message(parsed)
        except Exception as e:
            # 完整 traceback 落日志（设计 Fix 4）：异常摘要不足以定位调用链，
            # 11-12 事故靠 SDK debug 文件反推的教训。群内回执仍只发摘要。
            import traceback
            print(f"[{now()}] [消息处理异常] {type(e).__name__}: {e}\n"
                  f"{traceback.format_exc()}")
            try:
                gid = parsed.get("groupId") or ""
                sender = parsed.get("sender", "")
                msg_id = parsed.get("msgId") or parsed.get("messageId") or ""
                is_private = is_private_chat(gid)
                target = sender if is_private else gid
                if target:
                    await self.send_user_reply(
                        is_private, target, msg_id,
                        f"🤖【{_bot_display_name()}】处理这条消息时出错：{type(e).__name__}: {e}\n"
                        f"请稍后重试；若持续出现，请把这条错误发给管理员 {_admin_acct()}。")
            except Exception as e2:
                print(f"[{now()}] [消息处理异常] 错误回执也发送失败: {e2}")

    async def _on_raw_message(self, raw_data: str):
        """处理 WS 收到的原始消息。"""
        # 调试：打印所有收到的 WS 原始消息（前 800 字符）
        print(f"[{now()}] [WS 收到] {raw_data[:800]}")
        try:
            msg = json.loads(raw_data)
        except json.JSONDecodeError:
            print(f"[{now()}] [WS] 非 JSON 消息，跳过")
            return

        # 认证响应
        if msg.get("type") == "auth":
            if msg.get("success"):
                self.authenticated = True
                print(f"[{now()}] [WS] 认证成功，开始监听消息")
                # 二十章：启动补偿扫描（schema 默认 true；兜底与 schema 对称；
                # 延迟执行不阻塞消息泵——T26 治理 AC-04）
                if bool(_live("mr_replay_on_startup", True)):
                    asyncio.create_task(self._replay_scan_on_startup())
                # 二十三章：重启恢复——延迟 10s 继续调度排队中的检视
                if self._mr_queue:
                    asyncio.create_task(self._resume_mr_queue())
                # 三十四章：重启中断检视恢复（产出续跑/重排队 + 双通道通知）
                if self._resume_pending:
                    asyncio.create_task(self._resume_interrupted())
            else:
                print(f"[{now()}] [WS] 认证失败: {msg.get('error', '未知')}")
            return

        # action 响应（下载文件等）：type="response"
        if msg.get("type") == "response":
            result = msg.get("result") or msg
            action = msg.get("action", "")
            # 优先按 _reqId + action 路由到对应 future（防并发/不同 action 错位）
            req_id = msg.get("_reqId") or (result.get("_reqId") if isinstance(result, dict) else None)
            entry = self._pending_actions.get(req_id) if req_id else None
            if entry and entry[0] == action and not entry[1].done():
                entry[1].set_result(result)
            else:
                # 消息网关没回传 _reqId 时，按 action 名找匹配的未完成 future
                for pending_action, f in self._pending_actions.values():
                    if pending_action == action and not f.done():
                        f.set_result(result)
                        break
            return

        # 企业消息推送：按 sender 聚合 1 秒内的消息，避免文本+图片被拆成两次回答
        if msg.get("type") == "weLinkMessage":
            parsed = parse_ws_message(msg)
            if parsed:
                # 监听模式必须在 debounce 之前：命中关键词的群消息通常不 @ bot，
                # 进入缓冲后会被"未 @ 则丢弃"直接过滤掉。
                self._check_watchers(parsed)
                self._buffer_message(parsed)
            return

    def _check_watchers(self, parsed: dict) -> None:
        """关键词监听：命中则起后台线程执行动作，不阻塞收消息。"""
        biz_check_integrity()   # 顺带看业务文件有没有被外部改过（只告警）
        group_id = parsed.get("groupId", "") or ""
        sender = parsed.get("sender", "") or ""
        text = parsed.get("text", "") or ""
        if not text:
            return
        try:
            items = watcher.load_watchers()
        except Exception as e:
            print(f"[{now()}] [监听] 加载规则失败: {e}")
            return
        for w in items:
            try:
                hit, why = watcher.match(w, group_id, sender, text)
            except Exception as e:
                print(f"[{now()}] [监听] {w.get('id')} 匹配异常: {e}")
                continue
            if not hit:
                continue
            if not watcher.cooldown_ok(w):
                print(f"[{now()}] [监听] {w['id']} 冷却中，跳过（{why}）")
                continue
            print(f"[{now()}] [监听] {w['id']} 命中（{why}）→ 启动动作")
            threading.Thread(
                target=run_watcher_action,
                args=(w, sender, text, self),
                daemon=True, name=f"watch-{w['id'][:16]}",
            ).start()

    def _batch_key(self, parsed: dict) -> str:
        """同一人在群聊和私聊（或不同群）不得被并进同一批。"""
        sender = parsed.get("sender") or ""
        gid = parsed.get("groupId") or parsed.get("group_id") or ""
        return writable_conv_key(gid, sender) or sender

    def _buffer_message(self, parsed: dict):
        """按「场所+发送人」攒消息，1 秒后统一处理。"""
        key = self._batch_key(parsed)
        buf = self._msg_buffers.setdefault(key, [])
        buf.append(parsed)
        # 重置 debounce 定时器
        old = self._msg_timers.pop(key, None)
        if old:
            old.cancel()
        loop = asyncio.get_event_loop()
        self._msg_timers[key] = loop.call_later(
            self._batch_debounce,
            lambda k=key: asyncio.create_task(self._flush_batch(k))
        )

    async def _flush_batch(self, key: str):
        """1 秒到期，合并该会话键下的所有缓冲消息，一次性处理。"""
        msgs = self._msg_buffers.pop(key, [])
        self._msg_timers.pop(key, None)
        if not msgs:
            return
        # 合并：文本消息拼成 question，图片消息取第一个
        text_parts = []
        image_parsed = None
        last_parsed = msgs[-1]  # 用最后一条的元数据（groupId, msgId 等）
        for m in msgs:
            t = m["text"]
            if "/:um_begin" in t:
                image_parsed = m
                caption = image_text_part(t)
                if caption:
                    text_parts.append(caption)
            else:
                text_parts.append(t)
        # 构建合并后的 parsed
        combined = dict(last_parsed)
        combined["text"] = " ".join(p for p in text_parts if p)
        if image_parsed:
            combined["text"] = (combined["text"] + " " + image_parsed["text"]).strip()
        asyncio.create_task(self._safe_handle(combined))

    async def connect(self):
        """连接 WS 并持续监听。断线 5 秒重连。"""
        self.running = True
        while self.running:
            try:
                print(f"[{now()}] [WS] 连接 {WS_URL}...")
                # 三十二章：ping_timeout 10→60——检视 agent 高负载期间同机网关
                # pong 延迟可超 10s，导致误判断连；断连窗口内的群消息永久丢失
                # （实盘 2026-11-20 17:13：MR 175 检视请求恰好落在 5s 断连窗口）
                async with websockets.connect(WS_URL, ping_interval=20,
                                              ping_timeout=60) as ws:
                    self.ws = ws
                    self.authenticated = False
                    # 发送认证
                    await ws.send(json.dumps({"type": "auth", "secret": WS_SECRET}))
                    print(f"[{now()}] [WS] 已发送认证，等待响应...")

                    # 持续接收
                    async for raw in ws:
                        await self._on_raw_message(raw)

            except websockets.ConnectionClosed:
                print(f"[{now()}] [WS] 连接关闭")
            except ConnectionRefusedError:
                print(f"[{now()}] [WS] 连接被拒（消息网关未启动？）")
            except Exception as e:
                print(f"[{now()}] [WS] 错误: {e}")
            finally:
                self.ws = None
                self.authenticated = False

            if self.running:
                print(f"[{now()}] [WS] 5 秒后重连...")
                await asyncio.sleep(5)

    def stop(self):
        self.running = False
        if self.ws:
            asyncio.ensure_future(self.ws.close())


# ══════════════════════════════════════════════════════════
# 主入口
# ══════════════════════════════════════════════════════════

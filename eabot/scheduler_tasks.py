# -*- coding: utf-8 -*-
"""调度动作与监听动作域（T16-E2：自 earobot.py 迁移，行为/日志文案不变）。

涵盖：调度器动作注册（action_faq_merge / action_agent / action_mr_owner_digest
+ SCHEDULED_ACTIONS）、监听执行会话 key（_watch_key）、监听命中后动作执行
（run_watcher_action）、调度器启动（start_scheduler）。

依赖经 init 注入（earobot import 时装配）；live/state 等为闭包——调用时读
earobot 热加载快照与 STATE，mock.patch(earobot.STATE / earobot._live /
earobot.WSBot._query_mr_remote) 语义不变。
"""
import asyncio
import time
from datetime import datetime

from eabot.mr_review import digest as _mr_digest
from eabot.mr_review import faq as _mr_faq
from eabot.session import Scene, derive_tier as _derive_tier, \
    session_key as _session_key
from eabot.template import render as _render_tpl

_LIVE = None                       # 闭包：调用时读 earobot._live（测试可 patch）
_INTERNAL_GROUP_IDS = None         # 闭包：调用时读 earobot._internal_group_ids()
_PROMPTS = None                    # PromptStore
_INFO_REDLINE = None               # earobot.info_redline（logsink 实现）
_ASK_AGENT = None                  # earobot.ask_agent（agent_io 实现）
_STATE_GETTER = None               # 闭包：调用时读 earobot.STATE（测试可 patch）
_QUERY_GETTER = None               # 闭包：调用时读 earobot.WSBot._query_mr_remote
_WATCHER_MOD = None                # watcher 模块（根目录，经注入避免反向依赖）
_SCHEDULER_AGENT_TIMEOUT = 1200
_BASE_DIR = None
_TASKS_PATH = None
_TASKS_USER_PATH = None
_SCHEDULER_STATE_PATH = None


def init(*, live, internal_group_ids, prompts, info_redline, ask_agent,
         state_getter, query_getter, watcher_mod, scheduler_agent_timeout,
         base_dir, tasks_path, tasks_user_path, scheduler_state_path) -> None:
    """装配点：earobot import 时注入依赖（闭包调用时解析，保持可 patch）。"""
    global _LIVE, _INTERNAL_GROUP_IDS, _PROMPTS, _INFO_REDLINE, _ASK_AGENT, \
        _STATE_GETTER, _QUERY_GETTER, _WATCHER_MOD, \
        _SCHEDULER_AGENT_TIMEOUT, _BASE_DIR, _TASKS_PATH, _TASKS_USER_PATH, \
        _SCHEDULER_STATE_PATH
    _LIVE = live
    _INTERNAL_GROUP_IDS = internal_group_ids
    _PROMPTS = prompts
    _INFO_REDLINE = info_redline
    _ASK_AGENT = ask_agent
    _STATE_GETTER = state_getter
    _QUERY_GETTER = query_getter
    _WATCHER_MOD = watcher_mod
    _SCHEDULER_AGENT_TIMEOUT = scheduler_agent_timeout
    _BASE_DIR = base_dir
    _TASKS_PATH = tasks_path
    _TASKS_USER_PATH = tasks_user_path
    _SCHEDULER_STATE_PATH = scheduler_state_path


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def schedule_daily_merge(bot):
    """已废弃：FAQ 合并改由统一调度器 tasks.json 的 faq_merge 任务负责。

    保留函数与调用点仅为兼容，实际不再创建任何定时任务。
    """
    print(f"[{now()}] [合并] 使用统一调度器（tasks.json faq_merge），"
          f"不再启动进程内定时器")
    return None


# ─── 调度器动作注册 ───────────────────────────────────────
# 动作约定：同步 callable，返回报告文本；不碰 bot/网络（跑在线程池里）。
# 发送由 scheduler 统一负责，避免"线程里没有事件循环"导致报告丢失。

# 调度动作跑在线程池里，拿不到事件循环；启动时由 start_scheduler 注入
_SCHED_BOT = None
_SCHED_LOOP = None


def action_faq_merge() -> str:
    """FAQ 合并：生成审核请求并直接发给管理员。

    审核请求是多段长文本（可达数千字符），必须走 bot.send_group_message
    才能分片；调度器的统一通知是短文本且不做分片，所以这里自己发，
    并把任务表 notify_on 设为 failure，成功时不再重复推送。
    """
    return _mr_faq.merge_pending_to_faq(_SCHED_BOT, _SCHED_LOOP)


def action_mr_owner_digest(groups: list | None = None,
                           label: str = "截至目前",
                           max_age_days: int = 30,
                           max_items: int = 50,
                           scope: str = "closed_only") -> str:
    """定时任务：分管群「待办 MR」摘要（持续提醒）。

    二十五章（评审定案 C）：数据源 = state.mr_reviews 中分管群、status=done 的
    全部 MR（不限当天），逐 MR 实时查 CodeHub。
    scope（三十三章）：
      - closed_only（默认）：仅列「已闭环、待合入」——名下口径；
      - all_pending（管理员视角）：未闭环 + 已闭环 + 无法访问 全列（未合入即待办），
        管理员不再因意见未闭环的 MR 被排除而怀疑漏推送；每条标注 @作者。
    护栏：近 max_age_days 天、最多 max_items 个、并发 5 路查询（防任务超时）。
    无数据返回空串（配合 raw_notify=true 不发送）。
    （T10 迁移：实现在 eabot/mr_review/digest.py；state 与 CodeHub 查询句柄
    在调用时传入，摘要口径与聚合规则不变。）
    """
    return _mr_digest.action_mr_owner_digest(
        groups=groups, label=label, max_age_days=max_age_days,
        max_items=max_items, scope=scope,
        state=_STATE_GETTER(), query=_QUERY_GETTER())


def action_agent(instruction: str = "", chat_key: str = "",
                 task_timeout: int = 0, **_) -> str:
    """定时任务通用动作：把用户指令交给 codeagent 执行，返回最终回答。

    安全约束（对应「定时任务不允许给第三方发消息」）：
    - prompt 里明确禁止调用 send_msg.py / 自行发消息
    - 注入信息红线，防止定时输出内部研发信息

    超时：从 kwargs 取 task_timeout（调度器传入，即任务表里的 timeout_sec），
    并与 SCHEDULER_AGENT_TIMEOUT 取较小值。不能固定用 1200s——任务表配 600s 时，
    外层 wait_for 会先超时并触发重试，而旧线程仍在跑，同一指令被并发执行两次。
    """
    if not instruction or not instruction.strip():
        return "指令为空，跳过"
    # prompt 外置（阶段二）：prompts/sched-agent.md（无人值守一律完整红线）
    prompt = _PROMPTS.get("sched-agent", {
        "info_redline": _INFO_REDLINE(""),
        "instruction": instruction.strip(),
    })
    timeout = max(30, min(task_timeout or _SCHEDULER_AGENT_TIMEOUT,
                          _SCHEDULER_AGENT_TIMEOUT))
    # MR ② 阶段 B：sched 场景走 router（无人值守一律 public；scope 用指令摘要）
    sched_key = _session_key(scene=Scene.SCHED.value,
                             scope=chat_key or f"sched:{instruction[:16]}",
                             tier="public")
    out = _ASK_AGENT(prompt, sched_key,
                     timeout=timeout, kind="sched")
    answer = out
    return answer or "（codeagent 无有效输出）"


SCHEDULED_ACTIONS = {
    "faq_merge": action_faq_merge,
    "agent": action_agent,
    "mr_owner_digest": action_mr_owner_digest,
}


# ─── 监听模式动作执行 ─────────────────────────────────────

def _watch_key(w: dict, wid: str) -> str:
    """MR ②：监听执行会话 key（tier 按规则创建群固化；规则未存 tier 时按
    当前白名单推导，兜底 public——无人值守最严格）。"""
    rule_tier = w.get("tier") or ""
    if rule_tier not in ("internal", "public"):
        rule_tier = _derive_tier(f"g:{w.get('group_id', '')}",
                                 _INTERNAL_GROUP_IDS()) \
            if w.get("group_id") else "public"
    return _session_key(scene=Scene.WATCH.value, scope=f"watch:{wid}",
                        tier=rule_tier)


def run_watcher_action(w: dict, sender: str, text: str, bot) -> None:
    """监听命中后在后台线程执行动作，并把结果发到 notify 指定目标。

    并发由 agent_client 统一控制（每 chat_key 串行 + 全局 slot 上限）。
    """
    wid = w.get("id", "?")
    started = time.time()
    try:
        instruction = _WATCHER_MOD.build_instruction(w, sender, text)
        # prompt 外置（阶段二）：prompts/watcher-agent.md（无人值守一律完整红线）
        prompt = _PROMPTS.get("watcher-agent", {
            "info_redline": _INFO_REDLINE(""),
            "instruction": instruction,
        })
        answer = _ASK_AGENT(prompt, _watch_key(w, wid),
                            timeout=int(w.get("timeout_sec") or
                                        _LIVE("watcher_default_timeout_sec", 1800) or 1800),
                            kind="watch") or "（codeagent 无有效输出）"
        status, icon = "ok", "✅"
    except Exception as e:
        answer = f"{type(e).__name__}: {e}"
        status, icon = "failed", "❌"
        print(f"[{now()}] [监听] {wid} 执行失败: {e}")

    cost = int((time.time() - started) * 1000)
    print(f"[{now()}] [监听] {wid} 结束 status={status} 耗时 {cost}ms")

    notify = w.get("notify") or {}
    target = notify.get("id") or ""
    if not target or bot is None:
        return
    # 通知卡片（阶段六：文案外置 watcher-formats.json 的 notify_result 键；
    # 答案截断走 L1 watcher_answer_max_chars；渲染失败退化纯文本不吞结果）
    answer_max = int(_LIVE("watcher_answer_max_chars", 1500) or 1500)
    try:
        msg = _render_tpl(_WATCHER_MOD._watcher_tpl("notify_result"), {
            "icon": icon, "label": w.get("label") or wid,
            "sender": sender, "cost": cost,
            "answer": (answer or "（无输出）")[:answer_max]})
    except Exception as e:
        print(f"[{now()}] [模板] notify_result 渲染失败({e})，退化纯文本")
        msg = (f"{icon}【监听触发】{w.get('label') or wid}\n"
               f"触发人：{sender}\n"
               f"耗时 {cost}ms\n\n"
               f"{(answer or '（无输出）')[:answer_max]}")
    try:
        fut = asyncio.run_coroutine_threadsafe(
            bot.send_group_message(msg, target), bot._loop)
        fut.result(timeout=int(_LIVE("watcher_notify_timeout_sec", 60) or 60))
    except Exception as e:
        print(f"[{now()}] [监听] {wid} 结果发送失败: {e}")


def start_scheduler(bot):
    """启动调度器：合并内置 tasks.json 与用户 tasks_user.json。

    任一文件缺失/损坏不影响主服务；同 id 时用户文件覆盖内置。
    """
    global _SCHED_BOT, _SCHED_LOOP
    _SCHED_BOT = bot
    try:
        _SCHED_LOOP = asyncio.get_running_loop()
    except RuntimeError:
        _SCHED_LOOP = None
    if not _TASKS_PATH.exists() and not _TASKS_USER_PATH.exists():
        print(f"[{now()}] [调度] 未找到任务表，跳过调度器")
        return None
    try:
        from eabot.scheduler import TaskRunner, load_all_tasks
        meta, tasks = load_all_tasks([_TASKS_PATH, _TASKS_USER_PATH])
    except Exception as e:
        print(f"[{now()}] [调度] 加载任务表失败，跳过调度器: {e}")
        return None

    enabled = [t for t in tasks if t.enabled]
    print(f"[{now()}] [调度] 共 {len(tasks)} 个任务，启用 {len(enabled)} 个；"
          f"tick={meta.get('tick_sec', 30)}s")
    runner = TaskRunner(meta, tasks, bot=bot,
                        state_path=_SCHEDULER_STATE_PATH,
                        base_dir=_BASE_DIR,
                        actions=SCHEDULED_ACTIONS,
                        task_paths=[_TASKS_PATH, _TASKS_USER_PATH])
    async def _run_scheduler():
        """跑调度器并把异常打出来。create_task 里抛的异常默认被静默吞掉，
        调度器一旦起来就崩会完全没有日志，任务再也不触发。"""
        try:
            await runner.start()
        except asyncio.CancelledError:
            raise
        except Exception as e:
            print(f"[{now()}] [调度] 协程异常退出: {type(e).__name__}: {e}")

    return asyncio.create_task(_run_scheduler()), runner

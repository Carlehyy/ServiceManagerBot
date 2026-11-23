# -*- coding: utf-8 -*-
"""mr-review / resume 子模块（T07 / DD-003）：中断恢复 + ch35 补检扫描。

自 earobot.py 原位搬迁（行为不变，[补检]/[恢复]/[MR队列] 日志文案不变）：
- _classify_resume_action / _classify_resume_scan / _review_inject_allow：
  纯函数直接迁移（签名不变；pending_steps 双格式兼容原样保留）；
- _notify_resume：恢复双通道通知（失败不抛语义保留）；
- collect_resume_pending：重启孤儿收集（原 WSBot.__init__ 内联逻辑，
  WSBot 装配时调用）；
- _resume_mr_queue / _resume_interrupted / _resume_output /
  _replay_scan_on_startup（含 _scan_local/_parse_history 数据源，
  epoch ms→s 归一与多字段名兼容原样保留）/ _handle_mr_replay_cmd：
  改为收 bot 句柄的模块级协程（原 WSBot 方法体，行为不变）。

依赖方向：仅支撑域（eabot.state / eabot.behavior / eabot.gateway /
eabot.template / eabot.validators）；禁止 import earobot（DTC-701/702）。
earobot 侧经 init() 注入 _live/BEHAVIOR_FORMATS 等装配期依赖。
"""
import asyncio
import json
import re
import time
from datetime import datetime, timedelta

from eabot import behavior as _behavior
from eabot import state as _state
from eabot.gateway import _query_group_history
from eabot.template import render as _render_tpl
from eabot.validators import valid_account

# ── 装配点（earobot.py import 时注入；eabot 不反向依赖 earobot） ──
_LIVE = None              # earobot._live（配置热加载读取）
_BOT_DISPLAY_NAME = None  # earobot._bot_display_name
_BEHAVIOR_FORMATS = {}    # earobot.BEHAVIOR_FORMATS（模块级模板 dict）
_CONFIG = {}              # earobot.CFG（静态快照：account_patterns 等）
_RECORDS_DIR = None       # earobot.RECORDS_DIR（chat.jsonl 所在目录）
_SELF_SENDER = ""         # earobot.SELF_SENDER（bot 自身账号）
_GROUP_BEHAVIOR = None    # earobot._group_behavior
_GROUP_BEHAVIORS = None   # earobot._group_behaviors


def init(*, live, bot_display_name, behavior_formats, config, records_dir,
         self_sender, group_behavior, group_behaviors) -> None:
    """入口装配点：注入配置读取/模板/路径等 earobot 侧依赖。"""
    global _LIVE, _BOT_DISPLAY_NAME, _BEHAVIOR_FORMATS, _CONFIG
    global _RECORDS_DIR, _SELF_SENDER
    global _GROUP_BEHAVIOR, _GROUP_BEHAVIORS
    _LIVE = live
    _BOT_DISPLAY_NAME = bot_display_name
    _BEHAVIOR_FORMATS = behavior_formats
    _CONFIG = config
    _RECORDS_DIR = records_dir
    _SELF_SENDER = self_sender
    _GROUP_BEHAVIOR = group_behavior
    _GROUP_BEHAVIORS = group_behaviors


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _classify_resume_action(mode: str, stage2_exists: bool,
                            slot_free: bool) -> str:
    """三十四章纯函数：中断恢复分流。返回 notify/output/requeue/skip。

    - mode=notify_only → notify（仅通知）
    - 名额已满 → skip（仅通知"请重发"）
    - stage2 已产出 → output（产出续跑，不走队列）
    - 否则 → requeue（整体重新排队）
    """
    if str(mode or "").strip().lower() == "notify_only":
        return "notify"
    if not slot_free:
        return "skip"
    return "output" if stage2_exists else "requeue"


def _classify_resume_scan(entry: dict | None,
                          pending_steps: dict | None) -> str:
    """三十五章纯函数：重启补检扫描的单条 MR 判定。

    - entry 为 None/空 → "review"（从未处理，补检）
    - status == "running" → "resume"（中断残留，交三十四章恢复流程）
    - status == "fail" → "review"（失败补检一次）
    - status == "done" 且 pending_steps 全部为 ok → "skip"
    - status == "done" 但 pending_steps 有未完成项 → "review"（产出没走完）
    - 其他 → "review"

    pending_steps 为 STATE["mr_output_pending"][key]["steps"] 结构
    {step: {"ok": bool, ...}} 或 None（也兼容实际落盘的 {step: "ok"/"fail"}）。
    """
    import os
    if not entry:
        return "review"
    status = str(entry.get("status") or "").strip().lower()
    if status == "running":
        # 2026-11-23 实盘 bug：重启扫描把**本进程刚启动、正在跑**的检视
        # 误判为"上次重启残留"又入队一次（「前面还有 0 个」却排队）。
        # 用落盘的 pid 区分：同 pid = 本进程在跑 → 跳过；否则才是残留。
        try:
            if str(entry.get("pid") or "") == str(os.getpid()):
                return "skip"
        except Exception:
            pass
        return "resume"
    if status == "fail":
        return "review"
    if status == "done":
        for v in (pending_steps or {}).values():
            if isinstance(v, dict):
                ok = bool(v.get("ok"))
            elif isinstance(v, str):
                ok = v.strip().lower() == "ok"
            else:
                ok = bool(v)
            if not ok:
                return "review"  # 产出没走完（存在未完成/失败步骤）
        return "skip"  # done 且产出完整（含 steps 为空）
    return "review"


def _review_inject_allow(now_ts: float, window: list, max_per_min: int = 5,
                         span_sec: float = 60.0) -> tuple:
    """三十四章纯函数：/review 注入频控。返回 (allowed, new_window)。

    window 为按时间升序的历史时间戳列表；滑动窗口内超过 max_per_min 次则拒绝。
    """
    cutoff = now_ts - span_sec
    new_window = [t for t in window if t >= cutoff]
    if len(new_window) >= max(1, int(max_per_min)):
        return False, new_window
    new_window.append(now_ts)
    return True, new_window


def collect_resume_pending() -> list:
    """三十四章：重启孤儿收集（原 WSBot.__init__ 内联，装配时调用）。

    上次运行中（status=running）的检视标记为 interrupted 并收集，
    实际恢复延迟到 WS 认证成功后（_resume_interrupted）。
    """
    pending: list[dict] = []
    try:
        _running = [k for k, v in
                    (_state.STATE.get("mr_reviews") or {}).items()
                    if isinstance(v, dict) and v.get("status") == "running"]
        if _running:
            def _mark_interrupted(cur):
                cur = cur if isinstance(cur, dict) else {}
                for k, v in cur.items():
                    if isinstance(v, dict) and v.get("status") == "running":
                        v["status"] = "interrupted"
                        v["interrupted_at"] = now()
                        pending.append(dict(v) | {"key": k})
                return cur
            _state.update("mr_reviews", _mark_interrupted)
            print(f"[{now()}] [MR检视] 重启孤儿清理: {len(_running)} 条 running → interrupted"
                  f"（待恢复，认证后执行）")
    except Exception as _e:
        print(f"[{now()}] [MR检视] 孤儿清理失败: {type(_e).__name__}: {_e}")
    return pending


async def _notify_resume(bot, gid: str, msg_id: str, trigger: str,
                         url: str, action: str, entry: dict) -> None:
    """三十四章：恢复通知双通道（群内引用回复 + 私信触发人）。失败不抛。"""
    _defaults = {
        "mr_resume_output":
            "🔄 {{mr_url}} 因 bot 重启中断（分析已完成），已自动续跑产出，完成后照常回帖",
        "mr_resume_requeue":
            "🔄 {{mr_url}} 因 bot 重启中断，已重新排队检视，完成后照常回帖",
        "mr_resume_limit":
            "🔄 {{mr_url}} 因 bot 重启中断，本次恢复名额已满，请稍后重发一次检视请求",
        "mr_resume_notify_only":
            "🔄 {{mr_url}} 因 bot 重启中断（恢复模式为仅通知），请重发一次检视请求",
    }
    key = {"output": "mr_resume_output", "requeue": "mr_resume_requeue",
           "skip": "mr_resume_limit",
           "notify": "mr_resume_notify_only"}.get(action,
                                                  "mr_resume_notify_only")
    text = _render_tpl(_BEHAVIOR_FORMATS.get(key, _defaults[key]),
                       {"mr_url": url, "bot": _BOT_DISPLAY_NAME()})
    try:
        if gid and msg_id and not str(msg_id).startswith("inject-"):
            await bot.send_reply_with_quote(gid, msg_id, text)
        elif gid:
            await bot.send_group_message(text, gid)
    except Exception as e:
        print(f"[{now()}] [恢复] 群通知失败 mr={url}: {type(e).__name__}: {e}")
    if trigger and str(trigger) != str(gid):
        try:
            await bot.send_group_message(
                f"📩 你的 MR 检视因 bot 重启中断，已按策略处理：{url}", trigger)
        except Exception as e:
            print(f"[{now()}] [恢复] 私信通知失败 trigger={trigger}: {e}")


async def _resume_mr_queue(bot) -> None:
    """二十三章：重启恢复——延迟后继续调度持久化的队列（过滤过期项）。"""
    try:
        await asyncio.sleep(10)
        print(f"[{now()}] [MR队列] 恢复队列 条数={len(bot._mr_queue)}")
        await bot._drain_mr_queue()
    except Exception as e:
        print(f"[{now()}] [MR队列] 恢复调度异常: {type(e).__name__}: {e}")


async def _resume_interrupted(bot) -> None:
    """三十四章：恢复重启时中断的检视（__init__ 已收集 bot._resume_pending）。

    分流（配置 mr_review_resume_mode，上限 mr_review_resume_max）：
    - analysis_stage2.json 已产出 → 产出续跑（不走队列，_resume_output）
    - 无 stage2 → 重新入队（_enqueue_mr 正式流程，回执"⏳ 已排队"）
    - notify_only → 仅通知不恢复
    通知双通道：私信触发人 + 群内引用回复原消息。
    """
    try:
        await asyncio.sleep(12)  # 等 _resume_mr_queue 先行（其 sleep 10s）
    except Exception:
        pass
    pend = list(bot._resume_pending)
    bot._resume_pending = []
    if not pend:
        return
    mode = str(_LIVE("mr_review_resume_mode", "auto") or "auto").strip().lower()
    max_n = int(_LIVE("mr_review_resume_max", 3))
    print(f"[{now()}] [恢复] 中断检视 {len(pend)} 条 mode={mode} 上限={max_n}")
    slot = 0
    for entry in pend:
        try:
            key = str(entry.get("key") or "")
            repo, mid = key.rsplit("#", 1)
            gid = str(entry.get("group_id") or "").removeprefix("g:")
            rid = str(entry.get("receiver_id") or "") or gid
            msg_id = str(entry.get("msg_id") or "")
            trigger = str(entry.get("trigger_by") or "")
            url = str(entry.get("mr_url") or "") or (
                f"https://codehub-g.huawei.com/{repo}/merge_requests/{mid}")
            stage2 = (_behavior.product_coordinator_path(repo, mid).parent
                      / "analysis_stage2.json")
            try:
                stage2_exists = stage2.exists()
            except Exception:
                stage2_exists = False
            action = _classify_resume_action(mode, stage2_exists, slot < max_n)
            # R-02（2026-11-23 codecheck 复检）：_notify_resume 为 async 协程，
            # 原实现 4 处裸调用（无 await/create_task）——协程从未被调度，
            # DD-003 的恢复双通道通知（群引用回复 + 私信触发人）从未真正
            # 发送（基线 earobot.py L5197/5201/5205/5209 同款存量缺陷）。
            # 统一改 create_task 派发（与 _resume_output/_enqueue_mr 一致）。
            if action == "notify":
                asyncio.create_task(_notify_resume(
                    bot, gid, msg_id, trigger, url, "notify_only", entry))
                continue
            if action == "skip":
                asyncio.create_task(_notify_resume(
                    bot, gid, msg_id, trigger, url, "skip", entry))
                continue
            slot += 1
            if action == "output":
                asyncio.create_task(_notify_resume(
                    bot, gid, msg_id, trigger, url, "output", entry))
                asyncio.create_task(_resume_output(bot, entry))
            else:  # requeue
                asyncio.create_task(_notify_resume(
                    bot, gid, msg_id, trigger, url, "requeue", entry))
                asyncio.create_task(bot._enqueue_mr(
                    trigger, gid, url, repo, mid, msg_id,
                    f"补检 {mid}", force_recheck=True,
                    reason="重启中断恢复"))
            def _mark_resumed(root):
                root = root if isinstance(root, dict) else {}
                root[key] = {**(root.get(key) or {}), "resume_action": action,
                             "resumed_at": now()}
                return root
            _state.update("mr_reviews", _mark_resumed)
        except Exception as e:
            print(f"[{now()}] [恢复] 处理中断条目失败: {type(e).__name__}: {e}")


async def _resume_output(bot, entry: dict) -> None:
    """三十四章：agent 分析已完成（stage2 存在）的中断任务——只重跑产出阶段。

    复用二十四章产出事务（幂等跳过已完成步骤）；完成后按正常路径收尾：
    state 落盘 done + 表情 + 群回执（mr_review_done 模板）。
    """
    key = str(entry.get("key") or "")
    try:
        repo, mid = key.rsplit("#", 1)
        gid = str(entry.get("group_id") or "").removeprefix("g:")
        rid = str(entry.get("receiver_id") or "") or gid
        msg_id = str(entry.get("msg_id") or "")
        trigger = str(entry.get("trigger_by") or "")
        url = str(entry.get("mr_url") or "") or (
            f"https://codehub-g.huawei.com/{repo}/merge_requests/{mid}")
        task = _behavior.MRReviewTask(
            mr_url=url, repo=repo, mr_id=mid, trigger_by=trigger,
            group_id=f"g:{gid}", msg_id=msg_id, receiver_id=rid,
            depth=str(entry.get("depth") or "full"),
            is_recheck=bool(entry.get("is_recheck")),
            recheck_seq=int(entry.get("recheck_seq") or 0))
        coord = _behavior.product_coordinator_path(repo, mid)
        risk = _behavior.read_product_risk(coord) \
            or str(entry.get("risk_level") or "")
        if not risk:
            print(f"[{now()}] [恢复] {key} coordinator 无 risk_level，"
                  f"降级为整体重排队")
            await bot._enqueue_mr(trigger, gid, url, repo, mid, msg_id,
                                  f"补检 {mid}", force_recheck=True,
                                  reason="重启中断恢复(无结论)")
            return
        try:  # 与正常路径一致：结论回写 coordinator（unknown 防护）
            _cd = json.loads(coord.read_text(encoding="utf-8"))
            _cd["risk_level"] = risk
            coord.write_text(json.dumps(_cd, ensure_ascii=False, indent=2),
                             encoding="utf-8")
        except Exception:
            pass
        output = await bot._execute_mr_output(task, coord)
        emoji_map = dict(_LIVE("mr_review_emoji_map", {}) or {})
        emoji_name = _behavior.map_risk_emoji(risk)
        emoji_id = _behavior.emoji_payload(emoji_name)
        if emoji_id:
            await bot.send_emoji_reply(rid, msg_id, emoji_id)
        tpl = _BEHAVIOR_FORMATS.get(
            "mr_review_done",
            "🤖【{bot}】MR 检视完成：{mr_url} 结论 {risk_level}")
        text = _render_tpl(tpl, {
            "bot": _BOT_DISPLAY_NAME(), "mr_url": url,
            "mr_id": mid, "risk_level": risk,
            "emoji": emoji_name, "error": ""})
        if output.get("partial"):
            text += (f"\n（⚠️ 部分产出失败：{'、'.join(output['partial'])}"
                     "——下次重检会自动重做）")
        text += "\n（⚡ bot 重启中断恢复：产出续跑完成）"
        if str(msg_id or "").startswith("inject-") or not msg_id:
            await bot.send_group_message(text, rid)
        else:
            await bot.send_reply_with_quote(rid, msg_id, text)
        bot._mr_tasks[key] = {**bot._mr_tasks.get(key, {}),
                              "status": "done", "risk_level": risk,
                              "finished_ts": time.time()}
        def _mark_done(root):
            root = root if isinstance(root, dict) else {}
            root[key] = {**(root.get(key) or {}), "status": "done",
                         "risk_level": risk, "finished_ts": time.time()}
            return root
        _state.update("mr_reviews", _mark_done)
        print(f"[{now()}] [恢复] {key} 产出续跑完成 risk={risk} "
              f"output={output}")
    except Exception as e:
        print(f"[{now()}] [恢复] {key} 产出续跑失败: {type(e).__name__}: {e}")
        try:
            def _mark_fail(root):
                root = root if isinstance(root, dict) else {}
                root[key] = {**(root.get(key) or {}), "status": "fail",
                             "finished_ts": time.time()}
                return root
            _state.update("mr_reviews", _mark_fail)
        except Exception:
            pass


async def _replay_scan_on_startup(bot) -> None:
    """三十五章：重启后补检扫描（窗口内全部 MR 链接 × state 四类异常判定）。

    数据源：本地 chat.jsonl（主）+ 可选网关历史消息（mr_resume_scan_history）。
    对窗口内每个非 bot 消息的每个 MR 链接调 _classify_resume_scan：
    - skip → 跳过
    - resume → 交三十四章 _resume_interrupted 恢复（复制 state 条目）
    - review → 补检（回执 mr_replay_scan_ack + _start_mr_review）
    幂等 state.mr_replay.done_msg_ids（上限 100）；单轮补检上限
    mr_replay_max_per_scan；延迟 30s 不阻塞消息泵。
    """
    def _scan_local(g: str) -> list:
        """数据源①：本地 chat.jsonl 窗口内全部含 MR 链接的非 bot 消息。"""
        start_str = start_dt.strftime("%Y-%m-%d %H:%M:%S")
        target_key = f"g:{g}"
        me = (_SELF_SENDER or "").strip().lower()
        out = []
        bad = 0
        try:
            with open(_RECORDS_DIR / "chat.jsonl", "r",
                      encoding="utf-8", errors="replace") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                    except Exception:
                        bad += 1
                        continue
                    if rec.get("chatKey") != target_key:
                        continue
                    if str(rec.get("ts") or "") < start_str:
                        continue
                    sender = str(rec.get("sender") or "")
                    if me and sender.strip().lower() == me:
                        continue
                    mid = str(rec.get("msgId") or "")
                    if not mid:
                        continue
                    content = str(rec.get("content") or "")
                    quoted = str(rec.get("quoted") or "")
                    links = (_behavior.extract_mr_links(content)
                             or _behavior.extract_mr_links(quoted))
                    if not links:
                        continue
                    out.append({"group_id": g, "msgId": mid,
                                "sender": sender, "text": content,
                                "links": links})
        except OSError:
            return []
        if bad:
            _behavior._log_jsonl_bad_lines(_RECORDS_DIR / "chat.jsonl", bad)
        return out

    def _parse_history(g: str) -> list:
        """数据源②：网关历史消息（serverSendTime 窗口内 + content 含链接）。"""
        out = []
        for it in (_query_group_history(g) or []):
            if not isinstance(it, dict):
                continue
            raw_ts = (it.get("serverSendTime") or it.get("sendTime")
                      or it.get("timestamp") or it.get("ts") or 0)
            try:
                ts = float(raw_ts)
            except (TypeError, ValueError):
                ts = 0.0
            if ts > 1e11:  # epoch ms → 秒
                ts /= 1000.0
            if ts and ts < start_ts:
                continue
            sender = str(it.get("sender") or it.get("senderAccount")
                         or it.get("from") or "")
            if _SELF_SENDER and sender.strip().lower() == \
                    _SELF_SENDER.strip().lower():
                continue
            mid = str(it.get("msgId") or it.get("messageId")
                      or it.get("id") or "")
            if not mid:
                continue
            content = str(it.get("content") or "")
            links = _behavior.extract_mr_links(content)
            if not links:
                continue
            out.append({"group_id": g, "msgId": mid,
                        "sender": sender, "text": content,
                        "links": links})
        return out

    try:
        await asyncio.sleep(30)  # 等待状态就绪，不阻塞消息泵
        minutes = int(_LIVE("mr_replay_scan_minutes", 10))
        max_n = int(_LIVE("mr_replay_max_per_scan", 3))
        start_dt = datetime.now() - timedelta(minutes=max(1, minutes))
        start_ts = start_dt.timestamp()
        replay = _state.STATE.setdefault("mr_replay", {})
        done_set = {str(x) for x in (replay.get("done_msg_ids") or [])}
        loop = asyncio.get_event_loop()

        # 扫描群范围：mr_resume_scan_groups 优先，空=全部 mr_review 群
        configured = [str(g) for g in
                      (_LIVE("mr_resume_scan_groups", ()) or ())]
        if configured:
            groups = configured
        else:
            groups = [str(g) for g in (_LIVE("group_ids", ()) or ())
                      if _GROUP_BEHAVIOR(str(g)) == "mr_review"]
            if not groups:
                groups = [g for g in (_GROUP_BEHAVIORS() or {})
                          if _GROUP_BEHAVIOR(g) == "mr_review"]

        # 数据源①：本地 chat.jsonl（按 msgId 去重）
        candidates, seen_ids = [], set()
        for g in groups:
            for c in await loop.run_in_executor(None, _scan_local, g):
                if c["msgId"] in seen_ids:
                    continue
                seen_ids.add(c["msgId"])
                candidates.append(c)

        # 数据源②：可选网关历史消息（覆盖未到达的消息）
        if bool(_LIVE("mr_resume_scan_history", False)):
            for g in groups:
                for c in await loop.run_in_executor(None, _parse_history, g):
                    if c["msgId"] in seen_ids:
                        continue
                    seen_ids.add(c["msgId"])
                    candidates.append(c)

        hit = skipped = started = resumed = 0
        resume_added = False
        pending_list = bot._resume_pending
        existing_resume = {str(e.get("key") or "") for e in pending_list}
        for c in candidates:
            if c["msgId"] in done_set:
                continue
            for (mr_url, repo, mr_id) in c["links"]:
                key = f"{repo}#{mr_id}"
                entry = (_state.STATE.get("mr_reviews") or {}).get(key)
                pending = ((_state.STATE.get("mr_output_pending") or {})
                           .get(key) or {}).get("steps")
                action = _classify_resume_scan(entry, pending)
                if action == "skip":
                    skipped += 1
                    continue
                hit += 1
                if action == "resume":
                    # 交三十四章恢复：复制 state 条目进 _resume_pending（若不在）
                    if key not in existing_resume:
                        pending_list.append(dict(entry) | {"key": key})
                        existing_resume.add(key)
                        resume_added = True
                    done_set.add(c["msgId"])
                    resumed += 1
                    continue
                # action == "review"：补检（entry 存在=重检，否则首检）
                if started >= max_n:
                    print(f"[{now()}] [补检] 超过单轮上限 {max_n}，"
                          f"待下次/人工: mr={key} msgId={c['msgId']}")
                    continue
                try:
                    tpl = _BEHAVIOR_FORMATS.get(
                        "mr_replay_scan_ack",
                        "🤖【{{bot}}】检测到未处理的检视请求，已自动补检：{{mr_url}}")
                    await bot.send_reply_with_quote(
                        c["group_id"], c["msgId"],
                        _render_tpl(tpl, {"bot": _BOT_DISPLAY_NAME(),
                                          "mr_url": mr_url}))
                except Exception as e:
                    print(f"[{now()}] [补检] 回执失败 mr={key}: "
                          f"{type(e).__name__}: {e}")
                await bot._start_mr_review(
                    c["sender"], c["group_id"], mr_url, repo, mr_id,
                    c["msgId"], c["text"],
                    force_recheck=bool(entry), send_emoji=False)
                done_set.add(c["msgId"])
                started += 1
        if resume_added:
            # 单条/多条统一触发一次三十四章恢复流程
            asyncio.create_task(_resume_interrupted(bot))
        def _save_replay(root):
            root = root if isinstance(root, dict) else {}
            root["done_msg_ids"] = list(done_set)[-100:]
            return root
        _state.update("mr_replay", _save_replay)
        print(f"[{now()}] [补检] 启动扫描 范围={minutes}分钟 "
              f"群={len(groups)} 候选={len(candidates)} 命中={hit} "
              f"跳过={skipped} 恢复={resumed} 补检={started}"
              + ("（含网关历史）"
                 if bool(_LIVE("mr_resume_scan_history", False)) else ""))
    except Exception as e:
        print(f"[{now()}] [补检] 启动扫描异常: {type(e).__name__}: {e}")


async def _handle_mr_replay_cmd(bot, sender: str, group_id: str, text: str,
                                msg_id: str, quoted: str = "",
                                reply_to: str = "") -> bool:
    """二十章：管理员补检命令（存量消息补触发）。

    模式：`补检 <msgId>` / `补检 <工号>` / `补检`（引用一条消息）/
    `补检|补跑|重检|复检|检视 <MR编号>`。
    返回 True 表示命令已处理（含拒绝提示）。
    """
    # 带链接的消息交给 _handle_mr_link（含私聊正式流程），避免被命令分支吞掉
    if _behavior.extract_mr_links(text or ""):
        return False
    # 询问命令用法（「补检是什么意思」）不当作命令执行
    if re.search(r"是什么意思|怎么用|如何用|怎么弄", text or ""):
        return False
    num_m = _behavior.MR_NUM_CMD_RE.match(text or "")
    if not num_m and not _behavior.REPLAY_CMD_RE.search(text or ""):
        return False
    ack_to = reply_to or group_id
    allowed = bot._mr_progress_allowed(group_id)
    if not allowed or sender.lower() not in allowed:
        tpl = _BEHAVIOR_FORMATS.get(
            "mr_progress_denied",
            "🔒 MR 检视进度查询仅对管理员开放（本群管理员：{{admins}}）")
        await bot.send_reply_with_quote(ack_to, msg_id, _render_tpl(
            tpl, {"admins": "、".join(allowed) if allowed else "未配置"}))
        print(f"[{now()}] [补检] 拒绝非管理员 sender={sender} 群={group_id}")
        return True

    arg = _behavior.REPLAY_CMD_RE.sub(" ", text or "")
    arg = re.sub(r"@\S+", " ", arg).strip()
    mr_num = num_m.group(2) if num_m else (
        arg if (arg.isdigit() and len(arg) < 10) else "")
    source = ""
    if mr_num:
        target_links, err = bot._resolve_mr_number(mr_num, group_id)
        if err:
            await bot.send_reply_with_quote(
                ack_to, msg_id, f"🤖【{_BOT_DISPLAY_NAME()}】{err}")
            return True
        source = "mrnum"
    elif arg.isdigit():
        rec = _behavior.find_chat_msg(_RECORDS_DIR / "chat.jsonl", group_id, arg)
        if not rec:
            await bot.send_reply_with_quote(
                ack_to, msg_id,
                f"🤖【{_BOT_DISPLAY_NAME()}】未找到该消息（msgId={arg}，需本群、非 bot 消息）。")
            return True
        target_links = (_behavior.extract_mr_links(rec["content"])
                        or _behavior.extract_mr_links(rec["quoted"]))
        if not target_links:
            await bot.send_reply_with_quote(
                ack_to, msg_id,
                f"🤖【{_BOT_DISPLAY_NAME()}】该消息未包含 MR 链接，无法定位。")
            return True
        source = "msgId"
    elif arg and valid_account(arg, _CONFIG.get("account_patterns")):
        targets = _behavior.find_open_review_targets(bot._mr_state(), arg)
        if len(targets) == 1:
            k0 = targets[0][0]
            r0, id0 = k0.rsplit("#", 1)
            target_links = [(f"https://codehub-g.huawei.com/{r0}/merge_requests/{id0}",
                             r0, id0)]
        elif not targets:
            await bot.send_reply_with_quote(
                ack_to, msg_id,
                f"🤖【{_BOT_DISPLAY_NAME()}】未找到 {arg} 触发过、结论为叉的 MR。")
            return True
        else:
            listing = "、".join(k for k, _ in targets[:5])
            await bot.send_reply_with_quote(
                ack_to, msg_id,
                f"🤖【{_BOT_DISPLAY_NAME()}】找到多个未闭环 MR：{listing}——请指明编号。")
            return True
        source = "sender"
    else:
        target_links = _behavior.extract_mr_links(quoted or "")
        if not target_links:
            await bot.send_reply_with_quote(
                ack_to, msg_id,
                f"🤖【{_BOT_DISPLAY_NAME()}】请提供 MR 编号（如：补检 184）、"
                "msgId、工号，或引用一条含 MR 链接的消息。")
            return True
        source = "quote"

    # 多链接：msgId/引用模式可能定位到多个 MR，逐个受理
    keys = [f"{r}#{m}" for _u, r, m in target_links]
    rechecks = [(bot._mr_entry(k) or {}).get("status") == "done" for k in keys]
    print(f"[{now()}] [补检] 命令 来源={source} 定位 {len(keys)} 个 MR: "
          + ",".join(f"{k}({'重检' if rc else '首检'})"
                     for k, rc in zip(keys, rechecks))
          + f" sender={sender}")
    urls = "\n".join(u for u, _r, _m in target_links)
    mode = ("重新检视" if all(rechecks) else
            "首次检视" if not any(rechecks) else "混合")
    tpl = _BEHAVIOR_FORMATS.get(
        "mr_replay_ack",
        "🤖【{{bot}}】已受理补检（{{count}} 个，{{mode}}）：\n{{mr_url}}，结果稍后推送。")
    await bot.send_reply_with_quote(ack_to, msg_id, _render_tpl(tpl, {
        "bot": _BOT_DISPLAY_NAME(), "mr_url": urls,
        "count": len(keys), "mode": mode}))
    for (mr_url, repo, mr_id), rc in zip(target_links, rechecks):
        entry = bot._mr_entry(f"{repo}#{mr_id}") or {}
        review_group = str(entry.get("group_id") or "") or ack_to
        review_msg = msg_id if review_group == ack_to else ""
        await bot._start_mr_review(
            sender, review_group, mr_url, repo, mr_id, review_msg, text,
            force_recheck=rc, send_emoji=False)
    return True

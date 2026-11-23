# -*- coding: utf-8 -*-
"""mr-review / service 子模块（T08 / DD-004）：MR 检视执行链。

自 earobot.py 原位搬迁（行为不变，[MR检视]/[MR队列]/[复检覆盖]/[知识库]/
[自动关闭]/[Discussion] 日志文案不变）：
- _handle_mr_link（引用多链接提取回归面保留）/ _start_mr_review / _run_mr_review /
  _execute_mr_output（note/discussion/notify 三步骤 + _step 重试）；
- 排队族：_mr_queue_save / _mr_queue_expire / _mr_queue_position / _enqueue_mr /
  _drain_mr_queue / _mr_queue_status_text；
- _resolve_mr_number（state 经参数显式化：WSBot 薄委托传 earobot.STATE）。

改为收 bot 句柄的模块级协程/函数（原 WSBot 方法体，行为不变）；
并发控制维持 agent_client 层（_mr_repo_busy 语义不变，经 bot 句柄调用）。
依赖方向：仅支撑域（eabot.state/behavior/template）；禁止 import earobot。
"""
import asyncio
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

from eabot import behavior as _behavior
from eabot import state as _state
from eabot.template import render as _render_tpl

# ── 装配点（earobot.py import 时注入；eabot 不反向依赖 earobot） ──
_LIVE = None              # earobot._live
_BOT_DISPLAY_NAME = None  # earobot._bot_display_name
_BEHAVIOR_FORMATS = {}     # earobot.BEHAVIOR_FORMATS
_PROMPTS = None            # earobot.PROMPTS（PromptStore 实例）
_ASK_AGENT = None          # earobot.ask_agent（agent 调用层）
_RECORDS_DIR = None        # earobot.RECORDS_DIR（chat.jsonl 所在目录）


def init(*, live, bot_display_name, behavior_formats, prompts,
         ask_agent, records_dir) -> None:
    """入口装配点：注入配置读取/模板/prompt/agent 调用等 earobot 侧依赖。"""
    global _LIVE, _BOT_DISPLAY_NAME, _BEHAVIOR_FORMATS
    global _PROMPTS, _ASK_AGENT, _RECORDS_DIR
    _LIVE = live
    _BOT_DISPLAY_NAME = bot_display_name
    _BEHAVIOR_FORMATS = behavior_formats
    _PROMPTS = prompts
    _ASK_AGENT = ask_agent
    _RECORDS_DIR = records_dir


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


async def _execute_mr_output(bot, task, coord: Path) -> dict:
    """两阶段提交的阶段 2：bot 统一执行检视产出（Note/Discussion/通知）。

    agent 只做分析与本地报告（Stage 0-3，prompt 禁止 Stage 4/5）；产出
    在这里统一执行——可观察、可重试、为撤回取消（二期）预留拦截点。
    """
    results = {"note": False, "discussion": False, "notify": False}
    loop = asyncio.get_event_loop()
    skill_dir = Path(_LIVE("mr_review_skill_dir", "")
                     or Path.home() / ".cac" / "skills" / "mr-reviewer")
    py = sys.executable
    cfg = str(Path.home() / ".mr-reviewer" / "config.json")
    safe_repo = task.repo.replace("/", "_")

    def _run(cmd: list) -> subprocess.CompletedProcess:
        return subprocess.run(cmd, capture_output=True, text=True,
                              encoding="utf-8", errors="replace",
                              timeout=120, cwd=str(skill_dir))

    def _tail(p: subprocess.CompletedProcess) -> str:
        out = ((p.stderr or "").strip() or (p.stdout or "").strip())
        return out[-300:] if out else ""

    # 二十四章：产出事务——记录意图（state）+ 每步幂等（已完成跳过）+ 失败重试 1 次
    _new_seq = int(task.recheck_seq or 0)

    # 关键：复检轮次变化时必须重置幂等状态——否则上一轮标记 ok 的步骤
    # （Note/通知）会被跳过，导致新复检不发布任何新评论（实盘 171：18:02
    # 复检 Note=✓ 但 MR 评论区没有新 Note）
    def _init_pending(root):
        root = root if isinstance(root, dict) else {}
        pending = root.setdefault(task.dedup_key, {})
        if int(pending.get("seq") or -1) != _new_seq:
            pending["steps"] = {}
        pending.update({"seq": _new_seq, "ts": time.time()})
        pending.setdefault("steps", {})
        return root

    pending_root = _state.update("mr_output_pending", _init_pending)
    pending = pending_root[task.dedup_key]

    async def _step(name: str, fn, retries: int = 1) -> bool:
        if pending["steps"].get(name) == "ok":
            return True
        ok = False
        for attempt in range(retries + 1):
            try:
                ok = bool(await fn())
            except Exception as e:
                print(f"[{now()}] [MR检视] 产出步骤异常 {name}: "
                      f"{type(e).__name__}: {e}")
                ok = False
            if ok:
                break
            if attempt < retries:
                await asyncio.sleep(2)

        def _mark_step(root):
            root = root if isinstance(root, dict) else {}
            root.setdefault(task.dedup_key, {}).setdefault(
                "steps", {})[name] = "ok" if ok else "fail"
            return root

        _state.update("mr_output_pending", _mark_step)
        return ok

    # 二十六章：复检 Note 复用同一条（PUT 更新）——已记录 note id 时不再删除；
    # 仅在首次（无可复用 Note）时清理历史残留的旧复检 Note
    _entry_now = bot._mr_entry(task.dedup_key) or {}
    if (task.is_recheck and bool(_LIVE("mr_recheck_note_overwrite", True))
            and not _entry_now.get("recheck_note_id")):
        try:
            _entry = _entry_now
            _del = await loop.run_in_executor(
                bot._mr_executor, bot._delete_old_recheck_notes,
                task.repo, task.mr_id, _entry)
            print(f"[{now()}] [复检覆盖] 删除旧复检 Note "
                  f"成功={_del.get('deleted')} 失败={_del.get('failed')}")
            # 删不掉（平台限制：有回复的评论不可删）→ 复用该条，避免每轮新增一份
            _failed_ids = _del.get("failed_ids") or []
            if _failed_ids:
                _adopt = int(_failed_ids[0])

                def _adopt_note(root):
                    root = root if isinstance(root, dict) else {}
                    root.setdefault(task.dedup_key, {})["recheck_note_id"] = _adopt
                    return root

                _state.update("mr_reviews", _adopt_note)
                print(f"[{now()}] [复检覆盖] 旧复检 Note 无法删除，"
                      f"改为复用 note={_adopt}")
        except Exception as e:
            print(f"[{now()}] [复检覆盖] 删除异常: {type(e).__name__}: {e}")

    # ① Note（概要 + 风险详情；risk_level 已由 agent Stage 3 回写 coordinator）
    async def _do_note() -> bool:
        # 十八章：重检时把 recheck_seq 写入 coordinator 顶层，Note 渲染"🔄 重新检视 #N"
        if task.is_recheck and task.recheck_seq:
            coord_data = json.loads(coord.read_text(encoding="utf-8"))
            coord_data["recheck_seq"] = task.recheck_seq
            coord.write_text(json.dumps(coord_data, ensure_ascii=False, indent=2),
                             encoding="utf-8")
        # 二十六章：复检 Note 复用同一条——有记录则 PUT 更新，永远只有一份
        _existing_note_id = None
        if task.is_recheck:
            _st = (_state.STATE.get("mr_reviews") or {}).get(task.dedup_key) or {}
            _existing_note_id = _st.get("recheck_note_id")
        _cmd = [py, str(skill_dir / "scripts" / "4-submit-review" / "mr_note_poster.py"),
                "--repo", safe_repo, "--mrId", task.mr_id,
                # 二十八章：Note 详略模式（行级风险只留索引，非行级保留详情）
                "--noteMode", str(_LIVE("mr_note_detail_mode", "auto")),
                "--maxItems", str(int(_LIVE("mr_note_max_items", 20)))]
        if _existing_note_id:
            _cmd += ["--noteId", str(_existing_note_id)]
        p = await loop.run_in_executor(bot._mr_executor, _run, _cmd)
        if p.returncode != 0 and _existing_note_id:
            # 复用的 Note 已被人工删除/失效（404）→ 退回新建，避免复检永远发不出 Note
            _e0 = _tail(p)
            if "404" in _e0 or "not found" in _e0.lower():
                print(f"[{now()}] [复检覆盖] 复用 Note {_existing_note_id} 已失效，改为新建")
                _existing_note_id = None
                _cmd = _cmd[:-2]
                p = await loop.run_in_executor(bot._mr_executor, _run, _cmd)
        if p.returncode == 0:
            # 记录 Note id（新建或更新后都记录），下次复检直接更新同一条
            if task.is_recheck:
                try:
                    _m = re.search(r"\[NOTE_ID\]\s*(\d+)",
                                   (p.stdout or "") + (p.stderr or ""))
                    _new_id = int(_m.group(1)) if _m else _existing_note_id
                    if _new_id:
                        def _record_note(root):
                            root = root if isinstance(root, dict) else {}
                            root.setdefault(task.dedup_key, {})["recheck_note_id"] = \
                                int(_new_id)
                            return root
                        _state.update("mr_reviews", _record_note)
                        print(f"[{now()}] [复检覆盖] Note id={_new_id}"
                              f"（{'更新' if _existing_note_id else '新建'}）")
                except Exception as e:
                    print(f"[{now()}] [复检覆盖] 记录 Note id 异常: "
                          f"{type(e).__name__}: {e}")
            return True
        _note_err = _tail(p)
        print(f"[{now()}] [MR检视] Note 失败: {_note_err}")
        if "merged" in _note_err:
            # 检视期间 MR 已被人工合并：CodeHub 拒绝写意见（403），Discussion 也必然失败
            results["merged_skip"] = True
        return False

    results["note"] = await _step("note", _do_note)

    # ② mr_risks.json（缺失则补生成）→ ③ Discussion（按 send_discussion_level）
    async def _do_discussion() -> bool:
        if results.get("merged_skip"):
            print(f"[{now()}] [MR检视] MR 已合并，跳过 Discussion")
            return True
        risks_file = coord.parent / "mr_risks.json"
        if not risks_file.exists():
            risks_file = await loop.run_in_executor(
                bot._mr_executor, bot._build_mr_risks_file, coord.parent)
            if risks_file is None:
                return True  # stage2 缺失：跳过 Discussion（视为完成）
        # 二十六章：复检时剔除「已关闭位置」的重复风险（防反复重提同一 issue）
        if task.is_recheck:
            try:
                _filtered = await loop.run_in_executor(
                    bot._mr_executor, bot._filter_closed_risks,
                    task.repo, task.mr_id, risks_file)
                if _filtered:
                    risks_file = _filtered
            except Exception as e:
                print(f"[{now()}] [Discussion] 过滤异常: "
                      f"{type(e).__name__}: {e}")
        p = await loop.run_in_executor(
            bot._mr_executor, _run,
            [py, str(skill_dir / "scripts" / "4-submit-review" / "mr_discussion_poster.py"),
             "--mrInfoFile", str(coord), "--risksFile", str(risks_file),
             "--configPath", cfg])
        if p.returncode != 0:
            print(f"[{now()}] [MR检视] Discussion 失败: {_tail(p)}")
        return p.returncode == 0

    results["discussion"] = await _step("discussion", _do_discussion)

    # 三十一章（首检）：high/medium_func 归档坏味道案例（复检走 open_issues 通道）
    try:
        _rf = coord.parent / "mr_risks.json"
        if not task.is_recheck and _rf.exists():
            await loop.run_in_executor(
                bot._mr_executor, bot._archive_bad_smells_from_risks,
                _rf, task.repo, task.mr_id)
    except Exception as e:
        print(f"[{now()}] [知识库] 坏味道归档异常: {type(e).__name__}: {e}")

    # 二十六章兜底：复检提交后，同位置（同文件同行）的重复意见直接关闭
    # （初检已确认过——作者回复或已解决，重复确认体验差）
    if task.is_recheck:
        try:
            _dup_closed = await loop.run_in_executor(
                bot._mr_executor, bot._close_duplicate_positions,
                task.repo, task.mr_id)
            if _dup_closed:
                results["dup_closed"] = _dup_closed
        except Exception as e:
            print(f"[{now()}] [自动关闭] 重复位置兜底执行异常: "
                  f"{type(e).__name__}: {e}")

    # ④ 通知 MR 作者（含风险摘要；账号大小写已在 skill 侧归一）
    async def _do_notify() -> bool:
        p = await loop.run_in_executor(
            bot._mr_executor, _run,
            [py, str(skill_dir / "scripts" / "5-welink-notify" / "mr_notify_after_analysis.py"),
             "--repo", safe_repo, "--mrId", task.mr_id])
        if p.returncode != 0:
            print(f"[{now()}] [MR检视] 通知失败: {_tail(p)}")
        return p.returncode == 0

    results["notify"] = await _step("notify", _do_notify)

    # 事务收尾：全部成功 → 删除 pending；有失败 → 保留（下次重检自动重做）
    failed = [k for k, v in pending["steps"].items() if v == "fail"]
    if failed:
        results["partial"] = failed
        print(f"[{now()}] [MR检视] 产出部分失败 mr={task.dedup_key} "
              f"失败项={failed}（下次重检自动重做）")
    else:
        def _clear_pending(root):
            root = root if isinstance(root, dict) else {}
            root.pop(task.dedup_key, None)
            return root
        _state.update("mr_output_pending", _clear_pending)

    print(f"[{now()}] [MR检视] 产出 mr={task.dedup_key} "
          f"Note={'✓' if results['note'] else '✗'} "
          f"Discussion={'✓' if results['discussion'] else '✗'} "
          f"通知={'✓' if results['notify'] else '✗'}"
          + (f" 部分失败={failed}" if failed else ""))
    return results


def _mr_queue_save(bot) -> None:
    """把内存队列持久化到 state（重启恢复用）。失败不影响主流程。"""
    try:
        _state.update("mr_queue",
                      lambda cur: [dict(x) for x in bot._mr_queue])
    except Exception as e:
        print(f"[{now()}] [MR队列] 持久化失败: {type(e).__name__}: {e}")


def _mr_queue_expire(bot) -> list:
    """移除排队超时项，返回被移除的项（供群内提示）。"""
    ttl = int(_LIVE("mr_queue_ttl_sec", 1800))
    now_ts = time.time()
    expired = [x for x in bot._mr_queue
               if now_ts - float(x.get("enqueued_ts") or 0) >= ttl]
    if expired:
        bot._mr_queue = [x for x in bot._mr_queue if x not in expired]
        _mr_queue_save(bot)
    return expired


def _mr_queue_position(bot, key: str) -> int:
    """key 在队列中的 1-based 位置；不在队列返回 0。"""
    for i, it in enumerate(bot._mr_queue, 1):
        if it.get("key") == key:
            return i
    return 0


async def _enqueue_mr(bot, sender: str, group_id: str, mr_url: str,
                      repo: str, mr_id: str, msg_id: str, text: str,
                      force_recheck: bool, reason: str) -> dict:
    """入队（同 repo 忙 / 并发满）。返回与 _start_mr_review 一致的 dict。"""
    res = {"consumed": True, "emoji": False}
    key = f"{repo}#{mr_id}"
    pos = _mr_queue_position(bot, key)
    if pos:
        tpl = _BEHAVIOR_FORMATS.get(
            "mr_queue_dup",
            "⏳ 该 MR 已在队列中（第 {{pos}} 位），无需重复提交。")
        await bot.send_reply_with_quote(
            group_id, msg_id, _render_tpl(tpl, {"pos": pos}))
        print(f"[{now()}] [MR队列] 重复入队忽略 key={key} 位置={pos}")
        return res
    max_q = int(_LIVE("mr_queue_max", 10))
    if len(bot._mr_queue) >= max_q:
        tpl = _BEHAVIOR_FORMATS.get(
            "mr_queue_full",
            "⚠️ 检视队列已满（{{max}} 个），请稍后重试：{{mr_url}}")
        await bot.send_reply_with_quote(
            group_id, msg_id, _render_tpl(tpl, {"max": max_q, "mr_url": mr_url}))
        print(f"[{now()}] [MR队列] 拒绝(队列满) key={key}")
        return res
    bot._mr_queue.append({
        "key": key, "repo": repo, "mr_id": mr_id, "mr_url": mr_url,
        "sender": sender, "group_id": group_id, "msg_id": msg_id,
        "text": text, "force_recheck": bool(force_recheck),
        "enqueued_ts": time.time(),
    })
    _mr_queue_save(bot)
    pos = len(bot._mr_queue)
    tpl = _BEHAVIOR_FORMATS.get(
        "mr_queue_ack",
        "⏳ 已排队（第 {{pos}} 位，前面还有 {{ahead}} 个），完成后自动检视：{{mr_url}}")
    await bot.send_reply_with_quote(
        group_id, msg_id,
        _render_tpl(tpl, {"pos": pos, "ahead": pos - 1, "mr_url": mr_url}))
    print(f"[{now()}] [MR队列] 入队 key={key} 位置={pos} 原因={reason}")
    return res


async def _drain_mr_queue(bot) -> None:
    """调度队列：清理超时 → 并发有空位且同 repo 空闲时逐个启动。"""
    if not bool(_LIVE("mr_queue_enabled", True)):
        return
    minutes = int(_LIVE("mr_queue_ttl_sec", 1800)) // 60
    for it in _mr_queue_expire(bot):
        try:
            tpl = _BEHAVIOR_FORMATS.get(
                "mr_queue_expired",
                "⌛ 排队超时（{{minutes}} 分钟未执行），请重贴链接：{{mr_url}}")
            await bot.send_reply_with_quote(
                it.get("group_id") or "", it.get("msg_id") or "",
                _render_tpl(tpl, {"minutes": minutes,
                                  "mr_url": it.get("mr_url") or ""}))
        except Exception as e:
            print(f"[{now()}] [MR队列] 排队超时通知发送失败 key={it.get('key')}: "
                  f"{type(e).__name__}: {e}")
        print(f"[{now()}] [MR队列] 排队超时丢弃 key={it.get('key')}")
    max_conc = int(_LIVE("mr_review_max_concurrent", 1))
    # 二十四章：按群轮询——同一群最多连续出队 1 个，避免单群挤占
    used_groups = set()
    while bot._mr_queue:
        running = sum(1 for v in bot._mr_tasks.values()
                      if v.get("status") in ("pending", "running"))
        if running >= max_conc:
            break
        pick = None
        for it in bot._mr_queue:
            g = str(it.get("group_id") or "")
            if g in used_groups:
                continue
            if not bot._mr_repo_busy(str(it.get("repo") or "")):
                pick = it
                break
        if not pick:
            # 本轮所有可执行群都已出队 → 重置轮询集合再试一轮
            if used_groups and any(
                    str(x.get("group_id") or "") not in used_groups
                    and not bot._mr_repo_busy(str(x.get("repo") or ""))
                    for x in bot._mr_queue):
                used_groups.clear()
                continue
            break
        used_groups.add(str(pick.get("group_id") or ""))
        bot._mr_queue = [x for x in bot._mr_queue if x is not pick]
        _mr_queue_save(bot)
        waited = int(time.time() - float(pick.get("enqueued_ts") or 0))
        print(f"[{now()}] [MR队列] 出队启动 key={pick.get('key')} "
              f"等待={waited}s 队列剩余={len(bot._mr_queue)}")
        try:
            await bot._start_mr_review(
                pick.get("sender") or "", pick.get("group_id") or "",
                pick.get("mr_url") or "", pick.get("repo") or "",
                pick.get("mr_id") or "", pick.get("msg_id") or "",
                pick.get("text") or "",
                force_recheck=bool(pick.get("force_recheck")),
                send_emoji=True)
        except Exception as e:
            print(f"[{now()}] [MR队列] 出队启动异常 key={pick.get('key')}: "
                  f"{type(e).__name__}: {e}")


def _mr_queue_status_text(bot) -> str:
    """二十三章：队列状态清单（检视中 + 排队中）。"""
    running_items = [(k, v) for k, v in bot._mr_tasks.items()
                     if v.get("status") in ("pending", "running")]
    if not running_items and not bot._mr_queue:
        return _BEHAVIOR_FORMATS.get(
            "mr_queue_status_empty", "📊 当前没有检视中或排队中的 MR。")
    header = _render_tpl(
        _BEHAVIOR_FORMATS.get(
            "mr_queue_status_header",
            "📊 当前检视队列：检视中 {{running}} 个 / 排队中 {{queued}} 个"),
        {"running": len(running_items), "queued": len(bot._mr_queue)})
    run_tpl = _BEHAVIOR_FORMATS.get(
        "mr_queue_status_running",
        "🔄 {{url}} —— 检视中（已 {{elapsed}} 分钟，触发人 {{sender}}）")
    q_tpl = _BEHAVIOR_FORMATS.get(
        "mr_queue_status_queued",
        "⏳ {{url}} —— 排队第 {{pos}} 位（已等待 {{waited}} 分钟，触发人 {{sender}}）")
    lines = [header]
    now_ts = time.time()
    for k, v in running_items:
        repo, mid = k.rsplit("#", 1)
        elapsed = int((now_ts - float(v.get("started_ts") or now_ts)) // 60)
        lines.append(_render_tpl(run_tpl, {
            "url": f"https://codehub-g.huawei.com/{repo}/merge_requests/{mid}",
            "elapsed": elapsed,
            "sender": v.get("trigger_by") or v.get("sender") or "?"}))
    for i, it in enumerate(bot._mr_queue, 1):
        waited = int((now_ts - float(it.get("enqueued_ts") or now_ts)) // 60)
        lines.append(_render_tpl(q_tpl, {
            "url": it.get("mr_url") or "",
            "pos": i, "waited": waited,
            "sender": it.get("sender") or "?"}))
    return "\n".join(lines)


def _resolve_mr_number(num: str, group_id: str = "", state: dict | None = None):
    """按 MR 编号定位（state 优先，同群优先；其次 chat.jsonl 链接）。

    返回 (target_links, error)；target_links = [(url, repo, mid)]。
    state 经参数显式化（WSBot 薄委托传 earobot 当前 STATE）。
    """
    if state is None:
        state = _state.STATE
    num = str(num or "").strip()
    state = state.get("mr_reviews") or {}
    matches = [(k, v) for k, v in state.items()
               if k.rsplit("#", 1)[-1] == num and isinstance(v, dict)]
    if group_id:
        same = [(k, v) for k, v in matches
                if str(v.get("group_id") or "") == group_id]
        if same:
            matches = same
    if len(matches) == 1:
        k, v = matches[0]
        repo, mid = k.rsplit("#", 1)
        url = str(v.get("mr_url")
                  or f"https://codehub-g.huawei.com/{repo}/merge_requests/{mid}")
        return [(url, repo, mid)], ""
    if len(matches) > 1:
        repos = "、".join(k.rsplit("#", 1)[0] for k, _ in matches[:5])
        return [], f"找到多个 MR#{num}（{repos}）——请贴链接或指明仓库。"
    # state 没有 → 扫 chat.jsonl 的链接记录
    try:
        found = []
        bad = 0
        with open(_RECORDS_DIR / "chat.jsonl", "r", encoding="utf-8",
                  errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except Exception:
                    bad += 1
                    continue
                if group_id and str(rec.get("chatKey") or "") != f"g:{group_id}":
                    continue
                for url, repo, mid in _behavior.extract_mr_links(
                        str(rec.get("content") or "")):
                    if mid == num:
                        found.append((url, repo, mid))
        if bad:
            _behavior._log_jsonl_bad_lines(_RECORDS_DIR / "chat.jsonl", bad)
        uniq, seen = [], set()
        for x in found:
            if x[0] in seen:
                continue
            seen.add(x[0])
            uniq.append(x)
        if len(uniq) == 1:
            return uniq, ""
        if len(uniq) > 1:
            repos = "、".join(r for _u, r, _m in uniq[:5])
            return [], f"找到多个 MR#{num}（{repos}）——请贴链接或指明仓库。"
    except Exception as e:
        print(f"[{now()}] [补检] MR 编号回查异常 num={num}: "
              f"{type(e).__name__}: {e}")
    return [], f"未找到 MR#{num}——请贴 MR 链接（或提供群内 msgId）。"


async def _handle_mr_link(bot, sender: str, group_id: str, text: str,
                          msg_id: str, quoted: str = "",
                          mentioned: bool = False) -> bool:
    """mr_review 模式：识别 MR 链接并触发检视。返回 True 表示消息已被消费。

    链接正则白名单（域+merge_requests/数字）；触发白名单为空=全员；
    进行中/窗口内静默跳过；并发满回排队提示。
    十八章八点五：消息无链接但含重检意图词时，按「引用消息 → 发送者账号
    的未闭环 MR」定位目标（作者修复后常不重贴链接）。
    """
    links = _behavior.extract_mr_links(text)
    force_recheck = False
    if not links:
        # 八点五：无链接动线（仅重检意图词触发；无意图词交回 @ 判定/答疑）
        if not _behavior.has_recheck_intent(text):
            return False
        # 无链接的重检必须 @bot（防群内闲聊"改好了"误触发）；带链接的免 @
        if not mentioned:
            return False
        # ① 引用消息优先：引用内容里的**全部** MR 链接
        # （实盘 bug：许宏程引用自己含 2 个 MR 的消息说"复检一下"，
        #   旧实现只取第一条 → 第二个 MR 被漏掉）
        q_links = _behavior.extract_mr_links(quoted or "")
        if q_links:
            links = q_links
            force_recheck = True
            print(f"[{now()}] [MR检视] 重检定位(引用消息): "
                  f"{len(q_links)} 个 MR -> "
                  + ",".join(f"{r}#{m}" for _u, r, m in q_links))
        else:
            # ② 按发送者账号找未闭环 MR（status=done 且结论为叉）
            targets = _behavior.find_open_review_targets(bot._mr_state(), sender)
            if len(targets) == 1:
                k0 = targets[0][0]
                r0, id0 = k0.rsplit("#", 1)
                links = [(f"https://codehub-g.huawei.com/{r0}/merge_requests/{id0}",
                          r0, id0)]
                force_recheck = True
                print(f"[{now()}] [MR检视] 重检定位(发送者未闭环): mr={k0} sender={sender}")
            elif not targets:
                await bot.send_reply_with_quote(
                    group_id, msg_id,
                    "🤖【" + _BOT_DISPLAY_NAME() + "】未找到你触发过、结论为叉的 MR——"
                    "请贴 MR 链接（如：修复了，再检一下 <链接>）。")
                return True
            else:
                listing = "、".join(k for k, _ in targets[:5])
                await bot.send_reply_with_quote(
                    group_id, msg_id,
                    f"🤖【{_BOT_DISPLAY_NAME()}】找到多个未闭环 MR：{listing}——"
                    "请贴明链接或指明 MR 编号。")
                return True
    allowed = [str(a).lower() for a in (_LIVE("mr_review_trigger_accounts", ()) or ())]
    if allowed and sender.lower() not in allowed:
        print(f"[{now()}] [MR检视] 触发人不在白名单，忽略: sender={sender}")
        return False  # 交回 @bot 判定（若同时 @ 了仍可答疑）

    # 多链接支持：一条消息可含多个 MR（实盘：许宏程一条消息贴了 2 个），
    # 逐条独立判定与启动；「收到」表情只对原消息回一次。
    if len(links) > 1:
        print(f"[{now()}] [MR检视] 多链接消息: {len(links)} 个 MR，逐条处理")
    consumed = False
    emoji_done = False
    for mr_url, repo, mr_id in links:
        res = await bot._start_mr_review(
            sender, group_id, mr_url, repo, mr_id, msg_id, text,
            force_recheck=force_recheck, send_emoji=not emoji_done)
        emoji_done = emoji_done or bool(res.get("emoji"))
        consumed = consumed or bool(res.get("consumed"))
    return consumed


async def _start_mr_review(bot, sender: str, group_id: str, mr_url: str,
                           repo: str, mr_id: str, msg_id: str, text: str,
                           force_recheck: bool = False,
                           send_emoji: bool = True) -> dict:
    """单个 MR 的受理判定与启动（多链接复用）。

    返回 {"consumed": bool, "emoji": bool}——consumed=消息已被本 MR 消费
    （跳过/提示也算），emoji=已对原消息回过「收到」表情。
    """
    res = {"consumed": False, "emoji": False}
    key = f"{repo}#{mr_id}"
    # 预检读权限：403 直接提示，不启动完整检视（避免 agent 白跑 20 分钟）
    loop = asyncio.get_event_loop()
    access = await loop.run_in_executor(
        None, bot._check_mr_access, repo, mr_id)
    if access == "403":
        tpl = _BEHAVIOR_FORMATS.get(
            "mr_review_no_permission",
            "🔒 无权限访问该 MR（403）：{{mr_url}}\n请联系管理员为 bot 开通该仓库读权限后再试。")
        await bot.send_reply_with_quote(
            group_id, msg_id, _render_tpl(tpl, {"mr_url": mr_url}))
        res["consumed"] = True
        return res
    reason = bot._mr_skip_reason(key)
    # 十八章：意图词豁免——"窗口内已检视"时携带重检意图词则强制重检；
    # "进行中"互斥不受意图词影响（同 MR 不可并行）；八点五定位的强制重检
    # 即使已过窗口也按重检处理。
    if reason == "进行中":
        print(f"[{now()}] [MR检视] 跳过(进行中): mr={key} sender={sender}")
        res["consumed"] = True
        return res
    is_recheck = force_recheck or (reason == "窗口内已检视"
                                   and _behavior.has_recheck_intent(text))
    if reason and not is_recheck:
        print(f"[{now()}] [MR检视] 跳过({reason}): mr={key} sender={sender}")
        res["consumed"] = True
        return res
    if is_recheck:
        print(f"[{now()}] [MR检视] 重检请求: mr={key} sender={sender}")

    # 同 repo 互斥（K6）：同 repo 的多个 MR 共享 clone 工作目录，
    # 并行会互相 checkout 串改（检视到错误代码）——同 repo 同时只跑 1 个。
    if bool(_LIVE("mr_queue_enabled", True)) and bot._mr_repo_busy(repo):
        print(f"[{now()}] [MR检视] 同repo进行中，入队: mr={key} repo={repo}")
        return await bot._enqueue_mr(sender, group_id, mr_url, repo, mr_id,
                                     msg_id, text, force_recheck, "同repo")
    if not bool(_LIVE("mr_queue_enabled", True)) and bot._mr_repo_busy(repo):
        print(f"[{now()}] [MR检视] 跳过(同repo进行中): mr={key} repo={repo}")
        tpl = _BEHAVIOR_FORMATS.get(
            "mr_review_repo_busy",
            "🤖【{{bot}}】该仓库已有 MR 检视进行中，本条暂不受理，请稍后重贴链接。")
        await bot.send_reply_with_quote(
            group_id, msg_id, _render_tpl(tpl, {"bot": _BOT_DISPLAY_NAME()}))
        res["consumed"] = True
        return res

    max_conc = int(_LIVE("mr_review_max_concurrent", 1))
    # 多链接场景下 task 尚未启动（_mr_running 未 +1），按 pending/running 即时计数
    running = sum(1 for v in bot._mr_tasks.values()
                  if v.get("status") in ("pending", "running"))
    if running >= max_conc:
        if bool(_LIVE("mr_queue_enabled", True)):
            print(f"[{now()}] [MR检视] 并发已满({running}/{max_conc})，入队: mr={key}")
            return await bot._enqueue_mr(sender, group_id, mr_url, repo, mr_id,
                                         msg_id, text, force_recheck, "并发满")
        print(f"[{now()}] [MR检视] 并发已满({running}/{max_conc})，排队提示: mr={key}")
        tpl = _BEHAVIOR_FORMATS.get(
            "mr_review_queue",
            "🤖【{{bot}}】已有 MR 检视进行中（当前 {{running}} 个），本条暂不受理，请稍后重贴链接。")
        await bot.send_reply_with_quote(
            group_id, msg_id,
            _render_tpl(tpl, {"bot": _BOT_DISPLAY_NAME(), "running": running}))
        res["consumed"] = True
        return res

    depth = str(_LIVE("mr_review_depth", "full") or "full")
    depth = depth if depth in ("full", "quick") else "full"
    receiver_id = group_id if group_id and group_id != "0" else sender
    # 十八章：重检序号与历史结论（首检 recheck_seq=0，重检在既有值上 +1）
    recheck_seq = int((bot._mr_entry(key) or {}).get("recheck_seq") or 0)
    task = _behavior.MRReviewTask(
        mr_url=mr_url, repo=repo, mr_id=mr_id, trigger_by=sender,
        group_id=group_id or sender, msg_id=msg_id,
        receiver_id=receiver_id, depth=depth,
        is_recheck=is_recheck,
        recheck_seq=recheck_seq + (1 if is_recheck else 0),
        history_summary=(
            _behavior.build_history_summary(
                _behavior.product_coordinator_path(repo, mr_id).parent
                / _behavior.HISTORY_RISKS_FILENAME)
            if is_recheck else ""))

    print(f"[{now()}] [MR检视] 命中 mr={key} depth={depth} trigger={sender}"
          + (f" recheck_seq={task.recheck_seq}" if is_recheck else ""))
    # 受理回执（多链接时只对原消息回一次）
    if send_emoji:
        await bot.send_emoji_reply(receiver_id, msg_id)
        res["emoji"] = True
    # 记录 repo 供同 repo 互斥判定（status 落 pending 即占位）
    bot._mr_tasks[key] = {"status": "pending", "started_ts": time.time(),
                          "repo": repo}
    asyncio.create_task(bot._run_mr_review(task))
    res["consumed"] = True
    return res


async def _run_mr_review(bot, task: "_behavior.MRReviewTask") -> None:
    """执行一次检视（异步，不阻塞消息泵）：full→skill 产物读取；quick→RISK 解析。

    结论→表情（配置化）→概要消息（可关）→状态落盘。任何异常按 fail 处理，
    绝不误报 ×/√。
    """
    key = task.dedup_key
    bot._mr_running += 1
    task.status = "running"
    task.started_at = now()
    entry = bot._mr_tasks.setdefault(key, {})
    entry.update({"status": "running", "started_ts": time.time()})
    # 三十四章：running 状态同步落盘——否则重启孤儿清理扫不到运行中的检视
    # （2026-11-20 MR 1400：重启杀掉 agent 后 state 连痕迹都没有）
    def _mark_running(root):
        root = root if isinstance(root, dict) else {}
        root[key] = {**(root.get(key) or {}),
                     "status": "running", "started_at": now(),
                     "pid": os.getpid(),
                     "trigger_by": task.trigger_by,
                     "group_id": task.group_id,
                     "msg_id": task.msg_id,
                     "receiver_id": task.receiver_id,
                     "mr_url": task.mr_url,
                     "depth": task.depth,
                     "is_recheck": task.is_recheck,
                     "recheck_seq": task.recheck_seq}
        return root
    try:
        _state.update("mr_reviews", _mark_running)
    except Exception as e:
        print(f"[{now()}] [MR检视] running 状态落盘失败: {e}")
    risk = ""
    err = ""
    resolve_result = None
    open_issues = []
    _mr_author = ""
    _judge_failed = False
    _reply_resolve = None
    try:
        loop = asyncio.get_event_loop()
        timeout = int(_LIVE("mr_review_timeout_sec", 1800))
        chat_key = f"mr_review:{key}"
        # 速度优化 P1：预置上下文路径与预算参数注入 prompt
        _coord = _behavior.product_coordinator_path(task.repo, task.mr_id)
        # 二十一章：重检前拉取 MR 上未关闭的行级 issue（bot 自己提的），注入 prompt
        if task.is_recheck:
            open_issues = await loop.run_in_executor(
                bot._mr_executor, bot._fetch_open_issues, task.repo, task.mr_id)
            # 二十七章：先由独立 LLM 判定 MR 作者回复语义，NON_ISSUE 直接关闭；
            # 关闭后的意见不再进入 agent 的历史判定/风险清单/新意见比对。
            if open_issues:
                _mr_author = await loop.run_in_executor(
                    bot._mr_executor, bot._fetch_mr_author,
                    task.repo, task.mr_id)
                if _mr_author:
                    _verdicts, _judge_ok = await loop.run_in_executor(
                        bot._mr_executor, bot._judge_replies_llm,
                        task.repo, task.mr_id, task.mr_url,
                        open_issues, _mr_author)
                    _judge_failed = not _judge_ok
                    # 三十一章（复检）：high/medium_func 案例归档（含作者回复）
                    try:
                        await loop.run_in_executor(
                            bot._mr_executor, bot._archive_bad_smell_cases,
                            task.repo, task.mr_id, open_issues, _mr_author)
                    except Exception as e:
                        print(f"[{now()}] [知识库] 坏味道归档异常: "
                              f"{type(e).__name__}: {e}")
                    if _verdicts:
                        _reply_resolve = await loop.run_in_executor(
                            bot._mr_executor, bot._apply_reply_verdicts,
                            task.repo, task.mr_id, _verdicts,
                            open_issues, _mr_author)
                        _closed_ids = {
                            str(d).lower()
                            for d, _loc in (_reply_resolve.get("resolved") or [])}
                        if _closed_ids:
                            open_issues = [
                                it for it in open_issues
                                if str(it.get("id") or "").lower()
                                not in _closed_ids]
            # 二十六章：已关闭位置的风险不进「历史结论摘要」——否则 agent
            # 会按代码证据把它们再判成"未解决"（作者已确认非问题的也会被翻出来）
            try:
                _risks = _coord.parent / _behavior.HISTORY_RISKS_FILENAME
                if _risks.exists():
                    _closed_pos = await loop.run_in_executor(
                        bot._mr_executor, bot._fetch_closed_issue_positions,
                        task.repo, task.mr_id)
                    if _closed_pos:
                        _hist = await loop.run_in_executor(
                            bot._mr_executor, bot._build_filtered_history,
                            task.repo, _risks, _closed_pos)
                        if _hist is not None:
                            task.history_summary = _hist
                            print(f"[{now()}] [MR检视] 历史摘要已过滤已关闭位置 "
                                  f"mr={key}")
            except Exception as e:
                print(f"[{now()}] [MR检视] 历史摘要过滤失败: "
                      f"{type(e).__name__}: {e}")
        _vars = {
            "mr_url": task.mr_url,
            "coordinator_path": str(_coord),
            "context_path": str(_coord.parent / "review-context.md"),
            "context_max_lines": int(_LIVE("mr_review_context_max_lines", 500)),
            "tool_budget": int(_LIVE("mr_review_tool_budget", 40)),
            # 十八章：重检参数（首检 history 为空、recheck_seq=0）
            "recheck_seq": task.recheck_seq,
            "history_summary": task.history_summary,
            # 二十一章：未关闭意见清单（首检为空串）
            "open_issues": _behavior.format_open_issues(open_issues),
        }
        if task.is_recheck and task.depth == "quick":
            # 重检 + quick：quick prompt 携带历史验证段，预算 3
            prompt = _PROMPTS.get("mr-review-quick", dict(_vars, tool_budget=3))
            reply = await loop.run_in_executor(
                bot._mr_executor, _ASK_AGENT, prompt, chat_key, timeout, "chat")
            risk = _behavior.parse_quick_result(reply)
        elif task.is_recheck:
            # 重检 + full：recheck prompt（逐条验证历史发现 + 检查新提交）
            prompt = _PROMPTS.get("mr-review-recheck", _vars)
            reply = await loop.run_in_executor(
                bot._mr_executor, _ASK_AGENT, prompt, chat_key, timeout, "chat")
            risk = _behavior.parse_quick_result(reply)
            if not risk:
                risk = _behavior.read_product_risk(
                    _behavior.product_coordinator_path(task.repo, task.mr_id))
            if not risk and not reply:
                err = "agent 无输出（超时或后端不可用）"
            # 二十一章：按 ISSUE 判定自动关闭已解决/不成立的意见
            if (bool(_LIVE("mr_auto_resolve_issues", True)) and open_issues
                    and reply):
                resolve_result = await loop.run_in_executor(
                    bot._mr_executor, bot._auto_resolve_issues,
                    task.repo, task.mr_id, reply, open_issues,
                    (_judge_failed and bool(_mr_author)), _mr_author)
        # 二十七/三十章：把「依据作者回复关闭/保留」的结果并入统一回执
            if _reply_resolve:
                if resolve_result is None:
                    resolve_result = {"resolved": [], "kept": 0,
                                      "failed": 0, "parsed": 0}
                resolve_result["resolved"] = (
                    list(_reply_resolve.get("resolved") or [])
                    + list(resolve_result.get("resolved") or []))
                resolve_result["failed"] = (
                    int(resolve_result.get("failed") or 0)
                    + int(_reply_resolve.get("failed") or 0))
                resolve_result["protected"] = (
                    list(_reply_resolve.get("protected") or [])
                    + list(resolve_result.get("protected") or []))
        elif task.depth == "quick":
            prompt = _PROMPTS.get("mr-review-quick", dict(_vars, tool_budget=3))
            reply = await loop.run_in_executor(
                bot._mr_executor, _ASK_AGENT, prompt, chat_key, timeout, "chat")
            # 结论以回复的 RISK:<level> 为主（可携带 medium_func 细分）
            risk = _behavior.parse_quick_result(reply)
        else:
            prompt = _PROMPTS.get("mr-review", _vars)
            reply = await loop.run_in_executor(
                bot._mr_executor, _ASK_AGENT, prompt, chat_key, timeout, "chat")
            # full 同样以回复 RISK: 为主（支持 medium_func 细分）；
            # 产物 coordinator（四值枚举）作兜底
            risk = _behavior.parse_quick_result(reply)
            if not risk:
                risk = _behavior.read_product_risk(
                    _behavior.product_coordinator_path(task.repo, task.mr_id))
            if not risk and not reply:
                err = "agent 无输出（超时或后端不可用）"
    except Exception as e:
        err = f"{type(e).__name__}: {e}"
    finally:
        bot._mr_running -= 1

    # 二十一章/三十章：把自动关闭/保留结果写入 coordinator
    if resolve_result and (resolve_result.get("resolved")
                           or resolve_result.get("protected")):
        try:
            _cp = _behavior.product_coordinator_path(task.repo, task.mr_id)
            _cd = json.loads(_cp.read_text(encoding="utf-8"))
            _cd["auto_resolved"] = [
                {"id": did, "location": loc}
                for did, loc in resolve_result.get("resolved") or []]
            if resolve_result.get("protected"):
                _cd["protected_issues"] = [
                    {"id": did, "location": loc, "risk_level": lv,
                     "evidence": str(ev or "")[:200]}
                    for did, loc, lv, ev in resolve_result["protected"]]
            _cp.write_text(json.dumps(_cd, ensure_ascii=False, indent=2),
                           encoding="utf-8")
        except Exception as e:
            print(f"[{now()}] [自动关闭] 写 coordinator 失败: {type(e).__name__}: {e}")

    # 两阶段提交阶段 2：统一执行产出（Note/Discussion/通知）。
    # 结论无效（risk 空）时不产出——避免对失败检视误写 MR 意见。
    ok = bool(risk)
    output = {"note": False, "discussion": False, "notify": False}
    _coord = _behavior.product_coordinator_path(task.repo, task.mr_id)
    if ok:
        # 二十四章修复：本轮结论回写 coordinator.risk_level——重检时 agent
        # 不执行 Stage 3（不写报告），coordinator 里可能是空/首检旧值，
        # 导致 Note/WeLink 通知显示 unknown。
        try:
            _cd = json.loads(_coord.read_text(encoding="utf-8"))
            _cd["risk_level"] = risk
            _coord.write_text(json.dumps(_cd, ensure_ascii=False, indent=2),
                              encoding="utf-8")
        except Exception as e:
            print(f"[{now()}] [MR检视] 回写 coordinator risk 失败: "
                  f"{type(e).__name__}: {e}")
        try:
            output = await bot._execute_mr_output(task, _coord)
        except Exception as e:
            print(f"[{now()}] [MR检视] 产出执行异常: {type(e).__name__}: {e}")

    emoji_map = dict(_LIVE("mr_review_emoji_map", {}) or {})
    emoji_name = _behavior.map_risk_emoji(risk) if ok else emoji_map.get("fail", "叉")
    emoji_id = _behavior.emoji_payload(emoji_name)
    if emoji_id:
        await bot.send_emoji_reply(task.receiver_id, task.msg_id, emoji_id)

    if bool(_LIVE("mr_review_summary_reply", True)):
        tpl = _BEHAVIOR_FORMATS.get(
            "mr_review_done" if ok else "mr_review_fail",
            "🤖【{bot}】MR 检视完成：{mr_url} 结论 {risk_level}")
        text = _render_tpl(tpl, {
            "bot": _BOT_DISPLAY_NAME(), "mr_url": task.mr_url,
            "mr_id": task.mr_id, "risk_level": risk or "未知",
            "emoji": emoji_name, "error": err[:200]})
        if output.get("merged_skip"):
            # 检视期间 MR 已被人工合并：告知群内意见未能写入 MR 评论区
            text += "\n（⚠️ 该 MR 已被合入，检视意见未能写入 MR 评论区）"
        if resolve_result and resolve_result.get("resolved"):
            _locs = "、".join(loc for _did, loc in resolve_result["resolved"][:5])
            text += (f"\n（已自动关闭 {len(resolve_result['resolved'])} "
                     f"条已解决意见：{_locs}）")
        if resolve_result and resolve_result.get("protected"):
            text += (f"\n（保留 {len(resolve_result['protected'])} 条高风险意见："
                     "作者回复非问题，需代码证据/committer 手动关闭）")
        if output.get("dup_closed"):
            text += (f"\n（已关闭 {output['dup_closed']} 条重复位置的意见"
                     "——初检已确认过）")
        if not ok and ("403" in (err or "")
                       or "unauthorized" in (err or "").lower()):
            text += "\n（🔒 疑似无权限访问该 MR（403），请联系管理员开通读权限）"
        if output.get("partial"):
            text += (f"\n（⚠️ 部分产出失败：{'、'.join(output['partial'])}"
                     "——下次重检会自动重做）")
        # 引用被检视的那条 MR 消息回复（msgId 缺失时自动退化为普通消息）
        await bot.send_reply_with_quote(task.receiver_id, task.msg_id, text)

    task.status = "done" if ok else "fail"
    task.risk_level = risk
    task.emoji_sent = emoji_name
    task.finished_at = now()
    bot._mr_tasks[key] = {**bot._mr_tasks.get(key, {}),
                          **task.to_state(), "finished_ts": time.time()}
    def _mark_finished(root):
        root = root if isinstance(root, dict) else {}
        # 保留产出阶段写入的字段（如二十二的 recheck_note_ids）
        root[key] = {**(root.get(key) or {}), **task.to_state(),
                     "finished_ts": time.time()}
        return root
    try:
        _state.update("mr_reviews", _mark_finished)
    except Exception as e:
        print(f"[{now()}] [MR检视] 状态落盘失败: {e}")
    print(f"[{now()}] [MR检视] 完成 mr={key} risk={risk or '未知'} "
          f"emoji={emoji_name} status={task.status}"
          + (f" err={err[:120]}" if err else ""))
    # 二十三章：任务结束 → 尝试调度排队中的检视
    try:
        await bot._drain_mr_queue()
    except Exception as e:
        print(f"[{now()}] [MR队列] 调度异常: {type(e).__name__}: {e}")


# ── T15 迁移（步序⑦a）：MR 状态/受理辅助族（自 WSBot 方法体搬迁，
#    签名/行为/日志文案不变；state/live 由 earobot 薄委托调用时传入——
#    保持 mock.patch(earobot.STATE / earobot._live) 兼容） ───────────

def _mr_state(state) -> dict:
    """MR 任务状态表（STATE["mr_reviews"] 持久化表，启动时按需创建）。"""
    return state.setdefault("mr_reviews", {})


def _mr_entry(bot, key: str, state) -> dict:
    """MR 任务条目：内存优先，STATE 兜底（重启后窗口去重仍有效）。"""
    return (bot._mr_tasks.get(key)
            or (state.get("mr_reviews") or {}).get(key) or {})


def _mr_skip_reason(bot, key: str, state, live) -> str:
    entry = _mr_entry(bot, key, state)
    if not entry:
        return ""
    status = entry.get("status", "")
    if status in ("pending", "running"):
        return "进行中"
    window = int(live("mr_review_dedup_window_sec",
                      _behavior.DEFAULT_DEDUP_WINDOW_SEC))
    finished = float(entry.get("finished_ts") or 0)
    if status == "done" and window > 0 and (time.time() - finished) < window:
        return "窗口内已检视"
    return ""


def _mr_repo_busy(bot, repo: str) -> bool:
    """同 repo 互斥判定（K6）：同 repo 的 MR 共享 clone 工作目录，
    并行会互相 checkout 串改——同 repo 同时只允许 1 个检视。"""
    return any(v.get("repo") == repo and v.get("status") in ("pending", "running")
               for v in bot._mr_tasks.values())


def _build_mr_risks_file(coord_dir: Path):
    """从 analysis_stage2.json 合并三组风险生成 mr_risks.json（Discussion 入参）。

    mr-reviewer 的 Stage 4 由 bot 执行（产出统一化，撤回取消二期在此拦截），
    而 mr_risks.json 原本由 agent 在 Stage 4 前手写——bot 补生成。
    stage2 缺失时返回 None（调用方跳过 Discussion，不中断产出）。
    """
    _s2 = coord_dir / "analysis_stage2.json"
    if not _s2.exists():
        print(f"[{now()}] [Discussion] analysis_stage2.json 缺失，跳过 Discussion")
        return None
    stage2 = json.loads(_s2.read_text(encoding="utf-8"))
    risks, idx = [], 0
    for grp in ("high_risks", "medium_risks", "low_risks"):
        for r in stage2.get(grp) or []:
            idx += 1
            risks.append({
                "id": idx,
                "risk_level": {"high_risks": "high", "medium_risks": "medium",
                               "low_risks": "low"}[grp],
                "problem": (r.get("problem")
                            or str(r.get("description") or "")[:80]),
                "file_path": r.get("file_path", ""),
                "line_number": r.get("line_number", ""),
                "description": r.get("description", ""),
                "mitigation": r.get("mitigation", ""),
            })
    out = {"risks": risks, "total_count": len(risks),
           "summary": stage2.get("recommended_action", "")}
    path = coord_dir / "mr_risks.json"
    path.write_text(json.dumps(out, ensure_ascii=False, indent=2),
                    encoding="utf-8")
    return path


def _check_mr_access(repo: str, mr_id: str) -> str:
    """二十章补漏：检视前预检 MR 读权限。

    返回 "ok" / "403" / "unknown"。403（无权限）时直接提示，避免白跑一次
    完整检视（agent 因 403 无法获取 MR 信息 → Stage 1 失败 → risk=fail）。
    """
    import shutil
    exe = shutil.which("codehub-cli")
    if not exe:
        return "unknown"
    try:
        p = subprocess.run(
            [exe, "mr", "view", str(mr_id), "-p", repo, "--host", "green",
             "--json", "state"],
            capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=15)
        if p.returncode == 0:
            return "ok"
        blob = ((p.stdout or "") + (p.stderr or "")).lower()
        if "403" in blob or "unauthorized" in blob or "ch.00401008" in blob:
            print(f"[{now()}] [MR检视] 预检无权限(403): mr={repo}#{mr_id}")
            return "403"
        return "unknown"
    except Exception as e:
        print(f"[{now()}] [MR检视] 预检异常 mr={repo}#{mr_id}: "
              f"{type(e).__name__}: {e}")
        return "unknown"

# -*- coding: utf-8 -*-
"""mr-review / digest 子模块（T10 / DD-004）：定时摘要与进度查询。

自 earobot.py 原位搬迁（摘要口径与聚合规则不动，只调结构不改规则，
[MR摘要]/[进度汇总]/[进度意图] 日志文案不变）：
- action_mr_owner_digest：定时「待办 MR」摘要（state 与 CodeHub 查询句柄
  由 earobot 薄委托在调用时传入——保持 mock.patch(earobot.STATE /
  earobot.WSBot._query_mr_remote) 兼容）；
- _build_mr_stats_line：统计行（检视 MR 数 / issue 数）；
- _progress_header_parts / _compact_progress_reason：紧凑输出纯函数；
- _build_mr_progress_list：进度清单（chat.jsonl 扫描 + 逐 MR 分类）；
- _audit_progress_intent：进度意图审计日志；
- _judge_progress_intent：LLM 判定进度查询意图（AGENT 句柄经装配注入的
  accessor 晚绑定读取——main() 构建后才生效）；
- _handle_mr_progress：进度查询入口（LLM 意图 → 权限 → 聚合输出）。

依赖方向：仅支撑域（eabot.behavior / eabot.template）；禁止 import
earobot（DTC-701/702）。
"""
import asyncio
import json
import re
import time
from datetime import datetime
from pathlib import Path

from eabot import behavior as _behavior
from eabot.template import render as _render_tpl

# ── 装配点（earobot.py import 时注入；eabot 不反向依赖 earobot） ──
_LIVE = None            # earobot._live
_BEHAVIOR_FORMATS = {}   # earobot.BEHAVIOR_FORMATS
_PROMPTS = None          # earobot.PROMPTS（PromptStore 实例）
_BASE_DIR = None         # earobot.BASE_DIR
_RECORDS_DIR = None      # earobot.RECORDS_DIR
_SELF_SENDER = ""        # earobot.SELF_SENDER
_AGENT_GET = None        # 晚绑定 AGENT 句柄 accessor（earobot: lambda: AGENT）


def init(*, live, behavior_formats, prompts, base_dir, records_dir,
         self_sender, agent_getter) -> None:
    """入口装配点：注入配置读取/模板/路径与 AGENT 晚绑定句柄。"""
    global _LIVE, _BEHAVIOR_FORMATS, _PROMPTS, _BASE_DIR, _RECORDS_DIR
    global _SELF_SENDER, _AGENT_GET
    _LIVE = live
    _BEHAVIOR_FORMATS = behavior_formats
    _PROMPTS = prompts
    _BASE_DIR = base_dir
    _RECORDS_DIR = records_dir
    _SELF_SENDER = self_sender
    _AGENT_GET = agent_getter


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def action_mr_owner_digest(groups: list | None = None,
                           label: str = "截至目前",
                           max_age_days: int = 30,
                           max_items: int = 50,
                           scope: str = "closed_only",
                           state: dict | None = None,
                           query=None) -> str:
    """定时任务：分管群「待办 MR」摘要（持续提醒）。

    二十五章（评审定案 C）：数据源 = state.mr_reviews 中分管群、status=done 的
    全部 MR（不限当天），逐 MR 实时查 CodeHub。
    scope（三十三章）：
      - closed_only（默认）：仅列「已闭环、待合入」——名下口径；
      - all_pending（管理员视角）：未闭环 + 已闭环 + 无法访问 全列（未合入即待办），
        管理员不再因意见未闭环的 MR 被排除而怀疑漏推送；每条标注 @作者。
    护栏：近 max_age_days 天、最多 max_items 个、并发 5 路查询（防任务超时）。
    无数据返回空串（配合 raw_notify=true 不发送）。
    state（STATE 快照）与 query（WSBot._query_mr_remote）由薄委托调用时传入。
    """
    from concurrent.futures import ThreadPoolExecutor
    group_list = [str(g) for g in (groups or []) if str(g).strip()]
    if not group_list:
        return ""
    state = (state or {}).get("mr_reviews") or {}
    cutoff = time.time() - max(1, int(max_age_days)) * 86400
    candidates = []
    for key, entry in state.items():
        if not isinstance(entry, dict):
            continue
        if entry.get("status") != "done":
            continue
        if str(entry.get("group_id") or "") not in group_list:
            continue
        ts = float(entry.get("finished_ts") or 0)
        if ts and ts < cutoff:
            continue  # 超过 max_age_days 的历史 MR 不提醒
        repo, mid = key.rsplit("#", 1)
        candidates.append((key, repo, mid, ts))
    candidates.sort(key=lambda x: x[3], reverse=True)
    if len(candidates) > int(max_items):
        print(f"[{now()}] [MR摘要] 候选 {len(candidates)} 个，截断为 {max_items}")
        candidates = candidates[:int(max_items)]
    if not candidates:
        print(f"[{now()}] [MR摘要] 群={group_list} 无候选 MR，跳过发送")
        return ""

    def _check(item):
        key, repo, mid, _ts = item
        url = f"https://codehub-g.huawei.com/{repo}/merge_requests/{mid}"
        entry = state.get(key) or {}
        risk = _behavior.normalize_risk_level(entry.get("risk_level") or "")
        try:
            remote = query(repo, mid)
            cat, _reason = _behavior.classify_mr(
                entry, remote.get("unresolved_discussions_count"),
                remote.get("state", ""), bool(remote.get("forbidden")))
            title = re.sub(r"\s+", " ", str(remote.get("title") or "")).strip()
            author = str(((remote.get("author") or {}).get("username"))
                         if isinstance(remote.get("author"), dict) else "") or ""
            return url, cat, repo, mid, title, risk, author
        except Exception as e:
            print(f"[{now()}] [MR摘要] 查询失败 mr={key}: {type(e).__name__}: {e}")
            return url, "", repo, mid, "", risk, ""

    with ThreadPoolExecutor(max_workers=5) as ex:
        results = list(ex.map(_check, candidates))
    closed = [(url, repo, mid, title, risk, author)
              for url, cat, repo, mid, title, risk, author in results
              if cat == "已闭环"]
    # 三十三章：scope=all_pending（管理员视角）——未闭环也列出，管理员不再
    # 因"作者回复非问题但意见未闭环"的 MR 被排除而怀疑漏了推送
    all_pending = [(url, repo, mid, title, risk, author)
                   for url, cat, repo, mid, title, risk, author in results
                   if cat in ("已闭环", "未闭环", "无法访问")]
    scope = str(scope or "closed_only").strip().lower()
    items = closed if scope != "all_pending" else all_pending
    if not items:
        print(f"[{now()}] [MR摘要] 群={group_list} scope={scope} 无待办 MR，跳过发送")
        return ""
    n = len(items)
    risk_emoji = {"high": "🔴", "medium": "🟡", "low": "🔵", "none": "🟢"}

    def _line(url, mid, title, risk, author):
        head = f"- #{mid} {risk_emoji.get(risk, '⚪')}"
        if scope == "all_pending" and author:
            head += f" @{author}"
        if title:
            head += f" {title[:60]}{'…' if len(title) > 60 else ''}"
        return [head, f"  {url}"]

    if scope == "all_pending":
        unresolved = [(u, r, m, t, k, a)
                      for u, c, r, m, t, k, a in results
                      if c in ("未闭环", "无法访问")]
        lines = [f"📊 {label}，群内 {n} 个 MR 未合入"
                 f"（未闭环 {len(unresolved)} / 待合入 {len(closed)}）："]
        for tag, group in (("未闭环", unresolved), ("已闭环 · 待合入", closed)):
            if not group:
                continue
            lines.append("")
            lines.append(f"**{tag}（{len(group)}）：**")
            grouped = {}
            for url, repo, mid, title, risk, author in group:
                grouped.setdefault(repo, []).append((url, mid, title, risk, author))
            for repo, its in grouped.items():
                short_repo = repo.rsplit("/", 1)[-1]
                lines.append(f"**{short_repo}（{len(its)}）**")
                for it in its:
                    lines.extend(_line(*it))
    else:
        grouped = {}
        for url, repo, mid, title, risk, author in items:
            grouped.setdefault(repo, []).append((url, mid, title, risk, author))
        lines = [f"📊 {label}，您名下 {n} 个 MR 待合入："]
        for repo, its in grouped.items():
            short_repo = repo.rsplit("/", 1)[-1]
            lines.append("")
            lines.append(f"**{short_repo}（{len(its)}）**")
            for it in its:
                lines.extend(_line(*it))
    print(f"[{now()}] [MR摘要] 群={group_list} 候选={len(candidates)} "
          f"scope={scope} 待办={n}（已闭环={len(closed)}）")
    return "\n".join(lines)


async def _build_mr_stats_line(bot, group_id: str, start_dt, label: str) -> str:
    """统计行：检视了多少 MR / 提了多少 issue（CodeHub 实时统计）。"""
    loop = asyncio.get_event_loop()
    reviewed = [(k, v) for k, v in bot._mr_state().items()
                if v.get("status") == "done"
                and str(v.get("group_id") or "") == group_id
                and float(v.get("finished_ts") or 0) >= start_dt.timestamp()]
    total_issues = open_issues = 0
    for k, _v in reviewed:
        repo, mid = k.rsplit("#", 1)
        c = await loop.run_in_executor(None, bot._count_mr_issues, repo, mid)
        total_issues += int(c.get("total") or 0)
        open_issues += int(c.get("open") or 0)
    print(f"[{now()}] [进度汇总] 统计型 群={group_id} 范围={label} "
          f"MR={len(reviewed)} issue={total_issues} 未闭环={open_issues}")
    return (f"📊 {label}该群共检视 {len(reviewed)} 个 MR，"
            f"累计提出 {total_issues} 个 issue（未闭环 {open_issues} 个）")


def _progress_header_parts(counts: dict) -> str:
    """二十八/二十九章：统计头只列非零分类（零值不占篇幅）。"""
    order = (("未检视", "未检视"), ("未闭环", "未闭环"),
             ("已闭环", "已闭环"), ("已合入", "已合入"),
             ("已关闭", "已关闭"), ("无法访问", "无法访问"))
    return " / ".join(f"{name} {counts.get(cat, 0)}"
                      for name, cat in order if counts.get(cat, 0))


def _compact_progress_reason(cat: str, reason: str) -> str:
    """进度清单条目的简短状态（与段标题不重复）。"""
    r = str(reason or "").strip()
    if cat in ("未检视", "已合入"):
        return ""
    if cat == "未闭环":
        return r.replace("当前MR还有", "还有")
    if cat == "已闭环":
        return ("意见已全部关闭，待合入" if "全部关闭" in r else "待合入")
    if cat == "已关闭":
        return "MR 已关闭"
    if cat == "无法访问":
        return "无权限（403）"
    return r


async def _build_mr_progress_list(bot, group_id: str, start_dt, label: str,
                                   sections: set) -> str:
    """进度清单：扫描 chat.jsonl + 逐 MR 分类，按 sections 展示明细段。"""
    mrs = _behavior.scan_chat_mrs(_RECORDS_DIR / "chat.jsonl", group_id,
                                  start_dt, _SELF_SENDER)
    if not mrs:
        tpl = _BEHAVIOR_FORMATS.get("mr_progress_empty",
                                     "📊 {{label}}该群暂无 MR 记录")
        return _render_tpl(tpl, {"label": label})
    loop = asyncio.get_event_loop()
    state = bot._mr_state()
    groups = {"未检视": [], "未闭环": [], "已闭环": [], "已合入": [],
              "已关闭": [], "无法访问": []}
    for url, repo, mid, _ts in mrs:
        key = f"{repo}#{mid}"
        entry = state.get(key) or bot._mr_tasks.get(key) or {}
        # 所有 MR 都查 remote：merged/closed/403 优先判定
        remote = await loop.run_in_executor(None, bot._query_mr_remote,
                                            repo, mid)
        cat, reason = _behavior.classify_mr(
            entry, remote.get("unresolved_discussions_count"),
            remote.get("state", ""), bool(remote.get("forbidden")))
        groups[cat].append((url, reason))
    counts = {cat: len(groups[cat]) for cat in groups}
    header_tpl = _BEHAVIOR_FORMATS.get(
        "mr_progress_header_compact",
        "📊 {{label}}该群共 {{total}} 个 MR：{{parts}}")
    lines = [_render_tpl(header_tpl, {
        "label": label, "total": len(mrs),
        "parts": _progress_header_parts(counts),
    })]
    item_tpl = _BEHAVIOR_FORMATS.get(
        "mr_progress_item_compact", "- {{url}}{{reason}}")
    section_tpl = _BEHAVIOR_FORMATS.get(
        "mr_progress_section", "**{{name}}（{{count}}）：**")
    for title, cat in (("尚未检视", "未检视"), ("未闭环", "未闭环"),
                       ("已闭环 · 待合入", "已闭环"), ("已合入", "已合入"),
                       ("已关闭", "已关闭"), ("无法访问", "无法访问")):
        if cat not in sections:
            continue
        items = groups[cat]
        if not items:
            continue
        lines.append("")
        lines.append(_render_tpl(section_tpl, {
            "name": title, "count": len(items)}))
        for url, reason in items:
            short = _compact_progress_reason(cat, reason)
            suffix = f"  （{short}）" if short else ""
            lines.append(_render_tpl(item_tpl, {
                "url": url, "reason": suffix}))
    print(f"[{now()}] [进度汇总] 群={group_id} 范围={label} MR={len(mrs)} "
          f"未检视={len(groups['未检视'])} 未闭环={len(groups['未闭环'])} "
          f"已闭环={len(groups['已闭环'])} 已合入={len(groups['已合入'])}")
    return "\n".join(lines)


def _audit_progress_intent(group_id: str, sender: str, text: str,
                           decision: dict, action: str,
                           fallback: bool = False) -> None:
    """二十九章：进度意图判定审计（便于复核误判）。"""
    if not bool(_LIVE("mr_progress_intent_audit", True)):
        return
    try:
        path = _BASE_DIR / "logs" / "mr-progress-intent.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        rec = {
            "ts": now(), "group": group_id, "sender": sender,
            "text": str(text or "")[:200],
            "intent": (decision or {}).get("intent"),
            "time": (decision or {}).get("time"),
            "sections": sorted((decision or {}).get("sections") or []),
            "list": bool((decision or {}).get("list")),
            "evidence": str((decision or {}).get("evidence") or "")[:200],
            "action": action, "fallback": bool(fallback),
        }
        with path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except Exception as e:
        print(f"[{now()}] [进度审计] 审计落盘失败 group={group_id}: "
              f"{type(e).__name__}: {e}")


def _judge_progress_intent(group_id: str, text: str, ctx: dict):
    """二十九章：LLM 判定进度查询意图。返回 (decision|None, ok)。

    失败/输出不可解析 → (None, False)，调用方回退关键词逻辑。
    """
    agent = _AGENT_GET() if _AGENT_GET else None
    if agent is None:
        return None, False
    try:
        last = ""
        if ctx:
            last = (f"时间范围：{ctx.get('label') or ''}；"
                    f"回答摘要：{str(ctx.get('summary') or '')[:300]}")
        _now_dt = datetime.now()
        _today = (f"{_now_dt.strftime('%Y-%m-%d')} "
                  f"周{'一二三四五六日'[_now_dt.weekday()]}")
        prompt = _PROMPTS.get("mr-progress-intent", {
            "user_msg": str(text or "")[
                :int(_LIVE("mr_progress_intent_max_chars", 500))],
            "last_progress": last,
            "today": _today,
        })
        res = agent.ask_once(
            prompt, timeout=int(_LIVE("mr_progress_intent_timeout_sec", 60)))
        decision = _behavior.parse_progress_intent(
            res.text if res.ok else "")
        if not decision.get("ok"):
            print(f"[{now()}] [进度意图] LLM 输出不可解析，回退关键词 "
                  f"群={group_id}")
            return None, False
        print(f"[{now()}] [进度意图] 群={group_id} "
              f"intent={decision['intent']} time={decision['time']} "
              f"list={decision['list']} "
              f"sections={','.join(sorted(decision['sections'])) or '-'}")
        return decision, True
    except Exception as e:
        print(f"[{now()}] [进度意图] 判定异常，回退关键词 群={group_id}: "
              f"{type(e).__name__}: {e}")
        return None, False


async def _handle_mr_progress(bot, sender: str, group_id: str, text: str,
                              msg_id: str) -> bool:
    """十九章 + 二十九章：MR 检视进度查询（仅 MR 专用群 + 白名单用户）。

    意图由 LLM 判定（INTENT/TIME/SECTIONS/LIST），失败回退关键词。
    权限始终在代码侧校验；非管理员明确拒绝（不落答疑）。
    """
    ctx = bot._mr_progress_ctx.get(group_id or f"p:{sender}")
    if ctx and time.time() - float(ctx.get("ts") or 0) >= 600:
        ctx = None  # 上下文过期
    mode = str(_LIVE("mr_progress_intent_mode", "llm_prefilter")
               or "llm_prefilter")
    decision = None
    if mode != "keyword":
        candidate = (mode == "llm" or bool(ctx)
                     or _behavior.progress_intent_prefilter(text))
        if candidate:
            loop = asyncio.get_event_loop()
            decision, ok = await loop.run_in_executor(
                None, bot._judge_progress_intent, group_id, text, ctx)
            if not ok:
                print(f"[{now()}] [进度意图] 判定失败，回退关键词 "
                      f"群={group_id}")
            if decision and decision["intent"] == "NOT_PROGRESS":
                bot._audit_progress_intent(
                    group_id, sender, text, decision, "not_progress")
                return False
        else:
            return False
    if decision is None:
        # 关键词兜底（LLM 关闭 / 失败 / 输出非法）
        is_queue = bool(_behavior.QUEUE_QUERY_RE.search(text or ""))
        is_followup = bool(_behavior.is_list_followup(text))
        if (not is_queue
                and not _behavior.PROGRESS_QUERY_RE.search(text or "")
                and not is_followup):
            return False
        if is_queue:
            decision = {"intent": "QUEUE", "time": "UNKNOWN",
                        "sections": set(), "list": False,
                        "evidence": "keyword"}
        elif is_followup:
            decision = {"intent": "PROGRESS_LIST", "time": "UNKNOWN",
                        "sections": set(), "list": True,
                        "evidence": "keyword"}
        elif _behavior.is_stats_query(text):
            decision = {"intent": "PROGRESS_STATS", "time": "UNKNOWN",
                        "sections": set(),
                        "list": _behavior.wants_list(text),
                        "evidence": "keyword"}
        else:
            decision = {
                "intent": "PROGRESS", "time": "UNKNOWN",
                "sections": _behavior.progress_sections_for_query(text),
                "list": _behavior.wants_list(text), "evidence": "keyword"}
        bot._audit_progress_intent(
            group_id, sender, text, decision, "keyword_fallback", True)
    # 意图确认是进度类 → 再判权限：无权限明确拒绝（不落到答疑，
    # 否则非管理员绕道答疑同样能问出进度信息）
    allowed = bot._mr_progress_allowed(group_id)
    if not allowed or sender.lower() not in allowed:
        tpl = _BEHAVIOR_FORMATS.get(
            "mr_progress_denied",
            "🔒 MR 检视进度查询仅对管理员开放（本群管理员：{{admins}}）")
        await bot.send_reply_with_quote(group_id, msg_id, _render_tpl(
            tpl, {"admins": "、".join(allowed) if allowed else "未配置"}))
        bot._audit_progress_intent(
            group_id, sender, text, decision, "denied")
        print(f"[{now()}] [进度汇总] 拒绝非管理员 sender={sender} 群={group_id}")
        return True
    all_sections = {"未检视", "未闭环", "已闭环", "已合入", "已关闭", "无法访问"}
    intent = decision["intent"]
    if intent == "QUEUE":
        msg = bot._mr_queue_status_text()
        bot._audit_progress_intent(
            group_id, sender, text, decision, "answered")
        print(f"[{now()}] [进度汇总] 队列状态 群={group_id} "
              f"运行={sum(1 for v in bot._mr_tasks.values() if v.get('status') in ('pending','running'))} "
              f"排队={len(bot._mr_queue)}")
        await bot.send_reply_with_quote(group_id, msg_id, msg)
        return True
    # 时间范围：追问优先沿用上一轮；LLM token 次之；最后按原文解析
    if (intent == "PROGRESS_LIST"
            and decision.get("time") in (None, "", "UNKNOWN") and ctx):
        start_dt, label = ctx["start_dt"], ctx["label"]
    elif decision.get("time") and decision["time"] != "UNKNOWN":
        start_dt, label = _behavior.progress_time_from_token(
            decision["time"])
    else:
        start_dt, label = _behavior.parse_progress_time_range(text)
    # 三十七章：私聊聚合——群消息用当前群；私聊用该管理员可访问的 MR 群
    targets = ([group_id] if group_id
               else bot._mr_progress_target_groups(sender))
    parts = []
    for _gid in targets:
        if intent == "PROGRESS_LIST":
            sections = decision.get("sections") or all_sections
            part = await bot._build_mr_progress_list(
                _gid, start_dt, label, sections)
        elif intent == "PROGRESS_STATS":
            part = await bot._build_mr_stats_line(_gid, start_dt, label)
            if decision.get("list"):
                lst = await bot._build_mr_progress_list(
                    _gid, start_dt, label, all_sections)
                part = part + "\n\n" + lst
        else:  # PROGRESS
            sections = decision.get("sections") or {
                "未检视", "未闭环", "已闭环", "已合入"}
            if decision.get("list"):
                sections = all_sections
            part = await bot._build_mr_progress_list(
                _gid, start_dt, label, sections)
        if not part or "merge_requests" not in part:
            continue  # 该群窗口内无 MR（空段跳过，避免聚合刷屏）
        parts.append(part if len(targets) == 1 else f"【{_gid}】\n{part}")
    msg = "\n\n".join(parts) or _BEHAVIOR_FORMATS.get(
        "mr_progress_empty", "📊 该时间范围内没有 MR 记录。")
    bot._mr_progress_ctx[group_id or f"p:{sender}"] = {
        "ts": time.time(), "start_dt": start_dt, "label": label,
        "summary": msg[:300]}
    bot._audit_progress_intent(
        group_id, sender, text, decision, "answered")
    print(f"[{now()}] [进度汇总] 群={group_id or '私聊'} 范围={label} "
          f"intent={intent} 目标群={len(targets)} len={len(msg)}")
    await bot.send_reply_with_quote(group_id or sender, msg_id, msg)
    return True


# ── T15 迁移（步序⑦a）：进度查询辅助族（自 WSBot 方法体搬迁，
#    签名/行为/日志文案不变；live/mr_review_group_ids 由 earobot 薄委托
#    调用时传入——保持 mock.patch(earobot._live) 兼容） ──────────────

def _mr_progress_allowed(group_id: str = "", live=None) -> tuple:
    """十九章：进度查询权限白名单（小写）。按群配置优先，未配置回退全局。"""
    by_group = (live or _LIVE)("mr_progress_allowed_by_group", {}) or {}
    names = by_group.get(str(group_id or "")) if group_id else None
    if names is None:
        names = (live or _LIVE)("mr_progress_allowed", ()) or ()
    return tuple(str(a).strip().lower() for a in names)


def _mr_progress_target_groups(sender: str, live=None,
                                mr_review_group_ids=None) -> list:
    """三十七章：私聊进度查询的目标群。

    优先：mr_progress_allowed_by_group 中该 sender 有权限的 MR 群；
    无专属配置时回退全部 MR 检视群（全局白名单管理员视角）。
    """
    me = (sender or "").strip().lower()
    by_group = (live or _LIVE)("mr_progress_allowed_by_group", {}) or {}
    all_mr = (mr_review_group_ids() if mr_review_group_ids
              else _mr_review_groups_fallback())
    mine = [g for g in all_mr
            if me in {str(x).strip().lower()
                      for x in (by_group.get(g) or [])}]
    return mine or all_mr


def _mr_review_groups_fallback() -> list:
    """无注入时兜底（装配点总是注入 mr_review_group_ids；正常不走到）。"""
    return []


def _query_mr_remote(repo: str, mr_id: str) -> dict:
    """十九章：查 MR 的 state + unresolved_discussions_count + title（失败返回 {}）。

    Windows 注意：npm 只生成 .cmd/.ps1 shim，Python subprocess 直接传
    "codehub-cli" 会 FileNotFoundError（CreateProcess 不应用 PATHEXT）——
    必须经 shutil.which 解析到 .CMD 全路径。
    """
    import shutil
    import subprocess
    exe = shutil.which("codehub-cli")
    if not exe:
        print(f"[{now()}] [进度汇总] codehub-cli 不可用，降级本地判定")
        return {}
    try:
        p = subprocess.run(
            [exe, "mr", "view", str(mr_id), "-p", repo,
             "--host", "green", "--format", "json",
             "--json", "state,unresolved_discussions_count,title,author"],
            capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=15)
        if p.returncode == 0 and p.stdout.strip():
            return json.loads(p.stdout)
        _blob = ((p.stdout or "") + (p.stderr or "")).lower()
        if "403" in _blob or "unauthorized" in _blob or "ch.00401008" in _blob:
            # 无权限仓库：单独归类，不能算"未闭环"（2026-11-19 实盘 bug）
            print(f"[{now()}] [进度汇总] 无权限(403) mr={mr_id}")
            return {"forbidden": True}
        print(f"[{now()}] [进度汇总] CodeHub 查询失败 mr={mr_id} "
              f"exit={p.returncode} {(p.stderr or '')[:150]}")
    except Exception as e:
        print(f"[{now()}] [进度汇总] CodeHub 查询异常 mr={mr_id}: "
              f"{type(e).__name__}: {e}")
    return {}


def _count_mr_issues(repo: str, mr_id: str) -> dict:
    """十九章：统计某 MR 的 issue（行级 Discussion，individual_note=False）。

    返回 {"total": 累计提出数, "open": 未闭环数}；失败返回 {}。
    """
    import shutil
    import subprocess
    exe = shutil.which("codehub-cli")
    if not exe:
        return {}
    try:
        p = subprocess.run(
            [exe, "mr", "review", "list", str(mr_id), "-p", repo,
             "--host", "green", "--format", "json"],
            capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=20)
        if p.returncode != 0 or not p.stdout.strip():
            print(f"[{now()}] [进度汇总] issue 统计失败 mr={mr_id} "
                  f"exit={p.returncode} {(p.stderr or '')[:120]}")
            return {}
        data = json.loads(p.stdout)
        items = (data if isinstance(data, list)
                 else data.get("reviews") or data.get("discussions") or [])
        total = open_ = 0
        for r in items:
            if not isinstance(r, dict):
                continue
            if r.get("individual_note") is False:  # Discussion=行级 issue
                total += 1
                if not r.get("resolved"):
                    open_ += 1
        return {"total": total, "open": open_}
    except Exception as e:
        print(f"[{now()}] [进度汇总] issue 统计异常 mr={mr_id}: "
              f"{type(e).__name__}: {e}")
        return {}

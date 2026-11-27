# -*- coding: utf-8 -*-
"""mr-review / protection 子模块（T09 / DD-004）：高风险回复保护链。

自 earobot.py 原位搬迁（只搬迁不改规则，行为不变，[回复判定]/[自动关闭]/
[复检覆盖]/[知识库]/[Discussion]/[Note] 日志文案不变）：
- _judge_replies_llm：独立 LLM 判定 MR 作者回复语义（失败回退关键词）；
- _audit_reply_judge：回复判定审计日志；
- _apply_reply_verdicts：按 LLM 判定关闭 NON_ISSUE（PROTECTED_RISK_LEVELS
  四级口径 high/medium_func/fail/unknown 不变——仅 auto_close_levels 内
  级别允许关闭，high/medium_func 无代码证据不自动关闭）；
- _auto_resolve_issues：按 agent ISSUE 判定关闭 + 关键词兜底（同受白名单约束）；
- _resolve_issue / _read_repo_line / _fetch_closed_issue_positions /
  _close_duplicate_positions / _filter_closed_risks / _build_filtered_history /
  _latest_recheck_note_ids / _delete_old_recheck_notes /
  _archive_bad_smells_from_risks / _archive_bad_smell_cases /
  _record_ignore_reason。

依赖方向：仅支撑域（eabot.behavior）；禁止 import earobot（DTC-701/702）。
live 配置读取与 fetch_discussions（earobot 侧 WSBot 静态方法）由薄委托
在调用时传入（保持 mock.patch(earobot._live / WSBot.xxx) 兼容）。
"""
import json
import re
import subprocess
from datetime import datetime
from pathlib import Path

from eabot import behavior as _behavior

# ── 装配点（earobot.py import 时注入；eabot 不反向依赖 earobot） ──
_LIVE = None          # earobot._live
_PROMPTS = None        # earobot.PROMPTS（PromptStore 实例）
_ASK_AGENT = None      # earobot.ask_agent
_BASE_DIR = None       # earobot.BASE_DIR
_SELF_SENDER = ""       # earobot.SELF_SENDER


def init(*, live, prompts, ask_agent, base_dir, self_sender) -> None:
    """入口装配点：注入配置读取/prompt/agent 调用/路径等 earobot 侧依赖。"""
    global _LIVE, _PROMPTS, _ASK_AGENT, _BASE_DIR, _SELF_SENDER
    _LIVE = live
    _PROMPTS = prompts
    _ASK_AGENT = ask_agent
    _BASE_DIR = base_dir
    _SELF_SENDER = self_sender


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _judge_replies_llm(bot, repo: str, mr_id: str, mr_url: str,
                       open_issues: list, mr_author: str):
    """二十七章：独立 LLM 判定 MR 作者回复语义。

    返回 (verdicts, ok)：
    - 开关关闭 / 无 MR 作者回复 → ({}, True)（无需兜底）
    - LLM 失败 / 输出不可解析 → ({}, False)（调用方回退关键词）
    """
    if not bool(_LIVE("mr_reply_judge_enabled", True)):
        return {}, True
    targets = [it for it in open_issues
               if _behavior.has_author_reply(it, mr_author)]
    if not targets:
        return {}, True
    try:
        prompt = _PROMPTS.get("mr-reply-judge", {
            "mr_url": mr_url,
            "mr_author": mr_author,
            "issues_block": _behavior.format_reply_judge_input(
                targets, mr_author,
                int(_LIVE("mr_reply_judge_max_replies", 5)),
                int(_LIVE("mr_reply_judge_max_chars", 500))),
        })
        reply = _ASK_AGENT(
            prompt, chat_key=f"mr_reply_judge:{repo}#{mr_id}",
            timeout=int(_LIVE("mr_reply_judge_timeout_sec", 120)),
            kind="chat")
        valid = [it.get("id") for it in targets if it.get("id")]
        verdicts = _behavior.parse_reply_verdicts(reply or "", valid)
        if not verdicts:
            print(f"[{now()}] [回复判定] LLM 无有效输出，回退关键词 mr={mr_id}")
            return {}, False
        counts = {}
        for v in verdicts.values():
            counts[v["verdict"]] = counts.get(v["verdict"], 0) + 1
        print(f"[{now()}] [回复判定] mr={mr_id} 意见={len(targets)} 判定="
              + ",".join(f"{k}:{v}" for k, v in counts.items()))
        return verdicts, True
    except Exception as e:
        print(f"[{now()}] [回复判定] 判定异常，回退关键词 mr={mr_id}: "
              f"{type(e).__name__}: {e}")
        return {}, False


def _audit_reply_judge(repo: str, mr_id: str, discussion_id: str,
                       verdict: dict, action: str) -> None:
    """二十七章：回复判定审计日志（便于复核误关闭）。"""
    if not bool(_LIVE("mr_reply_judge_audit", True)):
        return
    try:
        path = _BASE_DIR / "logs" / "mr-reply-judge.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        rec = {"ts": now(), "mr": f"{repo}#{mr_id}",
               "issue_id": str(discussion_id),
               "verdict": (verdict or {}).get("verdict"),
               "evidence": str((verdict or {}).get("evidence") or "")[:300],
               "action": action}
        with path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except Exception as e:
        print(f"[{now()}] [判定审计] 审计落盘失败 mr={repo}#{mr_id}: "
              f"{type(e).__name__}: {e}")


def _apply_reply_verdicts(bot, repo: str, mr_id: str, verdicts: dict,
                          open_issues: list, mr_author: str,
                          live=None) -> dict:
    """二十七/三十章：按 LLM 判定关闭 NON_ISSUE（仅限 MR 作者回复）。

    三十章：只有 auto_close_levels 内的级别允许关闭；high/medium_func/fail/
    unknown 保留（需代码证据或 committer/管理员手动 resolve）。
    live 由 WSBot 薄委托在调用时传入（保持 mock.patch(earobot._live) 兼容）。
    """
    if live is None:
        live = _LIVE
    _raw_levels = live("mr_reply_judge_auto_close_levels",
                       ["medium", "low", "none"])
    if isinstance(_raw_levels, str):
        _raw_levels = [_raw_levels]
    auto_levels = {str(x).strip().lower() for x in (_raw_levels or [])}
    result = {"resolved": [], "skipped": 0, "failed": 0, "protected": []}
    by_id = {str(it.get("id") or "").lower(): it for it in open_issues}
    for did, v in (verdicts or {}).items():
        if v.get("verdict") not in _behavior.REPLY_CLOSABLE:
            continue
        it = by_id.get(did) or {}
        if not _behavior.has_author_reply(it, mr_author):
            result["skipped"] += 1
            print(f"[{now()}] [回复判定] 跳过 discussion={did[:8]} "
                  f"（无 MR 作者回复）")
            bot._audit_reply_judge(repo, mr_id, did, v, "skipped_no_author")
            continue
        # 三十章：高风险级别不允许仅凭作者回复关闭
        level = str(it.get("risk_level") or "unknown").strip().lower()
        if level not in auto_levels:
            loc = f"{it.get('file_path') or ''}:{it.get('line') or ''}"
            result["protected"].append(
                (did, loc, level, str(v.get("evidence") or "")))
            bot._audit_reply_judge(repo, mr_id, did, v, "protected_level")
            print(f"[{now()}] [回复判定] 保留 {level} 意见 "
                  f"discussion={did[:8]}（作者回复非问题，需代码证据/"
                  f"committer 手动关闭）")
            continue
        if bot._resolve_issue(repo, mr_id, did):
            loc = f"{it.get('file_path') or ''}:{it.get('line') or ''}"
            result["resolved"].append((did, loc))
            # 知识库只收作者**原文**（LLM evidence 是摘要，会污染知识库）；
            # 原文不足 10 字符（如「无影响」）时由 _record_ignore_reason 跳过
            _reason = ""
            for r in reversed(it.get("replies") or []):
                if not isinstance(r, dict):
                    continue
                if (str(r.get("author") or "").strip().lower()
                        == str(mr_author or "").strip().lower()):
                    _reason = str(r.get("body") or "").strip()
                    break
            bot._record_ignore_reason(repo, mr_id, it, reason=_reason)
            print(f"[{now()}] [回复判定] 关闭 discussion={did[:8]} "
                  f"依据={str(v.get('evidence') or '')[:60]}")
            bot._audit_reply_judge(repo, mr_id, did, v, "resolved")
        else:
            result["failed"] += 1
            bot._audit_reply_judge(repo, mr_id, did, v, "resolve_failed")
    return result


def _resolve_issue(repo: str, mr_id: str, discussion_id: str) -> bool:
    """二十一章：resolve 一条 Discussion（关闭 issue）。失败重试 1 次。"""
    import shutil
    exe = shutil.which("codehub-cli")
    if not exe:
        return False
    for attempt in (1, 2):
        try:
            p = subprocess.run(
                [exe, "mr", "review", "resolve", str(mr_id),
                 "--discussion", str(discussion_id), "-p", repo,
                 "--host", "green"],
                capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=20)
            if p.returncode == 0:
                return True
            print(f"[{now()}] [自动关闭] resolve 失败(第{attempt}次) "
                  f"discussion={discussion_id[:12]} exit={p.returncode} "
                  f"{(p.stderr or p.stdout or '')[:120]}")
        except Exception as e:
            print(f"[{now()}] [自动关闭] resolve 异常(第{attempt}次) "
                  f"discussion={discussion_id[:12]}: {type(e).__name__}: {e}")
    return False


def _auto_resolve_issues(bot, repo: str, mr_id: str, reply: str,
                         open_issues: list, keyword_fallback: bool = True,
                         mr_author: str = "", live=None) -> dict:
    """二十一章：按 agent 的 ISSUE 判定关闭「已解决 / 不成立」的意见。

    返回 {"resolved": [(id, 位置)], "kept": N, "failed": N, "parsed": N}。
    只处理注入清单内的 id（防编造）；失败不影响检视主流程。

    二十七章：keyword_fallback=False 表示 LLM 回复判定已成功——
    关键词兜底不再覆盖 LLM 结论（避免「这不是问题吗？」被误关）；
    且兜底只认 MR 作者回复（mr_author 为空则不做兜底）。

    三十章/三十一章：关键词兜底同受 mr_reply_judge_auto_close_levels
    白名单约束（与 _apply_reply_verdicts 一致）——high/medium_func/fail/
    unknown 不允许仅凭作者回复关闭，需代码证据或 committer 手动 resolve。
    live 由 WSBot 薄委托在调用时传入（保持 mock.patch(earobot._live) 兼容）。
    """
    if live is None:
        live = _LIVE
    result = {"resolved": [], "kept": 0, "failed": 0, "parsed": 0}
    if not open_issues:
        return result
    valid = [it.get("id") for it in open_issues if it.get("id")]
    verdicts = _behavior.parse_issue_verdicts(reply or "", valid)
    result["parsed"] = len(verdicts)
    if not verdicts:
        print(f"[{now()}] [自动关闭] agent 未输出 ISSUE 判定，"
              f"进入回复关键词兜底 mr={mr_id}")
    by_id = {str(it.get("id") or "").lower(): it for it in open_issues}
    counts = {}
    for did, v in verdicts.items():
        counts[v["status"]] = counts.get(v["status"], 0) + 1
        if v["status"] in _behavior.RESOLVABLE_VERDICTS:
            if bot._resolve_issue(repo, mr_id, did):
                it = by_id.get(did) or {}
                loc = f"{it.get('file_path') or ''}:{it.get('line') or ''}"
                result["resolved"].append((did, loc))
                # 二十二章：依据作者回复判定"不成立"的，忽略理由自动写入知识库
                if v["status"] == "不成立":
                    bot._record_ignore_reason(repo, mr_id, it)
            else:
                result["failed"] += 1
        else:
            result["kept"] += 1

    # 二十二章兜底（实盘 bug：MR 171 作者回复"非问题"但 agent 判部分解决，
    # 意见悬挂）：agent 未判可关闭时，若 MR 作者回复命中忽略语义
    # （忽略/非问题/误报等）→ 直接关闭（关键词直判）。
    # 二十七章：LLM 判定成功时不再启用（LLM 结论优先）；无作者工号则不兜底。
    if keyword_fallback and mr_author:
        # 三十章：关键词兜底同受 auto_close_levels 白名单约束——
        # high/medium_func/fail/unknown 不允许仅凭作者回复关闭
        _raw_levels = live("mr_reply_judge_auto_close_levels",
                            ["medium", "low", "none"])
        if isinstance(_raw_levels, str):
            _raw_levels = [_raw_levels]
        auto_levels = {str(x).strip().lower() for x in (_raw_levels or [])}
        for it in open_issues:
            did = str(it.get("id") or "").lower()
            v = verdicts.get(did)
            if v and v["status"] in _behavior.RESOLVABLE_VERDICTS:
                continue  # 正常流程已关闭
            if not _behavior.has_author_reply(it, mr_author):
                continue
            reason = ""
            for r in (it.get("replies") or []):
                if not isinstance(r, dict):
                    continue
                if (str(r.get("author") or "").strip().lower()
                        != mr_author.strip().lower()):
                    continue  # 只认 MR 作者回复
                body = str(r.get("body") or "").strip()
                if body and _behavior.REPLY_IGNORE_RE.search(body):
                    reason = body
                    break
            if not reason:
                continue
            level = str(it.get("risk_level") or "unknown").strip().lower()
            if level not in auto_levels:
                loc = f"{it.get('file_path') or ''}:{it.get('line') or ''}"
                result["protected"] = (result.get("protected") or []) + [
                    (did, loc, level, reason[:60])]
                print(f"[{now()}] [自动关闭] 保留 {level} 意见 "
                      f"discussion={did[:8]}（关键词兜底不关闭受保护级别，"
                      f"需代码证据/committer 手动关闭）")
                continue
            if bot._resolve_issue(repo, mr_id, did):
                loc = f"{it.get('file_path') or ''}:{it.get('line') or ''}"
                result["resolved"].append((did, loc))
                bot._record_ignore_reason(repo, mr_id, it)
                if v:
                    result["kept"] = max(0, result["kept"] - 1)
                print(f"[{now()}] [自动关闭] 依据回复关键词关闭 "
                      f"discussion={did[:8]}「{reason[:40]}」")
            else:
                result["failed"] += 1
    print(f"[{now()}] [自动关闭] mr={mr_id} 判定="
          + ",".join(f"{k}:{v}" for k, v in counts.items())
          + f" resolve成功={len(result['resolved'])} 失败={result['failed']}"
          f" 保持={result['kept']}")
    return result


def _delete_old_recheck_notes(repo: str, mr_id: str, state_entry: dict) -> dict:
    """二十二章：删除旧复检 Note（保留首检 Note）。

    识别优先级：state.recheck_note_ids → 兜底「🔄 重新检视 #」标记 + author=bot。
    返回 {"deleted": N, "failed": M, "ids": [...], "failed_ids": [...]}；
    失败不阻塞新 Note 发布（调用方会复用失败的那条，避免越积越多）。
    """
    import shutil
    result = {"deleted": 0, "failed": 0, "ids": [], "failed_ids": []}
    exe = shutil.which("codehub-cli")
    if not exe:
        return result
    recorded = [str(x) for x in ((state_entry or {}).get("recheck_note_ids") or [])]
    try:
        p = subprocess.run(
            [exe, "mr", "review", "list", str(mr_id), "-p", repo,
             "--host", "green", "--format", "json"],
            capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=20)
        if p.returncode != 0 or not p.stdout.strip():
            print(f"[{now()}] [复检覆盖] 列出 Note 失败 mr={mr_id} "
                  f"exit={p.returncode} {(p.stderr or '')[:120]}")
            return result
        data = json.loads(p.stdout)
        items = (data if isinstance(data, list)
                 else data.get("reviews") or data.get("discussions") or [])
        me = str(_SELF_SENDER or "").strip().lower()
        targets = []
        for r in items:
            if not isinstance(r, dict):
                continue
            if str(r.get("individual_note")).strip().lower() != "true":
                continue
            for n in (r.get("notes") or []):
                if not isinstance(n, dict):
                    continue
                who = str(((n.get("author") or {}).get("username")) or "").lower()
                if me and who != me:
                    continue  # 只删 bot 自己的 Note
                nid = str(n.get("id") or "")
                body = str(n.get("body") or "")
                if not nid:
                    continue
                if nid in recorded or "🔄 重新检视 #" in body:
                    targets.append(nid)
        for nid in targets:
            ok = False
            for _attempt in (1, 2):
                try:
                    d = subprocess.run(
                        [exe, "mr", "review", "delete", str(mr_id),
                         "--note-id", nid, "-y", "-p", repo, "--host", "green"],
                        capture_output=True, text=True, encoding="utf-8",
                        errors="replace", timeout=20)
                    if d.returncode == 0:
                        ok = True
                        break
                    print(f"[{now()}] [复检覆盖] 删除失败 note={nid} "
                          f"exit={d.returncode} {(d.stderr or d.stdout or '')[:120]}")
                except Exception as e:
                    print(f"[{now()}] [复检覆盖] 删除异常 note={nid}: "
                          f"{type(e).__name__}: {e}")
            if ok:
                result["deleted"] += 1
                result["ids"].append(nid)
            else:
                result["failed"] += 1
                result["failed_ids"].append(nid)
        print(f"[{now()}] [复检覆盖] mr={mr_id} 旧复检 Note 删除成功="
              f"{result['deleted']} 失败={result['failed']}")
    except Exception as e:
        print(f"[{now()}] [复检覆盖] 删除旧 Note 异常 mr={mr_id}: "
              f"{type(e).__name__}: {e}")
    return result


def _read_repo_line(repo: str, file_path: str, line) -> str:
    """从本地 clone 读取指定文件第 line 行（用于行号漂移时的内容比对）。

    clone 目录：~/.mr-reviewer/project/<branch>/<repo 的 / 换 _>/<file_path>。
    失败返回空串（降级为行号匹配）。
    """
    try:
        m = re.search(r"\d+", str(line or ""))
        if not m:
            return ""
        ln = int(m.group(0))
    except Exception:
        return ""
    safe = str(repo or "").replace("/", "_")
    base = Path.home() / ".mr-reviewer" / "project"
    try:
        for d in base.glob(f"*/{safe}"):
            p = d / file_path
            if not p.exists():
                continue
            with open(p, encoding="utf-8", errors="replace") as f:
                for i, text in enumerate(f, 1):
                    if i == ln:
                        return text.strip()
    except Exception:
        return ""
    return ""


def _fetch_closed_issue_positions(repo: str, mr_id: str,
                                  fetch_discussions=None) -> list:
    """二十六章：拉取**已关闭**（resolved=True）的 bot 意见位置。

    返回 {(file_path, line)}；失败返回空集（降级：不过滤）。
    fetch_discussions（earobot 侧 WSBot._fetch_discussions）由薄委托调用时传入。
    """
    try:
        items = fetch_discussions(repo, mr_id)
        out = []
        for r in items:
            if not isinstance(r, dict):
                continue
            if str(r.get("individual_note")).strip().lower() != "false":
                continue
            if str(r.get("resolved")).strip().lower() not in ("true", "1"):
                continue
            note = (r.get("notes") or [{}])[0] if r.get("notes") else {}
            # 注意：**不限制作者**——作者/同事/Sophie 提的意见被 resolved，
            # 同样表示"该位置已确认处理"，复检不应再按代码证据重提。
            # （实盘 357：10 条意见全部是真人提的，旧实现只认 bot → 0 处 →
            #   复检把作者已确认的问题又判"未解决"）
            pos = (note or {}).get("position") or {}
            if not isinstance(pos, dict):
                pos = {}
            fp = ((note or {}).get("file_path")
                  or pos.get("new_path") or pos.get("old_path") or "")
            ln = ((note or {}).get("line")
                  or pos.get("new_line") or pos.get("old_line") or "")
            if not fp:
                continue
            # 代码行内容（行号漂移时按内容匹配同一问题）
            code = _behavior.extract_code_line_from_diff(
                str((note or {}).get("diff") or ""), ln)
            if not code:
                # diff 提取失败时，从本地 clone 按原行号读取兜底
                code = _read_repo_line(repo, str(fp), ln)
            out.append({"file_path": str(fp), "line": str(ln), "code": code})
        print(f"[{now()}] [Discussion] 已关闭意见位置: {len(out)} 处 mr={mr_id}")
        return out
    except Exception as e:
        print(f"[{now()}] [Discussion] 拉取已关闭意见异常 mr={mr_id}: "
              f"{type(e).__name__}: {e}")
        return []


def _close_duplicate_positions(repo: str, mr_id: str,
                               fetch_discussions=None) -> int:
    """二十六章兜底：复检提交后，若新意见与「已关闭位置」重复（同文件同行），
    直接关闭——初检已确认过（作者回复/已解决），重复确认体验很差。

    返回关闭数量。失败返回 0（不影响主流程）。
    fetch_discussions（earobot 侧 WSBot._fetch_discussions）由薄委托调用时传入。
    """
    try:
        items = fetch_discussions(repo, mr_id)
        if not items:
            return 0
        me = str(_SELF_SENDER or "").strip().lower()
        closed_items, open_dups = [], []
        for r in items:
            if not isinstance(r, dict):
                continue
            if str(r.get("individual_note")).strip().lower() != "false":
                continue
            notes = r.get("notes") or []
            note = notes[0] if notes else {}
            who = str(((note.get("author") or {}).get("username")
                       if isinstance(note, dict) else "") or "").lower()
            pos = (note or {}).get("position") or {}
            if not isinstance(pos, dict):
                pos = {}
            fp = ((note or {}).get("file_path")
                  or pos.get("new_path") or pos.get("old_path") or "")
            ln = ((note or {}).get("line")
                  or pos.get("new_line") or pos.get("old_line") or "")
            if not fp:
                continue
            code = _behavior.extract_code_line_from_diff(
                str((note or {}).get("diff") or ""), ln)
            did = str(r.get("id") or "")
            # 已关闭：任何作者都算（真人/Sophie 的意见被 resolved 同样表示已确认）
            # 待关闭：仅 bot 自己提的（不能动他人意见）
            if str(r.get("resolved")).strip().lower() in ("true", "1"):
                closed_items.append({"file_path": str(fp), "line": str(ln),
                                     "code": code})
            elif did and (not me or who == me):
                open_dups.append((did, {"file_path": str(fp),
                                        "line": str(ln), "code": code}))
        closed_n = 0
        for did, item in open_dups:
            dup = False
            for c in closed_items:
                if c["file_path"] != item["file_path"]:
                    continue
                if c["line"] == item["line"]:
                    dup = True
                    break
                # 行号漂移：同文件 + 同代码行内容 → 同一问题
                if item["code"] and c["code"] and item["code"] == c["code"]:
                    dup = True
                    break
                # 行号邻近（前面加注释等导致漂移）
                try:
                    if (c["line"] and item["line"]
                            and abs(int(item["line"]) - int(c["line"])) <= 10):
                        dup = True
                        break
                except (TypeError, ValueError):
                    pass
            if not dup:
                continue
            if _resolve_issue(repo, mr_id, did):
                closed_n += 1
                print(f"[{now()}] [自动关闭] 关闭重复位置的新意见 "
                      f"discussion={did[:8]} 位置={item['file_path']}:{item['line']}")
        if closed_n:
            print(f"[{now()}] [自动关闭] 重复位置兜底关闭 {closed_n} 条 mr={mr_id}")
        return closed_n
    except Exception as e:
        print(f"[{now()}] [自动关闭] 重复位置兜底异常 mr={mr_id}: "
              f"{type(e).__name__}: {e}")
        return 0


def _filter_closed_risks(bot, repo: str, mr_id: str, risks_path: Path):
    """二十六章：复检时剔除「已关闭位置」的重复风险。

    同时处理两处（用户要求：Summary 也不再列重复风险）：
    1) mr_risks.json → 临时文件（供 Discussion）
    2) analysis_stage2.json → **原地过滤并备份**（供 Note 风险详情）
    返回临时 risks 文件路径（有剔除时）或 None（无剔除/失败）。
    """
    positions = bot._fetch_closed_issue_positions(repo, mr_id)
    if not positions:
        return None
    out = None
    # 1) mr_risks.json（Discussion）
    try:
        data = json.loads(risks_path.read_text(encoding="utf-8"))
        risks = data.get("risks") if isinstance(data, dict) else data
        kept, dropped = _behavior.filter_risks_by_closed(
            risks, positions,
            code_reader=lambda fp, ln: bot._read_repo_line(repo, fp, ln))
        if dropped:
            if isinstance(data, dict):
                data["risks"] = kept
                if "total_count" in data:
                    data["total_count"] = len(kept)
            else:
                data = kept
            out = risks_path.parent / "mr_risks_filtered.json"
            out.write_text(json.dumps(data, ensure_ascii=False, indent=2),
                           encoding="utf-8")
            print(f"[{now()}] [Discussion] 过滤已关闭位置的重复风险 {dropped} 条 "
                  f"mr={mr_id} -> {out.name}")
    except Exception as e:
        print(f"[{now()}] [Discussion] 读 risks 失败: {type(e).__name__}: {e}")

    # 2) analysis_stage2.json（Note 风险详情）——原地过滤，保留备份
    s2_path = risks_path.parent / "analysis_stage2.json"
    if s2_path.exists():
        try:
            s2 = json.loads(s2_path.read_text(encoding="utf-8"))
            s2_dropped = 0
            for key in ("high_risks", "medium_risks", "low_risks"):
                items = s2.get(key) or []
                k_kept, k_dropped = _behavior.filter_risks_by_closed(
                    items, positions,
                    code_reader=lambda fp, ln: bot._read_repo_line(repo, fp, ln))
                if k_dropped:
                    s2[key] = k_kept
                    s2_dropped += k_dropped
            if s2_dropped:
                backup = risks_path.parent / "analysis_stage2_before_filter.json"
                if not backup.exists():
                    import shutil
                    shutil.copy2(s2_path, backup)
                if "issue_count" in s2:
                    s2["issue_count"] = sum(
                        len(s2.get(k) or []) for k in
                        ("high_risks", "medium_risks", "low_risks"))
                s2_path.write_text(json.dumps(s2, ensure_ascii=False, indent=2),
                                   encoding="utf-8")
                print(f"[{now()}] [Note] 过滤已关闭位置的重复风险 "
                      f"{s2_dropped} 条（stage2）mr={mr_id}")
        except Exception as e:
            print(f"[{now()}] [Note] 过滤 stage2 失败: {type(e).__name__}: {e}")
    return out


def _build_filtered_history(bot, repo: str, risks_path: Path,
                            closed_positions):
    """二十六章：过滤「已关闭位置」后重建历史摘要。

    返回过滤后的摘要文本；无剔除返回 None（保持原摘要）。
    """
    try:
        data = json.loads(risks_path.read_text(encoding="utf-8"))
    except Exception as e:
        print(f"[{now()}] [MR检视] 读历史 risks 失败: {type(e).__name__}: {e}")
        return None
    risks = data.get("risks") if isinstance(data, dict) else data
    kept, dropped = _behavior.filter_risks_by_closed(
        risks, closed_positions,
        code_reader=lambda fp, ln: bot._read_repo_line(repo, fp, ln))
    if not dropped:
        return None
    tmp = risks_path.parent / "mr_risks_history_filtered.json"
    tmp.write_text(json.dumps({"risks": kept}, ensure_ascii=False, indent=2),
                   encoding="utf-8")
    print(f"[{now()}] [MR检视] 历史摘要剔除已关闭风险 {dropped} 条")
    return _behavior.build_history_summary(tmp)


def _latest_recheck_note_ids(repo: str, mr_id: str, seq: int) -> list:
    """二十二章：查询本轮复检 Note 的 note_id（发布成功后记录到 state）。"""
    import shutil
    exe = shutil.which("codehub-cli")
    if not exe:
        return []
    try:
        p = subprocess.run(
            [exe, "mr", "review", "list", str(mr_id), "-p", repo,
             "--host", "green", "--format", "json"],
            capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=20)
        if p.returncode != 0 or not p.stdout.strip():
            return []
        data = json.loads(p.stdout)
        items = (data if isinstance(data, list)
                 else data.get("reviews") or data.get("discussions") or [])
        me = str(_SELF_SENDER or "").strip().lower()
        marker = f"重新检视 #{int(seq)}"
        ids = []
        for r in items:
            if not isinstance(r, dict):
                continue
            if str(r.get("individual_note")).strip().lower() != "true":
                continue
            for n in (r.get("notes") or []):
                if not isinstance(n, dict):
                    continue
                who = str(((n.get("author") or {}).get("username")) or "").lower()
                if me and who != me:
                    continue
                if marker in str(n.get("body") or ""):
                    ids.append(str(n.get("id") or ""))
        return [x for x in ids if x]
    except Exception as e:
        print(f"[{now()}] [复检覆盖] 查询新 Note id 异常: {type(e).__name__}: {e}")
        return []


def _archive_bad_smells_from_risks(bot, risks_file, repo: str,
                                   mr_id: str) -> int:
    """三十一章（首检）：mr_risks.json 中 high/medium_func 归档坏味道案例。

    代码取本地 clone（_read_repo_line），回复「暂无」；失败不影响主流程。
    """
    kb = _BASE_DIR / "prompts" / "_shared" / "mr-knowledge.md"
    n = 0
    try:
        data = json.loads(Path(risks_file).read_text(encoding="utf-8"))
    except Exception as e:
        print(f"[{now()}] [知识库] 坏味道归档读取失败 mr={repo}#{mr_id}: "
              f"{type(e).__name__}: {e}")
        return 0
    for r in data.get("risks") or []:
        if not isinstance(r, dict):
            continue
        level = str(r.get("risk_level") or "").strip().lower()
        if level not in ("high", "medium_func"):
            continue
        fp = str(r.get("file_path") or "")
        ln = str(r.get("line_number") or "")
        problem = str(r.get("problem") or r.get("description") or "").strip()
        case = {
            "key": f"{repo}#{mr_id} {fp}:{ln}",
            "repo": repo, "mr_id": mr_id,
            "file_path": fp, "line": ln, "level": level,
            "problem": problem, "issue": problem,
            "code": bot._read_repo_line(repo, fp, ln),
            "reply": "暂无",
            "date": now()[:10],
        }
        if _behavior.upsert_bad_smell_case(kb, case):
            n += 1
    print(f"[{now()}] [知识库] 坏味道归档 mr={repo}#{mr_id} 归档={n}")
    return n


def _archive_bad_smell_cases(bot, repo: str, mr_id: str,
                             open_issues: list, mr_author: str) -> int:
    """三十一章（复检）：high/medium_func 意见归档（含作者最新回复）。"""
    kb = _BASE_DIR / "prompts" / "_shared" / "mr-knowledge.md"
    n = 0
    for it in open_issues or []:
        if not isinstance(it, dict):
            continue
        level = str(it.get("risk_level") or "unknown").strip().lower()
        if level not in ("high", "medium_func"):
            continue
        fp = str(it.get("file_path") or "")
        ln = str(it.get("line") or "")
        reply = "暂无"
        for r in reversed(it.get("replies") or []):
            if (isinstance(r, dict)
                    and str(r.get("author") or "").strip().lower()
                    == str(mr_author or "").strip().lower()):
                reply = str(r.get("body") or "").strip()
                break
        summary = str(it.get("summary") or "").strip()
        case = {
            "key": f"{repo}#{mr_id} {fp}:{ln}",
            "repo": repo, "mr_id": mr_id,
            "file_path": fp, "line": ln, "level": level,
            "note_id": str(it.get("id") or ""),
            "problem": summary, "issue": summary,
            "code": bot._read_repo_line(repo, fp, ln),
            "reply": reply,
            "date": now()[:10],
        }
        if _behavior.upsert_bad_smell_case(kb, case):
            n += 1
    print(f"[{now()}] [知识库] 坏味道归档(复检) mr={repo}#{mr_id} 归档={n}")
    return n


def _record_ignore_reason(bot, repo: str, mr_id: str, issue: dict,
                          reason: str = "") -> None:
    """二十二章 + 三十一章：结构化误报条目写入 服务经理Bot MR 知识库。

    仅当理由含**实质内容**（≥10 字符）时写入（"无影响"等短语跳过）。
    reason 非空时（二十七章 LLM 判定依据）优先使用。
    三十一章改为多行结构化块（[误报] 前缀），按 key 去重 upsert。
    """
    reason = str(reason or "").strip()
    if not reason:
        for r in (issue or {}).get("replies") or []:
            if not isinstance(r, dict):
                continue
            body = re.sub(r"\s+", " ", str(r.get("body") or "")).strip()
            if len(body) >= 10:
                reason = body
                break
    if not reason:
        print(f"[{now()}] [知识库] 回复无实质理由，跳过写入 mr={repo}#{mr_id}")
        return
    fp = str((issue or {}).get("file_path") or "")
    ln = str((issue or {}).get("line") or "")
    iid = str((issue or {}).get("id") or "").strip()
    level = str((issue or {}).get("risk_level") or "").strip().lower() or "unknown"
    problem = str((issue or {}).get("summary") or "").strip()
    code = ""
    try:
        code = str(bot._read_repo_line(repo, fp, ln) or "")
    except Exception:
        code = ""
    # key 含 discussion id：同位置多条意见不互相覆盖；重检同 id 幂等更新
    key = f"{repo}#{mr_id} {fp}:{ln}"
    if iid:
        key += f"#{iid}"
    case = {
        "case_type": "误报",
        "key": key,
        "repo": repo, "mr_id": mr_id,
        "file_path": fp, "line": ln,
        "level": level,
        "note_id": iid,
        "problem": problem or reason[:100],
        "issue": problem or reason[:100],
        "code": code,
        "reply": reason[:120],
        "date": now()[:10],
    }
    path = _BASE_DIR / "prompts" / "_shared" / "mr-knowledge.md"
    ok = _behavior.upsert_bad_smell_case(path, case)
    print(f"[{now()}] [知识库] 忽略理由写入={'成功' if ok else '跳过/失败'} "
          f"mr={repo}#{mr_id}")


# ── T15 迁移（步序⑦a）：CodeHub CLI/API 拉取族（自 WSBot 静态方法搬迁，
#    签名/行为/日志文案不变；earobot 侧保留薄委托保持调用点与
#    mock.patch(earobot.WSBot.xxx) 兼容） ──────────────────────────

def _fetch_discussions(repo: str, mr_id: str) -> list:
    """二十六章：用 CodeHub API 拉取**全部** discussions（含所有页）。

    为什么不用 codehub-cli `mr review list`：实盘 171 该命令返回 10 条，
    而 API 返回 15 条——漏掉了未关闭的意见（8b851386），导致 bot 认为
    "未关闭意见=0"，作者确认非问题的意见永远关不掉。
    """
    import shutil
    exe = shutil.which("codehub-cli")
    if not exe:
        return []
    try:
        t = subprocess.run([exe, "auth", "token"], capture_output=True,
                           text=True, encoding="utf-8",
                           errors="replace", timeout=15)
        token = (t.stdout or "").strip()
        if not token:
            print(f"[{now()}] [Discussion] 获取 token 失败，无法拉取 discussions")
            return []
        import urllib.parse
        import urllib.request
        proj = urllib.parse.quote(repo, safe="")
        url = (f"https://codehub-g.huawei.com/api/v4/projects/{proj}/"
               f"merge_requests/{mr_id}/discussions?per_page=100")
        req = urllib.request.Request(url, headers={"x-auth-token": token})
        data = json.loads(
            urllib.request.urlopen(req, timeout=20).read().decode("utf-8"))
        if isinstance(data, list):
            return data
        return []
    except Exception as e:
        print(f"[{now()}] [Discussion] API 拉取 discussions 异常 mr={mr_id}: "
              f"{type(e).__name__}: {e}")
        return []


def _discussion_note(r: dict) -> dict:
    """取 discussion 的首条 note（位置/作者/resolved/diff 都在这里）。"""
    notes = (r or {}).get("notes") or []
    return notes[0] if notes and isinstance(notes[0], dict) else {}


def _note_resolved(note: dict) -> bool:
    """note 是否已解决（API 里 resolved 在 note 级；兼容字符串/bool）。"""
    return str((note or {}).get("resolved")).strip().lower() in ("true", "1")


def _fetch_open_issues(repo: str, mr_id: str) -> list:
    """二十一章：拉取该 MR 未关闭的行级 issue（仅 bot 自己创建的）。

    返回 [{id, file_path, line, summary, risk_level, replies}]；
    失败返回 []（降级：不自动关闭）。
    """
    try:
        items = _fetch_discussions(repo, mr_id)
        me = str(_SELF_SENDER or "").strip().lower()
        # 三十章：位置 → 风险级别（用于识别 medium_func；正文里被归一成 medium）
        risks_by_pos = {}
        try:
            _rf = (_behavior.product_coordinator_path(repo, mr_id).parent
                   / "mr_risks.json")
            if _rf.exists():
                for _r in json.loads(_rf.read_text(encoding="utf-8")):
                    if not isinstance(_r, dict):
                        continue
                    _ln = re.search(r"\d+", str(_r.get("line_number") or ""))
                    if not _ln:
                        continue
                    risks_by_pos[(str(_r.get("file_path") or ""),
                                  int(_ln.group(0)))] = str(
                        _r.get("risk_level") or "")
        except Exception:
            risks_by_pos = {}
        out = []
        for r in items:
            if not isinstance(r, dict):
                continue
            # individual_note 可能是 bool False 或字符串 "False"
            if str(r.get("individual_note")).strip().lower() != "false":
                continue
            if str(r.get("resolved")).strip().lower() in ("true", "1"):
                continue
            note = (r.get("notes") or [{}])[0] if r.get("notes") else {}
            author = str(((note.get("author") or {}).get("username")
                          if isinstance(note, dict) else "") or "").lower()
            if me and author != me:
                continue  # 只动 bot 自己创建的意见
            body = str((note or {}).get("body") or r.get("content") or "")
            body = re.sub(r"\s+", " ", body).strip()
            # 定位字段：note.file_path/line 常为 None，真实位置在 position.new_path/new_line
            pos = (note or {}).get("position") or {}
            if not isinstance(pos, dict):
                pos = {}
            file_path = ((note or {}).get("file_path")
                         or pos.get("new_path") or pos.get("old_path") or "")
            line = ((note or {}).get("line")
                    or pos.get("new_line") or pos.get("old_line") or "")
            # 二十二章：收集该意见下非 bot 的回复（作者/检视者/管理员均可能回复；
            # 是否可作关闭依据由 prompt 规则限定，这里全部带上供 agent 判定）
            replies = []
            for n in (r.get("notes") or []):
                if not isinstance(n, dict):
                    continue
                who = str(((n.get("author") or {}).get("username")
                           if isinstance(n.get("author"), dict) else "") or "")
                if me and who.strip().lower() == me:
                    continue  # 跳过 bot 自己的回复
                nbody = re.sub(r"\s+", " ", str(n.get("body") or "")).strip()
                if nbody:
                    replies.append({"author": who, "body": nbody[:300]})
            out.append({
                "id": str(r.get("id") or ""),
                "file_path": file_path,
                "line": line,
                "summary": body[:120],
                "risk_level": _behavior.parse_issue_risk_level(
                    body, file_path, line, risks_by_pos),
                "replies": replies,
            })
        print(f"[{now()}] [自动关闭] 拉取未关闭意见 mr={mr_id} 共={len(out)} 条（bot 提的）")
        return out
    except Exception as e:
        print(f"[{now()}] [自动关闭] 拉取意见异常 mr={mr_id}: "
              f"{type(e).__name__}: {e}")
        return []


def _fetch_mr_author(repo: str, mr_id: str) -> str:
    """二十七章：取 MR 作者工号（username）。失败返回空串（不做回复判定）。"""
    import shutil
    exe = shutil.which("codehub-cli")
    if not exe:
        return ""
    try:
        p = subprocess.run(
            [exe, "mr", "view", str(mr_id), "-p", repo,
             "--host", "green", "--json", "author"],
            capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=20)
        if p.returncode != 0 or not p.stdout.strip():
            return ""
        data = json.loads(p.stdout)
        author = (data.get("author") if isinstance(data, dict) else {}) or {}
        return str(author.get("username") or "").strip()
    except Exception as e:
        print(f"[{now()}] [回复判定] 取 MR 作者异常 mr={mr_id}: "
              f"{type(e).__name__}: {e}")
        return ""

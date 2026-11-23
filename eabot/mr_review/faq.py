# -*- coding: utf-8 -*-
"""mr-review / faq 子模块（T11 / DD-004）：FAQ 域。

自 earobot.py 原位搬迁（本步纯搬迁、读语义不变；mtime 缓存治理独立为
T20，不在本步混入）：
- load_all_kb / write_kb：FAQ.md 与 FAQ_pending.md 读写；
- merge_pending_to_faq：午夜合并（pending → codeagent 审核队列 → 管理员批复）；
- answer_question：codeagent 答疑（FAQ 优先 → 源码分析，prompt 外置）；
- _mr_faq_path_for：MR 检视群专属 FAQ 路径。

T20（DD-004 性能治理）：load_all_kb 治理为 mtime 缓存——文件未变直接
复用上次内容，消除每消息全量磁盘读；读语义不变（首载/失效/缺失行为等价），
缓存仅内存级（进程生命周期内有界，键 = FAQ 路径 + mtime）。

依赖方向：仅支撑域（eabot.session 的 Scene）；禁止 import
earobot（DTC-701/702）。earobot 侧经 init() 注入路径/prompt/agent 调用层/
审核队列等装配期依赖。
"""
import asyncio
import json
import re
from datetime import datetime

# ── 装配点（earobot.py import 时注入；eabot 不反向依赖 earobot） ──
_FAQ_PATH = None
_FAQ_PENDING_PATH = None
_PROMPTS = None              # earobot.PROMPTS（PromptStore 实例）
_ASK_AGENT = None            # earobot.ask_agent
_ANSWER_TIMEOUT = 0          # earobot.ANSWER_TIMEOUT
_CODEAGENT = ""              # earobot.CODEAGENT
_RUN_CMD = None              # earobot.run_cmd
_EXTRACT_FINAL_REPLY = None  # earobot.extract_final_reply
_PARSE_PENDING_ENTRIES = None  # earobot.parse_pending_entries
_LOAD_REVIEW_QUEUE = None    # earobot._load_review_queue
_SAVE_REVIEW_QUEUE = None    # earobot._save_review_queue
_FORMAT_REVIEW_REQUEST = None  # earobot._format_review_request
_ADMIN_ACCT = ""             # earobot.ADMIN_ACCT
_BASE_DIR = None             # earobot.BASE_DIR
_SOURCE_REPO = ""            # earobot.SOURCE_REPO
_MODULES_DESC = ""           # earobot.WEITSM_MODULES_DESC
_INFO_REDLINE = None         # earobot.info_redline
_MAX_REPLY_LEN = None        # earobot._max_reply_len
_GROUP_BEHAVIOR = None      # earobot._group_behavior

# T20 mtime 缓存：{path, mtime, text}——文件未变直接复用上次内容；
# init() 重新装配 / 路径或 mtime 变化时失效（读语义不变）。
_KB_CACHE: dict = {"path": None, "mtime": None, "text": None}


def init(*, faq_path, faq_pending_path, prompts, ask_agent, answer_timeout,
         codeagent, run_cmd, extract_final_reply, parse_pending_entries,
         load_review_queue, save_review_queue, format_review_request,
         admin_acct, base_dir, source_repo, modules_desc,
         info_redline, max_reply_len, group_behavior) -> None:
    """入口装配点：注入 FAQ 路径/prompt/agent 调用层/审核队列等 earobot 侧依赖。"""
    global _FAQ_PATH, _FAQ_PENDING_PATH, _PROMPTS, _ASK_AGENT
    global _ANSWER_TIMEOUT, _CODEAGENT, _RUN_CMD, _EXTRACT_FINAL_REPLY
    global _PARSE_PENDING_ENTRIES, _LOAD_REVIEW_QUEUE, _SAVE_REVIEW_QUEUE
    global _FORMAT_REVIEW_REQUEST, _ADMIN_ACCT, _BASE_DIR, _SOURCE_REPO
    global _MODULES_DESC, _INFO_REDLINE, _MAX_REPLY_LEN, _GROUP_BEHAVIOR
    _FAQ_PATH = faq_path
    _FAQ_PENDING_PATH = faq_pending_path
    _PROMPTS = prompts
    _ASK_AGENT = ask_agent
    _ANSWER_TIMEOUT = answer_timeout
    _CODEAGENT = codeagent
    _RUN_CMD = run_cmd
    _EXTRACT_FINAL_REPLY = extract_final_reply
    _PARSE_PENDING_ENTRIES = parse_pending_entries
    _LOAD_REVIEW_QUEUE = load_review_queue
    _SAVE_REVIEW_QUEUE = save_review_queue
    _FORMAT_REVIEW_REQUEST = format_review_request
    _ADMIN_ACCT = admin_acct
    _BASE_DIR = base_dir
    _SOURCE_REPO = source_repo
    _MODULES_DESC = modules_desc
    _INFO_REDLINE = info_redline
    _MAX_REPLY_LEN = max_reply_len
    _GROUP_BEHAVIOR = group_behavior
    # T20：重新装配即失效缓存（新路径首载必须真实读盘）
    _KB_CACHE.update(path=None, mtime=None, text=None)


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def load_all_kb() -> str:
    """读 FAQ.md 全文（T20：mtime 缓存，文件未变直接复用上次内容）。

    读语义不变：文件缺失返回空串；首载/失效后逐字返回文件内容。
    """
    try:
        mtime = _FAQ_PATH.stat().st_mtime
    except OSError:
        # 文件不存在（stat 失败）→ 与旧实现 not exists() 分支等价
        return ""
    if (_KB_CACHE["path"] == _FAQ_PATH and _KB_CACHE["mtime"] == mtime
            and _KB_CACHE["text"] is not None):
        return _KB_CACHE["text"]
    text = _FAQ_PATH.read_text(encoding="utf-8", errors="ignore")
    _KB_CACHE.update(path=_FAQ_PATH, mtime=mtime, text=text)
    return text


def write_kb(question: str, answer: str, sender: str = "") -> None:
    """自动问答入库：先写入 FAQ_pending.md（待确认队列），不直接改 FAQ.md。

    每天午夜由定时任务把 pending 里的有效条目合并进 FAQ.md（见 merge_pending_to_faq）。
    """
    if not _FAQ_PENDING_PATH.exists():
        _FAQ_PENDING_PATH.write_text(
            "# 待确认 FAQ 条目（每日午夜自动合并到 FAQ.md）\n\n",
            encoding="utf-8")
    cur = _FAQ_PENDING_PATH.read_text(encoding="utf-8", errors="ignore")
    if question in cur:
        return
    with open(_FAQ_PENDING_PATH, "a", encoding="utf-8") as f:
        f.write(f"\n### 自动问答: {question}\n\n- **解答**：{answer}\n")
        f.write(f"- **待确认**：由 {sender or '未知'} 于 {now()} 提出，等待午夜合并审核。\n")


def _mr_faq_path_for(chat_key: str) -> str:
    """三十一章：MR 检视群专属 FAQ 路径；非 MR 群/私聊返回空串。"""
    try:
        ck = str(chat_key or "")
        if not ck.startswith("g:"):
            return ""
        if _GROUP_BEHAVIOR(ck[2:]) == "mr_review":
            return str(_BASE_DIR / "FAQ_MR_REVIEW.md")
    except Exception:
        pass
    return ""


def merge_pending_to_faq(bot=None, main_loop=None) -> str:
    """把 FAQ_pending.md 中值得保留的条目合并进 FAQ.md。

    main_loop：主事件循环。本函数通常在线程池里跑（没有事件循环），
    发报告必须用 run_coroutine_threadsafe 投递到该循环。

    流程：读 pending + 现有 FAQ → 调 codeagent 判定每条（重复/噪声/有价值）→
    codeagent 输出 JSON 建议清单 → bot 程序按清单写入 FAQ.md 并清空 pending。
    文件写入始终由 bot 代码控制，避免 LLM 直接改知识库。
    """
    if not _FAQ_PENDING_PATH.exists():
        return "pending 为空，无需合并"
    pending_text = _FAQ_PENDING_PATH.read_text(encoding="utf-8", errors="ignore")
    entries = [e for e in _PARSE_PENDING_ENTRIES(pending_text) if e["answer"]]
    if not entries:
        return "pending 无可合并条目"
    # 序列化条目给 codeagent 判定（FAQ 全文交给它自己 Read，不做截断）
    lines = []
    for i, e in enumerate(entries):
        q = e["question"].replace("\n", " ")[:200]
        a = e["answer"].replace("\n", " ")[:600]
        lines.append(f"[{i}] 问题: {q}\n    回答: {a}")
    items = "\n".join(lines)
    # prompt 外置（阶段二）：prompts/faq-merge.md
    prompt = _PROMPTS.get("faq-merge", {
        "faq_path": str(_FAQ_PATH),
        "items": items,
    })
    print(f"[{now()}] [合并] 调 codeagent 审核 {len(entries)} 条 pending 条目...")
    # 保留 -p：单轮、严格 JSON、失败可整批重试；不落会话文件避免污染会话目录
    out = _RUN_CMD([_CODEAGENT, "-p", "--no-session-persistence", prompt],
                   timeout=_ANSWER_TIMEOUT)
    text = _EXTRACT_FINAL_REPLY(out)
    # 提取 JSON
    m = re.search(r"\{[\s\S]*\}", text)
    if not m:
        print(f"[{now()}] [合并] codeagent 未返回有效 JSON，跳过本次合并")
        return "codeagent 未返回有效 JSON，跳过"
    try:
        verdict = json.loads(m.group(0))
    except json.JSONDecodeError as e:
        print(f"[{now()}] [合并] JSON 解析失败: {e}")
        return f"JSON 解析失败: {e}"
    keep = verdict.get("keep", []) if isinstance(verdict, dict) else []
    drop_idx = set(verdict.get("drop", []) if isinstance(verdict, dict) else [])

    # 写入审核队列（不直接改 FAQ.md，等管理员批复）
    queue = _LOAD_REVIEW_QUEUE()
    start_no = max([it["no"] for it in queue], default=0) + 1
    new_items = []
    for row in keep:
        try:
            idx, q, summary = int(row[0]), str(row[1]), str(row[2])
            section = int(row[3]) if len(row) > 3 else 7
        except (ValueError, IndexError, TypeError):
            continue
        if idx < 0 or idx >= len(entries):
            continue
        new_items.append({
            "no": start_no + len(new_items),
            "question": q.strip(),
            "answer": summary.strip(),
            "section": section,
            "suggest": "keep",
            "origin": entries[idx]["question"].replace("\n", " "),
        })
    for i in sorted(drop_idx):
        if 0 <= i < len(entries):
            new_items.append({
                "no": start_no + len(new_items),
                "question": entries[i]["question"].replace("\n", " "),
                "answer": entries[i]["answer"].replace("\n", " "),
                "section": 7,
                "suggest": "drop",
                "origin": entries[i]["question"].replace("\n", " "),
            })
    queue.extend(new_items)
    _SAVE_REVIEW_QUEUE(queue)
    # 清空 pending（已转入审核队列）
    _FAQ_PENDING_PATH.write_text(
        "# 待确认 FAQ 条目（每日午夜自动合并到 FAQ.md）\n\n", encoding="utf-8")

    report = _FORMAT_REVIEW_REQUEST(new_items, len(queue))
    print(f"[{now()}] [合并] 待审核 {len(new_items)} 条，队列总计 {len(queue)} 条")
    if bot:
        # 本函数经 asyncio.to_thread 跑在线程池里，那里没有事件循环，
        # asyncio.create_task 会抛 RuntimeError。必须投递到主事件循环执行。
        loop = main_loop or getattr(bot, "_loop", None)
        if loop is None:
            print(f"[{now()}] [合并] 主事件循环未就绪，审核请求未发送给 {_ADMIN_ACCT}")
        else:
            try:
                asyncio.run_coroutine_threadsafe(
                    bot.send_group_message(report, _ADMIN_ACCT), loop)
            except Exception as e:
                print(f"[{now()}] [合并] 审核请求发送失败: {e}")
    return f"待审核 {len(new_items)} 条，队列总计 {len(queue)} 条"


def answer_question(q: str, context: str, image_path: str = "", chat_key: str = "",
                    sender: str = "", bot=None) -> tuple[str, bool]:
    """codeagent 答疑：FAQ 优先 → 源码分析。返回 (答案, 是否命中知识库)。

    同时告知 LLM 可通过本地回调接口给指定同事发 WeLink 消息，支持多步编排
    （如"查 MR → 发现需检视 → 给某人发消息"）。
    """
    from eabot.session import Scene
    image_hint = f"以下是用户发来的图片/文件路径，请用 Read 工具查看其内容：\n{image_path}\n\n" if image_path else ""
    is_private = chat_key.startswith("p:")
    if is_private:
        scope_line = "私聊中有这么一个问题"
        length_line = "最终输出完整、清晰的回答，可分段、可用列表，不要加字数限制。"
    else:
        scope_line = "群里有这么一个问题"
        length_line = "最终只输出可直接发回群里的极简回答（100 字以内，最多 2 句话，不要列表）。"
    # prompt 外置（阶段二）：prompts/qa.md，条件段（有图/私聊）由 {{#if}} 承担
    prompt = _PROMPTS.get("qa", {
        "question": q,
        "scope_line": scope_line,
        "length_line": length_line,
        "image_hint": image_hint,
        "context": context,
        "faq_path": str(_FAQ_PATH),
        "mr_faq_path": _mr_faq_path_for(chat_key),
        "mr_knowledge_path": str(_BASE_DIR / "prompts" / "_shared" / "mr-knowledge.md")
                             if _mr_faq_path_for(chat_key) else "",
        "source_repo": _SOURCE_REPO,
        "modules_desc": _MODULES_DESC,
        "info_redline": _INFO_REDLINE(chat_key),
        "send_msg_path": str(_BASE_DIR / "send_msg.py"),
        "example_account": _ADMIN_ACCT or "l30026134",
    })
    answer = _ASK_AGENT(prompt, chat_key, scene=Scene.CHAT,
                        timeout=_ANSWER_TIMEOUT * 2, kind="chat")
    if not answer:
        return "抱歉，这个问题处理超时或未能生成回答，请稍后重试，或简化问题后再问。", False
    if not is_private and len(answer) > _MAX_REPLY_LEN():
        answer = answer[:_MAX_REPLY_LEN()] + "…"
    return answer, False

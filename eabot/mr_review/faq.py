# -*- coding: utf-8 -*-
"""mr-review / faq 子模块（T11 / DD-004）：FAQ 域。

自 earobot.py 原位搬迁（本步纯搬迁、读语义不变；mtime 缓存治理独立为
T20，不在本步混入）：
- load_all_kb / write_kb：FAQ.md 与 FAQ_pending.md 读写；
- merge_pending_to_faq：午夜合并（pending → codeagent 审核队列 → 管理员批复）；
- answer_question：codeagent 答疑（FAQ 优先 → 源码分析，prompt 外置）；
- _mr_faq_path_for：MR 检视群专属 FAQ 路径；
- 审核队列族（T16 步序⑦b 迁移，原 earobot 注入改为域内直连）：
  parse_pending_entries / FAQ_SECTION_TITLES / _next_faq_qnum / _insert_faq_entry /
  _load_review_queue / _save_review_queue / _format_review_request /
  _parse_review_reply / apply_review_reply（FAQ_review.json 读写 + 管理员批复解析）。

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

from ..paths import DATA_FILE_DEFAULTS

# ── 装配点（earobot.py import 时注入；eabot 不反向依赖 earobot） ──
_FAQ_PATH = None
_FAQ_PENDING_PATH = None
_PROMPTS = None              # earobot.PROMPTS（PromptStore 实例）
_ASK_AGENT = None            # earobot.ask_agent
_ANSWER_TIMEOUT = 0          # earobot.ANSWER_TIMEOUT
_CODEAGENT = ""              # earobot.CODEAGENT
_RUN_CMD = None              # earobot.run_cmd
_EXTRACT_FINAL_REPLY = None  # earobot.extract_final_reply
_FAQ_REVIEW_PATH = None      # earobot.FAQ_REVIEW_PATH（T16 审核队列族迁移新增）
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


def init(*, faq_path, faq_pending_path, faq_review_path, prompts, ask_agent,
         answer_timeout, codeagent, run_cmd, extract_final_reply,
         admin_acct, base_dir, source_repo, modules_desc,
         info_redline, max_reply_len, group_behavior) -> None:
    """入口装配点：注入 FAQ 路径/prompt/agent 调用层等 earobot 侧依赖。

    T16 审核队列族迁入后不再注入 parse_pending_entries / load_review_queue /
    save_review_queue / format_review_request（域内直连实现）。
    """
    global _FAQ_PATH, _FAQ_PENDING_PATH, _FAQ_REVIEW_PATH, _PROMPTS, _ASK_AGENT
    global _ANSWER_TIMEOUT, _CODEAGENT, _RUN_CMD, _EXTRACT_FINAL_REPLY
    global _ADMIN_ACCT, _BASE_DIR, _SOURCE_REPO
    global _MODULES_DESC, _INFO_REDLINE, _MAX_REPLY_LEN, _GROUP_BEHAVIOR
    _FAQ_PATH = faq_path
    _FAQ_PENDING_PATH = faq_pending_path
    _FAQ_REVIEW_PATH = faq_review_path
    _PROMPTS = prompts
    _ASK_AGENT = ask_agent
    _ANSWER_TIMEOUT = answer_timeout
    _CODEAGENT = codeagent
    _RUN_CMD = run_cmd
    _EXTRACT_FINAL_REPLY = extract_final_reply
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


# ── 审核队列族（T16 步序⑦b 迁移：原 earobot 注入改为域内直连，行为不变） ──

def parse_pending_entries(text: str) -> list[dict]:
    """解析 FAQ_pending.md，返回 [{question, answer, meta}] 列表。"""
    entries = []
    cur = None
    for raw in text.splitlines():
        line = raw.rstrip()
        if line.startswith("### 自动问答: "):
            cur = {"question": line[len("### 自动问答: "):].strip(), "answer": "", "meta": ""}
            entries.append(cur)
        elif cur is not None:
            if line.startswith("- **解答**："):
                cur["answer"] = line[len("- **解答**："):].strip()
            elif line.startswith("- **待确认**："):
                cur["meta"] = line.strip()
            else:
                cur["answer"] = (cur["answer"] + "\n" + line).strip() if line else cur["answer"]
    return entries


FAQ_SECTION_TITLES = {
    1: "一、安装与版本升级",
    2: "二、会话管理",
    3: "三、模型与限流",
    4: "四、功能使用",
    5: "五、UI / 渲染 / 性能",
    6: "六、MCP / Skill / 插件",
    7: "七、其他",
}


def _next_faq_qnum(text: str) -> int:
    """取当前 FAQ 中最大的 Q 编号 + 1。"""
    nums = [int(n) for n in re.findall(r"^### Q(\d+):", text, re.M)]
    return (max(nums) + 1) if nums else 1


def _insert_faq_entry(section: int, question: str, answer: str) -> int:
    """把一条问答按 `### Q<n>:` 插入指定章节末尾，返回使用的编号。

    章节内容以「下一个 ## 标题」或文末为边界，插入点取该章节最后一个条目之后。
    章节号非法时回落到第七章。
    """
    text = _FAQ_PATH.read_text(encoding="utf-8", errors="ignore")
    title = FAQ_SECTION_TITLES.get(section) or FAQ_SECTION_TITLES[7]
    heading = f"## {title}"
    start = text.find(heading)
    if start < 0:
        start = text.find(f"## {FAQ_SECTION_TITLES[7]}")
        if start < 0:
            return 0
    # 章节结束位置：下一个 "## " 标题或文末
    nxt = text.find("\n## ", start + len(heading))
    end = nxt if nxt > 0 else len(text)
    body = text[start:end]
    # 章节内的分隔线 --- 属于章节收尾，插入点放在它前面
    sep = body.rfind("\n---")
    insert_at = start + (sep if sep > 0 else len(body))

    qnum = _next_faq_qnum(text)
    block = f"\n### Q{qnum}: {question}\n\n- **解答**：{answer}\n"
    new_text = text[:insert_at].rstrip("\n") + "\n" + block + "\n" + text[insert_at:].lstrip("\n")
    _FAQ_PATH.write_text(new_text, encoding="utf-8")
    return qnum


def _load_review_queue() -> list[dict]:
    """读取待审核队列。文件不存在或损坏时返回空列表。"""
    if not _FAQ_REVIEW_PATH.exists():
        return []
    try:
        data = json.loads(_FAQ_REVIEW_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except (json.JSONDecodeError, OSError) as e:
        print(f"[{now()}] [审核] 队列读取失败: {e}")
        return []


def _save_review_queue(queue: list[dict]) -> None:
    _FAQ_REVIEW_PATH.write_text(
        json.dumps(queue, ensure_ascii=False, indent=1), encoding="utf-8")


def _format_review_request(new_items: list[dict], total: int) -> str:
    """生成发给管理员的审核请求，完整条目内容一并附上。"""
    lines = [f"【FAQ 待审核】本次新增 {len(new_items)} 条，队列累计 {total} 条。",
             "",
             "回复方式（任选其一）：",
             "  • 序号：3,5,7        → 只保留这些编号",
             "  • 序号取反：drop 3,5  → 丢弃这些编号，其余保留",
             "  • all / 全部保留      → 全部按建议执行",
             "  • none / 全部丢弃     → 全部不要",
             "不回复则一直挂起，FAQ 不会变动。",
             ""]
    for it in new_items:
        mark = "建议保留" if it["suggest"] == "keep" else "建议丢弃"
        sec = FAQ_SECTION_TITLES.get(it["section"], FAQ_SECTION_TITLES[7])
        lines.append(f"[{it['no']}] {mark} | 归入「{sec}」")
        lines.append(f"  问：{it['question']}")
        lines.append(f"  答：{it['answer']}")
        if it["suggest"] == "drop" and it["origin"] != it["question"]:
            lines.append(f"  原问：{it['origin']}")
        lines.append("")
    return "\n".join(lines)


def _parse_review_reply(text: str, queue: list[dict]) -> tuple[list[int] | None, str]:
    """解析管理员的批复，返回 (要保留的编号列表 | None 表示全部, 错误说明)。

    支持：序号列表 "3,5,7"、取反 "drop 3,5"、all/全部、none/全部丢弃。
    """
    t = text.strip()
    if not t:
        return None, "空回复"
    low = t.lower().strip()

    # 严格匹配整句，避免把普通技术问题（如"EA.29 有什么变化"里的 29）
    # 误当成批复编号，导致消息被吞掉不答疑。
    NUM_LIST = r"[\d\s,，、;；]+"

    # 全部保留（含拼写容错）
    if re.fullmatch(r"(all|all\s*keep|keep\s*all|全部保留|都留|全留|保留全部|全部都留|全部|都要)", low):
        return [it["no"] for it in queue if it["suggest"] == "keep"], ""
    # 全部丢弃（none / nonw / n0ne / no 等拼写容错）
    # n[o0]+\w{0,2}：容忍 no→nono、none→nonw 这类手误；整句匹配，"node.js" 类长词不会命中
    if re.fullmatch(r"(n[o0]+\w{0,2}|drop\s*all|全部丢弃|全丢|都不要|全部不要|都丢掉)", low):
        return [], ""
    # 取反：drop 3,5
    m = re.fullmatch(r"(?:drop|丢弃|去掉|删除|不要|排除)\s*[:：]?\s*(" + NUM_LIST + r")", low)
    if m:
        drop = {int(n) for n in re.findall(r"\d+", m.group(1))}
        return [it["no"] for it in queue if it["no"] not in drop], ""
    # 纯编号：3,5,7
    if re.fullmatch(NUM_LIST, low):
        wanted = {int(n) for n in re.findall(r"\d+", low)}
        return [it["no"] for it in queue if it["no"] in wanted], ""
    return None, "未能识别批复格式"


def apply_review_reply(text: str) -> str:
    """按管理员批复把队列条目写入 FAQ.md，并清空已处理条目。

    返回处理结果说明。由 handle_message 在 ADMIN_ACCT 私聊里调用。
    """
    queue = _load_review_queue()
    if not queue:
        return "当前没有待审核的 FAQ 条目。"
    keep_nos, err = _parse_review_reply(text, queue)
    if keep_nos is None:
        return f"审核批复解析失败（{err}）。可用格式：编号 3,5,7 / drop 3,5 / all / none。"

    keep_set = set(keep_nos)
    applied, dropped = [], []
    for it in queue:
        if it["no"] in keep_set:
            qnum = _insert_faq_entry(it["section"], it["question"], it["answer"])
            if qnum:
                sec = FAQ_SECTION_TITLES.get(it["section"], FAQ_SECTION_TITLES[7])
                applied.append(f"Q{qnum} [{sec}] {it['question']}")
            else:
                applied.append(f"（未写入）{it['question']}")
        else:
            dropped.append(it["question"])

    _save_review_queue([])
    lines = [f"【FAQ 审核完成】写入 {len(applied)} 条，丢弃 {len(dropped)} 条。"]
    if applied:
        lines.append("\n【已写入】")
        lines.extend(applied)
    if dropped:
        lines.append("\n【已丢弃】")
        lines.extend(f"- {d}" for d in dropped)
    return "\n".join(lines)


def _mr_faq_path_for(chat_key: str) -> str:
    """三十一章：MR 检视群专属 FAQ 路径；非 MR 群/私聊返回空串。"""
    try:
        ck = str(chat_key or "")
        from eabot.conv_keys import group_id_from_key, is_group_key
        if not is_group_key(ck):
            return ""
        gid = group_id_from_key(ck)
        if gid and _GROUP_BEHAVIOR(gid) == "mr_review":
            return str(_BASE_DIR / DATA_FILE_DEFAULTS["faq_mr_review"])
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
    entries = [e for e in parse_pending_entries(pending_text) if e["answer"]]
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
    queue = _load_review_queue()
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
    _save_review_queue(queue)
    # 清空 pending（已转入审核队列）
    _FAQ_PENDING_PATH.write_text(
        "# 待确认 FAQ 条目（每日午夜自动合并到 FAQ.md）\n\n", encoding="utf-8")

    report = _format_review_request(new_items, len(queue))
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
    from eabot.conv_keys import is_dm_key
    is_private = is_dm_key(chat_key)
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
        "send_msg_path": str(_BASE_DIR / "scripts" / "send_msg.py"),
        "example_account": _ADMIN_ACCT or "h00914276",
    })
    answer = _ASK_AGENT(prompt, chat_key, scene=Scene.CHAT,
                        timeout=_ANSWER_TIMEOUT * 2, kind="chat")
    if not answer:
        return "抱歉，这个问题处理超时或未能生成回答，请稍后重试，或简化问题后再问。", False
    if not is_private and len(answer) > _MAX_REPLY_LEN():
        answer = answer[:_MAX_REPLY_LEN()] + "…"
    return answer, False

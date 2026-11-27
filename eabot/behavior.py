# -*- coding: utf-8 -*-
"""行为模式模块（设计：docs/architecture/design_behavior-module.md 十六章）。

纯函数 + 数据类，零模块级副作用（与 eabot/duty.py 同风格），供 earobot
编排层与单测共用：

- MR_URL_RE / extract_mr_link：MR 链接白名单识别（域白名单 + merge_requests/数字，
  防任意 URL 注入与 ReDoS——security-rules 规则 6.10/6.15）
- resolve_behavior：群 → 行为模式解析（L1 group_behaviors 查表，缺省 default）
- normalize_risk_level / map_risk_emoji：结论 → 表情映射（配置化）
- product_coordinator_path / read_product_risk：mr-reviewer skill 产物约定读取
- parse_quick_result：quick 深度模式下 agent 回复的 RISK:<level> 解析

表情名实测（2026-11-18）：勾/叉有效；符号本体 [√] 渲染异常已废弃；
WeLinkBot 对无效表情名同样返回 IM.0000——errorCode 不可作有效性判据。

T13 编排收敛（步序⑥，DD-002/DD-101）核验结论：本模块仅依赖标准库
（36 个纯函数与 MRReviewTask 数据类零改动），无 entry/runtime 反向依赖；
调用方（entry/mr_review/intent）一律经参数显式传入 live/模板/上下文
（如 _apply_reply_verdicts(live=_live)），编排接线不变、业务规则不变。
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path


def _log_jsonl_bad_lines(records_path, bad: int) -> None:
    """chat.jsonl 逐行解析跳过计数的一行 WARN（T25 治理：吞错点补日志）。

    各读点的 json.loads 失败 continue 语义不变，仅补可观测性。
    """
    print(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] [记录] "
          f"chat.jsonl 跳过 {bad} 条无法解析的行"
          f"（{records_path}，不影响其余记录）")

__all__ = [
    "DEFAULT_BEHAVIOR", "MR_REVIEW_BEHAVIOR", "VALID_BEHAVIORS",
    "MR_URL_RE", "extract_mr_link", "extract_mr_links", "resolve_behavior",
    "normalize_risk_level", "map_risk_emoji", "emoji_payload",
    "product_coordinator_path", "read_product_risk", "parse_quick_result",
    "MRReviewTask", "DEFAULT_EMOJI_MAP", "DEFAULT_DEDUP_WINDOW_SEC",
    "RECHECK_INTENT_RE", "has_recheck_intent", "build_history_summary",
    "HISTORY_RISKS_FILENAME", "find_open_review_targets",
    "PROGRESS_QUERY_RE", "QUEUE_QUERY_RE", "parse_progress_time_range", "scan_chat_mrs", "classify_mr",
    "PROGRESS_INTENT_RE", "PROGRESS_SECTIONS", "parse_progress_intent",
    "progress_intent_prefilter", "progress_time_from_token",
    "progress_sections_for_query", "is_stats_query", "wants_list", "is_list_followup",
    "ISSUE_VERDICT_RE", "parse_issue_verdicts", "format_open_issues",
    "ISSUE_RISK_RE", "PROTECTED_RISK_LEVELS", "parse_issue_risk_level",
    "REPLY_VERDICT_RE", "REPLY_CLOSABLE", "parse_reply_verdicts",
    "format_reply_judge_input", "has_author_reply",
    "REPLY_IGNORE_RE", "append_mr_knowledge", "filter_risks_by_positions",
    "BAD_SMELL_SECTION", "upsert_bad_smell_case",
    "extract_code_line_from_diff", "filter_risks_by_closed",
    "REPLAY_CMD_RE", "MR_NUM_CMD_RE", "find_chat_msg", "scan_chat_replay_candidates",
]

DEFAULT_BEHAVIOR = "default"
MR_REVIEW_BEHAVIOR = "mr_review"
VALID_BEHAVIORS = (DEFAULT_BEHAVIOR, MR_REVIEW_BEHAVIOR)

# MR 链接白名单：仅 codehub-*.huawei.com 域 + /merge_requests/<数字>。
# 线性结构、无嵌套量词（防 ReDoS）；域与路径双约束（防任意 URL 注入）。
MR_URL_RE = re.compile(
    r"https?://(codehub-[a-z0-9\-]+\.huawei\.com)/([A-Za-z0-9_\-/]+?)/merge_requests/(\d+)"
)

# 结论 → 表情名（实测有效中文名；用户可经 config mr_review_emoji_map 覆盖）
DEFAULT_EMOJI_MAP = {
    "high": "叉",
    "medium_func": "叉",   # 功能性风险但三要素不全（原严重下沉档）
    "medium": "勾",
    "low": "勾",
    "none": "勾",
    "fail": "叉",
}
DEFAULT_DEDUP_WINDOW_SEC = 86400  # 同 MR 完成后免检窗口（一天）

# 十八章：重新检视意图词（设计 docs/design/design_mr-review-recheck.md，单一入口免 @）。
# 命中即豁免 24h 去重窗口强制重检；线性正则、无嵌套量词（规则 6.15）。
RECHECK_INTENT_RE = re.compile(
    r"重新检|重检|再检|复检|再看一?遍|修复[了的是]|已修复|解决[了的是]"
    r"|处理完[成了]?|处理好了?|已处理|改完[成了]?|改好了?|修改完[成了]?"
    r"|已改好?|已修改|修复完成|完成修复"
)

# 重新检视时读取的历史结论文件（上次检视产出，temp 目录约定）
HISTORY_RISKS_FILENAME = "mr_risks.json"

# 十九章：进度汇总查询触发词（@bot 消息匹配；权限/群限制在 handler 层）
PROGRESS_QUERY_RE = re.compile(
    r"多少.*MR|未闭环|已闭环|检视进度|还有.*没.*闭环|完成.*闭环",
    re.IGNORECASE,
)

# 二十三章：队列状态查询（检视中 + 排队中清单）——在进度查询之前判定，
# 避免"进行中"被进度问法误吞。
QUEUE_QUERY_RE = re.compile(
    r"待检队列|检视队列|排队|队列|检视中|正在检视|进行中.*MR|哪些.*(检视|排队)",
    re.IGNORECASE,
)

_VALID_LEVELS = ("high", "medium", "low", "none")
# medium 细分（用户 2026-11-18 定案）：medium_func = 功能性风险但三要素不全
# （原 high 下沉档，表情仍叉）；medium = 非功能/规范类（表情勾）。
_FUNC_MEDIUM = "medium_func"


def extract_mr_links(text: str) -> list:
    """提取文本中**全部** MR 链接（按出现顺序去重）。

    返回 [(mr_url, repo, mr_id)]。一条消息可含多个 MR 链接（实盘：许宏程
    一条消息贴了 2 个 MR）——逐条独立触发检视。
    """
    out, seen = [], set()
    for m in MR_URL_RE.finditer(text or ""):
        url, repo, mid = m.group(0), m.group(2), m.group(3)
        key = f"{repo}#{mid}"
        if key in seen:
            continue
        seen.add(key)
        out.append((url, repo, mid))
    return out


def extract_mr_link(text: str):
    """从消息文本提取 MR 链接。返回 (mr_url, repo, mr_id) 或 None。

    repo 为多级组路径（如 IT_Environment_Control/engage-grc/engage-task-portal），
    用于产物路径推导与去重键。多条链接取第一条。
    """
    if not text:
        return None
    m = MR_URL_RE.search(text)
    if not m:
        return None
    host = m.group(1)
    repo = m.group(2).strip("/")
    mr_id = m.group(3)
    url = f"https://{host}/{repo}/merge_requests/{mr_id}"
    return url, repo, mr_id


def resolve_behavior(group_behaviors, group_id: str) -> str:
    """群 → 行为模式。未配置/非法值一律回退 default（失效方向安全）。"""
    try:
        mode = (group_behaviors or {}).get(str(group_id or ""), DEFAULT_BEHAVIOR)
    except Exception:
        return DEFAULT_BEHAVIOR
    return mode if mode in VALID_BEHAVIORS else DEFAULT_BEHAVIOR


def normalize_risk_level(text: str) -> str:
    """把 agent 回复/产物里的风险等级规整为 high/medium/low/none。

    兼容大小写与多余字符；识别不到返回空串（调用方按 fail 处理）。
    """
    if not text:
        return ""
    t = str(text).strip().lower()
    for lvl in _VALID_LEVELS:
        if lvl in t:
            return lvl
    return ""


def map_risk_emoji(risk_level: str, emoji_map=None) -> str:
    """risk_level → 表情名（不含 U+2060 封装）。未知等级回退 fail 表情。

    支持 medium 细分：medium_func（功能性风险）→ 叉；medium（非功能）→ 勾。
    """
    mp = dict(DEFAULT_EMOJI_MAP)
    try:
        mp.update(emoji_map or {})
    except Exception:
        pass
    lvl = str(risk_level or "").strip().lower()
    if lvl not in mp:
        lvl = normalize_risk_level(lvl)
    return mp.get(lvl) or mp.get("fail") or "叉"


def emoji_payload(emoji_name: str) -> str:
    """表情名 → WeLink 表情协议编码 U+2060[名字]（实测：勾/叉/收到）。"""
    name = (emoji_name or "").strip()
    if not name:
        return ""
    return f"\u2060[{name}]"


def has_recheck_intent(text: str) -> bool:
    """消息文本是否携带重新检视意图（十八 K1：豁免去重窗口的依据）。

    仅在"该 MR 已检视过（窗口内）"时参与判定——纯链接是首检，
    链接+意图词是重检，两种语义自然区分。"""
    if not text:
        return False
    return bool(RECHECK_INTENT_RE.search(text))


_CN_WEEKDAY = {"一": 0, "二": 1, "三": 2, "四": 3, "五": 4, "六": 5,
               "日": 6, "天": 6}


def parse_progress_time_range(text: str, now_dt=None):
    """十九章：解析进度查询的时间范围。返回 (start_dt, label)。

    今天下午=13:30 / 今天=9:00 / 上午=9:00 / 本周=周一9:00 /
    上周X / 上上周X = 对应自然周的该日 00:00（三十七章）/ 无=今天9:00。
    匹配顺序防误配（"今天下午"先于"今天"；"上上周"先于"上周"）。纯函数可测。
    """
    from datetime import datetime, timedelta
    now_dt = now_dt or datetime.now()
    t = text or ""
    # 三十七章：「上上周X」「上周X」（自然周口径：本周周一回退 2/1 周 + 星期偏移）
    _m = re.search(r"上上周([一二三四五六日天])", t)
    if not _m:
        _m = re.search(r"上周([一二三四五六日天])", t)
        _weeks_back = 1
    else:
        _weeks_back = 2
    if _m:
        base = (now_dt - timedelta(days=now_dt.weekday())).replace(
            hour=0, minute=0, second=0, microsecond=0)
        start = base - timedelta(days=7 * _weeks_back) + timedelta(
            days=_CN_WEEKDAY[_m.group(1)])
        label = f"{start.strftime('%m-%d')}（{'上上周' if _weeks_back == 2 else '上周'}{_m.group(1)}）起"
        return start, label
    if "下午" in t:
        return (now_dt.replace(hour=13, minute=30, second=0, microsecond=0),
                "今天下午（13:30起）")
    if "上午" in t:
        return (now_dt.replace(hour=9, minute=0, second=0, microsecond=0),
                "今天上午（9:00起）")
    if "本周" in t or "这周" in t:
        return ((now_dt - timedelta(days=now_dt.weekday())).replace(
            hour=9, minute=0, second=0, microsecond=0), "本周（周一9:00起）")
    return (now_dt.replace(hour=9, minute=0, second=0, microsecond=0),
            "今天（9:00起）")


# 二十九章：进度查询意图的 LLM 结构化输出（INTENT/TIME/SECTIONS/LIST/EVIDENCE）。
PROGRESS_INTENT_RE = re.compile(
    r"^\s*INTENT:(PROGRESS_STATS|PROGRESS_LIST|PROGRESS|QUEUE|NOT_PROGRESS)\s*$",
    re.MULTILINE,
)
_PROGRESS_TIME_RE = re.compile(
    r"^\s*TIME:(TODAY_AM|TODAY_PM|TODAY|THIS_WEEK|UNKNOWN"
    r"|SINCE:\d{4}-\d{2}-\d{2})\s*$", re.MULTILINE)
_PROGRESS_SECTIONS_RE = re.compile(r"^\s*SECTIONS:(.*?)\s*$", re.MULTILINE)
_PROGRESS_LIST_RE = re.compile(r"^\s*LIST:(YES|NO)\s*$", re.MULTILINE)
_PROGRESS_EVIDENCE_RE = re.compile(r"^\s*EVIDENCE:(.*?)\s*$", re.MULTILINE)

PROGRESS_SECTIONS = ("未检视", "未闭环", "已闭环", "已合入", "已关闭", "无法访问")

# 候选预筛（宽口径，仅用于减少 LLM 调用；是否进度由 LLM 最终判定）
PROGRESS_PREFILTER_RE = re.compile(
    r"MR|mr|检视|进度|issue|闭环|合入|队列|排队|检视中|多少|几个|几项|清单"
    r"|列[一出生]?下|展开|统计|情况|进展|待办|待处理|没处理|未处理|完成|通过|状态",
    re.IGNORECASE,
)


def parse_progress_intent(text: str) -> dict:
    """二十九章：解析 LLM 的进度意图判定。

    返回 {"ok": bool, "intent": str, "time": str, "sections": set,
          "list": bool, "evidence": str}。
    ok=False 表示没有合法的 INTENT 行（调用方回退关键词）。
    """
    raw = text or ""
    m = PROGRESS_INTENT_RE.search(raw)
    if not m:
        return {"ok": False, "intent": "", "time": "UNKNOWN",
                "sections": set(), "list": False, "evidence": ""}
    tm = _PROGRESS_TIME_RE.search(raw)
    sm = _PROGRESS_SECTIONS_RE.search(raw)
    lm = _PROGRESS_LIST_RE.search(raw)
    em = _PROGRESS_EVIDENCE_RE.search(raw)
    sections = set()
    if sm:
        token = sm.group(1).strip()
        if token.upper() == "ALL":
            sections = set(PROGRESS_SECTIONS)
        else:
            sections = {x.strip() for x in token.split(",")
                        if x.strip() in PROGRESS_SECTIONS}
    return {
        "ok": True,
        "intent": m.group(1),
        "time": tm.group(1) if tm else "UNKNOWN",
        "sections": sections,
        "list": bool(lm and lm.group(1).upper() == "YES"),
        "evidence": (em.group(1).strip() if em else "")[:120],
    }


def progress_intent_prefilter(text: str) -> bool:
    """二十九章：候选预筛（宽口径）。命中才值得调 LLM；未命中直接走答疑。"""
    return bool(PROGRESS_PREFILTER_RE.search(text or ""))


def progress_time_from_token(token: str, now_dt=None):
    """二十九/三十七章：LLM 时间 token → (start_dt, label)。未知回退今天 9:00。

    三十七章新增 SINCE:YYYY-MM-DD（具体日期起，00:00），用于「上周五到现在」
    这类 LLM 可推算具体日期的表达。
    """
    from datetime import datetime, timedelta
    now_dt = now_dt or datetime.now()
    raw = (token or "UNKNOWN").strip()
    t = raw.upper()
    _m = re.match(r"^SINCE:(\d{4}-\d{2}-\d{2})$", raw, re.IGNORECASE)
    if _m:
        try:
            start = datetime.strptime(_m.group(1), "%Y-%m-%d")
            return start, f"{start.strftime('%m-%d')} 起（截至现在）"
        except ValueError:
            pass
    if t == "TODAY_PM":
        return (now_dt.replace(hour=13, minute=30, second=0, microsecond=0),
                "今天下午（13:30起）")
    if t == "THIS_WEEK":
        return ((now_dt - timedelta(days=now_dt.weekday())).replace(
            hour=9, minute=0, second=0, microsecond=0), "本周（周一9:00起）")
    if t == "TODAY_AM":
        return (now_dt.replace(hour=9, minute=0, second=0, microsecond=0),
                "今天上午（9:00起）")
    return (now_dt.replace(hour=9, minute=0, second=0, microsecond=0),
            "今天（9:00起）")


def scan_chat_mrs(records_path, chat_key: str, start_dt, self_sender: str):
    """十九章：扫描 chat.jsonl，返回该群在 start_dt 之后（人贴的）MR 列表。

    返回 [(mr_url, repo, mr_id, first_ts_str)]，按首次出现时间升序。
    **排除 bot 自身消息**——否则 bot 的检视完成回复会把 MR 的首次出现时间
    改写成回复时间（实盘：群消息里大量是 bot 自身回复）。纯函数可测。
    """
    start_str = (start_dt.strftime("%Y-%m-%d %H:%M:%S")
                 if hasattr(start_dt, "strftime") else str(start_dt))
    target_key = f"g:{chat_key}"
    me = (self_sender or "").strip().lower()
    seen = {}
    bad = 0
    try:
        with open(records_path, "r", encoding="utf-8", errors="replace") as f:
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
                ts = str(rec.get("ts") or "")
                if ts < start_str:
                    continue
                if me and str(rec.get("sender") or "").strip().lower() == me:
                    continue  # bot 自身消息
                content = str(rec.get("content") or "")
                # 引用回复：正文无链接时看引用原文（作者常引用链接消息说"处理完成了"）
                if "merge_requests/" not in content:
                    content = str(rec.get("quoted") or "")
                    if "merge_requests/" not in content:
                        continue
                link = extract_mr_link(content)
                if not link:
                    continue
                url, repo, mr_id = link
                key = f"{repo}#{mr_id}"
                if key not in seen:
                    seen[key] = (url, repo, mr_id, ts)
    except OSError:
        return []
    if bad:
        _log_jsonl_bad_lines(records_path, bad)
    return sorted(seen.values(), key=lambda x: x[3])


def is_stats_query(text: str) -> bool:
    """统计型问法（检视了多少 MR / 提了多少 issue）——与进度清单型区分。

    用户 2026-11-18 反馈：问"检视了多少个MR，提了多少个issue"被当作进度清单回答。
    含 "issue" 或 "检视了…多少 / 提了…多少" 即判统计型。
    """
    t = (text or "").lower()
    if "issue" in t:
        return True
    return bool(re.search(r"检视了.*多少|提出.*多少|提了.*多少|多少个\s*mr", t))


def wants_list(text: str) -> bool:
    """问法是否要求列出清单（"列一下/清单/展开/哪些/详情"）。"""
    return bool(re.search(r"列[一出生]?下|列[出表]|清单|展开|哪些|详情|具体", text or ""))


def is_list_followup(text: str) -> bool:
    """是否是对上一次进度/统计回答的"清单追问"（短问句 + 清单词）。"""
    t = (text or "").strip()
    if not t or len(t) > 40:
        return False
    return wants_list(t)


def progress_sections_for_query(text: str):
    """十九章优化：问法决定展示段（统计头始终全量；明细只展示关注段）。

    - 尚未合入/未合入/已闭环/完成检视闭环 → {"已闭环"}
    - 未闭环/没闭环/未通过/没通过 → {"未检视","未闭环"}
    - 已合入 → {"已合入"}
    - 其他（泛问）→ 全部四段
    """
    t = text or ""
    if "尚未合入" in t or "未合入" in t or "已闭环" in t:
        return {"已闭环"}
    if "未闭环" in t or "没闭环" in t or "未通过" in t or "没通过" in t:
        return {"未检视", "未闭环"}
    if "已合入" in t or ("合入" in t and "尚未" not in t):
        return {"已合入"}
    return {"未检视", "未闭环", "已闭环", "已合入"}


def classify_mr(entry, unresolved_count=None, mr_state: str = "",
                forbidden: bool = False):
    """十九章：单个 MR 的进度归类。返回 (category, reason)。

    category ∈ 未检视/未闭环/已闭环/已合入/已关闭/无法访问；
    reason 用于输出 "链接 --【服务经理Bot进度检视】：{reason}"。
    闭环语义（与十六/十八章一致）：risk 叉=未闭环；勾=已闭环（待合入）；
    issue 全部关闭（unresolved=0）优先判已闭环；403 无权限单列「无法访问」。
    """
    if forbidden:
        return "无法访问", "无权限访问（403），请联系管理员开通读权限"
    st = (mr_state or "").strip().lower()
    if st == "merged":
        return "已合入", "已合入"
    if st == "closed":
        # MR 关闭 = 合并请求撤销，其遗留 issue 无需关注（用户 2026-11-18 定案）
        return "已关闭", "MR 已关闭（合并请求撤销），无需关注"
    if not entry:
        return "未检视", "尚未检视"
    risk = str(entry.get("risk_level") or "").strip().lower()
    if risk in ("high", "medium_func", "fail"):
        if unresolved_count is not None:
            try:
                n = int(unresolved_count)
                if n == 0:
                    # 所有行级意见已关闭 → 闭环（风险等级只是历史结论，意见已全部处理）
                    return "已闭环", "已检视已闭环（检视意见已全部关闭），尚未合入"
                return "未闭环", f"当前MR还有{n}个issue尚未闭环"
            except (TypeError, ValueError):
                pass
        return "未闭环", f"检视未通过（{risk}）"
    if risk in ("medium", "low", "none"):
        return "已闭环", "已检视已闭环，尚未合入"
    return "未检视", "尚未检视"


def find_open_review_targets(mr_reviews, sender: str):
    """八点五：按发送者账号找"未闭环"的 MR（无链接重检动线的定位依据）。

    未闭环 = 检视已完成（status=done）且结论为叉（risk_level ∈ high/medium_func/fail）。
    返回 [(dedup_key, entry)]，按 finished_ts 降序（最新在前）。
    """
    if not isinstance(mr_reviews, dict) or not sender:
        return []
    who = str(sender).strip().lower()
    hits = []
    for key, entry in mr_reviews.items():
        if not isinstance(entry, dict):
            continue
        if str(entry.get("trigger_by") or "").strip().lower() != who:
            continue
        if entry.get("status") != "done":
            continue
        if str(entry.get("risk_level") or "").lower() not in ("high", "medium_func", "fail"):
            continue
        hits.append((key, entry))
    hits.sort(key=lambda kv: float((kv[1] or {}).get("finished_ts") or 0), reverse=True)
    return hits


def build_history_summary(risks_file) -> str:
    """读上次检视的 mr_risks.json 构建历史结论摘要（注入 recheck prompt）。

    文件缺失/解析失败返回空串（recheck 退化为首检流程）。
    每条格式：- 【级别】问题（文件:行号）。"""
    try:
        data = json.loads(Path(risks_file).read_text(encoding="utf-8"))
    except Exception:
        return ""
    risks = data.get("risks") or []
    if not risks:
        return ""
    lines = []
    for r in risks:
        if not isinstance(r, dict):
            continue
        lvl = str(r.get("risk_level") or "?").lower()
        problem = str(r.get("problem") or "").strip().replace("\n", " ")
        if len(problem) > 80:
            problem = problem[:80] + "…"
        loc = f"{r.get('file_path', '')}:{r.get('line_number', '')}"
        lines.append(f"- 【{lvl}】{problem}（{loc}）")
    return "\n".join(lines)


def product_coordinator_path(repo: str, mr_id: str) -> Path:
    """mr-reviewer skill 产物路径约定（与 skill 的 temp 目录命名一致：
    仓库路径的 / 换成 _，形如 mr_{repo}_{mrId}/mr_coordinator.json）。"""
    safe = str(repo or "").replace("/", "_")
    return Path.home() / ".mr-reviewer" / "temp" / f"mr_{safe}_{mr_id}" / "mr_coordinator.json"


# ── 二十一章：重检自动关闭已解决 issue ──────────────────────────────
# agent 输出行：ISSUE:<discussion_id>|已解决|证据（线性正则，防 ReDoS）
ISSUE_VERDICT_RE = re.compile(
    r"^\s*ISSUE:([0-9a-fA-F]{8,64})\|(已解决|部分解决|未解决|不成立)\|(.+?)\s*$",
    re.MULTILINE,
)
RESOLVABLE_VERDICTS = ("已解决", "不成立")

# 二十章：存量消息补触发命令（"补检 <msgId>" / "补检 <工号>" / "补检"+引用）。
# 不用"重检"作命令词——它是十八章免 @ 意图词，会在链接分支先被消费。
REPLAY_CMD_RE = re.compile(r"补检|补跑|补跑检视")

# 二十九章补充：短命令「补跑/补检/重检/复检/检视 + MR编号」。
# 只匹配整句（可带 @），避免把「重检是什么意思」这类问答吞掉。
MR_NUM_CMD_RE = re.compile(
    r"^\s*(?:@\S+\s*)?(补检|补跑|补跑检视|重检|复检|重新检视|检视)"
    r"\s*(?:一下\s*)?(\d{1,6})\s*$"
)

# 二十二章：作者回复中的"忽略语义"强信号（仅作 prompt 提示，不直接关闭；
# 线性正则防 ReDoS）。疑问句（"这不是问题吗？"）由 agent 语义判定兜底。
REPLY_IGNORE_RE = re.compile(
    r"忽略(该|此|这个)?问题|非问题|不是问题|不需要处理|无需处理|可忽略|误报"
)


def parse_issue_verdicts(text: str, valid_ids) -> dict:
    """二十一章：解析 agent 的 ISSUE 判定行。

    返回 {discussion_id(lower): {"status": ..., "evidence": ...}}。
    **只保留 valid_ids 内的 id**（防 agent 编造 id 误关他人意见）。
    """
    allowed = {str(x).strip().lower() for x in (valid_ids or ())}
    out = {}
    for m in ISSUE_VERDICT_RE.finditer(text or ""):
        did = m.group(1).strip().lower()
        if did not in allowed:
            continue
        out[did] = {"status": m.group(2), "evidence": m.group(3).strip()}
    return out


# 三十章：Discussion 正文首行的风险等级（skill 侧固定格式：⚠️ 🔴 high risk）
ISSUE_RISK_RE = re.compile(
    r"(🔴|🟡|🔵)\s*(high|medium|low)\s*risk", re.IGNORECASE)
# 不允许「作者回复 NON_ISSUE」自动关闭的级别（含未知，保守处理）
PROTECTED_RISK_LEVELS = ("high", "medium_func", "fail", "unknown")


def parse_issue_risk_level(body: str, file_path: str = "", line="",
                           risks_by_pos=None) -> str:
    """三十章：解析单条意见的风险级别。

    正文首行（high/medium/low）+ mr_risks.json 位置映射（可识别 medium_func）。
    映射到 high/medium_func/fail 时优先（更严格）；否则用正文级别；都没有 → unknown。
    """
    m = ISSUE_RISK_RE.search(body or "")
    level = m.group(2).lower() if m else ""
    key = None
    try:
        num = re.search(r"\d+", str(line or ""))
        if num:
            key = (str(file_path or ""), int(num.group(0)))
    except Exception:
        key = None
    mapped = (risks_by_pos or {}).get(key) if key else None
    if mapped:
        ml = str(mapped).strip().lower()
        if ml in ("high", "medium_func", "fail"):
            return ml
        if not level:
            level = ml
    return level or "unknown"


def format_open_issues(issues) -> str:
    """二十一/二十二章：把未关闭意见渲染为 prompt 段。

    issue_id 原样保留（供 agent 引用）；二十二章追加「已有回复」与忽略语义提示。
    """
    lines = []
    for it in issues or []:
        if not isinstance(it, dict):
            continue
        loc = f"{it.get('file_path') or ''}:{it.get('line') or ''}"
        summary = str(it.get("summary") or "").strip().replace("\n", " ")
        if len(summary) > 100:
            summary = summary[:100] + "…"
        level = str(it.get("risk_level") or "").strip().lower()
        tag = f"[{level}] " if level else ""
        lines.append(f"- ISSUE:{it.get('id', '')} {tag}位置：{loc} 问题：{summary}")
        protected = level in PROTECTED_RISK_LEVELS
        for rep in it.get("replies") or []:
            if not isinstance(rep, dict):
                continue
            who = str(rep.get("author") or "")
            body = str(rep.get("body") or "").strip().replace("\n", " ")
            if len(body) > 150:
                body = body[:150] + "…"
            hint = ("（含忽略语义，强信号）"
                    if REPLY_IGNORE_RE.search(body) else "")
            if protected and hint:
                hint += "（高风险：需代码证据，不能仅凭回复关闭）"
            lines.append(f"  已有回复：{who}「{body}」{hint}")
    return "\n".join(lines)


# 二十七章：LLM 回复语义判定的结构化输出（NON_ISSUE 是唯一可直接关闭的结论）。
REPLY_VERDICT_RE = re.compile(
    r"^\s*REPLY:([0-9a-fA-F]{8,64})\|"
    r"(NON_ISSUE|FIXED_CLAIM|QUESTION|DISCUSSION|UNRELATED|NO_REPLY)\|(.*?)\s*$",
    re.MULTILINE,
)
REPLY_CLOSABLE = ("NON_ISSUE",)


def parse_reply_verdicts(text: str, valid_ids) -> dict:
    """二十七章：解析 LLM 的回复判定行。

    返回 {discussion_id(lower): {"verdict": ..., "evidence": ...}}。
    **只保留 valid_ids 内的 id**（防编造 id 误关他人意见）。
    """
    allowed = {str(x).strip().lower() for x in (valid_ids or ())}
    out = {}
    for m in REPLY_VERDICT_RE.finditer(text or ""):
        did = m.group(1).strip().lower()
        if did not in allowed:
            continue
        out[did] = {"verdict": m.group(2), "evidence": m.group(3).strip()}
    return out


def has_author_reply(issue, mr_author: str) -> bool:
    """二十七章：该意见下是否存在 MR 作者的回复（判定与关闭的唯一依据）。"""
    want = str(mr_author or "").strip().lower()
    if not want:
        return False
    for r in (issue or {}).get("replies") or []:
        if not isinstance(r, dict):
            continue
        if str(r.get("author") or "").strip().lower() == want:
            return True
    return False


def format_reply_judge_input(issues, mr_author: str,
                             max_replies: int = 5,
                             max_chars: int = 500) -> str:
    """二十七章：把意见与回复渲染成判定 prompt 的输入段。

    回复标注是否 MR 作者；其他角色仅作上下文。单条截断、总量限流。
    """
    author = str(mr_author or "").strip().lower()
    lines = []
    for it in issues or []:
        if not isinstance(it, dict):
            continue
        loc = f"{it.get('file_path') or ''}:{it.get('line') or ''}"
        summary = str(it.get("summary") or "").strip().replace("\n", " ")
        if len(summary) > 120:
            summary = summary[:120] + "…"
        lines.append(f"- ISSUE:{it.get('id', '')} 位置：{loc}")
        lines.append(f"  问题：{summary}")
        replies = [r for r in (it.get("replies") or []) if isinstance(r, dict)]
        for idx, rep in enumerate(replies[-max_replies:], 1):
            who = str(rep.get("author") or "")
            body = str(rep.get("body") or "").strip().replace("\n", " ")
            if len(body) > max_chars:
                body = body[:max_chars] + "…"
            role = "MR作者" if who.strip().lower() == author else "其他角色，仅上下文"
            lines.append(f"  回复{idx}：{who}（{role}）「{body}」")
    return "\n".join(lines)


def find_chat_msg(records_path, chat_key: str, msg_id: str):
    """二十章：从 chat.jsonl 按 msgId 精确定位一条群消息。

    返回 {"ts","msgId","sender","content","quoted"} 或 None。纯函数可测。
    """
    target_key = f"g:{chat_key}"
    want = str(msg_id or "").strip()
    if not want:
        return None
    bad = 0
    try:
        with open(records_path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except Exception:
                    bad += 1
                    continue
                if str(rec.get("msgId") or "") != want:
                    continue
                if rec.get("chatKey") != target_key:
                    continue
                return {"ts": str(rec.get("ts") or ""),
                        "msgId": want,
                        "sender": str(rec.get("sender") or ""),
                        "content": str(rec.get("content") or ""),
                        "quoted": str(rec.get("quoted") or "")}
    except OSError:
        return None
    finally:
        # 命中时提前 return 也补一行 WARN（finally 覆盖全部出口）
        if bad:
            _log_jsonl_bad_lines(records_path, bad)
    return None


def scan_chat_replay_candidates(records_path, chat_key: str, start_dt,
                                self_sender: str, mr_reviews: dict):
    """二十章：扫描最近 N 分钟内"疑似漏处理"的重检意图消息（启动补偿用）。

    条件：非 bot 自身 + 含 MR 链接（正文或引用）+ 含重检意图词 +
    该 MR 在 state 中无 done 记录（或 done 且结论为叉）。
    返回 [{msgId, sender, ts, url, repo, mr_id, text}]（按时间升序，去重）。
    """
    start_str = (start_dt.strftime("%Y-%m-%d %H:%M:%S")
                 if hasattr(start_dt, "strftime") else str(start_dt))
    target_key = f"g:{chat_key}"
    me = (self_sender or "").strip().lower()
    out, seen = [], set()
    bad = 0
    try:
        with open(records_path, "r", encoding="utf-8", errors="replace") as f:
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
                ts = str(rec.get("ts") or "")
                if ts < start_str:
                    continue
                sender = str(rec.get("sender") or "")
                if me and sender.strip().lower() == me:
                    continue
                mid = str(rec.get("msgId") or "")
                if not mid or mid in seen:
                    continue
                content = str(rec.get("content") or "")
                quoted = str(rec.get("quoted") or "")
                if not has_recheck_intent(content):
                    continue
                link = extract_mr_link(content) or extract_mr_link(quoted)
                if not link:
                    continue
                url, repo, mr_id = link
                entry = (mr_reviews or {}).get(f"{repo}#{mr_id}") or {}
                if entry.get("status") == "done":
                    if str(entry.get("risk_level") or "").lower() not in (
                            "high", "medium_func", "fail"):
                        continue  # 已闭环（勾）的不补
                seen.add(mid)
                out.append({"msgId": mid, "sender": sender, "ts": ts,
                            "url": url, "repo": repo, "mr_id": mr_id,
                            "text": content})
    except OSError:
        return []
    if bad:
        _log_jsonl_bad_lines(records_path, bad)
    return sorted(out, key=lambda x: x["ts"])


def extract_code_line_from_diff(diff_text: str, new_line) -> str:
    """从 unified diff hunk 提取 new_line 对应的代码行文本（去 +/-/空格前缀）。

    用于「同文件 + 同代码行内容 → 视为同一问题」（行号漂移也能匹配）。
    解析失败返回空串。
    """
    target = str(new_line or "").strip()
    if not target or not diff_text:
        return ""
    cur = None
    for line in str(diff_text).splitlines():
        m = re.match(r"@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@", line)
        if m:
            cur = int(m.group(1))
            continue
        if cur is None:
            continue
        if line.startswith("-") or line.startswith("\\"):
            continue
        text = line[1:] if line[:1] in ("+", " ") else line
        if str(cur) == target:
            return text.strip()
        cur += 1
    return ""


def filter_risks_by_positions(risks, closed_positions) -> tuple:
    """二十六章：复检时过滤「已关闭位置」的重复风险。

    closed_positions: {(file_path, line)} —— 已 resolved 的 bot 意见位置。
    返回 (kept_risks, dropped_count)。位置比较用字符串归一（行号可能 int/str）。
    """
    pos = {(str(p).strip(), str(l).strip())
           for p, l in (closed_positions or ())}
    kept, dropped = [], 0
    for r in (risks or []):
        if not isinstance(r, dict):
            continue
        key = (str(r.get("file_path") or "").strip(),
               str(r.get("line_number") or "").strip())
        if key in pos:
            dropped += 1
            continue
        kept.append(r)
    return kept, dropped


def filter_risks_by_closed(risks, closed_items, code_reader=None,
                           line_tolerance: int = 10) -> tuple:
    """二十六章：按「位置 / 代码行内容 / 行号邻近」过滤已关闭的问题。

    closed_items: [{"file_path", "line", "code"}]
    code_reader: callable(file_path, line) -> 当前代码行文本
    规则（同文件）：
      ① 同行号 → 同一问题
      ② 同代码行内容（非空）→ 同一问题（行号漂移但代码未变）
      ③ 行号差 ≤ line_tolerance → 视为行号漂移（前面加注释等）
    返回 (kept, dropped_count)。
    """
    closed = [c for c in (closed_items or []) if isinstance(c, dict)]
    kept, dropped = [], 0
    for r in (risks or []):
        if not isinstance(r, dict):
            continue
        fp = str(r.get("file_path") or "").strip()
        ln = str(r.get("line_number") or "").strip()
        ln_first = re.search(r"\d+", ln)
        ln_first = ln_first.group(0) if ln_first else ""
        dup = False
        code = ""
        if code_reader and fp and ln_first:
            try:
                code = str(code_reader(fp, ln_first) or "").strip()
            except Exception:
                code = ""
        for c in closed:
            if str(c.get("file_path") or "").strip() != fp:
                continue
            c_line = str(c.get("line") or "").strip()
            if ln_first and c_line == ln_first:
                dup = True
                break
            ccode = str(c.get("code") or "").strip()
            if code and ccode and code == ccode:
                dup = True
                break
            # 行号邻近：前面加了注释/空行导致漂移
            try:
                if (ln_first and c_line
                        and abs(int(ln_first) - int(c_line)) <= int(line_tolerance)):
                    dup = True
                    break
            except (TypeError, ValueError):
                pass
        if dup:
            dropped += 1
            continue
        kept.append(r)
    return kept, dropped


def append_mr_knowledge(knowledge_path, entry: str, max_items: int = 50) -> bool:
    """二十二章：把作者回复的忽略理由自动追加到 服务经理Bot MR 知识库。

    去重（相同条目跳过）+ 条目上限（超出淘汰最旧的非表头行）。
    返回是否写入。失败返回 False（不影响主流程）。
    """
    text = str(entry or "").strip()
    if not text:
        return False
    try:
        p = Path(knowledge_path)
        if p.exists():
            content = p.read_text(encoding="utf-8")
        else:
            content = "# 服务经理Bot MR 知识库\n"
        if text in content:
            return False  # 去重
        lines = content.rstrip("\n").splitlines()
        # 保留标题/说明行（不以 "- [" 开头），条目行可淘汰
        items = [i for i, ln in enumerate(lines) if ln.startswith("- [")]
        if len(items) >= max_items:
            # 三十一章：块感知淘汰——坏味道案例是多行块，整块淘汰避免残留孤行
            start = items[0]
            end = len(lines)
            for j in range(start + 1, len(lines)):
                if lines[j].startswith("- [") or lines[j].startswith("## "):
                    end = j
                    break
            del lines[start:end]
        lines.append(text)
        p.write_text("\n".join(lines).rstrip("\n") + "\n", encoding="utf-8")
        return True
    except Exception:
        return False


# 三十一章：坏味道典型案例段（mr-knowledge.md 里的独立 section；
# 与「历史误报反馈」语义相反——已确认的功能风险，同类问题**应当**报告）
BAD_SMELL_SECTION = "## 坏味道典型案例（已确认功能风险，供参考）"
BAD_SMELL_KEY_PREFIX = "- [坏味道] ["
# 三十一章：误报反馈段（与坏味道共用 upsert，用 case_type 区分段落与前缀）
FALSE_POSITIVE_SECTION = "## 历史误报反馈（不得再报）"
FALSE_POSITIVE_KEY_PREFIX = "- [误报] ["


def _bad_smell_block_lines(case: dict) -> list:
    """把一条知识条目渲染为多行块（前缀由 case_type 决定：坏味道/误报）。

    三十一章扩展：「问题：」前输出 MR链接 / 检视意见链接 两行
    （意见链接锚点 #note_{note_id}；无 note_id 时只给 MR 链接）。
    """
    ct = str(case.get("case_type") or "坏味道")
    key = str(case.get("key") or "").strip()
    level = str(case.get("level") or "unknown")
    fp = str(case.get("file_path") or "")
    ln = str(case.get("line") or "")
    code = str(case.get("code") or "").strip() or "（读取失败）"
    problem = str(case.get("problem") or "").strip().replace("\n", " ") or "（未提供）"
    issue = str(case.get("issue") or "").strip().replace("\n", " ") or "（未提供）"
    reply = str(case.get("reply") or "").strip() or "暂无"
    date = str(case.get("date") or "").strip()
    for name, val in (("problem", problem), ("issue", issue), ("reply", reply),
                      ("code", code)):
        if len(val) > 120:
            case_val = val[:120] + "…"
            if name == "problem":
                problem = case_val
            elif name == "issue":
                issue = case_val
            elif name == "reply":
                reply = case_val
            else:
                code = case_val
    # 链接行：mr_url 可显式传入或按 repo/mr_id 构造；note_id 用于锚点
    mr_url = str(case.get("mr_url") or "").strip()
    if not mr_url and case.get("repo") and case.get("mr_id"):
        mr_url = (f"https://codehub-g.huawei.com/{case['repo']}"
                  f"/merge_requests/{case['mr_id']}")
    note_id = str(case.get("note_id") or "").strip()
    issue_url = str(case.get("issue_url") or "").strip()
    if not issue_url and mr_url and note_id:
        issue_url = f"{mr_url}#note_{note_id}"
    lines = [f"- [{ct}] [{key}]（{level}）{fp}:{ln}"]
    if mr_url:
        lines.append(f"  - MR链接：{mr_url}")
    if issue_url:
        lines.append(f"  - 检视意见链接：{issue_url}")
    lines.extend([
        f"  - 问题：{problem}",
        f"  - 代码：`{code}`",
        f"  - 意见：{issue}",
        f"  - 作者回复：{reply}",
        f"  - 更新：{date}",
    ])
    return lines


def upsert_bad_smell_case(kb_path, case: dict) -> bool:
    """三十/三十一章：结构化知识条目 upsert（坏味道 / 误报统一入口）。

    按 key（首行 `- [{case_type}] [{key}]`）整块替换；不存在则追加到对应段。
    case.case_type: "坏味道"（坏味道段）或 "误报"（误报段），默认 "坏味道"。
    失败返回 False（不影响主流程）。
    """
    ct = str(case.get("case_type") or "坏味道")
    key = str(case.get("key") or "").strip()
    if not key:
        return False
    sec_name = BAD_SMELL_SECTION if ct == "坏味道" else FALSE_POSITIVE_SECTION
    key_prefix = f"- [{ct}] ["
    try:
        p = Path(kb_path)
        content = p.read_text(encoding="utf-8") if p.exists() else ""
        if not content.strip():
            content = "# 服务经理Bot MR 知识库\n"
        lines = content.rstrip("\n").splitlines()
        block = _bad_smell_block_lines(case)
        # 定位已有块（首行前缀匹配）
        start = next((i for i, ln in enumerate(lines)
                      if ln.startswith(f"{key_prefix}{key}]（")), None)
        if start is not None:
            end = len(lines)
            for j in range(start + 1, len(lines)):
                if lines[j].startswith("- [") or lines[j].startswith("## "):
                    end = j
                    break
            lines[start:end] = block
        else:
            # 定位目标段（按 case_type 区分坏味道段/误报段）
            sec = next((i for i, ln in enumerate(lines)
                        if ln.startswith(sec_name)), None)
            if sec is None:
                nxt = next((i for i, ln in enumerate(lines)
                            if i > 0 and ln.startswith("## ")), len(lines))
                lines[nxt:nxt] = [sec_name, ""] + block
            else:
                nxt = len(lines)
                for j in range(sec + 1, len(lines)):
                    if lines[j].startswith("## "):
                        nxt = j
                        break
                lines[nxt:nxt] = [""] + block
        p.write_text("\n".join(lines).rstrip("\n") + "\n", encoding="utf-8")
        return True
    except Exception:
        return False


def read_product_risk(path) -> str:
    """读 mr-reviewer 产物 coordinator.json 的 risk_level；任何失败返回空串。"""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception:
        return ""
    return normalize_risk_level(data.get("risk_level", ""))


_QUICK_RE = re.compile(
    r"RISK\s*[:：]\s*(high|medium_func|medium|low|none|fail)", re.IGNORECASE)


def parse_quick_result(reply_text: str) -> str:
    """从 agent 回复解析 RISK:<level>（约定格式，full/quick 通用）。
    支持 medium_func（功能性 medium 细分，须排在 medium 之前匹配）；
    兼容全角冒号；未匹配返回空串。"""
    if not reply_text:
        return ""
    m = _QUICK_RE.search(reply_text)
    return m.group(1).lower() if m else ""


@dataclass
class MRReviewTask:
    """一次 MR 检视任务（数据 + 状态；编排在 earobot._run_mr_review）。"""
    mr_url: str
    repo: str
    mr_id: str
    trigger_by: str
    group_id: str
    msg_id: str
    receiver_id: str
    depth: str = "full"
    status: str = "pending"          # pending/running/done/fail
    risk_level: str = ""
    emoji_sent: str = ""
    started_at: str = ""
    finished_at: str = ""
    # 十八章：重新检视（recheck）
    is_recheck: bool = False
    recheck_seq: int = 0             # 本轮重检序号（首检 0，重检 1/2/…）
    history_summary: str = ""        # 上次检视结论摘要（注入 recheck prompt）

    @property
    def dedup_key(self) -> str:
        return f"{self.repo}#{self.mr_id}"

    def to_state(self) -> dict:
        return {
            "mr_url": self.mr_url,
            "group_id": self.group_id,
            "status": self.status,
            "risk_level": self.risk_level,
            "emoji_sent": self.emoji_sent,
            "depth": self.depth,
            "trigger_by": self.trigger_by,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "is_recheck": self.is_recheck,
            "recheck_seq": self.recheck_seq,
        }
# -*- coding: utf-8 -*-
"""行为模式模块（设计：docs/design_behavior-module.md 十六章）。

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
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path

__all__ = [
    "DEFAULT_BEHAVIOR", "MR_REVIEW_BEHAVIOR", "VALID_BEHAVIORS",
    "MR_URL_RE", "extract_mr_link", "resolve_behavior",
    "normalize_risk_level", "map_risk_emoji", "emoji_payload",
    "product_coordinator_path", "read_product_risk", "parse_quick_result",
    "MRReviewTask", "DEFAULT_EMOJI_MAP", "DEFAULT_DEDUP_WINDOW_SEC",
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

_VALID_LEVELS = ("high", "medium", "low", "none")
# medium 细分（用户 2026-11-18 定案）：medium_func = 功能性风险但三要素不全
# （原 high 下沉档，表情仍叉）；medium = 非功能/规范类（表情勾）。
_FUNC_MEDIUM = "medium_func"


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


def product_coordinator_path(repo: str, mr_id: str) -> Path:
    """mr-reviewer skill 产物路径约定（与 skill 的 temp 目录命名一致：
    仓库路径的 / 换成 _，形如 mr_{repo}_{mrId}/mr_coordinator.json）。"""
    safe = str(repo or "").replace("/", "_")
    return Path.home() / ".mr-reviewer" / "temp" / f"mr_{safe}_{mr_id}" / "mr_coordinator.json"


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

    @property
    def dedup_key(self) -> str:
        return f"{self.repo}#{self.mr_id}"

    def to_state(self) -> dict:
        return {
            "mr_url": self.mr_url,
            "status": self.status,
            "risk_level": self.risk_level,
            "emoji_sent": self.emoji_sent,
            "depth": self.depth,
            "trigger_by": self.trigger_by,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
        }
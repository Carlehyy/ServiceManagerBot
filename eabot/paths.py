# -*- coding: utf-8 -*-
"""路径解析（设计 4.4）：替代 earobot.py 里散落的 _resolve_local_path 候选探测。

规则（按优先级）：
  1. 绝对路径：原样返回（不存在则按 required 决定报错/告警）
  2. 相对路径：相对 base_dir 解析后返回
  3. 空值：按 search_hints 探测（hints 来自 config 的 path_search_hints，
     支持 {base}/{home} 占位与 * 通配符）
  4. 探测失败：required=True 抛 ConfigError；False 返回空串并打印 WARN
"""
from __future__ import annotations

import os
from pathlib import Path

from .errors import ConfigError  # noqa: F401  re-export for convenience

# 仓库布局约定：入口 earobot.py 仍在仓库根；运行时数据 / 日志 / 网关安装包分目录存放。
DATA_DIR_NAME = "data"
GATEWAY_DIR_NAME = "gateway"
LOGS_DIR_NAME = "logs"

DATA_FILE_DEFAULTS: dict[str, str] = {
    "faq": "data/FAQ.md",
    "faq_pending": "data/FAQ_pending.md",
    "faq_review": "data/FAQ_review.json",
    "faq_mr_review": "data/FAQ_MR_REVIEW.md",
    "watchers": "data/watchers.json",
    "tasks_system": "data/tasks.json",
    "tasks_user": "data/tasks_user.json",
    "scheduler_state": "data/scheduler_state.json",
    "state": "data/state.json",
    "duty": "data/duty.json",
}

DEFAULT_SKILL_REL = Path(".cac") / "skills" / "group-answer" / "SKILL.md"


def _subst_vars(hint: str, base_dir: Path | None) -> str:
    s = hint
    if base_dir is not None:
        s = s.replace("{base}", str(base_dir))
    s = s.replace("{home}", str(Path.home()))
    return s


def _probe(hint: str, base_dir: Path | None) -> str | None:
    """按单个 hint 探测，支持 * 通配符；命中返回路径字符串，否则 None。"""
    real = _subst_vars(hint, base_dir)
    p = Path(real)
    if "*" in real or "?" in real:
        # 通配符：按目录分组匹配（兼容 "Downloads/WeLinkBot*.exe" 这类前缀通配）
        parts = p.parts
        for i, part in enumerate(parts):
            if "*" in part or "?" in part:
                prefix = Path(*parts[:i]) if i else Path(".")
                if not prefix.exists():
                    return None
                matches = sorted(prefix.glob(part))
                if not matches:
                    return None
                rest = parts[i + 1:]
                for m in matches:
                    cand = m.joinpath(*rest) if rest else m
                    if cand.exists():
                        return str(cand)
                return None
        return None
    if p.exists():
        return str(p)
    return None


def resolve_path(configured: str, *, kind: str, required: bool = True,
                 search_hints: list[str] | None = None,
                 base_dir: Path | None = None) -> str:
    """解析一个配置路径。

    kind: 字段名（用于报错与日志），如 "source_repo" / "welinkbot_exe"。
    required: True 时解析失败抛 ConfigError；False 时返回空串 + WARN。
    search_hints: 空值时的探测候选列表（来自 path_search_hints）。
    """
    configured = (configured or "").strip()

    # 1/2. 非空：绝对路径原样，相对路径相对 base_dir
    if configured:
        p = Path(configured)
        if not p.is_absolute() and base_dir is not None:
            p = base_dir / p
        if p.exists():
            return str(p)
        if required:
            raise ConfigError(
                f"必需路径不存在: {kind}={configured}"
                f"（解析后 {p}）。请修正 config/config.json 中该字段。")
        print(f"[配置] ⚠️ 可选路径不存在: {kind}={configured}，保持原值继续")
        return str(p)

    # 3. 空值：探测候选
    for hint in search_hints or []:
        hit = _probe(hint, base_dir)
        if hit:
            print(f"[配置] 路径探测: {kind} 未配置，命中候选 {hit}")
            return hit

    # 4. 探测失败
    if required:
        raise ConfigError(
            f"必需路径 {kind} 未配置，且候选均未命中。"
            f"请在 config/config.json 配置该字段，或在 path_search_hints.{kind} "
            f"提供本机候选（支持 {{base}}/{{home}} 占位与 * 通配符）。")
    print(f"[配置] ⚠️ 可选路径 {kind} 未配置且候选未命中，留空继续")
    return ""


def project_root() -> Path:
    """仓库根目录（eabot/ 的上一级）。

    定位 eabot_config、data、prompts、templates 等运行时路径时用这个，
    不要用模块文件所在目录（模块可能在 eabot/ 或 scripts/ 下）。
    """
    return Path(__file__).resolve().parent.parent


def data_file_path(base_dir: Path, configured: str) -> Path:
    """数据文件（L3 运行态）路径解析：相对路径相对 base_dir。"""
    p = Path(configured)
    if p.is_absolute():
        return p
    return base_dir / p


def resolve_local_path(configured: str, candidates: list[str], what: str) -> str:
    """路径兼容层（T16-E6b：自 earobot.py 原位搬迁）：config 里写死的路径
    不存在时，按候选顺序探测本机实际位置。

    不改 config.json（那是各部署机的本地文件），代码里兜底，
    这样每台机器无需改 config 也能跑起来。全部找不到时返回原值（行为同旧版）。
    """
    if configured and Path(configured).exists():
        return configured
    for c in candidates:
        if c and Path(c).exists():
            print(f"[路径兼容] {what}: 配置路径不存在，改用本机路径 {c}")
            return c
    if configured:
        print(f"[路径兼容] {what}: 配置路径 {configured} 与候选均不存在")
    return configured

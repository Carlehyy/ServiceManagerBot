# -*- coding: utf-8 -*-
"""值班查询纯函数（设计 8.3 / 阶段四 4.5）。

从 earobot.py 的 get_oncall_name 抽出的单一实现：零模块级副作用，
duty_reminder.py（独立进程）与 earobot.py 共用，消除重复定义。
duty.json 路径来自 config data_files.duty（L0 部署项）。
"""
from __future__ import annotations

import json
from datetime import date, timedelta
from pathlib import Path

from .paths import DATA_FILE_DEFAULTS

__all__ = ["get_oncall_name", "load_duty_path"]


def load_duty_path(base_dir: Path) -> Path:
    """duty.json 路径：config data_files.duty；读配置失败回退 data/duty.json。"""
    default = DATA_FILE_DEFAULTS["duty"]
    try:
        from .config import ConfigLoader
        rel = str(ConfigLoader(Path(base_dir)).load(strict=False).get(
            "data_files", {}).get("duty", default))
    except Exception:
        rel = default
    p = Path(rel)
    return p if p.is_absolute() else Path(base_dir) / p


def get_oncall_name(d: date | None = None, base_dir: Path | None = None) -> str:
    """查当日值班人（周一~周五，从 duty.json 周表取）。

    与原 earobot.get_oncall_name 语义逐字一致：无排班/无文件返回空串。
    """
    duty_path = load_duty_path(base_dir) if base_dir else Path(DATA_FILE_DEFAULTS["duty"])
    if not duty_path.exists():
        return ""
    try:
        data = json.loads(duty_path.read_text(encoding="utf-8"))
    except Exception:
        return ""
    today = d or date.today()
    for week in data.get("weeks", []):
        start = date.fromisoformat(week["start"])
        if start <= today < start + timedelta(days=5):
            idx = today.weekday()
            duty = week.get("duty", [])
            if 0 <= idx < len(duty):
                return duty[idx]
    return ""

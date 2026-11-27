# -*- coding: utf-8 -*-
"""工具与会话访问审计。管理员可查 logs/tool-audit.jsonl；普通用户不能据此搜他人会话。"""
from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path

from eabot.paths import LOGS_DIR_NAME, project_root

AUDIT_NAME = "tool-audit.jsonl"


def _path(base_dir: Path | None = None) -> Path:
    root = Path(base_dir) if base_dir else project_root()
    d = root / LOGS_DIR_NAME
    d.mkdir(exist_ok=True)
    return d / AUDIT_NAME


def audit(*, requester_id: str, conv_key: str, tool: str,
          data: str = "", allowed: bool = True, detail: str = "",
          run_id: str = "", base_dir=None) -> None:
    rec = {
        "ts": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "requester_id": requester_id,
        "conv_key": conv_key,
        "run_id": run_id,
        "tool": tool,
        "data": data,
        "allowed": bool(allowed),
        "detail": detail,
    }
    try:
        p = _path(base_dir)
        with open(p, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except OSError as e:
        print(f"[审计] 写入失败（不阻断）: {e}")

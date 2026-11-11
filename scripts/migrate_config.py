# -*- coding: utf-8 -*-
"""一次性配置迁移（设计 4.2 / 阶段一 1.3）：旧根目录结构 → eabot_config/ 结构（十三章改名）。

迁移动作：
  1. 根 config.json   → eabot_config/config.json（凭据字段移出）
  2. 根 secrets.json  → eabot_config/secrets.json（+ config.json 里的 ws_secret 归并进来）
  3. 原文件备份为 *.bak.<ts>（.gitignore 已忽略 *.bak）
  4. 打印迁移摘要

一次性切换（评审已确认，不做双读）：迁移后代码只读 eabot_config/ 下的新结构，
旧文件保留为 .bak 仅供人工回滚（回滚 = 还原备份文件）。

用法：
  python scripts/migrate_config.py            # 迁移（已迁移则跳过）
  python scripts/migrate_config.py --force    # 强制重迁（覆盖 eabot_config/ 现有文件）
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

# 凭据字段：从 config.json 剥离，归并到 secrets.json（设计 L0 层内物理隔离）
SECRET_KEYS = ("agent_app_id", "agent_api_key", "ws_secret", "codehub_token")


def _read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def _write_json(path: Path, data: dict) -> None:
    path.write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8")


def migrate(force: bool = False) -> int:
    old_main = BASE_DIR / "config.json"
    old_secrets = BASE_DIR / "secrets.json"
    new_dir = BASE_DIR / "eabot_config"   # 十三章：目录改名
    new_main = new_dir / "config.json"
    new_secrets = new_dir / "secrets.json"

    if not old_main.exists():
        if new_main.exists():
            print(f"[迁移] 旧 {old_main} 不存在，新结构已就绪：{new_main}")
            return 0
        print(f"[迁移] ✗ 找不到 {old_main}，且 {new_main} 也不存在——无可迁移")
        return 2

    if new_main.exists() and not force:
        print(f"[迁移] {new_main} 已存在，跳过（如需重迁加 --force）")
        return 0

    raw = _read_json(old_main)
    secrets_old = {}
    if old_secrets.exists():
        try:
            secrets_old = _read_json(old_secrets)
        except Exception as e:
            print(f"[迁移] ⚠️ 旧 secrets.json 解析失败（按空处理）: {e}")

    # 凭据剥离：config 里的 SECRET_KEYS → secrets（旧 secrets 已有的值优先，
    # 与 ConfigLoader 的"secrets 后合并、深合并覆盖"语义一致）
    new_cfg = {k: v for k, v in raw.items() if k not in SECRET_KEYS}
    new_secrets_data = dict(secrets_old)
    for k in SECRET_KEYS:
        if k in raw and k not in new_secrets_data:
            new_secrets_data[k] = raw[k]

    ts = time.strftime("%Y%m%d-%H%M%S")
    new_dir.mkdir(exist_ok=True)

    # 备份 → 写新 → 打摘要（备份先行，中途失败可手工回滚）
    bak_main = BASE_DIR / f"config.json.bak.{ts}"
    old_main.replace(bak_main)
    _write_json(new_main, new_cfg)
    print(f"[迁移] config.json → eabot_config/config.json（备份 {bak_main.name}）")

    if old_secrets.exists():
        bak_secrets = BASE_DIR / f"secrets.json.bak.{ts}"
        old_secrets.replace(bak_secrets)
        print(f"[迁移] secrets.json → eabot_config/secrets.json（备份 {bak_secrets.name}）")
    if new_secrets_data:
        _write_json(new_secrets, new_secrets_data)
        print(f"[迁移] 凭据 {sorted(new_secrets_data)} → eabot_config/secrets.json")
    else:
        print("[迁移] 无凭据字段，eabot_config/secrets.json 未生成（可选）")

    # 摘要
    moved = [k for k in SECRET_KEYS if k in raw]
    if moved:
        print(f"[迁移] 注意：以下凭据字段已从 config.json 移入 secrets.json: {moved}")
    print(f"[迁移] ✅ 完成。验证：python -c \"import sys; sys.path.insert(0, '.'); "
          f"from eabot.config import ConfigLoader; "
          f"cfg = ConfigLoader('.').load(); print('OK', cfg['group_id'])\"")
    print("[迁移] 回滚：把 *.bak.<ts> 还原为原文件名并删除 eabot_config/ 目录即可")
    return 0


if __name__ == "__main__":
    raise SystemExit(migrate(force="--force" in sys.argv))

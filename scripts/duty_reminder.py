# -*- coding: utf-8 -*-
"""值班提醒：每天 09:00 往值班群发当日值班同学。

独立进程，不依赖 earobot.py；只依赖 WeLinkBot.exe（WS 桥接）。
（阶段四 4.5 重写，设计第八章 B2：原版 import bot + welink-cli 双缺陷修复）

用法：
  python duty_reminder.py              # 发送当日值班
  python duty_reminder.py --dry-run    # 只打印不发送

定时注册（Windows 计划任务，每天 09:00）：
  schtasks /Create /TN "ServiceManagerBot_DutyReminder" /TR "python D:\\h00914276\\个人项目\\ServiceManagerBot\\scripts\\duty_reminder.py" /SC DAILY /ST 09:00

值班表：duty.json（config data_files.duty 指向）。
发送通道：WS 直连 WeLinkBot.exe（bot 进程挂了也能发）。
"""
import sys
from datetime import datetime
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE_DIR))

from eabot.config import ConfigLoader, ConfigError  # noqa: E402
from eabot.duty import get_oncall_name  # noqa: E402
from eabot.ws_sender import send_text_via_ws  # noqa: E402


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def build_message(bot_display_name: str) -> str:
    who = get_oncall_name(base_dir=BASE_DIR) or "（今日无排班）"
    return f"🤖【{bot_display_name}】今天的值班同学是：{who}"


def main() -> int:
    try:
        cfg = ConfigLoader(BASE_DIR).load()
    except ConfigError as e:
        print(f"[{now()}] 配置错误: {e}")
        print(f"修复：python {BASE_DIR / 'scripts' / 'migrate_config.py'}")
        return 2

    if not cfg.get("duty_reminder_enabled", False):
        print(f"[{now()}] duty_reminder.enabled=false，跳过")
        return 0

    self_sender = cfg.get("self_sender", "") or "p_ServiceManager"
    bot_name = (cfg.get("bot_display_name")
                or (self_sender[2:] if self_sender.startswith("p_") else self_sender)
                or "服务经理智能团队")
    msg = build_message(bot_name)
    print(f"[{now()}] 消息: {msg}")

    if "--dry-run" in sys.argv:
        print("[dry-run] 不发送")
        return 0

    ok = send_text_via_ws(
        cfg.get("ws_url", "ws://127.0.0.1:4080"),
        cfg.get("ws_secret", ""),
        cfg.get("duty_reminder_group_id", ""),
        msg)
    if not ok:
        print(f"[{now()}] 发送失败：WeLinkBot.exe 未运行或 WS 未认证"
              f"（ws_url={cfg.get('ws_url')}，目标群={cfg.get('duty_reminder_group_id')}）")
        print(r"请先启动 WeLinkBot.exe（D:\00_MyProgramFiles\WeLinkBot\WeLinkBot_3.0.4.0.exe）")
        return 1
    print(f"[{now()}] 发送成功 → {cfg.get('duty_reminder_group_id')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

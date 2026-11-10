"""
EA 值班提醒脚本：每天 9 点往指定群发送当日值班同学。

用法：
  python duty_reminder.py              # 单次运行（发当天值班同学）
  python duty_reminder.py --dry-run    # 只打印消息不发送

定时注册（Windows 计划任务，每天 09:00）：
  schtasks /Create /TN "EA_DutyReminder" /TR "python D:\\00_MyProgramFiles\\EAbot-feature-intent-routing\\duty_reminder.py" /SC DAILY /ST 09:00

复用 earobot.py 的 duty.json 排班表与 welink-cli 发送封装。
"""

import subprocess
import sys
from datetime import datetime
from pathlib import Path

BASE_DIR = Path(__file__).parent
sys.path.insert(0, str(BASE_DIR))

import bot  # noqa: E402  复用 get_oncall_name / run_cmd / now

REMIND_GROUP_ID = "939616758069777553"  # 值班提醒目标群


def build_message() -> str:
    """构造当日值班提醒消息文本。"""
    name = bot.get_oncall_name()
    if name:
        return f"【WeITSMbot】:今天的值班同学是：{name}"
    return "【WeITSMbot】:今天的值班同学是：（今日无排班）"


def main() -> int:
    dry_run = "--dry-run" in sys.argv
    msg = build_message()
    print(f"[{bot.now()}] 消息: {msg}")

    if dry_run:
        print("[dry-run] 不发送")
        return 0

    # 值班提醒用 welink-cli 发送（后台可运行，无需前台激活窗口）
    cmd = [
        "welink-cli", "im", "send-to-group",
        "--group-id", REMIND_GROUP_ID,
        "--text", msg,
    ]
    proc = subprocess.run(cmd, capture_output=True, encoding="utf-8", errors="ignore", timeout=30)
    ok = proc.returncode == 0
    if not ok:
        print(f"[{bot.now()}] welink-cli 发送失败: {proc.stdout[-200:]} {proc.stderr[-200:]}")
    print(f"[{bot.now()}] 发送{'成功' if ok else '失败'}")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())

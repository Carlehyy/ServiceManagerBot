"""发送通道抽象：调度器用统一接口发消息，不关心底层是分身还是个人账号。

两条通道能力差异明显：
  - GatewaySender  数字分身，必须 bot 在线（网关同 appid 只能有一个连接），
                   支持引用 / @人，但发不了图片和文件；且不能主动发起会话，
                   目标必须先给 bot 发过消息，否则发送返回 False
  - CliSender      个人账号，调 welink-cli，独立于 bot 进程，能发图片和文件，
                   但没有引用 / @，且显示的是操作者本人而非分身

任务表里用 send_via 显式声明走哪条，避免隐式行为。
"""

import subprocess
import time
from abc import ABC, abstractmethod
from pathlib import Path


def now() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


class Sender(ABC):
    """发送通道基类。receiver 为 {"type": "group"|"private", "id": "<群ID或工号>"}。"""

    name = "base"

    @abstractmethod
    async def send_text(self, text: str, receiver: dict) -> bool:
        """发送纯文本。成功返回 True。"""


class GatewaySender(Sender):
    """走数字分身网关。需要 bot 实例（已 register_ok）。"""

    name = "gateway"

    def __init__(self, bot):
        self.bot = bot

    async def send_text(self, text: str, receiver: dict) -> bool:
        target = (receiver or {}).get("id", "")
        if not target:
            print(f"[{now()}] [调度] GatewaySender 缺少 receiver.id，跳过")
            return False
        if self.bot is None or getattr(self.bot, "gateway", None) is None:
            print(f"[{now()}] [调度] GatewaySender 不可用（bot 未以网关模式运行），跳过")
            return False
        # 复用 bot 自身通道：带超长分片，走网关 tool_event 帧
        try:
            ok = await self.bot.send_group_message(text, target)
        except Exception as e:
            print(f"[{now()}] [调度] 网关发送异常: {e}")
            return False
        print(f"[{now()}] [调度] 网关发送 {receiver.get('type')}={target} "
              f"{'成功' if ok else '失败'}")
        return ok


class CliSender(Sender):
    """走 welink-cli（个人账号）。不依赖 bot 进程。"""

    name = "welink-cli"

    def __init__(self, cli: str = "welink-cli", cwd: str | Path | None = None):
        self.cli = cli
        self.cwd = str(cwd) if cwd else None

    async def send_text(self, text: str, receiver: dict) -> bool:
        rtype = (receiver or {}).get("type", "group")
        target = (receiver or {}).get("id", "")
        if not target:
            print(f"[{now()}] [调度] CliSender 缺少 receiver.id，跳过")
            return False
        sub = "send-to-user" if rtype == "private" else "send-to-group"
        flag = "--receiver" if rtype == "private" else "--group-id"
        cmd = [self.cli, "im", sub, flag, target, "--text", text]
        # welink-cli 是同步子进程，放到线程里避免阻塞事件循环
        import asyncio
        def _run() -> subprocess.CompletedProcess:
            return subprocess.run(cmd, capture_output=True, encoding="utf-8",
                                  errors="ignore", timeout=60, cwd=self.cwd)
        try:
            proc = await asyncio.to_thread(_run)
        except Exception as e:
            print(f"[{now()}] [调度] welink-cli 发送异常: {e}")
            return False
        ok = proc.returncode == 0
        if not ok:
            print(f"[{now()}] [调度] welink-cli 发送失败(exit={proc.returncode}): "
                  f"{(proc.stdout or '')[-200:]} {(proc.stderr or '')[-200:]}")
        else:
            print(f"[{now()}] [调度] welink-cli 发送 {rtype}={target} 成功")
        return ok


class BotSender(Sender):
    """走 bot 自身的 WS 连接（本地模式默认通道）。

    与群里答疑共用同一条通路和分身身份，自带超长消息分片，
    效果与 bot 直接发消息完全一致。
    """

    name = "bot"

    def __init__(self, bot):
        self.bot = bot

    async def send_text(self, text: str, receiver: dict) -> bool:
        target = (receiver or {}).get("id", "")
        if not target:
            print(f"[{now()}] [调度] BotSender 缺少 receiver.id，跳过")
            return False
        if self.bot is None:
            print(f"[{now()}] [调度] BotSender 不可用（bot 未启动），跳过")
            return False
        try:
            return await self.bot.send_group_message(text, target)
        except Exception as e:
            print(f"[{now()}] [调度] BotSender 发送异常: {e}")
            return False


def build_sender(kind: str, bot=None, cwd=None) -> Sender:
    """按任务表里的 send_via 构造发送通道。

    welink-cli 已禁用：它的个人账号凭证会失效（实测
    "Credential signature verification failed"），任务照跑但消息发不出去。
    统一走 bot / gateway 两条 bot 自身的通道。
    """
    k = (kind or "gateway").strip().lower()
    if k in ("welink-cli", "cli", "personal", "个人"):
        print(f"[{now()}] [调度] send_via={kind} 已禁用，改用 bot 通道")
        return BotSender(bot)
    if k in ("gateway", "avatar", "分身"):
        return GatewaySender(bot)
    if k in ("bot", "ws", "local"):
        return BotSender(bot)
    raise ValueError(f"未知的 send_via: {kind!r}（可选 gateway / bot；welink-cli 已禁用）")
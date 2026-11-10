# -*- coding: utf-8 -*-
"""WS 直连 WeLinkBot 发消息（设计 8.3 / 阶段四 4.5）。

duty_reminder.py 的发送通道：不依赖 bot 进程（bot 挂了也能发，保住
tasks.json 记录的原设计约束），只依赖 WeLinkBot.exe 的 WS 4080 桥接。
同步封装（asyncio.run 内建事件循环），供计划任务等非 async 场景调用。
"""
from __future__ import annotations

import asyncio
import json

__all__ = ["send_text_via_ws"]


async def _send(ws_url: str, secret: str, account: str, text: str,
                recv_timeout: float = 5.0) -> bool:
    import websockets  # 延迟导入：仅此模块需要
    async with websockets.connect(ws_url, open_timeout=5) as ws:
        await ws.send(json.dumps({"type": "auth", "secret": secret}))
        # 等 auth 响应（type == "auth"）
        resp = json.loads(await asyncio.wait_for(ws.recv(), timeout=recv_timeout))
        if resp.get("type") != "auth":
            return False
        await ws.send(json.dumps({
            "type": "action", "action": "im_send_text_message_to_single",
            "params": {"account": account, "text": text}}, ensure_ascii=False))
        return True


async def _send_with_timeout(ws_url, secret, account, text, timeout):
    return await asyncio.wait_for(
        _send(ws_url, secret, account, text), timeout=timeout)


def send_text_via_ws(ws_url: str, secret: str, account: str, text: str,
                     timeout: float = 10.0) -> bool:
    """同步封装：连接 → auth → 发 im_send_text_message_to_single → 关闭。

    返回 False 的场景：WeLinkBot 未运行（连接失败）/ auth 失败 / 超时。
    异常不抛出（打印后返回 False），调用方按退出码报告。
    """
    try:
        return asyncio.run(
            _send_with_timeout(ws_url, secret, account, text, timeout))
    except Exception as e:
        print(f"WS 发送异常: {type(e).__name__}: {e}")
        return False

# -*- coding: utf-8 -*-
"""HTTP 回调服务域（T16-E3：自 earobot.py 迁移，路径与报文契约不变）。

涵盖：/send（codeagent 经 curl POST 发 WeLink 消息）、/review（后台
CodeAgent 会话触发 MR 检视的管理注入入口）、start_callback_server 装配。

依赖经 init 注入（earobot import 时装配）；admin_acct/live 为闭包——
调用时读 earobot 热加载快照。
"""
import asyncio
import json
import re
import time
from datetime import datetime

try:
    from aiohttp import web
except ImportError:
    web = None

from eabot.validators import valid_account
from eabot.mr_review.resume import _review_inject_allow
from eabot.state import STATE_LOCK

_CALLBACK_PORT = 4081
_ADMIN_ACCT = None          # 闭包：调用时读 earobot._admin_acct()
_LIVE = None                # 闭包：调用时读 earobot._live（测试可 patch）
_ACCOUNT_PATTERNS = None

# /review 注入频控状态（进程级；重启即清零，无持久化必要）
_REVIEW_INJECT_WINDOW: list = []


def init(*, callback_port, admin_acct, live, account_patterns) -> None:
    """装配点：earobot import 时注入依赖（闭包调用时解析）。"""
    global _CALLBACK_PORT, _ADMIN_ACCT, _LIVE, _ACCOUNT_PATTERNS
    _CALLBACK_PORT = callback_port
    _ADMIN_ACCT = admin_acct
    _LIVE = live
    _ACCOUNT_PATTERNS = account_patterns


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


async def handle_callback_send(request):
    """HTTP 回调：codeagent 通过 curl POST 发消息给指定人。

    account 必须传完整 WeLink 账号（拼音首字母+工号，如 l30026134），
    不能传纯工号。WS im_send_text_message_to_single 的 account 参数需要
    WeLink 账号格式，传纯工号会导致消息退回 bot 自己。
    """
    try:
        # 兼容非 UTF-8 请求体：Windows curl 可能发 GBK；也容忍单引号包裹的伪 JSON
        raw = await request.read()
        body = raw.decode("utf-8", errors="replace")
        if "\ufffd" in body:
            body = raw.decode("gbk", errors="replace")
        body = body.strip()
        # Windows cmd 里 curl -d 单引号不会剥离，body 可能是 '{"account":...}' 带首尾单引号
        if body[:1] in ("'", "\"") and body[-1:] == body[:1]:
            body = body[1:-1]
        try:
            data = json.loads(body)
        except json.JSONDecodeError:
            data = None
        if not isinstance(data, dict):
            # 宽松回退：尝试从文本里抠 account=... 和 text=...
            m_acct = re.search(r"account[\"']?\s*[:=]\s*[\"']?([^\s\"',}]+)", body)
            m_text = re.search(r"text[\"']?\s*[:=]\s*[\"']?([^\"']+?)[\"']?\s*[}\n]?$", body, re.DOTALL)
            account = m_acct.group(1).strip() if m_acct else ""
            text = m_text.group(1).strip() if m_text else ""
        else:
            account = (data.get("account") or "").strip()
            text = (data.get("text") or "").strip()
        if not account or not text:
            return web.json_response({"ok": False, "error": "account and text required, got body: " + body[:200]}, status=400)
        # 账号格式校验：拦截明显无效的 account，避免消息退回 bot 自己还误报成功
        # （阶段三 3.1：正则单一来源 eabot/validators.py，读 config account_patterns）
        if not valid_account(account, _ACCOUNT_PATTERNS):
            print(f"[{now()}] [回调] 账号格式无效被拒: {account!r}")
            return web.json_response({
                "ok": False,
                "error": f"invalid account format: {account!r}。有效格式：拼音首字母+8位数字(如 l30026134) 或 拼音首字母+wx+数字(如 twx1159283)"
            }, status=400)
        bot = request.app["bot"]
        await bot.send_group_message(text, account)
        print(f"[{now()}] [回调] 已发送给 {account}: {text[:60]}")
        return web.json_response({"ok": True})
    except Exception as e:
        print(f"[{now()}] [回调] 发送失败: {e}")
        return web.json_response({"ok": False, "error": str(e)}, status=500)


async def handle_callback_review(request):
    """三十四章：HTTP 注入入口——后台 CodeAgent 会话触发 MR 检视。

    POST /review
      {"url": "...merge_requests/1400",        # 与 mrId 二选一
       "mrId": "1400",                          # 仅编号时按 state/chat 记录定位
       "sender": "l30026134",                   # 可选，默认管理员
       "groupId": "812115498060886761",         # 可选，缺省私聊形态（groupId="0"）
       "text": "补检 1400"}                     # 可选；缺省按 url/mrId 合成

    处理：管理员校验 → 频控（5/min）→ 合成 parsed（与 WS 消息同构）
    → create_task(_safe_handle(parsed))——与真实消息完全同一条链路。
    """
    try:
        bot = request.app["bot"]
        body = await request.text()
        try:
            data = json.loads(body or "{}")
        except json.JSONDecodeError:
            return web.json_response({"ok": False, "error": "invalid json"},
                                     status=400)
        sender = str(data.get("sender") or _ADMIN_ACCT()).strip()
        admins = {str(x).strip().lower()
                  for x in ([_ADMIN_ACCT()]
                            + list(_LIVE("mr_progress_allowed", ()) or []))
                  if str(x).strip()}
        if sender.lower() not in admins:
            print(f"[{now()}] [注入] 非管理员被拒: {sender!r}")
            return web.json_response({"ok": False, "error": "forbidden"},
                                     status=403)
        global _REVIEW_INJECT_WINDOW
        with STATE_LOCK:
            allowed, _REVIEW_INJECT_WINDOW = _review_inject_allow(
                time.time(), _REVIEW_INJECT_WINDOW,
                int(_LIVE("mr_review_inject_max_per_min", 5)))
        if not allowed:
            return web.json_response(
                {"ok": False, "error": "rate limited (5/min)"}, status=429)
        url = str(data.get("url") or "").strip()
        mr_id = str(data.get("mrId") or "").strip()
        text = str(data.get("text") or "").strip()
        if not text:
            if url:
                text = url
            elif mr_id:
                text = f"补检 {mr_id}"
            else:
                return web.json_response(
                    {"ok": False, "error": "url or mrId or text required"},
                    status=400)
        gid = str(data.get("groupId") or "").strip() or "0"
        # 字段名与 WS 消息解析产物同构（handle_message 读 parsed["text"]）
        parsed = {
            "groupId": gid, "sender": sender, "senderName": sender,
            "msgId": f"inject-{int(time.time() * 1000)}",
            "text": text, "inject": True,
        }
        print(f"[{now()}] [注入] sender={sender} gid={gid} text={text[:80]}")
        asyncio.create_task(bot._safe_handle(parsed))
        return web.json_response({
            "ok": True, "mode": "queued",
            "note": "已按真实消息流程受理，结果见群/私信回执"})
    except Exception as e:
        print(f"[{now()}] [注入] 处理异常: {type(e).__name__}: {e}")
        return web.json_response({"ok": False, "error": str(e)}, status=500)


async def start_callback_server(bot):
    """启动 HTTP 回调服务，让 codeagent 能通过 curl 发消息。"""
    if web is None:
        print(f"[{now()}] [回调] aiohttp 未安装，跳过 HTTP 回调服务")
        return None
    app = web.Application()
    app["bot"] = bot
    app.router.add_post("/send", handle_callback_send)
    # 三十四章：管理注入入口（贴 URL / 补检+编号 → 合成消息走真实链路）
    app.router.add_post("/review", handle_callback_review)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", _CALLBACK_PORT)
    await site.start()
    print(f"[{now()}] [回调] HTTP 服务监听 http://127.0.0.1:{_CALLBACK_PORT}/send")
    return runner

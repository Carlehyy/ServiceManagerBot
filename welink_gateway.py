"""
WeLink 云端网关直连传输层（思路对齐蒜鸟 poll_bot.py 的 WeLinkBridge）

与 local 模式（WeLinkBot.exe 本地桥 ws://127.0.0.1:4080）相对的另一种接入方式：
  - 用数字分身 appid/secret 做 HMAC-SHA256 签名，编码进 WebSocket 子协议
  - 直连 api.inner.welink.huawei.com/appstore-gateway/ws/agent
  - register 带 force:true，同 appid 多连接时踢掉旧的
  - 收 action: create_session / chat / status_query
  - 发 tool_event 流式帧 + tool_done，网关侧渲染成 assistant 回复

只负责传输层：把网关帧归一化成 earobot.py 认识的 parsed dict，
出站只提供 send_text（发文本）和 download（按 um_begin 直链下载）。

与 local 模式（WeLinkBot.exe 公共账号）相比的能力边界：
  有：本机部署（无需桌面端/扫码登录）、卡片渲染消息、Markdown 排版。
  没有：主动私发消息 —— 必须先有人给 bot 发过消息建立会话，
        businessPush 只对已存在的会话兜底，不是随意私发的入口；
        也没有出站图片/文件能力（tool_event 帧只传文本）。
"""

import asyncio
import base64
import hashlib
import hmac
import json
import re
import time
import uuid
from pathlib import Path

import websockets

DEFAULT_GATEWAY_URL = "ws://api.inner.welink.huawei.com/appstore-gateway/ws/agent"
REGISTER_TIMEOUT = 10
HEARTBEAT_INTERVAL = 30


def now() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


class DuplicateConnection(Exception):
    """register 被拒：同一 appid 已有连接，稍后重试即可。"""


def make_auth_subprotocol(appid: str, secret: str) -> str:
    """把 {ak, ts, nonce, sign} 编码进 Sec-WebSocket-Protocol。

    凭证在 HTTP Upgrade 阶段校验，非法连接建不起来。
    """
    ts = str(int(time.time()))
    nonce = str(uuid.uuid4())
    sign = hmac.new(secret.encode("utf-8"),
                    f"{appid}{ts}{nonce}".encode("utf-8"),
                    hashlib.sha256).digest()
    creds = json.dumps({"ak": appid, "ts": ts, "nonce": nonce,
                        "sign": base64.b64encode(sign).decode("utf-8")})
    b64 = base64.b64encode(creds.encode("utf-8")).decode("utf-8")
    b64 = b64.replace("+", "-").replace("/", "_").rstrip("=")
    return f"auth.{b64}"


def _make_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:16]}"


def build_tool_events(tool_session_id: str, text: str,
                      business_push: dict | None = None) -> list[dict]:
    """构造一次完整的 assistant 流式输出帧序列（网关按这些帧渲染消息）。

    正文在 message.part.delta 里，其余帧维持 busy/idle 状态机。
    business_push 非空 = 主动推送，网关按 businessId 投递到用户 IM 单聊。
    """
    msg_id = _make_id("msg")
    p_start = _make_id("prt")
    p_text = _make_id("prt")
    p_finish = _make_id("prt")
    ts = int(time.time() * 1000)

    def ev(etype: str, props: dict) -> dict:
        frame = {"type": "tool_event", "toolSessionId": tool_session_id,
                 "event": {"type": etype, "properties": props}}
        if business_push:
            frame["businessPush"] = business_push
        return frame

    return [
        ev("session.status", {"sessionID": tool_session_id,
                              "status": {"type": "busy"}}),
        ev("message.updated",
           {"info": {"id": msg_id, "sessionID": tool_session_id,
                     "role": "assistant", "time": {"created": ts}}}),
        ev("message.part.updated",
           {"part": {"id": p_start, "sessionID": tool_session_id,
                     "messageID": msg_id, "type": "step-start"}}),
        ev("message.part.updated",
           {"part": {"id": p_text, "sessionID": tool_session_id,
                     "messageID": msg_id, "type": "text", "text": ""}}),
        ev("message.part.delta",
           {"sessionID": tool_session_id, "messageID": msg_id,
            "partID": p_text, "field": "text", "delta": text}),
        ev("message.part.updated",
           {"part": {"id": p_text, "sessionID": tool_session_id,
                     "messageID": msg_id, "type": "text", "text": text}}),
        ev("message.part.updated",
           {"part": {"id": p_finish, "sessionID": tool_session_id,
                     "messageID": msg_id, "type": "step-finish",
                     "reason": "stop"}}),
        ev("message.updated",
           {"info": {"id": msg_id, "sessionID": tool_session_id,
                     "role": "assistant", "time": {"created": ts}}}),
        ev("session.status", {"sessionID": tool_session_id,
                              "status": {"type": "idle"}}),
    ]


def build_cloud_tool_events(tool_session_id: str, text: str,
                            business_push: dict | None = None,
                            quote_message_id: str = "",
                            at_list: list[str] | None = None) -> list[dict]:
    """cloud 协议的一次完整 assistant 输出（带引用 / @人 时必须走这条）。

    opencode 风格事件（message.part.*）没有 extParameters 字段，
    引用与 @ 只定义在 cloud 协议的 text.done 上，因此整段改用 cloud 帧，
    避免两种协议混发导致前端重复渲染。
    """
    msg_id = _make_id("msg")
    p_text = _make_id("prt")

    biz: dict = {}
    if quote_message_id:
        biz["quoteMessageId"] = quote_message_id
    if at_list:
        biz["atList"] = list(at_list)

    def ev(etype: str, props: dict) -> dict:
        frame = {"type": "tool_event", "toolSessionId": tool_session_id,
                 "event": {"protocol": "cloud", "type": etype,
                           "properties": props}}
        if business_push:
            frame["businessPush"] = business_push
        return frame

    text_props: dict = {"messageId": msg_id, "partId": p_text, "content": text}
    if biz:
        # 对齐《拓展字段业务功能梳理》：上行 text.done 的 extParameters.businessExtParam
        text_props["extParameters"] = {"businessExtParam": biz}

    return [
        ev("session.status", {"sessionStatus": "busy"}),
        ev("step.start", {"messageId": msg_id}),
        ev("text.done", text_props),
        ev("step.done", {"messageId": msg_id, "reason": "stop"}),
        ev("session.status", {"sessionStatus": "idle"}),
    ]


def _date_header(dt=None) -> str:
    """RFC1123 格式的 GMT 时间串（云盘外链签名用）。"""
    dt = dt or time.gmtime()
    days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
    months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
              "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    return (f"{days[dt.tm_wday]}, {dt.tm_mday:02d} {months[dt.tm_mon - 1]} "
            f"{dt.tm_year} {dt.tm_hour:02d}:{dt.tm_min:02d}:{dt.tm_sec:02d} GMT")


def link_signature(extraction_code: str, date_string: str) -> str:
    """云盘外链签名：base64(sha256hex('提取码_sep_日期')).

    对齐 packages/gateway/src/adapters/welink/utils/fileDownloader.ts:110-114，
    注意是 hex 串再做 base64，不是原始摘要。
    """
    string_to_sign = f"{extraction_code}_sep_{date_string}"
    sha256_hex = hashlib.sha256(string_to_sign.encode("utf-8")).hexdigest()
    return base64.b64encode(sha256_hex.encode("utf-8")).decode("utf-8")


def link_auth(url: str, extraction_code: str = "") -> tuple[str, str]:
    """构造云盘外链下载的 Authorization / Date 头，返回 (authorization, date)。

    Authorization = "link,<linkCode>" 或 "link,<linkCode>,<signature>"。
    linkCode 取 URL 最后一段（fileDownloader.ts:138-145）。
    """
    link_code = url.rstrip("/").rsplit("/", 1)[-1]
    date_string = _date_header()
    if extraction_code:
        sig = link_signature(extraction_code, date_string)
        return f"link,{link_code},{sig}", date_string
    return f"link,{link_code}", date_string


def _html_unescape(s: str) -> str:
    return (s.replace("&#x27;", "'").replace("&#39;", "'")
             .replace("&apos;", "'").replace("&quot;", '"')
             .replace("&#x2f;", "/").replace("&#x2F;", "/")
             .replace("&lt;", "<").replace("&gt;", ">")
             .replace("&amp;", "&"))


def _extract_quote_card(text: str) -> tuple[str, str]:
    """解析 WeLink 引用回复卡片，返回 (用户实际输入, 被引用内容)。

    卡片格式：{"cardContext":{"preMsg":{"content":...},"replyMsg":{"content":...}},"cardType":65}
    解析不了原样返回。
    """
    if not (text.startswith('{"cardContext') or text.startswith('{"cardType')):
        return text, ""
    try:
        card = json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return text, ""
    ctx = card.get("cardContext", {}) or {}
    reply = ctx.get("replyMsg", {}) or {}
    pre = ctx.get("preMsg", {}) or {}
    real = reply.get("content", "") or reply.get("PcContent", "")
    quoted = pre.get("content", "") or pre.get("PcContent", "")
    if not real:
        return text, ""
    return _html_unescape(re.sub(r"<[^>]+>", "", real)).strip(), \
        _html_unescape(re.sub(r"<[^>]+>", "", quoted)).strip()


class GatewayClient:
    """直连 WeLink 云端网关的传输客户端（asyncio）。

    on_message(parsed) 收到归一化后的消息：{sender, groupId, text, msgId, quoted_content}
    """

    def __init__(self, appid: str, secret: str, url: str = DEFAULT_GATEWAY_URL,
                 channel: str = "", on_message=None, force: bool = True):
        self.appid = appid
        self.secret = secret
        self.url = url or DEFAULT_GATEWAY_URL
        self.channel = channel
        self.on_message = on_message
        self.force = force
        self.ws = None
        self.running = False
        self.assistant_account = ""
        # 网关会话映射：businessSessionId → welinkSessionId
        self.conv_to_welink: dict[str, str] = {}
        # 回包上下文：chat_key → (toolSessionId, welinkSessionId)
        self.reply_ctx: dict[str, tuple[str, str]] = {}
        self.last_ctx: tuple[str, str] = ("", "")

    # ── 连接生命周期 ──────────────────────────────────────────

    async def run(self):
        """常驻：建连 → 注册 → 收帧；断开后退避重连。"""
        self.running = True
        backoff = 2
        while self.running:
            try:
                await self._connect_once()
                backoff = 2
            except DuplicateConnection:
                print(f"[{now()}] [网关] duplicate_connection，2 秒后重试")
                await asyncio.sleep(2)
                continue
            except Exception as e:
                print(f"[{now()}] [网关] 连接异常: {e}")
            if self.running:
                print(f"[{now()}] [网关] {backoff} 秒后重连...")
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 30)

    async def _connect_once(self):
        sub = make_auth_subprotocol(self.appid, self.secret)
        async with websockets.connect(self.url, subprotocols=[sub],
                                      ping_interval=HEARTBEAT_INTERVAL,
                                      ping_timeout=10) as ws:
            self.ws = ws
            print(f"[{now()}] [网关] 已连接 {self.url}，发送 register...")
            await ws.send(json.dumps({
                "type": "register",
                "deviceName": "ea-bot",
                "os": "win32",
                "toolType": self.channel,
                "toolVersion": "1.0",
                "force": bool(self.force),
            }))
            raw = await asyncio.wait_for(ws.recv(), timeout=REGISTER_TIMEOUT)
            try:
                resp = json.loads(raw)
            except (json.JSONDecodeError, TypeError):
                resp = {}
            if resp.get("type") != "register_ok":
                reason = resp.get("reason", "")
                if reason == "duplicate_connection":
                    raise DuplicateConnection()
                raise ConnectionError(f"register 失败: {resp}")
            print(f"[{now()}] [网关] register_ok，开始监听")

            hb = asyncio.create_task(self._heartbeat_loop())
            try:
                async for raw in ws:
                    if not self.running:
                        break
                    print(f"[{now()}] [网关收到] {raw[:800]}")
                    try:
                        msg = json.loads(raw)
                    except (json.JSONDecodeError, TypeError):
                        continue
                    await self._handle(msg)
            finally:
                hb.cancel()
                self.ws = None

    async def _heartbeat_loop(self):
        while self.running and self.ws is not None:
            await asyncio.sleep(HEARTBEAT_INTERVAL)
            try:
                await self.ws.send(json.dumps({
                    "type": "heartbeat",
                    "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S.000Z",
                                               time.gmtime()),
                }))
            except Exception as e:
                print(f"[{now()}] [网关] 心跳发送失败: {e}")
                return

    def stop(self):
        self.running = False
        ws = self.ws
        if ws is not None:
            asyncio.ensure_future(ws.close())

    # ── 入站帧处理 ────────────────────────────────────────────

    async def _handle(self, msg: dict):
        action = msg.get("action", "")
        payload = msg.get("payload", {}) or {}

        if action == "create_session":
            welink_sid = msg.get("welinkSessionId", "")
            assistant = msg.get("assistantAccount", "") or payload.get("assistantAccount", "")
            if assistant:
                self.assistant_account = assistant
            pext = (payload.get("extParameters", {}) or {}).get("platformExtParam", {}) or {}
            conv_id = pext.get("businessSessionId", payload.get("title", ""))
            if conv_id:
                self.conv_to_welink[conv_id] = welink_sid
            tool_sid = f"ses_{uuid.uuid4().hex[:24]}"
            if self.ws is not None:
                await self.ws.send(json.dumps({
                    "type": "session_created",
                    "welinkSessionId": welink_sid,
                    "toolSessionId": tool_sid,
                }))

        elif action == "chat":
            tool_sid = payload.get("toolSessionId", "")
            text = payload.get("text", "") or ""
            sender = payload.get("sendUserAccount", "") or ""
            assistant = msg.get("assistantAccount", "") or payload.get("assistantAccount", "")
            if assistant:
                self.assistant_account = assistant
            ext = payload.get("extParameters", {}) or {}
            pext = ext.get("platformExtParam", {}) or {}
            bext = ext.get("businessExtParam", {}) or {}
            session_type = pext.get("businessSessionType", "")
            biz_sid = pext.get("businessSessionId", "")
            group_id = bext.get("imGroupId", "") or pext.get("imGroupId", "")
            welink_sid = self.conv_to_welink.get(biz_sid, "")
            is_group = session_type == "group" or (not session_type and bool(group_id))
            # 群 ID 缺失时用 businessSessionId 兜底，否则下游会误判成私聊
            if is_group and not group_id:
                group_id = biz_sid
            chat_key = f"g:{group_id}" if is_group else f"p:{sender}"
            self.reply_ctx[chat_key] = (tool_sid, welink_sid)
            self.last_ctx = (tool_sid, welink_sid)

            # 过滤数字分身自己的消息，避免自激循环
            if sender and self.assistant_account and sender == self.assistant_account:
                return

            real_text, quoted = _extract_quote_card(text)
            # 引用回复要回填 businessMessageId（businessExtParam 里，im 域用户消息 id）
            msg_id = (bext.get("businessMessageId", "")
                      or payload.get("messageId", "") or "")
            parsed = {
                "sender": sender,
                "groupId": group_id if is_group else "",
                "text": real_text,
                "msgId": msg_id,
                "quoted_content": quoted,
            }
            if self.on_message:
                self.on_message(parsed)

        elif action == "status_query":
            if self.ws is not None:
                await self.ws.send(json.dumps({
                    "type": "status_response",
                    "opencodeOnline": True,
                }))

    # ── 出站 ──────────────────────────────────────────────────

    @staticmethod
    def _looks_like_account(receiver: str) -> bool:
        """个人账号：拼音首字母+8位数字 / 拼音首字母+wx+数字；10 位以上纯数字视为群 ID。"""
        return bool(re.match(r"^[a-zA-Z](?:wx\d+|\d{8})$", receiver)
                    or re.match(r"^\d{10,}$", receiver))

    @staticmethod
    def _build_business_push(receiver: str) -> dict:
        """主动推送路由：gateway 按 businessId（工号）投递到用户 IM 单聊。

        对齐 bridge-adapt.ts:144-151 的 buildBusinessPush。
        """
        return {"businessSessionDomain": "im",
                "businessType": "direct",
                "businessId": receiver}

    async def send_text(self, text: str, receiver: str = "",
                        quote_message_id: str = "",
                        at_list: list[str] | None = None) -> bool:
        """发一条文本回复（按 tool_event 流式帧推送）。

        receiver 是群 ID 或账号。两种情况：
        1. 该会话有过 chat → 用 reply_ctx 里真实的 toolSessionId / welinkSessionId；
        2. 没说过话（主动推送、定时汇报）→ 用占位 toolSessionId + businessPush 让网关按工号投递。

        quote_message_id / at_list 非空时走 cloud 协议帧（opencode 风格无对应字段）。
        """
        if self.ws is None:
            print(f"[{now()}] [网关] 未连接，无法发送")
            return False
        ctx = self.reply_ctx.get(f"g:{receiver}") or self.reply_ctx.get(f"p:{receiver}")
        business_push = None
        if ctx:
            tool_sid, welink_sid = ctx
        elif receiver and self._looks_like_account(receiver):
            # 主动推送：占位 toolSessionId，由 businessPush 决定投递目标
            tool_sid = f"ses_{uuid.uuid4().hex[:24]}"
            welink_sid = ""
            business_push = self._build_business_push(receiver)
            print(f"[{now()}] [网关] 主动推送 -> businessId={receiver}")
        else:
            tool_sid, welink_sid = self.last_ctx
            if not tool_sid:
                print(f"[{now()}] [网关] 无可用 toolSessionId 且 receiver 非账号，无法发送")
                return False
        try:
            if quote_message_id or at_list:
                frames = build_cloud_tool_events(
                    tool_sid, text, business_push=business_push,
                    quote_message_id=quote_message_id, at_list=at_list)
            else:
                frames = build_tool_events(tool_sid, text,
                                           business_push=business_push)
            for event in frames:
                await self.ws.send(json.dumps(event, ensure_ascii=False))
                await asyncio.sleep(0.05)
            done = {"type": "tool_done", "toolSessionId": tool_sid}
            if welink_sid:
                done["welinkSessionId"] = welink_sid
            if business_push:
                done["businessPush"] = business_push
            await self.ws.send(json.dumps(done))
            return True
        except Exception as e:
            print(f"[{now()}] [网关] 发送失败: {e}")
            return False

    async def download(self, url: str, filename: str, dest_dir: Path,
                       extraction_code: str = "") -> str:
        """按 WeLink 文件消息里的外链下载到本地，返回路径；失败返回空串。

        clouddrive 外链需要 link 鉴权头（Authorization + Date），
        提取码来自 um_begin 的 dimensions 段（非纯数字那段）。
        """
        import aiohttp
        dest_dir.mkdir(parents=True, exist_ok=True)
        safe_name = "".join(c for c in filename if c.isalnum() or c in "._-") or "download.bin"
        dest = dest_dir / safe_name
        auth, date_str = link_auth(url, extraction_code)
        headers = {"Authorization": auth, "Date": date_str}
        print(f"[{now()}] [网关] 下载 {filename} auth=link,{url.rstrip('/').rsplit('/', 1)[-1]}"
              f"{',<sig>' if extraction_code else ''}")
        try:
            timeout = aiohttp.ClientTimeout(total=120)
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.get(url, headers=headers) as resp:
                    if resp.status != 200:
                        print(f"[{now()}] [网关] 下载失败 HTTP {resp.status}")
                        return ""
                    with open(dest, "wb") as f:
                        async for chunk in resp.content.iter_chunked(65536):
                            f.write(chunk)
            if dest.stat().st_size == 0:
                print(f"[{now()}] [网关] 下载内容为空: {filename}")
                return ""
            print(f"[{now()}] [网关] 文件下载完成: {dest} ({dest.stat().st_size}B)")
            return str(dest)
        except Exception as e:
            print(f"[{now()}] [网关] 文件下载失败: {e}")
            return ""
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
  有：本机部署（无需桌面端/扫码登录）、卡片渲染消息、Markdown 排版；
     收图/收文件与 local 一致（用户发的截图、日志包经 download() 拉取）；
     「收到」表情由网关在收到用户消息后自动回执，不需要 bot 发帧。

  没有：主动发消息 —— 必须先有人给 bot 发过消息建立会话；
        没有会话就不发，直接返回 False，不做任何兜底投递。

  ⚠ 注意区分入站与出站：收图片/文件是支持的，不支持的只是把图片/文件发出去
    （tool_event 帧只传文本）。两者不是一回事，别写混。

因此 send_text 只对“本次连接内确实来过消息”的会话生效。定时任务、监听
回群在进程重启后如果该会话还没重新说过话，会明确失败（调用方能看到 False），
而不是把消息投到一个猜出来的目标上。
"""

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import os
import re
import time
import urllib.parse
import uuid
from pathlib import Path

import websockets

DEFAULT_GATEWAY_URL = "ws://api.inner.welink.huawei.com/appstore-gateway/ws/agent"
REGISTER_TIMEOUT = 10
HEARTBEAT_INTERVAL = 30
# 同 appid 被占用时的重试间隔：固定且偏长，避免两个实例互踢成风暴
DUPLICATE_RETRY_SEC = 30
# 云盘外链只允许这些 host（前缀匹配子域），避免把授权头发给任意地址
DOWNLOAD_HOST_ALLOWLIST = ("clouddrive.huawei.com", "welink.huawei.com")
DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024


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


def build_tool_events(tool_session_id: str, text: str) -> list[dict]:
    """构造一次完整的 assistant 流式输出帧序列（网关按这些帧渲染消息）。

    正文在 message.part.delta 里，其余帧维持 busy/idle 状态机。
    只发到已存在的会话，不带任何主动推送路由（见模块 docstring）。
    """
    msg_id = _make_id("msg")
    p_start = _make_id("prt")
    p_text = _make_id("prt")
    p_finish = _make_id("prt")
    ts = int(time.time() * 1000)

    def ev(etype: str, props: dict) -> dict:
        return {"type": "tool_event", "toolSessionId": tool_session_id,
                "event": {"type": etype, "properties": props}}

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
        return {"type": "tool_event", "toolSessionId": tool_session_id,
                "event": {"protocol": "cloud", "type": etype,
                          "properties": props}}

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
    """RFC1123 格式的 GMT 时间串（云盘外链签名用）。

    time.struct_time.tm_wday 里 0 是周一，所以星期表必须从 Mon 开始 —— 之前从
    Sun 开始，导致签名日期整体错一天。
    """
    dt = dt or time.gmtime()
    days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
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
    linkCode 取 URL 路径最后一段（fileDownloader.ts:138-145）：
    必须从 path 里取并解码，直接切整段 URL 会把 ?query 和 %xx 一起带进签名。
    """
    path = urllib.parse.urlsplit(url).path
    link_code = urllib.parse.unquote(path.rstrip("/").rsplit("/", 1)[-1])
    date_string = _date_header()
    if extraction_code:
        sig = link_signature(extraction_code, date_string)
        return f"link,{link_code},{sig}", date_string
    return f"link,{link_code}", date_string


_WINDOWS_RESERVED = {
    "CON", "PRN", "AUX", "NUL",
    *[f"COM{i}" for i in range(1, 10)],
    *[f"LPT{i}" for i in range(1, 10)],
}


def _safe_filename(filename: str) -> str:
    """把消息里带来的文件名清洗成安全、可用的本地文件名。

    只删路径分隔符挡不住 Windows 保留设备名（CON/NUL/COM1…）、`.`/`..`
    和超长名字；这些都会让 open() 失败或落到意料之外的位置。
    """
    name = "".join(c for c in (filename or "") if c.isalnum() or c in "._-")
    name = name.strip(". ")
    if not name or name in (".", ".."):
        return "download.bin"
    stem = name.split(".", 1)[0].upper()
    if stem in _WINDOWS_RESERVED:
        name = "_" + name
    return name[:120]


def _is_private_host(host: str) -> bool:
    """IP 字面量落进私网/回环/链路本地（含云元数据 169.254.169.254）时拒绝。"""
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved


def _html_unescape(s: str) -> str:
    return (s.replace("&#x27;", "'").replace("&#39;", "'")
             .replace("&apos;", "'").replace("&quot;", '"')
             .replace("&#x2f;", "/").replace("&#x2F;", "/")
             .replace("&lt;", "<").replace("&gt;", ">")
             .replace("&amp;", "&"))


def _as_dict(value) -> dict:
    """安全取字典：网关帧里任何一层都可能是字符串/列表，非字典一律当空。"""
    return value if isinstance(value, dict) else {}


def _as_text(value) -> str:
    """安全取文本：非字符串一律当空，避免 str/list 走进 re.sub。"""
    return value if isinstance(value, str) else ""


def _extract_quote_card(text: str) -> tuple[str, str]:
    """解析 WeLink 引用回复卡片，返回 (用户实际输入, 被引用内容)。

    卡片格式：{"cardContext":{"preMsg":{"content":...},"replyMsg":{"content":...}},"cardType":65}
    解析不了原样返回。任何字段类型不对都当作解析失败，绝不抛异常——
    这个函数在收帧循环里，抛一次就会打断整条连接。
    """
    probe = text.lstrip()
    if not (probe.startswith('{"cardContext') or probe.startswith('{"cardType')):
        return text, ""
    try:
        card = json.loads(probe)
    except (json.JSONDecodeError, TypeError):
        return text, ""
    ctx = _as_dict(_as_dict(card).get("cardContext"))
    reply = _as_dict(ctx.get("replyMsg"))
    pre = _as_dict(ctx.get("preMsg"))
    real = _as_text(reply.get("content")) or _as_text(reply.get("PcContent"))
    quoted = _as_text(pre.get("content")) or _as_text(pre.get("PcContent"))
    if not real:
        return text, ""
    return _html_unescape(re.sub(r"<[^>]+>", "", real)).strip(), \
        _html_unescape(re.sub(r"<[^>]+>", "", quoted)).strip()


class GatewayClient:
    """直连 WeLink 云端网关的传输客户端（asyncio）。

    on_message(parsed) 收到归一化后的消息：{sender, groupId, text, msgId, quoted_content}
    """

    def __init__(self, appid: str, secret: str, url: str = DEFAULT_GATEWAY_URL,
                 channel: str = "", on_message=None, force: bool = True,
                 is_ready=None):
        self.appid = appid
        self.secret = secret
        self.url = url or DEFAULT_GATEWAY_URL
        self.channel = channel
        self.on_message = on_message
        # status_query 回复的真实后端状态；未注入时保守报 False
        self.is_ready = is_ready or (lambda: False)
        self._close_task = None
        self.force = force
        self.ws = None
        self.running = False
        # run() 的退避等待挂在这个 event 上，stop() 置位即可立刻退出
        self._stop_event = asyncio.Event()
        self.assistant_account = ""
        # 网关会话映射：businessSessionId → welinkSessionId
        self.conv_to_welink: dict[str, str] = {}
        # 回包上下文：chat_key → (toolSessionId, welinkSessionId)
        # 只有本次连接内真实收到过消息的会话才会在这里，send_text 也只认这里
        self.reply_ctx: dict[str, tuple[str, str]] = {}
        # 串行化帧写入：多个协程并发 send_text 时避免帧序列交错
        self._send_lock = asyncio.Lock()

    # ── 连接生命周期 ──────────────────────────────────────────

    async def run(self):
        """常驻：建连 → 注册 → 收帧；断开后退避重连。

        正常断开也继续退避（不在成功后重置），否则服务端一重启就会变成
        每 2 秒一次的热重连；duplicate_connection 单独按更长的固定间隔重试，
        因为反复立刻抢连会和另一个实例互相踢成风暴。
        """
        self.running = True
        backoff = 2
        while self.running:
            delay = backoff
            try:
                await self._connect_once()
            except DuplicateConnection:
                delay = DUPLICATE_RETRY_SEC
                print(f"[{now()}] [网关] duplicate_connection，{delay} 秒后重试")
            except Exception as e:
                print(f"[{now()}] [网关] 连接异常: {e}")
            if self.running:
                print(f"[{now()}] [网关] {delay} 秒后重连...")
                await self._sleep_or_stop(delay)
                backoff = min(backoff * 2, 30)

    async def _sleep_or_stop(self, seconds: float) -> None:
        """可被 stop() 立刻打断的等待，避免退出要等满 30 秒。"""
        try:
            await asyncio.wait_for(self._stop_event.wait(), timeout=seconds)
        except asyncio.TimeoutError:
            pass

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
            try:
                # 注册阶段可能先收到心跳/推送等无关帧，循环等到 register_ok
                while True:
                    raw = await asyncio.wait_for(ws.recv(), timeout=REGISTER_TIMEOUT)
                    try:
                        resp = json.loads(raw)
                    except (json.JSONDecodeError, TypeError):
                        continue
                    if not isinstance(resp, dict):
                        continue
                    if resp.get("type") == "register_ok":
                        break
                    if resp.get("type") == "register":
                        reason = resp.get("reason", "")
                        if reason == "duplicate_connection":
                            raise DuplicateConnection()
                        raise ConnectionError(f"register 失败: {resp}")
                    # 其他帧（心跳/status）忽略后继续等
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
                        if not isinstance(msg, dict):
                            continue
                        # 单帧异常不能打断收帧循环，否则任何人都能用一条畸形消息
                        # 把机器人踢成重连状态。
                        try:
                            await self._handle(msg)
                        except Exception as e:
                            print(f"[{now()}] [网关] 单帧处理异常（已忽略）: "
                                  f"{type(e).__name__}: {e}")
                finally:
                    hb.cancel()
            finally:
                # 覆盖整个连接生命周期：注册失败时 self.ws 也必须归零，
                # 否则退避期间 send_text 会往已关闭的连接里写。
                self.ws = None
                # 会话上下文是连接级的：断线后网关侧的 toolSessionId 已失效，
                # 保留会让 send_text 命中陈旧会话并谎报成功。
                self._reset_session_state()

    def _reset_session_state(self) -> None:
        self.conv_to_welink.clear()
        self.reply_ctx.clear()

    async def _heartbeat_loop(self):
        """业务心跳（网关要求）；失败时主动关连接，让 run() 进入重连。

        不能只是 return —— 那样心跳线程悄悄死掉，而连接还挂在半死状态。
        """
        while self.running and self.ws is not None:
            await asyncio.sleep(HEARTBEAT_INTERVAL)
            ws = self.ws
            if ws is None:
                return
            try:
                await ws.send(json.dumps({
                    "type": "heartbeat",
                    "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S.000Z",
                                               time.gmtime()),
                }))
            except Exception as e:
                print(f"[{now()}] [网关] 心跳发送失败，主动断开重连: {e}")
                try:
                    await ws.close()
                except Exception:
                    pass
                return

    def stop(self):
        """停止：置位停止信号、关闭连接。

        只能从事件循环线程调用（当前调用方是 main() 的 finally）。
        退避等待挂在 _stop_event 上，退出不必等满 30 秒。
        """
        self.running = False
        self._stop_event.set()
        ws = self.ws
        if ws is not None:
            # 保存引用，避免任务在事件循环关闭时被丢弃（"never awaited"）
            self._close_task = asyncio.ensure_future(ws.close())

    # ── 入站帧处理 ────────────────────────────────────────────

    @staticmethod
    def _as_dict(v) -> dict:
        """入站字段防御：任何非 dict 一律当空 dict，避免畸形帧打断接收循环。"""
        return v if isinstance(v, dict) else {}

    @staticmethod
    def _as_text(v) -> str:
        return v if isinstance(v, str) else ""

    async def _handle(self, msg: dict):
        action = self._as_text(msg.get("action"))
        payload = self._as_dict(msg.get("payload"))

        if action == "create_session":
            welink_sid = self._as_text(msg.get("welinkSessionId"))
            assistant = (self._as_text(msg.get("assistantAccount"))
                         or self._as_text(payload.get("assistantAccount")))
            if assistant:
                self.assistant_account = assistant
            ext = self._as_dict(payload.get("extParameters"))
            pext = self._as_dict(ext.get("platformExtParam"))
            # 键存在但值为空时要回落到 title，不能用带默认值的 get
            conv_id = (self._as_text(pext.get("businessSessionId"))
                       or self._as_text(payload.get("title")))
            if conv_id and welink_sid:
                self.conv_to_welink[conv_id] = welink_sid
            tool_sid = f"ses_{uuid.uuid4().hex[:24]}"
            if self.ws is not None:
                await self.ws.send(json.dumps({
                    "type": "session_created",
                    "welinkSessionId": welink_sid,
                    "toolSessionId": tool_sid,
                }))

        elif action == "chat":
            tool_sid = self._as_text(payload.get("toolSessionId"))
            text = self._as_text(payload.get("text"))
            sender = self._as_text(payload.get("sendUserAccount"))
            assistant = (self._as_text(msg.get("assistantAccount"))
                         or self._as_text(payload.get("assistantAccount")))
            if assistant:
                self.assistant_account = assistant
            ext = self._as_dict(payload.get("extParameters"))
            pext = self._as_dict(ext.get("platformExtParam"))
            bext = self._as_dict(ext.get("businessExtParam"))
            session_type = self._as_text(pext.get("businessSessionType")).lower()
            biz_sid = self._as_text(pext.get("businessSessionId"))
            group_id = (self._as_text(bext.get("imGroupId"))
                        or self._as_text(pext.get("imGroupId")))
            welink_sid = (self._as_text(msg.get("welinkSessionId"))
                          or self.conv_to_welink.get(biz_sid, ""))
            is_group = session_type == "group" or (
                not session_type and bool(group_id))
            # 群 ID 缺失时用 businessSessionId 兜底，否则下游会误判成私聊；
            # 兜底值只当会话键，不当稳定群 ID。
            if is_group and not group_id:
                group_id = biz_sid
            # 过滤数字分身自己的消息，避免自激循环。
            # 必须在登记 reply_ctx 之前：自己的回声不算“有人跟我说过话”，
            # 否则会给机器人凭空建出一个可主动发送的会话。
            # WeLink 推送的 sender 大小写不稳定，必须忽略大小写比较。
            if sender and self.assistant_account and \
                    sender.casefold() == self.assistant_account.casefold():
                return
            real_text, quoted = _extract_quote_card(text)
            # 空文本（纯卡片/系统消息）既不进下游、也不登记会话：
            # 它不代表"有人跟 bot 说过话"，否则会白拿一个可主动发送的会话。
            if not real_text.strip():
                return
            chat_key = f"g:{group_id}" if is_group else f"p:{sender}"
            self.reply_ctx[chat_key] = (tool_sid, welink_sid)
            # 引用回复要回填 businessMessageId（businessExtParam 里，im 域用户消息 id）
            msg_id = (self._as_text(bext.get("businessMessageId"))
                      or self._as_text(payload.get("messageId")))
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
                    # 真实后端状态由外部注入；拿不到就保守回 False，
                    # 硬编码 True 会让网关持续投递却无人处理。
                    "opencodeOnline": bool(self.is_ready()),
                }))

    # ── 出站 ──────────────────────────────────────────────────

    async def send_text(self, text: str, receiver: str = "",
                        quote_message_id: str = "",
                        at_list: list[str] | None = None) -> bool:
        """发一条文本回复（按 tool_event 流式帧推送）。

        只能回到「本次连接内确实收到过消息」的会话：群里回群、私聊回私聊，
        都靠 chat 帧累积的 reply_ctx。没有上下文就明确失败，不做兜底投递。

        quote_message_id / at_list 非空时走 cloud 协议帧（opencode 风格无对应字段）。
        """
        if self.ws is None:
            print(f"[{now()}] [网关] 未连接，无法发送")
            return False
        ctx = self.reply_ctx.get(f"g:{receiver}") or self.reply_ctx.get(f"p:{receiver}")
        if not ctx:
            # 助手形式不支持主动发起会话：对方必须先给 bot 发过消息。
            print(f"[{now()}] [网关] {receiver} 本次连接内没有会话（助手不能主动发起），跳过")
            return False
        tool_sid, welink_sid = ctx
        try:
            if quote_message_id or at_list:
                frames = build_cloud_tool_events(
                    tool_sid, text,
                    quote_message_id=quote_message_id, at_list=at_list)
            else:
                frames = build_tool_events(tool_sid, text)
            # 一次发送的帧序列必须原子：回复、定时汇报、HTTP 回调可能并发调用，
            # 交错发送会让网关的 busy/text/idle 状态机串到别的会话上。
            # 同时锁定连接对象，避免中途重连导致前后半段帧发到两条连接。
            async with self._send_lock:
                ws = self.ws
                if ws is None:
                    print(f"[{now()}] [网关] 发送期间连接已断开")
                    return False
                for event in frames:
                    await ws.send(json.dumps(event, ensure_ascii=False))
                    await asyncio.sleep(0.05)
                done = {"type": "tool_done", "toolSessionId": tool_sid}
                if welink_sid:
                    done["welinkSessionId"] = welink_sid
                await ws.send(json.dumps(done))
            return True
        except Exception as e:
            print(f"[{now()}] [网关] 发送失败: {e}")
            return False

    async def download(self, url: str, filename: str, dest_dir: Path,
                       extraction_code: str = "") -> str:
        """按 WeLink 文件消息里的外链下载到本地，返回路径；失败返回空串。

        clouddrive 外链需要 link 鉴权头（Authorization + Date），
        提取码来自 um_begin 的 dimensions 段（非纯数字那段）。

        URL 完全来自群消息内容，任何人都能构造。因此只允许白名单 host（云盘域名），
        拒绝 IP 字面量与私网地址，并且不自动跟随重定向 —— 否则任何人都能借
        这条路径让 bot 访问内网地址，并把 Authorization 头（含提取码签名）发出去。
        """
        import aiohttp

        parts = urllib.parse.urlsplit(url or "")
        host = (parts.hostname or "").lower()
        if parts.scheme not in ("http", "https"):
            print(f"[{now()}] [网关] 拒绝下载：非法协议 {parts.scheme!r}")
            return ""
        if not any(host == h or host.endswith("." + h) for h in DOWNLOAD_HOST_ALLOWLIST):
            print(f"[{now()}] [网关] 拒绝下载：host 不在白名单内 {host!r}")
            return ""
        if _is_private_host(host):
            print(f"[{now()}] [网关] 拒绝下载：私网/回环地址 {host!r}")
            return ""

        try:
            dest_dir.mkdir(parents=True, exist_ok=True)
        except OSError as e:
            print(f"[{now()}] [网关] 创建下载目录失败: {e}")
            return ""
        safe_name = _safe_filename(filename)
        dest = dest_dir / safe_name
        auth, date_str = link_auth(url, extraction_code)
        headers = {"Authorization": auth, "Date": date_str}
        print(f"[{now()}] [网关] 下载 {safe_name} host={host}")
        try:
            timeout = aiohttp.ClientTimeout(total=120)
            async with aiohttp.ClientSession(timeout=timeout) as session:
                # allow_redirects=False：重定向目标可能不在白名单内
                async with session.get(url, headers=headers,
                                       allow_redirects=False) as resp:
                    if resp.status != 200:
                        print(f"[{now()}] [网关] 下载失败 HTTP {resp.status}")
                        return ""
                    # 先写临时文件再原子替换：避免同名附件互相覆盖时读到半截内容，
                    # 也避免下载中途失败留下一个看似完整的文件。
                    tmp = dest.with_name(dest.name + ".part")
                    written = 0
                    with open(tmp, "wb") as f:
                        async for chunk in resp.content.iter_chunked(65536):
                            written += len(chunk)
                            if written > DOWNLOAD_MAX_BYTES:
                                print(f"[{now()}] [网关] 下载超过大小上限，中止")
                                f.close()
                                tmp.unlink(missing_ok=True)
                                return ""
                            f.write(chunk)
                            # 大文件不能长时间霸占事件循环，否则心跳和其他会话全停
                            await asyncio.sleep(0)
                    if written == 0:
                        tmp.unlink(missing_ok=True)
                        print(f"[{now()}] [网关] 下载内容为空: {safe_name}")
                        return ""
                    os.replace(tmp, dest)
            print(f"[{now()}] [网关] 文件下载完成: {dest} ({dest.stat().st_size}B)")
            return str(dest)
        except Exception as e:
            print(f"[{now()}] [网关] 文件下载失败: {e}")
            return ""
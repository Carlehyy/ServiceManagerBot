"""
WeLink → Agent Space 单向转发器

功能：收 WeLink 群聊/私聊消息 → POST 到 Agent Space Webhook → Agent 在云端答疑
不回复群、不做本地答疑、不影响 earobot.py

用法：python agent_space/forward.py
"""

import asyncio
import base64
import json
import os
import re
import socket
import subprocess
import sys
import time
from pathlib import Path

sys.stdout.reconfigure(line_buffering=True, encoding="utf-8", errors="replace")
sys.stderr.reconfigure(line_buffering=True, encoding="utf-8", errors="replace")
os.environ["NO_PROXY"] = "127.0.0.1,localhost"

import aiohttp
import websockets

BASE_DIR = Path(__file__).resolve().parent
CFG = json.loads((BASE_DIR / "config.json").read_text(encoding="utf-8"))

WS_URL = CFG["ws_url"]
WS_SECRET = CFG.get("ws_secret", "")
WELINKBOT_EXE = CFG.get("welinkbot_exe", "")
SELF_SENDER = CFG.get("self_sender", "")
BOT_MENTION_NAMES = CFG.get("bot_mention_names", [])
# 显示名：config 显式配置优先，回退 self_sender 去 p_ 前缀推导（与 earobot 同规则）。
# 防自激前缀必须用它，不能硬编码——bot 改名后漏改会导致自我转发（历史缺陷，见
# docs/config-driven-design.md 第二章"防自激检测漏改"风险条目）。
_bot_name_cfg = CFG.get("bot_display_name", "")
BOT_DISPLAY_NAME = _bot_name_cfg or (SELF_SENDER[2:] if SELF_SENDER.lower().startswith("p_") else SELF_SENDER)
WEBHOOK_URL = CFG["agent_space_webhook_url"]
# 网关凭据只从 config.json 读（由 config.example.json 复制而来，不入库），不写进脚本。
APP_KEY = CFG.get("agent_space_app_key", "")
FORWARD_TIMEOUT = CFG.get("forward_timeout_sec", 10)
DEDUP_WINDOW = CFG.get("dedup_window_sec", 5)


def now() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


# ── WS 端口检测 ──────────────────────────────────────────────

def _ws_port_listening() -> bool:
    host, port = "127.0.0.1", 4080
    m = re.match(r"ws://([^:/]+)(?::(\d+))?", WS_URL)
    if m:
        host = m.group(1) or host
        port = int(m.group(2)) if m.group(2) else port
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(1)
    try:
        s.connect((host, port))
        s.close()
        return True
    except OSError:
        return False


def start_welinkbot():
    if _ws_port_listening():
        print(f"[{now()}] WS 端口已监听，WeLinkBot 已在运行，跳过启动")
        return None
    if not WELINKBOT_EXE or not Path(WELINKBOT_EXE).exists():
        print(f"[{now()}] WeLinkBot.exe 未找到: {WELINKBOT_EXE}")
        return None
    print(f"[{now()}] 启动 WeLinkBot: {WELINKBOT_EXE}")
    try:
        proc = subprocess.Popen(
            [WELINKBOT_EXE],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL, creationflags=0x00000008,
        )
        print(f"[{now()}] WeLinkBot 已启动 (PID={proc.pid})，等待 WS 就绪...")
        time.sleep(5)
        return proc
    except Exception as e:
        print(f"[{now()}] WeLinkBot 启动失败: {e}")
        return None


# ── 消息解析 ──────────────────────────────────────────────────

def _clean_acct(acct: str) -> str:
    if not acct:
        return ""
    acct = acct.strip()
    if acct.startswith("sip:"):
        acct = acct[4:]
    for suf in ("@hw2014", "@huawei.com"):
        if acct.endswith(suf):
            acct = acct[: -len(suf)]
    return acct.strip()


def _html_unescape(s: str) -> str:
    return (s.replace("&lt;", "<").replace("&gt;", ">")
             .replace("&amp;", "&").replace("&apos;", "'").replace("&quot;", '"'))


def parse_ws_message(msg: dict) -> dict | None:
    if msg.get("type") != "weLinkMessage":
        return None
    if msg.get("func") != "receiveIMMessage":
        return None

    raw = msg.get("data") or {}

    # 提取文本
    text = raw.get("showText") or raw.get("solidContent") or ""
    if not text and raw.get("content"):
        content = raw["content"]
        c_match = re.search(r"<c[^>]*>([\s\S]*?)</c>", content)
        c_content = c_match.group(1) if c_match else content
        c_content = _html_unescape(c_content)
        cd = re.search(r"<!\[CDATA\[([\s\S]*?)\]\]>", c_content)
        text = cd.group(1) if cd else c_content
        text = re.sub(r"<[^>]+>", "", text).strip()

    sender = _clean_acct(raw.get("userAccount") or raw.get("senderAccount") or "")
    group_id = raw.get("groupId") or ""
    group_name = raw.get("groupName") or ""
    msg_id = raw.get("msgId") or ""

    return {"sender": sender, "groupId": group_id, "groupName": group_name,
            "text": text, "msgId": msg_id}


def parse_image_url(text: str) -> str:
    """从 /:um_begin{url|...}/:um_end 提取图片 URL。"""
    m = re.search(r"/:um_begin\{([^|]+)\|", text)
    return m.group(1) if m else ""


def parse_um_message(text: str) -> dict:
    """解析 /:um_begin{url|type|size|filename|...}/:um_end 格式，返回类型和元数据。"""
    m = re.search(r"/:um_begin\{([^|]+)\|([^|]*)\|([^|]*)\|([^|]*)", text)
    if not m:
        return {}
    return {
        "url": m.group(1),
        "type": m.group(2),  # File / Image / 等
        "size": m.group(3),
        "filename": m.group(4),
    }


def is_mentioned(text: str) -> bool:
    return any(name in text for name in BOT_MENTION_NAMES)


def strip_bot_mention(text: str) -> str:
    for name in BOT_MENTION_NAMES:
        text = text.replace(name, "")
    return text.strip()


def image_text_part(text: str) -> str:
    idx = text.find("/:um_end")
    return text[idx + len("/:um_end"):].strip() if idx >= 0 else text


# ── 文件下载 ──────────────────────────────────────────────────

MAX_FILE_SIZE = 8 * 1024 * 1024  # 8MB 上限（base64 后约 11MB，APIG 限制内）


def parse_um_access_code(text: str) -> str:
    """从 /:um_begin{...} 提取提取码（accessCode）。"""
    try:
        inner = text.split("{", 1)[1].split("}/", 1)[0]
        parts = inner.split("|")
        # 格式: url|type|size|filename|0|width;height;accessCode;...
        if len(parts) > 5:
            dims = parts[5].split(";")
            return dims[2].strip() if len(dims) > 2 else ""
        return ""
    except Exception:
        return ""


# ── 转发器 ────────────────────────────────────────────────────

class Forwarder:
    def __init__(self):
        self.ws = None
        self.authenticated = False
        self.running = False
        self._recent = {}
        self._pending_action = None  # WS action 响应 Future
        # debounce: 按 sender 聚合 1 秒内的多条消息（文本+文件合并）
        self._debounce_buf = {}  # sender -> {"parts": [...], "timer": Task}

    async def send_action(self, action: str, params: dict):
        """通过 WS 发送 action。"""
        if not self.ws or not self.authenticated:
            return None
        msg = {"type": "action", "action": action, "params": params}
        try:
            await self.ws.send(json.dumps(msg, ensure_ascii=False))
        except Exception as e:
            print(f"[{now()}] WS send_action 失败: {e}")

    async def ws_download_file(self, um_url: str, access_code: str, filename: str) -> bytes | None:
        """通过 WeLinkBot WS 下载文件，返回二进制内容。"""
        print(f"[{now()}] WS 下载文件: {filename}")
        self._pending_action = asyncio.get_event_loop().create_future()
        await self.send_action("im_download_file", {
            "umUrl": um_url,
            "umPlainAccessCode": access_code,
            "fileName": filename,
        })
        try:
            result = await asyncio.wait_for(self._pending_action, timeout=30)
            local_path = result.get("result", "") if isinstance(result, dict) else ""
            if not local_path or not Path(local_path).exists():
                print(f"[{now()}] WS 下载文件失败: 路径无效 {local_path}")
                return None
            data = Path(local_path).read_bytes()
            if len(data) > MAX_FILE_SIZE:
                print(f"[{now()}] 文件过大: {len(data)} bytes (上限 {MAX_FILE_SIZE})")
                return None
            print(f"[{now()}] 文件下载成功: {len(data)} bytes <- {local_path}")
            return data
        except asyncio.TimeoutError:
            print(f"[{now()}] WS 下载文件超时")
            return None
        except Exception as e:
            print(f"[{now()}] WS 下载文件异常: {e}")
            return None

    def _is_duplicate(self, sender: str, text: str) -> bool:
        key = f"{sender}:{text[:100]}"
        t = time.time()
        self._recent = {k: v for k, v in self._recent.items() if t - v < DEDUP_WINDOW}
        if key in self._recent:
            return True
        self._recent[key] = t
        return False

    async def connect(self):
        self.running = True
        while self.running:
            try:
                print(f"[{now()}] [WS] 连接 {WS_URL}...")
                async with websockets.connect(WS_URL, ping_interval=30, ping_timeout=10) as ws:
                    self.ws = ws
                    await ws.send(json.dumps({"type": "auth", "secret": WS_SECRET}))
                    print(f"[{now()}] [WS] 已发送认证，等待响应...")
                    async for raw in ws:
                        await self._on_raw_message(raw)
            except Exception as e:
                print(f"[{now()}] [WS] 连接断开: {e}")
                self.authenticated = False
                self.ws = None
            if self.running:
                print(f"[{now()}] [WS] 5 秒后重连...")
                await asyncio.sleep(5)

    async def _on_raw_message(self, raw_data: str):
        try:
            msg = json.loads(raw_data)
        except json.JSONDecodeError:
            return

        if msg.get("type") == "auth":
            if msg.get("success"):
                self.authenticated = True
                print(f"[{now()}] [WS] 认证成功，开始监听消息")
            else:
                print(f"[{now()}] [WS] 认证失败: {msg.get('error', '未知')}")
            return

        if msg.get("type") == "response":
            # WS action 响应（下载文件等）
            fut = getattr(self, "_pending_action", None)
            if fut and not fut.done():
                fut.set_result(msg.get("result") or msg)
            return

        if msg.get("type") != "weLinkMessage":
            return

        parsed = parse_ws_message(msg)
        if not parsed:
            return

        await self._handle_message(parsed)

    async def _handle_message(self, parsed: dict):
        sender = parsed["sender"]
        group_id = parsed["groupId"]
        group_name = parsed["groupName"]
        text = parsed["text"]

        if not text:
            return

        # 防自激
        if SELF_SENDER and sender == SELF_SENDER:
            return
        if text.startswith(f"🤖【{BOT_DISPLAY_NAME}") or text.startswith(f"【{BOT_DISPLAY_NAME}"):
            return

        # 群消息需要 @，私聊不需要
        is_private = not group_id or group_id == "0"
        if not is_private and not is_mentioned(text):
            return

        # 去重
        if self._is_duplicate(sender, text):
            return

        # 加入 debounce 缓冲区，1 秒后合并转发
        key = f"{sender}:{group_id}"
        if key not in self._debounce_buf:
            self._debounce_buf[key] = {
                "parts": [],
                "sender": sender,
                "groupId": group_id,
                "groupName": group_name,
            }
        self._debounce_buf[key]["parts"].append(text)

        # 取消旧定时器，设新定时器（1 秒无新消息则 flush）
        buf = self._debounce_buf[key]
        if buf.get("timer"):
            buf["timer"].cancel()
        buf["timer"] = asyncio.create_task(self._flush_debounce(key, delay=1.0))

    async def _flush_debounce(self, key: str, delay: float = 1.0):
        await asyncio.sleep(delay)
        buf = self._debounce_buf.pop(key, None)
        if not buf:
            return
        await self._forward_merged(buf)

    async def _forward_merged(self, buf: dict):
        sender = buf["sender"]
        group_id = buf["groupId"]
        group_name = buf["groupName"]
        parts = buf["parts"]

        # 合并所有部分：提取文本问题和文件信息
        question_parts = []
        file_url = ""
        file_name = ""
        file_size = ""
        image_url = ""

        for text in parts:
            if "/:um_begin" in text:
                print(f"[{now()}] [DEBUG] 原始文本: {text[:500]}")
                um_info = parse_um_message(text)
                um_type = um_info.get("type", "")
                if um_type == "File":
                    file_url = um_info.get("url", "")
                    file_name = um_info.get("filename", "")
                    file_size = um_info.get("size", "")
                    print(f"[{now()}] 文件消息: {file_name} ({file_size} bytes) -> {file_url}")
                elif um_type and um_info.get("url"):
                    image_url = um_info.get("url", "")
                # 提取 /:um_end 后的文字
                extra = strip_bot_mention(image_text_part(text))
                if extra:
                    question_parts.append(extra)
            else:
                q = strip_bot_mention(text)
                if q:
                    question_parts.append(q)

        question = " ".join(question_parts).strip()

        # 如果没有文本问题但有文件，给默认问题
        if not question:
            if file_url:
                question = f"请分析文件: {file_name}"
            elif image_url:
                question = "请分析这张图片"
            else:
                return

        # 构造转发 body — 所有字段都给出默认值，避免 Agent Space 映射规则因字段缺失而失败
        # 注意：映射规则中配置的所有字段在 body 中都必须存在（即使是空字符串），否则整条映射失败
        body = {
            "sender": sender,
            "groupId": group_id or "none",
            "groupName": group_name or "none",
            "question": question,
            "fileUrl": file_url or "none",
            "fileName": file_name or "none",
            "fileSize": "",
        }
        if file_url:
            body["fileUrl"] = file_url
            body["fileName"] = file_name
            body["fileSize"] = file_size
        if image_url:
            body["fileUrl"] = image_url

        print(f"[{now()}] 转发到 Agent Space: sender={sender} q={question[:80]}"
              + (f" file={file_name}" if file_url else ""))

        # POST 到 Agent Space
        headers = {
            "X-HW-ID": "com.huawei.ipd.innovation",
            "X-HW-AppKey": APP_KEY,
            "Content-Type": "application/json",
        }
        try:
            async with aiohttp.ClientSession() as session:
                async with session.post(
                    WEBHOOK_URL,
                    json=body,
                    headers=headers,
                    timeout=aiohttp.ClientTimeout(total=FORWARD_TIMEOUT),
                ) as resp:
                    status = resp.status
                    resp_text = await resp.text()
                    if status == 200:
                        print(f"[{now()}] 转发成功: {resp_text[:100]}")
                    else:
                        print(f"[{now()}] 转发失败: HTTP {status} {resp_text[:200]}")
        except Exception as e:
            print(f"[{now()}] 转发异常: {e}")


# ── 主入口 ────────────────────────────────────────────────────

async def main():
    print(f"[{now()}] ═══ WeLink → Agent Space 单向转发器启动 ═══")
    print(f"[{now()}] WS: {WS_URL}")
    print(f"[{now()}] Webhook: {WEBHOOK_URL}")
    print(f"[{now()}] self_sender: {SELF_SENDER}")

    start_welinkbot()

    fwd = Forwarder()
    await fwd.connect()


if __name__ == "__main__":
    asyncio.run(main())

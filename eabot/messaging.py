# -*- coding: utf-8 -*-
"""消息解析域（T16 步序⑦b / DD-002）：WS 推送格式解析与聊天上下文。

自 earobot.py 原位搬迁（行为不变，日志文案不变）：
- _split_message：超长消息按行分片（默认宽度经 init 注入）；
- strip_bot_mention / is_mentioned：@ 识别（名单经 getter 热加载）；
- parse_ws_message：WS 推送 weLinkMessage 解析（文本/引用卡片/账号清理）；
- parse_image_from_content / image_text_part / extract_question_text：图片消息解析；
- recent_context：按 chat_key 隔离的最近聊天上下文。

依赖方向：仅标准库；@ 名单 getter / records_dir / 窗口宽度经 init() 装配注入；
禁止 import earobot（DTC-701/702）。
"""
import json
import re
from datetime import datetime
from pathlib import Path

# ── 装配点（earobot.py import 时注入；eabot 不反向依赖 earobot） ──
_MENTION_NAMES_GETTER = None   # earobot._bot_mention_names（L1 热加载）
_RECORDS_DIR = None
_CONTEXT_WINDOW = 8
_SEND_CHUNK_CHARS = 1200


def init(*, mention_names_getter, records_dir, context_window,
         send_chunk_chars) -> None:
    """入口装配点：注入 @ 名单 getter 与数据目录/窗口参数。"""
    global _MENTION_NAMES_GETTER, _RECORDS_DIR, _CONTEXT_WINDOW
    global _SEND_CHUNK_CHARS
    _MENTION_NAMES_GETTER = mention_names_getter
    _RECORDS_DIR = records_dir
    _CONTEXT_WINDOW = int(context_window)
    _SEND_CHUNK_CHARS = int(send_chunk_chars)


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def split_message(text: str, limit: int | None = None) -> list[str]:
    """按行切分超长消息，尽量保持每条不超过 limit 字符且不破坏行完整性。"""
    if limit is None:
        limit = _SEND_CHUNK_CHARS
    if not text or len(text) <= limit:
        return [text] if text else [""]
    chunks, cur = [], ""
    for line in text.splitlines(keepends=True):
        # 单行本身超长：硬切
        while len(line) > limit:
            if cur:
                chunks.append(cur.rstrip("\n"))
                cur = ""
            chunks.append(line[:limit])
            line = line[limit:]
        if len(cur) + len(line) > limit:
            chunks.append(cur.rstrip("\n"))
            cur = line
        else:
            cur += line
    if cur.strip():
        chunks.append(cur.rstrip("\n"))
    return chunks or [text[:limit]]


def strip_bot_mention(text: str) -> str:
    for name in _MENTION_NAMES_GETTER():
        text = re.sub(rf"@?\s*{re.escape(name)}\s*", "", text)
    return text.strip()


def is_mentioned(text: str) -> bool:
    """检查消息文本是否 @ 了机器人：名字必须紧跟 @ 之后（允许 @ 与名字间有空白），
    纯文本提及机器人名字（不带 @）不算 @，不触发应答。
    名字后用负向前瞻 (?![A-Za-z0-9_]) 防止 @WeITSMbotXyz 之类的前缀误配；
    不能用 \\b——CJK 也算词字符，\\b 在"bot请"之间不生效。
    （阶段四 4.2：@ 名单热加载）"""
    for name in _MENTION_NAMES_GETTER():
        if re.search(rf"@\s*{re.escape(name)}(?![A-Za-z0-9_])", text):
            return True
    return False


def parse_ws_message(msg: dict) -> dict | None:
    """解析 WS 推送的 WeLink 消息，返回 {sender, groupId, text, msgId} 或 None。

    推送格式：{type:"weLinkMessage", func:"receiveIMMessage", data:{...}}
    data 字段：showText/solidContent/content（文本）、userAccount（发送者）、
              groupId（空/"0"=私聊）、msgId
    """
    if msg.get("type") != "weLinkMessage":
        return None
    func = msg.get("func", "")
    if func != "receiveIMMessage":
        return None

    raw = msg.get("data") or {}

    # 提取文本：优先 showText，其次 solidContent，最后从 content 解 XML
    text = raw.get("showText") or raw.get("solidContent") or ""
    if not text and raw.get("content"):
        content = raw["content"]
        # content 格式: <r><n>...</n><g>...</g><c>&lt;imbody&gt;&lt;content&gt;&lt;![CDATA[文本]]&gt;...&lt;/c>
        c_match = re.search(r"<c[^>]*>([\s\S]*?)</c>", content)
        c_content = c_match.group(1) if c_match else content
        decoded = (c_content
                   .replace("&lt;", "<").replace("&gt;", ">")
                   .replace("&quot;", '"').replace("&apos;", "'").replace("&amp;", "&"))
        cd_match = re.search(r"<content[^>]*>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*</content>", decoded)
        text = cd_match.group(1) if cd_match else decoded

    # 去掉残留 HTML 标签
    text = re.sub(r"<[^>]+>", "", text).strip()
    if not text:
        return None

    # 解析 WeLink 引用回复卡片（cardType:65）
    # 卡片格式：{"cardContext":{"preMsg":{"content":"被引用的原消息"},"replyMsg":{"content":"用户真正输入的回复"}},"cardType":65}
    quoted_content = ""
    if text.startswith('{"cardContext') or text.startswith('{"cardType'):
        try:
            card = json.loads(text)
            reply_msg = card.get("cardContext", {}).get("replyMsg", {})
            real_text = reply_msg.get("content", "") or reply_msg.get("PcContent", "")
            pre_msg = card.get("cardContext", {}).get("preMsg", {})
            quoted = pre_msg.get("content", "") or pre_msg.get("PcContent", "")
            if real_text:
                # 解码 HTML 实体（WeLink 卡片里 &#x27; → ' 等）
                real_text = (real_text
                             .replace("&#x27;", "'").replace("&#39;", "'")
                             .replace("&apos;", "'").replace("&quot;", '"')
                             .replace("&#x2f;", "/").replace("&#x2F;", "/")
                             .replace("&lt;", "<").replace("&gt;", ">")
                             .replace("&amp;", "&"))
                real_text = re.sub(r"<[^>]+>", "", real_text).strip()
            if quoted:
                quoted = (quoted
                          .replace("&#x27;", "'").replace("&#39;", "'")
                          .replace("&apos;", "'").replace("&quot;", '"')
                          .replace("&#x2f;", "/").replace("&#x2F;", "/")
                          .replace("&lt;", "<").replace("&gt;", ">")
                          .replace("&amp;", "&"))
                quoted = re.sub(r"<[^>]+>", "", quoted).strip()
            if real_text:
                quoted_content = quoted
                text = real_text
        except (json.JSONDecodeError, KeyError, TypeError):
            pass  # 解析失败保留原始 text

    # 清理账号：去 sip: 前缀和 @hw2014 后缀
    def clean_acct(a: str) -> str:
        return (a or "").replace("sip:", "").replace("@hw2014", "")

    sender = clean_acct(raw.get("userAccount") or raw.get("senderAccount") or raw.get("sender") or "")
    group_id = raw.get("groupId") or ""
    msg_id = str(raw.get("msgId") or raw.get("clientMsgId") or "")
    sender_name = (raw.get("userName") or raw.get("userNameZh") or raw.get("nameZH")
                   or raw.get("cnName") or raw.get("displayName") or sender)

    return {"sender": sender, "groupId": group_id, "text": text, "msgId": msg_id,
            "quoted_content": quoted_content, "senderName": sender_name}


def parse_image_from_content(content: str) -> tuple[str, str, str]:
    """从 IMAGESPAN_MSG content 解析图片信息。返回 (umUrl, accessCode, fileName)。

    content 格式: /:um_begin{https://clouddrive.huawei.com/f/{外链}|Img|{大小}|{文件名}|0|{宽};{高};{提取码}|...}/:um_end
    """
    try:
        inner = content.split("{", 1)[1].split("}/", 1)[0]
        parts = inner.split("|")
        link = parts[0].strip()
        dims = parts[5].split(";") if len(parts) > 5 else []
        code = dims[2].strip() if len(dims) > 2 else ""
        filename = parts[3].strip() if len(parts) > 3 else "image.png"
        return link, code, filename
    except Exception as e:
        print(f"[{now()}] 解析图片消息失败: {e}")
        return "", "", ""


def image_text_part(content: str) -> str:
    """取 IMAGESPAN_MSG content 里 /:um_end 之后的文字部分。"""
    idx = content.find("/:um_end")
    return content[idx + len("/:um_end"):].strip() if idx >= 0 else content.strip()


def extract_question_text(raw_text: str, content: str = "") -> str:
    """从消息文本提取用户问题。IMAGESPAN_MSG 取 /:um_end 后的文字。"""
    if "/:um_begin" in (content or raw_text):
        return image_text_part(content or raw_text)
    return raw_text.strip()


def recent_context(n: int | None = None, chat_key: str = "") -> str:
    """取最近 n 条聊天记录（按可写会话键隔离：group_{群}_{人} / dm_{人}；也兼容历史 g:/p: 键）。"""
    if n is None:
        n = _CONTEXT_WINDOW
    path = Path(_RECORDS_DIR) / "chat.jsonl"
    if not path.exists():
        return ""
    lines = []
    bad = 0
    with open(path, "r", encoding="utf-8", errors="ignore") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except Exception:
                bad += 1
                continue
            # 上下文隔离：只取同一会话（群/私聊）的记录
            if rec.get("chatKey", "") != chat_key:
                continue
            lines.append(rec)
    if bad:
        print(f"[{now()}] [记录] chat.jsonl 跳过 {bad} 条无法解析的行"
              f"（chat_key={chat_key}，不影响其余记录）")
    ctx = lines[-n:]
    msgs = []
    for rec in ctx:
        c = rec.get("content", "")
        if c.startswith('{"cardContext') or c.startswith('{"cardType'):
            continue
        msgs.append(f"{rec.get('sender', '?')}: {c}")
    return "\n".join(msgs)

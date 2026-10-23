"""
WeLink 群聊自动答疑机器人（单进程 WS 架构）

架构：
  WeLinkBot.exe (后台) → WS ws://127.0.0.1:4080 → earobot.py (单进程)
    ├─ 收消息：WS 推送 weLinkMessage → 解析 → @检测
    ├─ 答疑：codeagent -p（FAQ 优先 → 源码分析）
    └─ 发消息：WS action im_send_msg（同一条 WS 连接双向通信）

替代旧架构：
  - bot.py（A 端 welink-cli 轮询）→ 废弃
  - qa_server.py（B 端 HTTP 服务）→ 废弃
  - welink_controller.py（桌面自动化）→ 废弃
  - A/B 跨机 HTTP 投递 → 废弃

用法：
  先启动 WeLinkBot.exe（或由本脚本自动拉起）
  python earobot.py
"""

import asyncio
import base64 as b64
import json
import os
import re
import subprocess
import sys
import time
import uuid
from collections import namedtuple
from datetime import date, datetime, timedelta
from pathlib import Path

try:
    from aiohttp import web
except ImportError:
    web = None

# 管道/重定向下 stdout 默认全缓冲，改为行缓冲 + utf-8
sys.stdout.reconfigure(line_buffering=True, encoding="utf-8", errors="replace")
sys.stderr.reconfigure(line_buffering=True, encoding="utf-8", errors="replace")

# 代理会干扰 localhost WS 连接
os.environ["NO_PROXY"] = "127.0.0.1,localhost"

try:
    import websockets
except ImportError:
    print("缺少 websockets 库，请运行: pip install websockets")
    sys.exit(1)

BASE_DIR = Path(__file__).parent


# ══════════════════════════════════════════════════════════
# 配置加载
# ══════════════════════════════════════════════════════════

def load_config() -> dict:
    with open(BASE_DIR / "config.json", "r", encoding="utf-8-sig") as f:
        return json.load(f)

CFG = load_config()

GROUP_ID = CFG["group_id"]
# SOURCE_REPO / WELINKBOT_EXE / CODEAGENT_CA_CERT 在下方经 _resolve_local_path 解析（本机路径兼容）
SELF_SENDER = CFG.get("self_sender", "")
CODEAGENT = CFG["codeagent"]
FAQ_PATH = BASE_DIR / "FAQ.md"
SKILL_PATH = BASE_DIR / ".cac" / "skills" / "group-answer" / "SKILL.md"
RECORDS_DIR = BASE_DIR / CFG["records_dir"]
STATE_FILE = BASE_DIR / CFG["state_file"]
ANSWER_TIMEOUT = CFG["answer_timeout_sec"]
MAX_REPLY_LEN = CFG["max_reply_len"]
CONTEXT_WINDOW = CFG.get("context_window", 8)

WS_URL = CFG.get("ws_url", "ws://127.0.0.1:4080")
WS_SECRET = CFG.get("ws_secret", "")


def _resolve_local_path(configured: str, candidates: list[str], what: str) -> str:
    """路径兼容层：config 里写死的路径不存在时，按候选顺序探测本机实际位置。

    不改 config.json（那是各部署机的本地文件），代码里兜底，
    这样每台机器无需改 config 也能跑起来。全部找不到时返回原值（行为同旧版）。
    """
    if configured and Path(configured).exists():
        return configured
    for c in candidates:
        if c and Path(c).exists():
            print(f"[路径兼容] {what}: 配置路径不存在，改用本机路径 {c}")
            return c
    if configured:
        print(f"[路径兼容] {what}: 配置路径 {configured} 与候选均不存在")
    return configured


# WeLinkBot.exe：候选=本机 Downloads（EA 机器常见下载位置）
WELINKBOT_EXE = _resolve_local_path(
    CFG.get("welinkbot_exe", ""),
    [str(Path.home() / "Downloads" / "WeLinkBot_3.0.4.0-Beta.exe"),
     str(BASE_DIR / "WeLinkBot_3.0.4.0-Beta.exe"),
     str(BASE_DIR / "WeLinkBot.exe")],
    "welinkbot_exe")

# CodeAgentCLI 源码仓：候选=本机常用克隆位置
SOURCE_REPO = _resolve_local_path(
    CFG["source_repo"],
    [r"D:\CodeAgentCLI", str(BASE_DIR / "CodeAgentCLI"),
     str(Path.home() / "Downloads" / "CodeAgentCLI")],
    "source_repo")

# codeagent CA 证书：候选=安装目录下的实际位置
CODEAGENT_CA_CERT = _resolve_local_path(
    CFG.get("codeagent_ca_cert", ""),
    [r"C:\Program Files\CodeAgentCLI\custom\cert.pem",
     r"C:\Program Files\CodeAgentCLI\custom-cac\cert.pem"],
    "codeagent_ca_cert")

BOT_MENTION_NAMES = ["EA's bot", "public CodeAgentEABot", "CodeAgentEABot", "public AutoFixBot", "AutoFixBot", "p_AutoFixBot"]

RECORDS_DIR.mkdir(exist_ok=True)

CODEAGENT_CWD = CFG.get("codeagent_cwd", "")
# 注意：CODEAGENT_CA_CERT 已在上方经 _resolve_local_path 解析（含本机候选路径），此处不再覆盖

# 意图路由配置
ROUTER_TIMEOUT = CFG.get("router_timeout_sec", 60)
ENABLE_ROUTER = CFG.get("enable_intent_router", True)

SKILL_NAMES = {
    "codehub": "codehub-skill",
    "onebox":  "onebox-cli",
    "wiki":    "wiki-cli",
    "qa":      "group-answer",
    "chitchat": "chitchat",
    "log_analysis": "log-analysis",
}

VALID_LABELS = {"qa", "chitchat", "codehub", "onebox", "wiki", "help", "log_analysis", "autofix"}
CALLBACK_PORT = CFG.get("callback_port", 4081)
COMMAND_RULES = [
    (r"^/help\b|^帮助菜单$", "help"),
    (r"^/codehub\b", "codehub"),
    (r"^/onebox\b", "onebox"),
    (r"^/wiki\b", "wiki"),
    (r"^/日志分析\b|^/log\b", "log_analysis"),
    (r"^/autofix\b|^/自动修复\b", "autofix"),
]

HandlerResult = namedtuple("HandlerResult", ["answer", "from_kb", "write_kb"])

# 回复格式模板：按 intent 选择，{q}=问题 {a}=回答 {oncall}=oncall行
REPLY_FORMATS = {
    "qa":       "🤖【EA_bot】我先来试试回答：\n\n📌 问题：{q}\n\n✅ 回答：{a}\n\n{oncall}",
    "chitchat": "🤖【EA_bot】{a}",
    "codehub":  "🤖【EA_bot】\n{a}",
    "onebox":   "🤖【EA_bot】\n{a}",
    "wiki":     "🤖【EA_bot】\n{a}",
    "log_analysis": "🤖【EA_bot】\n{a}",
    "autofix":  "🤖【EA_bot】\n{a}",
    "help":     "{a}",
}


# ══════════════════════════════════════════════════════════
# 状态持久化
# ══════════════════════════════════════════════════════════

def load_state() -> dict:
    if STATE_FILE.exists():
        try:
            return json.loads(STATE_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"last_msg_id": 0, "answered_ids": [], "sessions": {}}

def save_state(state: dict) -> None:
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(STATE_FILE)

STATE = load_state()
# 迁移旧版单一 session_id → 按聊天单位隔离的 sessions 字典
if not STATE.get("sessions"):
    STATE["sessions"] = {}
    legacy = STATE.pop("session_id", None) or CFG.get("session_id")
    if legacy and GROUP_ID:
        STATE["sessions"][f"g:{GROUP_ID}"] = legacy
    save_state(STATE)


# ══════════════════════════════════════════════════════════
# 日志
# ══════════════════════════════════════════════════════════

def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")

def log_msg(sender: str, content: str, msg_id: str = "", chat_key: str = "") -> None:
    record = {"ts": now(), "msgId": msg_id, "sender": sender, "content": content, "answered": False, "chatKey": chat_key}
    _append_jsonl(RECORDS_DIR / "chat.jsonl", record)

def log_qa(sender: str, question: str, answer: str, from_kb: bool = False, chat_key: str = "") -> None:
    record = {"ts": now(), "sender": sender, "question": question, "answer": answer, "from_kb": from_kb, "chatKey": chat_key}
    _append_jsonl(RECORDS_DIR / "questions.jsonl", record)

def _append_jsonl(path: Path, record: dict) -> None:
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")


# ══════════════════════════════════════════════════════════
# 值班人
# ══════════════════════════════════════════════════════════

def get_oncall_name(d: date | None = None) -> str:
    duty_path = BASE_DIR / "duty.json"
    if not duty_path.exists():
        return ""
    try:
        data = json.loads(duty_path.read_text(encoding="utf-8"))
    except Exception:
        return ""
    today = d or date.today()
    for week in data.get("weeks", []):
        start = date.fromisoformat(week["start"])
        if start <= today < start + timedelta(days=5):
            idx = today.weekday()
            duty = week.get("duty", [])
            if 0 <= idx < len(duty):
                return duty[idx]
    return ""

def format_group_reply(question: str, answer: str, intent: str = "qa") -> str:
    oncall = get_oncall_name()
    oncall_line = (f"💬 若您对回答不满意，请将问题登记在群空间表格中，稍后会有 oncall 同学【{oncall}】跟进，感谢理解！"
                   if oncall else
                   "💬 若您对回答不满意，请将问题登记在群空间表格中，稍后会有 oncall 同学跟进，感谢理解！")
    shown_question = strip_bot_mention(question)
    tpl = REPLY_FORMATS.get(intent, REPLY_FORMATS["qa"])
    return tpl.format(q=shown_question, a=answer, oncall=oncall_line)


# ══════════════════════════════════════════════════════════
# 知识库
# ══════════════════════════════════════════════════════════

def load_all_kb() -> str:
    if not FAQ_PATH.exists():
        return ""
    return FAQ_PATH.read_text(encoding="utf-8", errors="ignore")

def write_kb(question: str, answer: str) -> None:
    if not FAQ_PATH.exists():
        FAQ_PATH.write_text("# CodeAgent EA版本0号用户群 FAQ\n\n## 自动积累问答\n\n", encoding="utf-8")
    if question in FAQ_PATH.read_text(encoding="utf-8", errors="ignore"):
        return
    with open(FAQ_PATH, "a", encoding="utf-8") as f:
        f.write(f"\n### 自动问答: {question}\n\n- **解答**：{answer}\n")


# ══════════════════════════════════════════════════════════
# codeagent 答疑
# ══════════════════════════════════════════════════════════

def run_cmd(cmd: list[str], timeout: int = 30, cwd: str | None = None) -> str:
    is_codeagent = bool(cmd) and "codeagentcli.exe" in cmd[0].replace("\\", "/")
    try:
        effective_cwd = cwd
        if not effective_cwd:
            effective_cwd = CODEAGENT_CWD if (is_codeagent and CODEAGENT_CWD) else str(BASE_DIR)
        env = None
        if is_codeagent:
            env = dict(os.environ)
            if CODEAGENT_CA_CERT:
                env["NODE_EXTRA_CA_CERTS"] = CODEAGENT_CA_CERT
            for k in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"):
                env.pop(k, None)
        proc = subprocess.run(
            cmd, capture_output=True, stdin=subprocess.DEVNULL,
            cwd=effective_cwd, env=env, encoding="utf-8", errors="ignore", timeout=timeout,
        )
        if not proc.stdout and proc.stderr:
            print(f"[{now()}] 命令无 stdout，stderr: {proc.stderr[:300]}")
        return proc.stdout or ""
    except Exception as e:
        print(f"[{now()}] 命令失败: {cmd[:2]}... err={e}")
        return ""

def extract_final_reply(stdout: str) -> str:
    text = stdout.strip()
    if not text:
        return ""
    text = re.sub(r"\x1b\[[0-9;]*m", "", text)
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    NOISE_PREFIXES = (
        "Admin panel already running", "Model:", "Session:", "Thinking",
        "Hi! I'm ready", "Hi there!", "What would you like to work on",
    )
    clean = []
    for ln in lines:
        if re.match(r"^(\[|INFO|WARN|DEBUG|Error|✓|✗|Loading|Retriev)", ln):
            continue
        if ln.startswith(NOISE_PREFIXES):
            continue
        clean.append(ln)
    return "\n".join(clean).strip() if clean else ""

def ensure_session(chat_key: str) -> str:
    """按聊天单位（群/私聊）获取或创建独立 codeagent 会话。
    codeagent 的 session 跟 cwd 绑定，存在 ~/.cac/projects/<cwd-hash>/<uuid>.jsonl。
    第一次不传 --sessions 让 codeagent 自动创建，事后从磁盘找到新 session UUID 存起来。
    """
    sessions = STATE.setdefault("sessions", {})
    if sessions.get(chat_key):
        return sessions[chat_key]
    # 标记为空，answer_question 里第一次调用不传 --sessions，调用后从磁盘找新 session
    sessions[chat_key] = ""
    save_state(STATE)
    return ""

def _find_latest_session_id() -> str:
    """从 codeagent 的 sessions 目录找最新创建的 session UUID。"""
    # cwd 对应的目录名：C:\Program Files\CodeAgentCLI → C--Program-Files-CodeAgentCLI
    cwd_hash = str(CODEAGENT_CWD).replace(":", "-").replace("\\", "-").replace("/", "-").replace(" ", "-")
    sess_dir = Path.home() / ".cac" / "projects" / cwd_hash
    if not sess_dir.exists():
        return ""
    # 找最新的 .jsonl 文件（排除 .feedback.jsonl）
    jsonl_files = [f for f in sess_dir.glob("*.jsonl") if not f.name.endswith(".feedback.jsonl")]
    if not jsonl_files:
        return ""
    latest = max(jsonl_files, key=lambda f: f.stat().st_mtime)
    return latest.stem  # 文件名就是 UUID

def call_codeagent_with_session(prompt: str, chat_key: str, timeout: int = ANSWER_TIMEOUT) -> str:
    """调 codeagent -p，自动处理 session 创建/复用。返回 stdout。"""
    sess = ensure_session(chat_key or f"g:{GROUP_ID}")
    if sess:
        return run_cmd([CODEAGENT, "-p", "--sessions", sess, prompt], timeout=timeout)
    # 第一次调用：不传 --sessions，让 codeagent 自动创建
    out = run_cmd([CODEAGENT, "-p", prompt], timeout=timeout)
    new_sess = _find_latest_session_id()
    if new_sess:
        STATE.setdefault("sessions", {})[chat_key or f"g:{GROUP_ID}"] = new_sess
        save_state(STATE)
        print(f"[{now()}] 新会话已创建: {chat_key} → {new_sess}")
    return out

def answer_question(q: str, context: str, image_path: str = "", chat_key: str = "", sender: str = "", bot=None) -> tuple[str, bool]:
    """codeagent 答疑：FAQ 优先 → 源码分析。返回 (答案, 是否命中知识库)。

    同时告知 LLM 可通过本地回调接口给指定同事发 WeLink 消息，支持多步编排
    （如"查 MR → 发现需检视 → 给某人发消息"）。
    """
    image_hint = f"以下是用户发来的图片/文件路径，请用 Read 工具查看其内容：\n{image_path}\n\n" if image_path else ""
    prompt = (
        f"请使用 group-answer skill 答疑。\n"
        f"群里有这么一个问题：{q}\n\n"
        f"{image_hint}"
        f"以下是群里最近的对话上下文（可能已有人回答，注意综合判断）：\n{context}\n\n"
        f"FAQ 知识库文件路径：{FAQ_PATH}\n"
        f"先读取 FAQ 查知识库，命中直接引用；未命中再分析 {SOURCE_REPO} 源码。\n"
        f"如需给同事发 WeLink 消息：curl -X POST http://127.0.0.1:{CALLBACK_PORT}/send "
        f'-d \'{{"account":"拼音首字母+工号","text":"内容"}}\'（仅用于通知第三方，不要回复提问者）\n'
        f"最终只输出可直接发回群里的极简回答（100 字以内，最多 2 句话，不要列表）。"
    )
    out = call_codeagent_with_session(prompt, chat_key or f"g:{GROUP_ID}")
    answer = extract_final_reply(out)
    if not answer:
        return "抱歉，我暂时没能生成回答，请稍后再试。", False
    if len(answer) > MAX_REPLY_LEN:
        answer = answer[:MAX_REPLY_LEN] + "…"
    return answer, False

def save_image_base64(image_base64: str, image_name: str) -> str:
    if not image_base64:
        return ""
    out_dir = BASE_DIR / "images"
    out_dir.mkdir(exist_ok=True)
    safe_name = "".join(c for c in image_name if c.isalnum() or c in "._-") or "image.png"
    local_path = out_dir / safe_name
    try:
        local_path.write_bytes(b64.b64decode(image_base64))
        print(f"[{now()}] 图片已保存: {local_path}")
        return str(local_path)
    except Exception as e:
        print(f"[{now()}] 图片 base64 解码失败: {e}")
        return ""


# ══════════════════════════════════════════════════════════
# 意图路由
# ══════════════════════════════════════════════════════════

def match_command(text: str) -> str | None:
    """规则匹配命令前缀，命中返回标签，未命中返回 None。"""
    for pattern, label in COMMAND_RULES:
        if re.search(pattern, text.strip(), re.IGNORECASE):
            return label
    return None

ROUTER_PROMPT_TEMPLATE = (
    "你是意图分类器。把下面这条群聊消息分类到唯一一个标签：\n"
    "qa | chitchat | codehub | onebox | wiki | help | log_analysis\n"
    "分类标准：\n"
    "- chitchat: 问候、感谢、闲聊、情绪表达、无实质技术问题\n"
    "- codehub: 提到 MR/合并请求/CR/pipeline/流水线/codehub\n"
    "- onebox: 提到 OneBox/云盘/云空间/上传下载文件\n"
    "- wiki: 提到 wiki/WIKI/文档/知识库文档\n"
    "- help: 问你能做什么/帮助菜单\n"
    "- log_analysis: 用户明确要求分析日志、日志包、日志压缩包、日志截图\n"
    "- qa: 其它技术问题（默认）\n"
    "只输出一个标签，不要任何解释。\n\n"
    "消息：{question}\n"
    "最近上下文：{context}\n"
    "标签："
)

def classify_intent(question: str, context: str = "") -> str:
    """LLM 路由：调 codeagent -p 做轻量分类，返回标签。失败默认 qa。"""
    prompt = ROUTER_PROMPT_TEMPLATE.format(question=question[:300], context=context[:200])
    out = run_cmd([CODEAGENT, "-p", prompt], timeout=ROUTER_TIMEOUT)
    return _parse_router_label(out)

def _parse_router_label(stdout: str) -> str:
    """从路由输出中提取第一个有效标签，失败返回 qa。"""
    text = re.sub(r"\x1b\[[0-9;]*m", "", stdout or "")
    for tok in re.findall(r"[A-Za-z]+", text):
        low = tok.lower()
        if low in VALID_LABELS:
            return low
    return "qa"


# ══════════════════════════════════════════════════════════
# 多能力 Handler
# ══════════════════════════════════════════════════════════

HELP_TEXT = (
    "🤖【EA_bot 能力清单】\n"
    "  •  发送技术问题 → 查 FAQ 知识库 + 分析 codeagent 源码答疑\n"
    "  • /help → 显示本菜单\n"
    "  • /codehub <操作> or 自然语言 → 查 CodeHub MR/CR/流水线\n"
    "  • /onebox <操作> or 自然语言 → 操作 OneBox 云空间文件\n"
    "  • /wiki <查询> or 自然语言 → 读取/搜索 WIKI 文档\n"
    "  • /日志分析 <问题描述> + 日志包/截图 → 分析 codeagent 日志压缩包，"
    "请用/12345-log package打包codeagent日志压缩包。以前述格式发送即可分析。\n"
    "  • 闲聊/问候 → 直接回复\n"
    "  群聊请 @我，私聊直接发消息\n"
    "  具体wiki请看简介链接"
)

def handle_help(question, context, image_path, chat_key, sender, bot):
    return HandlerResult(HELP_TEXT, from_kb=True, write_kb=False)

def handle_chitchat(question, context, image_path, chat_key, sender, bot):
    """闲聊：codeagent -p + 闲聊 prompt，不查 FAQ/不分析源码。也支持发消息。"""
    prompt = (
        f"请使用 chitchat skill 回应。\n"
        f"群成员说：{question}\n"
        f"最近对话：{context[:300]}\n"
        "用 1-2 句话自然回应，像群里的同事一样，不要列要点，不要分析源码，不要查 FAQ。\n"
        f"如需给指定同事发 WeLink 消息（例如通知检视、提醒加分等），用 curl 调本地回调接口：\n"
        f'  curl -X POST http://127.0.0.1:{CALLBACK_PORT}/send -H "Content-Type: application/json" '
        f'-d \'{{"account":"<WeLink账号>","text":"<消息内容>"}}\'\n'
        "注意：account 必须是完整 WeLink 账号（姓名拼音首字母+工号，如曹俊=c00949692，梁田=l00951924），"
        "不能只传纯工号，否则消息会退回 bot 自己。\n"
        "⚠️ curl 回调仅用于给第三方同事发通知，不要用来回复提问者本人；对提问者的回答通过正常输出返回即可。\n"
        f"如需查 CodeHub MR/CR/流水线，可调用 codehub-skill；如需操作 OneBox 文件，可调用 onebox-cli skill；"
        f"如需读 WIKI 文档，可调用 wiki-cli skill。"
    )
    out = call_codeagent_with_session(prompt, chat_key or f"g:{GROUP_ID}")
    answer = extract_final_reply(out) or "收到～"
    if len(answer) > MAX_REPLY_LEN:
        answer = answer[:MAX_REPLY_LEN] + "…"
    return HandlerResult(answer, from_kb=True, write_kb=False)

def _strip_command_prefix(text: str, intent: str) -> str:
    """去掉 /codehub 等命令前缀。"""
    stripped = re.sub(rf"^/{intent}\s*", "", text.strip(), flags=re.IGNORECASE).strip()
    return stripped or text

def handle_skill_intent(intent: str, question: str, context: str, chat_key: str):
    """通用 skill handler：让 codeagent 自动调用对应 skill。"""
    skill_name = SKILL_NAMES.get(intent, intent)
    user_cmd = _strip_command_prefix(question, intent)
    prompt = (
        f"请使用 {skill_name} skill 完成以下操作：{user_cmd}\n"
        f"最近对话：{context[:200]}\n"
        "你可以执行多步操作（查 MR、分析门禁、发通知等）。\n"
        f"如需给指定同事发 WeLink 消息，用 curl 调本地回调接口：\n"
        f'  curl -X POST http://127.0.0.1:{CALLBACK_PORT}/send -H "Content-Type: application/json" '
        f'-d \'{{"account":"<WeLink账号>","text":"<消息内容>"}}\'\n'
        "注意：account 必须是完整 WeLink 账号（姓名拼音首字母+工号，如曹俊=c00949692，梁田=l00951924），"
        "不能只传纯工号，否则消息会退回 bot 自己。\n"
        "⚠️ curl 回调仅用于给第三方同事发通知，不要用来回复提问者本人；对提问者的回答通过正常输出返回即可。\n"
        "操作完成后，只输出可直接发回群里的极简结果（200字以内）。操作失败则简短说明原因。"
    )
    out = call_codeagent_with_session(prompt, chat_key or f"g:{GROUP_ID}", timeout=ANSWER_TIMEOUT * 2)
    answer = extract_final_reply(out) or "操作未能完成，请稍后再试。"
    if len(answer) > MAX_REPLY_LEN:
        answer = answer[:MAX_REPLY_LEN] + "…"
    return HandlerResult(answer, from_kb=True, write_kb=False)

def handle_codehub(question, context, image_path, chat_key, sender, bot):
    return handle_skill_intent("codehub", question, context, chat_key)

def handle_onebox(question, context, image_path, chat_key, sender, bot):
    return handle_skill_intent("onebox", question, context, chat_key)

def handle_wiki(question, context, image_path, chat_key, sender, bot):
    return handle_skill_intent("wiki", question, context, chat_key)


# ══════════════════════════════════════════════════════════
# 自动修复 Handler（/autofix，顺序批处理反馈表问题）
# ══════════════════════════════════════════════════════════

AUTOFIX_SCRIPT = BASE_DIR / "scripts" / "auto_fix.ps1"

def _parse_autofix_args(question: str) -> tuple[list[str], str]:
    """解析 /autofix 附带参数，返回 (传给脚本的参数列表, 给用户的说明)。

    支持：/autofix 5（本轮最多 5 条）、/autofix --row 26（只处理该行）、
    /autofix --dry-run（只分诊不回写）、/autofix --login（一次性登录 OneBox）。
    """
    text = re.sub(r"^/autofix\b|^/自动修复\b", "", question, flags=re.IGNORECASE).strip()
    args: list[str] = []
    notes: list[str] = []
    if re.search(r"--login|登录", text, flags=re.IGNORECASE):
        # 登录模式不跑修复，其它参数无意义
        return ["-LoginOnly"], "（一次性登录）"
    if re.search(r"--dry-run|-whatif|干跑", text, flags=re.IGNORECASE):
        args += ["-WhatIf"]
        notes.append("干跑")
    if re.search(r"--no-mr|不提MR", text, flags=re.IGNORECASE):
        args += ["-NoMR"]
        notes.append("不提MR")
    if re.search(r"--no-write|不回写", text, flags=re.IGNORECASE):
        args += ["-NoWrite"]
        notes.append("不回写")
    nums = [t for t in text.split() if re.fullmatch(r"\d+", t)]
    row_tok = re.search(r"--row[=\s]+(\d+)", text)
    if row_tok:
        args += ["-Row", row_tok.group(1)]
        notes.append(f"仅行 {row_tok.group(1)}")
        rest = [n for n in nums if n != row_tok.group(1)]
    else:
        rest = nums
    if rest:
        args += ["-MaxItems", rest[0]]
        notes.append(f"最多 {rest[0]} 条")
    return args, ("（" + "，".join(notes) + "）" if notes else "")

def handle_autofix(question, context, image_path, chat_key, sender, bot):
    """触发反馈表自动修复流水线。后台子进程跑 auto_fix.ps1，
    逐行读取 @@PROGRESS@@ 输出实时转群消息，不阻塞机器人主循环。"""
    if not AUTOFIX_SCRIPT.exists():
        return HandlerResult(f"auto_fix.ps1 不存在: {AUTOFIX_SCRIPT}", from_kb=True, write_kb=False)
    if bot is None or bot._loop is None:
        return HandlerResult("机器人实例不可用，无法启动自动修复", from_kb=True, write_kb=False)

    # 已在跑则拒绝（单实例互斥）
    if getattr(bot, "_autofix_proc", None) and bot._autofix_proc.poll() is None:
        return HandlerResult("自动修复已在进行中，请等待本轮完成（每条处理完都会实时汇报）", from_kb=True, write_kb=False)

    # 目标会话（群或私聊），进度消息发回这里
    if chat_id_is_group(chat_key):
        reply_to = chat_key[2:]   # 群聊 g:{groupId} → groupId
    else:
        reply_to = sender         # 私聊 p:{sender} → 发送者工号

    extra_args, args_note = _parse_autofix_args(question)
    cmd = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
           "-File", str(AUTOFIX_SCRIPT),
           "-RepoDir", SOURCE_REPO,
           "-Codeagent", CODEAGENT,
           "-CaCert", CODEAGENT_CA_CERT or ""] + extra_args

    import subprocess
    import threading

    def _run():
        sent_any = False
        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, encoding="utf-8", errors="replace",
                cwd=str(BASE_DIR),
            )
            bot._autofix_proc = proc
            for line in proc.stdout:
                line = line.strip()
                if not line:
                    continue
                if line.startswith("@@PROGRESS@@"):
                    try:
                        p = json.loads(line[len("@@PROGRESS@@"):])
                        msg = p.get("msg", "")
                        if msg:
                            sent_any = True
                            asyncio.run_coroutine_threadsafe(
                                bot.send_group_message(msg, reply_to), bot._loop)
                    except Exception as e:
                        print(f"[{now()}] autofix 进度解析失败: {e}")
                else:
                    # 非 progress 行写日志（含启动/汇总）
                    print(f"[autofix] {line}")
            proc.wait()
            tail = f"自动修复进程退出（code={proc.returncode}）"
            print(f"[{now()}] {tail}")
            # 脚本内部失败已通过 stage=fail 汇报过，这里只补报没有收到任何进度的情况
            if proc.returncode != 0 and not sent_any:
                asyncio.run_coroutine_threadsafe(
                    bot.send_group_message(
                        f"⚠️ {tail}，详见日志 %TEMP%\\ea_autofix\\ 下 run_*.log", reply_to),
                    bot._loop)
        except Exception as e:
            print(f"[{now()}] autofix 执行异常: {e}")
            try:
                asyncio.run_coroutine_threadsafe(
                    bot.send_group_message(f"⚠️ 自动修复异常: {e}", reply_to), bot._loop)
            except Exception:
                pass
        finally:
            bot._autofix_proc = None

    bot._autofix_proc = None
    threading.Thread(target=_run, daemon=True, name="autofix").start()
    return HandlerResult(
        f"🚀 自动修复流水线已启动{args_note}：按行号顺序处理反馈表中"
        "「状态空 + L 列空」的问题，每条完成立即汇报"
        "（bug→修复+提MR+回写L列；非bug→跳过修复只回写结论）。\n"
        "浏览器全程在后台无窗口运行，不会弹窗；源码仓需干净并停在目标基线分支。\n"
        "首次使用或登录过期时，发送 /autofix --login 扫码登录一次即可。",
        from_kb=True, write_kb=False)


def chat_id_is_group(chat_key: str) -> bool:
    return chat_key.startswith("g:")


# ══════════════════════════════════════════════════════════
# 日志分析 Handler
# ══════════════════════════════════════════════════════════

def _extract_zip(zip_path: str) -> str:
    """解压 zip 到临时目录，返回目录路径。失败返回空字符串。"""
    import zipfile
    import tempfile
    try:
        extract_dir = tempfile.mkdtemp(prefix="log_analysis_")
        with zipfile.ZipFile(zip_path, "r") as zf:
            zf.extractall(extract_dir)
        print(f"[{now()}] 日志包已解压: {zip_path} → {extract_dir}")
        return extract_dir
    except Exception as e:
        print(f"[{now()}] 解压失败: {e}")
        return ""

def handle_log_analysis(question, context, image_path, chat_key, sender, bot):
    """日志分析：下载的 zip 自动解压，传路径让 LLM 自行读取分析。
    每次 /日志分析+文件 开新 session，后续追问复用同一 session。
    """
    ck = chat_key or f"g:{GROUP_ID}"
    has_command = bool(re.match(r"^/(日志分析|log)\b", question.strip(), re.IGNORECASE))

    # 判断是首次分析还是后续追问
    is_followup = False
    existing = bot._log_analysis_sessions.get(ck) if bot else None
    if existing and time.time() - existing["ts"] < 600:  # 10 分钟内有效
        is_followup = not has_command  # 有命令前缀 = 新分析，无命令 = 追问
    elif existing:
        del bot._log_analysis_sessions[ck]

    if has_command:
        user_cmd = re.sub(r"^/(日志分析|log)\s*", "", question.strip(), flags=re.IGNORECASE).strip()
        if not user_cmd:
            user_cmd = "请分析日志中的异常和问题根因"
    else:
        user_cmd = question.strip()
        if not user_cmd:
            user_cmd = "请继续分析"

    attachment_hint = ""
    if image_path:
        if image_path.lower().endswith(".zip"):
            extract_dir = _extract_zip(image_path)
            if extract_dir:
                attachment_hint = (
                    f"用户上传了一个日志压缩包，已解压到：{extract_dir}\n"
                    f"请用 Read/Grep/Bash 工具逐个读取以下关键文件进行分析：\n"
                    f"- debug/*.txt — 调试日志（关注 ERROR/WARN/异常堆栈/启动失败）\n"
                    f"- projects/*/*.jsonl — 会话记录（关注工具调用、assistant 回复）\n"
                    f"- projects/*/observability/obs.jsonl — 可观测性事件（context-prune、context-snapshot）\n"
                    f"- projects/*/*.feedback.jsonl — 用户反馈记录\n"
                    f"- ui-freeze/*.jsonl — UI 冻结报告（关注调用栈和卡顿时长）\n"
                    f"- projects/*/market-installed.json — 已安装插件清单\n"
                    f"先用 Bash `find {extract_dir} -type f` 列出所有文件，再逐个深入分析。\n\n"
                )
            else:
                attachment_hint = f"用户上传了一个 zip 文件但解压失败，原始文件路径：{image_path}\n请用 Read 工具尝试读取。\n\n"
        else:
            attachment_hint = f"用户上传了日志截图，文件路径：{image_path}\n请用 Read 工具查看图片内容并分析。\n\n"

    if is_followup:
        prompt = (
            f"用户追问：{user_cmd}\n\n"
            f"请基于之前的日志分析结果继续回答，保持上下文连贯。"
        )
    else:
        prompt = (
            f"请分析以下日志问题：{user_cmd}\n\n"
            f"{attachment_hint}"
            f"日志包通常包含：\n"
            f"- debug/*.txt — 调试日志（ERROR/WARN/启动失败/鉴权等）\n"
            f"- projects/*/*.jsonl — 会话记录（工具调用链、assistant 回复）\n"
            f"- projects/*/observability/obs.jsonl — 可观测性事件（context-prune、token 用量）\n"
            f"- projects/*/*.feedback.jsonl — 用户反馈\n"
            f"- ui-freeze/*.jsonl — UI 冻结报告（调用栈、卡顿时长）\n"
            f"- projects/*/market-installed.json — 已安装插件\n\n"
            f"codeagent 源码路径：{BASE_DIR / 'CodeAgentCLI'}，可结合源码定位根因。\n\n"
            f"如需给同事发 WeLink 消息：curl -X POST http://127.0.0.1:{CALLBACK_PORT}/send "
            f'-d \'{{"account":"拼音首字母+工号","text":"内容"}}\'（仅用于通知第三方，不要回复提问者）\n'
            f"输出要求：用通俗易懂的语言写分析报告，不要用 markdown 格式（不写#标题、不写代码块、不用表格），"
            f"直接用纯文本和编号列表，重点突出结论，不要大段罗列日志原文。"
        )

    # 首次分析：开新 session；追问：复用 session。CWD 保持 CODEAGENT_CWD 不变
    if is_followup and existing:
        sess = existing["session_id"]
        out = run_cmd([CODEAGENT, "-p", "--sessions", sess, prompt], timeout=ANSWER_TIMEOUT * 3)
    else:
        # 新分析：不传 --sessions，让 codeagent 创建新会话
        out = run_cmd([CODEAGENT, "-p", prompt], timeout=ANSWER_TIMEOUT * 3)
        new_sess = _find_latest_session_id()
        if new_sess and bot:
            bot._log_analysis_sessions[ck] = {"session_id": new_sess, "ts": time.time()}
            print(f"[{now()}] 日志分析新会话: {ck} → {new_sess}")

    answer = extract_final_reply(out) or "日志分析未能完成，请稍后再试。"
    return HandlerResult(answer, from_kb=True, write_kb=False)

def _unpack_result(r):
    """兼容旧 2-tuple 和新 HandlerResult。"""
    if isinstance(r, HandlerResult):
        return r.answer, r.from_kb, r.write_kb
    return r[0], r[1], True

INTENT_HANDLERS = {
    "help": "handle_help",
    "chitchat": "handle_chitchat",
    "codehub": "handle_codehub",
    "onebox": "handle_onebox",
    "wiki": "handle_wiki",
    "log_analysis": "handle_log_analysis",
    "autofix": "handle_autofix",
    "qa": "answer_question",
}


# ══════════════════════════════════════════════════════════
# 消息解析（WS 推送格式）
# ══════════════════════════════════════════════════════════

def strip_bot_mention(text: str) -> str:
    for name in BOT_MENTION_NAMES:
        text = re.sub(rf"@?\s*{re.escape(name)}\s*", "", text)
    return text.strip()

def is_mentioned(text: str) -> bool:
    """检查消息文本是否 @ 了机器人。"""
    return any(name in text for name in BOT_MENTION_NAMES)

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

    return {"sender": sender, "groupId": group_id, "text": text, "msgId": msg_id, "quoted_content": quoted_content}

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


# ══════════════════════════════════════════════════════════
# 上下文
# ══════════════════════════════════════════════════════════

def recent_context(n: int = CONTEXT_WINDOW, chat_key: str = "") -> str:
    """取最近 n 条聊天记录（按 chat_key 隔离：群聊 g:{groupId}，私聊 p:{sender}）。"""
    path = RECORDS_DIR / "chat.jsonl"
    if not path.exists():
        return ""
    lines = []
    with open(path, "r", encoding="utf-8", errors="ignore") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except Exception:
                continue
            # 上下文隔离：只取同一会话（群/私聊）的记录
            if rec.get("chatKey", "") != chat_key:
                continue
            lines.append(rec)
    ctx = lines[-n:]
    msgs = []
    for rec in ctx:
        c = rec.get("content", "")
        if c.startswith('{"cardContext') or c.startswith('{"cardType'):
            continue
        msgs.append(f"{rec.get('sender', '?')}: {c}")
    return "\n".join(msgs)


# ══════════════════════════════════════════════════════════
# WeLinkBot.exe 进程管理
# ══════════════════════════════════════════════════════════

def _ws_port_listening() -> bool:
    """检测 WS 端口是否已在监听（WeLinkBot 已启动）。"""
    import socket
    host = "127.0.0.1"
    port = 4080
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

def start_welinkbot() -> subprocess.Popen | None:
    """启动 WeLinkBot.exe（如果配置了且存在且端口未占用）。"""
    if _ws_port_listening():
        print(f"[{now()}] WS 端口已监听，WeLinkBot 已在运行，跳过启动")
        return None
    if not WELINKBOT_EXE or not Path(WELINKBOT_EXE).exists():
        print(f"[{now()}] WeLinkBot.exe 未配置或不存在: {WELINKBOT_EXE}，假设已手动启动")
        return None
    print(f"[{now()}] 启动 WeLinkBot: {WELINKBOT_EXE}")
    try:
        proc = subprocess.Popen(
            [WELINKBOT_EXE],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL, creationflags=0x00000008,  # DETACHED_PROCESS
        )
        print(f"[{now()}] WeLinkBot 已启动 (PID={proc.pid})，等待 WS 就绪...")
        time.sleep(5)  # 等 exe 初始化 WS server
        return proc
    except Exception as e:
        print(f"[{now()}] WeLinkBot 启动失败: {e}")
        return None


# ══════════════════════════════════════════════════════════
# WS 客户端（核心）
# ══════════════════════════════════════════════════════════

class WSBot:
    def __init__(self):
        self.ws = None
        self.authenticated = False
        self.running = False
        # 消息去重：5秒内相同 sender+text 只处理一次
        self._recent = {}  # key -> timestamp
        self._dedup_window = 5.0
        # codeagent 串行化（防并发 EBADF）
        self._answer_sem = asyncio.Semaphore(1)
        # 消息聚合：按 sender 攒 1 秒内的消息，避免文本+图片被拆成两次回答
        self._msg_buffers: dict[str, list[dict]] = {}
        self._msg_timers: dict[str, asyncio.TimerHandle] = {}
        self._batch_debounce = 3.0
        # 日志分析：用户先发 /日志分析 文本，后发文件，间隔可能很长
        # pending_log_analysis: {sender: {"question": str, "ts": float}}
        self._pending_log_analysis: dict[str, dict] = {}
        # 日志分析会话：每次 /日志分析+文件 开新 session，后续追问复用同一 session
        # _log_analysis_sessions: {chat_key: {"session_id": str, "ts": float}}
        self._log_analysis_sessions: dict[str, dict] = {}
        # 自动修复：后台子进程句柄（单实例互斥）+ 主事件循环引用（供工作线程回群消息）
        self._autofix_proc = None
        self._loop = None

    def _is_duplicate(self, sender: str, text: str) -> bool:
        key = f"{sender}:{text[:100]}"
        t = time.time()
        # 清理过期
        self._recent = {k: v for k, v in self._recent.items() if t - v < self._dedup_window}
        if key in self._recent:
            return True
        self._recent[key] = t
        return False

    async def send_action(self, action: str, params: dict) -> dict | None:
        """通过 WS 发送 action（发消息/下载文件等），返回响应或 None。"""
        if not self.ws or not self.authenticated:
            print(f"[{now()}] WS 未连接/未认证，跳过 action={action}")
            return None
        msg = {"type": "action", "action": action, "params": params}
        try:
            await self.ws.send(json.dumps(msg, ensure_ascii=False))
            return None  # 响应异步到达，不在这里等
        except Exception as e:
            print(f"[{now()}] WS send_action 失败: {e}")
            return None

    async def send_group_message(self, text: str, group_id: str) -> bool:
        """发消息到群。优先用 im_send_text_message_to_single（纯文本），失败再试 im_send_msg。"""
        print(f"[{now()}] 发群消息: receiver={group_id} text={text[:60]}...")
        # 先用 im_send_text_message_to_single（account + text）
        await self.send_action("im_send_text_message_to_single", {"account": group_id, "text": text})
        return True

    async def download_file(self, um_url: str, access_code: str, filename: str) -> str:
        """通过 WS action 下载文件到本地，返回本地路径。"""
        print(f"[{now()}] 下载文件: {filename}")
        # im_download_file 返回 {result: "本地路径"}
        # WS action 的响应异步到达，这里用 Future 等待
        self._pending_action = asyncio.get_event_loop().create_future()
        await self.send_action("im_download_file", {
            "umUrl": um_url,
            "umPlainAccessCode": access_code,
            "fileName": filename,
        })
        try:
            result = await asyncio.wait_for(self._pending_action, timeout=30)
            return result.get("result", "") if isinstance(result, dict) else ""
        except (asyncio.TimeoutError, AttributeError):
            print(f"[{now()}] 下载文件超时")
            return ""

    async def handle_message(self, parsed: dict):
        """处理一条收到的群消息。"""
        sender = parsed["sender"]
        group_id = parsed["groupId"]
        text = parsed["text"]
        msg_id = parsed["msgId"]

        # 会话隔离 key：群聊 g:{groupId}，私聊 p:{sender}
        chat_key = f"g:{group_id}" if group_id and group_id != "0" else f"p:{sender}"

        # 记录群聊
        log_msg(sender, text, msg_id, chat_key)

        # 跳过机器人自己的消息（防自激循环）。WeLink 推送的 sender 大小写不稳定
        # （配置 p_AutoFixBot vs 实际 p_autofixbot），必须忽略大小写比较。
        if SELF_SENDER and sender.lower() == SELF_SENDER.lower():
            return
        if text.startswith("🤖【EA_bot】") or text.startswith("【EA_bot】"):
            return

        # 群消息需要 @，私聊（groupId 为空或 "0"）不需要 @
        is_private = not group_id or group_id == "0"
        if not is_private and not is_mentioned(text):
            return

        # 去重
        if self._is_duplicate(sender, text):
            print(f"[{now()}] 重复消息跳过: {sender} → {text[:50]}")
            return

        # 提取问题
        is_image_msg = "/:um_begin" in text and "|Img|" in text
        is_file_msg = "/:um_begin" in text and "|File|" in text
        if "/:um_begin" in text:
            # debounce 合并后，文本可能在 /:um_begin 之前（如 "/日志分析 ... /:um_begin{...}/:um_end"）
            # 需同时保留命令前缀（/:um_begin 之前）和图片说明（/:um_end 之后）
            um_idx = text.find("/:um_begin")
            before_um = strip_bot_mention(text[:um_idx]).strip()
            after_um = strip_bot_mention(image_text_part(text)).strip()
            question = (before_um + " " + after_um).strip()
        else:
            question = strip_bot_mention(text)
        if not question:
            if is_image_msg:
                question = "请分析这张图片"
            elif is_file_msg:
                _, _, fname = parse_image_from_content(text)
                question = f"请分析这个文件：{fname}" if fname else "请分析这个文件"
            else:
                question = ""

        print(f"[{now()}] 被@，开始答疑: sender={sender} q={question[:60]}")

        # 图片/文件消息处理：都下载到本地，传路径给 LLM
        image_path = ""
        if "/:um_begin" in text:
            um_url, access_code, filename = parse_image_from_content(text)
            if um_url:
                image_path = await self.download_file(um_url, access_code, filename)
                if not image_path:
                    print(f"[{now()}] 图片下载失败，跳过")
                    return
                if not question or all(n in question for n in BOT_MENTION_NAMES):
                    question = "请分析这张图片"

        # 日志分析两步处理：文本先到没文件 → 存住等文件；文件后到没命令 → 查是否有待处理
        cmd = match_command(question)
        if cmd == "log_analysis" and not image_path:
            # /日志分析 来了但没文件 → 存住，提示用户发文件
            self._pending_log_analysis[sender] = {"question": question, "ts": time.time()}
            print(f"[{now()}] 日志分析等待文件: sender={sender}")
            wait_msg = "🤖【EA_bot】请发送日志压缩包（zip）或截图，我将为您分析。"
            if group_id and group_id != "0":
                await self.send_group_message(wait_msg, group_id)
            else:
                await self.send_group_message(wait_msg, sender)
            return
        if not cmd and image_path and sender in self._pending_log_analysis:
            # 文件来了，且该用户有待处理的 /日志分析 → 合并
            pending = self._pending_log_analysis.pop(sender)
            if time.time() - pending["ts"] < 300:  # 5 分钟内有效
                question = pending["question"]
                print(f"[{now()}] 文件与待处理日志分析合并: sender={sender} q={question[:60]}")
            else:
                del self._pending_log_analysis[sender]

        # 上下文（按 chat_key 隔离：群聊/私聊互不干扰）
        context = recent_context(chat_key=chat_key)

        # 引用回复：把被引用的消息作为额外上下文注入（分隔开）
        quoted = parsed.get("quoted_content", "")
        if quoted:
            context = f"【用户引用的消息】\n{quoted}\n【用户引用的消息结束】\n\n{context}"

        # 意图路由
        loop = asyncio.get_event_loop()
        if self._loop is None:
            self._loop = loop   # 供 autofix 等后台线程 run_coroutine_threadsafe 回群消息
        intent = "qa"
        if ENABLE_ROUTER:
            intent = match_command(question) or "qa"
            if intent == "qa":
                # 检查是否有活跃的日志分析会话（10 分钟内），有则延续
                existing_log = self._log_analysis_sessions.get(chat_key)
                if existing_log and time.time() - existing_log["ts"] < 600:
                    intent = "log_analysis"
                    print(f"[{now()}] 延续日志分析会话: {chat_key}")
                else:
                    async with self._answer_sem:
                        intent = await loop.run_in_executor(None, classify_intent, question, context)
            handler_name = INTENT_HANDLERS.get(intent, "answer_question")
            handler = globals()[handler_name]
            print(f"[{now()}] 意图路由: {intent} → {handler_name}")
        else:
            handler = answer_question

        # 日志分析：先发一条"请稍候"提示，因为分析耗时较长
        if intent == "log_analysis":
            wait_msg = "🤖【EA_bot】日志分析需要一些时间，敬请耐心等待…"
            if group_id and group_id != "0":
                await self.send_group_message(wait_msg, group_id)
            else:
                await self.send_group_message(wait_msg, sender)

        # 执行 handler（串行化，在线程池里跑阻塞的 subprocess）
        async with self._answer_sem:
            result = await loop.run_in_executor(
                None, handler, question, context, image_path, chat_key, sender, self
            )

        # 统一后处理
        answer, from_kb, write_kb_flag = _unpack_result(result)
        if write_kb_flag and not from_kb and "抱歉" not in answer:
            write_kb(question, answer)

        # 记录问答
        log_qa(sender, question, answer, from_kb, chat_key)

        # 发回复：群消息回群，私聊回私聊（用 sender 工号）
        reply = format_group_reply(question, answer, intent)
        if group_id and group_id != "0":
            receiver_id = group_id
        else:
            receiver_id = sender  # 私聊：用发送者工号
        await self.send_group_message(reply, receiver_id)

        print(f"[{now()}] 处理完成: intent={intent} q={question[:40]} a={answer[:40]}")

    async def _safe_handle(self, parsed: dict):
        """handle_message 的安全包装，捕获异常。"""
        try:
            await self.handle_message(parsed)
        except Exception as e:
            print(f"[{now()}] [消息处理异常] {e}")

    async def _on_raw_message(self, raw_data: str):
        """处理 WS 收到的原始消息。"""
        # 调试：打印所有收到的 WS 原始消息（前 800 字符）
        print(f"[{now()}] [WS 收到] {raw_data[:800]}")
        try:
            msg = json.loads(raw_data)
        except json.JSONDecodeError:
            print(f"[{now()}] [WS] 非 JSON 消息，跳过")
            return

        # 认证响应
        if msg.get("type") == "auth":
            if msg.get("success"):
                self.authenticated = True
                print(f"[{now()}] [WS] 认证成功，开始监听消息")
            else:
                print(f"[{now()}] [WS] 认证失败: {msg.get('error', '未知')}")
            return

        # action 响应（下载文件等）：type="response"
        if msg.get("type") == "response":
            fut = getattr(self, "_pending_action", None)
            if fut and not fut.done():
                fut.set_result(msg.get("result") or msg)
            return

        # WeLink 消息推送：按 sender 聚合 1 秒内的消息，避免文本+图片被拆成两次回答
        if msg.get("type") == "weLinkMessage":
            parsed = parse_ws_message(msg)
            if parsed:
                self._buffer_message(parsed)
            return

    def _buffer_message(self, parsed: dict):
        """按 sender 攒消息，1 秒后统一处理。"""
        sender = parsed["sender"]
        buf = self._msg_buffers.setdefault(sender, [])
        buf.append(parsed)
        # 重置 debounce 定时器
        old = self._msg_timers.pop(sender, None)
        if old:
            old.cancel()
        loop = asyncio.get_event_loop()
        self._msg_timers[sender] = loop.call_later(
            self._batch_debounce,
            lambda s=sender: asyncio.create_task(self._flush_batch(s))
        )

    async def _flush_batch(self, sender: str):
        """1 秒到期，合并该 sender 的所有缓冲消息，一次性处理。"""
        msgs = self._msg_buffers.pop(sender, [])
        self._msg_timers.pop(sender, None)
        if not msgs:
            return
        # 合并：文本消息拼成 question，图片消息取第一个
        text_parts = []
        image_parsed = None
        last_parsed = msgs[-1]  # 用最后一条的元数据（groupId, msgId 等）
        for m in msgs:
            t = m["text"]
            if "/:um_begin" in t:
                image_parsed = m
                caption = image_text_part(t)
                if caption:
                    text_parts.append(caption)
            else:
                text_parts.append(t)
        # 构建合并后的 parsed
        combined = dict(last_parsed)
        combined["text"] = " ".join(p for p in text_parts if p)
        if image_parsed:
            combined["text"] = (combined["text"] + " " + image_parsed["text"]).strip()
        asyncio.create_task(self._safe_handle(combined))

    async def connect(self):
        """连接 WS 并持续监听。断线 5 秒重连。"""
        self.running = True
        while self.running:
            try:
                print(f"[{now()}] [WS] 连接 {WS_URL}...")
                async with websockets.connect(WS_URL, ping_interval=30, ping_timeout=10) as ws:
                    self.ws = ws
                    self.authenticated = False
                    # 发送认证
                    await ws.send(json.dumps({"type": "auth", "secret": WS_SECRET}))
                    print(f"[{now()}] [WS] 已发送认证，等待响应...")

                    # 持续接收
                    async for raw in ws:
                        await self._on_raw_message(raw)

            except websockets.ConnectionClosed:
                print(f"[{now()}] [WS] 连接关闭")
            except ConnectionRefusedError:
                print(f"[{now()}] [WS] 连接被拒（WeLinkBot 未启动？）")
            except Exception as e:
                print(f"[{now()}] [WS] 错误: {e}")
            finally:
                self.ws = None
                self.authenticated = False

            if self.running:
                print(f"[{now()}] [WS] 5 秒后重连...")
                await asyncio.sleep(5)

    def stop(self):
        self.running = False
        if self.ws:
            asyncio.ensure_future(self.ws.close())


# ══════════════════════════════════════════════════════════
# 主入口
# ══════════════════════════════════════════════════════════

async def handle_callback_send(request):
    """HTTP 回调：codeagent 通过 curl POST 发消息给指定人。

    account 必须传完整 WeLink 账号（拼音首字母+工号，如 l00951924），
    不能传纯工号。WS im_send_text_message_to_single 的 account 参数需要
    WeLink 账号格式，传纯工号会导致消息退回 bot 自己。
    """
    try:
        # 兼容非 UTF-8 请求体：Windows curl 可能发 GBK
        raw = await request.read()
        try:
            data = json.loads(raw.decode("utf-8"))
        except UnicodeDecodeError:
            data = json.loads(raw.decode("gbk", errors="replace"))
        account = data.get("account", "").strip()
        text = data.get("text", "").strip()
        if not account or not text:
            return web.json_response({"ok": False, "error": "account and text required"}, status=400)
        bot = request.app["bot"]
        await bot.send_group_message(text, account)
        print(f"[{now()}] [回调] 已发送给 {account}: {text[:60]}")
        return web.json_response({"ok": True})
    except Exception as e:
        print(f"[{now()}] [回调] 发送失败: {e}")
        return web.json_response({"ok": False, "error": str(e)}, status=500)

async def start_callback_server(bot: "WSBot"):
    """启动 HTTP 回调服务，让 codeagent 能通过 curl 发消息。"""
    if web is None:
        print(f"[{now()}] [回调] aiohttp 未安装，跳过 HTTP 回调服务")
        return None
    app = web.Application()
    app["bot"] = bot
    app.router.add_post("/send", handle_callback_send)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", CALLBACK_PORT)
    await site.start()
    print(f"[{now()}] [回调] HTTP 服务监听 http://127.0.0.1:{CALLBACK_PORT}/send")
    return runner


async def main():
    print(f"[{now()}] ═══ EA_bot 单进程 WS 架构启动 ═══")
    print(f"[{now()}] 群: {GROUP_ID}")
    print(f"[{now()}] WS: {WS_URL}")
    print(f"[{now()}] sessions: {len(STATE.get('sessions', {}))} 个聊天会话")
    print(f"[{now()}] source_repo: {SOURCE_REPO}")

    # 启动 WeLinkBot.exe
    bot_proc = start_welinkbot()

    # 启动 WS 客户端
    bot = WSBot()
    # 启动 HTTP 回调服务（与 WS 并行）
    callback_runner = await start_callback_server(bot)
    try:
        await bot.connect()
    except KeyboardInterrupt:
        print(f"\n[{now()}] 机器人已停止")
    finally:
        if callback_runner:
            await callback_runner.cleanup()
        bot.stop()

if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print(f"\n[{now()}] 已退出")
        sys.exit(0)

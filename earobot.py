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
import threading
import time
import uuid
from collections import namedtuple
from datetime import date, datetime, timedelta
from pathlib import Path

try:
    from aiohttp import web
except ImportError:
    web = None

import agent_client
import schedule_user
import watcher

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
# 配置加载（阶段一切换：eabot.config.ConfigLoader，一次性切换、不双读旧 config.json）
# ══════════════════════════════════════════════════════════

from eabot.config import ConfigLoader, ConfigError
from eabot.validators import valid_account
from eabot import behavior as _behavior

CONFIG_LOADER = ConfigLoader(BASE_DIR)
try:
    # Config 是 frozen dataclass，带 dict 兼容访问（CFG["x"] / CFG.get），
    # 下方既有常量读取零改动；schema 默认值与改造前运行值一致
    CFG = CONFIG_LOADER.load()
except ConfigError as e:
    print(f"❌ 配置加载失败:\n{e}", flush=True)
    sys.exit(2)

# 凭据（原 secrets.json 内容已由 ConfigLoader 合并进 CFG；保持下游 agent_client
# 的 secrets 形参不变）
SECRETS = {k: CFG[k] for k in ("agent_app_id", "agent_api_key") if CFG.get(k)}

# ══════════════════════════════════════════════════════════
# Prompt / 模板外置加载（阶段二：15 处 prompt 从代码移到 prompts/*.md）
# ══════════════════════════════════════════════════════════

from eabot.prompts import PromptStore
from eabot.template import render as _render_tpl

PROMPTS = PromptStore(BASE_DIR)

# 模板目录（templates/reply-formats.json 等）
TEMPLATES_DIR = BASE_DIR / "templates"


def _load_json_tpl(name: str):
    p = TEMPLATES_DIR / name
    try:
        return json.loads(p.read_text(encoding="utf-8-sig"))
    except Exception as e:
        print(f"[模板] ⚠️ {p} 加载失败: {e}")
        return {}

GROUP_ID = CFG["group_id"]  # 默认群（仅作 chat_key 兜底，不再限制响应范围）
# 群白名单：非空时只响应列表内的群；为空则响应所有群
GROUP_IDS = set(str(g) for g in CFG.get("group_ids", []) if str(g).strip())
# WeITSM 内部白名单群：信息红线（MR/CR 等内部信息）在这些群豁免，可正常披露
INTERNAL_GROUP_IDS = set(str(g) for g in CFG.get("internal_group_ids", []) if str(g).strip())
# bot↔bot 防死循环：p_ 开头公共账号在同一会话连续触发回复的轮次上限，
# 超过后停止应答该公共账号，直到有真人（非 p_ 账号）发言重置计数
PUBLIC_SENDER_MAX_ROUNDS = int(CFG.get("public_sender_max_rounds", 5))
# SOURCE_REPO / WELINKBOT_EXE / CODEAGENT_CA_CERT 在下方经 _resolve_local_path 解析（本机路径兼容）
SELF_SENDER = CFG.get("self_sender", "")
ADMIN_ACCT = CFG.get("admin_acct", "")  # 管理员账号：FAQ 合并等系统消息私聊发给该账号
# 机器人显示名（回复模板/防自激共用；L1 策略层，热加载基础就绪）
BOT_DISPLAY_NAME = CFG.get("bot_display_name") or (
    SELF_SENDER[2:] if SELF_SENDER.startswith("p_") else SELF_SENDER) or "WeITSMbot"
CODEAGENT = CFG["codeagent"]

# ══════════════════════════════════════════════════════════
# L1 热加载访问层（阶段四 4.2）：白名单/阈值/@ 名单等改为读当前快照，
# 改 config 后无需重启即生效（frozen 快照整体替换，无半更新状态）
# ══════════════════════════════════════════════════════════


def _live(key: str, default=None):
    """读当前配置快照的 L1 字段（热加载生效点）。"""
    try:
        return CONFIG_LOADER.current.get(key, default)
    except Exception:
        return CFG.get(key, default)


def _group_ids() -> frozenset:
    return frozenset(_live("group_ids", ()))


def _group_behaviors() -> dict:
    """十六章：群→行为模式映射（L1 热加载）。"""
    try:
        return dict(_live("group_behaviors", {}) or {})
    except Exception:
        return {}


def _group_behavior(group_id: str) -> str:
    """群的行为模式；未配置/非法值回退 default（失效方向安全）。"""
    return _behavior.resolve_behavior(_group_behaviors(), group_id)


def _internal_group_ids() -> frozenset:
    return frozenset(_live("internal_group_ids", ()))


def _bot_display_name() -> str:
    v = _live("bot_display_name", "")
    return v or BOT_DISPLAY_NAME


def _admin_acct() -> str:
    return _live("admin_acct", ADMIN_ACCT)


def _max_reply_len() -> int:
    return int(_live("max_reply_len", MAX_REPLY_LEN))


def _public_sender_max_rounds() -> int:
    return int(_live("public_sender_max_rounds", 5))


# 数据文件路径（阶段三 3.7 外置：config data_files 段，schema 默认值=原硬编码；
# 相对路径相对 BASE_DIR 解析，与 paths.data_file_path 同语义）
_DATA_FILES = dict(CFG.get("data_files") or {})


def _df(key: str, fallback: str) -> Path:
    rel = str(_DATA_FILES.get(key) or fallback)
    p = Path(rel)
    return p if p.is_absolute() else BASE_DIR / p


FAQ_PATH = _df("faq", "FAQ.md")
FAQ_PENDING_PATH = _df("faq_pending", "FAQ_pending.md")
# 待审核队列：每日合并把判定结果放这里，管理员批复后才真正写入 FAQ.md
FAQ_REVIEW_PATH = _df("faq_review", "FAQ_review.json")
SKILL_PATH = _df("skill", str(Path(".cac") / "skills" / "group-answer" / "SKILL.md"))
RECORDS_DIR = BASE_DIR / CFG["records_dir"]
STATE_FILE = _df("state", CFG["state_file"])
ANSWER_TIMEOUT = CFG["answer_timeout_sec"]
MAX_REPLY_LEN = CFG["max_reply_len"]
CONTEXT_WINDOW = CFG.get("context_window", 8)
# 日志分析追问的有效期：超过这个时间再问就算新分析
LOG_SESSION_TTL = int(CFG.get("agent_log_session_ttl_sec", 600))

# 日志包超过该大小（MB）时，解压后文件量大、分析耗时，放宽超时并提示用户
# （阶段三 3.6 外置：schema 已有默认值，与原硬编码一致）
LARGE_LOG_ZIP_MB = int(CFG.get("large_log_zip_mb", 10))
LARGE_LOG_TIMEOUT = int(CFG.get("large_log_timeout_sec", 3600))  # 60 分钟

# WeLink 单条消息过长会被截断（实测 4800+ 字符只剩首行），超过此长度按行分片发送
SEND_CHUNK_CHARS = int(CFG.get("send_chunk_chars", 1200))


def _split_message(text: str, limit: int = SEND_CHUNK_CHARS) -> list[str]:
    """按行切分超长消息，尽量保持每条不超过 limit 字符且不破坏行完整性。"""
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

# WeITSM 源码工作区根目录：候选=本机常用克隆位置
SOURCE_REPO = _resolve_local_path(
    CFG["source_repo"],
    # 优先 src/ 下的分仓快照（真正的 git 仓库），其次其它常见位置
    [str(BASE_DIR / "src" / "CodeAgentCLI"),
     r"D:\CodeAgentCLI", str(BASE_DIR / "CodeAgentCLI"),
     str(Path.home() / "Downloads" / "CodeAgentCLI")],
    "source_repo")

# WeITSM 多模块映射：模块目录名 → 业务描述，供答疑 prompt 引导 codeagent 按模块定位源码
WEITSM_MODULES = {
    "change_control_backend":      "WeITSM-变更管理-后端代码仓",
    "change_control_frontend":     "WeITSM-变更管理-前端代码仓",
    "engage_backend":              "WeITSM-运维管理服务-后端代码仓",
    "opsGRC-qualification_backend": "WeITSM-运维人员资质管理-后端代码仓",
    "opsGRC_orc_backend":          "WeITSM-操作风控-后端代码仓",
    "opsGRC-rom_backend":          "WeITSM-例行工作库-后端代码仓",
    "opsGRC-task_backend":         "WeITSM-作业管理-后端代码仓",
    "releaseManagement_backend":   "WeITSM-IT准入管理-后端代码仓",
    "weDeploy_backend":            "WeITSM-部署桌面-后端代码仓",
}

# 下辖代码仓清单：启动时扫描 SOURCE_REPO 各模块目录下含 .git 的一级子目录，之后由
# _module_scan_loop 定期重扫，增删子仓自动刷新 prompt 清单（无需改代码维护静态快照）
WEITSM_MODULE_REPOS: dict[str, list[str]] = {}
# 模块扫描周期（秒）；子仓增删最迟一个周期后生效（阶段三 3.6 外置）
MODULE_SCAN_INTERVAL = int(CFG.get("module_scan_interval_sec", 300))

# 拼接成 prompt 用的模块清单文本（模块 → 业务描述 + 下辖代码仓清单）
def _build_modules_desc(repos_map: dict) -> str:
    lines = []
    for name, desc in WEITSM_MODULES.items():
        repos = repos_map.get(name, [])
        if repos:
            lines.append(f"- {name}/ （{desc}）：下辖 {len(repos)} 个代码仓 {'、'.join(repos)}")
        else:
            lines.append(f"- {name}/ （{desc}）：下辖代码仓待扫描确认")
    return "\n".join(lines)

WEITSM_MODULES_DESC = ""

def scan_weitsm_modules() -> bool:
    """扫描 SOURCE_REPO 下各模块的子代码仓（一级子目录含 .git 即算），刷新清单。
    返回是否发生变化。"""
    global WEITSM_MODULES_DESC
    if not SOURCE_REPO or not Path(SOURCE_REPO).is_dir():
        return False
    new_map = {}
    for mod in WEITSM_MODULES:
        mod_dir = Path(SOURCE_REPO) / mod
        repos = []
        if mod_dir.is_dir():
            for child in sorted(mod_dir.iterdir()):
                if child.is_dir() and (child / ".git").exists():
                    repos.append(child.name)
        new_map[mod] = repos
    changed = new_map != WEITSM_MODULE_REPOS
    if changed:
        old_map = dict(WEITSM_MODULE_REPOS)
        WEITSM_MODULE_REPOS.clear()
        WEITSM_MODULE_REPOS.update(new_map)
        WEITSM_MODULES_DESC = _build_modules_desc(new_map)
        for mod in WEITSM_MODULES:
            old, new = old_map.get(mod, []), new_map[mod]
            if old != new and (old_map or old):
                added = [r for r in new if r not in old]
                removed = [r for r in old if r not in new]
                detail = []
                if added:
                    detail.append(f"新增 {added}")
                if removed:
                    detail.append(f"移除 {removed}")
                print(f"[{now()}] [模块扫描] {mod}: {'；'.join(detail)}")
        total = sum(len(v) for v in new_map.values())
        print(f"[{now()}] [模块扫描] 清单已刷新：9 模块共 {total} 个代码仓")
    return changed

def _module_scan_loop():
    """后台线程：定期重扫模块子仓，保证 prompt 清单与磁盘一致。"""
    while True:
        time.sleep(MODULE_SCAN_INTERVAL)
        try:
            scan_weitsm_modules()
        except Exception as e:
            print(f"[{now()}] [模块扫描] 失败（下个周期重试）: {type(e).__name__}: {e}")

_threading_started = False

def start_module_scanner():
    """启动模块扫描（启动时先扫一遍，再起后台线程）。进程内只起一次。"""
    global _threading_started
    if _threading_started:
        return
    _threading_started = True
    try:
        scan_weitsm_modules()
    except Exception as e:
        print(f"[{now()}] [模块扫描] 首扫失败: {type(e).__name__}: {e}")
    t = threading.Thread(target=_module_scan_loop, daemon=True, name="weitsm-module-scan")
    t.start()

# codeagent CA 证书：候选=安装目录下的实际位置
CODEAGENT_CA_CERT = _resolve_local_path(
    CFG.get("codeagent_ca_cert", ""),
    [r"C:\Program Files\CodeAgentCLI\custom\cert.pem",
     r"C:\Program Files\CodeAgentCLI\custom-cac\cert.pem"],
    "codeagent_ca_cert")

# @ 识别名兜底名单（config bot_mention_names 未配置时生效）。
# 只保留现用名——历史名（EA's bot/CodeAgentEABot/AutoFixBot 系）已清除：
# "EA's bot" 现为群内另一 bot 实例的显示名，保留会导致 @ 它的消息被本 bot 抢答
# （2026-11-17 实际事故）。改名/撞名时优先改 eabot_config/config.json 热生效。
BOT_MENTION_NAMES = ["public WeITSMbot", "WeITSMbot", "p_WeITSMbot"]


def _bot_mention_names() -> list[str]:
    """@ 识别名（阶段四 4.2 热加载）：config bot_mention_names 优先，留空回退
    硬编码兼容名单（含历史名，防热改清空后 @ 失效）。"""
    live = list(_live("bot_mention_names", ()) or ())
    return live or BOT_MENTION_NAMES

RECORDS_DIR.mkdir(exist_ok=True)

CODEAGENT_CWD = CFG.get("codeagent_cwd", "")
# 注意：CODEAGENT_CA_CERT 已在上方经 _resolve_local_path 解析（含本机候选路径），此处不再覆盖

# 意图路由配置
ROUTER_TIMEOUT = CFG.get("router_timeout_sec", 60)
ENABLE_ROUTER = CFG.get("enable_intent_router", True)

# intent → skill 名（阶段二外置：templates/skill-names.json）
_SKILL_NAMES_RAW = _load_json_tpl("skill-names.json")
SKILL_NAMES = {k: v for k, v in _SKILL_NAMES_RAW.items() if not k.startswith("_")}

VALID_LABELS = {"qa", "chitchat", "codehub", "onebox", "wiki", "help",
                "log_analysis", "autofix", "teamwork", "schedule", "watch",
                "config", "session"}
CALLBACK_PORT = CFG.get("callback_port", 4081)
# 命令正则 → 意图（阶段二外置：templates/command-rules.json）
_COMMAND_RULES_RAW = _load_json_tpl("command-rules.json")
COMMAND_RULES = [(r["pattern"], r["intent"]) for r in _COMMAND_RULES_RAW]

HandlerResult = namedtuple("HandlerResult", ["answer", "from_kb", "write_kb"])

# 信息红线（阶段二外置：prompts/_shared/info-redline.md）
# 禁止在非 WeITSM 内部白名单群披露 WeITSM 各业务仓的内部信息（含 MR/CR 清单）。
# 统一注入所有面向群聊的 prompt，避免各 handler 各写一份导致口径漂移。
# 内部白名单群（config internal_group_ids）豁免：见 info_redline(chat_key)。

_INFO_REDLINE_TPL = None  # 缓存：内部群豁免版文本（外置文件渲染结果）


def info_redline(chat_key: str = "") -> str:
    """按会话来源返回信息红线：内部白名单群豁免，其余（含私聊/无人值守）完整红线。

    外置实现：完整红线 = _shared/info-redline.md（首尾各带一个 \n，与原常量一致）；
    内部豁免 = _shared/info-redline-internal.md。文件缺失时回退内置副本，
    保证红线始终在位（红线是安全约束，不允许静默丢失）。
    无人值守场景（sched:/watch: 等非群 chat_key）一律完整红线——输出可能被转发到任何地方。
    """
    # （阶段四 4.2：内部白名单走热加载快照）
    if chat_key.startswith("g:") and chat_key[2:] in _internal_group_ids():
        return PROMPTS.shared("info-redline-internal")
    return PROMPTS.shared("info-redline")

# 业务数据文件红线（阶段二外置：prompts/_shared/business-files-redline.md）
# 这些文件是 bot 的运行状态，只能由 bot 代码读写。答疑用的 codeagent 有 Write/Edit
# 权限，若放任它改，会绕过 /监听 /定时 的鉴权直接删改规则（实测发生过）。


def _business_files_redline() -> str:
    return PROMPTS.shared("business-files-redline")

# 业务文件完整性监控（只告警，不阻断）：bot 自己写文件前会刷新基线，
# 若检测到 mtime 与基线不符说明有外部写入（多半是 AI 越权改的）。
BIZ_FILES = ("watchers.json", "tasks.json", "tasks_user.json", "FAQ.md")
_BIZ_BASELINE: dict[str, float] = {}


def biz_refresh_baseline() -> None:
    """bot 自己改完文件后调用，刷新基线。"""
    for name in BIZ_FILES:
        p = BASE_DIR / name
        try:
            _BIZ_BASELINE[name] = p.stat().st_mtime if p.exists() else 0.0
        except OSError:
            _BIZ_BASELINE[name] = 0.0


def biz_check_integrity() -> list[str]:
    """比对基线，返回被外部改动的文件名列表，并刷新基线。只告警不阻断。"""
    changed = []
    for name in BIZ_FILES:
        p = BASE_DIR / name
        try:
            cur = p.stat().st_mtime if p.exists() else 0.0
        except OSError:
            continue
        if name in _BIZ_BASELINE and cur != _BIZ_BASELINE[name]:
            changed.append(name)
        _BIZ_BASELINE[name] = cur
    if changed:
        print(f"[{now()}] [完整性] ⚠️ 业务文件被外部改动: {', '.join(changed)}")
    return changed


# 回复格式模板（阶段二外置：templates/reply-formats.json，{{var}} 语法）
# {q}=问题 {a}=回答 {oncall}=oncall行（format_group_reply 里统一渲染）
_REPLY_FORMATS_RAW = _load_json_tpl("reply-formats.json")
REPLY_FORMATS = {k: v for k, v in _REPLY_FORMATS_RAW.items() if not k.startswith("_")}
# 十六章：行为模式交互文案（L2 热加载）
_BEHAVIOR_FORMATS_RAW = _load_json_tpl("behavior-formats.json")
BEHAVIOR_FORMATS = {k: v for k, v in _BEHAVIOR_FORMATS_RAW.items() if not k.startswith("_")}
_FALLBACK_REPLY_TPL = "🤖【{bot}】\n{a}".format(bot=BOT_DISPLAY_NAME, a="{a}")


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

# STATE 会被线程池线程读写（agent_client 建/弃会话、teamwork 保存），
# 且 save_state 用固定 tmp 文件名，多线程并发 replace 会互相覆盖。
STATE_LOCK = threading.RLock()


def save_state(state: dict) -> None:
    with STATE_LOCK:
        tmp = STATE_FILE.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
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
# 迁移：teamwork 字段（/teamwork 协作模式状态）
if "teamwork" not in STATE:
    STATE["teamwork"] = {}
    save_state(STATE)
# 迁移：session_meta（会话类型/创建时间，用于 TTL 与日志分析会话持久化）
if "session_meta" not in STATE:
    STATE["session_meta"] = {}
    save_state(STATE)


class StateSessionStore:
    """把 agent_client 的会话 id 落到 state.json，替代按 mtime 猜会话的旧逻辑。"""

    def get(self, key: str) -> str:
        with STATE_LOCK:
            return STATE.setdefault("sessions", {}).get(key, "")

    def set(self, key: str, session_id: str, kind: str = "chat") -> None:
        with STATE_LOCK:
            STATE.setdefault("sessions", {})[key] = session_id
            meta = STATE.setdefault("session_meta", {})
            now_ts = time.time()
            prev = meta.get(key) or {}
            meta[key] = {"kind": kind,
                         "created_at": prev.get("created_at") or now_ts,
                         "updated_at": now_ts}
            save_state(STATE)

    def drop(self, key: str) -> None:
        with STATE_LOCK:
            STATE.setdefault("sessions", {}).pop(key, None)
            STATE.setdefault("session_meta", {}).pop(key, None)
            save_state(STATE)

    def kind_of(self, key: str) -> str:
        with STATE_LOCK:
            return (STATE.get("session_meta", {}).get(key) or {}).get("kind", "")

    def age(self, key: str) -> float:
        with STATE_LOCK:
            meta = STATE.get("session_meta", {}).get(key) or {}
            ts = meta.get("updated_at") or meta.get("created_at") or 0
            return time.time() - ts if ts else float("inf")

    # ── MR ② 话题槽游标（设计 3.3 session_topics 表） ──────────────
    def get_topics(self) -> dict:
        with STATE_LOCK:
            return dict(STATE.get("session_topics") or {})

    def set_topic(self, slot_id: str, n: int) -> None:
        with STATE_LOCK:
            STATE.setdefault("session_topics", {})[slot_id] = int(n)
            save_state(STATE)

    def all_session_meta(self) -> dict:
        """全部会话元数据快照（SessionRouter.list_sessions 用）。"""
        with STATE_LOCK:
            return {k: dict(v) for k, v in
                    (STATE.get("session_meta") or {}).items()}


SESSION_STORE = StateSessionStore()

# ══════════════════════════════════════════════════════════
# MR ② 多群 memory：会话命名空间路由（设计 3.1/3.3/3.4）
#   key = {scene}|{scope}|{tier}|{topic}；tier 固化红线分层；
#   记忆生命周期：群号绑定、永不自动清理、回归无损续用（设计 3.6.1）
# ══════════════════════════════════════════════════════════

from eabot.session import (  # noqa: E402
    Scene, SessionRouter, migrate_legacy_sessions)

ROUTER = SessionRouter(SESSION_STORE,
                       topic_max=int(_live("session_topic_max", 5) or 5))


def skey(chat_key: str, scene: Scene) -> str:
    """MR ② 阶段 B：handler 统一取会话 key（tier 白名单实时推导 + 红线漂移 WARN）。

    话题轮换关（session_topic_enabled=false）时固定 main 槽；
    chitchat 拆分关（session_chitchat_split=false）时闲聊回落 CHAT 场景
    ——由调用方传 scene 前先判断，本函数不重复决策。
    """
    ck = chat_key or f"g:{GROUP_ID}"
    if not _live("session_topic_enabled", True):
        # 关闭轮换：直接构造 main 槽（绕过 Router 游标）
        from eabot.session import session_key as _sk, derive_tier as _dt
        return _sk(scene=scene.value, scope=ck,
                   tier=_dt(ck, _internal_group_ids()), topic="main")
    k = ROUTER.key(ck, scene, internal_group_ids=_internal_group_ids())
    # B3 红线漂移检测：该 ck 已有本场景会话但 tier 与当前推导不一致 → WARN
    # （设计 3.6：防御深度；切换后旧 tier 会话原样留存，见 3.6.1）
    tier_now = k.split("|")[2]
    for existing in _router_sessions_of(ck):
        parts = existing.split("|")
        if parts[0] == scene.value and parts[2] != tier_now:
            print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] [会话] ⚠️ 红线分层漂移："
                  f"{ck} 当前推导 {tier_now}，存在 {parts[2]} 会话"
                  f"（旧会话保留，见设计 3.6.1）")
            break
    return k


def _router_sessions_of(chat_key: str) -> list[str]:
    """该 chat_key 下已存在的新格式会话 key（漂移检测用）。"""
    try:
        return [k for k in STATE.get("sessions", {})
                if k.count("|") == 3 and f"|{chat_key}|" in k]
    except Exception:
        return []


def chitchat_scene() -> Scene:
    """闲聊场景选择（评审定案：拆分默认开，session_chitchat_split 可热关）。"""
    return (Scene.CHITCHAT if _live("session_chitchat_split", True)
            else Scene.CHAT)


# 旧 key 一次性迁移（幂等；session_migration_enabled 可关）：
# 改键名保 uuid——agent_client 的 sdk:/print: 前缀续用链保证服务端会话无损
_migrated = migrate_legacy_sessions(
    STATE,
    internal_group_ids=_internal_group_ids(),
    audit_path=BASE_DIR / "logs" / "session-audit.jsonl",
    enabled=bool(_live("session_migration_enabled", True)))
if _migrated:
    save_state(STATE)
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] [会话] "
          f"旧 key 迁移完成：{_migrated} 条（uuid 无损续用）")

# 由 main() 在启动时构建（SDK 常驻 serve 或 -p），全仓唯一 agent 出口
AGENT = None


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
# 值班人（阶段四 4.5：单一实现移入 eabot/duty.py，duty_reminder.py 共用）
# ══════════════════════════════════════════════════════════

from eabot.duty import get_oncall_name as _get_oncall_name_impl


def get_oncall_name(d: date | None = None) -> str:
    return _get_oncall_name_impl(d, base_dir=BASE_DIR)

def format_group_reply(question: str, answer: str, intent: str = "qa") -> str:
    oncall = get_oncall_name()
    oncall_line = (f"💬 若您对回答不满意，请直接联系 oncall 同学【{oncall}】进行调整，感谢~"
                   if oncall else
                   "💬 若您对回答不满意，请直接联系 oncall 同学进行调整，感谢~")
    shown_question = strip_bot_mention(question)
    # 十二章：问题回显截断（L1 热加载；0=不截断回退原行为；评审定案默认 100、省略号 …）
    qmax = int(_live("reply_question_max_chars", 100) or 0)
    if qmax > 0 and len(shown_question) > qmax:
        shown_question = shown_question[:qmax] + "…"
    tpl = REPLY_FORMATS.get(intent) or _FALLBACK_REPLY_TPL
    try:
        return _render_tpl(tpl, {
            "q": shown_question, "a": answer, "oncall": oncall_line,
            "bot_display_name": BOT_DISPLAY_NAME})
    except Exception as e:
        # 模板渲染失败时退化为纯文本回答，绝不因模板问题吞掉答案
        print(f"[{now()}] [模板] reply-formats 渲染失败({e})，退化纯文本")
        return f"🤖【{BOT_DISPLAY_NAME}】\n{answer}"


# ══════════════════════════════════════════════════════════
# 知识库
# ══════════════════════════════════════════════════════════

def load_all_kb() -> str:
    if not FAQ_PATH.exists():
        return ""
    return FAQ_PATH.read_text(encoding="utf-8", errors="ignore")

def write_kb(question: str, answer: str, sender: str = "") -> None:
    """自动问答入库：先写入 FAQ_pending.md（待确认队列），不直接改 FAQ.md。

    每天午夜由定时任务把 pending 里的有效条目合并进 FAQ.md（见 merge_pending_to_faq）。
    """
    if not FAQ_PENDING_PATH.exists():
        FAQ_PENDING_PATH.write_text("# 待确认 FAQ 条目（每日午夜自动合并到 FAQ.md）\n\n", encoding="utf-8")
    cur = FAQ_PENDING_PATH.read_text(encoding="utf-8", errors="ignore")
    if question in cur:
        return
    with open(FAQ_PENDING_PATH, "a", encoding="utf-8") as f:
        f.write(f"\n### 自动问答: {question}\n\n- **解答**：{answer}\n")
        f.write(f"- **待确认**：由 {sender or '未知'} 于 {now()} 提出，等待午夜合并审核。\n")


def parse_pending_entries(text: str) -> list[dict]:
    """解析 FAQ_pending.md，返回 [{question, answer, meta}] 列表。"""
    entries = []
    cur = None
    for raw in text.splitlines():
        line = raw.rstrip()
        if line.startswith("### 自动问答: "):
            cur = {"question": line[len("### 自动问答: "):].strip(), "answer": "", "meta": ""}
            entries.append(cur)
        elif cur is not None:
            if line.startswith("- **解答**："):
                cur["answer"] = line[len("- **解答**："):].strip()
            elif line.startswith("- **待确认**："):
                cur["meta"] = line.strip()
            else:
                cur["answer"] = (cur["answer"] + "\n" + line).strip() if line else cur["answer"]
    return entries


FAQ_SECTION_TITLES = {
    1: "一、安装与版本升级",
    2: "二、会话管理",
    3: "三、模型与限流",
    4: "四、功能使用",
    5: "五、UI / 渲染 / 性能",
    6: "六、MCP / Skill / 插件",
    7: "七、其他",
}


def _next_faq_qnum(text: str) -> int:
    """取当前 FAQ 中最大的 Q 编号 + 1。"""
    nums = [int(n) for n in re.findall(r"^### Q(\d+):", text, re.M)]
    return (max(nums) + 1) if nums else 1


def _insert_faq_entry(section: int, question: str, answer: str) -> int:
    """把一条问答按 `### Q<n>:` 插入指定章节末尾，返回使用的编号。

    章节内容以「下一个 ## 标题」或文末为边界，插入点取该章节最后一个条目之后。
    章节号非法时回落到第七章。
    """
    text = FAQ_PATH.read_text(encoding="utf-8", errors="ignore")
    title = FAQ_SECTION_TITLES.get(section) or FAQ_SECTION_TITLES[7]
    heading = f"## {title}"
    start = text.find(heading)
    if start < 0:
        start = text.find(f"## {FAQ_SECTION_TITLES[7]}")
        if start < 0:
            return 0
    # 章节结束位置：下一个 "## " 标题或文末
    nxt = text.find("\n## ", start + len(heading))
    end = nxt if nxt > 0 else len(text)
    body = text[start:end]
    # 章节内的分隔线 --- 属于章节收尾，插入点放在它前面
    sep = body.rfind("\n---")
    insert_at = start + (sep if sep > 0 else len(body))

    qnum = _next_faq_qnum(text)
    block = f"\n### Q{qnum}: {question}\n\n- **解答**：{answer}\n"
    new_text = text[:insert_at].rstrip("\n") + "\n" + block + "\n" + text[insert_at:].lstrip("\n")
    FAQ_PATH.write_text(new_text, encoding="utf-8")
    return qnum


def merge_pending_to_faq(bot=None, main_loop=None) -> str:
    """把 FAQ_pending.md 中值得保留的条目合并进 FAQ.md。

    main_loop：主事件循环。本函数通常在线程池里跑（没有事件循环），
    发报告必须用 run_coroutine_threadsafe 投递到该循环。

    流程：读 pending + 现有 FAQ → 调 codeagent 判定每条（重复/噪声/有价值）→
    codeagent 输出 JSON 建议清单 → bot 程序按清单写入 FAQ.md 并清空 pending。
    文件写入始终由 bot 代码控制，避免 LLM 直接改知识库。
    """
    if not FAQ_PENDING_PATH.exists():
        return "pending 为空，无需合并"
    pending_text = FAQ_PENDING_PATH.read_text(encoding="utf-8", errors="ignore")
    entries = [e for e in parse_pending_entries(pending_text) if e["answer"]]
    if not entries:
        return "pending 无可合并条目"
    # 序列化条目给 codeagent 判定（FAQ 全文交给它自己 Read，不做截断）
    lines = []
    for i, e in enumerate(entries):
        q = e["question"].replace("\n", " ")[:200]
        a = e["answer"].replace("\n", " ")[:600]
        lines.append(f"[{i}] 问题: {q}\n    回答: {a}")
    items = "\n".join(lines)
    # prompt 外置（阶段二）：prompts/faq-merge.md
    prompt = PROMPTS.get("faq-merge", {
        "faq_path": str(FAQ_PATH),
        "items": items,
    })
    print(f"[{now()}] [合并] 调 codeagent 审核 {len(entries)} 条 pending 条目...")
    # 保留 -p：单轮、严格 JSON、失败可整批重试；不落会话文件避免污染会话目录
    out = run_cmd([CODEAGENT, "-p", "--no-session-persistence", prompt],
                  timeout=ANSWER_TIMEOUT)
    text = extract_final_reply(out)
    # 提取 JSON
    m = re.search(r"\{[\s\S]*\}", text)
    if not m:
        print(f"[{now()}] [合并] codeagent 未返回有效 JSON，跳过本次合并")
        return "codeagent 未返回有效 JSON，跳过"
    try:
        verdict = json.loads(m.group(0))
    except json.JSONDecodeError as e:
        print(f"[{now()}] [合并] JSON 解析失败: {e}")
        return f"JSON 解析失败: {e}"
    keep = verdict.get("keep", []) if isinstance(verdict, dict) else []
    drop_idx = set(verdict.get("drop", []) if isinstance(verdict, dict) else [])

    # 写入审核队列（不直接改 FAQ.md，等管理员批复）
    queue = _load_review_queue()
    start_no = max([it["no"] for it in queue], default=0) + 1
    new_items = []
    for row in keep:
        try:
            idx, q, summary = int(row[0]), str(row[1]), str(row[2])
            section = int(row[3]) if len(row) > 3 else 7
        except (ValueError, IndexError, TypeError):
            continue
        if idx < 0 or idx >= len(entries):
            continue
        new_items.append({
            "no": start_no + len(new_items),
            "question": q.strip(),
            "answer": summary.strip(),
            "section": section,
            "suggest": "keep",
            "origin": entries[idx]["question"].replace("\n", " "),
        })
    for i in sorted(drop_idx):
        if 0 <= i < len(entries):
            new_items.append({
                "no": start_no + len(new_items),
                "question": entries[i]["question"].replace("\n", " "),
                "answer": entries[i]["answer"].replace("\n", " "),
                "section": 7,
                "suggest": "drop",
                "origin": entries[i]["question"].replace("\n", " "),
            })
    queue.extend(new_items)
    _save_review_queue(queue)
    # 清空 pending（已转入审核队列）
    FAQ_PENDING_PATH.write_text("# 待确认 FAQ 条目（每日午夜自动合并到 FAQ.md）\n\n", encoding="utf-8")

    report = _format_review_request(new_items, len(queue))
    print(f"[{now()}] [合并] 待审核 {len(new_items)} 条，队列总计 {len(queue)} 条")
    if bot:
        # 本函数经 asyncio.to_thread 跑在线程池里，那里没有事件循环，
        # asyncio.create_task 会抛 RuntimeError。必须投递到主事件循环执行。
        loop = main_loop or getattr(bot, "_loop", None)
        if loop is None:
            print(f"[{now()}] [合并] 主事件循环未就绪，审核请求未发送给 {ADMIN_ACCT}")
        else:
            try:
                asyncio.run_coroutine_threadsafe(
                    bot.send_group_message(report, ADMIN_ACCT), loop)
            except Exception as e:
                print(f"[{now()}] [合并] 审核请求发送失败: {e}")
    return f"待审核 {len(new_items)} 条，队列总计 {len(queue)} 条"


# ══════════════════════════════════════════════════════════
# FAQ 审核队列（夜间合并 → 人工批复 → 写入 FAQ.md）
# ══════════════════════════════════════════════════════════

def _load_review_queue() -> list[dict]:
    """读取待审核队列。文件不存在或损坏时返回空列表。"""
    if not FAQ_REVIEW_PATH.exists():
        return []
    try:
        data = json.loads(FAQ_REVIEW_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except (json.JSONDecodeError, OSError) as e:
        print(f"[{now()}] [审核] 队列读取失败: {e}")
        return []


def _save_review_queue(queue: list[dict]) -> None:
    FAQ_REVIEW_PATH.write_text(
        json.dumps(queue, ensure_ascii=False, indent=1), encoding="utf-8")


def _format_review_request(new_items: list[dict], total: int) -> str:
    """生成发给管理员的审核请求，完整条目内容一并附上。"""
    lines = [f"【FAQ 待审核】本次新增 {len(new_items)} 条，队列累计 {total} 条。",
             "",
             "回复方式（任选其一）：",
             "  • 序号：3,5,7        → 只保留这些编号",
             "  • 序号取反：drop 3,5  → 丢弃这些编号，其余保留",
             "  • all / 全部保留      → 全部按建议执行",
             "  • none / 全部丢弃     → 全部不要",
             "不回复则一直挂起，FAQ 不会变动。",
             ""]
    for it in new_items:
        mark = "建议保留" if it["suggest"] == "keep" else "建议丢弃"
        sec = FAQ_SECTION_TITLES.get(it["section"], FAQ_SECTION_TITLES[7])
        lines.append(f"[{it['no']}] {mark} | 归入「{sec}」")
        lines.append(f"  问：{it['question']}")
        lines.append(f"  答：{it['answer']}")
        if it["suggest"] == "drop" and it["origin"] != it["question"]:
            lines.append(f"  原问：{it['origin']}")
        lines.append("")
    return "\n".join(lines)


def _parse_review_reply(text: str, queue: list[dict]) -> tuple[list[int] | None, str]:
    """解析管理员的批复，返回 (要保留的编号列表 | None 表示全部, 错误说明)。

    支持：序号列表 "3,5,7"、取反 "drop 3,5"、all/全部、none/全部丢弃。
    """
    t = text.strip()
    if not t:
        return None, "空回复"
    low = t.lower().strip()

    # 严格匹配整句，避免把普通技术问题（如"EA.29 有什么变化"里的 29）
    # 误当成批复编号，导致消息被吞掉不答疑。
    NUM_LIST = r"[\d\s,，、;；]+"

    # 全部保留（含拼写容错）
    if re.fullmatch(r"(all|all\s*keep|keep\s*all|全部保留|都留|全留|保留全部|全部都留|全部|都要)", low):
        return [it["no"] for it in queue if it["suggest"] == "keep"], ""
    # 全部丢弃（none / nonw / n0ne / no 等拼写容错）
    # n[o0]+\w{0,2}：容忍 no→nono、none→nonw 这类手误；整句匹配，"node.js" 类长词不会命中
    if re.fullmatch(r"(n[o0]+\w{0,2}|drop\s*all|全部丢弃|全丢|都不要|全部不要|都丢掉)", low):
        return [], ""
    # 取反：drop 3,5
    m = re.fullmatch(r"(?:drop|丢弃|去掉|删除|不要|排除)\s*[:：]?\s*(" + NUM_LIST + r")", low)
    if m:
        drop = {int(n) for n in re.findall(r"\d+", m.group(1))}
        return [it["no"] for it in queue if it["no"] not in drop], ""
    # 纯编号：3,5,7
    if re.fullmatch(NUM_LIST, low):
        wanted = {int(n) for n in re.findall(r"\d+", low)}
        return [it["no"] for it in queue if it["no"] in wanted], ""
    return None, "未能识别批复格式"


def apply_review_reply(text: str) -> str:
    """按管理员批复把队列条目写入 FAQ.md，并清空已处理条目。

    返回处理结果说明。由 handle_message 在 ADMIN_ACCT 私聊里调用。
    """
    queue = _load_review_queue()
    if not queue:
        return "当前没有待审核的 FAQ 条目。"
    keep_nos, err = _parse_review_reply(text, queue)
    if keep_nos is None:
        return f"审核批复解析失败（{err}）。可用格式：编号 3,5,7 / drop 3,5 / all / none。"

    keep_set = set(keep_nos)
    applied, dropped = [], []
    for it in queue:
        if it["no"] in keep_set:
            qnum = _insert_faq_entry(it["section"], it["question"], it["answer"])
            if qnum:
                sec = FAQ_SECTION_TITLES.get(it["section"], FAQ_SECTION_TITLES[7])
                applied.append(f"Q{qnum} [{sec}] {it['question']}")
            else:
                applied.append(f"（未写入）{it['question']}")
        else:
            dropped.append(it["question"])

    _save_review_queue([])
    lines = [f"【FAQ 审核完成】写入 {len(applied)} 条，丢弃 {len(dropped)} 条。"]
    if applied:
        lines.append("\n【已写入】")
        lines.extend(applied)
    if dropped:
        lines.append("\n【已丢弃】")
        lines.extend(f"- {d}" for d in dropped)
    return "\n".join(lines)


def schedule_daily_merge(bot):
    """已废弃：FAQ 合并改由统一调度器 tasks.json 的 faq_merge 任务负责。

    保留函数与调用点仅为兼容，实际不再创建任何定时任务。
    """
    print(f"[{now()}] [合并] 使用统一调度器（tasks.json faq_merge），"
          f"不再启动进程内定时器")
    return None


# ─── 调度器动作注册 ───────────────────────────────────────
# 动作约定：同步 callable，返回报告文本；不碰 bot/网络（跑在线程池里）。
# 发送由 scheduler 统一负责，避免"线程里没有事件循环"导致报告丢失。

# 调度动作跑在线程池里，拿不到事件循环；启动时由 start_scheduler 注入
_SCHED_BOT = None
_SCHED_LOOP = None


def action_faq_merge() -> str:
    """FAQ 合并：生成审核请求并直接发给管理员。

    审核请求是多段长文本（可达数千字符），必须走 bot.send_group_message
    才能分片；调度器的统一通知是短文本且不做分片，所以这里自己发，
    并把任务表 notify_on 设为 failure，成功时不再重复推送。
    """
    return merge_pending_to_faq(_SCHED_BOT, _SCHED_LOOP)


# 并发控制已下沉到 agent_client（每 chat_key 串行 + 全局 slot 上限），
# 不再需要进程级串行锁。


def action_agent(instruction: str = "", chat_key: str = "",
                 task_timeout: int = 0, **_) -> str:
    """定时任务通用动作：把用户指令交给 codeagent 执行，返回最终回答。

    安全约束（对应「定时任务不允许给第三方发消息」）：
    - prompt 里明确禁止调用 send_msg.py / 自行发消息
    - 注入信息红线，防止定时输出内部研发信息

    超时：从 kwargs 取 task_timeout（调度器传入，即任务表里的 timeout_sec），
    并与 SCHEDULER_AGENT_TIMEOUT 取较小值。不能固定用 1200s——任务表配 600s 时，
    外层 wait_for 会先超时并触发重试，而旧线程仍在跑，同一指令被并发执行两次。
    """
    if not instruction or not instruction.strip():
        return "指令为空，跳过"
    # prompt 外置（阶段二）：prompts/sched-agent.md（无人值守一律完整红线）
    prompt = PROMPTS.get("sched-agent", {
        "info_redline": info_redline(""),
        "instruction": instruction.strip(),
    })
    timeout = max(30, min(task_timeout or SCHEDULER_AGENT_TIMEOUT,
                          SCHEDULER_AGENT_TIMEOUT))
    # MR ② 阶段 B：sched 场景走 router（无人值守一律 public；scope 用指令摘要）
    from eabot.session import session_key as _sk
    sched_key = _sk(scene=Scene.SCHED.value,
                    scope=chat_key or f"sched:{instruction[:16]}",
                    tier="public")
    out = ask_agent(prompt, sched_key,
                    timeout=timeout, kind="sched")
    answer = out
    return answer or "（codeagent 无有效输出）"


SCHEDULED_ACTIONS = {
    "faq_merge": action_faq_merge,
    "agent": action_agent,
}


# ─── 监听模式动作执行 ─────────────────────────────────────

def _watch_key(w: dict, wid: str) -> str:
    """MR ②：监听执行会话 key（tier 按规则创建群固化；规则未存 tier 时按
    当前白名单推导，兜底 public——无人值守最严格）。"""
    from eabot.session import session_key as _sk, derive_tier as _dt
    rule_tier = w.get("tier") or ""
    if rule_tier not in ("internal", "public"):
        rule_tier = _dt(f"g:{w.get('group_id', '')}", _internal_group_ids()) \
            if w.get("group_id") else "public"
    return _sk(scene=Scene.WATCH.value, scope=f"watch:{wid}", tier=rule_tier)


def run_watcher_action(w: dict, sender: str, text: str, bot) -> None:
    """监听命中后在后台线程执行动作，并把结果发到 notify 指定目标。

    并发由 agent_client 统一控制（每 chat_key 串行 + 全局 slot 上限）。
    """
    wid = w.get("id", "?")
    started = time.time()
    try:
        instruction = watcher.build_instruction(w, sender, text)
        # prompt 外置（阶段二）：prompts/watcher-agent.md（无人值守一律完整红线）
        prompt = PROMPTS.get("watcher-agent", {
            "info_redline": info_redline(""),
            "instruction": instruction,
        })
        answer = ask_agent(prompt, _watch_key(w, wid),
                           timeout=int(w.get("timeout_sec") or
                                        _live("watcher_default_timeout_sec", 1800) or 1800),
                           kind="watch") or "（codeagent 无有效输出）"
        status, icon = "ok", "✅"
    except Exception as e:
        answer = f"{type(e).__name__}: {e}"
        status, icon = "failed", "❌"
        print(f"[{now()}] [监听] {wid} 执行失败: {e}")

    cost = int((time.time() - started) * 1000)
    print(f"[{now()}] [监听] {wid} 结束 status={status} 耗时 {cost}ms")

    notify = w.get("notify") or {}
    target = notify.get("id") or ""
    if not target or bot is None:
        return
    # 通知卡片（阶段六：文案外置 watcher-formats.json 的 notify_result 键；
    # 答案截断走 L1 watcher_answer_max_chars；渲染失败退化纯文本不吞结果）
    answer_max = int(_live("watcher_answer_max_chars", 1500) or 1500)
    try:
        msg = _render_tpl(watcher._watcher_tpl("notify_result"), {
            "icon": icon, "label": w.get("label") or wid,
            "sender": sender, "cost": cost,
            "answer": (answer or "（无输出）")[:answer_max]})
    except Exception as e:
        print(f"[{now()}] [模板] notify_result 渲染失败({e})，退化纯文本")
        msg = (f"{icon}【监听触发】{w.get('label') or wid}\n"
               f"触发人：{sender}\n"
               f"耗时 {cost}ms\n\n"
               f"{(answer or '（无输出）')[:answer_max]}")
    try:
        fut = asyncio.run_coroutine_threadsafe(
            bot.send_group_message(msg, target), bot._loop)
        fut.result(timeout=int(_live("watcher_notify_timeout_sec", 60) or 60))
    except Exception as e:
        print(f"[{now()}] [监听] {wid} 结果发送失败: {e}")

# 数据文件路径（阶段三 3.7 外置：data_files 段；TASKS_USER 为用户任务，已 gitignore）
TASKS_PATH = _df("tasks_system", "tasks.json")
TASKS_USER_PATH = _df("tasks_user", "tasks_user.json")
SCHEDULER_STATE_PATH = _df("scheduler_state", "scheduler_state.json")
# （阶段三 3.6 外置：schema 已有默认值 1200，与原硬编码一致）
SCHEDULER_AGENT_TIMEOUT = int(CFG.get("scheduler_agent_timeout_sec", 1200))


def start_scheduler(bot):
    """启动调度器：合并内置 tasks.json 与用户 tasks_user.json。

    任一文件缺失/损坏不影响主服务；同 id 时用户文件覆盖内置。
    """
    global _SCHED_BOT, _SCHED_LOOP
    _SCHED_BOT = bot
    try:
        _SCHED_LOOP = asyncio.get_running_loop()
    except RuntimeError:
        _SCHED_LOOP = None
    if not TASKS_PATH.exists() and not TASKS_USER_PATH.exists():
        print(f"[{now()}] [调度] 未找到任务表，跳过调度器")
        return None
    try:
        from scheduler import TaskRunner, load_all_tasks
        meta, tasks = load_all_tasks([TASKS_PATH, TASKS_USER_PATH])
    except Exception as e:
        print(f"[{now()}] [调度] 加载任务表失败，跳过调度器: {e}")
        return None

    enabled = [t for t in tasks if t.enabled]
    print(f"[{now()}] [调度] 共 {len(tasks)} 个任务，启用 {len(enabled)} 个；"
          f"tick={meta.get('tick_sec', 30)}s")
    runner = TaskRunner(meta, tasks, bot=bot,
                        state_path=SCHEDULER_STATE_PATH,
                        base_dir=BASE_DIR,
                        actions=SCHEDULED_ACTIONS,
                        task_paths=[TASKS_PATH, TASKS_USER_PATH])
    async def _run_scheduler():
        """跑调度器并把异常打出来。create_task 里抛的异常默认被静默吞掉，
        调度器一旦起来就崩会完全没有日志，任务再也不触发。"""
        try:
            await runner.start()
        except asyncio.CancelledError:
            raise
        except Exception as e:
            print(f"[{now()}] [调度] 协程异常退出: {type(e).__name__}: {e}")

    return asyncio.create_task(_run_scheduler()), runner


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
        "Web admin panel listening", "Admin panel started",
    )
    NOISE_PATTERNS = (
        re.compile(r"^Admin panel started \(in-process\):\s*pid=\d+,\s*url="),
    )
    clean = []
    for ln in lines:
        if re.match(r"^(\[|INFO|WARN|DEBUG|Error|✓|✗|Loading|Retriev)", ln):
            continue
        if ln.startswith(NOISE_PREFIXES):
            continue
        if any(p.match(ln) for p in NOISE_PATTERNS):
            continue
        clean.append(ln)
    return "\n".join(clean).strip() if clean else ""

def ask_agent_result(prompt: str, chat_key: str = "", timeout: int = ANSWER_TIMEOUT,
                     kind: str = "chat", scene: "Scene | None" = None):
    """统一 agent 出口，返回完整 AgentResult（需要 session_id 等元信息时用）。

    AGENT 未初始化时返回一个明确的失败结果，调用方不用各写一遍 None 判断。
    MR ② 阶段 B：scene 非空时会话 key 走 ROUTER（namespace 化）；
    scene 为 None 保持原样（chat_key 直传——watch/sched 已自行构造）。
    """
    if AGENT is None:
        print(f"[{now()}] [agent] 调用发生在初始化之前，已跳过: chat={chat_key}")
        return agent_client.AgentResult(ok=False, error="agent_not_ready")
    key = skey(chat_key, scene) if scene is not None else (chat_key or f"g:{GROUP_ID}")
    try:
        res = AGENT.ask(prompt, chat_key=key,
                        timeout=timeout, kind=kind)
    except Exception as e:
        # 迁移前 subprocess 失败一律被吞掉返回 ""，各 handler 走兜底文案。
        # 这里保持同样语义：异常不往上冒，转成失败结果。
        print(f"[{now()}] [agent] 调用异常({type(e).__name__}: {e}): chat={chat_key}")
        return agent_client.AgentResult(ok=False, error=f"{type(e).__name__}")
    if res.meta.get("degraded"):
        print(f"[{now()}] [agent] 本次降级到 -p: {chat_key}")
    if not res.ok and res.error:
        # 失败日志补打 error_detail（设计 Fix 5）：detail 已在 _prompt 截断
        # 300 字，且来自 SDK 异常文案，不含凭据；帮助定位 serve 僵死类故障。
        detail = res.meta.get("detail") or res.meta.get("error_detail") or ""
        print(f"[{now()}] [agent] 失败({res.error}"
              f"{'|' + detail if detail else ''}): chat={chat_key}")
    return res


def ask_agent(prompt: str, chat_key: str = "", timeout: int = ANSWER_TIMEOUT,
              kind: str = "chat", scene: "Scene | None" = None) -> str:
    """只要文本的调用方用这个（兼容旧的 str 返回值）。

    失败时返回空串，与迁移前 subprocess 超时/崩溃返回 "" 的行为一致：
    各 handler 会因此走到自己的兜底文案，而不是把半截回答发进群。
    MR ②：scene 参数同 ask_agent_result。
    """
    res = ask_agent_result(prompt, chat_key=chat_key, timeout=timeout,
                           kind=kind, scene=scene)
    return res.text if res.ok else ""


def answer_question(q: str, context: str, image_path: str = "", chat_key: str = "", sender: str = "", bot=None) -> tuple[str, bool]:
    """codeagent 答疑：FAQ 优先 → 源码分析。返回 (答案, 是否命中知识库)。

    同时告知 LLM 可通过本地回调接口给指定同事发 WeLink 消息，支持多步编排
    （如"查 MR → 发现需检视 → 给某人发消息"）。
    """
    image_hint = f"以下是用户发来的图片/文件路径，请用 Read 工具查看其内容：\n{image_path}\n\n" if image_path else ""
    is_private = chat_key.startswith("p:")
    if is_private:
        scope_line = "私聊中有这么一个问题"
        length_line = "最终输出完整、清晰的回答，可分段、可用列表，不要加字数限制。"
    else:
        scope_line = "群里有这么一个问题"
        length_line = "最终只输出可直接发回群里的极简回答（100 字以内，最多 2 句话，不要列表）。"
    # prompt 外置（阶段二）：prompts/qa.md，条件段（有图/私聊）由 {{#if}} 承担
    prompt = PROMPTS.get("qa", {
        "question": q,
        "scope_line": scope_line,
        "length_line": length_line,
        "image_hint": image_hint,
        "context": context,
        "faq_path": str(FAQ_PATH),
        "source_repo": SOURCE_REPO,
        "modules_desc": WEITSM_MODULES_DESC,
        "info_redline": info_redline(chat_key),
        "send_msg_path": str(BASE_DIR / "send_msg.py"),
        "example_account": ADMIN_ACCT or "l30026134",
    })
    answer = ask_agent(prompt, chat_key, scene=Scene.CHAT,
                       timeout=ANSWER_TIMEOUT * 2, kind="chat")
    if not answer:
        return "抱歉，这个问题处理超时或未能生成回答，请稍后重试，或简化问题后再问。", False
    if not is_private and len(answer) > _max_reply_len():
        answer = answer[:_max_reply_len()] + "…"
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

# 引用/转述前缀：WeLink 引用他人消息时会拼成「姓名 工号：原文」，
# 转述命令时写成「曹俊 00949692：/监听删除 xxx」。不剥掉的话命令会被
# 当成普通问题丢给 codeagent，整条鉴权流程被绕过。
_QUOTE_PREFIX_RES = (
    re.compile(r"^回复\s*[【\[]\s*[^】\]]*\s*[】\]]\s*[:：]\s*"),
    re.compile(r"^[^\s:：]{1,24}\s+[a-zA-Z]?(?:wx)?\d{6,10}\s*[:：]\s*"),
    # @ 提及：账号里可能带空格（@EA's bot），WeLink 用 U+2005 作分隔
    re.compile(r"^@[^/\n]{1,30}?[\s\u2005\u00a0]+(?=/)"),
    re.compile(r"^[^\s:：]{1,24}\s*[:：]\s*"),
)


def _strip_quote_prefix(text: str) -> str:
    """剥掉引用/转述前缀，露出真正的命令文本。"""
    t = text.strip()
    for _ in range(3):
        changed = False
        for pat in _QUOTE_PREFIX_RES:
            new = pat.sub("", t, count=1).strip()
            if new and new != t:
                t, changed = new, True
                break
        if not changed:
            break
    return t


def match_command(text: str) -> str | None:
    """规则匹配命令前缀，命中返回标签，未命中返回 None。

    两种命中方式：整句以命令开头，或任意一行以命令开头
    （引用前缀、多行消息里夹带命令都能识别）。
    """
    candidates = [text.strip(), _strip_quote_prefix(text)]
    for line in text.splitlines():
        line = line.strip()
        if line:
            candidates.append(line)
            candidates.append(_strip_quote_prefix(line))
    for cand in candidates:
        for pattern, label in COMMAND_RULES:
            if re.search(pattern, cand, re.IGNORECASE):
                return label
    return None

# 明显问候/闲聊短句，命中直接走 chitchat。
# 注意：中文后不能加 \b——"你好呀" 中 好/呀 都是 \w，无词边界，加了 \b 规则会失效。
CHITCHAT_PATTERNS = (
    r"^(你好|您好|hi|hello|hey|哈喽|嗨|早上好|下午好|晚上好|在吗|在不在|谢谢|多谢|辛苦|感谢|好的|好滴|收到|拜拜|再见)",
    r"^(吃了吗|吃饭没|忙不忙|在忙吗|怎么样|最近咋样|最近怎么样|干嘛呢|干啥呢)",
)

def match_chitchat(text: str) -> bool:
    """规则匹配明显问候/闲聊短句，命中返回 True。"""
    t = text.strip()
    # 去掉 @bot 前缀后判断，避免 "EA's bot 你好" 匹配失败
    t = re.sub(r"^@[^\s]+", "", t).strip()
    for pat in CHITCHAT_PATTERNS:
        if re.search(pat, t, re.IGNORECASE):
            return True
    return False

# 意图分类器 prompt（阶段二外置：prompts/router.md）
ROUTER_PROMPT_TEMPLATE = PROMPTS.raw("router").rstrip("\n")

def classify_intent(question: str, context: str = "") -> str:
    """LLM 路由：轻量分类，返回标签。失败默认 qa。

    走 ask_once（独立临时会话，用完即删）：既不污染群会话上下文，
    也不再每消息起一个 -p 进程。
    """
    prompt = ROUTER_PROMPT_TEMPLATE.format(question=question[:300], context=context[:200])
    if AGENT is None:
        return "qa"
    res = AGENT.ask_once(prompt, timeout=ROUTER_TIMEOUT)
    return _parse_router_label(res.text if res.ok else "")

# LLM 分类器允许输出的标签。help/teamwork/autofix 只能由显式命令触发，
# 自然语言（"你都能干什么"）一律落到 qa，由实际回答内容解决。
LLM_ROUTABLE_LABELS = {"qa", "chitchat", "codehub", "onebox", "wiki", "log_analysis"}

def _parse_router_label(stdout: str) -> str:
    """从路由输出中提取第一个有效标签，失败返回 qa。

    必须带下划线匹配：log_analysis 若按 [A-Za-z]+ 切分会变成 log/analysis，
    永远命不中，日志分析类消息会一直落到 qa。
    """
    text = re.sub(r"\x1b\[[0-9;]*m", "", stdout or "")
    for tok in re.findall(r"[A-Za-z_]+", text):
        low = tok.lower()
        if low in LLM_ROUTABLE_LABELS:
            return low
    return "qa"


# ══════════════════════════════════════════════════════════
# 多能力 Handler
# ══════════════════════════════════════════════════════════

# 能力清单（阶段二外置：templates/help-text.md；缺失时退化为提示语，不阻断）
def _load_help_text() -> str:
    p = TEMPLATES_DIR / "help-text.md"
    try:
        return p.read_text(encoding="utf-8-sig").rstrip("\n")
    except OSError:
        print(f"[{now()}] [模板] ⚠️ {p} 缺失，help 退化为提示语")
        return "（能力清单模板缺失，请检查 templates/help-text.md）"

HELP_TEXT = _load_help_text()

def handle_help(question, context, image_path, chat_key, sender, bot):
    return HandlerResult(HELP_TEXT, from_kb=True, write_kb=False)

def handle_chitchat(question, context, image_path, chat_key, sender, bot):
    """闲聊：codeagent -p + 闲聊 prompt（外置 prompts/chitchat.md），不查 FAQ/不分析源码。"""
    prompt = PROMPTS.get("chitchat", {
        "question": question,
        "context": context[:300],
        "info_redline": info_redline(chat_key),
        "send_msg_path": str(BASE_DIR / "send_msg.py"),
        "example_account": ADMIN_ACCT or "l30026134",
    })
    # MR ②：闲聊独立场景（session_chitchat_split 可热关回落 CHAT）
    answer = ask_agent(prompt, chat_key, scene=chitchat_scene(),
                       kind="chat") or "收到～"
    if len(answer) > _max_reply_len():
        answer = answer[:_max_reply_len()] + "…"
    return HandlerResult(answer, from_kb=True, write_kb=False)

def _strip_command_prefix(text: str, intent: str) -> str:
    """去掉 /codehub 等命令前缀。"""
    stripped = re.sub(rf"^/{intent}\s*", "", text.strip(), flags=re.IGNORECASE).strip()
    return stripped or text

def handle_skill_intent(intent: str, question: str, context: str, chat_key: str):
    """通用 skill handler：让 codeagent 自动调用对应 skill（外置 prompts/skill-operation.md）。"""
    skill_name = SKILL_NAMES.get(intent, intent)
    user_cmd = _strip_command_prefix(question, intent)
    prompt = PROMPTS.get("skill-operation", {
        "skill_name": skill_name,
        "user_cmd": user_cmd,
        "context": context[:200],
        "info_redline": info_redline(chat_key),
        "send_msg_path": str(BASE_DIR / "send_msg.py"),
        "example_account": ADMIN_ACCT or "l30026134",
    })
    answer = ask_agent(prompt, chat_key, scene=Scene.CHAT,
                       timeout=ANSWER_TIMEOUT * 2, kind="chat") or "操作未能完成，请稍后再试。"
    if len(answer) > _max_reply_len():
        answer = answer[:_max_reply_len()] + "…"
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
# 定时任务 Handler（/定时）
# ══════════════════════════════════════════════════════════

SCHEDULE_ALLOWED = set(CFG.get("schedule_allowed", []))
SCHEDULE_MAX_PER_USER = int(CFG.get("schedule_max_per_user", 10))


def _schedule_perm(sender: str, chat_key: str) -> tuple[bool, str]:
    """权限判定：私聊任何人可建（只能发自己）；群聊仅白名单。
    （阶段四 4.2：白名单与管理员走热加载快照）"""
    if chat_id_is_group(chat_key):
        if (sender in frozenset(_live("schedule_allowed", ()))
                or sender == _admin_acct()):
            return True, ""
        return False, ("🤖【WeITSMbot·定时】群聊中仅管理员可创建定时任务。\n"
                       "你可以私聊我创建，结果会私发给你。")
    return True, ""


# ══════════════════════════════════════════════════════════
# 消息监听 Handler（/监听）
# ══════════════════════════════════════════════════════════

WATCHER_ALLOWED = set(CFG.get("watcher_allowed", CFG.get("schedule_allowed", [])))
WATCH_MAX_PER_USER = int(CFG.get("watcher_max_per_user", 10))


def _watcher_perm(sender: str, chat_key: str) -> tuple[bool, str]:
    """监听规则会触发无人值守动作，权限比定时任务更严：
    私聊仅白名单；群聊仅白名单。默认沿用 schedule_allowed。
    （阶段四 4.2：白名单与管理员走热加载快照）
    """
    allowed = _live("watcher_allowed", ()) or _live("schedule_allowed", ())
    if sender in frozenset(allowed) or sender == _admin_acct():
        return True, ""
    return False, ("🤖【WeITSMbot·监听】监听规则会触发无人值守动作，"
                   "仅管理员可配置。如需开通请联系群主。")


def _admin_override(sender: str) -> bool:
    """管理员可跨人操作监听/定时任务。

    仅作用于命令通道（/监听、/定时），不影响 AI 写文件的权限限制。
    （阶段四 4.2：管理员账号热加载）
    """
    acct = _admin_acct()
    return bool(acct) and sender.lower() == acct.lower()


def _owner_scope(sender: str) -> str:
    """归属过滤值：管理员返回空串（不限归属），其他人返回自己的工号。"""
    return "" if _admin_override(sender) else sender


def handle_watch(question, context, image_path, chat_key, sender, bot):
    """监听模式：/监听 创建，/监听列表 等管理。"""
    ok, err = _watcher_perm(sender, chat_key)
    if not ok:
        return HandlerResult(err, from_kb=True, write_kb=False)

    body = re.sub(r"^/监听\s*", "", question).strip()
    low = body.lower()

    # 结果发送目标：群聊回本群；私聊发自己
    if chat_id_is_group(chat_key):
        notify = {"type": "group", "id": chat_key[2:]}
        group_id = chat_key[2:]
    else:
        notify = {"type": "private", "id": sender}
        group_id = ""

    # ── 管理命令 ──
    if body in ("列表", "list", ""):
        return HandlerResult(watcher.format_watcher_list(sender),
                             from_kb=True, write_kb=False)
    if low.startswith("详情"):
        wid = body[2:].strip()
        if not wid:
            return HandlerResult("用法：/监听详情 <id>", from_kb=True, write_kb=False)
        return HandlerResult(watcher.format_watcher_detail(wid, sender),
                             from_kb=True, write_kb=False)
    if low.startswith("删除") or low.startswith("delete"):
        wid = re.sub(r"^(删除|delete)", "", body, flags=re.I).strip()
        if not wid:
            return HandlerResult("用法：/监听删除 <id>", from_kb=True, write_kb=False)
        gone = watcher.remove_watcher(wid, _owner_scope(sender))
        return HandlerResult(f"✅ 已删除 `{wid}`" if gone
                             else f"未找到监听规则 `{wid}`（或不属于你）",
                             from_kb=True, write_kb=False)
    if low.startswith("暂停") or low.startswith("pause"):
        wid = re.sub(r"^(暂停|pause)", "", body, flags=re.I).strip()
        hit = watcher.set_enabled(wid, _owner_scope(sender), False)
        return HandlerResult(f"⏸ 已暂停 `{wid}`" if hit else f"未找到 `{wid}`",
                             from_kb=True, write_kb=False)
    if low.startswith("恢复") or low.startswith("resume"):
        wid = re.sub(r"^(恢复|resume)", "", body, flags=re.I).strip()
        hit = watcher.set_enabled(wid, _owner_scope(sender), True)
        return HandlerResult(f"▶️ 已恢复 `{wid}`" if hit else f"未找到 `{wid}`",
                             from_kb=True, write_kb=False)

    # ── 创建 ──（裸 /监听 走上方「列表」分支返回 list_empty+示例，无独立 usage 文案）

    mine = watcher.list_watchers(sender)
    max_rules = int(_live("watcher_max_per_user", WATCH_MAX_PER_USER) or 10)
    if len(mine) >= max_rules:
        try:
            txt = _render_tpl(watcher._watcher_tpl("limit_exceeded"), {
                "count": len(mine), "limit": max_rules})
            return HandlerResult(txt, from_kb=True, write_kb=False)
        except Exception:
            pass
        return HandlerResult(
            f"你已有 {len(mine)} 条监听规则，上限 {max_rules} 条。"
            "请先用 /监听删除 <id> 清理。", from_kb=True, write_kb=False)

    plan = watcher.parse_watcher(body, group_id)
    if not plan.get("ok"):
        try:
            txt = _render_tpl(watcher._watcher_tpl("parse_failed"), {
                "bot_display_name": _bot_display_name(),
                "ambiguity": plan.get("ambiguity", "")})
            return HandlerResult(txt, from_kb=True, write_kb=False)
        except Exception:
            pass
        return HandlerResult(
            f"🤖【{_bot_display_name()}·监听】没能理解这个触发规则：{plan.get('ambiguity')}\n"
            "请说清楚：谁（可省略）、说什么关键词、命中后做什么。",
            from_kb=True, write_kb=False)

    watcher.stash_pending(chat_key, plan, sender, group_id, notify)
    return HandlerResult(watcher.format_preview(plan, group_id),
                         from_kb=True, write_kb=False)


# 待确认阶段的三种批复：确认 / 取消 / 修改（修改必须带内容，裸"修改"也算）
_VERDICT_YES = ("是", "是的", "对", "对的对的", "好", "好的", "行", "可以", "同意",
                "确认", "创建", "yes", "y", "ok", "通过")
_VERDICT_NO = ("否", "取消", "不", "不要", "不用", "算了", "算了不用了",
               "no", "n", "cancel")
_MODIFY_RE = re.compile(r"^(修改|改一下|调整|revise|edit|modify)\b", re.I)


def _pending_verdict(text: str) -> str:
    """判断这条消息是不是对"待确认任务/规则"的批复。

    返回 "yes" / "no" / "modify"，不是批复返回空串。
    只认明确的短批复，避免待确认期间把正常提问也吞掉。
    """
    v = re.sub(r"^[@\s]+", "", text.strip()).strip()
    if not v or len(v) > 200:
        return ""
    low = v.lower()
    if _MODIFY_RE.match(low):
        return "modify"
    core = low.strip("。.!！~ ")
    if core in _VERDICT_YES:
        return "yes"
    if core in _VERDICT_NO:
        return "no"
    return ""


def handle_schedule(question, context, image_path, chat_key, sender, bot):
    """定时任务：创建 / 列表 / 详情 / 删除 / 暂停 / 恢复。"""
    ok, err = _schedule_perm(sender, chat_key)
    if not ok:
        return HandlerResult(err, from_kb=True, write_kb=False)

    body = re.sub(r"^/定时\s*", "", question).strip()
    low = body.lower()

    # 结果发送目标：私聊发自己；群聊发本群
    if chat_id_is_group(chat_key):
        receiver = {"type": "group", "id": chat_key[2:]}
    else:
        receiver = {"type": "private", "id": sender}

    # ── 管理命令 ──
    if body in ("列表", "list", ""):
        return HandlerResult(schedule_user.format_task_list(sender),
                             from_kb=True, write_kb=False)
    if low.startswith("详情"):
        tid = body[2:].strip()
        if not tid:
            return HandlerResult("用法：/定时详情 <id>", from_kb=True, write_kb=False)
        return HandlerResult(schedule_user.format_task_detail(sender, tid),
                             from_kb=True, write_kb=False)
    if low.startswith("删除") or low.startswith("delete"):
        tid = re.sub(r"^(删除|delete)", "", body, flags=re.I).strip()
        if not tid:
            return HandlerResult("用法：/定时删除 <id>", from_kb=True, write_kb=False)
        gone = schedule_user.remove_task(tid, sender)
        msg = f"✅ 已删除 `{tid}`" if gone else f"未找到任务 `{tid}`（或不属于你）"
        return HandlerResult(msg, from_kb=True, write_kb=False)
    if low.startswith("暂停") or low.startswith("pause"):
        tid = re.sub(r"^(暂停|pause)", "", body, flags=re.I).strip()
        hit = schedule_user.set_enabled(tid, sender, False)
        msg = f"⏸ 已暂停 `{tid}`" if hit else f"未找到任务 `{tid}`"
        return HandlerResult(msg, from_kb=True, write_kb=False)
    if low.startswith("恢复") or low.startswith("resume"):
        tid = re.sub(r"^(恢复|resume)", "", body, flags=re.I).strip()
        hit = schedule_user.set_enabled(tid, sender, True)
        msg = f"▶️ 已恢复 `{tid}`" if hit else f"未找到任务 `{tid}`"
        return HandlerResult(msg, from_kb=True, write_kb=False)

    # ── 创建 ──
    if not body:
        return HandlerResult(
            "🤖【WeITSMbot·定时】\n"
            "创建：直接说时间 + 要做什么，例如\n"
            "  @我 每天 9 点看看有没有待我检视的 MR\n"
            "管理：/定时列表｜/定时详情 <id>｜/定时暂停 <id>｜"
            "/定时恢复 <id>｜/定时删除 <id>",
            from_kb=True, write_kb=False)

    mine = schedule_user.list_user_tasks(sender)
    if len(mine) >= SCHEDULE_MAX_PER_USER:
        return HandlerResult(
            f"你已有 {len(mine)} 个定时任务，上限 {SCHEDULE_MAX_PER_USER} 个。"
            "请先用 /定时删除 <id> 清理。", from_kb=True, write_kb=False)

    plan = schedule_user.parse_schedule(body)
    if not plan.get("ok"):
        return HandlerResult(
            f"🤖【WeITSMbot·定时】没能理解这个时间描述：{plan.get('ambiguity')}\n"
            "请说得更明确些，例如「每天 9 点」「每周一 10 点」「每 2 小时」。",
            from_kb=True, write_kb=False)

    schedule_user.stash_pending(chat_key, plan, sender, receiver)
    return HandlerResult(schedule_user.format_preview(plan, receiver),
                         from_kb=True, write_kb=False)


# ══════════════════════════════════════════════════════════
# 定时任务 Handler（自然语言创建 + 管理）
# ══════════════════════════════════════════════════════════
# （SCHEDULE_ALLOWED 重复定义已删：与上方 :1421 同一定义，阶段三 3.4）


def _schedule_receiver(chat_key: str, sender: str) -> dict:
    """定时任务结果的投递目标。

    群聊 → 回本群；私聊 → 只发给自己（决策：私聊建任务只能发创建者）。
    """
    if chat_id_is_group(chat_key):
        return {"type": "group", "id": chat_key[2:]}
    return {"type": "private", "id": sender}


def _schedule_allowed(chat_key: str, sender: str) -> tuple[bool, str]:
    """群聊仅白名单可建；私聊任何人都可以（但只能发给自己）。
    （阶段四 4.2：白名单热加载）"""
    if not chat_id_is_group(chat_key):
        return True, ""
    if sender in frozenset(_live("schedule_allowed", ())):
        return True, ""
    return False, ("定时任务在群聊中仅限管理员创建。"
                   "你可以私聊我创建，结果只会发给你自己。")





# ══════════════════════════════════════════════════════════
# 日志分析 Handler
# ══════════════════════════════════════════════════════════

def _extract_zip(zip_path: str) -> str:
    """解压 zip 到临时目录，返回目录路径。失败返回空字符串。

    下载文件可能是"边写边返回"（写盘延迟），解压失败时短重试几次扛过窗口。
    """
    import zipfile
    import tempfile
    import time
    last_err = None
    for attempt in range(3):
        try:
            extract_dir = tempfile.mkdtemp(prefix="log_analysis_")
            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(extract_dir)
            print(f"[{now()}] 日志包已解压: {zip_path} → {extract_dir}")
            return extract_dir
        except Exception as e:
            last_err = e
            print(f"[{now()}] 解压失败(第{attempt + 1}/3次): {e}")
            time.sleep(2)
    return ""

def _is_large_log_zip(path: str, extract_dir: str = "") -> bool:
    """日志包是否算"大"（决定超时与提示语）。

    判断依据取两者较大：压缩包大小、解压后总大小。日志文本压缩比高，
    小 zip 解压后可能上 10MB，只看 zip 会误判成小包导致超时。
    解压目录未提供或计算失败时退回只看 zip。
    """
    if not path or not path.lower().endswith(".zip"):
        return False
    size_mb = 0.0
    try:
        size_mb = os.path.getsize(path) / 1048576
    except OSError:
        pass
    if extract_dir:
        try:
            total = 0
            for root, _dirs, names in os.walk(extract_dir):
                for n in names:
                    try:
                        total += os.path.getsize(os.path.join(root, n))
                    except OSError:
                        pass
            size_mb = max(size_mb, total / 1048576)
        except Exception:
            pass
    return size_mb > LARGE_LOG_ZIP_MB


def handle_log_analysis(question, context, image_path, chat_key, sender, bot):
    """日志分析：下载的 zip 自动解压，传路径让 LLM 自行读取分析。
    每次 /日志分析+文件 开新 session，后续追问复用同一 session。
    大日志包（>10MB）放宽超时到 30 分钟。
    """
    ck = chat_key or f"g:{GROUP_ID}"
    has_command = bool(re.match(r"^/(日志分析|log)\b", question.strip(), re.IGNORECASE))

    # 判断是首次分析还是后续追问。
    # 必须问 agent 层：会话 id 带 backend 前缀（sdk:/print:），直接读 STATE 拿不到。
    # MR ②：log 场景 key 走 router（tier 固化；无轮换——log 会话由 TTL 管理）
    log_key = skey(ck, Scene.LOG)
    is_followup = False
    has_session = bool(AGENT and AGENT.has_session(log_key))
    if has_session and AGENT.session_age(log_key) < LOG_SESSION_TTL:
        is_followup = not has_command  # 有命令前缀 = 新分析，无命令 = 追问
    elif has_session:
        AGENT.drop_session(log_key)                        # 过期清理

    if has_command:
        user_cmd = re.sub(r"^/(日志分析|log)\s*", "", question.strip(), flags=re.IGNORECASE).strip()
        if not user_cmd:
            user_cmd = "请分析日志中的异常和问题根因"
    else:
        user_cmd = question.strip()
        if not user_cmd:
            user_cmd = "请继续分析"

    attachment_hint = ""
    extract_dir = ""  # 无 zip 时保持空，供后面判断超时用
    if image_path:
        if image_path.lower().endswith(".zip"):
            extract_dir = _extract_zip(image_path)
            if extract_dir:
                attachment_hint = (
                    f"用户上传了一个日志压缩包，已解压到：{extract_dir}\n"
                    f"**重点关注 debug/ 下的 .txt 和 projects/ 下的 .jsonl。**\n"
                    f"**建议优先看时间更新的文件（文件名含日期如 2026-10-27，越新越优先），"
                    f"旧日志（如 10-21/10-22）需要时再看。**\n"
                    f"- debug/*.txt — 调试日志（关注 ERROR/WARN/异常堆栈/启动失败/鉴权）\n"
                    f"- projects/*.jsonl — 会话记录（关注工具调用链、assistant 回复、last-prompt）\n"
                    f"- projects/*/observability/obs.jsonl — 可观测性事件（context-prune、token 用量）\n"
                    f"可以先用 Bash `find {extract_dir} -type f` 列出文件（含大小和修改时间），"
                    f"据此从最相关的文件入手分析。\n\n"
                )
            else:
                attachment_hint = f"用户上传了一个 zip 文件但解压失败，原始文件路径：{image_path}\n请用 Read 工具尝试读取。\n\n"
        else:
            attachment_hint = f"用户上传了日志截图，文件路径：{image_path}\n请用 Read 工具查看图片内容并分析。\n\n"

    # prompt 外置（阶段二）：prompts/log-analysis.md / log-analysis-followup.md
    if is_followup:
        prompt = PROMPTS.get("log-analysis-followup", {
            "user_cmd": user_cmd,
            "info_redline": info_redline(chat_key),
        })
    else:
        prompt = PROMPTS.get("log-analysis", {
            "user_cmd": user_cmd,
            "attachment_hint": attachment_hint,
            "info_redline": info_redline(chat_key),
            "send_msg_path": str(BASE_DIR / "send_msg.py"),
        })

    # 大日志包（压缩包或解压后 >10MB）给足 30 分钟；小包沿用原超时
    timeout = (LARGE_LOG_TIMEOUT if _is_large_log_zip(image_path, extract_dir)
               else ANSWER_TIMEOUT * 3)

    # 会话键带 log: 前缀，与群答疑上下文隔离；会话落 state.json，重启后可继续追问
    if not is_followup and AGENT:
        AGENT.drop_session(log_key)          # 新分析 = 强制新会话（含内存缓存）
    res = ask_agent_result(prompt, chat_key=log_key, timeout=timeout, kind="log")

    answer = (res.text if res.ok else "") or "日志分析未能完成，请稍后再试。"
    return HandlerResult(answer, from_kb=True, write_kb=False)

def handle_teamwork(question, context, image_path, chat_key, sender, bot):
    """协作模式：/teamwork 进入后，后续消息直接对接 codeagent，不走意图路由。
    每次 /teamwork 开新 session，后续追问复用同一 session。
    """
    ck = chat_key or f"g:{GROUP_ID}"
    info = bot._teamwork_sessions.get(ck) if bot else None

    # 判断是首次进入（session_id 为空）还是后续追问
    is_first = not (info and info.get("session_id"))

    # 提取实际消息内容
    if is_first:
        user_msg = _strip_command_prefix(question, "teamwork")
    else:
        user_msg = question.strip()
    if not user_msg:
        user_msg = "请开始。"

    if is_first:
        # 首次：开新 session（prompt 外置阶段二：prompts/teamwork.md）
        task_desc = info.get("task", "") if info else ""
        if task_desc:
            intro_line = f"群成员发起了以下任务：{task_desc}"
        else:
            intro_line = f"群成员说：{user_msg}"
        prompt = PROMPTS.get("teamwork", {
            "intro_line": intro_line,
            "context": context[:200],
            "info_redline": info_redline(chat_key),
            "send_msg_path": str(BASE_DIR / "send_msg.py"),
        })
        # MR ②：teamwork 场景 key 走 router（topic 槽可轮换——协作换任务=换话题）
        tw_key = skey(ck, Scene.TEAMWORK)
        res = ask_agent_result(prompt, chat_key=tw_key, timeout=ANSWER_TIMEOUT * 3,
                               kind="teamwork")
        if res.ok and bot:
            bot._teamwork_sessions[ck]["session_id"] = res.session_id
            bot._save_teamwork_state()
            print(f"[{now()}] 协作新会话: {ck} → {res.session_id}")
        answer = res.text if res.ok else ""
    else:
        # 追问：复用同一会话（prompt 外置阶段二：prompts/teamwork-followup.md）
        tw_key = skey(ck, Scene.TEAMWORK)
        prompt = PROMPTS.get("teamwork-followup", {"user_msg": user_msg})
        res = ask_agent_result(prompt, chat_key=tw_key, timeout=ANSWER_TIMEOUT * 3,
                               kind="teamwork")
        # 会话失效已由 agent_client 内部重建一次；仍失败则清空状态让下次重开
        if not res.ok and res.error in ("http_404", "session_lost"):
            if AGENT:
                AGENT.drop_session(tw_key)
            bot._teamwork_sessions[ck]["session_id"] = ""
            bot._save_teamwork_state()
        if bot and ck in bot._teamwork_sessions:
            bot._teamwork_sessions[ck]["ts"] = time.time()
            bot._save_teamwork_state()
        answer = res.text if res.ok else ""

    answer = answer or "协作处理未能完成，请稍后再试。"
    if len(answer) > _max_reply_len():
        answer = answer[:_max_reply_len()] + "…"
    return HandlerResult(answer, from_kb=True, write_kb=False)

def _unpack_result(r):
    """兼容旧 2-tuple 和新 HandlerResult。"""
    if isinstance(r, HandlerResult):
        return r.answer, r.from_kb, r.write_kb
    return r[0], r[1], True

INTENT_HANDLERS = {
    "help": "handle_help",
    "config": "handle_config",
    "session": "handle_session",
    "chitchat": "handle_chitchat",
    "codehub": "handle_codehub",
    "onebox": "handle_onebox",
    "wiki": "handle_wiki",
    "teamwork": "handle_teamwork",
    "log_analysis": "handle_log_analysis",
    "autofix": "handle_autofix",
    "schedule": "handle_schedule",
    "watch": "handle_watch",
    "qa": "answer_question",
}


# ── MR ② 阶段 C：/会话 命令族（设计 3.5；模板 session-formats.json） ──

_SESSION_TPL_CACHE: dict | None = None
_SESSION_TPL_MTIME: float = -1.0


def _session_tpl(key: str) -> str:
    """读 templates/session-formats.json 文案（mtime 缓存，热生效）。"""
    global _SESSION_TPL_CACHE, _SESSION_TPL_MTIME
    p = BASE_DIR / "templates" / "session-formats.json"
    try:
        mtime = p.stat().st_mtime
    except OSError:
        return ""
    if _SESSION_TPL_CACHE is None or _SESSION_TPL_MTIME != mtime:
        try:
            _SESSION_TPL_CACHE = json.loads(p.read_text(encoding="utf-8-sig"))
            _SESSION_TPL_MTIME = mtime
        except Exception as e:
            print(f"[{now()}] [模板] session-formats.json 加载失败: {e}")
            _SESSION_TPL_CACHE, _SESSION_TPL_MTIME = {}, mtime
    return _SESSION_TPL_CACHE.get(key, "") or ""


def _session_render(key: str, **ctx) -> str:
    """渲染会话命令文案；模板缺失/渲染失败退化纯文本（不吞内容）。"""
    tpl = _session_tpl(key)
    if tpl:
        try:
            return _render_tpl(tpl, ctx)
        except Exception as e:
            print(f"[{now()}] [模板] session {key} 渲染失败({e})，退化纯文本")
    return f"[{key}] " + " ".join(str(v) for v in ctx.values())


def handle_session(question, context, image_path, chat_key, sender, bot):
    """/会话 命令族（MR ② 设计 3.5，评审定案：新话题/切槽全员、重置管理员或发起人）。

    /会话 / /会话列表   → 本会话点的会话清单（场景×话题×活跃时间）
    /新话题             → rotate（历史切断，旧槽保留可切回）
    /会话切 <tN>        → 切回话题槽
    /会话重置           → drop 当前 chat 会话（下一条消息重建）
    """
    ck = chat_key or f"g:{GROUP_ID}"
    q = question.strip()

    # /新话题
    if q.startswith("/新话题"):
        if not _live("session_topic_enabled", True):
            return HandlerResult(_session_render("topic_disabled"),
                                 from_kb=True, write_kb=False)
        topic = ROUTER.rotate_topic(ck, Scene.CHAT)
        return HandlerResult(
            _session_render("topic_rotated", topic=topic),
            from_kb=True, write_kb=False)

    body = re.sub(r"^/会话(列表)?\s*", "", q).strip()

    # /会话切 <tN>
    if body.startswith("切"):
        arg = body[1:].strip()
        if not _live("session_topic_enabled", True):
            return HandlerResult(_session_render("topic_disabled"),
                                 from_kb=True, write_kb=False)
        if ROUTER.switch_topic(ck, Scene.CHAT, arg):
            return HandlerResult(
                _session_render("topic_switched", topic=arg),
                from_kb=True, write_kb=False)
        return HandlerResult(
            _session_render("topic_invalid", topic=arg or "?",
                            max=int(_live("session_topic_max", 5) or 5)),
            from_kb=True, write_kb=False)

    # /会话重置
    if body.startswith("重置"):
        key = skey(ck, Scene.CHAT)
        if not _admin_override(sender):
            # 发起人判定：会话元数据里没有"发起人"概念（群会话是公共记忆），
            # 保守处理——非管理员一律拒绝（评审定案"管理员或发起人"中
            # 发起人仅适用私聊场景：私聊里 sender 即发起人）
            if not ck.startswith("p:"):
                return HandlerResult(_session_render("reset_denied"),
                                     from_kb=True, write_kb=False)
        if AGENT:
            AGENT.drop_session(key)
        SESSION_STORE.drop(key)
        return HandlerResult(
            _session_render("reset_done", session_key=key),
            from_kb=True, write_kb=False)

    # /会话 或 /会话列表（默认）——列本会话点
    rows = ROUTER.list_sessions(ck)
    if not rows:
        return HandlerResult(
            _session_render("list_empty", bot_display_name=_bot_display_name()),
            from_kb=True, write_kb=False)
    lines = [_session_render("list_header",
                             bot_display_name=_bot_display_name(),
                             count=len(rows))]
    cur_topic = ROUTER.current_topic(ck, Scene.CHAT)
    for r in rows[:10]:
        updated = time.strftime(
            "%m-%d %H:%M",
            time.localtime(r.get("updated_at") or 0)) if r.get("updated_at") else "-"
        mark = " ←当前" if (r["scene"] == "chat" and r["topic"] == cur_topic) else ""
        lines.append(_session_render(
            "list_item", scene=r["scene"], scope=r["scope"], tier=r["tier"],
            topic=r["topic"] + mark, updated=updated))
    lines.append(_session_render("list_footer"))
    return HandlerResult("\n".join(lines), from_kb=True, write_kb=False)


def handle_config(question, context, image_path, chat_key, sender, bot):
    """管理员运维命令（阶段四 4.4）：手动触发配置重载 + 当前生效值速览。

    仅管理员（admin_acct）可用；非管理员一律拒绝并提示。
    /config            → 立即热重载（等价于 watch 线程的下个周期）
    /config show       → 显示关键 L1 字段当前生效值
    """
    if not _admin_override(sender):
        return HandlerResult("🤖【WeITSMbot】/config 仅管理员可用",
                             from_kb=True, write_kb=False)
    body = re.sub(r"^/config\b|^/配置\b", "", question, flags=re.IGNORECASE).strip().lower()
    if body.startswith("show") or body.startswith("查看"):
        cfg = CONFIG_LOADER.current
        lines = [
            "🤖【WeITSMbot】当前生效配置（L1）",
            f"  group_id: {cfg['group_id']}",
            f"  group_ids: {len(_group_ids())} 个群",
            f"  internal_group_ids: {len(_internal_group_ids())} 个群",
            f"  bot_display_name: {_bot_display_name()}",
            f"  admin_acct: {_admin_acct()}",
            f"  max_reply_len: {_max_reply_len()}",
            f"  public_sender_max_rounds: {_public_sender_max_rounds()}",
            f"  enable_config_hot_reload: {cfg.get('enable_config_hot_reload', True)}",
            f"  _loaded_at: {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(cfg._loaded_at or 0))}",
        ]
        return HandlerResult("\n".join(lines), from_kb=True, write_kb=False)
    cfg = CONFIG_LOADER.check_reload()
    if cfg is None:
        # 再跑一次 load 强制刷新（mtime 无变化时 check_reload 返回 None）
        try:
            cfg = CONFIG_LOADER.load()
            return HandlerResult("🤖【WeITSMbot】配置已重载（内容无变化）",
                                 from_kb=True, write_kb=False)
        except ConfigError as e:
            return HandlerResult(f"🤖【WeITSMbot】重载失败：{e}",
                                 from_kb=True, write_kb=False)
    return HandlerResult("🤖【WeITSMbot】配置已热重载（L1 已生效；L0 变更需重启）",
                         from_kb=True, write_kb=False)


# ══════════════════════════════════════════════════════════
# 消息解析（WS 推送格式）
# ══════════════════════════════════════════════════════════

def strip_bot_mention(text: str) -> str:
    for name in _bot_mention_names():
        text = re.sub(rf"@?\s*{re.escape(name)}\s*", "", text)
    return text.strip()

def is_mentioned(text: str) -> bool:
    """检查消息文本是否 @ 了机器人：名字必须紧跟 @ 之后（允许 @ 与名字间有空白），
    纯文本提及机器人名字（不带 @）不算 @，不触发应答。
    名字后用负向前瞻 (?![A-Za-z0-9_]) 防止 @WeITSMbotXyz 之类的前缀误配；
    不能用 \b——CJK 也算词字符，\b 在"bot请"之间不生效。
    （阶段四 4.2：@ 名单热加载）"""
    for name in _bot_mention_names():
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
        # bot↔bot 防死循环：p_ 开头的公共账号（本 bot 除外）在同一 chat 连续触发回复的轮次计数，
        # 超过 PUBLIC_SENDER_MAX_ROUNDS 拒绝应答；任何真人（非 p_ 账号）发言即清零。
        self._public_rounds: dict[str, int] = {}  # chat_key → 连续公共账号回复轮次
        # 并发控制已下沉到 agent_client（每 chat_key 串行 + 全局 slot 上限），
        # 这里不再持有按会话的 asyncio 信号量。
        # 消息聚合：按 sender 攒 1 秒内的消息，避免文本+图片被拆成两次回答
        self._msg_buffers: dict[str, list[dict]] = {}
        self._msg_timers: dict[str, asyncio.TimerHandle] = {}
        self._batch_debounce = 3.0
        # WS action 请求/响应关联：req_id → (action, Future)，避免单例 future 并发错位
        self._pending_actions: dict[str, tuple[str, asyncio.Future]] = {}
        # 日志分析：用户先发 /日志分析 文本，后发文件，间隔可能很长
        # pending_log_analysis: {sender: {"question": str, "ts": float}}
        self._pending_log_analysis: dict[str, dict] = {}
        # 日志分析会话由 agent 层按 "log:<chat_key>" 统一管理（AGENT.has_session /
    # drop_session / session_age），这里不再单独维护内存字典。
# 自动修复：后台子进程句柄（单实例互斥）+ 主事件循环引用（供工作线程回群消息）
        self._autofix_proc = None
        self._loop = None
        # 协作模式：/teamwork 进入，独立 session，/teamwork 再按退出
        # _teamwork_sessions: {chat_key: {"session_id": str, "ts": float, "task": str}}
        self._teamwork_sessions: dict[str, dict] = {}
        self._load_teamwork_state()
        # 十六章：MR 检视任务表（内存 + STATE["mr_reviews"] 持久化）
        # {dedup_key: {"status", "finished_ts", ...}}；进行中/窗口内去重
        self._mr_tasks: dict[str, dict] = {}
        self._mr_running = 0

    def _load_teamwork_state(self):
        """从 STATE["teamwork"] 恢复协作模式状态。"""
        self._teamwork_sessions = dict(STATE.get("teamwork", {}))

    def _save_teamwork_state(self):
        """把协作模式状态写回 STATE["teamwork"]。

        该方法会被工作线程（handler）和事件循环线程同时调用，
        字典替换也必须在 STATE_LOCK 内，否则两个快照会互相覆盖。
        """
        with STATE_LOCK:
            STATE["teamwork"] = dict(self._teamwork_sessions)
            save_state(STATE)

    def is_teamwork_active(self, chat_key: str) -> bool:
        """检查该 chat_key 是否处于协作模式。

        只要内存态或持久化里任一有会话就算活跃：首次 ask 失败时
        内存的 session_id 可能还没来得及写入，但会话已经建出来了。
        """
        info = self._teamwork_sessions.get(chat_key)
        if info and info.get("session_id"):
            return True
        return bool(AGENT and AGENT.has_session(f"teamwork:{chat_key}"))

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
        """发消息到群/个人。

        WeLink 单条消息过长会被截断（实测 4800+ 字符只剩第一行），
        因此超过 SEND_CHUNK_CHARS 时按行切片分多条发送。
        """
        chunks = _split_message(text)
        print(f"[{now()}] 发群消息: receiver={group_id} "
              f"{len(text)}字符/{len(chunks)}片 text={text[:60]}...")
        for i, chunk in enumerate(chunks, 1):
            part = chunk
            if len(chunks) > 1:
                part = f"({i}/{len(chunks)})\n{chunk}"
            await self.send_action(
                "im_send_text_message_to_single", {"account": group_id, "text": part})
            if i < len(chunks):
                await asyncio.sleep(0.4)  # 分片间稍作间隔，避免乱序/限流
        return True

    async def send_reply_with_quote(self, receiver_id: str, msg_id: str, text: str,
                                    at_account: str = "") -> None:
        """带引用发送回复（im_send_combine_forward_message_reply）。
        没有 msgId 时退化为普通消息。"""
        if not msg_id:
            await self.send_group_message(text, receiver_id)
            return
        print(f"[{now()}] 发引用回复: receiver={receiver_id} msgId={msg_id} text={text[:60]}...")
        await self.send_action("im_send_combine_forward_message_reply", {
            "receiverId": receiver_id,
            "msgId": msg_id,
            "replyContent": text,
        })

    async def send_emoji_reply(self, receiver_id: str, msg_id: str, emoji_id: str = "\u2060[收到]") -> None:
        """给某条消息回复表情（im_add_emoji_reply），表示已收到。失败不阻塞主流程。"""
        if not msg_id:
            return
        _name = emoji_id.strip("\u2060").strip("[]") or "?"
        print(f"[{now()}] 发[{_name}]表情: receiver={receiver_id} msgId={msg_id}")
        await self.send_action("im_add_emoji_reply", {
            "receiverId": receiver_id,
            "msgId": msg_id,
            "emojiId": emoji_id,
        })

    # ── 十六章：MR 检视行为（mr_review 模式；设计 docs/design_behavior-module.md）──

    def _mr_entry(self, key: str) -> dict:
        """MR 任务条目：内存优先，STATE 兜底（重启后窗口去重仍有效）。"""
        return self._mr_tasks.get(key) or (STATE.get("mr_reviews") or {}).get(key) or {}

    def _mr_skip_reason(self, key: str) -> str:
        entry = self._mr_entry(key)
        if not entry:
            return ""
        status = entry.get("status", "")
        if status in ("pending", "running"):
            return "进行中"
        window = int(_live("mr_review_dedup_window_sec", _behavior.DEFAULT_DEDUP_WINDOW_SEC))
        finished = float(entry.get("finished_ts") or 0)
        if status == "done" and window > 0 and (time.time() - finished) < window:
            return "窗口内已检视"
        return ""

    def _mr_repo_busy(self, repo: str) -> bool:
        """同 repo 互斥判定（K6）：同 repo 的 MR 共享 clone 工作目录，
        并行会互相 checkout 串改——同 repo 同时只允许 1 个检视。"""
        return any(v.get("repo") == repo and v.get("status") in ("pending", "running")
                   for v in self._mr_tasks.values())

    async def _handle_mr_link(self, sender: str, group_id: str, text: str,
                              msg_id: str) -> bool:
        """mr_review 模式：识别 MR 链接并触发检视。返回 True 表示消息已被消费。

        链接正则白名单（域+merge_requests/数字）；触发白名单为空=全员；
        进行中/窗口内静默跳过；并发满回排队提示。
        """
        parsed = _behavior.extract_mr_link(text)
        if not parsed:
            return False
        mr_url, repo, mr_id = parsed

        allowed = [str(a).lower() for a in (_live("mr_review_trigger_accounts", ()) or ())]
        if allowed and sender.lower() not in allowed:
            print(f"[{now()}] [MR检视] 触发人不在白名单，忽略: sender={sender} mr={mr_id}")
            return False  # 交回 @bot 判定（若同时 @ 了仍可答疑）

        key = f"{repo}#{mr_id}"
        reason = self._mr_skip_reason(key)
        if reason:
            print(f"[{now()}] [MR检视] 跳过({reason}): mr={key} sender={sender}")
            return True

        # 同 repo 互斥（K6）：同 repo 的多个 MR 共享 clone 工作目录，
        # 并行会互相 checkout 串改（检视到错误代码）——同 repo 同时只跑 1 个。
        if self._mr_repo_busy(repo):
            print(f"[{now()}] [MR检视] 跳过(同repo进行中): mr={key} repo={repo}")
            tpl = BEHAVIOR_FORMATS.get(
                "mr_review_repo_busy",
                "🤖【{{bot}}】该仓库已有 MR 检视进行中，本条暂不受理，请稍后重贴链接。")
            await self.send_reply_with_quote(
                group_id, msg_id, _render_tpl(tpl, {"bot": _bot_display_name()}))
            return True

        max_conc = int(_live("mr_review_max_concurrent", 1))
        if self._mr_running >= max_conc:
            print(f"[{now()}] [MR检视] 并发已满({self._mr_running}/{max_conc})，排队提示: mr={key}")
            tpl = BEHAVIOR_FORMATS.get(
                "mr_review_queue",
                "🤖【{{bot}}】已有 MR 检视进行中（当前 {{running}} 个），本条暂不受理，请稍后重贴链接。")
            await self.send_reply_with_quote(
                group_id, msg_id,
                _render_tpl(tpl, {"bot": _bot_display_name(), "running": self._mr_running}))
            return True

        depth = str(_live("mr_review_depth", "full") or "full")
        depth = depth if depth in ("full", "quick") else "full"
        receiver_id = group_id if group_id and group_id != "0" else sender
        task = _behavior.MRReviewTask(
            mr_url=mr_url, repo=repo, mr_id=mr_id, trigger_by=sender,
            group_id=group_id or sender, msg_id=msg_id,
            receiver_id=receiver_id, depth=depth)

        print(f"[{now()}] [MR检视] 命中 mr={key} depth={depth} trigger={sender}")
        # 受理回执（复用既有「收到」表情协议）
        await self.send_emoji_reply(receiver_id, msg_id)
        # 记录 repo 供同 repo 互斥判定（status 落 pending 即占位）
        self._mr_tasks[key] = {"status": "pending", "started_ts": time.time(),
                               "repo": repo}
        asyncio.create_task(self._run_mr_review(task))
        return True

    async def _run_mr_review(self, task: "_behavior.MRReviewTask") -> None:
        """执行一次检视（异步，不阻塞消息泵）：full→skill 产物读取；quick→RISK 解析。

        结论→表情（配置化）→概要消息（可关）→状态落盘。任何异常按 fail 处理，
        绝不误报 ×/√。
        """
        key = task.dedup_key
        self._mr_running += 1
        task.status = "running"
        task.started_at = now()
        entry = self._mr_tasks.setdefault(key, {})
        entry.update({"status": "running", "started_ts": time.time()})
        risk = ""
        err = ""
        try:
            loop = asyncio.get_event_loop()
            timeout = int(_live("mr_review_timeout_sec", 1800))
            chat_key = f"mr_review:{key}"
            # 速度优化 P1：预置上下文路径与预算参数注入 prompt
            _coord = _behavior.product_coordinator_path(task.repo, task.mr_id)
            _vars = {
                "mr_url": task.mr_url,
                "coordinator_path": str(_coord),
                "context_path": str(_coord.parent / "review-context.md"),
                "context_max_lines": int(_live("mr_review_context_max_lines", 500)),
                "tool_budget": int(_live("mr_review_tool_budget", 40)),
            }
            if task.depth == "quick":
                prompt = PROMPTS.get("mr-review-quick", dict(_vars, tool_budget=3))
                reply = await loop.run_in_executor(
                    None, ask_agent, prompt, chat_key, timeout, "chat")
                # 结论以回复的 RISK:<level> 为主（可携带 medium_func 细分）
                risk = _behavior.parse_quick_result(reply)
            else:
                prompt = PROMPTS.get("mr-review", _vars)
                reply = await loop.run_in_executor(
                    None, ask_agent, prompt, chat_key, timeout, "chat")
                # full 同样以回复 RISK: 为主（支持 medium_func 细分）；
                # 产物 coordinator（四值枚举）作兜底
                risk = _behavior.parse_quick_result(reply)
                if not risk:
                    risk = _behavior.read_product_risk(
                        _behavior.product_coordinator_path(task.repo, task.mr_id))
                if not risk and not reply:
                    err = "agent 无输出（超时或后端不可用）"
        except Exception as e:
            err = f"{type(e).__name__}: {e}"
        finally:
            self._mr_running -= 1

        ok = bool(risk)
        emoji_map = dict(_live("mr_review_emoji_map", {}) or {})
        emoji_name = _behavior.map_risk_emoji(risk) if ok else emoji_map.get("fail", "叉")
        emoji_id = _behavior.emoji_payload(emoji_name)
        if emoji_id:
            await self.send_emoji_reply(task.receiver_id, task.msg_id, emoji_id)

        if bool(_live("mr_review_summary_reply", True)):
            tpl = BEHAVIOR_FORMATS.get(
                "mr_review_done" if ok else "mr_review_fail",
                "🤖【{bot}】MR 检视完成：{mr_url} 结论 {risk_level}")
            text = _render_tpl(tpl, {
                "bot": _bot_display_name(), "mr_url": task.mr_url,
                "mr_id": task.mr_id, "risk_level": risk or "未知",
                "emoji": emoji_name, "error": err[:200]})
            # 引用被检视的那条 MR 消息回复（msgId 缺失时自动退化为普通消息）
            await self.send_reply_with_quote(task.receiver_id, task.msg_id, text)

        task.status = "done" if ok else "fail"
        task.risk_level = risk
        task.emoji_sent = emoji_name
        task.finished_at = now()
        self._mr_tasks[key] = {**self._mr_tasks.get(key, {}),
                               **task.to_state(), "finished_ts": time.time()}
        try:
            state = STATE.setdefault("mr_reviews", {})
            state[key] = {**task.to_state(), "finished_ts": time.time()}
            save_state(STATE)
        except Exception as e:
            print(f"[{now()}] [MR检视] 状态落盘失败: {e}")
        print(f"[{now()}] [MR检视] 完成 mr={key} risk={risk or '未知'} "
              f"emoji={emoji_name} status={task.status}"
              + (f" err={err[:120]}" if err else ""))

    async def download_file(self, um_url: str, access_code: str, filename: str) -> str:
        """通过 WS action 下载文件到本地，返回本地路径。"""
        print(f"[{now()}] 下载文件: {filename} url={um_url} code={access_code}")
        # im_download_file 返回 {result: "本地路径"}
        # WS action 的响应异步到达，用请求 id 关联 future，避免并发/超时错位
        req_id = uuid.uuid4().hex
        fut = asyncio.get_event_loop().create_future()
        self._pending_actions[req_id] = ("im_download_file", fut)
        await self.send_action("im_download_file", {
            "umUrl": um_url,
            "umPlainAccessCode": access_code,
            "fileName": filename,
            "_reqId": req_id,
        })
        try:
            result = await asyncio.wait_for(fut, timeout=60)
            print(f"[{now()}] 下载响应: {str(result)[:300]}")
            local_path = result.get("result", "") if isinstance(result, dict) else ""
            if local_path:
                # WeLinkBot 先返回路径再异步写盘：等文件出现且非空。
                # 写盘可能分块、带停顿，无法靠"大小稳定"判完成，
                # 完整性由下游 _extract_zip 的多次重试兜底（qa 路径 codeagent 晚读也天然避让）。
                for _ in range(150):  # 最多等 15s
                    try:
                        if os.path.exists(local_path) and os.path.getsize(local_path) > 0:
                            break
                    except OSError:
                        pass
                    time.sleep(0.1)
            return local_path
        except asyncio.TimeoutError:
            print(f"[{now()}] 下载文件超时（60s 内未收到 WeLinkBot 响应）")
            return ""
        finally:
            self._pending_actions.pop(req_id, None)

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
            print(f"[{now()}] 跳过自身消息: sender={sender} group={group_id or '私聊'}")
            return
        # （阶段四 4.2：防自激前缀用热加载的显示名，改名即时生效）
        _b = _bot_display_name()
        if text.startswith(f"🤖【{_b}") or text.startswith(f"【{_b}】"):
            print(f"[{now()}] 跳过自身前缀消息: sender={sender} group={group_id or '私聊'}")
            return

        # 十六章：mr_review 行为模式——免 @ 识别 MR 链接。
        # 【必须先于 @检测】否则未 @ 的链接消息在下方直接 return，永远走不到。
        # 链接消息被本分支消费；其余消息仍走下方 @ 判定与答疑（叠加不排他）。
        if group_id and group_id != "0" and _group_behavior(group_id) == "mr_review":
            _live_ids = _group_ids()
            if not _live_ids or group_id in _live_ids:
                if await self._handle_mr_link(sender, group_id, text, msg_id):
                    return

        # 群消息必须 @，私聊（groupId 为空或 "0"）不需要 @
        is_private = not group_id or group_id == "0"
        if not is_private and not is_mentioned(text):
            print(f"[{now()}] 群消息未@机器人，忽略: group={group_id} sender={sender} text={text[:40]}")
            return

        # 群白名单：配置了 group_ids 时，只响应列表内的群（私聊不受限）
        # （阶段四 4.2：白名单走热加载快照，改 config 即时生效）
        if not is_private:
            live_group_ids = _group_ids()
            if live_group_ids and group_id not in live_group_ids:
                print(f"[{now()}] 非白名单群，忽略: group={group_id} sender={sender}")
                return

        # bot↔bot 防死循环：p_ 开头的公共账号连续对话超过上限轮次后不再应答；
        # 真人（非 p_ 账号）发言时计数清零——真人一插话循环自然断开。
        # （阶段四 4.2：轮次上限热加载）
        max_rounds = _public_sender_max_rounds()
        is_public_sender = sender.lower().startswith("p_") and sender.lower() != SELF_SENDER.lower()
        if is_public_sender:
            rounds = self._public_rounds.get(chat_key, 0) + 1
        else:
            rounds = 0
        self._public_rounds[chat_key] = rounds
        if is_public_sender and rounds > max_rounds:
            print(f"[{now()}] [防死循环] 公共账号 {sender} 在 {chat_key} 已连续 {rounds} 轮"
                  f"（上限 {max_rounds}），本轮不再应答")
            return

        # 去重
        if self._is_duplicate(sender, text):
            print(f"[{now()}] 重复消息跳过: {sender} → {text[:50]}")
            return

        # 已确认要处理 → 先回一个“收到”表情
        # receiver：回复目标 id；receiver_dict：结构化目标（调度/监听确认分支用）
        receiver_id = group_id if group_id and group_id != "0" else sender
        receiver = receiver_id
        await self.send_emoji_reply(receiver_id, msg_id)

        # 管理员私聊且有待审核队列：先按 FAQ 审核批复处理，不走正常答疑。
        # 仅 ADMIN_ACCT 本人可触发，其他用户私聊照常走答疑。
        # sender 大小写不稳定（WeLink 推送差异），须忽略大小写比较。
        if is_private and sender.lower() == _admin_acct().lower() and _load_review_queue():
            # 先判断这条消息是否真的是批复；不是则继续走正常答疑，不吞消息。
            if _parse_review_reply(text, _load_review_queue())[0] is not None:
                try:
                    loop = asyncio.get_running_loop()
                    result = await loop.run_in_executor(None, apply_review_reply, text)
                except Exception as e:
                    print(f"[{now()}] [审核] 处理异常: {type(e).__name__}: {e}")
                    result = f"审核批复处理失败：{type(e).__name__}: {e}"
                await self.send_group_message(result, sender)
                print(f"[{now()}] [审核] 管理员批复已处理: {text[:60]}")
                return
            print(f"[{now()}] [审核] 非批复消息，继续正常答疑: {text[:40]}")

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

        # 定时任务 / 监听规则确认：只有"是/否/修改"这类明确批复才拦截，
        # 其他消息照常答疑（否则待确认期间任何提问都会被吞掉）。
        # 且只有发起这条待确认任务的人能操作。
        _sch_owner = schedule_user.pending_owner(chat_key)
        _verdict_kind = _pending_verdict(question)
        if _sch_owner and _verdict_kind and _sch_owner != sender:
            await self.send_reply_with_quote(
                receiver, msg_id,
                f"🤖【WeITSMbot·定时】这条待确认任务由 {_sch_owner} 发起，"
                f"只有发起人可以确认/修改/取消。")
            print(f"[{now()}] [定时] 非发起人（{sender}）尝试批复，已拒绝")
            return
        if _verdict_kind and not _sch_owner and not watcher.pending_owner(chat_key):
            # 定时、监听都没有待确认项 → 明确告知，别让用户以为没反应
            await self.send_reply_with_quote(
                receiver, msg_id,
                "🤖【WeITSMbot·定时/监听】当前没有待确认的任务或规则"
                "（待确认有效期 5 分钟）。请重新发送创建命令。")
            print(f"[{now()}] [定时] 无待确认项，批复已提示")
            return
        if _sch_owner and _sch_owner == sender and _verdict_kind:
            verdict = re.sub(r"^[@\s]+", "", question).strip()
            low_v = verdict.lower()
            if re.match(r"^(修改|改一下|调整|revise|edit|modify)\b", low_v):
                # 用户要改："修改 <新描述>" 重新解析；只说"修改"则提示补充
                new_body = re.sub(r"^(修改|改一下|调整|revise|edit|modify)[\s:：]*",
                                  "", verdict, flags=re.I).strip()
                orig = schedule_user.pop_pending(chat_key, sender)
                if not new_body:
                    if orig:
                        # 没给新描述，把原任务放回待确认，避免丢失
                        schedule_user.stash_pending(chat_key, orig["plan"],
                                                    orig["sender"], orig["receiver"])
                        reply = ("🤖【WeITSMbot·定时】请把新的时间描述发我，例如：\n"
                                 "「修改 每天 9 点」「修改 每 2 小时」\n"
                                 "原预览：\n" + schedule_user.format_preview(
                                     orig["plan"], orig["receiver"]))
                    else:
                        reply = "🤖【WeITSMbot·定时】待确认任务已失效，请重新创建。"
                    await self.send_reply_with_quote(receiver, msg_id, reply)
                    return
                plan = schedule_user.parse_schedule(
                    new_body, base=orig["plan"] if orig else None)
                if not plan.get("ok"):
                    if orig:
                        schedule_user.stash_pending(chat_key, orig["plan"],
                                                    orig["sender"], orig["receiver"])
                    reply = (f"🤖【WeITSMbot·定时】没理解这次修改：{plan.get('ambiguity')}\n"
                             "可只改时间（「每天 9 点」）或只改内容（「改成查待我检视的 MR」），"
                             "未提到的部分会沿用原配置。原任务还在待确认。")
                    await self.send_reply_with_quote(receiver, msg_id, reply)
                    return
                receiver_c = orig["receiver"] if orig else _schedule_receiver(chat_key, sender)
                schedule_user.stash_pending(chat_key, plan, sender, receiver_c)
                reply = ("🤖【WeITSMbot·定时】已按新描述更新，请再次确认：\n"
                         + schedule_user.format_preview(plan, receiver_c))
                await self.send_reply_with_quote(receiver, msg_id, reply)
                print(f"[{now()}] [定时] 用户修改待确认任务")
                return
            if _verdict_kind == "yes":
                item = schedule_user.pop_pending(chat_key, sender)
                if item:
                    task = schedule_user.build_task(
                        item["plan"], item["sender"], item["receiver"])
                    schedule_user.add_task(task)
                    reply = (f"🤖【WeITSMbot·定时】✅ 已创建\n"
                             f"📌 {task['label']}\n"
                             f"⏰ {schedule_user.next_run_of(task['cron'])} 起\n"
                             f"ID：{task['id']}\n"
                             f"用 /定时详情 {task['id']} 查看，/定时删除 {task['id']} 删除")
                    await self.send_reply_with_quote(receiver, msg_id, reply)
                    print(f"[{now()}] [定时] 已创建 {task['id']}")
                    return
            elif _verdict_kind == "no":
                schedule_user.pop_pending(chat_key, sender)
                reply = "🤖【WeITSMbot·定时】已取消，未创建任务。"
                await self.send_reply_with_quote(receiver, msg_id, reply)
                print(f"[{now()}] [定时] 用户取消创建")
                return
            else:
                reply = ("🤖【WeITSMbot·定时】未识别这个批复，任务仍在待确认。\n"
                         "可用：「是」创建　「否」取消　「修改 <新描述>」调整"
                         "（有效期 5 分钟）")
                await self.send_reply_with_quote(receiver, msg_id, reply)
                return

        # 监听规则确认同样只认发起人
        _watch_owner = watcher.pending_owner(chat_key)
        if _watch_owner and _verdict_kind and _watch_owner != sender:
            await self.send_reply_with_quote(
                receiver, msg_id,
                f"🤖【WeITSMbot·监听】这条待确认规则由 {_watch_owner} 发起，"
                f"只有发起人可以确认/修改/取消。")
            print(f"[{now()}] [监听] 非发起人（{sender}）尝试批复，已拒绝")
            return
        if _watch_owner and _watch_owner == sender and _verdict_kind:
            verdict = re.sub(r"^[@\s]+", "", question).strip()
            low_v = verdict.lower()
            if re.match(r"^(修改|改一下|调整|revise|edit|modify)\b", low_v):
                new_body = re.sub(r"^(修改|改一下|调整|revise|edit|modify)[\s:：]*",
                                  "", verdict, flags=re.I).strip()
                orig = watcher.pop_pending(chat_key, sender)
                if not new_body:
                    if orig:
                        watcher.stash_pending(chat_key, orig["plan"],
                                              orig["sender"], orig["group_id"],
                                              orig["notify"])
                        reply = ("🤖【WeITSMbot·监听】请把新的监听描述发我，例如：\n"
                                 "「修改 有人说到 MR 检视时提醒我」\n"
                                 "原预览：\n" + watcher.format_preview(
                                     orig["plan"], orig["group_id"]))
                    else:
                        reply = "🤖【WeITSMbot·监听】待确认规则已失效，请重新创建。"
                    await self.send_reply_with_quote(receiver, msg_id, reply)
                    return
                gid = orig["group_id"] if orig else ""
                plan = watcher.parse_watcher(
                    new_body, gid, base=orig["plan"] if orig else None)
                if not plan.get("ok"):
                    if orig:
                        watcher.stash_pending(chat_key, orig["plan"],
                                              orig["sender"], orig["group_id"],
                                              orig["notify"])
                    reply = (f"🤖【WeITSMbot·监听】没理解这次修改："
                             f"{plan.get('ambiguity') or plan.get('error') or '描述不明确'}\n"
                             "可只改触发条件或只改动作，未提到的部分会沿用原规则。"
                             "原规则还在待确认。")
                    await self.send_reply_with_quote(receiver, msg_id, reply)
                    return
                notify_c = orig["notify"] if orig else (
                    {"type": "group", "id": chat_key[2:]} if chat_id_is_group(chat_key)
                    else {"type": "private", "id": sender})
                sender_c = orig["sender"] if orig else sender
                watcher.stash_pending(chat_key, plan, sender_c, gid, notify_c)
                reply = ("🤖【WeITSMbot·监听】已按新描述更新，请再次确认：\n"
                         + watcher.format_preview(plan, gid))
                await self.send_reply_with_quote(receiver, msg_id, reply)
                print(f"[{now()}] [监听] 用户修改待确认规则")
                return
            if _verdict_kind == "yes":
                item = watcher.pop_pending(chat_key, sender)
                if item:
                    w = watcher.build_watcher(
                        item["plan"], item["group_id"],
                        item["sender"], item["notify"])
                    watcher.add_watcher(w)
                    reply = (f"🤖【WeITSMbot·监听】✅ 已创建\n"
                             f"📌 {w['label']}\n"
                             f"🔍 条件：{w.get('keywords') or w.get('keywords_any') or w.get('regex')}\n"
                             f"ID：{w['id']}\n"
                             f"用 /监听详情 {w['id']} 查看，/监听删除 {w['id']} 删除")
                    await self.send_reply_with_quote(receiver, msg_id, reply)
                    print(f"[{now()}] [监听] 已创建 {w['id']}")
                    return
            elif _verdict_kind == "no":
                watcher.pop_pending(chat_key, sender)
                reply = "🤖【WeITSMbot·监听】已取消，未创建规则。"
                await self.send_reply_with_quote(receiver, msg_id, reply)
                print(f"[{now()}] [监听] 用户取消创建")
                return
            else:
                reply = ("🤖【WeITSMbot·监听】未识别这个批复，规则仍在待确认。\n"
                         "可用：「是」创建　「否」取消　「修改 <新描述>」调整"
                         "（有效期 5 分钟）")
                await self.send_reply_with_quote(receiver, msg_id, reply)
                return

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

        # /teamwork 切换：第一次进入 → 开新 session；第二次 → 退出
        cmd = match_command(question)
        if cmd == "teamwork":
            ck = chat_key
            is_bare = not re.sub(r"^/(teamwork|协作)\s*", "", question.strip(), flags=re.IGNORECASE).strip()
            if is_bare and ck in self._teamwork_sessions and self._teamwork_sessions[ck].get("session_id"):
                # 第二次 /teamwork → 退出
                self._teamwork_sessions.pop(ck, None)
                if AGENT:
                    AGENT.drop_session(skey(ck, Scene.TEAMWORK))   # 退出即释放会话
                self._save_teamwork_state()
                reply = "🤖【WeITSMbot·协作】已退出协作模式，后续消息恢复正常路由。"
                await self.send_group_message(reply, group_id if group_id and group_id != "0" else sender)
                return
            # 第一次 /teamwork（或带任务描述）→ 进入
            user_task = re.sub(r"^/(teamwork|协作)\s*", "", question.strip(), flags=re.IGNORECASE).strip()
            # 每次进入协作模式都开新会话：先丢弃上次残留的（含内存缓存）
            if AGENT:
                AGENT.drop_session(skey(ck, Scene.TEAMWORK))
            self._teamwork_sessions[ck] = {"session_id": "", "ts": time.time(), "task": user_task}
            self._save_teamwork_state()
            # 上下文（用于 handle_teamwork 首次 prompt）
            context = recent_context(chat_key=chat_key)
            quoted = parsed.get("quoted_content", "")
            if quoted:
                context = f"【用户引用的消息】\n{quoted}\n【用户引用的消息结束】\n\n{context}"
            if user_task:
                wait_msg = "🤖【WeITSMbot·协作】已进入协作模式。"
                await self.send_group_message(wait_msg, group_id if group_id and group_id != "0" else sender)
                # 立刻把任务发给 codeagent（开新 session）
                result = await loop.run_in_executor(
                    None, handle_teamwork, user_task, context, image_path, chat_key, sender, self
                )
                answer, from_kb, write_kb_flag = _unpack_result(result)
                reply = format_group_reply(question, answer, "teamwork")
                await self.send_group_message(reply, group_id if group_id and group_id != "0" else sender)
            else:
                wait_msg = "🤖【WeITSMbot·协作】已进入协作模式，请描述你要做的任务。"
                await self.send_group_message(wait_msg, group_id if group_id and group_id != "0" else sender)
            return

        # 日志分析两步处理：文本先到没文件 → 存住等文件；文件后到没命令 → 查是否有待处理
        if cmd == "log_analysis" and not image_path:
            # /日志分析 来了但没文件 → 存住，提示用户发文件
            self._pending_log_analysis[sender] = {"question": question, "ts": time.time()}
            print(f"[{now()}] 日志分析等待文件: sender={sender}")
            wait_msg = "🤖【WeITSMbot】请发送日志压缩包（zip）或截图，我将为您分析。"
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
            # 规则优先：明显问候/闲聊短句直接走 chitchat，省一次 LLM 分类调用
            if intent == "qa" and match_chitchat(question):
                intent = "chitchat"
                print(f"[{now()}] 规则命中闲聊: {question[:30]}")
            if intent == "qa":
                # ① 协作模式 → 直接走协作 handler（跳过 LLM 分类）
                if self.is_teamwork_active(chat_key):
                    intent = "teamwork"
                    print(f"[{now()}] 协作模式直连: {chat_key}")
                # ② 日志分析追问 → 延续日志分析会话
                elif AGENT and AGENT.has_session(f"log:{chat_key}") and \
                     AGENT.session_age(f"log:{chat_key}") < LOG_SESSION_TTL:
                    intent = "log_analysis"
                    print(f"[{now()}] 延续日志分析会话: {chat_key}")
                # ③ 正常 LLM 分类
                else:
                    if AGENT and AGENT.has_session(f"log:{chat_key}"):
                        AGENT.drop_session(f"log:{chat_key}")   # 过期清理
                    intent = await loop.run_in_executor(None, classify_intent, question, context)
            handler_name = INTENT_HANDLERS.get(intent, "answer_question")
            handler = globals()[handler_name]
            print(f"[{now()}] 意图路由: {intent} → {handler_name}")
        else:
            # 路由器关闭时，teamwork 仍生效
            if self.is_teamwork_active(chat_key):
                handler = handle_teamwork
            else:
                handler = answer_question

        # 日志分析：先发一条"请稍候"提示，因为分析耗时较长
        if intent == "log_analysis":
            if _is_large_log_zip(image_path):
                wait_msg = "🤖【WeITSMbot】识别到压缩包较大，分析需要更多时间，请耐心等待…"
            else:
                wait_msg = "🤖【WeITSMbot】日志分析需要一些时间，敬请耐心等待…"
            if group_id and group_id != "0":
                await self.send_group_message(wait_msg, group_id)
            else:
                await self.send_group_message(wait_msg, sender)

        # 执行 handler（在线程池里跑；并发由 agent_client 内部控制）
        result = await loop.run_in_executor(
            None, handler, question, context, image_path, chat_key, sender, self
        )

        # 统一后处理
        # handler 里可能调过 codeagent（有文件权限），先核对业务文件是否被动过；
        # 若被外部改动只告警不阻断，然后刷新基线避免重复报警。
        biz_check_integrity()
        answer, from_kb, write_kb_flag = _unpack_result(result)
        if write_kb_flag and not from_kb and "抱歉" not in answer:
            write_kb(question, answer, sender)
        biz_refresh_baseline()

        # 记录问答
        log_qa(sender, question, answer, from_kb, chat_key)

        # 发回复：群消息回群，私聊回私聊（用 sender 工号），带引用
        reply = format_group_reply(question, answer, intent)
        if group_id and group_id != "0":
            receiver_id = group_id
            at_account = sender  # 群聊 @ 提问人
        else:
            receiver_id = sender  # 私聊：用发送者工号
            at_account = ""
        await self.send_reply_with_quote(receiver_id, msg_id, reply, at_account)

        print(f"[{now()}] 处理完成: intent={intent} q={question[:40]} a={answer[:200]}")

    async def _safe_handle(self, parsed: dict):
        """handle_message 的安全包装：捕获异常并回消息告知，不能静默无响应。"""
        try:
            await self.handle_message(parsed)
        except Exception as e:
            # 完整 traceback 落日志（设计 Fix 4）：异常摘要不足以定位调用链，
            # 11-12 事故靠 SDK debug 文件反推的教训。群内回执仍只发摘要。
            import traceback
            print(f"[{now()}] [消息处理异常] {type(e).__name__}: {e}\n"
                  f"{traceback.format_exc()}")
            try:
                gid = parsed.get("groupId") or ""
                target = gid if gid and gid != "0" else parsed.get("sender", "")
                if target:
                    await self.send_group_message(
                        f"🤖【WeITSMbot】处理这条消息时出错：{type(e).__name__}: {e}\n"
                        f"请稍后重试；若持续出现，请把这条错误发给小曹。", target)
            except Exception as e2:
                print(f"[{now()}] [消息处理异常] 错误回执也发送失败: {e2}")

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
            result = msg.get("result") or msg
            action = msg.get("action", "")
            # 优先按 _reqId + action 路由到对应 future（防并发/不同 action 错位）
            req_id = msg.get("_reqId") or (result.get("_reqId") if isinstance(result, dict) else None)
            entry = self._pending_actions.get(req_id) if req_id else None
            if entry and entry[0] == action and not entry[1].done():
                entry[1].set_result(result)
            else:
                # WeLinkBot 没回传 _reqId 时，按 action 名找匹配的未完成 future
                for pending_action, f in self._pending_actions.values():
                    if pending_action == action and not f.done():
                        f.set_result(result)
                        break
            return

        # WeLink 消息推送：按 sender 聚合 1 秒内的消息，避免文本+图片被拆成两次回答
        if msg.get("type") == "weLinkMessage":
            parsed = parse_ws_message(msg)
            if parsed:
                # 监听模式必须在 debounce 之前：命中关键词的群消息通常不 @ bot，
                # 进入缓冲后会被"未 @ 则丢弃"直接过滤掉。
                self._check_watchers(parsed)
                self._buffer_message(parsed)
            return

    def _check_watchers(self, parsed: dict) -> None:
        """关键词监听：命中则起后台线程执行动作，不阻塞收消息。"""
        biz_check_integrity()   # 顺带看业务文件有没有被外部改过（只告警）
        group_id = parsed.get("groupId", "") or ""
        sender = parsed.get("sender", "") or ""
        text = parsed.get("text", "") or ""
        if not text:
            return
        try:
            items = watcher.load_watchers()
        except Exception as e:
            print(f"[{now()}] [监听] 加载规则失败: {e}")
            return
        for w in items:
            try:
                hit, why = watcher.match(w, group_id, sender, text)
            except Exception as e:
                print(f"[{now()}] [监听] {w.get('id')} 匹配异常: {e}")
                continue
            if not hit:
                continue
            if not watcher.cooldown_ok(w):
                print(f"[{now()}] [监听] {w['id']} 冷却中，跳过（{why}）")
                continue
            print(f"[{now()}] [监听] {w['id']} 命中（{why}）→ 启动动作")
            threading.Thread(
                target=run_watcher_action,
                args=(w, sender, text, self),
                daemon=True, name=f"watch-{w['id'][:16]}",
            ).start()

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
        if not valid_account(account, CFG.get("account_patterns")):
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
    print(f"[{now()}] ═══ WeITSMbot 单进程 WS 架构启动 ═══")
    print(f"[{now()}] 默认群: {GROUP_ID}")
    print(f"[{now()}] 群白名单: {sorted(GROUP_IDS) if GROUP_IDS else '（未配置，响应所有群）'}")
    print(f"[{now()}] WS: {WS_URL}")
    print(f"[{now()}] sessions: {len(STATE.get('sessions', {}))} 个聊天会话")
    print(f"[{now()}] source_repo: {SOURCE_REPO}")

    # 扫描 WeITSM 各模块下辖代码仓（启动首扫 + 每 5 分钟重扫，自动跟进子仓增删）
    start_module_scanner()
    print(f"[{now()}] 模块清单: {sum(len(v) for v in WEITSM_MODULE_REPOS.values())} 个代码仓，扫描周期 {MODULE_SCAN_INTERVAL}s")

    # 配置热加载（阶段四 4.1）：mtime 轮询，L1/L2 变更 5 秒内生效；L0 只 WARN
    CONFIG_LOADER.watch(interval=5.0)
    print(f"[{now()}] 配置热加载: 已启动（5s 轮询；enable_config_hot_reload="
          f"{CONFIG_LOADER.current.get('enable_config_hot_reload', True)}）")

    # 启动 WeLinkBot.exe
    bot_proc = start_welinkbot()

    # CodeAgent 调用层：SDK（常驻 serve）优先，不可用时回落 -p。
    # 必须在调度器与 WS 之前就绪，避免首条消息打进未初始化的 backend。
    global AGENT
    AGENT = agent_client.build_agent(
        CFG, runner=run_cmd, cleaner=extract_final_reply,
        session_store=SESSION_STORE, secrets=SECRETS)

    # 启动 WS 客户端
    bot = WSBot()
    # 启动 HTTP 回调服务（与 WS 并行）
    callback_runner = await start_callback_server(bot)
    # FAQ 合并已统一交给调度器（tasks.json 的 faq_merge 任务），不再有进程内定时器
    # 统一调度器：tasks.json 与 tasks_user.json 里启用的任务
    sched = start_scheduler(bot)
    sched_task, sched_runner = sched if sched else (None, None)
    try:
        await bot.connect()
    except KeyboardInterrupt:
        print(f"\n[{now()}] 机器人已停止")
    finally:
        if sched_runner:
            sched_runner.stop()
        if sched_task:
            sched_task.cancel()
        if callback_runner:
            await callback_runner.cleanup()
        if AGENT is not None:
            AGENT.close()
        bot.stop()

if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print(f"\n[{now()}] 已退出")
        sys.exit(0)

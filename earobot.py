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
from eabot import state as _state  # T17：STATE 受控访问（DD-003/DD-101）
from eabot.runtime import RuntimeContext  # T14：依赖注入容器（DD-002）

CONFIG_LOADER = ConfigLoader(BASE_DIR)
try:
    # Config 是 frozen dataclass，带 dict 兼容访问（CFG["x"] / CFG.get），
    # 下方既有常量读取零改动；schema 默认值与改造前运行值一致
    # 【T14 过渡兼容：CFG 禁新引用——新代码一律经 RUNTIME.live()（DD-002）】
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


def _mr_review_group_ids() -> list:
    """三十七章：全部 MR 检视群（group_ids ∪ group_behaviors=mr_review 的群）。"""
    ids = {str(g) for g in (_group_ids() or ()) if str(g).strip()}
    for gid, beh in (_group_behaviors() or {}).items():
        if str(beh).strip().lower() == "mr_review" and str(gid).strip():
            ids.add(str(gid))
    return sorted(ids)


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
# 状态持久化（T17 迁移：核心在 eabot/state.py，此处为兼容导入 + 装配点）
# ══════════════════════════════════════════════════════════

# 兼容导入（签名/语义不变）；写路径统一经 _state.update(key, fn) /
# _state.persist() 受控入口（单一锁串行化写-落盘，消除丢失更新窗口）
load_state = _state.load_state
save_state = _state.save_state
STATE_LOCK = _state.STATE_LOCK

# 装配点：注入 state.json 路径并装载 STATE（earobot.STATE 与
# eabot.state.STATE 为同一 dict 对象）
_state.init(STATE_FILE)
STATE = _state.STATE
# 迁移旧版单一 session_id → 按聊天单位隔离的 sessions 字典
if not STATE.get("sessions"):
    _legacy_sid = STATE.pop("session_id", None) or CFG.get("session_id")

    def _init_sessions(cur):
        cur = cur if isinstance(cur, dict) else {}
        if _legacy_sid and GROUP_ID:
            cur[f"g:{GROUP_ID}"] = _legacy_sid
        return cur

    _state.update("sessions", _init_sessions)
# 迁移：teamwork 字段（/teamwork 协作模式状态）
if "teamwork" not in STATE:
    _state.update("teamwork", lambda cur: cur if isinstance(cur, dict) else {})
# 迁移：session_meta（会话类型/创建时间，用于 TTL 与日志分析会话持久化）
if "session_meta" not in STATE:
    _state.update("session_meta", lambda cur: cur if isinstance(cur, dict) else {})

# T14（DD-002）：RuntimeContext 依赖注入容器——业务域函数签名渐进改为
# 「参数收 context 或显式依赖」，不一次性大爆炸；bot 发送句柄与 AGENT
# 分别在 WSBot 实例化 / AGENT 构建后经 register_* 注册（见 main()）。
RUNTIME = RuntimeContext(loader=CONFIG_LOADER, fallback=CFG, secrets=SECRETS,
                         state_module=_state,
                         paths={"records_dir": RECORDS_DIR, "faq": FAQ_PATH,
                                "faq_pending": FAQ_PENDING_PATH,
                                "faq_review": FAQ_REVIEW_PATH,
                                "skill": SKILL_PATH})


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
            _state.persist()

    def drop(self, key: str) -> None:
        with STATE_LOCK:
            STATE.setdefault("sessions", {}).pop(key, None)
            STATE.setdefault("session_meta", {}).pop(key, None)
            _state.persist()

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
            _state.persist()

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

    T17 迁移：核心判定在 eabot/state.py（skey）；此处注入装配依赖
    （ROUTER/_live 结果/GROUP_ID/STATE 快照）并薄委托——行为不变。

    话题轮换关（session_topic_enabled=false）时固定 main 槽；
    chitchat 拆分关（session_chitchat_split=false）时闲聊回落 CHAT 场景
    ——由调用方传 scene 前先判断，本函数不重复决策。
    """
    return _state.skey(chat_key, scene,
                       fallback_group_id=GROUP_ID,
                       topic_enabled=bool(_live("session_topic_enabled", True)),
                       router=ROUTER,
                       internal_group_ids=_internal_group_ids(),
                       sessions=STATE.get("sessions", {}))


def _router_sessions_of(chat_key: str) -> list[str]:
    """该 chat_key 下已存在的新格式会话 key（漂移检测用；薄委托 eabot/state.py）。"""
    return _state.router_sessions_of(STATE.get("sessions", {}), chat_key)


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
    _state.persist()
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] [会话] "
          f"旧 key 迁移完成：{_migrated} 条（uuid 无损续用）")

# 由 main() 在启动时构建（SDK 常驻 serve 或 -p），全仓唯一 agent 出口
AGENT = None


# ══════════════════════════════════════════════════════════
# 日志
# ══════════════════════════════════════════════════════════

def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")

def log_msg(sender: str, content: str, msg_id: str = "", chat_key: str = "",
            quoted: str = "") -> None:
    record = {"ts": now(), "msgId": msg_id, "sender": sender, "content": content, "answered": False, "chatKey": chat_key}
    if quoted:
        # 引用回复：同时落盘被引用的原文（重检定位/进度扫描的依据）
        record["quoted"] = quoted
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


def action_mr_owner_digest(groups: list | None = None,
                           label: str = "截至目前",
                           max_age_days: int = 30,
                           max_items: int = 50,
                           scope: str = "closed_only") -> str:
    """定时任务：分管群「待办 MR」摘要（持续提醒）。

    二十五章（评审定案 C）：数据源 = state.mr_reviews 中分管群、status=done 的
    全部 MR（不限当天），逐 MR 实时查 CodeHub。
    scope（三十三章）：
      - closed_only（默认）：仅列「已闭环、待合入」——名下口径；
      - all_pending（管理员视角）：未闭环 + 已闭环 + 无法访问 全列（未合入即待办），
        管理员不再因意见未闭环的 MR 被排除而怀疑漏推送；每条标注 @作者。
    护栏：近 max_age_days 天、最多 max_items 个、并发 5 路查询（防任务超时）。
    无数据返回空串（配合 raw_notify=true 不发送）。
    """
    from concurrent.futures import ThreadPoolExecutor
    group_list = [str(g) for g in (groups or []) if str(g).strip()]
    if not group_list:
        return ""
    state = STATE.get("mr_reviews") or {}
    cutoff = time.time() - max(1, int(max_age_days)) * 86400
    candidates = []
    for key, entry in state.items():
        if not isinstance(entry, dict):
            continue
        if entry.get("status") != "done":
            continue
        if str(entry.get("group_id") or "") not in group_list:
            continue
        ts = float(entry.get("finished_ts") or 0)
        if ts and ts < cutoff:
            continue  # 超过 max_age_days 的历史 MR 不提醒
        repo, mid = key.rsplit("#", 1)
        candidates.append((key, repo, mid, ts))
    candidates.sort(key=lambda x: x[3], reverse=True)
    if len(candidates) > int(max_items):
        print(f"[{now()}] [MR摘要] 候选 {len(candidates)} 个，截断为 {max_items}")
        candidates = candidates[:int(max_items)]
    if not candidates:
        print(f"[{now()}] [MR摘要] 群={group_list} 无候选 MR，跳过发送")
        return ""

    def _check(item):
        key, repo, mid, _ts = item
        url = f"https://codehub-g.huawei.com/{repo}/merge_requests/{mid}"
        entry = state.get(key) or {}
        risk = _behavior.normalize_risk_level(entry.get("risk_level") or "")
        try:
            remote = WSBot._query_mr_remote(repo, mid)
            cat, _reason = _behavior.classify_mr(
                entry, remote.get("unresolved_discussions_count"),
                remote.get("state", ""), bool(remote.get("forbidden")))
            title = re.sub(r"\s+", " ", str(remote.get("title") or "")).strip()
            author = str(((remote.get("author") or {}).get("username"))
                         if isinstance(remote.get("author"), dict) else "") or ""
            return url, cat, repo, mid, title, risk, author
        except Exception as e:
            print(f"[{now()}] [MR摘要] 查询失败 mr={key}: {type(e).__name__}: {e}")
            return url, "", repo, mid, "", risk, ""

    with ThreadPoolExecutor(max_workers=5) as ex:
        results = list(ex.map(_check, candidates))
    closed = [(url, repo, mid, title, risk, author)
              for url, cat, repo, mid, title, risk, author in results
              if cat == "已闭环"]
    # 三十三章：scope=all_pending（管理员视角）——未闭环也列出，管理员不再
    # 因"作者回复非问题但意见未闭环"的 MR 被排除而怀疑漏了推送
    all_pending = [(url, repo, mid, title, risk, author)
                   for url, cat, repo, mid, title, risk, author in results
                   if cat in ("已闭环", "未闭环", "无法访问")]
    scope = str(scope or "closed_only").strip().lower()
    items = closed if scope != "all_pending" else all_pending
    if not items:
        print(f"[{now()}] [MR摘要] 群={group_list} scope={scope} 无待办 MR，跳过发送")
        return ""
    n = len(items)
    risk_emoji = {"high": "🔴", "medium": "🟡", "low": "🔵", "none": "🟢"}

    def _line(url, mid, title, risk, author):
        head = f"- #{mid} {risk_emoji.get(risk, '⚪')}"
        if scope == "all_pending" and author:
            head += f" @{author}"
        if title:
            head += f" {title[:60]}{'…' if len(title) > 60 else ''}"
        return [head, f"  {url}"]

    if scope == "all_pending":
        unresolved = [(u, r, m, t, k, a)
                      for u, c, r, m, t, k, a in results
                      if c in ("未闭环", "无法访问")]
        lines = [f"📊 {label}，群内 {n} 个 MR 未合入"
                 f"（未闭环 {len(unresolved)} / 待合入 {len(closed)}）："]
        for tag, group in (("未闭环", unresolved), ("已闭环 · 待合入", closed)):
            if not group:
                continue
            lines.append("")
            lines.append(f"**{tag}（{len(group)}）：**")
            grouped = {}
            for url, repo, mid, title, risk, author in group:
                grouped.setdefault(repo, []).append((url, mid, title, risk, author))
            for repo, its in grouped.items():
                short_repo = repo.rsplit("/", 1)[-1]
                lines.append(f"**{short_repo}（{len(its)}）**")
                for it in its:
                    lines.extend(_line(*it))
    else:
        grouped = {}
        for url, repo, mid, title, risk, author in items:
            grouped.setdefault(repo, []).append((url, mid, title, risk, author))
        lines = [f"📊 {label}，您名下 {n} 个 MR 待合入："]
        for repo, its in grouped.items():
            short_repo = repo.rsplit("/", 1)[-1]
            lines.append("")
            lines.append(f"**{short_repo}（{len(its)}）**")
            for it in its:
                lines.extend(_line(*it))
    print(f"[{now()}] [MR摘要] 群={group_list} 候选={len(candidates)} "
          f"scope={scope} 待办={n}（已闭环={len(closed)}）")
    return "\n".join(lines)


def _classify_resume_action(mode: str, stage2_exists: bool,
                            slot_free: bool) -> str:
    """三十四章纯函数：中断恢复分流。返回 notify/output/requeue/skip。

    - mode=notify_only → notify（仅通知）
    - 名额已满 → skip（仅通知"请重发"）
    - stage2 已产出 → output（产出续跑，不走队列）
    - 否则 → requeue（整体重新排队）
    """
    if str(mode or "").strip().lower() == "notify_only":
        return "notify"
    if not slot_free:
        return "skip"
    return "output" if stage2_exists else "requeue"


def _classify_resume_scan(entry: dict | None,
                          pending_steps: dict | None) -> str:
    """三十五章纯函数：重启补检扫描的单条 MR 判定。

    - entry 为 None/空 → "review"（从未处理，补检）
    - status == "running" → "resume"（中断残留，交三十四章恢复流程）
    - status == "fail" → "review"（失败补检一次）
    - status == "done" 且 pending_steps 全部为 ok → "skip"
    - status == "done" 但 pending_steps 有未完成项 → "review"（产出没走完）
    - 其他 → "review"

    pending_steps 为 STATE["mr_output_pending"][key]["steps"] 结构
    {step: {"ok": bool, ...}} 或 None（也兼容实际落盘的 {step: "ok"/"fail"}）。
    """
    if not entry:
        return "review"
    status = str(entry.get("status") or "").strip().lower()
    if status == "running":
        # 2026-11-23 实盘 bug：重启扫描把**本进程刚启动、正在跑**的检视
        # 误判为"上次重启残留"又入队一次（「前面还有 0 个」却排队）。
        # 用落盘的 pid 区分：同 pid = 本进程在跑 → 跳过；否则才是残留。
        try:
            if str(entry.get("pid") or "") == str(os.getpid()):
                return "skip"
        except Exception:
            pass
        return "resume"
    if status == "fail":
        return "review"
    if status == "done":
        for v in (pending_steps or {}).values():
            if isinstance(v, dict):
                ok = bool(v.get("ok"))
            elif isinstance(v, str):
                ok = v.strip().lower() == "ok"
            else:
                ok = bool(v)
            if not ok:
                return "review"  # 产出没走完（存在未完成/失败步骤）
        return "skip"  # done 且产出完整（含 steps 为空）
    return "review"


def _query_group_history(group_id: str, count: int = 50,
                         timeout: int = 15) -> list:
    """三十五章：查询网关群历史消息（可选数据源，失败静默降级返回 []）。

    POST http://127.0.0.1:4084/im_query_history_message
      headers: X-Api-Secret = WeLinkBot config 的 robot_api_key
      body: {group_id, query_count, query_direction: 0}
    返回 data.respData.chatInfo 列表；任何异常/非 0 code 返回 []。
    """
    try:
        import urllib.request
        cfg_path = Path(str(_live("welinkbot_config", "") or ""))
        if not cfg_path or not cfg_path.exists():
            print(f"[{now()}] [补检] 网关配置不存在，跳过历史消息: {cfg_path}")
            return []
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8-sig"))
            api_key = str((cfg or {}).get("robot_api_key") or "")
        except Exception as e:
            print(f"[{now()}] [补检] 网关配置读取失败: "
                  f"{type(e).__name__}: {e}")
            return []
        body = json.dumps({"group_id": str(group_id),
                           "query_count": int(count),
                           "query_direction": 0}).encode("utf-8")
        req = urllib.request.Request(
            "http://127.0.0.1:4084/im_query_history_message", data=body,
            headers={"Content-Type": "application/json",
                     "X-Api-Secret": api_key},
            method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
        code = data.get("code")
        if code not in (None, 0, "0"):
            print(f"[{now()}] [补检] 历史消息查询失败 code={code} "
                  f"msg={data.get('msg') or data.get('message') or ''}")
            return []
        resp_data = data.get("respData")
        if not isinstance(resp_data, dict):
            data_obj = data.get("data")
            resp_data = (data_obj.get("respData")
                         if isinstance(data_obj, dict) else None)
            if not isinstance(resp_data, dict):
                resp_data = data_obj if isinstance(data_obj, dict) else {}
        chat_info = resp_data.get("chatInfo")
        return chat_info if isinstance(chat_info, list) else []
    except Exception as e:
        print(f"[{now()}] [补检] 历史消息查询异常 group={group_id}: "
              f"{type(e).__name__}: {e}")
        return []


async def _notify_resume(bot, gid: str, msg_id: str, trigger: str,
                         url: str, action: str, entry: dict) -> None:
    """三十四章：恢复通知双通道（群内引用回复 + 私信触发人）。失败不抛。"""
    _defaults = {
        "mr_resume_output":
            "🔄 {{mr_url}} 因 bot 重启中断（分析已完成），已自动续跑产出，完成后照常回帖",
        "mr_resume_requeue":
            "🔄 {{mr_url}} 因 bot 重启中断，已重新排队检视，完成后照常回帖",
        "mr_resume_limit":
            "🔄 {{mr_url}} 因 bot 重启中断，本次恢复名额已满，请稍后重发一次检视请求",
        "mr_resume_notify_only":
            "🔄 {{mr_url}} 因 bot 重启中断（恢复模式为仅通知），请重发一次检视请求",
    }
    key = {"output": "mr_resume_output", "requeue": "mr_resume_requeue",
           "skip": "mr_resume_limit",
           "notify": "mr_resume_notify_only"}.get(action,
                                                  "mr_resume_notify_only")
    text = _render_tpl(BEHAVIOR_FORMATS.get(key, _defaults[key]),
                       {"mr_url": url, "bot": _bot_display_name()})
    try:
        if gid and msg_id and not str(msg_id).startswith("inject-"):
            await bot.send_reply_with_quote(gid, msg_id, text)
        elif gid:
            await bot.send_group_message(text, gid)
    except Exception as e:
        print(f"[{now()}] [恢复] 群通知失败 mr={url}: {type(e).__name__}: {e}")
    if trigger and str(trigger) != str(gid):
        try:
            await bot.send_group_message(
                f"📩 你的 MR 检视因 bot 重启中断，已按策略处理：{url}", trigger)
        except Exception as e:
            print(f"[{now()}] [恢复] 私信通知失败 trigger={trigger}: {e}")


def _review_inject_allow(now_ts: float, window: list, max_per_min: int = 5,
                         span_sec: float = 60.0) -> tuple:
    """三十四章纯函数：/review 注入频控。返回 (allowed, new_window)。

    window 为按时间升序的历史时间戳列表；滑动窗口内超过 max_per_min 次则拒绝。
    """
    cutoff = now_ts - span_sec
    new_window = [t for t in window if t >= cutoff]
    if len(new_window) >= max(1, int(max_per_min)):
        return False, new_window
    new_window.append(now_ts)
    return True, new_window


# /review 注入频控状态（进程级；重启即清零，无持久化必要）
_REVIEW_INJECT_WINDOW: list = []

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
    "mr_owner_digest": action_mr_owner_digest,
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


def _mr_faq_path_for(chat_key: str) -> str:
    """三十一章：MR 检视群专属 FAQ 路径；非 MR 群/私聊返回空串。"""
    try:
        ck = str(chat_key or "")
        if not ck.startswith("g:"):
            return ""
        if _group_behavior(ck[2:]) == "mr_review":
            return str(BASE_DIR / "FAQ_MR_REVIEW.md")
    except Exception:
        pass
    return ""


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
        "mr_faq_path": _mr_faq_path_for(chat_key),
        "mr_knowledge_path": str(BASE_DIR / "prompts" / "_shared" / "mr-knowledge.md")
                             if _mr_faq_path_for(chat_key) else "",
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

def _cleanup_stale_gateways() -> int:
    """三十五章：启动时清理残留网关实例（同名进程且非 4080 端口 owner）。

    仅 Windows 生效；现场曾出现「PID 8932 残留 + 18016 活跃」双实例。
    解析 tasklist 得同名 PID 列表、netstat 得 4080 owner PID，杀掉非 owner 的
    同名进程，返回清理数。任何异常一律吞掉并打印一行（不阻塞启动）。
    """
    if os.name != "nt":
        return 0
    image = "WeLinkBot_3.0.4.0.exe"
    killed = 0
    try:
        # 4080 端口 owner（LISTENING 行最后一列为 PID）
        owner_pid = 0
        try:
            ns = subprocess.run(["netstat", "-ano"], capture_output=True,
                                text=True, encoding="utf-8", errors="replace",
                                timeout=15)
            # 优先取 LISTENING 行；netstat 状态名本地化时回退按本地地址匹配
            for line in (ns.stdout or "").splitlines():
                if ":4080" not in line or "LISTENING" not in line.upper():
                    continue
                parts = line.split()
                if parts and parts[-1].isdigit():
                    owner_pid = int(parts[-1])
                    break
            if not owner_pid:
                for line in (ns.stdout or "").splitlines():
                    parts = line.split()
                    if len(parts) >= 5 and parts[1].endswith(":4080") \
                            and parts[-1].isdigit():
                        owner_pid = int(parts[-1])
                        break
        except Exception as e:
            print(f"[{now()}] [网关清理] netstat 解析失败: "
                  f"{type(e).__name__}: {e}")
        # 同名进程 PID 列表（CSV: "映像名称","PID","会话名",...）
        pids = []
        try:
            tl = subprocess.run(
                ["tasklist", "/FI", f"IMAGENAME eq {image}",
                 "/FO", "CSV", "/NH"], capture_output=True, text=True,
                encoding="utf-8", errors="replace", timeout=15)
            for line in (tl.stdout or "").splitlines():
                m = re.match(r'"([^"]+)","(\d+)"', line.strip())
                if m and m.group(1).strip().lower() == image.lower():
                    pids.append(int(m.group(2)))
        except Exception as e:
            print(f"[{now()}] [网关清理] tasklist 解析失败: "
                  f"{type(e).__name__}: {e}")
            return 0
        for pid in pids:
            if pid == owner_pid:
                continue
            try:
                subprocess.run(["taskkill", "/PID", str(pid), "/F"],
                               capture_output=True, text=True,
                               encoding="utf-8", errors="replace", timeout=15)
                killed += 1
                print(f"[{now()}] [网关清理] 已终止残留实例 PID={pid}")
            except Exception as e:
                print(f"[{now()}] [网关清理] 终止 PID={pid} 失败: "
                      f"{type(e).__name__}: {e}")
        print(f"[{now()}] [网关清理] 同名进程={len(pids)} 端口owner={owner_pid} "
              f"清理={killed}")
    except Exception as e:
        print(f"[{now()}] [网关清理] 异常: {type(e).__name__}: {e}")
        return killed
    return killed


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
        self._mr_running = 0  # 兼容保留（实际并发计数以 _mr_tasks 为准）
        # 二十三章：检视排队（内存 FIFO + state["mr_queue"] 持久化）
        self._mr_queue: list[dict] = list(STATE.get("mr_queue") or [])
        # 二十四章：检视专属线程池（隔离长阻塞调用，防挤占答疑默认池）
        from concurrent.futures import ThreadPoolExecutor
        # 每个检视任务可能同时占用 agent 调用 + skill 脚本两类线程，
        # 池大小取并发上限的 2 倍，避免自身排队
        self._mr_executor = ThreadPoolExecutor(
            max_workers=max(4, int(CFG.get("mr_review_max_concurrent", 5)) * 2),
            thread_name_prefix="mr-review")
        # 三十四章：重启孤儿清理——上次运行中中断的检视标记为 interrupted，
        # 并收集待恢复清单（实际恢复延迟到 WS 认证成功后，见 _resume_interrupted）
        self._resume_pending: list[dict] = []
        try:
            _running = [k for k, v in (STATE.get("mr_reviews") or {}).items()
                        if isinstance(v, dict) and v.get("status") == "running"]
            if _running:
                def _mark_interrupted(cur):
                    cur = cur if isinstance(cur, dict) else {}
                    for k, v in cur.items():
                        if isinstance(v, dict) and v.get("status") == "running":
                            v["status"] = "interrupted"
                            v["interrupted_at"] = now()
                            self._resume_pending.append(dict(v) | {"key": k})
                    return cur
                _state.update("mr_reviews", _mark_interrupted)
                print(f"[{now()}] [MR检视] 重启孤儿清理: {len(_running)} 条 running → interrupted"
                      f"（待恢复，认证后执行）")
        except Exception as _e:
            print(f"[{now()}] [MR检视] 孤儿清理失败: {type(_e).__name__}: {_e}")
        # 二十四章：日志备份轮转——仅保留最近 5 个 *.bak-*（防无限增长）
        try:
            _baks = sorted((RECORDS_DIR.parent / "logs").glob("*.bak-*"),
                           key=lambda p: p.stat().st_mtime, reverse=True)
            for _p in _baks[5:]:
                _p.unlink(missing_ok=True)
            if len(_baks) > 5:
                print(f"[{now()}] [日志] 清理旧备份: 删除 {len(_baks) - 5} 个，保留 5 个")
        except Exception as _e:
            print(f"[{now()}] [日志] 备份清理失败: {type(_e).__name__}: {_e}")
        # 十九章：进度查询上下文（清单追问复用最近一次查询的时间范围）
        # {group_id: {"ts": float, "start_dt": datetime, "label": str}}
        self._mr_progress_ctx: dict[str, dict] = {}

    def _load_teamwork_state(self):
        """从 STATE["teamwork"] 恢复协作模式状态。"""
        self._teamwork_sessions = dict(STATE.get("teamwork", {}))

    def _save_teamwork_state(self):
        """把协作模式状态写回 STATE["teamwork"]。

        该方法会被工作线程（handler）和事件循环线程同时调用，
        字典替换必须在锁内（T17 起经 _state.update 受控串行化），
        否则两个快照会互相覆盖。
        """
        _state.update("teamwork", lambda cur: dict(self._teamwork_sessions))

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

    def _mr_state(self) -> dict:
        """MR 任务状态表（STATE["mr_reviews"] 持久化表，启动时按需创建）。"""
        return STATE.setdefault("mr_reviews", {})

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

    @staticmethod
    def _build_mr_risks_file(coord_dir: Path):
        """从 analysis_stage2.json 合并三组风险生成 mr_risks.json（Discussion 入参）。

        mr-reviewer 的 Stage 4 由 bot 执行（产出统一化，撤回取消二期在此拦截），
        而 mr_risks.json 原本由 agent 在 Stage 4 前手写——bot 补生成。
        stage2 缺失时返回 None（调用方跳过 Discussion，不中断产出）。
        """
        _s2 = coord_dir / "analysis_stage2.json"
        if not _s2.exists():
            print(f"[{now()}] [Discussion] analysis_stage2.json 缺失，跳过 Discussion")
            return None
        stage2 = json.loads(_s2.read_text(encoding="utf-8"))
        risks, idx = [], 0
        for grp in ("high_risks", "medium_risks", "low_risks"):
            for r in stage2.get(grp) or []:
                idx += 1
                risks.append({
                    "id": idx,
                    "risk_level": {"high_risks": "high", "medium_risks": "medium",
                                   "low_risks": "low"}[grp],
                    "problem": (r.get("problem")
                                or str(r.get("description") or "")[:80]),
                    "file_path": r.get("file_path", ""),
                    "line_number": r.get("line_number", ""),
                    "description": r.get("description", ""),
                    "mitigation": r.get("mitigation", ""),
                })
        out = {"risks": risks, "total_count": len(risks),
               "summary": stage2.get("recommended_action", "")}
        path = coord_dir / "mr_risks.json"
        path.write_text(json.dumps(out, ensure_ascii=False, indent=2),
                        encoding="utf-8")
        return path

    async def _execute_mr_output(self, task, coord: Path) -> dict:
        """两阶段提交的阶段 2：bot 统一执行检视产出（Note/Discussion/通知）。

        agent 只做分析与本地报告（Stage 0-3，prompt 禁止 Stage 4/5）；产出
        在这里统一执行——可观察、可重试、为撤回取消（二期）预留拦截点。
        """
        results = {"note": False, "discussion": False, "notify": False}
        loop = asyncio.get_event_loop()
        skill_dir = Path(_live("mr_review_skill_dir", "")
                         or Path.home() / ".cac" / "skills" / "mr-reviewer")
        py = sys.executable
        cfg = str(Path.home() / ".mr-reviewer" / "config.json")
        safe_repo = task.repo.replace("/", "_")

        def _run(cmd: list) -> subprocess.CompletedProcess:
            return subprocess.run(cmd, capture_output=True, text=True,
                                  encoding="utf-8", errors="replace",
                                  timeout=120, cwd=str(skill_dir))

        def _tail(p: subprocess.CompletedProcess) -> str:
            out = ((p.stderr or "").strip() or (p.stdout or "").strip())
            return out[-300:] if out else ""

        # 二十四章：产出事务——记录意图（state）+ 每步幂等（已完成跳过）+ 失败重试 1 次
        _new_seq = int(task.recheck_seq or 0)

        # 关键：复检轮次变化时必须重置幂等状态——否则上一轮标记 ok 的步骤
        # （Note/通知）会被跳过，导致新复检不发布任何新评论（实盘 171：18:02
        # 复检 Note=✓ 但 MR 评论区没有新 Note）
        def _init_pending(root):
            root = root if isinstance(root, dict) else {}
            pending = root.setdefault(task.dedup_key, {})
            if int(pending.get("seq") or -1) != _new_seq:
                pending["steps"] = {}
            pending.update({"seq": _new_seq, "ts": time.time()})
            pending.setdefault("steps", {})
            return root

        pending_root = _state.update("mr_output_pending", _init_pending)
        pending = pending_root[task.dedup_key]

        async def _step(name: str, fn, retries: int = 1) -> bool:
            if pending["steps"].get(name) == "ok":
                return True
            ok = False
            for attempt in range(retries + 1):
                try:
                    ok = bool(await fn())
                except Exception as e:
                    print(f"[{now()}] [MR检视] 产出步骤异常 {name}: "
                          f"{type(e).__name__}: {e}")
                    ok = False
                if ok:
                    break
                if attempt < retries:
                    await asyncio.sleep(2)

            def _mark_step(root):
                root = root if isinstance(root, dict) else {}
                root.setdefault(task.dedup_key, {}).setdefault(
                    "steps", {})[name] = "ok" if ok else "fail"
                return root

            _state.update("mr_output_pending", _mark_step)
            return ok

        # 二十六章：复检 Note 复用同一条（PUT 更新）——已记录 note id 时不再删除；
        # 仅在首次（无可复用 Note）时清理历史残留的旧复检 Note
        _entry_now = self._mr_entry(task.dedup_key) or {}
        if (task.is_recheck and bool(_live("mr_recheck_note_overwrite", True))
                and not _entry_now.get("recheck_note_id")):
            try:
                _entry = _entry_now
                _del = await loop.run_in_executor(
                    self._mr_executor, self._delete_old_recheck_notes,
                    task.repo, task.mr_id, _entry)
                print(f"[{now()}] [复检覆盖] 删除旧复检 Note "
                      f"成功={_del.get('deleted')} 失败={_del.get('failed')}")
                # 删不掉（平台限制：有回复的评论不可删）→ 复用该条，避免每轮新增一份
                _failed_ids = _del.get("failed_ids") or []
                if _failed_ids:
                    _adopt = int(_failed_ids[0])

                    def _adopt_note(root):
                        root = root if isinstance(root, dict) else {}
                        root.setdefault(task.dedup_key, {})["recheck_note_id"] = _adopt
                        return root

                    _state.update("mr_reviews", _adopt_note)
                    print(f"[{now()}] [复检覆盖] 旧复检 Note 无法删除，"
                          f"改为复用 note={_adopt}")
            except Exception as e:
                print(f"[{now()}] [复检覆盖] 删除异常: {type(e).__name__}: {e}")

        # ① Note（概要 + 风险详情；risk_level 已由 agent Stage 3 回写 coordinator）
        async def _do_note() -> bool:
            # 十八章：重检时把 recheck_seq 写入 coordinator 顶层，Note 渲染"🔄 重新检视 #N"
            if task.is_recheck and task.recheck_seq:
                coord_data = json.loads(coord.read_text(encoding="utf-8"))
                coord_data["recheck_seq"] = task.recheck_seq
                coord.write_text(json.dumps(coord_data, ensure_ascii=False, indent=2),
                                 encoding="utf-8")
            # 二十六章：复检 Note 复用同一条——有记录则 PUT 更新，永远只有一份
            _existing_note_id = None
            if task.is_recheck:
                _st = (STATE.get("mr_reviews") or {}).get(task.dedup_key) or {}
                _existing_note_id = _st.get("recheck_note_id")
            _cmd = [py, str(skill_dir / "scripts" / "4-submit-review" / "mr_note_poster.py"),
                    "--repo", safe_repo, "--mrId", task.mr_id,
                    # 二十八章：Note 详略模式（行级风险只留索引，非行级保留详情）
                    "--noteMode", str(_live("mr_note_detail_mode", "auto")),
                    "--maxItems", str(int(_live("mr_note_max_items", 20)))]
            if _existing_note_id:
                _cmd += ["--noteId", str(_existing_note_id)]
            p = await loop.run_in_executor(self._mr_executor, _run, _cmd)
            if p.returncode != 0 and _existing_note_id:
                # 复用的 Note 已被人工删除/失效（404）→ 退回新建，避免复检永远发不出 Note
                _e0 = _tail(p)
                if "404" in _e0 or "not found" in _e0.lower():
                    print(f"[{now()}] [复检覆盖] 复用 Note {_existing_note_id} 已失效，改为新建")
                    _existing_note_id = None
                    _cmd = _cmd[:-2]
                    p = await loop.run_in_executor(self._mr_executor, _run, _cmd)
            if p.returncode == 0:
                # 记录 Note id（新建或更新后都记录），下次复检直接更新同一条
                if task.is_recheck:
                    try:
                        _m = re.search(r"\[NOTE_ID\]\s*(\d+)",
                                       (p.stdout or "") + (p.stderr or ""))
                        _new_id = int(_m.group(1)) if _m else _existing_note_id
                        if _new_id:
                            def _record_note(root):
                                root = root if isinstance(root, dict) else {}
                                root.setdefault(task.dedup_key, {})["recheck_note_id"] = \
                                    int(_new_id)
                                return root
                            _state.update("mr_reviews", _record_note)
                            print(f"[{now()}] [复检覆盖] Note id={_new_id}"
                                  f"（{'更新' if _existing_note_id else '新建'}）")
                    except Exception as e:
                        print(f"[{now()}] [复检覆盖] 记录 Note id 异常: "
                              f"{type(e).__name__}: {e}")
                return True
            _note_err = _tail(p)
            print(f"[{now()}] [MR检视] Note 失败: {_note_err}")
            if "merged" in _note_err:
                # 检视期间 MR 已被人工合并：CodeHub 拒绝写意见（403），Discussion 也必然失败
                results["merged_skip"] = True
            return False

        results["note"] = await _step("note", _do_note)

        # ② mr_risks.json（缺失则补生成）→ ③ Discussion（按 send_discussion_level）
        async def _do_discussion() -> bool:
            if results.get("merged_skip"):
                print(f"[{now()}] [MR检视] MR 已合并，跳过 Discussion")
                return True
            risks_file = coord.parent / "mr_risks.json"
            if not risks_file.exists():
                risks_file = await loop.run_in_executor(
                    self._mr_executor, self._build_mr_risks_file, coord.parent)
                if risks_file is None:
                    return True  # stage2 缺失：跳过 Discussion（视为完成）
            # 二十六章：复检时剔除「已关闭位置」的重复风险（防反复重提同一 issue）
            if task.is_recheck:
                try:
                    _filtered = await loop.run_in_executor(
                        self._mr_executor, self._filter_closed_risks,
                        task.repo, task.mr_id, risks_file)
                    if _filtered:
                        risks_file = _filtered
                except Exception as e:
                    print(f"[{now()}] [Discussion] 过滤异常: "
                          f"{type(e).__name__}: {e}")
            p = await loop.run_in_executor(
                self._mr_executor, _run,
                [py, str(skill_dir / "scripts" / "4-submit-review" / "mr_discussion_poster.py"),
                 "--mrInfoFile", str(coord), "--risksFile", str(risks_file),
                 "--configPath", cfg])
            if p.returncode != 0:
                print(f"[{now()}] [MR检视] Discussion 失败: {_tail(p)}")
            return p.returncode == 0

        results["discussion"] = await _step("discussion", _do_discussion)

        # 三十一章（首检）：high/medium_func 归档坏味道案例（复检走 open_issues 通道）
        try:
            _rf = coord.parent / "mr_risks.json"
            if not task.is_recheck and _rf.exists():
                await loop.run_in_executor(
                    self._mr_executor, self._archive_bad_smells_from_risks,
                    _rf, task.repo, task.mr_id)
        except Exception as e:
            print(f"[{now()}] [知识库] 坏味道归档异常: {type(e).__name__}: {e}")

        # 二十六章兜底：复检提交后，同位置（同文件同行）的重复意见直接关闭
        # （初检已确认过——作者回复或已解决，重复确认体验差）
        if task.is_recheck:
            try:
                _dup_closed = await loop.run_in_executor(
                    self._mr_executor, self._close_duplicate_positions,
                    task.repo, task.mr_id)
                if _dup_closed:
                    results["dup_closed"] = _dup_closed
            except Exception as e:
                print(f"[{now()}] [自动关闭] 重复位置兜底执行异常: "
                      f"{type(e).__name__}: {e}")

        # ④ 通知 MR 作者（含风险摘要；账号大小写已在 skill 侧归一）
        async def _do_notify() -> bool:
            p = await loop.run_in_executor(
                self._mr_executor, _run,
                [py, str(skill_dir / "scripts" / "5-welink-notify" / "mr_notify_after_analysis.py"),
                 "--repo", safe_repo, "--mrId", task.mr_id])
            if p.returncode != 0:
                print(f"[{now()}] [MR检视] 通知失败: {_tail(p)}")
            return p.returncode == 0

        results["notify"] = await _step("notify", _do_notify)

        # 事务收尾：全部成功 → 删除 pending；有失败 → 保留（下次重检自动重做）
        failed = [k for k, v in pending["steps"].items() if v == "fail"]
        if failed:
            results["partial"] = failed
            print(f"[{now()}] [MR检视] 产出部分失败 mr={task.dedup_key} "
                  f"失败项={failed}（下次重检自动重做）")
        else:
            def _clear_pending(root):
                root = root if isinstance(root, dict) else {}
                root.pop(task.dedup_key, None)
                return root
            _state.update("mr_output_pending", _clear_pending)

        print(f"[{now()}] [MR检视] 产出 mr={task.dedup_key} "
              f"Note={'✓' if results['note'] else '✗'} "
              f"Discussion={'✓' if results['discussion'] else '✗'} "
              f"通知={'✓' if results['notify'] else '✗'}"
              + (f" 部分失败={failed}" if failed else ""))
        return results

    def _mr_progress_allowed(self, group_id: str = "") -> tuple:
        """十九章：进度查询权限白名单（小写）。按群配置优先，未配置回退全局。"""
        by_group = _live("mr_progress_allowed_by_group", {}) or {}
        names = by_group.get(str(group_id or "")) if group_id else None
        if names is None:
            names = _live("mr_progress_allowed", ()) or ()
        return tuple(str(a).strip().lower() for a in names)

    def _mr_progress_target_groups(self, sender: str) -> list:
        """三十七章：私聊进度查询的目标群。

        优先：mr_progress_allowed_by_group 中该 sender 有权限的 MR 群；
        无专属配置时回退全部 MR 检视群（全局白名单管理员视角）。
        """
        me = (sender or "").strip().lower()
        by_group = _live("mr_progress_allowed_by_group", {}) or {}
        all_mr = _mr_review_group_ids()
        mine = [g for g in all_mr
                if me in {str(x).strip().lower()
                          for x in (by_group.get(g) or [])}]
        return mine or all_mr

    @staticmethod
    def _query_mr_remote(repo: str, mr_id: str) -> dict:
        """十九章：查 MR 的 state + unresolved_discussions_count + title（失败返回 {}）。

        Windows 注意：npm 只生成 .cmd/.ps1 shim，Python subprocess 直接传
        "codehub-cli" 会 FileNotFoundError（CreateProcess 不应用 PATHEXT）——
        必须经 shutil.which 解析到 .CMD 全路径。
        """
        import shutil
        exe = shutil.which("codehub-cli")
        if not exe:
            print(f"[{now()}] [进度汇总] codehub-cli 不可用，降级本地判定")
            return {}
        try:
            p = subprocess.run(
                [exe, "mr", "view", str(mr_id), "-p", repo,
                 "--host", "green", "--format", "json",
                 "--json", "state,unresolved_discussions_count,title,author"],
                capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=15)
            if p.returncode == 0 and p.stdout.strip():
                return json.loads(p.stdout)
            _blob = ((p.stdout or "") + (p.stderr or "")).lower()
            if "403" in _blob or "unauthorized" in _blob or "ch.00401008" in _blob:
                # 无权限仓库：单独归类，不能算"未闭环"（2026-11-19 实盘 bug）
                print(f"[{now()}] [进度汇总] 无权限(403) mr={mr_id}")
                return {"forbidden": True}
            print(f"[{now()}] [进度汇总] CodeHub 查询失败 mr={mr_id} "
                  f"exit={p.returncode} {(p.stderr or '')[:150]}")
        except Exception as e:
            print(f"[{now()}] [进度汇总] CodeHub 查询异常 mr={mr_id}: "
                  f"{type(e).__name__}: {e}")
        return {}

    @staticmethod
    def _count_mr_issues(repo: str, mr_id: str) -> dict:
        """十九章：统计某 MR 的 issue（行级 Discussion，individual_note=False）。

        返回 {"total": 累计提出数, "open": 未闭环数}；失败返回 {}。
        """
        import shutil
        exe = shutil.which("codehub-cli")
        if not exe:
            return {}
        try:
            p = subprocess.run(
                [exe, "mr", "review", "list", str(mr_id), "-p", repo,
                 "--host", "green", "--format", "json"],
                capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=20)
            if p.returncode != 0 or not p.stdout.strip():
                print(f"[{now()}] [进度汇总] issue 统计失败 mr={mr_id} "
                      f"exit={p.returncode} {(p.stderr or '')[:120]}")
                return {}
            data = json.loads(p.stdout)
            items = (data if isinstance(data, list)
                     else data.get("reviews") or data.get("discussions") or [])
            total = open_ = 0
            for r in items:
                if not isinstance(r, dict):
                    continue
                if r.get("individual_note") is False:  # Discussion=行级 issue
                    total += 1
                    if not r.get("resolved"):
                        open_ += 1
            return {"total": total, "open": open_}
        except Exception as e:
            print(f"[{now()}] [进度汇总] issue 统计异常 mr={mr_id}: "
                  f"{type(e).__name__}: {e}")
            return {}

    @staticmethod
    def _check_mr_access(repo: str, mr_id: str) -> str:
        """二十章补漏：检视前预检 MR 读权限。

        返回 "ok" / "403" / "unknown"。403（无权限）时直接提示，避免白跑一次
        完整检视（agent 因 403 无法获取 MR 信息 → Stage 1 失败 → risk=fail）。
        """
        import shutil
        exe = shutil.which("codehub-cli")
        if not exe:
            return "unknown"
        try:
            p = subprocess.run(
                [exe, "mr", "view", str(mr_id), "-p", repo, "--host", "green",
                 "--json", "state"],
                capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=15)
            if p.returncode == 0:
                return "ok"
            blob = ((p.stdout or "") + (p.stderr or "")).lower()
            if "403" in blob or "unauthorized" in blob or "ch.00401008" in blob:
                print(f"[{now()}] [MR检视] 预检无权限(403): mr={repo}#{mr_id}")
                return "403"
            return "unknown"
        except Exception as e:
            print(f"[{now()}] [MR检视] 预检异常 mr={repo}#{mr_id}: "
                  f"{type(e).__name__}: {e}")
            return "unknown"

    @staticmethod
    def _fetch_discussions(repo: str, mr_id: str) -> list:
        """二十六章：用 CodeHub API 拉取**全部** discussions（含所有页）。

        为什么不用 codehub-cli `mr review list`：实盘 171 该命令返回 10 条，
        而 API 返回 15 条——漏掉了未关闭的意见（8b851386），导致 bot 认为
        "未关闭意见=0"，作者确认非问题的意见永远关不掉。
        """
        import shutil
        exe = shutil.which("codehub-cli")
        if not exe:
            return []
        try:
            t = subprocess.run([exe, "auth", "token"], capture_output=True,
                               text=True, encoding="utf-8",
                               errors="replace", timeout=15)
            token = (t.stdout or "").strip()
            if not token:
                print(f"[{now()}] [Discussion] 获取 token 失败，无法拉取 discussions")
                return []
            import urllib.parse
            import urllib.request
            proj = urllib.parse.quote(repo, safe="")
            url = (f"https://codehub-g.huawei.com/api/v4/projects/{proj}/"
                   f"merge_requests/{mr_id}/discussions?per_page=100")
            req = urllib.request.Request(url, headers={"x-auth-token": token})
            data = json.loads(
                urllib.request.urlopen(req, timeout=20).read().decode("utf-8"))
            if isinstance(data, list):
                return data
            return []
        except Exception as e:
            print(f"[{now()}] [Discussion] API 拉取 discussions 异常 mr={mr_id}: "
                  f"{type(e).__name__}: {e}")
            return []

    @staticmethod
    def _discussion_note(r: dict) -> dict:
        """取 discussion 的首条 note（位置/作者/resolved/diff 都在这里）。"""
        notes = (r or {}).get("notes") or []
        return notes[0] if notes and isinstance(notes[0], dict) else {}

    @staticmethod
    def _note_resolved(note: dict) -> bool:
        """note 是否已解决（API 里 resolved 在 note 级；兼容字符串/bool）。"""
        return str((note or {}).get("resolved")).strip().lower() in ("true", "1")

    @staticmethod
    def _fetch_open_issues(repo: str, mr_id: str) -> list:
        """二十一章：拉取该 MR 未关闭的行级 issue（仅 bot 自己创建的）。

        返回 [{id, file_path, line, summary, risk_level, replies}]；
        失败返回 []（降级：不自动关闭）。
        """
        try:
            items = WSBot._fetch_discussions(repo, mr_id)
            me = str(SELF_SENDER or "").strip().lower()
            # 三十章：位置 → 风险级别（用于识别 medium_func；正文里被归一成 medium）
            risks_by_pos = {}
            try:
                _rf = (_behavior.product_coordinator_path(repo, mr_id).parent
                       / "mr_risks.json")
                if _rf.exists():
                    for _r in json.loads(_rf.read_text(encoding="utf-8")):
                        if not isinstance(_r, dict):
                            continue
                        _ln = re.search(r"\d+", str(_r.get("line_number") or ""))
                        if not _ln:
                            continue
                        risks_by_pos[(str(_r.get("file_path") or ""),
                                      int(_ln.group(0)))] = str(
                            _r.get("risk_level") or "")
            except Exception:
                risks_by_pos = {}
            out = []
            for r in items:
                if not isinstance(r, dict):
                    continue
                # individual_note 可能是 bool False 或字符串 "False"
                if str(r.get("individual_note")).strip().lower() != "false":
                    continue
                if str(r.get("resolved")).strip().lower() in ("true", "1"):
                    continue
                note = (r.get("notes") or [{}])[0] if r.get("notes") else {}
                author = str(((note.get("author") or {}).get("username")
                              if isinstance(note, dict) else "") or "").lower()
                if me and author != me:
                    continue  # 只动 bot 自己创建的意见
                body = str((note or {}).get("body") or r.get("content") or "")
                body = re.sub(r"\s+", " ", body).strip()
                # 定位字段：note.file_path/line 常为 None，真实位置在 position.new_path/new_line
                pos = (note or {}).get("position") or {}
                if not isinstance(pos, dict):
                    pos = {}
                file_path = ((note or {}).get("file_path")
                             or pos.get("new_path") or pos.get("old_path") or "")
                line = ((note or {}).get("line")
                        or pos.get("new_line") or pos.get("old_line") or "")
                # 二十二章：收集该意见下非 bot 的回复（作者/检视者/管理员均可能回复；
                # 是否可作关闭依据由 prompt 规则限定，这里全部带上供 agent 判定）
                replies = []
                for n in (r.get("notes") or []):
                    if not isinstance(n, dict):
                        continue
                    who = str(((n.get("author") or {}).get("username")
                               if isinstance(n.get("author"), dict) else "") or "")
                    if me and who.strip().lower() == me:
                        continue  # 跳过 bot 自己的回复
                    nbody = re.sub(r"\s+", " ", str(n.get("body") or "")).strip()
                    if nbody:
                        replies.append({"author": who, "body": nbody[:300]})
                out.append({
                    "id": str(r.get("id") or ""),
                    "file_path": file_path,
                    "line": line,
                    "summary": body[:120],
                    "risk_level": _behavior.parse_issue_risk_level(
                        body, file_path, line, risks_by_pos),
                    "replies": replies,
                })
            print(f"[{now()}] [自动关闭] 拉取未关闭意见 mr={mr_id} 共={len(out)} 条（bot 提的）")
            return out
        except Exception as e:
            print(f"[{now()}] [自动关闭] 拉取意见异常 mr={mr_id}: "
                  f"{type(e).__name__}: {e}")
            return []

    @staticmethod
    def _fetch_mr_author(repo: str, mr_id: str) -> str:
        """二十七章：取 MR 作者工号（username）。失败返回空串（不做回复判定）。"""
        import shutil
        exe = shutil.which("codehub-cli")
        if not exe:
            return ""
        try:
            p = subprocess.run(
                [exe, "mr", "view", str(mr_id), "-p", repo,
                 "--host", "green", "--json", "author"],
                capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=20)
            if p.returncode != 0 or not p.stdout.strip():
                return ""
            data = json.loads(p.stdout)
            author = (data.get("author") if isinstance(data, dict) else {}) or {}
            return str(author.get("username") or "").strip()
        except Exception as e:
            print(f"[{now()}] [回复判定] 取 MR 作者异常 mr={mr_id}: "
                  f"{type(e).__name__}: {e}")
            return ""

    def _judge_replies_llm(self, repo: str, mr_id: str, mr_url: str,
                           open_issues: list, mr_author: str):
        """二十七章：独立 LLM 判定 MR 作者回复语义。

        返回 (verdicts, ok)：
        - 开关关闭 / 无 MR 作者回复 → ({}, True)（无需兜底）
        - LLM 失败 / 输出不可解析 → ({}, False)（调用方回退关键词）
        """
        if not bool(_live("mr_reply_judge_enabled", True)):
            return {}, True
        targets = [it for it in open_issues
                   if _behavior.has_author_reply(it, mr_author)]
        if not targets:
            return {}, True
        try:
            prompt = PROMPTS.get("mr-reply-judge", {
                "mr_url": mr_url,
                "mr_author": mr_author,
                "issues_block": _behavior.format_reply_judge_input(
                    targets, mr_author,
                    int(_live("mr_reply_judge_max_replies", 5)),
                    int(_live("mr_reply_judge_max_chars", 500))),
            })
            reply = ask_agent(
                prompt, chat_key=f"mr_reply_judge:{repo}#{mr_id}",
                timeout=int(_live("mr_reply_judge_timeout_sec", 120)),
                kind="chat")
            valid = [it.get("id") for it in targets if it.get("id")]
            verdicts = _behavior.parse_reply_verdicts(reply or "", valid)
            if not verdicts:
                print(f"[{now()}] [回复判定] LLM 无有效输出，回退关键词 mr={mr_id}")
                return {}, False
            counts = {}
            for v in verdicts.values():
                counts[v["verdict"]] = counts.get(v["verdict"], 0) + 1
            print(f"[{now()}] [回复判定] mr={mr_id} 意见={len(targets)} 判定="
                  + ",".join(f"{k}:{v}" for k, v in counts.items()))
            return verdicts, True
        except Exception as e:
            print(f"[{now()}] [回复判定] 判定异常，回退关键词 mr={mr_id}: "
                  f"{type(e).__name__}: {e}")
            return {}, False

    @staticmethod
    def _audit_reply_judge(repo: str, mr_id: str, discussion_id: str,
                           verdict: dict, action: str) -> None:
        """二十七章：回复判定审计日志（便于复核误关闭）。"""
        if not bool(_live("mr_reply_judge_audit", True)):
            return
        try:
            path = BASE_DIR / "logs" / "mr-reply-judge.jsonl"
            path.parent.mkdir(parents=True, exist_ok=True)
            rec = {"ts": now(), "mr": f"{repo}#{mr_id}",
                   "issue_id": str(discussion_id),
                   "verdict": (verdict or {}).get("verdict"),
                   "evidence": str((verdict or {}).get("evidence") or "")[:300],
                   "action": action}
            with path.open("a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        except Exception:
            pass

    def _apply_reply_verdicts(self, repo: str, mr_id: str, verdicts: dict,
                              open_issues: list, mr_author: str) -> dict:
        """二十七/三十章：按 LLM 判定关闭 NON_ISSUE（仅限 MR 作者回复）。

        三十章：只有 auto_close_levels 内的级别允许关闭；high/medium_func/fail/
        unknown 保留（需代码证据或 committer/管理员手动 resolve）。
        """
        _raw_levels = _live("mr_reply_judge_auto_close_levels",
                            ["medium", "low", "none"])
        if isinstance(_raw_levels, str):
            _raw_levels = [_raw_levels]
        auto_levels = {str(x).strip().lower() for x in (_raw_levels or [])}
        result = {"resolved": [], "skipped": 0, "failed": 0, "protected": []}
        by_id = {str(it.get("id") or "").lower(): it for it in open_issues}
        for did, v in (verdicts or {}).items():
            if v.get("verdict") not in _behavior.REPLY_CLOSABLE:
                continue
            it = by_id.get(did) or {}
            if not _behavior.has_author_reply(it, mr_author):
                result["skipped"] += 1
                print(f"[{now()}] [回复判定] 跳过 discussion={did[:8]} "
                      f"（无 MR 作者回复）")
                self._audit_reply_judge(repo, mr_id, did, v, "skipped_no_author")
                continue
            # 三十章：高风险级别不允许仅凭作者回复关闭
            level = str(it.get("risk_level") or "unknown").strip().lower()
            if level not in auto_levels:
                loc = f"{it.get('file_path') or ''}:{it.get('line') or ''}"
                result["protected"].append(
                    (did, loc, level, str(v.get("evidence") or "")))
                self._audit_reply_judge(repo, mr_id, did, v, "protected_level")
                print(f"[{now()}] [回复判定] 保留 {level} 意见 "
                      f"discussion={did[:8]}（作者回复非问题，需代码证据/"
                      f"committer 手动关闭）")
                continue
            if self._resolve_issue(repo, mr_id, did):
                loc = f"{it.get('file_path') or ''}:{it.get('line') or ''}"
                result["resolved"].append((did, loc))
                # 知识库只收作者**原文**（LLM evidence 是摘要，会污染知识库）；
                # 原文不足 10 字符（如「无影响」）时由 _record_ignore_reason 跳过
                _reason = ""
                for r in reversed(it.get("replies") or []):
                    if not isinstance(r, dict):
                        continue
                    if (str(r.get("author") or "").strip().lower()
                            == str(mr_author or "").strip().lower()):
                        _reason = str(r.get("body") or "").strip()
                        break
                self._record_ignore_reason(repo, mr_id, it, reason=_reason)
                print(f"[{now()}] [回复判定] 关闭 discussion={did[:8]} "
                      f"依据={str(v.get('evidence') or '')[:60]}")
                self._audit_reply_judge(repo, mr_id, did, v, "resolved")
            else:
                result["failed"] += 1
                self._audit_reply_judge(repo, mr_id, did, v, "resolve_failed")
        return result

    @staticmethod
    def _resolve_issue(repo: str, mr_id: str, discussion_id: str) -> bool:
        """二十一章：resolve 一条 Discussion（关闭 issue）。失败重试 1 次。"""
        import shutil
        exe = shutil.which("codehub-cli")
        if not exe:
            return False
        for attempt in (1, 2):
            try:
                p = subprocess.run(
                    [exe, "mr", "review", "resolve", str(mr_id),
                     "--discussion", str(discussion_id), "-p", repo,
                     "--host", "green"],
                    capture_output=True, text=True, encoding="utf-8",
                    errors="replace", timeout=20)
                if p.returncode == 0:
                    return True
                print(f"[{now()}] [自动关闭] resolve 失败(第{attempt}次) "
                      f"discussion={discussion_id[:12]} exit={p.returncode} "
                      f"{(p.stderr or p.stdout or '')[:120]}")
            except Exception as e:
                print(f"[{now()}] [自动关闭] resolve 异常(第{attempt}次) "
                      f"discussion={discussion_id[:12]}: {type(e).__name__}: {e}")
        return False

    def _auto_resolve_issues(self, repo: str, mr_id: str, reply: str,
                             open_issues: list, keyword_fallback: bool = True,
                             mr_author: str = "") -> dict:
        """二十一章：按 agent 的 ISSUE 判定关闭「已解决 / 不成立」的意见。

        返回 {"resolved": [(id, 位置)], "kept": N, "failed": N, "parsed": N}。
        只处理注入清单内的 id（防编造）；失败不影响检视主流程。

        二十七章：keyword_fallback=False 表示 LLM 回复判定已成功——
        关键词兜底不再覆盖 LLM 结论（避免「这不是问题吗？」被误关）；
        且兜底只认 MR 作者回复（mr_author 为空则不做兜底）。

        三十章/三十一章：关键词兜底同受 mr_reply_judge_auto_close_levels
        白名单约束（与 _apply_reply_verdicts 一致）——high/medium_func/fail/
        unknown 不允许仅凭作者回复关闭，需代码证据或 committer 手动 resolve。
        """
        result = {"resolved": [], "kept": 0, "failed": 0, "parsed": 0}
        if not open_issues:
            return result
        valid = [it.get("id") for it in open_issues if it.get("id")]
        verdicts = _behavior.parse_issue_verdicts(reply or "", valid)
        result["parsed"] = len(verdicts)
        if not verdicts:
            print(f"[{now()}] [自动关闭] agent 未输出 ISSUE 判定，"
                  f"进入回复关键词兜底 mr={mr_id}")
        by_id = {str(it.get("id") or "").lower(): it for it in open_issues}
        counts = {}
        for did, v in verdicts.items():
            counts[v["status"]] = counts.get(v["status"], 0) + 1
            if v["status"] in _behavior.RESOLVABLE_VERDICTS:
                if self._resolve_issue(repo, mr_id, did):
                    it = by_id.get(did) or {}
                    loc = f"{it.get('file_path') or ''}:{it.get('line') or ''}"
                    result["resolved"].append((did, loc))
                    # 二十二章：依据作者回复判定"不成立"的，忽略理由自动写入知识库
                    if v["status"] == "不成立":
                        self._record_ignore_reason(repo, mr_id, it)
                else:
                    result["failed"] += 1
            else:
                result["kept"] += 1

        # 二十二章兜底（实盘 bug：MR 171 作者回复"非问题"但 agent 判部分解决，
        # 意见悬挂）：agent 未判可关闭时，若 MR 作者回复命中忽略语义
        # （忽略/非问题/误报等）→ 直接关闭（关键词直判）。
        # 二十七章：LLM 判定成功时不再启用（LLM 结论优先）；无作者工号则不兜底。
        if keyword_fallback and mr_author:
            # 三十章：关键词兜底同受 auto_close_levels 白名单约束——
            # high/medium_func/fail/unknown 不允许仅凭作者回复关闭
            _raw_levels = _live("mr_reply_judge_auto_close_levels",
                                ["medium", "low", "none"])
            if isinstance(_raw_levels, str):
                _raw_levels = [_raw_levels]
            auto_levels = {str(x).strip().lower() for x in (_raw_levels or [])}
            for it in open_issues:
                did = str(it.get("id") or "").lower()
                v = verdicts.get(did)
                if v and v["status"] in _behavior.RESOLVABLE_VERDICTS:
                    continue  # 正常流程已关闭
                if not _behavior.has_author_reply(it, mr_author):
                    continue
                reason = ""
                for r in (it.get("replies") or []):
                    if not isinstance(r, dict):
                        continue
                    if (str(r.get("author") or "").strip().lower()
                            != mr_author.strip().lower()):
                        continue  # 只认 MR 作者回复
                    body = str(r.get("body") or "").strip()
                    if body and _behavior.REPLY_IGNORE_RE.search(body):
                        reason = body
                        break
                if not reason:
                    continue
                level = str(it.get("risk_level") or "unknown").strip().lower()
                if level not in auto_levels:
                    loc = f"{it.get('file_path') or ''}:{it.get('line') or ''}"
                    result["protected"] = (result.get("protected") or []) + [
                        (did, loc, level, reason[:60])]
                    print(f"[{now()}] [自动关闭] 保留 {level} 意见 "
                          f"discussion={did[:8]}（关键词兜底不关闭受保护级别，"
                          f"需代码证据/committer 手动关闭）")
                    continue
                if self._resolve_issue(repo, mr_id, did):
                    loc = f"{it.get('file_path') or ''}:{it.get('line') or ''}"
                    result["resolved"].append((did, loc))
                    self._record_ignore_reason(repo, mr_id, it)
                    if v:
                        result["kept"] = max(0, result["kept"] - 1)
                    print(f"[{now()}] [自动关闭] 依据回复关键词关闭 "
                          f"discussion={did[:8]}「{reason[:40]}」")
                else:
                    result["failed"] += 1
        print(f"[{now()}] [自动关闭] mr={mr_id} 判定="
              + ",".join(f"{k}:{v}" for k, v in counts.items())
              + f" resolve成功={len(result['resolved'])} 失败={result['failed']}"
              f" 保持={result['kept']}")
        return result

    @staticmethod
    def _delete_old_recheck_notes(repo: str, mr_id: str, state_entry: dict) -> dict:
        """二十二章：删除旧复检 Note（保留首检 Note）。

        识别优先级：state.recheck_note_ids → 兜底「🔄 重新检视 #」标记 + author=bot。
        返回 {"deleted": N, "failed": M, "ids": [...], "failed_ids": [...]}；
        失败不阻塞新 Note 发布（调用方会复用失败的那条，避免越积越多）。
        """
        import shutil
        result = {"deleted": 0, "failed": 0, "ids": [], "failed_ids": []}
        exe = shutil.which("codehub-cli")
        if not exe:
            return result
        recorded = [str(x) for x in ((state_entry or {}).get("recheck_note_ids") or [])]
        try:
            p = subprocess.run(
                [exe, "mr", "review", "list", str(mr_id), "-p", repo,
                 "--host", "green", "--format", "json"],
                capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=20)
            if p.returncode != 0 or not p.stdout.strip():
                print(f"[{now()}] [复检覆盖] 列出 Note 失败 mr={mr_id} "
                      f"exit={p.returncode} {(p.stderr or '')[:120]}")
                return result
            data = json.loads(p.stdout)
            items = (data if isinstance(data, list)
                     else data.get("reviews") or data.get("discussions") or [])
            me = str(SELF_SENDER or "").strip().lower()
            targets = []
            for r in items:
                if not isinstance(r, dict):
                    continue
                if str(r.get("individual_note")).strip().lower() != "true":
                    continue
                for n in (r.get("notes") or []):
                    if not isinstance(n, dict):
                        continue
                    who = str(((n.get("author") or {}).get("username")) or "").lower()
                    if me and who != me:
                        continue  # 只删 bot 自己的 Note
                    nid = str(n.get("id") or "")
                    body = str(n.get("body") or "")
                    if not nid:
                        continue
                    if nid in recorded or "🔄 重新检视 #" in body:
                        targets.append(nid)
            for nid in targets:
                ok = False
                for _attempt in (1, 2):
                    try:
                        d = subprocess.run(
                            [exe, "mr", "review", "delete", str(mr_id),
                             "--note-id", nid, "-y", "-p", repo, "--host", "green"],
                            capture_output=True, text=True, encoding="utf-8",
                            errors="replace", timeout=20)
                        if d.returncode == 0:
                            ok = True
                            break
                        print(f"[{now()}] [复检覆盖] 删除失败 note={nid} "
                              f"exit={d.returncode} {(d.stderr or d.stdout or '')[:120]}")
                    except Exception as e:
                        print(f"[{now()}] [复检覆盖] 删除异常 note={nid}: "
                              f"{type(e).__name__}: {e}")
                if ok:
                    result["deleted"] += 1
                    result["ids"].append(nid)
                else:
                    result["failed"] += 1
                    result["failed_ids"].append(nid)
            print(f"[{now()}] [复检覆盖] mr={mr_id} 旧复检 Note 删除成功="
                  f"{result['deleted']} 失败={result['failed']}")
        except Exception as e:
            print(f"[{now()}] [复检覆盖] 删除旧 Note 异常 mr={mr_id}: "
                  f"{type(e).__name__}: {e}")
        return result

    @staticmethod
    def _read_repo_line(repo: str, file_path: str, line) -> str:
        """从本地 clone 读取指定文件第 line 行（用于行号漂移时的内容比对）。

        clone 目录：~/.mr-reviewer/project/<branch>/<repo 的 / 换 _>/<file_path>。
        失败返回空串（降级为行号匹配）。
        """
        try:
            m = re.search(r"\d+", str(line or ""))
            if not m:
                return ""
            ln = int(m.group(0))
        except Exception:
            return ""
        safe = str(repo or "").replace("/", "_")
        base = Path.home() / ".mr-reviewer" / "project"
        try:
            for d in base.glob(f"*/{safe}"):
                p = d / file_path
                if not p.exists():
                    continue
                with open(p, encoding="utf-8", errors="replace") as f:
                    for i, text in enumerate(f, 1):
                        if i == ln:
                            return text.strip()
        except Exception:
            return ""
        return ""

    @staticmethod
    def _fetch_closed_issue_positions(repo: str, mr_id: str) -> list:
        """二十六章：拉取**已关闭**（resolved=True）的 bot 意见位置。

        返回 {(file_path, line)}；失败返回空集（降级：不过滤）。
        """
        try:
            items = WSBot._fetch_discussions(repo, mr_id)
            out = []
            for r in items:
                if not isinstance(r, dict):
                    continue
                if str(r.get("individual_note")).strip().lower() != "false":
                    continue
                if str(r.get("resolved")).strip().lower() not in ("true", "1"):
                    continue
                note = (r.get("notes") or [{}])[0] if r.get("notes") else {}
                # 注意：**不限制作者**——作者/同事/Sophie 提的意见被 resolved，
                # 同样表示"该位置已确认处理"，复检不应再按代码证据重提。
                # （实盘 357：10 条意见全部是真人提的，旧实现只认 bot → 0 处 →
                #   复检把作者已确认的问题又判"未解决"）
                pos = (note or {}).get("position") or {}
                if not isinstance(pos, dict):
                    pos = {}
                fp = ((note or {}).get("file_path")
                      or pos.get("new_path") or pos.get("old_path") or "")
                ln = ((note or {}).get("line")
                      or pos.get("new_line") or pos.get("old_line") or "")
                if not fp:
                    continue
                # 代码行内容（行号漂移时按内容匹配同一问题）
                code = _behavior.extract_code_line_from_diff(
                    str((note or {}).get("diff") or ""), ln)
                if not code:
                    # diff 提取失败时，从本地 clone 按原行号读取兜底
                    code = WSBot._read_repo_line(repo, str(fp), ln)
                out.append({"file_path": str(fp), "line": str(ln), "code": code})
            print(f"[{now()}] [Discussion] 已关闭意见位置: {len(out)} 处 mr={mr_id}")
            return out
        except Exception as e:
            print(f"[{now()}] [Discussion] 拉取已关闭意见异常 mr={mr_id}: "
                  f"{type(e).__name__}: {e}")
            return []

    @staticmethod
    def _close_duplicate_positions(repo: str, mr_id: str) -> int:
        """二十六章兜底：复检提交后，若新意见与「已关闭位置」重复（同文件同行），
        直接关闭——初检已确认过（作者回复/已解决），重复确认体验很差。

        返回关闭数量。失败返回 0（不影响主流程）。
        """
        try:
            items = WSBot._fetch_discussions(repo, mr_id)
            if not items:
                return 0
            me = str(SELF_SENDER or "").strip().lower()
            closed_items, open_dups = [], []
            for r in items:
                if not isinstance(r, dict):
                    continue
                if str(r.get("individual_note")).strip().lower() != "false":
                    continue
                notes = r.get("notes") or []
                note = notes[0] if notes else {}
                who = str(((note.get("author") or {}).get("username")
                           if isinstance(note, dict) else "") or "").lower()
                pos = (note or {}).get("position") or {}
                if not isinstance(pos, dict):
                    pos = {}
                fp = ((note or {}).get("file_path")
                      or pos.get("new_path") or pos.get("old_path") or "")
                ln = ((note or {}).get("line")
                      or pos.get("new_line") or pos.get("old_line") or "")
                if not fp:
                    continue
                code = _behavior.extract_code_line_from_diff(
                    str((note or {}).get("diff") or ""), ln)
                did = str(r.get("id") or "")
                # 已关闭：任何作者都算（真人/Sophie 的意见被 resolved 同样表示已确认）
                # 待关闭：仅 bot 自己提的（不能动他人意见）
                if str(r.get("resolved")).strip().lower() in ("true", "1"):
                    closed_items.append({"file_path": str(fp), "line": str(ln),
                                         "code": code})
                elif did and (not me or who == me):
                    open_dups.append((did, {"file_path": str(fp),
                                            "line": str(ln), "code": code}))
            closed_n = 0
            for did, item in open_dups:
                dup = False
                for c in closed_items:
                    if c["file_path"] != item["file_path"]:
                        continue
                    if c["line"] == item["line"]:
                        dup = True
                        break
                    # 行号漂移：同文件 + 同代码行内容 → 同一问题
                    if item["code"] and c["code"] and item["code"] == c["code"]:
                        dup = True
                        break
                    # 行号邻近（前面加注释等导致漂移）
                    try:
                        if (c["line"] and item["line"]
                                and abs(int(item["line"]) - int(c["line"])) <= 10):
                            dup = True
                            break
                    except (TypeError, ValueError):
                        pass
                if not dup:
                    continue
                if WSBot._resolve_issue(repo, mr_id, did):
                    closed_n += 1
                    print(f"[{now()}] [自动关闭] 关闭重复位置的新意见 "
                          f"discussion={did[:8]} 位置={item['file_path']}:{item['line']}")
            if closed_n:
                print(f"[{now()}] [自动关闭] 重复位置兜底关闭 {closed_n} 条 mr={mr_id}")
            return closed_n
        except Exception as e:
            print(f"[{now()}] [自动关闭] 重复位置兜底异常 mr={mr_id}: "
                  f"{type(e).__name__}: {e}")
            return 0

    def _filter_closed_risks(self, repo: str, mr_id: str, risks_path: Path):
        """二十六章：复检时剔除「已关闭位置」的重复风险。

        同时处理两处（用户要求：Summary 也不再列重复风险）：
        1) mr_risks.json → 临时文件（供 Discussion）
        2) analysis_stage2.json → **原地过滤并备份**（供 Note 风险详情）
        返回临时 risks 文件路径（有剔除时）或 None（无剔除/失败）。
        """
        positions = self._fetch_closed_issue_positions(repo, mr_id)
        if not positions:
            return None
        out = None
        # 1) mr_risks.json（Discussion）
        try:
            data = json.loads(risks_path.read_text(encoding="utf-8"))
            risks = data.get("risks") if isinstance(data, dict) else data
            kept, dropped = _behavior.filter_risks_by_closed(
                risks, positions,
                code_reader=lambda fp, ln: self._read_repo_line(repo, fp, ln))
            if dropped:
                if isinstance(data, dict):
                    data["risks"] = kept
                    if "total_count" in data:
                        data["total_count"] = len(kept)
                else:
                    data = kept
                out = risks_path.parent / "mr_risks_filtered.json"
                out.write_text(json.dumps(data, ensure_ascii=False, indent=2),
                               encoding="utf-8")
                print(f"[{now()}] [Discussion] 过滤已关闭位置的重复风险 {dropped} 条 "
                      f"mr={mr_id} -> {out.name}")
        except Exception as e:
            print(f"[{now()}] [Discussion] 读 risks 失败: {type(e).__name__}: {e}")

        # 2) analysis_stage2.json（Note 风险详情）——原地过滤，保留备份
        s2_path = risks_path.parent / "analysis_stage2.json"
        if s2_path.exists():
            try:
                s2 = json.loads(s2_path.read_text(encoding="utf-8"))
                s2_dropped = 0
                for key in ("high_risks", "medium_risks", "low_risks"):
                    items = s2.get(key) or []
                    k_kept, k_dropped = _behavior.filter_risks_by_closed(
                        items, positions,
                        code_reader=lambda fp, ln: self._read_repo_line(repo, fp, ln))
                    if k_dropped:
                        s2[key] = k_kept
                        s2_dropped += k_dropped
                if s2_dropped:
                    backup = risks_path.parent / "analysis_stage2_before_filter.json"
                    if not backup.exists():
                        import shutil
                        shutil.copy2(s2_path, backup)
                    if "issue_count" in s2:
                        s2["issue_count"] = sum(
                            len(s2.get(k) or []) for k in
                            ("high_risks", "medium_risks", "low_risks"))
                    s2_path.write_text(json.dumps(s2, ensure_ascii=False, indent=2),
                                       encoding="utf-8")
                    print(f"[{now()}] [Note] 过滤已关闭位置的重复风险 "
                          f"{s2_dropped} 条（stage2）mr={mr_id}")
            except Exception as e:
                print(f"[{now()}] [Note] 过滤 stage2 失败: {type(e).__name__}: {e}")
        return out

    def _build_filtered_history(self, repo: str, risks_path: Path,
                                closed_positions):
        """二十六章：过滤「已关闭位置」后重建历史摘要。

        返回过滤后的摘要文本；无剔除返回 None（保持原摘要）。
        """
        try:
            data = json.loads(risks_path.read_text(encoding="utf-8"))
        except Exception as e:
            print(f"[{now()}] [MR检视] 读历史 risks 失败: {type(e).__name__}: {e}")
            return None
        risks = data.get("risks") if isinstance(data, dict) else data
        kept, dropped = _behavior.filter_risks_by_closed(
            risks, closed_positions,
            code_reader=lambda fp, ln: self._read_repo_line(repo, fp, ln))
        if not dropped:
            return None
        tmp = risks_path.parent / "mr_risks_history_filtered.json"
        tmp.write_text(json.dumps({"risks": kept}, ensure_ascii=False, indent=2),
                       encoding="utf-8")
        print(f"[{now()}] [MR检视] 历史摘要剔除已关闭风险 {dropped} 条")
        return _behavior.build_history_summary(tmp)

    @staticmethod
    def _latest_recheck_note_ids(repo: str, mr_id: str, seq: int) -> list:
        """二十二章：查询本轮复检 Note 的 note_id（发布成功后记录到 state）。"""
        import shutil
        exe = shutil.which("codehub-cli")
        if not exe:
            return []
        try:
            p = subprocess.run(
                [exe, "mr", "review", "list", str(mr_id), "-p", repo,
                 "--host", "green", "--format", "json"],
                capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=20)
            if p.returncode != 0 or not p.stdout.strip():
                return []
            data = json.loads(p.stdout)
            items = (data if isinstance(data, list)
                     else data.get("reviews") or data.get("discussions") or [])
            me = str(SELF_SENDER or "").strip().lower()
            marker = f"重新检视 #{int(seq)}"
            ids = []
            for r in items:
                if not isinstance(r, dict):
                    continue
                if str(r.get("individual_note")).strip().lower() != "true":
                    continue
                for n in (r.get("notes") or []):
                    if not isinstance(n, dict):
                        continue
                    who = str(((n.get("author") or {}).get("username")) or "").lower()
                    if me and who != me:
                        continue
                    if marker in str(n.get("body") or ""):
                        ids.append(str(n.get("id") or ""))
            return [x for x in ids if x]
        except Exception as e:
            print(f"[{now()}] [复检覆盖] 查询新 Note id 异常: {type(e).__name__}: {e}")
            return []

    def _archive_bad_smells_from_risks(self, risks_file, repo: str,
                                       mr_id: str) -> int:
        """三十一章（首检）：mr_risks.json 中 high/medium_func 归档坏味道案例。

        代码取本地 clone（_read_repo_line），回复「暂无」；失败不影响主流程。
        """
        kb = BASE_DIR / "prompts" / "_shared" / "mr-knowledge.md"
        n = 0
        try:
            data = json.loads(Path(risks_file).read_text(encoding="utf-8"))
        except Exception as e:
            print(f"[{now()}] [知识库] 坏味道归档读取失败 mr={repo}#{mr_id}: "
                  f"{type(e).__name__}: {e}")
            return 0
        for r in data.get("risks") or []:
            if not isinstance(r, dict):
                continue
            level = str(r.get("risk_level") or "").strip().lower()
            if level not in ("high", "medium_func"):
                continue
            fp = str(r.get("file_path") or "")
            ln = str(r.get("line_number") or "")
            problem = str(r.get("problem") or r.get("description") or "").strip()
            case = {
                "key": f"{repo}#{mr_id} {fp}:{ln}",
                "repo": repo, "mr_id": mr_id,
                "file_path": fp, "line": ln, "level": level,
                "problem": problem, "issue": problem,
                "code": self._read_repo_line(repo, fp, ln),
                "reply": "暂无",
                "date": now()[:10],
            }
            if _behavior.upsert_bad_smell_case(kb, case):
                n += 1
        print(f"[{now()}] [知识库] 坏味道归档 mr={repo}#{mr_id} 归档={n}")
        return n

    def _archive_bad_smell_cases(self, repo: str, mr_id: str,
                                 open_issues: list, mr_author: str) -> int:
        """三十一章（复检）：high/medium_func 意见归档（含作者最新回复）。"""
        kb = BASE_DIR / "prompts" / "_shared" / "mr-knowledge.md"
        n = 0
        for it in open_issues or []:
            if not isinstance(it, dict):
                continue
            level = str(it.get("risk_level") or "unknown").strip().lower()
            if level not in ("high", "medium_func"):
                continue
            fp = str(it.get("file_path") or "")
            ln = str(it.get("line") or "")
            reply = "暂无"
            for r in reversed(it.get("replies") or []):
                if (isinstance(r, dict)
                        and str(r.get("author") or "").strip().lower()
                        == str(mr_author or "").strip().lower()):
                    reply = str(r.get("body") or "").strip()
                    break
            summary = str(it.get("summary") or "").strip()
            case = {
                "key": f"{repo}#{mr_id} {fp}:{ln}",
                "repo": repo, "mr_id": mr_id,
                "file_path": fp, "line": ln, "level": level,
                "note_id": str(it.get("id") or ""),
                "problem": summary, "issue": summary,
                "code": self._read_repo_line(repo, fp, ln),
                "reply": reply,
                "date": now()[:10],
            }
            if _behavior.upsert_bad_smell_case(kb, case):
                n += 1
        print(f"[{now()}] [知识库] 坏味道归档(复检) mr={repo}#{mr_id} 归档={n}")
        return n

    def _record_ignore_reason(self, repo: str, mr_id: str, issue: dict,
                              reason: str = "") -> None:
        """二十二章 + 三十一章：结构化误报条目写入 WeITSM-MR 知识库。

        仅当理由含**实质内容**（≥10 字符）时写入（"无影响"等短语跳过）。
        reason 非空时（二十七章 LLM 判定依据）优先使用。
        三十一章改为多行结构化块（[误报] 前缀），按 key 去重 upsert。
        """
        reason = str(reason or "").strip()
        if not reason:
            for r in (issue or {}).get("replies") or []:
                if not isinstance(r, dict):
                    continue
                body = re.sub(r"\s+", " ", str(r.get("body") or "")).strip()
                if len(body) >= 10:
                    reason = body
                    break
        if not reason:
            print(f"[{now()}] [知识库] 回复无实质理由，跳过写入 mr={repo}#{mr_id}")
            return
        fp = str((issue or {}).get("file_path") or "")
        ln = str((issue or {}).get("line") or "")
        iid = str((issue or {}).get("id") or "").strip()
        level = str((issue or {}).get("risk_level") or "").strip().lower() or "unknown"
        problem = str((issue or {}).get("summary") or "").strip()
        code = ""
        try:
            code = str(self._read_repo_line(repo, fp, ln) or "")
        except Exception:
            code = ""
        # key 含 discussion id：同位置多条意见不互相覆盖；重检同 id 幂等更新
        key = f"{repo}#{mr_id} {fp}:{ln}"
        if iid:
            key += f"#{iid}"
        case = {
            "case_type": "误报",
            "key": key,
            "repo": repo, "mr_id": mr_id,
            "file_path": fp, "line": ln,
            "level": level,
            "note_id": iid,
            "problem": problem or reason[:100],
            "issue": problem or reason[:100],
            "code": code,
            "reply": reason[:120],
            "date": now()[:10],
        }
        path = BASE_DIR / "prompts" / "_shared" / "mr-knowledge.md"
        ok = _behavior.upsert_bad_smell_case(path, case)
        print(f"[{now()}] [知识库] 忽略理由写入={'成功' if ok else '跳过/失败'} "
              f"mr={repo}#{mr_id}")

    async def _build_mr_stats_line(self, group_id: str, start_dt, label: str) -> str:
        """统计行：检视了多少 MR / 提了多少 issue（CodeHub 实时统计）。"""
        loop = asyncio.get_event_loop()
        reviewed = [(k, v) for k, v in self._mr_state().items()
                    if v.get("status") == "done"
                    and str(v.get("group_id") or "") == group_id
                    and float(v.get("finished_ts") or 0) >= start_dt.timestamp()]
        total_issues = open_issues = 0
        for k, _v in reviewed:
            repo, mid = k.rsplit("#", 1)
            c = await loop.run_in_executor(None, self._count_mr_issues, repo, mid)
            total_issues += int(c.get("total") or 0)
            open_issues += int(c.get("open") or 0)
        print(f"[{now()}] [进度汇总] 统计型 群={group_id} 范围={label} "
              f"MR={len(reviewed)} issue={total_issues} 未闭环={open_issues}")
        return (f"📊 {label}该群共检视 {len(reviewed)} 个 MR，"
                f"累计提出 {total_issues} 个 issue（未闭环 {open_issues} 个）")

    @staticmethod
    def _progress_header_parts(counts: dict) -> str:
        """二十八/二十九章：统计头只列非零分类（零值不占篇幅）。"""
        order = (("未检视", "未检视"), ("未闭环", "未闭环"),
                 ("已闭环", "已闭环"), ("已合入", "已合入"),
                 ("已关闭", "已关闭"), ("无法访问", "无法访问"))
        return " / ".join(f"{name} {counts.get(cat, 0)}"
                          for name, cat in order if counts.get(cat, 0))

    @staticmethod
    def _compact_progress_reason(cat: str, reason: str) -> str:
        """进度清单条目的简短状态（与段标题不重复）。"""
        r = str(reason or "").strip()
        if cat in ("未检视", "已合入"):
            return ""
        if cat == "未闭环":
            return r.replace("当前MR还有", "还有")
        if cat == "已闭环":
            return ("意见已全部关闭，待合入" if "全部关闭" in r else "待合入")
        if cat == "已关闭":
            return "MR 已关闭"
        if cat == "无法访问":
            return "无权限（403）"
        return r

    async def _build_mr_progress_list(self, group_id: str, start_dt, label: str,
                                      sections: set) -> str:
        """进度清单：扫描 chat.jsonl + 逐 MR 分类，按 sections 展示明细段。"""
        mrs = _behavior.scan_chat_mrs(RECORDS_DIR / "chat.jsonl", group_id,
                                      start_dt, SELF_SENDER)
        if not mrs:
            tpl = BEHAVIOR_FORMATS.get("mr_progress_empty",
                                       "📊 {{label}}该群暂无 MR 记录")
            return _render_tpl(tpl, {"label": label})
        loop = asyncio.get_event_loop()
        state = self._mr_state()
        groups = {"未检视": [], "未闭环": [], "已闭环": [], "已合入": [],
                  "已关闭": [], "无法访问": []}
        for url, repo, mid, _ts in mrs:
            key = f"{repo}#{mid}"
            entry = state.get(key) or self._mr_tasks.get(key) or {}
            # 所有 MR 都查 remote：merged/closed/403 优先判定
            remote = await loop.run_in_executor(None, self._query_mr_remote,
                                                repo, mid)
            cat, reason = _behavior.classify_mr(
                entry, remote.get("unresolved_discussions_count"),
                remote.get("state", ""), bool(remote.get("forbidden")))
            groups[cat].append((url, reason))
        counts = {cat: len(groups[cat]) for cat in groups}
        header_tpl = BEHAVIOR_FORMATS.get(
            "mr_progress_header_compact",
            "📊 {{label}}该群共 {{total}} 个 MR：{{parts}}")
        lines = [_render_tpl(header_tpl, {
            "label": label, "total": len(mrs),
            "parts": self._progress_header_parts(counts),
        })]
        item_tpl = BEHAVIOR_FORMATS.get(
            "mr_progress_item_compact", "- {{url}}{{reason}}")
        section_tpl = BEHAVIOR_FORMATS.get(
            "mr_progress_section", "**{{name}}（{{count}}）：**")
        for title, cat in (("尚未检视", "未检视"), ("未闭环", "未闭环"),
                           ("已闭环 · 待合入", "已闭环"), ("已合入", "已合入"),
                           ("已关闭", "已关闭"), ("无法访问", "无法访问")):
            if cat not in sections:
                continue
            items = groups[cat]
            if not items:
                continue
            lines.append("")
            lines.append(_render_tpl(section_tpl, {
                "name": title, "count": len(items)}))
            for url, reason in items:
                short = self._compact_progress_reason(cat, reason)
                suffix = f"  （{short}）" if short else ""
                lines.append(_render_tpl(item_tpl, {
                    "url": url, "reason": suffix}))
        print(f"[{now()}] [进度汇总] 群={group_id} 范围={label} MR={len(mrs)} "
              f"未检视={len(groups['未检视'])} 未闭环={len(groups['未闭环'])} "
              f"已闭环={len(groups['已闭环'])} 已合入={len(groups['已合入'])}")
        return "\n".join(lines)

    @staticmethod
    def _audit_progress_intent(group_id: str, sender: str, text: str,
                               decision: dict, action: str,
                               fallback: bool = False) -> None:
        """二十九章：进度意图判定审计（便于复核误判）。"""
        if not bool(_live("mr_progress_intent_audit", True)):
            return
        try:
            path = BASE_DIR / "logs" / "mr-progress-intent.jsonl"
            path.parent.mkdir(parents=True, exist_ok=True)
            rec = {
                "ts": now(), "group": group_id, "sender": sender,
                "text": str(text or "")[:200],
                "intent": (decision or {}).get("intent"),
                "time": (decision or {}).get("time"),
                "sections": sorted((decision or {}).get("sections") or []),
                "list": bool((decision or {}).get("list")),
                "evidence": str((decision or {}).get("evidence") or "")[:200],
                "action": action, "fallback": bool(fallback),
            }
            with path.open("a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        except Exception:
            pass

    def _judge_progress_intent(self, group_id: str, text: str, ctx: dict):
        """二十九章：LLM 判定进度查询意图。返回 (decision|None, ok)。

        失败/输出不可解析 → (None, False)，调用方回退关键词逻辑。
        """
        if AGENT is None:
            return None, False
        try:
            last = ""
            if ctx:
                last = (f"时间范围：{ctx.get('label') or ''}；"
                        f"回答摘要：{str(ctx.get('summary') or '')[:300]}")
            _now_dt = datetime.now()
            _today = (f"{_now_dt.strftime('%Y-%m-%d')} "
                      f"周{'一二三四五六日'[_now_dt.weekday()]}")
            prompt = PROMPTS.get("mr-progress-intent", {
                "user_msg": str(text or "")[
                    :int(_live("mr_progress_intent_max_chars", 500))],
                "last_progress": last,
                "today": _today,
            })
            res = AGENT.ask_once(
                prompt, timeout=int(_live("mr_progress_intent_timeout_sec", 60)))
            decision = _behavior.parse_progress_intent(
                res.text if res.ok else "")
            if not decision.get("ok"):
                print(f"[{now()}] [进度意图] LLM 输出不可解析，回退关键词 "
                      f"群={group_id}")
                return None, False
            print(f"[{now()}] [进度意图] 群={group_id} "
                  f"intent={decision['intent']} time={decision['time']} "
                  f"list={decision['list']} "
                  f"sections={','.join(sorted(decision['sections'])) or '-'}")
            return decision, True
        except Exception as e:
            print(f"[{now()}] [进度意图] 判定异常，回退关键词 群={group_id}: "
                  f"{type(e).__name__}: {e}")
            return None, False

    async def _handle_mr_progress(self, sender: str, group_id: str, text: str,
                                  msg_id: str) -> bool:
        """十九章 + 二十九章：MR 检视进度查询（仅 MR 专用群 + 白名单用户）。

        意图由 LLM 判定（INTENT/TIME/SECTIONS/LIST），失败回退关键词。
        权限始终在代码侧校验；非管理员明确拒绝（不落答疑）。
        """
        ctx = self._mr_progress_ctx.get(group_id or f"p:{sender}")
        if ctx and time.time() - float(ctx.get("ts") or 0) >= 600:
            ctx = None  # 上下文过期
        mode = str(_live("mr_progress_intent_mode", "llm_prefilter")
                   or "llm_prefilter")
        decision = None
        if mode != "keyword":
            candidate = (mode == "llm" or bool(ctx)
                         or _behavior.progress_intent_prefilter(text))
            if candidate:
                loop = asyncio.get_event_loop()
                decision, ok = await loop.run_in_executor(
                    None, self._judge_progress_intent, group_id, text, ctx)
                if not ok:
                    print(f"[{now()}] [进度意图] 判定失败，回退关键词 "
                          f"群={group_id}")
                if decision and decision["intent"] == "NOT_PROGRESS":
                    self._audit_progress_intent(
                        group_id, sender, text, decision, "not_progress")
                    return False
            else:
                return False
        if decision is None:
            # 关键词兜底（LLM 关闭 / 失败 / 输出非法）
            is_queue = bool(_behavior.QUEUE_QUERY_RE.search(text or ""))
            is_followup = bool(_behavior.is_list_followup(text))
            if (not is_queue
                    and not _behavior.PROGRESS_QUERY_RE.search(text or "")
                    and not is_followup):
                return False
            if is_queue:
                decision = {"intent": "QUEUE", "time": "UNKNOWN",
                            "sections": set(), "list": False,
                            "evidence": "keyword"}
            elif is_followup:
                decision = {"intent": "PROGRESS_LIST", "time": "UNKNOWN",
                            "sections": set(), "list": True,
                            "evidence": "keyword"}
            elif _behavior.is_stats_query(text):
                decision = {"intent": "PROGRESS_STATS", "time": "UNKNOWN",
                            "sections": set(),
                            "list": _behavior.wants_list(text),
                            "evidence": "keyword"}
            else:
                decision = {
                    "intent": "PROGRESS", "time": "UNKNOWN",
                    "sections": _behavior.progress_sections_for_query(text),
                    "list": _behavior.wants_list(text), "evidence": "keyword"}
            self._audit_progress_intent(
                group_id, sender, text, decision, "keyword_fallback", True)
        # 意图确认是进度类 → 再判权限：无权限明确拒绝（不落到答疑，
        # 否则非管理员绕道答疑同样能问出进度信息）
        allowed = self._mr_progress_allowed(group_id)
        if not allowed or sender.lower() not in allowed:
            tpl = BEHAVIOR_FORMATS.get(
                "mr_progress_denied",
                "🔒 MR 检视进度查询仅对管理员开放（本群管理员：{{admins}}）")
            await self.send_reply_with_quote(group_id, msg_id, _render_tpl(
                tpl, {"admins": "、".join(allowed) if allowed else "未配置"}))
            self._audit_progress_intent(
                group_id, sender, text, decision, "denied")
            print(f"[{now()}] [进度汇总] 拒绝非管理员 sender={sender} 群={group_id}")
            return True
        all_sections = {"未检视", "未闭环", "已闭环", "已合入", "已关闭", "无法访问"}
        intent = decision["intent"]
        if intent == "QUEUE":
            msg = self._mr_queue_status_text()
            self._audit_progress_intent(
                group_id, sender, text, decision, "answered")
            print(f"[{now()}] [进度汇总] 队列状态 群={group_id} "
                  f"运行={sum(1 for v in self._mr_tasks.values() if v.get('status') in ('pending','running'))} "
                  f"排队={len(self._mr_queue)}")
            await self.send_reply_with_quote(group_id, msg_id, msg)
            return True
        # 时间范围：追问优先沿用上一轮；LLM token 次之；最后按原文解析
        if (intent == "PROGRESS_LIST"
                and decision.get("time") in (None, "", "UNKNOWN") and ctx):
            start_dt, label = ctx["start_dt"], ctx["label"]
        elif decision.get("time") and decision["time"] != "UNKNOWN":
            start_dt, label = _behavior.progress_time_from_token(
                decision["time"])
        else:
            start_dt, label = _behavior.parse_progress_time_range(text)
        # 三十七章：私聊聚合——群消息用当前群；私聊用该管理员可访问的 MR 群
        targets = ([group_id] if group_id
                   else self._mr_progress_target_groups(sender))
        parts = []
        for _gid in targets:
            if intent == "PROGRESS_LIST":
                sections = decision.get("sections") or all_sections
                part = await self._build_mr_progress_list(
                    _gid, start_dt, label, sections)
            elif intent == "PROGRESS_STATS":
                part = await self._build_mr_stats_line(_gid, start_dt, label)
                if decision.get("list"):
                    lst = await self._build_mr_progress_list(
                        _gid, start_dt, label, all_sections)
                    part = part + "\n\n" + lst
            else:  # PROGRESS
                sections = decision.get("sections") or {
                    "未检视", "未闭环", "已闭环", "已合入"}
                if decision.get("list"):
                    sections = all_sections
                part = await self._build_mr_progress_list(
                    _gid, start_dt, label, sections)
            if not part or "merge_requests" not in part:
                continue  # 该群窗口内无 MR（空段跳过，避免聚合刷屏）
            parts.append(part if len(targets) == 1 else f"【{_gid}】\n{part}")
        msg = "\n\n".join(parts) or BEHAVIOR_FORMATS.get(
            "mr_progress_empty", "📊 该时间范围内没有 MR 记录。")
        self._mr_progress_ctx[group_id or f"p:{sender}"] = {
            "ts": time.time(), "start_dt": start_dt, "label": label,
            "summary": msg[:300]}
        self._audit_progress_intent(
            group_id, sender, text, decision, "answered")
        print(f"[{now()}] [进度汇总] 群={group_id or '私聊'} 范围={label} "
              f"intent={intent} 目标群={len(targets)} len={len(msg)}")
        await self.send_reply_with_quote(group_id or sender, msg_id, msg)
        return True

    def _mr_repo_busy(self, repo: str) -> bool:
        """同 repo 互斥判定（K6）：同 repo 的 MR 共享 clone 工作目录，
        并行会互相 checkout 串改——同 repo 同时只允许 1 个检视。"""
        return any(v.get("repo") == repo and v.get("status") in ("pending", "running")
                   for v in self._mr_tasks.values())

    # ── 二十三章：检视排队 ─────────────────────────────────────────
    def _mr_queue_save(self) -> None:
        """把内存队列持久化到 state（重启恢复用）。失败不影响主流程。"""
        try:
            _state.update("mr_queue",
                          lambda cur: [dict(x) for x in self._mr_queue])
        except Exception as e:
            print(f"[{now()}] [MR队列] 持久化失败: {type(e).__name__}: {e}")

    def _mr_queue_expire(self) -> list:
        """移除排队超时项，返回被移除的项（供群内提示）。"""
        ttl = int(_live("mr_queue_ttl_sec", 1800))
        now_ts = time.time()
        expired = [x for x in self._mr_queue
                   if now_ts - float(x.get("enqueued_ts") or 0) >= ttl]
        if expired:
            self._mr_queue = [x for x in self._mr_queue if x not in expired]
            self._mr_queue_save()
        return expired

    def _mr_queue_position(self, key: str) -> int:
        """key 在队列中的 1-based 位置；不在队列返回 0。"""
        for i, it in enumerate(self._mr_queue, 1):
            if it.get("key") == key:
                return i
        return 0

    async def _enqueue_mr(self, sender: str, group_id: str, mr_url: str,
                          repo: str, mr_id: str, msg_id: str, text: str,
                          force_recheck: bool, reason: str) -> dict:
        """入队（同 repo 忙 / 并发满）。返回与 _start_mr_review 一致的 dict。"""
        res = {"consumed": True, "emoji": False}
        key = f"{repo}#{mr_id}"
        pos = self._mr_queue_position(key)
        if pos:
            tpl = BEHAVIOR_FORMATS.get(
                "mr_queue_dup",
                "⏳ 该 MR 已在队列中（第 {{pos}} 位），无需重复提交。")
            await self.send_reply_with_quote(
                group_id, msg_id, _render_tpl(tpl, {"pos": pos}))
            print(f"[{now()}] [MR队列] 重复入队忽略 key={key} 位置={pos}")
            return res
        max_q = int(_live("mr_queue_max", 10))
        if len(self._mr_queue) >= max_q:
            tpl = BEHAVIOR_FORMATS.get(
                "mr_queue_full",
                "⚠️ 检视队列已满（{{max}} 个），请稍后重试：{{mr_url}}")
            await self.send_reply_with_quote(
                group_id, msg_id, _render_tpl(tpl, {"max": max_q, "mr_url": mr_url}))
            print(f"[{now()}] [MR队列] 拒绝(队列满) key={key}")
            return res
        self._mr_queue.append({
            "key": key, "repo": repo, "mr_id": mr_id, "mr_url": mr_url,
            "sender": sender, "group_id": group_id, "msg_id": msg_id,
            "text": text, "force_recheck": bool(force_recheck),
            "enqueued_ts": time.time(),
        })
        self._mr_queue_save()
        pos = len(self._mr_queue)
        tpl = BEHAVIOR_FORMATS.get(
            "mr_queue_ack",
            "⏳ 已排队（第 {{pos}} 位，前面还有 {{ahead}} 个），完成后自动检视：{{mr_url}}")
        await self.send_reply_with_quote(
            group_id, msg_id,
            _render_tpl(tpl, {"pos": pos, "ahead": pos - 1, "mr_url": mr_url}))
        print(f"[{now()}] [MR队列] 入队 key={key} 位置={pos} 原因={reason}")
        return res

    async def _drain_mr_queue(self) -> None:
        """调度队列：清理超时 → 并发有空位且同 repo 空闲时逐个启动。"""
        if not bool(_live("mr_queue_enabled", True)):
            return
        minutes = int(_live("mr_queue_ttl_sec", 1800)) // 60
        for it in self._mr_queue_expire():
            try:
                tpl = BEHAVIOR_FORMATS.get(
                    "mr_queue_expired",
                    "⌛ 排队超时（{{minutes}} 分钟未执行），请重贴链接：{{mr_url}}")
                await self.send_reply_with_quote(
                    it.get("group_id") or "", it.get("msg_id") or "",
                    _render_tpl(tpl, {"minutes": minutes,
                                      "mr_url": it.get("mr_url") or ""}))
            except Exception:
                pass
            print(f"[{now()}] [MR队列] 排队超时丢弃 key={it.get('key')}")
        max_conc = int(_live("mr_review_max_concurrent", 1))
        # 二十四章：按群轮询——同一群最多连续出队 1 个，避免单群挤占
        used_groups = set()
        while self._mr_queue:
            running = sum(1 for v in self._mr_tasks.values()
                          if v.get("status") in ("pending", "running"))
            if running >= max_conc:
                break
            pick = None
            for it in self._mr_queue:
                g = str(it.get("group_id") or "")
                if g in used_groups:
                    continue
                if not self._mr_repo_busy(str(it.get("repo") or "")):
                    pick = it
                    break
            if not pick:
                # 本轮所有可执行群都已出队 → 重置轮询集合再试一轮
                if used_groups and any(
                        str(x.get("group_id") or "") not in used_groups
                        and not self._mr_repo_busy(str(x.get("repo") or ""))
                        for x in self._mr_queue):
                    used_groups.clear()
                    continue
                break
            used_groups.add(str(pick.get("group_id") or ""))
            self._mr_queue = [x for x in self._mr_queue if x is not pick]
            self._mr_queue_save()
            waited = int(time.time() - float(pick.get("enqueued_ts") or 0))
            print(f"[{now()}] [MR队列] 出队启动 key={pick.get('key')} "
                  f"等待={waited}s 队列剩余={len(self._mr_queue)}")
            try:
                await self._start_mr_review(
                    pick.get("sender") or "", pick.get("group_id") or "",
                    pick.get("mr_url") or "", pick.get("repo") or "",
                    pick.get("mr_id") or "", pick.get("msg_id") or "",
                    pick.get("text") or "",
                    force_recheck=bool(pick.get("force_recheck")),
                    send_emoji=True)
            except Exception as e:
                print(f"[{now()}] [MR队列] 出队启动异常 key={pick.get('key')}: "
                      f"{type(e).__name__}: {e}")

    def _mr_queue_status_text(self) -> str:
        """二十三章：队列状态清单（检视中 + 排队中）。"""
        running_items = [(k, v) for k, v in self._mr_tasks.items()
                         if v.get("status") in ("pending", "running")]
        if not running_items and not self._mr_queue:
            return BEHAVIOR_FORMATS.get(
                "mr_queue_status_empty", "📊 当前没有检视中或排队中的 MR。")
        header = _render_tpl(
            BEHAVIOR_FORMATS.get(
                "mr_queue_status_header",
                "📊 当前检视队列：检视中 {{running}} 个 / 排队中 {{queued}} 个"),
            {"running": len(running_items), "queued": len(self._mr_queue)})
        run_tpl = BEHAVIOR_FORMATS.get(
            "mr_queue_status_running",
            "🔄 {{url}} —— 检视中（已 {{elapsed}} 分钟，触发人 {{sender}}）")
        q_tpl = BEHAVIOR_FORMATS.get(
            "mr_queue_status_queued",
            "⏳ {{url}} —— 排队第 {{pos}} 位（已等待 {{waited}} 分钟，触发人 {{sender}}）")
        lines = [header]
        now_ts = time.time()
        for k, v in running_items:
            repo, mid = k.rsplit("#", 1)
            elapsed = int((now_ts - float(v.get("started_ts") or now_ts)) // 60)
            lines.append(_render_tpl(run_tpl, {
                "url": f"https://codehub-g.huawei.com/{repo}/merge_requests/{mid}",
                "elapsed": elapsed,
                "sender": v.get("trigger_by") or v.get("sender") or "?"}))
        for i, it in enumerate(self._mr_queue, 1):
            waited = int((now_ts - float(it.get("enqueued_ts") or now_ts)) // 60)
            lines.append(_render_tpl(q_tpl, {
                "url": it.get("mr_url") or "",
                "pos": i, "waited": waited,
                "sender": it.get("sender") or "?"}))
        return "\n".join(lines)

    @staticmethod
    def _resolve_mr_number(num: str, group_id: str = ""):
        """按 MR 编号定位（state 优先，同群优先；其次 chat.jsonl 链接）。

        返回 (target_links, error)；target_links = [(url, repo, mid)]。
        """
        num = str(num or "").strip()
        state = STATE.get("mr_reviews") or {}
        matches = [(k, v) for k, v in state.items()
                   if k.rsplit("#", 1)[-1] == num and isinstance(v, dict)]
        if group_id:
            same = [(k, v) for k, v in matches
                    if str(v.get("group_id") or "") == group_id]
            if same:
                matches = same
        if len(matches) == 1:
            k, v = matches[0]
            repo, mid = k.rsplit("#", 1)
            url = str(v.get("mr_url")
                      or f"https://codehub-g.huawei.com/{repo}/merge_requests/{mid}")
            return [(url, repo, mid)], ""
        if len(matches) > 1:
            repos = "、".join(k.rsplit("#", 1)[0] for k, _ in matches[:5])
            return [], f"找到多个 MR#{num}（{repos}）——请贴链接或指明仓库。"
        # state 没有 → 扫 chat.jsonl 的链接记录
        try:
            found = []
            with open(RECORDS_DIR / "chat.jsonl", "r", encoding="utf-8",
                      errors="replace") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                    except Exception:
                        continue
                    if group_id and str(rec.get("chatKey") or "") != f"g:{group_id}":
                        continue
                    for url, repo, mid in _behavior.extract_mr_links(
                            str(rec.get("content") or "")):
                        if mid == num:
                            found.append((url, repo, mid))
            uniq, seen = [], set()
            for x in found:
                if x[0] in seen:
                    continue
                seen.add(x[0])
                uniq.append(x)
            if len(uniq) == 1:
                return uniq, ""
            if len(uniq) > 1:
                repos = "、".join(r for _u, r, _m in uniq[:5])
                return [], f"找到多个 MR#{num}（{repos}）——请贴链接或指明仓库。"
        except Exception:
            pass
        return [], f"未找到 MR#{num}——请贴 MR 链接（或提供群内 msgId）。"

    async def _handle_mr_replay_cmd(self, sender: str, group_id: str, text: str,
                                    msg_id: str, quoted: str = "",
                                    reply_to: str = "") -> bool:
        """二十章：管理员补检命令（存量消息补触发）。

        模式：`补检 <msgId>` / `补检 <工号>` / `补检`（引用一条消息）/
        `补检|补跑|重检|复检|检视 <MR编号>`。
        返回 True 表示命令已处理（含拒绝提示）。
        """
        # 带链接的消息交给 _handle_mr_link（含私聊正式流程），避免被命令分支吞掉
        if _behavior.extract_mr_links(text or ""):
            return False
        # 询问命令用法（「补检是什么意思」）不当作命令执行
        if re.search(r"是什么意思|怎么用|如何用|怎么弄", text or ""):
            return False
        num_m = _behavior.MR_NUM_CMD_RE.match(text or "")
        if not num_m and not _behavior.REPLAY_CMD_RE.search(text or ""):
            return False
        ack_to = reply_to or group_id
        allowed = self._mr_progress_allowed(group_id)
        if not allowed or sender.lower() not in allowed:
            tpl = BEHAVIOR_FORMATS.get(
                "mr_progress_denied",
                "🔒 MR 检视进度查询仅对管理员开放（本群管理员：{{admins}}）")
            await self.send_reply_with_quote(ack_to, msg_id, _render_tpl(
                tpl, {"admins": "、".join(allowed) if allowed else "未配置"}))
            print(f"[{now()}] [补检] 拒绝非管理员 sender={sender} 群={group_id}")
            return True

        arg = _behavior.REPLAY_CMD_RE.sub(" ", text or "")
        arg = re.sub(r"@\S+", " ", arg).strip()
        mr_num = num_m.group(2) if num_m else (
            arg if (arg.isdigit() and len(arg) < 10) else "")
        source = ""
        if mr_num:
            target_links, err = self._resolve_mr_number(mr_num, group_id)
            if err:
                await self.send_reply_with_quote(
                    ack_to, msg_id, f"🤖【{_bot_display_name()}】{err}")
                return True
            source = "mrnum"
        elif arg.isdigit():
            rec = _behavior.find_chat_msg(RECORDS_DIR / "chat.jsonl", group_id, arg)
            if not rec:
                await self.send_reply_with_quote(
                    ack_to, msg_id,
                    f"🤖【{_bot_display_name()}】未找到该消息（msgId={arg}，需本群、非 bot 消息）。")
                return True
            target_links = (_behavior.extract_mr_links(rec["content"])
                            or _behavior.extract_mr_links(rec["quoted"]))
            if not target_links:
                await self.send_reply_with_quote(
                    ack_to, msg_id,
                    f"🤖【{_bot_display_name()}】该消息未包含 MR 链接，无法定位。")
                return True
            source = "msgId"
        elif arg and valid_account(arg, CFG.get("account_patterns")):
            targets = _behavior.find_open_review_targets(self._mr_state(), arg)
            if len(targets) == 1:
                k0 = targets[0][0]
                r0, id0 = k0.rsplit("#", 1)
                target_links = [(f"https://codehub-g.huawei.com/{r0}/merge_requests/{id0}",
                                 r0, id0)]
            elif not targets:
                await self.send_reply_with_quote(
                    ack_to, msg_id,
                    f"🤖【{_bot_display_name()}】未找到 {arg} 触发过、结论为叉的 MR。")
                return True
            else:
                listing = "、".join(k for k, _ in targets[:5])
                await self.send_reply_with_quote(
                    ack_to, msg_id,
                    f"🤖【{_bot_display_name()}】找到多个未闭环 MR：{listing}——请指明编号。")
                return True
            source = "sender"
        else:
            target_links = _behavior.extract_mr_links(quoted or "")
            if not target_links:
                await self.send_reply_with_quote(
                    ack_to, msg_id,
                    f"🤖【{_bot_display_name()}】请提供 MR 编号（如：补检 184）、"
                    "msgId、工号，或引用一条含 MR 链接的消息。")
                return True
            source = "quote"

        # 多链接：msgId/引用模式可能定位到多个 MR，逐个受理
        keys = [f"{r}#{m}" for _u, r, m in target_links]
        rechecks = [(self._mr_entry(k) or {}).get("status") == "done" for k in keys]
        print(f"[{now()}] [补检] 命令 来源={source} 定位 {len(keys)} 个 MR: "
              + ",".join(f"{k}({'重检' if rc else '首检'})"
                         for k, rc in zip(keys, rechecks))
              + f" sender={sender}")
        urls = "\n".join(u for u, _r, _m in target_links)
        mode = ("重新检视" if all(rechecks) else
                "首次检视" if not any(rechecks) else "混合")
        tpl = BEHAVIOR_FORMATS.get(
            "mr_replay_ack",
            "🤖【{{bot}}】已受理补检（{{count}} 个，{{mode}}）：\n{{mr_url}}，结果稍后推送。")
        await self.send_reply_with_quote(ack_to, msg_id, _render_tpl(tpl, {
            "bot": _bot_display_name(), "mr_url": urls,
            "count": len(keys), "mode": mode}))
        for (mr_url, repo, mr_id), rc in zip(target_links, rechecks):
            entry = self._mr_entry(f"{repo}#{mr_id}") or {}
            review_group = str(entry.get("group_id") or "") or ack_to
            review_msg = msg_id if review_group == ack_to else ""
            await self._start_mr_review(
                sender, review_group, mr_url, repo, mr_id, review_msg, text,
                force_recheck=rc, send_emoji=False)
        return True

    async def _resume_mr_queue(self) -> None:
        """二十三章：重启恢复——延迟后继续调度持久化的队列（过滤过期项）。"""
        try:
            await asyncio.sleep(10)
            print(f"[{now()}] [MR队列] 恢复队列 条数={len(self._mr_queue)}")
            await self._drain_mr_queue()
        except Exception as e:
            print(f"[{now()}] [MR队列] 恢复调度异常: {type(e).__name__}: {e}")

    async def _resume_interrupted(self) -> None:
        """三十四章：恢复重启时中断的检视（__init__ 已收集 self._resume_pending）。

        分流（配置 mr_review_resume_mode，上限 mr_review_resume_max）：
        - analysis_stage2.json 已产出 → 产出续跑（不走队列，_resume_output）
        - 无 stage2 → 重新入队（_enqueue_mr 正式流程，回执"⏳ 已排队"）
        - notify_only → 仅通知不恢复
        通知双通道：私信触发人 + 群内引用回复原消息。
        """
        try:
            await asyncio.sleep(12)  # 等 _resume_mr_queue 先行（其 sleep 10s）
        except Exception:
            pass
        pend = list(self._resume_pending)
        self._resume_pending = []
        if not pend:
            return
        mode = str(_live("mr_review_resume_mode", "auto") or "auto").strip().lower()
        max_n = int(_live("mr_review_resume_max", 3))
        print(f"[{now()}] [恢复] 中断检视 {len(pend)} 条 mode={mode} 上限={max_n}")
        slot = 0
        for entry in pend:
            try:
                key = str(entry.get("key") or "")
                repo, mid = key.rsplit("#", 1)
                gid = str(entry.get("group_id") or "").removeprefix("g:")
                rid = str(entry.get("receiver_id") or "") or gid
                msg_id = str(entry.get("msg_id") or "")
                trigger = str(entry.get("trigger_by") or "")
                url = str(entry.get("mr_url") or "") or (
                    f"https://codehub-g.huawei.com/{repo}/merge_requests/{mid}")
                stage2 = (_behavior.product_coordinator_path(repo, mid).parent
                          / "analysis_stage2.json")
                try:
                    stage2_exists = stage2.exists()
                except Exception:
                    stage2_exists = False
                action = _classify_resume_action(mode, stage2_exists, slot < max_n)
                if action == "notify":
                    _notify_resume(self, gid, msg_id, trigger, url,
                                   "notify_only", entry)
                    continue
                if action == "skip":
                    _notify_resume(self, gid, msg_id, trigger, url, "skip", entry)
                    continue
                slot += 1
                if action == "output":
                    _notify_resume(self, gid, msg_id, trigger, url,
                                   "output", entry)
                    asyncio.create_task(self._resume_output(entry))
                else:  # requeue
                    _notify_resume(self, gid, msg_id, trigger, url,
                                   "requeue", entry)
                    asyncio.create_task(self._enqueue_mr(
                        trigger, gid, url, repo, mid, msg_id,
                        f"补检 {mid}", force_recheck=True,
                        reason="重启中断恢复"))
                def _mark_resumed(root):
                    root = root if isinstance(root, dict) else {}
                    root[key] = {**(root.get(key) or {}), "resume_action": action,
                                 "resumed_at": now()}
                    return root
                _state.update("mr_reviews", _mark_resumed)
            except Exception as e:
                print(f"[{now()}] [恢复] 处理中断条目失败: {type(e).__name__}: {e}")

    async def _resume_output(self, entry: dict) -> None:
        """三十四章：agent 分析已完成（stage2 存在）的中断任务——只重跑产出阶段。

        复用二十四章产出事务（幂等跳过已完成步骤）；完成后按正常路径收尾：
        state 落盘 done + 表情 + 群回执（mr_review_done 模板）。
        """
        key = str(entry.get("key") or "")
        try:
            repo, mid = key.rsplit("#", 1)
            gid = str(entry.get("group_id") or "").removeprefix("g:")
            rid = str(entry.get("receiver_id") or "") or gid
            msg_id = str(entry.get("msg_id") or "")
            trigger = str(entry.get("trigger_by") or "")
            url = str(entry.get("mr_url") or "") or (
                f"https://codehub-g.huawei.com/{repo}/merge_requests/{mid}")
            task = _behavior.MRReviewTask(
                mr_url=url, repo=repo, mr_id=mid, trigger_by=trigger,
                group_id=f"g:{gid}", msg_id=msg_id, receiver_id=rid,
                depth=str(entry.get("depth") or "full"),
                is_recheck=bool(entry.get("is_recheck")),
                recheck_seq=int(entry.get("recheck_seq") or 0))
            coord = _behavior.product_coordinator_path(repo, mid)
            risk = _behavior.read_product_risk(coord) \
                or str(entry.get("risk_level") or "")
            if not risk:
                print(f"[{now()}] [恢复] {key} coordinator 无 risk_level，"
                      f"降级为整体重排队")
                await self._enqueue_mr(trigger, gid, url, repo, mid, msg_id,
                                       f"补检 {mid}", force_recheck=True,
                                       reason="重启中断恢复(无结论)")
                return
            try:  # 与正常路径一致：结论回写 coordinator（unknown 防护）
                _cd = json.loads(coord.read_text(encoding="utf-8"))
                _cd["risk_level"] = risk
                coord.write_text(json.dumps(_cd, ensure_ascii=False, indent=2),
                                 encoding="utf-8")
            except Exception:
                pass
            output = await self._execute_mr_output(task, coord)
            emoji_map = dict(_live("mr_review_emoji_map", {}) or {})
            emoji_name = _behavior.map_risk_emoji(risk)
            emoji_id = _behavior.emoji_payload(emoji_name)
            if emoji_id:
                await self.send_emoji_reply(rid, msg_id, emoji_id)
            tpl = BEHAVIOR_FORMATS.get(
                "mr_review_done",
                "🤖【{bot}】MR 检视完成：{mr_url} 结论 {risk_level}")
            text = _render_tpl(tpl, {
                "bot": _bot_display_name(), "mr_url": url,
                "mr_id": mid, "risk_level": risk,
                "emoji": emoji_name, "error": ""})
            if output.get("partial"):
                text += (f"\n（⚠️ 部分产出失败：{'、'.join(output['partial'])}"
                         "——下次重检会自动重做）")
            text += "\n（⚡ bot 重启中断恢复：产出续跑完成）"
            if str(msg_id or "").startswith("inject-") or not msg_id:
                await self.send_group_message(text, rid)
            else:
                await self.send_reply_with_quote(rid, msg_id, text)
            self._mr_tasks[key] = {**self._mr_tasks.get(key, {}),
                                   "status": "done", "risk_level": risk,
                                   "finished_ts": time.time()}
            def _mark_done(root):
                root = root if isinstance(root, dict) else {}
                root[key] = {**(root.get(key) or {}), "status": "done",
                             "risk_level": risk, "finished_ts": time.time()}
                return root
            _state.update("mr_reviews", _mark_done)
            print(f"[{now()}] [恢复] {key} 产出续跑完成 risk={risk} "
                  f"output={output}")
        except Exception as e:
            print(f"[{now()}] [恢复] {key} 产出续跑失败: {type(e).__name__}: {e}")
            try:
                def _mark_fail(root):
                    root = root if isinstance(root, dict) else {}
                    root[key] = {**(root.get(key) or {}), "status": "fail",
                                 "finished_ts": time.time()}
                    return root
                _state.update("mr_reviews", _mark_fail)
            except Exception:
                pass

    async def _replay_scan_on_startup(self) -> None:
        """三十五章：重启后补检扫描（窗口内全部 MR 链接 × state 四类异常判定）。

        数据源：本地 chat.jsonl（主）+ 可选网关历史消息（mr_resume_scan_history）。
        对窗口内每个非 bot 消息的每个 MR 链接调 _classify_resume_scan：
        - skip → 跳过
        - resume → 交三十四章 _resume_interrupted 恢复（复制 state 条目）
        - review → 补检（回执 mr_replay_scan_ack + _start_mr_review）
        幂等 state.mr_replay.done_msg_ids（上限 100）；单轮补检上限
        mr_replay_max_per_scan；延迟 30s 不阻塞消息泵。
        """
        def _scan_local(g: str) -> list:
            """数据源①：本地 chat.jsonl 窗口内全部含 MR 链接的非 bot 消息。"""
            start_str = start_dt.strftime("%Y-%m-%d %H:%M:%S")
            target_key = f"g:{g}"
            me = (SELF_SENDER or "").strip().lower()
            out = []
            try:
                with open(RECORDS_DIR / "chat.jsonl", "r",
                          encoding="utf-8", errors="replace") as f:
                    for line in f:
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            rec = json.loads(line)
                        except Exception:
                            continue
                        if rec.get("chatKey") != target_key:
                            continue
                        if str(rec.get("ts") or "") < start_str:
                            continue
                        sender = str(rec.get("sender") or "")
                        if me and sender.strip().lower() == me:
                            continue
                        mid = str(rec.get("msgId") or "")
                        if not mid:
                            continue
                        content = str(rec.get("content") or "")
                        quoted = str(rec.get("quoted") or "")
                        links = (_behavior.extract_mr_links(content)
                                 or _behavior.extract_mr_links(quoted))
                        if not links:
                            continue
                        out.append({"group_id": g, "msgId": mid,
                                    "sender": sender, "text": content,
                                    "links": links})
            except OSError:
                return []
            return out

        def _parse_history(g: str) -> list:
            """数据源②：网关历史消息（serverSendTime 窗口内 + content 含链接）。"""
            out = []
            for it in (_query_group_history(g) or []):
                if not isinstance(it, dict):
                    continue
                raw_ts = (it.get("serverSendTime") or it.get("sendTime")
                          or it.get("timestamp") or it.get("ts") or 0)
                try:
                    ts = float(raw_ts)
                except (TypeError, ValueError):
                    ts = 0.0
                if ts > 1e11:  # epoch ms → 秒
                    ts /= 1000.0
                if ts and ts < start_ts:
                    continue
                sender = str(it.get("sender") or it.get("senderAccount")
                             or it.get("from") or "")
                if SELF_SENDER and sender.strip().lower() == \
                        SELF_SENDER.strip().lower():
                    continue
                mid = str(it.get("msgId") or it.get("messageId")
                          or it.get("id") or "")
                if not mid:
                    continue
                content = str(it.get("content") or "")
                links = _behavior.extract_mr_links(content)
                if not links:
                    continue
                out.append({"group_id": g, "msgId": mid,
                            "sender": sender, "text": content,
                            "links": links})
            return out

        try:
            await asyncio.sleep(30)  # 等待状态就绪，不阻塞消息泵
            minutes = int(_live("mr_replay_scan_minutes", 10))
            max_n = int(_live("mr_replay_max_per_scan", 3))
            start_dt = datetime.now() - timedelta(minutes=max(1, minutes))
            start_ts = start_dt.timestamp()
            replay = STATE.setdefault("mr_replay", {})
            done_set = {str(x) for x in (replay.get("done_msg_ids") or [])}
            loop = asyncio.get_event_loop()

            # 扫描群范围：mr_resume_scan_groups 优先，空=全部 mr_review 群
            configured = [str(g) for g in
                          (_live("mr_resume_scan_groups", ()) or ())]
            if configured:
                groups = configured
            else:
                groups = [str(g) for g in (_live("group_ids", ()) or ())
                          if _group_behavior(str(g)) == "mr_review"]
                if not groups:
                    groups = [g for g in (_group_behaviors() or {})
                              if _group_behavior(g) == "mr_review"]

            # 数据源①：本地 chat.jsonl（按 msgId 去重）
            candidates, seen_ids = [], set()
            for g in groups:
                for c in await loop.run_in_executor(None, _scan_local, g):
                    if c["msgId"] in seen_ids:
                        continue
                    seen_ids.add(c["msgId"])
                    candidates.append(c)

            # 数据源②：可选网关历史消息（覆盖未到达的消息）
            if bool(_live("mr_resume_scan_history", False)):
                for g in groups:
                    for c in await loop.run_in_executor(None, _parse_history, g):
                        if c["msgId"] in seen_ids:
                            continue
                        seen_ids.add(c["msgId"])
                        candidates.append(c)

            hit = skipped = started = resumed = 0
            resume_added = False
            pending_list = self._resume_pending
            existing_resume = {str(e.get("key") or "") for e in pending_list}
            for c in candidates:
                if c["msgId"] in done_set:
                    continue
                for (mr_url, repo, mr_id) in c["links"]:
                    key = f"{repo}#{mr_id}"
                    entry = (STATE.get("mr_reviews") or {}).get(key)
                    pending = ((STATE.get("mr_output_pending") or {})
                               .get(key) or {}).get("steps")
                    action = _classify_resume_scan(entry, pending)
                    if action == "skip":
                        skipped += 1
                        continue
                    hit += 1
                    if action == "resume":
                        # 交三十四章恢复：复制 state 条目进 _resume_pending（若不在）
                        if key not in existing_resume:
                            pending_list.append(dict(entry) | {"key": key})
                            existing_resume.add(key)
                            resume_added = True
                        done_set.add(c["msgId"])
                        resumed += 1
                        continue
                    # action == "review"：补检（entry 存在=重检，否则首检）
                    if started >= max_n:
                        print(f"[{now()}] [补检] 超过单轮上限 {max_n}，"
                              f"待下次/人工: mr={key} msgId={c['msgId']}")
                        continue
                    try:
                        tpl = BEHAVIOR_FORMATS.get(
                            "mr_replay_scan_ack",
                            "🤖【{{bot}}】检测到未处理的检视请求，已自动补检：{{mr_url}}")
                        await self.send_reply_with_quote(
                            c["group_id"], c["msgId"],
                            _render_tpl(tpl, {"bot": _bot_display_name(),
                                              "mr_url": mr_url}))
                    except Exception as e:
                        print(f"[{now()}] [补检] 回执失败 mr={key}: "
                              f"{type(e).__name__}: {e}")
                    await self._start_mr_review(
                        c["sender"], c["group_id"], mr_url, repo, mr_id,
                        c["msgId"], c["text"],
                        force_recheck=bool(entry), send_emoji=False)
                    done_set.add(c["msgId"])
                    started += 1
            if resume_added:
                # 单条/多条统一触发一次三十四章恢复流程
                asyncio.create_task(self._resume_interrupted())
            def _save_replay(root):
                root = root if isinstance(root, dict) else {}
                root["done_msg_ids"] = list(done_set)[-100:]
                return root
            _state.update("mr_replay", _save_replay)
            print(f"[{now()}] [补检] 启动扫描 范围={minutes}分钟 "
                  f"群={len(groups)} 候选={len(candidates)} 命中={hit} "
                  f"跳过={skipped} 恢复={resumed} 补检={started}"
                  + ("（含网关历史）"
                     if bool(_live("mr_resume_scan_history", False)) else ""))
        except Exception as e:
            print(f"[{now()}] [补检] 启动扫描异常: {type(e).__name__}: {e}")

    async def _handle_mr_link(self, sender: str, group_id: str, text: str,
                              msg_id: str, quoted: str = "",
                              mentioned: bool = False) -> bool:
        """mr_review 模式：识别 MR 链接并触发检视。返回 True 表示消息已被消费。

        链接正则白名单（域+merge_requests/数字）；触发白名单为空=全员；
        进行中/窗口内静默跳过；并发满回排队提示。
        十八章八点五：消息无链接但含重检意图词时，按「引用消息 → 发送者账号
        的未闭环 MR」定位目标（作者修复后常不重贴链接）。
        """
        links = _behavior.extract_mr_links(text)
        force_recheck = False
        if not links:
            # 八点五：无链接动线（仅重检意图词触发；无意图词交回 @ 判定/答疑）
            if not _behavior.has_recheck_intent(text):
                return False
            # 无链接的重检必须 @bot（防群内闲聊"改好了"误触发）；带链接的免 @
            if not mentioned:
                return False
            # ① 引用消息优先：引用内容里的**全部** MR 链接
            # （实盘 bug：许宏程引用自己含 2 个 MR 的消息说"复检一下"，
            #   旧实现只取第一条 → 第二个 MR 被漏掉）
            q_links = _behavior.extract_mr_links(quoted or "")
            if q_links:
                links = q_links
                force_recheck = True
                print(f"[{now()}] [MR检视] 重检定位(引用消息): "
                      f"{len(q_links)} 个 MR -> "
                      + ",".join(f"{r}#{m}" for _u, r, m in q_links))
            else:
                # ② 按发送者账号找未闭环 MR（status=done 且结论为叉）
                targets = _behavior.find_open_review_targets(self._mr_state(), sender)
                if len(targets) == 1:
                    k0 = targets[0][0]
                    r0, id0 = k0.rsplit("#", 1)
                    links = [(f"https://codehub-g.huawei.com/{r0}/merge_requests/{id0}",
                              r0, id0)]
                    force_recheck = True
                    print(f"[{now()}] [MR检视] 重检定位(发送者未闭环): mr={k0} sender={sender}")
                elif not targets:
                    await self.send_reply_with_quote(
                        group_id, msg_id,
                        "🤖【" + _bot_display_name() + "】未找到你触发过、结论为叉的 MR——"
                        "请贴 MR 链接（如：修复了，再检一下 <链接>）。")
                    return True
                else:
                    listing = "、".join(k for k, _ in targets[:5])
                    await self.send_reply_with_quote(
                        group_id, msg_id,
                        f"🤖【{_bot_display_name()}】找到多个未闭环 MR：{listing}——"
                        "请贴明链接或指明 MR 编号。")
                    return True
        allowed = [str(a).lower() for a in (_live("mr_review_trigger_accounts", ()) or ())]
        if allowed and sender.lower() not in allowed:
            print(f"[{now()}] [MR检视] 触发人不在白名单，忽略: sender={sender}")
            return False  # 交回 @bot 判定（若同时 @ 了仍可答疑）

        # 多链接支持：一条消息可含多个 MR（实盘：许宏程一条消息贴了 2 个），
        # 逐条独立判定与启动；「收到」表情只对原消息回一次。
        if len(links) > 1:
            print(f"[{now()}] [MR检视] 多链接消息: {len(links)} 个 MR，逐条处理")
        consumed = False
        emoji_done = False
        for mr_url, repo, mr_id in links:
            res = await self._start_mr_review(
                sender, group_id, mr_url, repo, mr_id, msg_id, text,
                force_recheck=force_recheck, send_emoji=not emoji_done)
            emoji_done = emoji_done or bool(res.get("emoji"))
            consumed = consumed or bool(res.get("consumed"))
        return consumed

    async def _start_mr_review(self, sender: str, group_id: str, mr_url: str,
                               repo: str, mr_id: str, msg_id: str, text: str,
                               force_recheck: bool = False,
                               send_emoji: bool = True) -> dict:
        """单个 MR 的受理判定与启动（多链接复用）。

        返回 {"consumed": bool, "emoji": bool}——consumed=消息已被本 MR 消费
        （跳过/提示也算），emoji=已对原消息回过「收到」表情。
        """
        res = {"consumed": False, "emoji": False}
        key = f"{repo}#{mr_id}"
        # 预检读权限：403 直接提示，不启动完整检视（避免 agent 白跑 20 分钟）
        loop = asyncio.get_event_loop()
        access = await loop.run_in_executor(
            None, self._check_mr_access, repo, mr_id)
        if access == "403":
            tpl = BEHAVIOR_FORMATS.get(
                "mr_review_no_permission",
                "🔒 无权限访问该 MR（403）：{{mr_url}}\n请联系管理员为 bot 开通该仓库读权限后再试。")
            await self.send_reply_with_quote(
                group_id, msg_id, _render_tpl(tpl, {"mr_url": mr_url}))
            res["consumed"] = True
            return res
        reason = self._mr_skip_reason(key)
        # 十八章：意图词豁免——"窗口内已检视"时携带重检意图词则强制重检；
        # "进行中"互斥不受意图词影响（同 MR 不可并行）；八点五定位的强制重检
        # 即使已过窗口也按重检处理。
        if reason == "进行中":
            print(f"[{now()}] [MR检视] 跳过(进行中): mr={key} sender={sender}")
            res["consumed"] = True
            return res
        is_recheck = force_recheck or (reason == "窗口内已检视"
                                       and _behavior.has_recheck_intent(text))
        if reason and not is_recheck:
            print(f"[{now()}] [MR检视] 跳过({reason}): mr={key} sender={sender}")
            res["consumed"] = True
            return res
        if is_recheck:
            print(f"[{now()}] [MR检视] 重检请求: mr={key} sender={sender}")

        # 同 repo 互斥（K6）：同 repo 的多个 MR 共享 clone 工作目录，
        # 并行会互相 checkout 串改（检视到错误代码）——同 repo 同时只跑 1 个。
        if bool(_live("mr_queue_enabled", True)) and self._mr_repo_busy(repo):
            print(f"[{now()}] [MR检视] 同repo进行中，入队: mr={key} repo={repo}")
            return await self._enqueue_mr(sender, group_id, mr_url, repo, mr_id,
                                          msg_id, text, force_recheck, "同repo")
        if not bool(_live("mr_queue_enabled", True)) and self._mr_repo_busy(repo):
            print(f"[{now()}] [MR检视] 跳过(同repo进行中): mr={key} repo={repo}")
            tpl = BEHAVIOR_FORMATS.get(
                "mr_review_repo_busy",
                "🤖【{{bot}}】该仓库已有 MR 检视进行中，本条暂不受理，请稍后重贴链接。")
            await self.send_reply_with_quote(
                group_id, msg_id, _render_tpl(tpl, {"bot": _bot_display_name()}))
            res["consumed"] = True
            return res

        max_conc = int(_live("mr_review_max_concurrent", 1))
        # 多链接场景下 task 尚未启动（_mr_running 未 +1），按 pending/running 即时计数
        running = sum(1 for v in self._mr_tasks.values()
                      if v.get("status") in ("pending", "running"))
        if running >= max_conc:
            if bool(_live("mr_queue_enabled", True)):
                print(f"[{now()}] [MR检视] 并发已满({running}/{max_conc})，入队: mr={key}")
                return await self._enqueue_mr(sender, group_id, mr_url, repo, mr_id,
                                              msg_id, text, force_recheck, "并发满")
            print(f"[{now()}] [MR检视] 并发已满({running}/{max_conc})，排队提示: mr={key}")
            tpl = BEHAVIOR_FORMATS.get(
                "mr_review_queue",
                "🤖【{{bot}}】已有 MR 检视进行中（当前 {{running}} 个），本条暂不受理，请稍后重贴链接。")
            await self.send_reply_with_quote(
                group_id, msg_id,
                _render_tpl(tpl, {"bot": _bot_display_name(), "running": running}))
            res["consumed"] = True
            return res

        depth = str(_live("mr_review_depth", "full") or "full")
        depth = depth if depth in ("full", "quick") else "full"
        receiver_id = group_id if group_id and group_id != "0" else sender
        # 十八章：重检序号与历史结论（首检 recheck_seq=0，重检在既有值上 +1）
        recheck_seq = int((self._mr_entry(key) or {}).get("recheck_seq") or 0)
        task = _behavior.MRReviewTask(
            mr_url=mr_url, repo=repo, mr_id=mr_id, trigger_by=sender,
            group_id=group_id or sender, msg_id=msg_id,
            receiver_id=receiver_id, depth=depth,
            is_recheck=is_recheck,
            recheck_seq=recheck_seq + (1 if is_recheck else 0),
            history_summary=(
                _behavior.build_history_summary(
                    _behavior.product_coordinator_path(repo, mr_id).parent
                    / _behavior.HISTORY_RISKS_FILENAME)
                if is_recheck else ""))

        print(f"[{now()}] [MR检视] 命中 mr={key} depth={depth} trigger={sender}"
              + (f" recheck_seq={task.recheck_seq}" if is_recheck else ""))
        # 受理回执（多链接时只对原消息回一次）
        if send_emoji:
            await self.send_emoji_reply(receiver_id, msg_id)
            res["emoji"] = True
        # 记录 repo 供同 repo 互斥判定（status 落 pending 即占位）
        self._mr_tasks[key] = {"status": "pending", "started_ts": time.time(),
                               "repo": repo}
        asyncio.create_task(self._run_mr_review(task))
        res["consumed"] = True
        return res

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
        # 三十四章：running 状态同步落盘——否则重启孤儿清理扫不到运行中的检视
        # （2026-11-20 MR 1400：重启杀掉 agent 后 state 连痕迹都没有）
        def _mark_running(root):
            root = root if isinstance(root, dict) else {}
            root[key] = {**(root.get(key) or {}),
                         "status": "running", "started_at": now(),
                         "pid": os.getpid(),
                         "trigger_by": task.trigger_by,
                         "group_id": task.group_id,
                         "msg_id": task.msg_id,
                         "receiver_id": task.receiver_id,
                         "mr_url": task.mr_url,
                         "depth": task.depth,
                         "is_recheck": task.is_recheck,
                         "recheck_seq": task.recheck_seq}
            return root
        try:
            _state.update("mr_reviews", _mark_running)
        except Exception as e:
            print(f"[{now()}] [MR检视] running 状态落盘失败: {e}")
        risk = ""
        err = ""
        resolve_result = None
        open_issues = []
        _mr_author = ""
        _judge_failed = False
        _reply_resolve = None
        try:
            loop = asyncio.get_event_loop()
            timeout = int(_live("mr_review_timeout_sec", 1800))
            chat_key = f"mr_review:{key}"
            # 速度优化 P1：预置上下文路径与预算参数注入 prompt
            _coord = _behavior.product_coordinator_path(task.repo, task.mr_id)
            # 二十一章：重检前拉取 MR 上未关闭的行级 issue（bot 自己提的），注入 prompt
            if task.is_recheck:
                open_issues = await loop.run_in_executor(
                    self._mr_executor, self._fetch_open_issues, task.repo, task.mr_id)
                # 二十七章：先由独立 LLM 判定 MR 作者回复语义，NON_ISSUE 直接关闭；
                # 关闭后的意见不再进入 agent 的历史判定/风险清单/新意见比对。
                if open_issues:
                    _mr_author = await loop.run_in_executor(
                        self._mr_executor, self._fetch_mr_author,
                        task.repo, task.mr_id)
                    if _mr_author:
                        _verdicts, _judge_ok = await loop.run_in_executor(
                            self._mr_executor, self._judge_replies_llm,
                            task.repo, task.mr_id, task.mr_url,
                            open_issues, _mr_author)
                        _judge_failed = not _judge_ok
                        # 三十一章（复检）：high/medium_func 案例归档（含作者回复）
                        try:
                            await loop.run_in_executor(
                                self._mr_executor, self._archive_bad_smell_cases,
                                task.repo, task.mr_id, open_issues, _mr_author)
                        except Exception as e:
                            print(f"[{now()}] [知识库] 坏味道归档异常: "
                                  f"{type(e).__name__}: {e}")
                        if _verdicts:
                            _reply_resolve = await loop.run_in_executor(
                                self._mr_executor, self._apply_reply_verdicts,
                                task.repo, task.mr_id, _verdicts,
                                open_issues, _mr_author)
                            _closed_ids = {
                                str(d).lower()
                                for d, _loc in (_reply_resolve.get("resolved") or [])}
                            if _closed_ids:
                                open_issues = [
                                    it for it in open_issues
                                    if str(it.get("id") or "").lower()
                                    not in _closed_ids]
                # 二十六章：已关闭位置的风险不进「历史结论摘要」——否则 agent
                # 会按代码证据把它们再判成"未解决"（作者已确认非问题的也会被翻出来）
                try:
                    _risks = _coord.parent / _behavior.HISTORY_RISKS_FILENAME
                    if _risks.exists():
                        _closed_pos = await loop.run_in_executor(
                            self._mr_executor, self._fetch_closed_issue_positions,
                            task.repo, task.mr_id)
                        if _closed_pos:
                            _hist = await loop.run_in_executor(
                                self._mr_executor, self._build_filtered_history,
                                task.repo, _risks, _closed_pos)
                            if _hist is not None:
                                task.history_summary = _hist
                                print(f"[{now()}] [MR检视] 历史摘要已过滤已关闭位置 "
                                      f"mr={key}")
                except Exception as e:
                    print(f"[{now()}] [MR检视] 历史摘要过滤失败: "
                          f"{type(e).__name__}: {e}")
            _vars = {
                "mr_url": task.mr_url,
                "coordinator_path": str(_coord),
                "context_path": str(_coord.parent / "review-context.md"),
                "context_max_lines": int(_live("mr_review_context_max_lines", 500)),
                "tool_budget": int(_live("mr_review_tool_budget", 40)),
                # 十八章：重检参数（首检 history 为空、recheck_seq=0）
                "recheck_seq": task.recheck_seq,
                "history_summary": task.history_summary,
                # 二十一章：未关闭意见清单（首检为空串）
                "open_issues": _behavior.format_open_issues(open_issues),
            }
            if task.is_recheck and task.depth == "quick":
                # 重检 + quick：quick prompt 携带历史验证段，预算 3
                prompt = PROMPTS.get("mr-review-quick", dict(_vars, tool_budget=3))
                reply = await loop.run_in_executor(
                    self._mr_executor, ask_agent, prompt, chat_key, timeout, "chat")
                risk = _behavior.parse_quick_result(reply)
            elif task.is_recheck:
                # 重检 + full：recheck prompt（逐条验证历史发现 + 检查新提交）
                prompt = PROMPTS.get("mr-review-recheck", _vars)
                reply = await loop.run_in_executor(
                    self._mr_executor, ask_agent, prompt, chat_key, timeout, "chat")
                risk = _behavior.parse_quick_result(reply)
                if not risk:
                    risk = _behavior.read_product_risk(
                        _behavior.product_coordinator_path(task.repo, task.mr_id))
                if not risk and not reply:
                    err = "agent 无输出（超时或后端不可用）"
                # 二十一章：按 ISSUE 判定自动关闭已解决/不成立的意见
                if (bool(_live("mr_auto_resolve_issues", True)) and open_issues
                        and reply):
                    resolve_result = await loop.run_in_executor(
                        self._mr_executor, self._auto_resolve_issues,
                        task.repo, task.mr_id, reply, open_issues,
                        (_judge_failed and bool(_mr_author)), _mr_author)
            # 二十七/三十章：把「依据作者回复关闭/保留」的结果并入统一回执
                if _reply_resolve:
                    if resolve_result is None:
                        resolve_result = {"resolved": [], "kept": 0,
                                          "failed": 0, "parsed": 0}
                    resolve_result["resolved"] = (
                        list(_reply_resolve.get("resolved") or [])
                        + list(resolve_result.get("resolved") or []))
                    resolve_result["failed"] = (
                        int(resolve_result.get("failed") or 0)
                        + int(_reply_resolve.get("failed") or 0))
                    resolve_result["protected"] = (
                        list(_reply_resolve.get("protected") or [])
                        + list(resolve_result.get("protected") or []))
            elif task.depth == "quick":
                prompt = PROMPTS.get("mr-review-quick", dict(_vars, tool_budget=3))
                reply = await loop.run_in_executor(
                    self._mr_executor, ask_agent, prompt, chat_key, timeout, "chat")
                # 结论以回复的 RISK:<level> 为主（可携带 medium_func 细分）
                risk = _behavior.parse_quick_result(reply)
            else:
                prompt = PROMPTS.get("mr-review", _vars)
                reply = await loop.run_in_executor(
                    self._mr_executor, ask_agent, prompt, chat_key, timeout, "chat")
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

        # 二十一章/三十章：把自动关闭/保留结果写入 coordinator
        if resolve_result and (resolve_result.get("resolved")
                               or resolve_result.get("protected")):
            try:
                _cp = _behavior.product_coordinator_path(task.repo, task.mr_id)
                _cd = json.loads(_cp.read_text(encoding="utf-8"))
                _cd["auto_resolved"] = [
                    {"id": did, "location": loc}
                    for did, loc in resolve_result.get("resolved") or []]
                if resolve_result.get("protected"):
                    _cd["protected_issues"] = [
                        {"id": did, "location": loc, "risk_level": lv,
                         "evidence": str(ev or "")[:200]}
                        for did, loc, lv, ev in resolve_result["protected"]]
                _cp.write_text(json.dumps(_cd, ensure_ascii=False, indent=2),
                               encoding="utf-8")
            except Exception as e:
                print(f"[{now()}] [自动关闭] 写 coordinator 失败: {type(e).__name__}: {e}")

        # 两阶段提交阶段 2：统一执行产出（Note/Discussion/通知）。
        # 结论无效（risk 空）时不产出——避免对失败检视误写 MR 意见。
        ok = bool(risk)
        output = {"note": False, "discussion": False, "notify": False}
        _coord = _behavior.product_coordinator_path(task.repo, task.mr_id)
        if ok:
            # 二十四章修复：本轮结论回写 coordinator.risk_level——重检时 agent
            # 不执行 Stage 3（不写报告），coordinator 里可能是空/首检旧值，
            # 导致 Note/WeLink 通知显示 unknown。
            try:
                _cd = json.loads(_coord.read_text(encoding="utf-8"))
                _cd["risk_level"] = risk
                _coord.write_text(json.dumps(_cd, ensure_ascii=False, indent=2),
                                  encoding="utf-8")
            except Exception as e:
                print(f"[{now()}] [MR检视] 回写 coordinator risk 失败: "
                      f"{type(e).__name__}: {e}")
            try:
                output = await self._execute_mr_output(task, _coord)
            except Exception as e:
                print(f"[{now()}] [MR检视] 产出执行异常: {type(e).__name__}: {e}")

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
            if output.get("merged_skip"):
                # 检视期间 MR 已被人工合并：告知群内意见未能写入 MR 评论区
                text += "\n（⚠️ 该 MR 已被合入，检视意见未能写入 MR 评论区）"
            if resolve_result and resolve_result.get("resolved"):
                _locs = "、".join(loc for _did, loc in resolve_result["resolved"][:5])
                text += (f"\n（已自动关闭 {len(resolve_result['resolved'])} "
                         f"条已解决意见：{_locs}）")
            if resolve_result and resolve_result.get("protected"):
                text += (f"\n（保留 {len(resolve_result['protected'])} 条高风险意见："
                         "作者回复非问题，需代码证据/committer 手动关闭）")
            if output.get("dup_closed"):
                text += (f"\n（已关闭 {output['dup_closed']} 条重复位置的意见"
                         "——初检已确认过）")
            if not ok and ("403" in (err or "")
                           or "unauthorized" in (err or "").lower()):
                text += "\n（🔒 疑似无权限访问该 MR（403），请联系管理员开通读权限）"
            if output.get("partial"):
                text += (f"\n（⚠️ 部分产出失败：{'、'.join(output['partial'])}"
                         "——下次重检会自动重做）")
            # 引用被检视的那条 MR 消息回复（msgId 缺失时自动退化为普通消息）
            await self.send_reply_with_quote(task.receiver_id, task.msg_id, text)

        task.status = "done" if ok else "fail"
        task.risk_level = risk
        task.emoji_sent = emoji_name
        task.finished_at = now()
        self._mr_tasks[key] = {**self._mr_tasks.get(key, {}),
                               **task.to_state(), "finished_ts": time.time()}
        def _mark_finished(root):
            root = root if isinstance(root, dict) else {}
            # 保留产出阶段写入的字段（如二十二的 recheck_note_ids）
            root[key] = {**(root.get(key) or {}), **task.to_state(),
                         "finished_ts": time.time()}
            return root
        try:
            _state.update("mr_reviews", _mark_finished)
        except Exception as e:
            print(f"[{now()}] [MR检视] 状态落盘失败: {e}")
        print(f"[{now()}] [MR检视] 完成 mr={key} risk={risk or '未知'} "
              f"emoji={emoji_name} status={task.status}"
              + (f" err={err[:120]}" if err else ""))
        # 二十三章：任务结束 → 尝试调度排队中的检视
        try:
            await self._drain_mr_queue()
        except Exception as e:
            print(f"[{now()}] [MR队列] 调度异常: {type(e).__name__}: {e}")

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

        # 记录群聊（引用回复时连同引用原文一起落盘）
        log_msg(sender, text, msg_id, chat_key, parsed.get("quoted_content", ""))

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
                # 二十章：管理员补检命令（须在链接分支之前——避免"补检 <工号>"
                # 被无链接重检动线按发送者自己定位）
                if await self._handle_mr_replay_cmd(
                        sender, group_id, text, msg_id,
                        parsed.get("quoted_content", "")):
                    return
                # 十八章八点五：传引用消息内容（无链接重检动线的定位依据之一）
                if await self._handle_mr_link(sender, group_id, text, msg_id,
                                              parsed.get("quoted_content", ""),
                                              is_mentioned(text)):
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

        # 二十九章补充：私聊管理员「补跑/补检/重检/复检/检视 <MR编号>」
        # 走正式补检/重检流程（state/私信/群回执/表情齐全），不落答疑。
        if is_private and sender.lower() == _admin_acct().lower():
            if await self._handle_mr_replay_cmd(
                    sender, "", text, msg_id,
                    parsed.get("quoted_content", ""), reply_to=sender):
                return

        # 十九章：MR 检视进度汇总查询（仅 MR 专用群 + 白名单用户）
        if (not is_private and group_id and _group_behavior(group_id) == "mr_review"
                and await self._handle_mr_progress(sender, group_id, text, msg_id)):
            return
        # 三十七章：私聊管理员也支持进度查询（聚合其有权限的 MR 群；
        # 预筛不命中直接返回 False，不会误吞普通答疑）
        if (is_private
                and sender.lower() in self._mr_progress_allowed("")
                and await self._handle_mr_progress(sender, "", text, msg_id)):
            return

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
                        f"请稍后重试；若持续出现，请把这条错误发给管理员 {_admin_acct()}。", target)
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
                # 二十章：启动补偿扫描（配置默认关闭；延迟执行不阻塞消息泵）
                if bool(_live("mr_replay_on_startup", False)):
                    asyncio.create_task(self._replay_scan_on_startup())
                # 二十三章：重启恢复——延迟 10s 继续调度排队中的检视
                if self._mr_queue:
                    asyncio.create_task(self._resume_mr_queue())
                # 三十四章：重启中断检视恢复（产出续跑/重排队 + 双通道通知）
                if self._resume_pending:
                    asyncio.create_task(self._resume_interrupted())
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
                # 三十二章：ping_timeout 10→60——检视 agent 高负载期间同机网关
                # pong 延迟可超 10s，导致误判断连；断连窗口内的群消息永久丢失
                # （实盘 2026-11-20 17:13：MR 175 检视请求恰好落在 5s 断连窗口）
                async with websockets.connect(WS_URL, ping_interval=20,
                                              ping_timeout=60) as ws:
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
        sender = str(data.get("sender") or _admin_acct()).strip()
        admins = {str(x).strip().lower()
                  for x in ([_admin_acct()]
                            + list(_live("mr_progress_allowed", ()) or []))
                  if str(x).strip()}
        if sender.lower() not in admins:
            print(f"[{now()}] [注入] 非管理员被拒: {sender!r}")
            return web.json_response({"ok": False, "error": "forbidden"},
                                     status=403)
        global _REVIEW_INJECT_WINDOW
        with STATE_LOCK:
            allowed, _REVIEW_INJECT_WINDOW = _review_inject_allow(
                time.time(), _REVIEW_INJECT_WINDOW,
                int(_live("mr_review_inject_max_per_min", 5)))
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


async def start_callback_server(bot: "WSBot"):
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

    # 三十五章：启动前清理残留网关实例（同名进程且非 4080 端口 owner）
    _stale_killed = _cleanup_stale_gateways()
    print(f"[{now()}] 残留网关清理: {_stale_killed} 个")

    # 启动 WeLinkBot.exe
    bot_proc = start_welinkbot()

    # CodeAgent 调用层：SDK（常驻 serve）优先，不可用时回落 -p。
    # 必须在调度器与 WS 之前就绪，避免首条消息打进未初始化的 backend。
    global AGENT
    AGENT = agent_client.build_agent(
        CFG, runner=run_cmd, cleaner=extract_final_reply,
        session_store=SESSION_STORE, secrets=SECRETS)
    # T14：AGENT 句柄注册进 RuntimeContext（业务域经 context 取用）
    RUNTIME.register_agent(AGENT)

    # 启动 WS 客户端
    bot = WSBot()
    # T14：bot 发送句柄（send_group_message / send_reply_with_quote /
    # send_emoji_reply）注册进 RuntimeContext
    RUNTIME.register_sender(bot)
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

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
from eabot import behavior as _behavior  # T13：编排收敛（步序⑥）——纯函数/数据类，调用点经参数显式传依赖
from eabot import state as _state  # T17：STATE 受控访问（DD-003/DD-101）
from eabot.runtime import RuntimeContext  # T14：依赖注入容器（DD-002）
from eabot import logsink as _logsink  # noqa: E402  T16-E1：日志/红线/完整性/回复格式域（DD-002）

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


def _split_message(text: str, limit: int | None = None) -> list[str]:
    """按行切分超长消息（T16 迁移：实现在 eabot/messaging.py，行为不变；
    limit=None 时用装配注入的 SEND_CHUNK_CHARS，与旧默认值等值）。"""
    return _messaging.split_message(text, limit=limit)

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

# WeITSM 多模块清单扫描（T16 迁移：实现在 eabot/modules.py，行为/日志文案不变）：
# 模块映射 + 子仓扫描清单 + 定期重扫。WEITSM_MODULE_REPOS 为共享 dict（原地更新，
# 外部引用不失效）；WEITSM_MODULES_DESC 经 _sync_modules_desc 同步到本模块全局
# （兼容 earobot.WEITSM_MODULES_DESC 既有读取点）。
from eabot import modules as _modules  # noqa: E402  T16（DD-002）

WEITSM_MODULES = _modules.WEITSM_MODULES
WEITSM_MODULE_REPOS = _modules.WEITSM_MODULE_REPOS
# 模块扫描周期（秒）；子仓增删最迟一个周期后生效（阶段三 3.6 外置）
MODULE_SCAN_INTERVAL = int(CFG.get("module_scan_interval_sec", 300))
_modules.init(source_repo=SOURCE_REPO, scan_interval=MODULE_SCAN_INTERVAL)

WEITSM_MODULES_DESC = _modules.WEITSM_MODULES_DESC


def _sync_modules_desc() -> None:
    """把扫描结果同步到本模块全局（兼容 earobot.WEITSM_MODULES_DESC 读取点）。"""
    global WEITSM_MODULES_DESC
    WEITSM_MODULES_DESC = _modules.WEITSM_MODULES_DESC


def scan_weitsm_modules() -> bool:
    """（T16 迁移：实现在 eabot/modules.py，行为不变。）"""
    changed = _modules.scan_weitsm_modules()
    _sync_modules_desc()
    return changed


def start_module_scanner():
    """（T16 迁移：实现在 eabot/modules.py，行为不变。）"""
    _modules.start_module_scanner()
    _sync_modules_desc()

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

# 信息红线（T16-E1 迁移：实现在 eabot/logsink.py，行为不变；内部白名单
# 走热加载快照，依赖经下方 _logsink.init 注入——闭包调用时读 earobot._live）
info_redline = _logsink.info_redline

# 业务文件完整性监控（只告警，不阻断）：bot 自己写文件前会刷新基线，
# 若检测到 mtime 与基线不符说明有外部写入（多半是 AI 越权改的）。
# （T16-E1 迁移：实现在 eabot/logsink.py，行为/日志文案不变。）
biz_refresh_baseline = _logsink.biz_refresh_baseline
biz_check_integrity = _logsink.biz_check_integrity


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


# （T16-E4 迁移：StateSessionStore 实现在 eabot/state.py，读模块受控持有的
# STATE/STATE_LOCK——earobot.STATE 与 eabot.state.STATE 为同一 dict 对象）
from eabot.state import StateSessionStore  # noqa: E402  T16-E4（DD-003）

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
# 日志 / 值班人 / 回复格式（T16-E1 迁移：实现在 eabot/logsink.py，
# 行为/日志文案不变；依赖经下方 _logsink.init 注入，live 闭包调用时读
# earobot._live——mock.patch(earobot._live) 语义不变）
# ══════════════════════════════════════════════════════════

now = _logsink.now
log_msg = _logsink.log_msg
log_qa = _logsink.log_qa
_append_jsonl = _logsink._append_jsonl
get_oncall_name = _logsink.get_oncall_name
format_group_reply = _logsink.format_group_reply


# ══════════════════════════════════════════════════════════
# 知识库
# ══════════════════════════════════════════════════════════

from eabot.mr_review import faq as _mr_faq  # noqa: E402  T11（DD-004）

def load_all_kb() -> str:
    """（T11 迁移：实现在 eabot/mr_review/faq.py，读语义不变。）"""
    return _mr_faq.load_all_kb()

def write_kb(question: str, answer: str, sender: str = "") -> None:
    """自动问答入库：先写入 FAQ_pending.md（待确认队列），不直接改 FAQ.md。

    每天午夜由定时任务把 pending 里的有效条目合并进 FAQ.md（见 merge_pending_to_faq）。
    （T11 迁移：实现在 eabot/mr_review/faq.py，行为不变。）
    """
    _mr_faq.write_kb(question, answer, sender=sender)


def parse_pending_entries(text: str) -> list[dict]:
    """解析 FAQ_pending.md，返回 [{question, answer, meta}] 列表。

    （T16 迁移：实现在 eabot/mr_review/faq.py，行为不变。）
    """
    return _mr_faq.parse_pending_entries(text)


FAQ_SECTION_TITLES = _mr_faq.FAQ_SECTION_TITLES


def _next_faq_qnum(text: str) -> int:
    """（T16 迁移：实现在 eabot/mr_review/faq.py，行为不变。）"""
    return _mr_faq._next_faq_qnum(text)


def _insert_faq_entry(section: int, question: str, answer: str) -> int:
    """（T16 迁移：实现在 eabot/mr_review/faq.py，行为不变。）"""
    return _mr_faq._insert_faq_entry(section, question, answer)


def merge_pending_to_faq(bot=None, main_loop=None) -> str:
    """把 FAQ_pending.md 中值得保留的条目合并进 FAQ.md。

    main_loop：主事件循环。本函数通常在线程池里跑（没有事件循环），
    发报告必须用 run_coroutine_threadsafe 投递到该循环。

    流程：读 pending + 现有 FAQ → 调 codeagent 判定每条（重复/噪声/有价值）→
    codeagent 输出 JSON 建议清单 → bot 程序按清单写入 FAQ.md 并清空 pending。
    文件写入始终由 bot 代码控制，避免 LLM 直接改知识库。
    （T11 迁移：实现在 eabot/mr_review/faq.py，行为不变。）
    """
    return _mr_faq.merge_pending_to_faq(bot=bot, main_loop=main_loop)


# ══════════════════════════════════════════════════════════
# FAQ 审核队列（夜间合并 → 人工批复 → 写入 FAQ.md）
# （T16 迁移：实现在 eabot/mr_review/faq.py，行为不变；此处为兼容委托）
# ══════════════════════════════════════════════════════════

def _load_review_queue() -> list[dict]:
    """读取待审核队列。文件不存在或损坏时返回空列表。"""
    return _mr_faq._load_review_queue()


def _save_review_queue(queue: list[dict]) -> None:
    _mr_faq._save_review_queue(queue)


def _format_review_request(new_items: list[dict], total: int) -> str:
    """生成发给管理员的审核请求，完整条目内容一并附上。"""
    return _mr_faq._format_review_request(new_items, total)


def _parse_review_reply(text: str, queue: list[dict]) -> tuple[list[int] | None, str]:
    """解析管理员的批复，返回 (要保留的编号列表 | None 表示全部, 错误说明)。"""
    return _mr_faq._parse_review_reply(text, queue)


def apply_review_reply(text: str) -> str:
    """按管理员批复把队列条目写入 FAQ.md，并清空已处理条目。"""
    return _mr_faq.apply_review_reply(text)


# ══════════════════════════════════════════════════════════
# 调度动作/监听动作（T16-E2 迁移：实现在 eabot/scheduler_tasks.py，
# 行为/日志文案不变；依赖经下方 init 注入——live/info_redline/ask_agent/
# state/query 为闭包，调用时读 earobot 当前值，mock.patch 语义不变）
# ══════════════════════════════════════════════════════════

from eabot import scheduler_tasks as _scheduler_tasks  # noqa: E402  T16-E2（DD-002）

schedule_daily_merge = _scheduler_tasks.schedule_daily_merge
action_faq_merge = _scheduler_tasks.action_faq_merge
action_mr_owner_digest = _scheduler_tasks.action_mr_owner_digest
action_agent = _scheduler_tasks.action_agent
SCHEDULED_ACTIONS = _scheduler_tasks.SCHEDULED_ACTIONS
_watch_key = _scheduler_tasks._watch_key
run_watcher_action = _scheduler_tasks.run_watcher_action
# ══════════════════════════════════════════════════════════
# mr-review/resume（T07 迁移：核心在 eabot/mr_review/resume.py，此处为
# 装配点 + 兼容别名；签名/行为/日志文案不变，[补检]/[恢复] 前缀不变）
# ══════════════════════════════════════════════════════════

from eabot.mr_review import resume as _mr_resume  # noqa: E402  T07（DD-003）

_mr_resume.init(
    live=_live, bot_display_name=_bot_display_name,
    behavior_formats=BEHAVIOR_FORMATS, config=CFG,
    records_dir=RECORDS_DIR, self_sender=SELF_SENDER,
    group_behavior=_group_behavior, group_behaviors=_group_behaviors)
_classify_resume_action = _mr_resume._classify_resume_action
_classify_resume_scan = _mr_resume._classify_resume_scan
_review_inject_allow = _mr_resume._review_inject_allow
_notify_resume = _mr_resume._notify_resume

# /review 注入频控状态（进程级；重启即清零，无持久化必要）
_REVIEW_INJECT_WINDOW: list = []

# 并发控制已下沉到 agent_client（每 chat_key 串行 + 全局 slot 上限），
# 不再需要进程级串行锁。



# 数据文件路径（阶段三 3.7 外置：data_files 段；TASKS_USER 为用户任务，已 gitignore）
TASKS_PATH = _df("tasks_system", "tasks.json")
TASKS_USER_PATH = _df("tasks_user", "tasks_user.json")
SCHEDULER_STATE_PATH = _df("scheduler_state", "scheduler_state.json")
# （阶段三 3.6 外置：schema 已有默认值 1200，与原硬编码一致）
SCHEDULER_AGENT_TIMEOUT = int(CFG.get("scheduler_agent_timeout_sec", 1200))


# （T16-E2 迁移：实现在 eabot/scheduler_tasks.py，行为/日志文案不变）
_scheduler_tasks.init(
    live=lambda key, default=None: _live(key, default),
    internal_group_ids=lambda: _internal_group_ids(),
    prompts=PROMPTS,
    info_redline=lambda chat_key="": info_redline(chat_key),
    ask_agent=lambda *a, **k: ask_agent(*a, **k),
    state_getter=lambda: STATE,
    query_getter=lambda: WSBot._query_mr_remote,
    watcher_mod=watcher,
    scheduler_agent_timeout=SCHEDULER_AGENT_TIMEOUT,
    base_dir=BASE_DIR,
    tasks_path=TASKS_PATH, tasks_user_path=TASKS_USER_PATH,
    scheduler_state_path=SCHEDULER_STATE_PATH)

start_scheduler = _scheduler_tasks.start_scheduler



# ══════════════════════════════════════════════════════════
# codeagent 答疑（T16 迁移：核心在 eabot/agent_io.py，此处为装配点 +
# 兼容薄委托；行为/日志文案不变）
# ══════════════════════════════════════════════════════════

from eabot import agent_io as _agent_io  # noqa: E402  T16（DD-002）

_agent_io.init(base_dir=BASE_DIR, codeagent_cwd=CODEAGENT_CWD,
               codeagent_ca_cert=CODEAGENT_CA_CERT,
               answer_timeout=ANSWER_TIMEOUT, group_id=GROUP_ID, skey=skey,
               agent_getter=lambda: AGENT)  # 晚绑定：main() 构建 AGENT 后生效


def run_cmd(cmd: list[str], timeout: int = 30, cwd: str | None = None) -> str:
    """（T16 迁移：实现在 eabot/agent_io.py，行为不变。）"""
    return _agent_io.run_cmd(cmd, timeout=timeout, cwd=cwd)


def extract_final_reply(stdout: str) -> str:
    """（T16 迁移：实现在 eabot/agent_io.py，行为不变。）"""
    return _agent_io.extract_final_reply(stdout)


def ask_agent_result(prompt: str, chat_key: str = "", timeout: int | None = None,
                     kind: str = "chat", scene: "Scene | None" = None):
    """统一 agent 出口，返回完整 AgentResult（实现在 eabot/agent_io.py）。"""
    return _agent_io.ask_agent_result(prompt, chat_key=chat_key, timeout=timeout,
                                      kind=kind, scene=scene)


def ask_agent(prompt: str, chat_key: str = "", timeout: int | None = None,
              kind: str = "chat", scene: "Scene | None" = None) -> str:
    """只要文本的调用方用这个（实现在 eabot/agent_io.py；失败返回空串）。"""
    return _agent_io.ask_agent(prompt, chat_key=chat_key, timeout=timeout,
                               kind=kind, scene=scene)


# ══════════════════════════════════════════════════════════
# mr-review/service（T08 迁移：核心在 eabot/mr_review/service.py，此处为
# 装配点 + 兼容别名；签名/行为/日志文案不变，[MR检视]/[MR队列] 前缀不变）
# ══════════════════════════════════════════════════════════

from eabot.mr_review import service as _mr_service  # noqa: E402  T08（DD-004）

_mr_service.init(
    live=_live, bot_display_name=_bot_display_name,
    behavior_formats=BEHAVIOR_FORMATS, prompts=PROMPTS,
    ask_agent=ask_agent, records_dir=RECORDS_DIR)

# ══════════════════════════════════════════════════════════
# mr-review/protection（T09 迁移：核心在 eabot/mr_review/protection.py，
# 此处为装配点；只搬迁不改规则，[回复判定]/[自动关闭] 日志文案不变）
# ══════════════════════════════════════════════════════════

from eabot.mr_review import protection as _mr_protection  # noqa: E402  T09（DD-004）

_mr_protection.init(
    live=_live, prompts=PROMPTS, ask_agent=ask_agent,
    base_dir=BASE_DIR, self_sender=SELF_SENDER)

# ══════════════════════════════════════════════════════════
# mr-review/digest（T10 迁移：核心在 eabot/mr_review/digest.py，此处为
# 装配点；摘要口径与聚合规则不动，[MR摘要]/[进度汇总] 日志文案不变）
# ══════════════════════════════════════════════════════════

from eabot.mr_review import digest as _mr_digest  # noqa: E402  T10（DD-004）

_mr_digest.init(
    live=_live, behavior_formats=BEHAVIOR_FORMATS, prompts=PROMPTS,
    base_dir=BASE_DIR, records_dir=RECORDS_DIR, self_sender=SELF_SENDER,
    agent_getter=lambda: AGENT)  # 晚绑定：main() 构建 AGENT 后生效

# ══════════════════════════════════════════════════════════
# mr-review/faq（T11 迁移：核心在 eabot/mr_review/faq.py，此处为装配点 +
# 兼容薄委托；本步纯搬迁、读语义不变——mtime 缓存治理独立为 T20）
# ══════════════════════════════════════════════════════════

_mr_faq.init(
    faq_path=FAQ_PATH, faq_pending_path=FAQ_PENDING_PATH,
    faq_review_path=FAQ_REVIEW_PATH, prompts=PROMPTS,
    ask_agent=ask_agent, answer_timeout=ANSWER_TIMEOUT, codeagent=CODEAGENT,
    run_cmd=run_cmd, extract_final_reply=extract_final_reply,
    admin_acct=ADMIN_ACCT, base_dir=BASE_DIR, source_repo=SOURCE_REPO,
    modules_desc=WEITSM_MODULES_DESC, info_redline=info_redline,
    max_reply_len=_max_reply_len, group_behavior=_group_behavior)


def _mr_faq_path_for(chat_key: str) -> str:
    """三十一章：MR 检视群专属 FAQ 路径；非 MR 群/私聊返回空串。

    （T11 迁移：实现在 eabot/mr_review/faq.py，行为不变。）
    """
    return _mr_faq._mr_faq_path_for(chat_key)


def answer_question(q: str, context: str, image_path: str = "", chat_key: str = "", sender: str = "", bot=None) -> tuple[str, bool]:
    """codeagent 答疑：FAQ 优先 → 源码分析。返回 (答案, 是否命中知识库)。

    同时告知 LLM 可通过本地回调接口给指定同事发 WeLink 消息，支持多步编排
    （如"查 MR → 发现需检视 → 给某人发消息"）。
    （T11 迁移：实现在 eabot/mr_review/faq.py——prompt 外置与
    scene=Scene.CHAT 语义不变。）
    """
    return _mr_faq.answer_question(q, context, image_path=image_path,
                                   chat_key=chat_key, sender=sender, bot=bot)


# ══════════════════════════════════════════════════════════
# 意图路由（T12 迁移：核心在 eabot/intent/classify.py +
# eabot/intent/handlers.py，此处为装配点 + 兼容薄委托，
# 签名/行为/分发标签集合不变；禁止 earobot 外新引用）
# ══════════════════════════════════════════════════════════

from eabot.intent import classify as _intent_classify  # noqa: E402  T12（DD-002）
from eabot.intent import handlers as _intent_handlers  # noqa: E402  T12（DD-002）

ROUTER_PROMPT_TEMPLATE = PROMPTS.raw("router").rstrip("\n")
AUTOFIX_SCRIPT = BASE_DIR / "scripts" / "auto_fix.ps1"
SCHEDULE_ALLOWED = set(CFG.get("schedule_allowed", []))
SCHEDULE_MAX_PER_USER = int(CFG.get("schedule_max_per_user", 10))
WATCHER_ALLOWED = set(CFG.get("watcher_allowed", CFG.get("schedule_allowed", [])))
WATCH_MAX_PER_USER = int(CFG.get("watcher_max_per_user", 10))

_intent_classify.init(
    command_rules=COMMAND_RULES,
    router_prompt_template=ROUTER_PROMPT_TEMPLATE,
    agent_getter=lambda: AGENT,   # 晚绑定：main() 中构建后生效
    router_timeout=ROUTER_TIMEOUT,
)
_intent_handlers.init(
    # 闭包动态解析 earobot._live（测试可 patch，热加载语义不变）
    live=lambda key, default=None: _live(key, default),
    prompts=PROMPTS,
    info_redline=info_redline,
    base_dir=BASE_DIR,
    admin_acct=ADMIN_ACCT,
    ask_agent=ask_agent,
    ask_agent_result=ask_agent_result,
    answer_question=answer_question,
    chitchat_scene_fn=chitchat_scene,
    max_reply_len=_max_reply_len,
    skill_names=SKILL_NAMES,
    answer_timeout=ANSWER_TIMEOUT,
    templates_dir=TEMPLATES_DIR,
    autofix_script=AUTOFIX_SCRIPT,
    source_repo=SOURCE_REPO,
    codeagent=CODEAGENT,
    codeagent_ca_cert=CODEAGENT_CA_CERT,
    admin_acct_getter=_admin_acct,
    watcher_mod=watcher,
    schedule_user_mod=schedule_user,
    bot_display_name=_bot_display_name,
    skey_fn=skey,
    agent_getter=lambda: AGENT,  # 晚绑定：main() 中构建后生效
    session_store=SESSION_STORE,
    router=ROUTER,
    group_id=GROUP_ID,
    log_session_ttl=LOG_SESSION_TTL,
    large_log_timeout=LARGE_LOG_TIMEOUT,
    large_log_zip_mb=LARGE_LOG_ZIP_MB,
    config_loader=CONFIG_LOADER,
    group_ids=_group_ids,
    internal_group_ids=_internal_group_ids,
    public_sender_max_rounds=_public_sender_max_rounds,
    schedule_max_per_user=SCHEDULE_MAX_PER_USER,
    watch_max_per_user=WATCH_MAX_PER_USER,
)

# ── 兼容薄委托（签名不变；测试/调用点断言不变） ──
HandlerResult = _intent_handlers.HandlerResult
HELP_TEXT = _intent_handlers.HELP_TEXT
INTENT_HANDLERS = _intent_handlers.INTENT_HANDLERS
CHITCHAT_PATTERNS = _intent_classify.CHITCHAT_PATTERNS
LLM_ROUTABLE_LABELS = _intent_classify.LLM_ROUTABLE_LABELS
match_command = _intent_classify.match_command
match_chitchat = _intent_classify.match_chitchat
classify_intent = _intent_classify.classify_intent
_parse_router_label = _intent_classify._parse_router_label
_strip_quote_prefix = _intent_classify._strip_quote_prefix
_load_help_text = _intent_handlers._load_help_text
handle_help = _intent_handlers.handle_help
handle_chitchat = _intent_handlers.handle_chitchat
_strip_command_prefix = _intent_handlers._strip_command_prefix
handle_skill_intent = _intent_handlers.handle_skill_intent
handle_codehub = _intent_handlers.handle_codehub
handle_onebox = _intent_handlers.handle_onebox
handle_wiki = _intent_handlers.handle_wiki
_parse_autofix_args = _intent_handlers._parse_autofix_args
handle_autofix = _intent_handlers.handle_autofix
chat_id_is_group = _intent_handlers.chat_id_is_group
_schedule_perm = _intent_handlers._schedule_perm
_watcher_perm = _intent_handlers._watcher_perm
_admin_override = _intent_handlers._admin_override
_owner_scope = _intent_handlers._owner_scope
handle_watch = _intent_handlers.handle_watch
_pending_verdict = _intent_handlers._pending_verdict
handle_schedule = _intent_handlers.handle_schedule
_schedule_receiver = _intent_handlers._schedule_receiver
_schedule_allowed = _intent_handlers._schedule_allowed
_extract_zip = _intent_handlers._extract_zip
_is_large_log_zip = _intent_handlers._is_large_log_zip
handle_log_analysis = _intent_handlers.handle_log_analysis
handle_teamwork = _intent_handlers.handle_teamwork
_unpack_result = _intent_handlers._unpack_result
_session_tpl = _intent_handlers._session_tpl
_session_render = _intent_handlers._session_render
handle_session = _intent_handlers.handle_session
handle_config = _intent_handlers.handle_config


# ══════════════════════════════════════════════════════════
# 消息解析（WS 推送格式）（T16 迁移：核心在 eabot/messaging.py，此处为
# 装配点 + 兼容薄委托；行为/日志文案不变）
# ══════════════════════════════════════════════════════════

from eabot import messaging as _messaging  # noqa: E402  T16（DD-002）

_messaging.init(mention_names_getter=_bot_mention_names,
                records_dir=RECORDS_DIR, context_window=CONTEXT_WINDOW,
                send_chunk_chars=SEND_CHUNK_CHARS)

# T16-E1 装配点：logsink 依赖注入（live/internal_group_ids 为闭包——
# 调用时读 earobot 热加载快照，mock.patch(earobot._live) 语义不变）
_logsink.init(
    base_dir=BASE_DIR, records_dir=RECORDS_DIR, prompts=PROMPTS,
    internal_group_ids=lambda: _internal_group_ids(),
    live=lambda key, default=None: _live(key, default),
    strip_bot_mention=_messaging.strip_bot_mention,
    reply_formats=REPLY_FORMATS, fallback_reply_tpl=_FALLBACK_REPLY_TPL,
    bot_display_name=BOT_DISPLAY_NAME,
    biz_files=("watchers.json", "tasks.json", "tasks_user.json", "FAQ.md"))


def strip_bot_mention(text: str) -> str:
    """（T16 迁移：实现在 eabot/messaging.py，行为不变。）"""
    return _messaging.strip_bot_mention(text)

def is_mentioned(text: str) -> bool:
    """（T16 迁移：实现在 eabot/messaging.py，行为不变。）"""
    return _messaging.is_mentioned(text)

def parse_ws_message(msg: dict) -> dict | None:
    """（T16 迁移：实现在 eabot/messaging.py，行为不变。）"""
    return _messaging.parse_ws_message(msg)

def parse_image_from_content(content: str) -> tuple[str, str, str]:
    """（T16 迁移：实现在 eabot/messaging.py，行为不变。）"""
    return _messaging.parse_image_from_content(content)

def image_text_part(content: str) -> str:
    """（T16 迁移：实现在 eabot/messaging.py，行为不变。）"""
    return _messaging.image_text_part(content)

def extract_question_text(raw_text: str, content: str = "") -> str:
    """（T16 迁移：实现在 eabot/messaging.py，行为不变。）"""
    return _messaging.extract_question_text(raw_text, content)


# ══════════════════════════════════════════════════════════
# 上下文
# ══════════════════════════════════════════════════════════

def recent_context(n: int | None = None, chat_key: str = "") -> str:
    """取最近 n 条聊天记录（T16 迁移：实现在 eabot/messaging.py；n=None 时用
    装配注入的 CONTEXT_WINDOW，与旧默认值等值）。"""
    return _messaging.recent_context(n=n, chat_key=chat_key)


# ══════════════════════════════════════════════════════════
# WeLinkBot.exe 进程管理（T18 迁移：核心在 eabot/gateway.py，此处为
# 装配点 + 兼容别名，签名/行为/日志文案不变；禁止 earobot 外新引用）
# ══════════════════════════════════════════════════════════

from eabot import gateway as _gateway  # noqa: E402  T18：网关生命周期（DD-005）

_gateway.init(ws_url=WS_URL, welinkbot_exe=WELINKBOT_EXE, live=_live)
_ws_port_listening = _gateway._ws_port_listening
_cleanup_stale_gateways = _gateway._cleanup_stale_gateways
start_welinkbot = _gateway.start_welinkbot
_query_group_history = _gateway._query_group_history


# ══════════════════════════════════════════════════════════
# WS 客户端（核心）（T16-E5 迁移：WSBot 全量实现下沉 eabot/wsbot.py——
# WS 连接/认证/消息泵/去重/批量缓冲骨架与业务方法体；依赖经下方 init
# 注入，live/state/agent 为闭包——调用时读 earobot 当前值，可 patch、
# 晚绑定 AGENT；启动序/去重窗口 5s/批量防抖 3.0s 语义不变）
# ══════════════════════════════════════════════════════════

from eabot import wsbot as _wsbot  # noqa: E402  T16-E5（DD-002）

_wsbot.init(
    live=lambda key, default=None: _live(key, default),
    state_getter=lambda: STATE, agent_getter=lambda: AGENT,
    cfg=CFG, records_dir=RECORDS_DIR, ws_url=WS_URL, ws_secret=WS_SECRET,
    self_sender=SELF_SENDER, bot_mention_names=BOT_MENTION_NAMES,
    bot_display_name=_bot_display_name, group_behavior=_group_behavior,
    group_ids=_group_ids, admin_acct=_admin_acct,
    public_sender_max_rounds=_public_sender_max_rounds,
    mr_review_group_ids=_mr_review_group_ids,
    enable_router=ENABLE_ROUTER, log_session_ttl=LOG_SESSION_TTL,
    split_message=_messaging.split_message,
    strip_bot_mention_dep=strip_bot_mention, is_mentioned_dep=is_mentioned,
    parse_ws_message_dep=parse_ws_message,
    parse_image_from_content_dep=parse_image_from_content,
    image_text_part_dep=image_text_part, recent_context_dep=recent_context,
    log_msg_dep=log_msg, log_qa_dep=log_qa, format_group_reply_dep=format_group_reply,
    biz_check_integrity_dep=biz_check_integrity,
    biz_refresh_baseline_dep=biz_refresh_baseline,
    match_command_dep=match_command, match_chitchat_dep=match_chitchat,
    classify_intent_dep=classify_intent, intent_handlers_map=INTENT_HANDLERS,
    handle_teamwork_dep=handle_teamwork, answer_question_dep=answer_question,
    write_kb_dep=write_kb, apply_review_reply_dep=apply_review_reply,
    load_review_queue=_load_review_queue,
    parse_review_reply=_parse_review_reply, pending_verdict=_pending_verdict,
    schedule_receiver=_schedule_receiver, chat_id_is_group_dep=chat_id_is_group,
    is_large_log_zip=_is_large_log_zip, unpack_result=_unpack_result,
    skey_dep=skey, schedule_user_mod=schedule_user, watcher_mod=watcher)


class WSBot(_wsbot.WSBot):
    """入口薄壳（T16-E5）：兼容 mock.patch.object(earobot.WSBot, ...) 与
    object.__new__(earobot.WSBot)；实现见 eabot/wsbot.py。"""


# ══════════════════════════════════════════════════════════
# HTTP 回调（T16-E3 迁移：实现在 eabot/callback_server.py，
# 路径与报文契约不变；admin_acct/live 为闭包——调用时读 earobot
# 热加载快照）
# ══════════════════════════════════════════════════════════

from eabot import callback_server as _callback_server  # noqa: E402  T16-E3（DD-002）

_callback_server.init(
    callback_port=CALLBACK_PORT,
    admin_acct=lambda: _admin_acct(),
    live=lambda key, default=None: _live(key, default),
    account_patterns=CFG.get("account_patterns"))

handle_callback_send = _callback_server.handle_callback_send
handle_callback_review = _callback_server.handle_callback_review
start_callback_server = _callback_server.start_callback_server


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

"""服务经理Bot 入口（单进程 WS 架构，T16 收敛后为启动序装配层）。
架构：WeLinkBot.exe(后台) ↔ WS ws://127.0.0.1:4080 ↔ 本进程（收发消息）
业务实现全部在 eabot/ 各域模块（mr_review/intent/messaging/logsink/
scheduler_tasks/wsbot/callback_server 等），本文件只做：配置/模板/状态
装配 + 各域 init 注入 + main() 启动序（模块扫描→热加载 watch→残留网关
清理→WeLinkBot 拉起→AGENT 构建→WSBot 实例化→回调服务→调度器→connect）。
用法：先启动 WeLinkBot.exe（或由本脚本自动拉起），python earobot.py
"""
import asyncio
import os
import sys
from pathlib import Path
from eabot import agent_client
from eabot import schedule_user
from eabot import watcher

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

# 配置加载（阶段一切换：eabot.config.ConfigLoader，一次性切换、不双读旧 config.json）
from eabot.config import ConfigLoader, ConfigError
from eabot import state as _state  # T17：STATE 受控访问（DD-003/DD-101）
from eabot.runtime import RuntimeContext  # T14：依赖注入容器（DD-002）
from eabot import logsink as _logsink  # noqa: E402  T16-E1：日志/红线/完整性/回复格式域（DD-002）
CONFIG_LOADER = ConfigLoader(BASE_DIR)
try:
    # Config 是 frozen dataclass，带 dict 兼容访问；schema 默认值与改造前一致
    # 【T14 过渡兼容：CFG 禁新引用——新代码一律经 RUNTIME.live()（DD-002）】
    CFG = CONFIG_LOADER.load()
except ConfigError as e:
    print(f"❌ 配置加载失败:\n{e}", flush=True)
    sys.exit(2)

# 凭据（原 secrets.json 已合并进 CFG；保持 agent_client secrets 形参不变）
SECRETS = {k: CFG[k] for k in ("agent_app_id", "agent_api_key") if CFG.get(k)}

# Prompt / 模板外置加载（阶段二：15 处 prompt 从代码移到 prompts/*.md）
from eabot.prompts import PromptStore
from eabot.template import load_json_tpl as _tpl_load_json
PROMPTS = PromptStore(BASE_DIR)

# 模板目录（templates/reply-formats.json 等）
TEMPLATES_DIR = BASE_DIR / "templates"

def _load_json_tpl(name: str):  # T16-E6b：实现 eabot/template.py load_json_tpl
    return _tpl_load_json(TEMPLATES_DIR, name)

GROUP_ID = CFG["group_id"]  # 默认群（仅作 chat_key 兜底，不再限制响应范围）
# 群白名单：非空时只响应列表内的群；为空则响应所有群
GROUP_IDS = set(str(g) for g in CFG.get("group_ids", []) if str(g).strip())
# WeITSM 内部白名单群：信息红线（MR/CR 等内部信息）在这些群豁免，可正常披露
# bot↔bot 防死循环：p_ 开头公共账号在同一会话连续触发回复的轮次上限，
# 超过后停止应答该公共账号，直到有真人（非 p_ 账号）发言重置计数
# SOURCE_REPO / WELINKBOT_EXE / CODEAGENT_CA_CERT 在下方经 _resolve_local_path 解析（本机路径兼容）
SELF_SENDER = CFG.get("self_sender", "")
ADMIN_ACCT = CFG.get("admin_acct", "")  # 管理员账号：FAQ 合并等系统消息私聊发给该账号
# 机器人显示名（回复模板/防自激共用；L1 策略层，热加载基础就绪）
BOT_DISPLAY_NAME = CFG.get("bot_display_name") or (
    SELF_SENDER[2:] if SELF_SENDER.startswith("p_") else SELF_SENDER) or "服务经理Bot"
CODEAGENT = CFG["codeagent"]
MAX_REPLY_LEN = CFG["max_reply_len"]
# @ 识别名兜底名单（config bot_mention_names 未配置时生效）。
# 只保留现用名——历史名已清除：它们是群内另一 bot 实例的显示名，
# 保留会导致 @ 它的消息被本 bot 抢答（2026-11-17 实际事故）。
BOT_MENTION_NAMES = ["服务经理Bot", "ServiceManagerBot", "服务经理", "p_ServiceManager"]

# L1 热加载访问层（阶段四 4.2）：白名单/阈值/@ 名单等改为读当前快照，
# 改 config 后无需重启即生效（frozen 快照整体替换，无半更新状态）

def _live(key: str, default=None):
    """读当前配置快照的 L1 字段（热加载生效点）。"""
    try:
        return CONFIG_LOADER.current.get(key, default)
    except Exception:
        return CFG.get(key, default)

# L1 访问族（T16-E6b 迁移 eabot/live_config.py）：live 闭包调用时读 earobot._live（可 patch）
from eabot import live_config as _livecfg  # noqa: E402  T16-E6b（DD-002）
_livecfg.init(live=lambda key, default=None: _live(key, default),
              bot_display_name=BOT_DISPLAY_NAME, admin_acct=ADMIN_ACCT,
              max_reply_len=MAX_REPLY_LEN,
              bot_mention_names=BOT_MENTION_NAMES)
_group_ids = _livecfg.group_ids; _group_behaviors = _livecfg.group_behaviors
_group_behavior = _livecfg.group_behavior; _internal_group_ids = _livecfg.internal_group_ids
_mr_review_group_ids = _livecfg.mr_review_group_ids; _bot_display_name = _livecfg.bot_display_name
_admin_acct = _livecfg.admin_acct; _max_reply_len = _livecfg.max_reply_len
_public_sender_max_rounds = _livecfg.public_sender_max_rounds; _bot_mention_names = _livecfg.bot_mention_names
schedule_user.set_bot_display_name_getter(_bot_display_name)  # 定时任务回复前缀走 bot_display_name（热加载）

# 数据文件路径（阶段三 3.7 外置：config data_files 段；相对路径相对 BASE_DIR）
_DATA_FILES = dict(CFG.get("data_files") or {})

def _df(key: str, fallback: str) -> Path:
    rel = str(_DATA_FILES.get(key) or fallback)
    return Path(rel) if Path(rel).is_absolute() else BASE_DIR / rel

from eabot.paths import DATA_FILE_DEFAULTS, DEFAULT_SKILL_REL  # noqa: E402
FAQ_PATH = _df("faq", DATA_FILE_DEFAULTS["faq"])
FAQ_PENDING_PATH = _df("faq_pending", DATA_FILE_DEFAULTS["faq_pending"])
# 待审核队列：每日合并把判定结果放这里，管理员批复后才真正写入 FAQ.md
FAQ_REVIEW_PATH = _df("faq_review", DATA_FILE_DEFAULTS["faq_review"])
SKILL_PATH = _df("skill", str(DEFAULT_SKILL_REL))
RECORDS_DIR = BASE_DIR / CFG["records_dir"]
STATE_FILE = _df("state", CFG["state_file"])
ANSWER_TIMEOUT = CFG["answer_timeout_sec"]
CONTEXT_WINDOW = CFG.get("context_window", 8)
# 日志分析追问的有效期：超过这个时间再问就算新分析
LOG_SESSION_TTL = int(CFG.get("agent_log_session_ttl_sec", 600))

# 日志包超过该大小（MB）时放宽超时并提示用户（schema 默认值=原硬编码）
LARGE_LOG_ZIP_MB = int(CFG.get("large_log_zip_mb", 10)); LARGE_LOG_TIMEOUT = int(CFG.get("large_log_timeout_sec", 3600))

# WeLink 单条消息过长会被截断（实测 4800+ 字符只剩首行），超过此长度按行分片发送
SEND_CHUNK_CHARS = int(CFG.get("send_chunk_chars", 1200))
WS_URL = CFG.get("ws_url", "ws://127.0.0.1:4080"); WS_SECRET = CFG.get("ws_secret", "")
from eabot.paths import resolve_local_path as _resolve_local_path  # noqa: E402  T16-E6b

# WeLinkBot.exe：优先已安装副本（config），其次仓库 gateway/，再次本机 Downloads
WELINKBOT_EXE = _resolve_local_path(
    CFG.get("welinkbot_exe", ""),
    [str(BASE_DIR / "gateway" / "WeLinkBot_3.0.4.0.exe"),
     str(BASE_DIR / "gateway" / "WeLinkBot_3.0.4.0-Beta.exe"),
     str(BASE_DIR / "gateway" / "WeLinkBot.exe"),
     str(Path.home() / "Downloads" / "WeLinkBot_3.0.4.0.exe"),
     str(Path.home() / "Downloads" / "WeLinkBot_3.0.4.0-Beta.exe"),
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

# WeITSM 多模块清单扫描（T16 迁移：实现在 eabot/modules.py，行为不变）：
# WEITSM_MODULES_DESC 经 _sync_modules_desc 同步到本模块全局（兼容既有读取点）
from eabot import modules as _modules  # noqa: E402  T16（DD-002）
WEITSM_MODULE_REPOS = _modules.WEITSM_MODULE_REPOS
# 模块扫描周期（秒）；子仓增删最迟一个周期后生效
MODULE_SCAN_INTERVAL = int(CFG.get("module_scan_interval_sec", 300))
_modules.init(source_repo=SOURCE_REPO, scan_interval=MODULE_SCAN_INTERVAL)
WEITSM_MODULES_DESC = _modules.WEITSM_MODULES_DESC

def _sync_modules_desc() -> None:
    """把扫描结果同步到本模块全局（兼容 earobot.WEITSM_MODULES_DESC）。"""
    global WEITSM_MODULES_DESC
    WEITSM_MODULES_DESC = _modules.WEITSM_MODULES_DESC

def start_module_scanner():
    """（T16 迁移：实现在 eabot/modules.py，行为不变。）"""
    _modules.start_module_scanner()  # 启动首扫 + 定期重扫
    _sync_modules_desc()

# codeagent CA 证书：候选=安装目录下的实际位置
CODEAGENT_CA_CERT = _resolve_local_path(
    CFG.get("codeagent_ca_cert", ""),
    [r"C:\Program Files\CodeAgentCLI\custom\cert.pem",
     r"C:\Program Files\CodeAgentCLI\custom-cac\cert.pem"],
    "codeagent_ca_cert")

RECORDS_DIR.mkdir(exist_ok=True)
CODEAGENT_CWD = CFG.get("codeagent_cwd", "")
ROUTER_TIMEOUT = CFG.get("router_timeout_sec", 60)
ENABLE_ROUTER = CFG.get("enable_intent_router", True)

# intent → skill 名（阶段二外置：templates/skill-names.json）
SKILL_NAMES = {k: v for k, v in _load_json_tpl("skill-names.json").items() if not k.startswith("_")}
CALLBACK_PORT = CFG.get("callback_port", 4081)
# 命令正则 → 意图（阶段二外置：templates/command-rules.json）
COMMAND_RULES = [(r["pattern"], r["intent"]) for r in _load_json_tpl("command-rules.json")]

# 信息红线（外置 prompts/_shared/info-redline.md；T16-E1 迁移 eabot/logsink.py）：
# 禁止在非内部白名单群披露 WeITSM 内部信息，统一注入所有群聊 prompt。
info_redline = _logsink.info_redline

# 回复格式模板（阶段二外置：templates/reply-formats.json，{{var}} 语法）
# {q}=问题 {a}=回答 {oncall}=oncall行（format_group_reply 里统一渲染）
REPLY_FORMATS = {k: v for k, v in _load_json_tpl("reply-formats.json").items() if not k.startswith("_")}
# 十六章：行为模式交互文案（L2 热加载）
BEHAVIOR_FORMATS = {k: v for k, v in _load_json_tpl("behavior-formats.json").items() if not k.startswith("_")}
_FALLBACK_REPLY_TPL = "🤖【{bot}】\n{a}".format(bot=BOT_DISPLAY_NAME, a="{a}")

# 状态持久化（T17 迁移：核心在 eabot/state.py，此处为兼容导入 + 装配点）

# 兼容导入；写路径统一经 _state.update(key, fn)/persist() 受控入口（单一锁串行化）
load_state = _state.load_state; save_state = _state.save_state; STATE_LOCK = _state.STATE_LOCK

# 装配点：注入 state.json 路径并装载 STATE（与 eabot.state.STATE 同一对象）
_state.init(STATE_FILE)
STATE = _state.STATE

# T14（DD-002）：RuntimeContext 依赖注入容器；bot 发送句柄与 AGENT 在
# WSBot 实例化 / AGENT 构建后经 register_* 注册（见 main()）。
RUNTIME = RuntimeContext(loader=CONFIG_LOADER, fallback=CFG, secrets=SECRETS,
                         state_module=_state,
                         paths={"records_dir": RECORDS_DIR, "faq": FAQ_PATH,
                                "faq_pending": FAQ_PENDING_PATH,
                                "faq_review": FAQ_REVIEW_PATH,
                                "skill": SKILL_PATH})

# StateSessionStore（T16-E4 迁移 eabot/state.py）：读模块受控持有的 STATE
from eabot.state import StateSessionStore  # noqa: E402  T16-E4（DD-003）
SESSION_STORE = StateSessionStore()

# MR ② 多群 memory（设计 3.1/3.3/3.4）：key = {scene}|{scope}|{tier}|{topic}；
# tier 固化红线分层；群号绑定、永不自动清理、回归无损续用（设计 3.6.1）
from eabot.session import Scene, bootstrap_sessions  # noqa: E402

# 会话装配（T16-E6b：旧 session_id/teamwork/session_meta 兜底 + ROUTER 构建
# + 旧 key 一次性迁移，幂等；闭包读 earobot 当前值——行为/日志文案不变）
ROUTER = bootstrap_sessions(
    state=STATE, state_module=_state, cfg=CFG, group_id=GROUP_ID,
    live=lambda key, default=None: _live(key, default),
    internal_group_ids=lambda: _internal_group_ids(),
    base_dir=BASE_DIR, session_store=SESSION_STORE)

def skey(chat_key: str, scene: Scene) -> str:
    """MR ② 阶段 B：取会话 key（核心在 eabot/state.py；此处注入装配依赖，
    闭包调用时读 earobot 当前值——行为不变）。"""
    return _state.skey(chat_key, scene,
                       fallback_group_id=GROUP_ID,
                       topic_enabled=bool(_live("session_topic_enabled", True)),
                       router=ROUTER,
                       internal_group_ids=_internal_group_ids(),
                       sessions=STATE.get("sessions", {}))

def chitchat_scene() -> Scene:
    """闲聊场景选择（评审定案：拆分默认开，session_chitchat_split 可热关）。"""
    return (Scene.CHITCHAT if _live("session_chitchat_split", True)
            else Scene.CHAT)


# 由 main() 在启动时构建（SDK 常驻 serve 或 -p），全仓唯一 agent 出口
AGENT = None

# 日志/值班人/回复格式（T16-E1 迁移 eabot/logsink.py）：兼容别名
now = _logsink.now; get_oncall_name = _logsink.get_oncall_name; format_group_reply = _logsink.format_group_reply

# 知识库
from eabot.mr_review import faq as _mr_faq  # noqa: E402  T11（DD-004）

# 调度动作/监听动作（T16-E2 迁移 eabot/scheduler_tasks.py）：init 闭包读 earobot 当前值
from eabot import scheduler_tasks as _scheduler_tasks  # noqa: E402  T16-E2（DD-002）
action_mr_owner_digest = _scheduler_tasks.action_mr_owner_digest; action_agent = _scheduler_tasks.action_agent
# mr-review/resume（T07 迁移 eabot/mr_review/resume.py）：装配点 + 兼容别名
from eabot.mr_review import resume as _mr_resume  # noqa: E402  T07（DD-003）
_mr_resume.init(
    live=_live, bot_display_name=_bot_display_name,
    behavior_formats=BEHAVIOR_FORMATS, config=CFG, records_dir=RECORDS_DIR,
    self_sender=SELF_SENDER, group_behavior=_group_behavior,
    group_behaviors=_group_behaviors)
_classify_resume_action = _mr_resume._classify_resume_action; _classify_resume_scan = _mr_resume._classify_resume_scan
_review_inject_allow = _mr_resume._review_inject_allow

# 数据文件路径（阶段三 3.7 外置：data_files 段；TASKS_USER 为用户任务，已 gitignore）
TASKS_PATH = _df("tasks_system", DATA_FILE_DEFAULTS["tasks_system"]); TASKS_USER_PATH = _df("tasks_user", DATA_FILE_DEFAULTS["tasks_user"])
SCHEDULER_STATE_PATH = _df("scheduler_state", DATA_FILE_DEFAULTS["scheduler_state"])
# （阶段三 3.6 外置：schema 已有默认值 1200，与原硬编码一致）
SCHEDULER_AGENT_TIMEOUT = int(CFG.get("scheduler_agent_timeout_sec", 1200))
_scheduler_tasks.init(
    live=lambda key, default=None: _live(key, default),
    internal_group_ids=lambda: _internal_group_ids(), prompts=PROMPTS,
    info_redline=lambda chat_key="": info_redline(chat_key),
    ask_agent=lambda *a, **k: _agent_io.ask_agent(*a, **k),
    state_getter=lambda: STATE, query_getter=lambda: WSBot._query_mr_remote,
    watcher_mod=watcher, scheduler_agent_timeout=SCHEDULER_AGENT_TIMEOUT,
    base_dir=BASE_DIR, tasks_path=TASKS_PATH, tasks_user_path=TASKS_USER_PATH,
    scheduler_state_path=SCHEDULER_STATE_PATH)

start_scheduler = _scheduler_tasks.start_scheduler

# codeagent 答疑（T16 迁移 eabot/agent_io.py）：装配点；run_cmd/extract_final_reply 为 watcher 兼容别名
from eabot import agent_io as _agent_io  # noqa: E402  T16（DD-002）
_agent_io.init(base_dir=BASE_DIR, codeagent_cwd=CODEAGENT_CWD,
               codeagent_ca_cert=CODEAGENT_CA_CERT,
               answer_timeout=ANSWER_TIMEOUT, group_id=GROUP_ID, skey=skey,
               agent_getter=lambda: AGENT)  # 晚绑定：main() 构建 AGENT 后生效
# watcher.py 延迟 import earobot 取 run_cmd/extract_final_reply/CODEAGENT——别名保留
run_cmd = _agent_io.run_cmd
extract_final_reply = _agent_io.extract_final_reply

# mr-review/service（T08 迁移 eabot/mr_review/service.py）：装配点
from eabot.mr_review import service as _mr_service  # noqa: E402  T08（DD-004）
_mr_service.init(
    live=_live, bot_display_name=_bot_display_name,
    behavior_formats=BEHAVIOR_FORMATS, prompts=PROMPTS,
    ask_agent=_agent_io.ask_agent, records_dir=RECORDS_DIR)

# mr-review/protection（T09 迁移 eabot/mr_review/protection.py）：装配点
from eabot.mr_review import protection as _mr_protection  # noqa: E402  T09（DD-004）
_mr_protection.init(
    live=_live, prompts=PROMPTS, ask_agent=_agent_io.ask_agent,
    base_dir=BASE_DIR, self_sender=SELF_SENDER)

# mr-review/digest（T10 迁移 eabot/mr_review/digest.py）：装配点
from eabot.mr_review import digest as _mr_digest  # noqa: E402  T10（DD-004）
_mr_digest.init(
    live=_live, behavior_formats=BEHAVIOR_FORMATS, prompts=PROMPTS,
    base_dir=BASE_DIR, records_dir=RECORDS_DIR, self_sender=SELF_SENDER,
    agent_getter=lambda: AGENT)  # 晚绑定：main() 构建 AGENT 后生效

# mr-review/faq（T11 迁移 eabot/mr_review/faq.py）：装配点
_mr_faq.init(
    faq_path=FAQ_PATH, faq_pending_path=FAQ_PENDING_PATH,
    faq_review_path=FAQ_REVIEW_PATH, prompts=PROMPTS, codeagent=CODEAGENT,
    ask_agent=_agent_io.ask_agent, answer_timeout=ANSWER_TIMEOUT,
    run_cmd=_agent_io.run_cmd, extract_final_reply=_agent_io.extract_final_reply,
    admin_acct=ADMIN_ACCT, base_dir=BASE_DIR, source_repo=SOURCE_REPO,
    modules_desc=WEITSM_MODULES_DESC, info_redline=info_redline,
    max_reply_len=_max_reply_len, group_behavior=_group_behavior)

_mr_faq_path_for = _mr_faq._mr_faq_path_for  # T16-E6：实现 eabot/mr_review/faq.py
# 意图路由（T12 迁移 eabot/intent/）：装配点 + 兼容别名
from eabot.intent import classify as _intent_classify  # noqa: E402  T12（DD-002）
from eabot.intent import handlers as _intent_handlers  # noqa: E402  T12（DD-002）
ROUTER_PROMPT_TEMPLATE = PROMPTS.raw("router").rstrip("\n")
AUTOFIX_SCRIPT = BASE_DIR / "scripts" / "auto_fix.ps1"
SCHEDULE_MAX_PER_USER = int(CFG.get("schedule_max_per_user", 10)); WATCH_MAX_PER_USER = int(CFG.get("watcher_max_per_user", 10))
_intent_classify.init(
    command_rules=COMMAND_RULES,
    router_prompt_template=ROUTER_PROMPT_TEMPLATE,
    agent_getter=lambda: AGENT,   # 晚绑定：main() 中构建后生效
    router_timeout=ROUTER_TIMEOUT,
)
# live 为闭包——动态解析 earobot._live（测试可 patch，热加载语义不变）
_intent_handlers.init(
    live=lambda key, default=None: _live(key, default), prompts=PROMPTS,
    info_redline=info_redline, base_dir=BASE_DIR, admin_acct=ADMIN_ACCT,
    ask_agent=_agent_io.ask_agent, ask_agent_result=_agent_io.ask_agent_result,
    answer_question=_mr_faq.answer_question, chitchat_scene_fn=chitchat_scene,
    max_reply_len=_max_reply_len, skill_names=SKILL_NAMES,
    answer_timeout=ANSWER_TIMEOUT, templates_dir=TEMPLATES_DIR,
    autofix_script=AUTOFIX_SCRIPT, source_repo=SOURCE_REPO,
    codeagent=CODEAGENT, codeagent_ca_cert=CODEAGENT_CA_CERT,
    admin_acct_getter=_admin_acct, watcher_mod=watcher,
    schedule_user_mod=schedule_user, bot_display_name=_bot_display_name,
    skey_fn=skey, agent_getter=lambda: AGENT,  # 晚绑定：main() 中构建后生效
    session_store=SESSION_STORE, router=ROUTER, group_id=GROUP_ID,
    log_session_ttl=LOG_SESSION_TTL, large_log_timeout=LARGE_LOG_TIMEOUT,
    large_log_zip_mb=LARGE_LOG_ZIP_MB, config_loader=CONFIG_LOADER,
    group_ids=_group_ids, internal_group_ids=_internal_group_ids,
    public_sender_max_rounds=_public_sender_max_rounds,
    schedule_max_per_user=SCHEDULE_MAX_PER_USER,
    watch_max_per_user=WATCH_MAX_PER_USER)

HELP_TEXT = _intent_handlers.HELP_TEXT
INTENT_HANDLERS = _intent_handlers.INTENT_HANDLERS
match_command = _intent_classify.match_command
_strip_command_prefix = _intent_handlers._strip_command_prefix
handle_session = _intent_handlers.handle_session
handle_config = _intent_handlers.handle_config
handle_watch = _intent_handlers.handle_watch
_session_tpl = _intent_handlers._session_tpl
# 消息解析（T16 迁移 eabot/messaging.py）：装配点
from eabot import messaging as _messaging  # noqa: E402  T16（DD-002）
_messaging.init(mention_names_getter=_bot_mention_names,
                records_dir=RECORDS_DIR, context_window=CONTEXT_WINDOW,
                send_chunk_chars=SEND_CHUNK_CHARS)

# logsink 装配（T16-E1）：live/internal_group_ids 闭包读热加载快照（可 patch）
_logsink.init(
    base_dir=BASE_DIR, records_dir=RECORDS_DIR, prompts=PROMPTS,
    internal_group_ids=lambda: _internal_group_ids(),
    live=lambda key, default=None: _live(key, default),
    strip_bot_mention=_messaging.strip_bot_mention, reply_formats=REPLY_FORMATS,
    fallback_reply_tpl=_FALLBACK_REPLY_TPL, bot_display_name=BOT_DISPLAY_NAME,
    biz_files=("watchers.json", "tasks.json", "tasks_user.json", "FAQ.md"))

strip_bot_mention = _messaging.strip_bot_mention; is_mentioned = _messaging.is_mentioned
from eabot import gateway as _gateway  # noqa: E402  T18：网关生命周期（DD-005）
_gateway.init(ws_url=WS_URL, welinkbot_exe=WELINKBOT_EXE, live=_live)
_cleanup_stale_gateways = _gateway._cleanup_stale_gateways; start_welinkbot = _gateway.start_welinkbot
_query_group_history = _gateway._query_group_history

# WS 客户端（核心）（T16-E5 迁移 eabot/wsbot.py）：WS 连接/认证/消息泵/去重
# 5s/批量缓冲 3.0s 骨架与业务方法体全量下沉；init 闭包读 earobot 当前值。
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
    strip_bot_mention_dep=_messaging.strip_bot_mention, is_mentioned_dep=_messaging.is_mentioned,
    parse_ws_message_dep=_messaging.parse_ws_message, parse_image_from_content_dep=_messaging.parse_image_from_content,
    image_text_part_dep=_messaging.image_text_part, recent_context_dep=_messaging.recent_context,
    log_msg_dep=_logsink.log_msg, log_qa_dep=_logsink.log_qa, format_group_reply_dep=_logsink.format_group_reply,
    biz_check_integrity_dep=_logsink.biz_check_integrity, biz_refresh_baseline_dep=_logsink.biz_refresh_baseline,
    match_command_dep=match_command, match_chitchat_dep=_intent_classify.match_chitchat,
    classify_intent_dep=_intent_classify.classify_intent, intent_handlers_map=INTENT_HANDLERS,
    handle_teamwork_dep=_intent_handlers.handle_teamwork, answer_question_dep=_mr_faq.answer_question,
    write_kb_dep=_mr_faq.write_kb, apply_review_reply_dep=_mr_faq.apply_review_reply,
    load_review_queue=_mr_faq._load_review_queue, parse_review_reply=_mr_faq._parse_review_reply,
    pending_verdict=_intent_handlers._pending_verdict, schedule_receiver=_intent_handlers._schedule_receiver,
    chat_id_is_group_dep=_intent_handlers.chat_id_is_group, is_large_log_zip=_intent_handlers._is_large_log_zip,
    unpack_result=_intent_handlers._unpack_result,
    skey_dep=skey, schedule_user_mod=schedule_user, watcher_mod=watcher)

class WSBot(_wsbot.WSBot):
    """入口薄壳（T16-E5）：兼容 mock.patch.object(earobot.WSBot, ...) 与
    object.__new__(earobot.WSBot)；实现见 eabot/wsbot.py。"""

# HTTP 回调（T16-E3 迁移 eabot/callback_server.py）：路径与报文契约不变
from eabot import callback_server as _callback_server  # noqa: E402  T16-E3（DD-002）
from eabot import admin_server as _admin_server  # noqa: E402  本机管理 API
from eabot import group_context as _group_context  # noqa: E402  群只读近况缓冲
_callback_server.init(
    callback_port=CALLBACK_PORT,
    admin_acct=lambda: _admin_acct(),
    live=lambda key, default=None: _live(key, default),
    account_patterns=CFG.get("account_patterns"))

handle_callback_send = _callback_server.handle_callback_send; handle_callback_review = _callback_server.handle_callback_review
start_callback_server = _callback_server.start_callback_server

async def main():
    print(f"[{now()}] ═══ {_bot_display_name()} 单进程 WS 架构启动 ═══")
    print(f"[{now()}] 默认群: {GROUP_ID}")
    from eabot.access_control import effective_group_whitelist as _eff_groups
    _gw = _eff_groups(_live("group_whitelist", ()), _live("group_ids", ()))
    print(f"[{now()}] 群白名单: {sorted(_gw) if _gw else '（空：所有群均静默，请在后台登记服务经理相关群）'}")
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

    _group_context.init(
        base_dir=BASE_DIR,
        max_messages=int(_live("group_context_max_messages", 50) or 50),
        ttl_sec=int(_live("group_context_ttl_sec", 14400) or 14400),
    )
    print(f"[{now()}] 群只读上下文缓冲已就绪")

    # 三十五章：启动前清理残留网关实例（同名进程且非 4080 端口 owner）
    _stale_killed = _cleanup_stale_gateways()
    print(f"[{now()}] 残留网关清理: {_stale_killed} 个")

    # 启动 WeLinkBot.exe
    bot_proc = start_welinkbot()

    # CodeAgent 调用层：SDK（常驻 serve）优先，不可用时回落 -p。
    # 必须在调度器与 WS 之前就绪，避免首条消息打进未初始化的 backend。
    global AGENT
    AGENT = agent_client.build_agent(
        CFG, runner=_agent_io.run_cmd, cleaner=_agent_io.extract_final_reply,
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
    admin_runner = await _admin_server.start_admin_server(base_dir=BASE_DIR, loader=CONFIG_LOADER)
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
        if admin_runner:
            await admin_runner.cleanup()
        if AGENT is not None:
            AGENT.close()
        bot.stop()

if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print(f"\n[{now()}] 已退出")
        sys.exit(0)

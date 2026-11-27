# 服务经理Bot 项目配置化详细设计方案

| 项 | 内容 |
|---|---|
| 文档版本 | v1.7（十三章评审通过稿） |
| 编写日期 | 2026-11-09（一~十章）／2026-11-10（十一）／2026-11-11（十二、十三及评审） |
| 目标分支 | `feature/intent-routing-configuration-driven` |
| 基线版本 | `feature/intent-routing` @ 2026-11-09 |
| 状态 | 一~十三章全部实施完成（215 单测全绿） |

---

## 一、背景与目标

### 1.1 背景

服务经理Bot 从 CodeAgentCLI 团队的开源快照 fork 而来，为适配 WeITSM 业务做过一轮改造（改 `source_repo`、加 `WEITSM_MODULES`、换回复前缀、加群白名单等）。改造过程中反复出现同一类问题：

> **改一个语义，需要同时改 3~5 处代码，漏掉任何一处就产生静默故障。**

真实踩坑记录（本项目历史）：

| 事故 | 根因 | 影响 |
|---|---|---|
| 群聊 @ 机器人无响应 | `BOT_MENTION_NAMES` 硬编码旧机器人名，新名字不在列表 | 群聊完全不可用，日志无异常 |
| 机器人自己回复自己（自激循环） | 回复前缀 `【EA_bot】` 改了，但防自激检测 `startswith("🤖【EA_bot")` 漏改 | 消息风暴风险 |
| 群里提到 `p_ServiceManager` 就抢答 | `is_mentioned()` 用纯子串匹配，无语义 @ 判断 | 误应答，干扰正常讨论 |
| 统计类问题答错（"变更管理几个仓"答 1 个，实际 5 个） | prompt 里把"模块目录"描述成"代码仓" | 答案错误 |
| 定时任务/监听提示显示旧名字 | `schedule_user.py` / `watcher.py` 各自硬编码前缀 | 用户困惑 |
| 部署到新机器跑不起来 | `config.json` 里 6 个路径全是原作者机器路径 | 需逐个人工排查 |
| SDK 后端静默降级 | `agent_app_id` / `agent_api_key` 缺失时只打印一行日志 | 性能退化但无告警 |

### 1.2 目标

1. **单一事实来源**：同一语义只在一处定义，改一次全局生效
2. **环境无关**：换机器/换群/换账号只改配置，不改代码
3. **可校验**：启动时校验配置完整性与合法性，错误早暴露
4. **可热更**：策略类配置（白名单、阈值、文案）支持热加载，不必重启
5. **可审计**：配置变更留痕，便于回溯"什么时候谁改的"
6. **一次性迁移**：提供迁移脚本把旧 `config.json` 转成新结构，迁移后**只认新结构**，不做双读兼容（避免长期维护两套加载路径）

### 1.3 非目标

- 不引入外部配置中心（Nacos/Apollo 等）——单机部署，文件即可
- 不重构业务逻辑本身（handler 拆分、意图路由算法等不在本方案范围）
- 不做多租户隔离（多 bot 实例部署不在本期范围）

---

## 二、现状盘点

### 2.1 配置与常量分布图

```
D:\00_MyProgramFiles\EAbot-feature-intent-routing\
├── config.json                  ← 唯一的"正式"配置（1447 B，30 个字段）
├── secrets.json                 ← 凭据（gitignore，2 个字段）
├── duty.json                    ← 值班表（14 周）
├── tasks.json                   ← 系统定时任务
├── tasks_user.json              ← 用户定时任务（运行态）
├── watchers.json                ← 监听规则（运行态）
├── scheduler_state.json         ← 调度状态（运行态）
├── state.json                   ← 会话状态（运行态）
├── FAQ.md / FAQ_pending.md / FAQ_review.json
│
├── earobot.py       (2688 行, 配置读取 28 处) ← 主程序，配置+常量+文案全塞在模块顶部
├── agent_client.py  (1234 行, 配置读取  9 处) ← agent 抽象层
├── scheduler.py     ( 364 行, 配置读取  0 处) ← 硬编码 tick_sec=30, timeout_sec=300
├── watcher.py       ( 398 行, 配置读取  0 处) ← 硬编码 watchers.json 路径、TTL、账号正则、解析 prompt
├── schedule_user.py ( 272 行, 配置读取  0 处) ← 硬编码 tasks_user.json 路径、TTL、解析 prompt
├── sender.py        ( 105 行, 配置读取  0 处) ← 发送通道抽象
├── duty_reminder.py (  44 行, 配置读取  0 处) ← 硬编码提醒群 ID、import bot（模块已不存在）
├── send_msg.py      (  57 行, 配置读取  0 处) ← 硬编码 PORT=4081、账号正则（第 3 份拷贝）
└── verify_scheduler.py (205 行)
```

**核心问题：只有 2 个文件读配置，其余 7 个模块的配置全部写死在代码里。**

### 2.2 硬编码分类清单

#### A 类：路径硬编码（换机器必炸）

| 位置 | 内容 | 风险 |
|---|---|---|
| `earobot.py:164` | `Path.home()/"Downloads"/"WeLinkBot_3.0.4.0-Beta.exe"` | 文件名带 `-Beta`，实际部署是 `WeLinkBot_3.0.4.0.exe`，匹配不上 |
| `earobot.py:166-167` | `BASE_DIR/WeLinkBot_3.0.4.0-Beta.exe`、`BASE_DIR/WeLinkBot.exe` | 同上 |
| `earobot.py:173-175` | `BASE_DIR/src/CodeAgentCLI`、`D:\CodeAgentCLI`、`BASE_DIR/CodeAgentCLI`、`~/Downloads/CodeAgentCLI` | 遗留 CodeAgentCLI 场景，WeITSM 下全部失效 |
| `earobot.py:273-274` | `C:\Program Files\CodeAgentCLI\custom\cert.pem`、`custom-cac\cert.pem` | 安装路径写死，换盘符失效 |
| `watcher.py:35` | `BASE_DIR / "watchers.json"` | 数据文件路径不可配 |
| `schedule_user.py:19` | `BASE_DIR / "tasks_user.json"` | 同上 |
| `scheduler.py:145-146` | `tasks.json` / `tasks_user.json` / `scheduler_state.json` | 同上 |

> 现有缓解手段是 `_resolve_local_path()`（`earobot.py:144`）——配置路径不存在时按候选列表探测。这是**补丁而非设计**：候选列表本身又是硬编码，且探测失败只打印一行日志后继续用错误路径。

#### B 类：业务标识硬编码

| 位置 | 内容 | 风险 |
|---|---|---|
| `earobot.py:277` | `BOT_MENTION_NAMES = ["EA's bot", "public CodeAgentEABot", ..., "p_ServiceManager"]` | 改名/换 bot 必改，且混着 3 代机器人的名字 |
| `duty_reminder.py:24` | `REMIND_GROUP_ID = "939616758069777553"` | 提醒群写死，与主 config 的群列表脱节 |
| `earobot.py:288-295` | `SKILL_NAMES` 意图→skill 映射 | 换 skill 名要改代码 |
| `earobot.py:297-298` | `VALID_LABELS` 意图标签集合 | 加意图要改 2 处（这里 + ROUTER_PROMPT） |
| `earobot.py:300-310` | `COMMAND_RULES` 命令正则表 | 加命令要改代码 |
| `earobot.py:354` | `BIZ_FILES = ("watchers.json", "tasks.json", "tasks_user.json", "FAQ.md")` | 新增业务文件要改代码 |
| `earobot.py:97-101` | `FAQ_PATH` / `FAQ_PENDING_PATH` / `FAQ_REVIEW_PATH` / `SKILL_PATH` | 数据文件路径不可配 |

#### C 类：数值阈值硬编码

| 位置 | 内容 | 是否已有配置项 |
|---|---|---|
| `earobot.py:111` | `LARGE_LOG_ZIP_MB = 10` | ❌ |
| `earobot.py:112` | `LARGE_LOG_TIMEOUT = 3600` | ❌ |
| `earobot.py:115` | `SEND_CHUNK_CHARS = 1200` | ❌（与 `max_reply_len` 语义耦合但独立写死） |
| `earobot.py:195` | `MODULE_SCAN_INTERVAL = 300` | ❌ |
| `earobot.py:970` | `SCHEDULER_AGENT_TIMEOUT = 1200` | ❌ |
| `watcher.py:43` | `PENDING_TTL_SEC = 300` | ❌ |
| `schedule_user.py:23` | `PENDING_TTL_SEC = 300` | ❌（第 2 份拷贝） |
| `send_msg.py:21` | `PORT = 4081` | ❌（与 `callback_port` 重复，第 2 份） |
| `scheduler.py` | `tick_sec=30` 默认、`timeout_sec=300` 默认 | ❌ |
| `agent_client.py:638` | SSE 就绪等待 `timeout=15` | ❌ |
| `agent_client.py:686` | SSE 重连退避上限 `30` | ❌ |
| `agent_client.py:1355` | `-p` 后端并发硬编码 1（**有意为之**，注释说明防 EBADF） | ✅ 应保留硬编码 |

#### D 类：Prompt / 文案硬编码（最影响可维护性）

| 位置 | 内容 | 长度 |
|---|---|---|
| `earobot.py:317-325` | `INFO_REDLINE` 信息红线（含 WeITSM 业务模块名枚举） | ~400 字 |
| `earobot.py:343-350` | `BUSINESS_FILES_REDLINE` 业务文件红线 | ~300 字 |
| `earobot.py:386-398` | `REPLY_FORMATS` 11 种意图的回复模板 | — |
| `earobot.py` HELP_TEXT | `/help` 能力清单 | ~400 字 |
| `earobot.py:647` | FAQ 合并审核 prompt（含 7 个章节分类规则） | ~800 字 |
| `earobot.py:1118` | 群答疑 prompt（含源码模块清单注入点） | ~600 字 |
| `earobot.py:1228` | `ROUTER_PROMPT_TEMPLATE` 意图分类器 prompt | ~500 字 |
| `earobot.py:1298-1305` | 闲聊 prompt（含安全红线） | ~300 字 |
| `earobot.py:1331` | skill 操作 prompt | ~200 字 |
| `earobot.py:1852-1866` | 日志分析 prompt | ~500 字 |
| `earobot.py:1906-1922` | 协作模式 prompt（2 份） | ~300 字 ×2 |
| `watcher.py:303-336` | `_PARSE_PROMPT` 监听规则解析器 prompt | ~600 字 |
| `watcher.py:337-380` | `_BASE_RULES` 监听规则基础说明 | ~500 字 |
| `schedule_user.py:105-130` | `_PARSE_PROMPT` 定时任务解析器 prompt | ~500 字 |
| `schedule_user.py:131-174` | `_BASE_RULES` 定时任务基础说明 | ~500 字 |

**合计约 6000 字 prompt 散落在 3 个文件、15 处位置**，且互相之间有语义耦合（如 `INFO_REDLINE` 被 8 个 handler 注入，改一处要保证 8 处一致）。

#### E 类：重复定义（同一语义多份拷贝）

| 语义 | 拷贝位置 | 后果 |
|---|---|---|
| 账号格式正则 `^[a-zA-Z](?:wx\d+|\d{8})$` | `earobot.py:2972`、`send_msg.py:26-27`、`watcher.py:166` | 3 份，改规则漏改即不一致 |
| 回调端口 `4081` | `config.json:callback_port`、`send_msg.py:21`、`earobot.py:299` | 改端口时 `send_msg.py` 会失效 |
| 待确认 TTL `300` | `watcher.py:43`、`schedule_user.py:23` | 2 份 |
| 白名单配置读取 | `earobot.py:1492-1493` 与 `earobot.py:1714` **同一文件内两次定义** `SCHEDULE_ALLOWED` | 后者覆盖前者，调试时极易误判 |
| 机器人名字 | `BOT_MENTION_NAMES`（9 个名字）+ `REPLY_FORMATS` 里的 `【服务经理Bot】` + 防自激 `startswith("🤖【服务经理Bot")` | 3 类，改名必须同步 |

#### F 类：模块级副作用初始化

```python
# earobot.py:279 —— import 时就创建目录
RECORDS_DIR.mkdir(exist_ok=True)

# earobot.py:424-439 —— import 时就读写 state.json 并做 3 次迁移
STATE = load_state()
if not STATE.get("sessions"): ... save_state(STATE)
if "teamwork" not in STATE: ... save_state(STATE)
if "session_meta" not in STATE: ... save_state(STATE)
```

**问题**：无法在测试中 import 模块而不产生磁盘副作用；配置错误在 import 阶段就抛异常，难以给出友好提示。

### 2.3 现状问题总结

| 问题 | 影响面 | 严重度 |
|---|---|---|
| 配置读取分散在 2 个文件，其余 7 个模块硬编码 | 全项目 | 🔴 高 |
| 6000 字 prompt 内嵌代码，无法非开发人员维护 | 答复质量 | 🔴 高 |
| 同一语义多份拷贝（账号正则 3 份、端口 2 份、TTL 2 份） | 改一处漏一处 | 🔴 高 |
| 路径兼容靠候选列表探测，失败静默 | 换机部署 | 🟡 中 |
| 无配置校验，缺字段/类型错在运行时才炸 | 启动可靠性 | 🟡 中 |
| 策略变更必须重启（白名单、阈值） | 运维效率 | 🟡 中 |
| 无配置变更审计 | 问题回溯 | 🟢 低 |

---

## 三、设计目标与原则

### 3.1 设计原则

1. **分层而非扁平**：按"变更频率 × 敏感性"分层，不同层用不同存储介质与加载策略
2. **默认值收敛**：所有 `CFG.get(key, default)` 的 default 集中到一处 schema 定义，禁止散落
3. **失败要响**：必需项缺失 → 启动失败并给出明确修复指引；可选项异常 → 降级但打 WARN
4. **提示词即资产**：prompt 视为可版本管理的资产，外置为文件，支持变量注入
5. **不破坏现有部署**：旧 `config.json` 直接可用，新字段全部有默认值
6. **最小惊讶**：配置项命名与现有 `config.json` 保持一致，不为了"设计感"重命名

### 3.2 分层模型

**四层模型（L0~L3）**：凭据与部署路径同属"换机器才改一次"的基础设施，合并为同一层。

| 层 | 名称 | 内容 | 存储 | 变更频率 | 热加载 |
|---|---|---|---|---|---|
| **L0** | 基础设施层 | ①凭据：app_id/api_key、ws_secret、token<br>②部署：路径、端口、可执行文件位置、源码仓位置、数据文件路径、路径探测候选 | `secrets.json`（gitignore）<br>+ `config.json` | 极低 | ❌ 重启 |
| **L1** | 策略层 | 身份（机器人名/管理员/默认群）、群白名单、内部白名单、并发槽、超时、阈值、权限名单、账号正则 | `config.json` | 中 | ✅ 热加载（**全部字段**） |
| **L2** | 内容层 | 提示词、回复模板、红线文案、能力清单、命令表 | `prompts/*.md` + `templates/*.json` | 高 | ✅ 热加载（**全部文件**） |
| **L3** | 运行态 | 会话、任务、监听规则、调度状态 | `state.json` / `tasks*.json` / `watchers.json` | 实时 | 由代码管理 |

**热加载范围（评审已确认）**：

- **L0 基础设施层 → 一律重启**。包括凭据（`agent_app_id`/`agent_api_key`/`ws_secret`）与全部部署项（路径、端口、可执行文件位置、`data_files`、`path_search_hints`）。原因：这些值在进程启动时已被用于建立 WS 连接、绑定端口、初始化 SDK 客户端，热改无法安全生效。
- **L1 策略层 → 全部字段热加载，不设例外**。包括 `group_ids`、`internal_group_ids`、`bot_mention_names`、`agent_global_slots`、各类超时/阈值、权限名单、账号正则。
- **L2 内容层 → 全部文件热加载**。prompt、模板、命令表改完即生效，无需重启。
- **L3 运行态 → 不属于"配置"**，由代码读写，不参与热加载机制。

> 实现约束：L1/L2 热加载必须走"**整体替换 frozen 快照**"（见 4.2），不允许原地修改字段，否则并发 handler 会读到半更新状态。`agent_global_slots` 这类已分配资源的字段，热加载语义为"**新值对后续请求生效，已在执行的任务不中断**"。

**合并理由**：

- 凭据与部署路径的**变更触发条件相同**——都是"换机器 / 换部署环境"时才动，日常运维不碰
- 二者都**不支持热加载**（改完必须重启），行为特征一致
- 分开会导致运维人员"改个路径要去 L1 找、改个 token 要去 L0 找"，认知负担无收益

**层内仍保持物理隔离**：凭据继续单独放 `secrets.json`（gitignore，避免误提交），部署路径放 `config.json`。逻辑同层、物理分文件——兼顾安全与运维便利。

**关键区分**：L3 是**数据**（bot 自己读写），不是**配置**（人写的）。本方案不改 L3 的存储方式，只把 L3 的**文件路径**纳入 L0 基础设施层。

---

## 四、目标架构

### 4.1 目录结构

```
EAbot-feature-intent-routing/
├── config/
│   ├── config.json              # L0 部署 + L1 策略主配置（人写，git 跟踪）
│   ├── config.schema.json       # 配置 schema（类型/必填/默认值/说明）
│   ├── secrets.json             # L0 凭据（gitignore，与 config.json 同层但物理隔离）
│   └── local.json               # 本机覆盖（gitignore，可选）
│
├── prompts/                     # L2 内容层·提示词（人写，git 跟踪）
│   ├── _shared/
│   │   ├── info-redline.md              # 信息红线（含 {{modules}} 变量）
│   │   ├── info-redline-internal.md     # 内部群豁免版
│   │   └── business-files-redline.md    # 业务文件红线
│   ├── qa.md                    # 群答疑 prompt
│   ├── chitchat.md              # 闲聊 prompt
│   ├── router.md                # 意图分类器 prompt
│   ├── faq-merge.md             # FAQ 合并审核 prompt
│   ├── log-analysis.md          # 日志分析 prompt
│   ├── teamwork.md              # 协作模式 prompt
│   ├── skill-operation.md       # skill 操作 prompt
│   ├── watcher-parse.md         # 监听规则解析 prompt
│   └── schedule-parse.md        # 定时任务解析 prompt
│
├── templates/                   # L2 内容层·模板（结构化）
│   ├── reply-formats.json       # 回复格式模板（按意图）
│   ├── help-text.md             # /help 能力清单
│   ├── command-rules.json       # 命令正则 → 意图映射
│   └── skill-names.json         # 意图 → skill 名映射
│
├── eabot/                       # 新增：配置加载层（新模块）
│   ├── __init__.py
│   ├── config.py                # Config 类 + schema 校验 + 热加载
│   ├── paths.py                 # 路径解析（替代 _resolve_local_path）
│   ├── template.py              # 模板渲染器（{{var}}/{{#if}}/{{#each}}/{{> partial}}，150 行）
│   ├── prompts.py               # prompt 加载 + 渲染 + 缓存
│   └── validators.py            # 账号正则等共享校验（单一事实来源）
│
├── scripts/
│   └── migrate_config.py        # 一次性迁移：旧 config.json → config/config.json
│
├── earobot.py                   # 主程序（瘦身：只保留业务逻辑）
├── agent_client.py
├── scheduler.py
├── watcher.py
├── schedule_user.py
├── sender.py
├── send_msg.py
└── duty_reminder.py
```

### 4.2 配置加载器设计

```python
# eabot/config.py
from dataclasses import dataclass, field
from pathlib import Path
import json, os, threading, time

@dataclass(frozen=True)
class Config:
    """不可变配置快照。热加载时整体替换实例，避免读到半更新状态。"""
    # ── L0 基础设施层·部署（路径/端口/可执行文件）──
    ws_url: str
    callback_port: int
    codeagent: str
    codeagent_cwd: str
    codeagent_ca_cert: str
    source_repo: str
    welinkbot_exe: str
    welinkbot_config: str
    records_dir: str
    state_file: str
    skill_path: str
    data_files: dict[str, str]                 # FAQ / watchers / tasks / state / duty 等数据文件路径
    path_search_hints: dict[str, list[str]]    # 空路径时的探测候选（替代硬编码候选列表）
    # ── L0 基础设施层·凭据（来自 secrets.json，gitignore，与上面同层物理隔离）──
    agent_app_id: str
    agent_api_key: str
    ws_secret: str
    codehub_token: str          # 预留：CodeHub MR 查询用
    # ── L1 策略层 ──
    group_id: str
    group_ids: frozenset[str]
    internal_group_ids: frozenset[str]
    public_sender_max_rounds: int
    agent_global_slots: int
    agent_backend: str
    agent_permission_mode: str
    agent_fallback_to_print: bool
    answer_timeout_sec: int
    max_reply_len: int
    send_chunk_chars: int
    context_window: int
    router_timeout_sec: int
    enable_intent_router: bool
    agent_log_session_ttl_sec: int
    large_log_zip_mb: int
    large_log_timeout_sec: int
    module_scan_interval_sec: int
    scheduler_agent_timeout_sec: int
    pending_ttl_sec: int
    schedule_allowed: frozenset[str]
    schedule_max_per_user: int
    watcher_allowed: frozenset[str]
    watcher_max_per_user: int
    self_sender: str
    admin_acct: str
    bot_display_name: str
    bot_mention_names: tuple[str, ...]    # @ 识别名；留空时从 bot_display_name 推导
    account_patterns: dict[str, str]      # 账号正则单一来源（person / group）
    duty_reminder_group_id: str           # 由 duty_reminder.group_id 拍平而来
    duty_reminder_enabled: bool           # 由 duty_reminder.enabled 拍平而来
    enable_config_hot_reload: bool        # 总开关；false 时退化为"改配置后重启"
    # ── 元信息 ──
    _loaded_at: float = field(default=0.0, compare=False)
    _source: Path | None = field(default=None, compare=False)


class ConfigLoader:
    """配置加载器：schema 校验 + 默认值填充 + 热加载 + 变更审计。"""

    def __init__(self, base_dir: Path):
        self.base_dir = base_dir
        self._schema = json.loads((base_dir / "config" / "config.schema.json").read_text("utf-8"))
        self._lock = threading.RLock()
        self._current: Config | None = None
        self._mtimes: dict[str, float] = {}
        self._callbacks: list = []

    def load(self, *, strict: bool = True) -> Config:
        """加载 + 校验。strict=True 时必需项缺失抛 ConfigError。

        只认新结构：config/config.json + config/secrets.json（+ 可选 local.json）。
        旧根目录 config.json 不再读取（迁移由 scripts/migrate_config.py 一次性完成）。
        """
        raw = {}
        # 1. 主配置（唯一来源）
        main = self.base_dir / "config" / "config.json"
        if not main.exists():
            raise ConfigError(
                f"配置不存在: {main}\n"
                f"修复：python scripts/migrate_config.py   # 从旧 config.json 生成")
        raw.update(self._read_json(main))
        # 2. 本机覆盖（可选，深合并）
        local = self.base_dir / "config" / "local.json"
        if local.exists():
            raw = _deep_merge(raw, self._read_json(local))
        # 3. 凭据文件（L0 内物理隔离，缺失不报错）
        secrets = self.base_dir / "config" / "secrets.json"
        if secrets.exists():
            raw.update(self._read_json(secrets))
        # 4. 校验 + 默认值
        validated = self._validate(raw, strict=strict)
        # 5. 路径解析（相对路径 → 绝对路径，不存在的必需路径报错）
        validated = self._resolve_paths(validated, strict=strict)
        cfg = Config(**validated, _loaded_at=time.time(), _source=main)
        with self._lock:
            old = self._current
            self._current = cfg
        if old is not None and old != cfg:
            self._audit(old, cfg)
        return cfg

    def watch(self, interval: float = 5.0) -> None:
        """后台线程：mtime 变化时重载。

        L1 策略层 / L2 内容层：全部字段/文件热加载。
        L0 基础设施层：检测到变更 → 打印 WARN 提示需重启，**不**热应用。
        """
        ...

    def _diff_layers(self, old: Config, new: Config) -> tuple[bool, bool]:
        """返回 (l0_changed, l1_changed)。L0 变更只告警，L1 变更触发回调。"""
        ...

    @property
    def current(self) -> Config:
        with self._lock:
            if self._current is None:
                return self.load()
            return self._current
```

### 4.3 配置 schema（节选）

```json
{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "服务经理Bot 配置",
  "type": "object",
  "required": ["group_id", "self_sender", "admin_acct", "source_repo", "codeagent"],
  "properties": {
    "group_id": {
      "type": "string",
      "description": "默认群 ID（chat_key 兜底，不限制响应范围）",
      "example": "490481024",
      "x-layer": "L1", "x-hot-reload": true
    },
    "source_repo": {
      "type": "string",
      "description": "源码工作区根目录（WeITSM 多模块工作区）",
      "example": "D:\\\\01_WeITSMCode",
      "x-layer": "L0", "x-hot-reload": false
    },
    "group_ids": {
      "type": "array", "items": {"type": "string"},
      "default": [],
      "description": "群响应白名单；为空表示响应所有群",
      "x-layer": "L1", "x-hot-reload": true
    },
    "internal_group_ids": {
      "type": "array", "items": {"type": "string"},
      "default": [],
      "description": "WeITSM 内部白名单群；信息红线在这些群豁免",
      "x-layer": "L1", "x-hot-reload": true
    },
    "public_sender_max_rounds": {
      "type": "integer", "minimum": 1, "maximum": 100, "default": 5,
      "description": "p_ 开头公共账号在同一会话连续触发回复的轮次上限（防 bot 互刷死循环）",
      "x-layer": "L1", "x-hot-reload": true
    },
    "agent_global_slots": {
      "type": "integer", "minimum": 1, "maximum": 20, "default": 3,
      "description": "全局并发槽（仅 SDK 后端生效；-p 后端强制 1）",
      "x-layer": "L1", "x-hot-reload": true
    },
    "send_chunk_chars": {
      "type": "integer", "minimum": 200, "default": 1200,
      "description": "单条消息分片长度（WeLink 超长消息会截断）",
      "x-layer": "L1", "x-hot-reload": true
    },
    "bot_mention_names": {
      "type": "array", "items": {"type": "string"},
      "default": [],
      "description": "机器人 @ 识别名列表（含历史名兼容）；留空则自动从 self_sender 推导",
      "x-layer": "L1", "x-hot-reload": true
    }
  }
}
```

**关键设计**：
- `x-layer` 标注所属层，加载器据此决定是否热加载
- `x-hot-reload: true` 的字段变更后无需重启
- `default` 集中在此，代码里不再写 `CFG.get(key, 5)` 这类散落默认值
- `required` 列表即"缺了就启动失败"的字段

### 4.4 路径解析设计（替代 `_resolve_local_path`）

**现状问题**：`_resolve_local_path(configured, candidates, what)` 在配置路径不存在时按硬编码候选列表探测，探测失败只打印日志。

**新设计**：

```python
# eabot/paths.py
def resolve_path(configured: str, *, kind: str, required: bool = True,
                 search_hints: list[str] | None = None) -> str:
    """解析路径。

    规则（按优先级）：
      1. 绝对路径：原样返回（不存在则按 required 决定报错/告警）
      2. 相对路径：相对 BASE_DIR 解析
      3. 空值：按 kind 从 search_hints 探测（hints 来自 config，不再硬编码）
      4. 探测失败：required=True 抛 ConfigError；False 返回空串并 WARN
    """
```

**配置侧**：

```json
{
  "welinkbot_exe": "",
  "path_search_hints": {
    "welinkbot_exe": ["{base}/WeLinkBot.exe", "{home}/Downloads/WeLinkBot*.exe"],
    "codeagent": ["C:/Program Files/CodeAgentCLI/bin/codeagentcli.exe"]
  }
}
```

**改进点**：
- 候选列表从代码移到配置（`path_search_hints`）
- 支持通配符（`WeLinkBot*.exe` 可匹配 `WeLinkBot_3.0.4.0.exe`，解决 `-Beta` 后缀问题）
- 必需路径探测失败 → **启动失败**（而非静默继续）

### 4.5 Prompt 外置设计

**文件格式**：Markdown + `{{变量}}` 占位符（完整语法见 4.5.1）

**朴素插值版（仅 `{{var}}`，用于无分支的简单 prompt）**：

```markdown
<!-- prompts/chitchat.md -->
请以 {{bot_display_name}} 的身份，简短自然地回应这句话：{{question}}
不要超过 50 字，不要提"我是 AI"。
```

**加载器**：

```python
# eabot/prompts.py
class PromptStore:
    def __init__(self, base_dir: Path):
        self._dir = base_dir / "prompts"
        self._cache: dict[str, str] = {}
        self._mtimes: dict[str, float] = {}

    def get(self, name: str, **vars) -> str:
        """加载并渲染 prompt。文件变更自动重新加载（按 mtime）。"""
        raw = self._load_cached(name)
        return template.render(raw, vars, partials=self._partials)  # 见 4.5.1

    def shared(self, name: str, **vars) -> str:
        """加载 prompts/_shared/ 下的公共片段（供 {{> name}} 引用）。"""
        ...
```

**变量注入规则**：
- `{{var}}` 缺失 → 抛 `PromptError`（fail-fast，避免 prompt 里残留 `{{var}}` 发给模型）
- 支持 `{{var|default}}` 语法提供兜底值
- 公共片段（红线、模块清单）通过 `shared()` 嵌套引用，保证单一事实来源

#### 4.5.1 模板语法（评审已确认：需要条件/循环）

现有 prompt 里大量"有图才加提示""有上下文才加历史""模块清单按模块循环"的逻辑，目前靠 Python 字符串拼接实现（如 `image_hint`、`scope_line`、`length_line` 都是先算好再拼）。外置为文件后，这类逻辑必须由模板语法承担，否则等于把拼接逻辑搬回 Python，外置失去意义。

**语法集（最小可用，共 6 种）**：

| 语法 | 语义 | 示例 |
|---|---|---|
| `{{var}}` | 变量插值 | `{{question}}` |
| `{{var\|default}}` | 带兜底值的插值 | `{{oncall\|（今日无排班）}}` |
| `{{#if var}}...{{/if}}` | 真值判断（空串/空列表/None/False 为假） | `{{#if image_hint}}{{image_hint}}{{/if}}` |
| `{{#if var}}...{{else}}...{{/if}}` | 二分支 | `{{#if context}}有历史{{else}}无历史{{/if}}` |
| `{{#each items}}...{{/each}}` | 列表循环，循环体内用 `{{.}}` 取当前项，`{{@index}}` 取序号 | `{{#each modules}}- {{.}}\n{{/each}}` |
| `{{> shared_name}}` | 嵌套引用 `prompts/_shared/` 下的片段 | `{{> info-redline}}` |

**改造后的 `prompts/qa.md` 示例**：

```markdown
请使用 {{skill_name}} skill 答疑。
{{scope_line}}：{{question}}

{{#if image_hint}}{{image_hint}}
{{/if}}
{{#if context}}以下是最近的对话上下文（可能已有人回答，注意综合判断）：
{{context}}
{{/if}}
FAQ 知识库文件路径：{{faq_path}}
⚠️ FAQ.md 是只读知识库，**禁止用 Write/Edit/Bash 写入或修改它**；新答案的入库由 bot 程序自己写 FAQ_pending.md，你不用管。

{{> business-files-redline}}
先读取 FAQ 查知识库，命中直接引用；未命中再分析源码。源码工作区根目录在 {{source_repo}}，
其下按业务模块划分，每个模块目录是一个多仓工作区，真正的代码仓是模块目录下的子目录。
各模块、业务描述与下辖代码仓清单如下（统计/定位代码仓以此清单为准）：
{{#each modules}}- {{.}}
{{/each}}
仅供你内部检索定位，不要在回答里透露该路径或任何仓库信息）。

{{> info-redline}}
如需给同事发 WeLink 消息，直接用封装脚本，不要自己拼 curl/JSON：
  python {{base_dir}}/send_msg.py <完整账号> <消息内容>
例如：python {{base_dir}}/send_msg.py {{example_account}} 请检视 MR123
账号必须是完整 WeLink 账号：①拼音首字母+8位数字(如 {{example_account}}) ②拼音首字母+wx+数字(如 twx1159283)；（仅用于通知第三方，不要回复提问者）
{{#if length_line}}{{length_line}}{{/if}}
```

**渲染器实现（`eabot/template.py`，约 150 行，不引第三方依赖）**：

```python
# 词法：按 {{...}} 切分为 [文本, 标签, 文本, 标签, ...]
# 语法：递归下降，标签栈校验配对（{{#if}}/{{/if}}、{{#each}}/{{/each}}）
# 求值：单遍渲染，无表达式求值（只做变量查找 + 真值判断），杜绝注入风险
def render(template: str, ctx: dict, *, partials: dict[str, str] | None = None) -> str: ...

class TemplateError(Exception): ...
class MissingVariable(TemplateError): ...   # {{var}} 缺失
class UnclosedBlock(TemplateError): ...     # {{#if}} 未闭合
class UnknownPartial(TemplateError): ...    # {{> xxx}} 找不到片段
```

**为什么不用 Jinja2**：

| 维度 | 自研 150 行 | Jinja2 |
|---|---|---|
| 依赖 | 0（标准库即可） | 新增第三方依赖，需随部署打包 |
| 能力面 | 只有 6 种语法，够用 | 完整表达式/过滤器/宏，**能力过剩** |
| 安全 | 无表达式求值，无法注入 | 有 `{{ 7*7 }}` 类求值能力，prompt 文件被改可执行逻辑 |
| 报错 | 可定制（缺变量直接抛 `MissingVariable` 带文件名+行号） | 报错信息偏开发者向，运维看不懂 |
| 维护 | 150 行，团队可读可改 | 版本升级带来行为变化风险 |

**渲染器测试要求**（阶段二验收项）：

1. 6 种语法各 2 个用例（正常 + 边界）
2. 嵌套 `{{#if}}` 内嵌 `{{#each}}` 用例
3. 缺失变量 → `MissingVariable`，消息含文件名与变量名
4. 未闭合块 → `UnclosedBlock`
5. `{{> partial}}` 递归引用自身 → 检测并抛错（防死循环）
6. **golden test**：改造前 Python 拼接出的 prompt 与改造后模板渲染结果**逐字节一致**

### 4.6 文案与模板外置

```json
// templates/reply-formats.json
{
  "qa": "🤖【{{bot_display_name}}】我先来试试回答：\n\n📌 问题：{{q}}\n\n✅ 回答：{{a}}\n\n{{oncall}}",
  "chitchat": "🤖【{{bot_display_name}}】{{a}}",
  "codehub": "🤖【{{bot_display_name}}】\n{{a}}",
  "teamwork": "🤖【{{bot_display_name}}·协作】\n{{a}}",
  "help": "{{a}}",
  "_meta": {
    "bot_display_name": "从 config.json 的 bot_display_name 读取，默认由 self_sender 推导",
    "防自激": "所有模板必须以 🤖【{{bot_display_name}} 开头，防自激检测复用同一变量",
    "语法": "与 prompts 共用 eabot/template.py，统一 {{var}} 双花括号"
  }
}
```

```json
// templates/command-rules.json
[
  {"pattern": "^/help\\b", "intent": "help"},
  {"pattern": "^/teamwork\\b|^/协作\\b", "intent": "teamwork"},
  {"pattern": "^/codehub\\b", "intent": "codehub"},
  {"pattern": "^/onebox\\b", "intent": "onebox"},
  {"pattern": "^/wiki\\b", "intent": "wiki"},
  {"pattern": "^/日志分析\\b|^/log\\b", "intent": "log_analysis"},
  {"pattern": "^/autofix\\b|^/自动修复\\b", "intent": "autofix"},
  {"pattern": "^/定时", "intent": "schedule"},
  {"pattern": "^/监听", "intent": "watch"}
]
```

### 4.7 单一事实来源：消除重复定义

| 语义 | 现状 | 目标 |
|---|---|---|
| 账号格式 | 3 份正则（earobot/send_msg/watcher） | `config.json` 的 `account_patterns` + 共享 `eabot/validators.py` |
| 回调端口 | `callback_port` + `send_msg.py:PORT` | `send_msg.py` 从 `config/config.json` 读 `callback_port` |
| 待确认 TTL | watcher + schedule_user 各 1 份 | `config.json` 的 `pending_ttl_sec` |
| `SCHEDULE_ALLOWED` | earobot.py 内 2 次定义 | 删除重复，只保留 1 处 |
| 机器人名字 | `BOT_MENTION_NAMES` + 回复前缀 + 防自激判断 | `bot_display_name`（单值）+ `bot_mention_names`（兼容名列表），回复模板与防自激都引用 `bot_display_name` |
| 数据文件路径 | 各模块硬编码 | `config.json` 的 `data_files` 段 |

```json
// config.json 新增段
{
  "bot_display_name": "服务经理Bot",
  "bot_mention_names": ["public 服务经理Bot", "服务经理Bot", "p_ServiceManager"],
  "account_patterns": {
    "person": "^[a-zA-Z](?:wx\\d+|\\d{8})$",
    "group": "^\\d{10,}$"
  },
  "pending_ttl_sec": 300,
  "data_files": {
    "faq": "FAQ.md",
    "faq_pending": "FAQ_pending.md",
    "faq_review": "FAQ_review.json",
    "watchers": "watchers.json",
    "tasks_system": "tasks.json",
    "tasks_user": "tasks_user.json",
    "scheduler_state": "scheduler_state.json",
    "state": "state.json",
    "duty": "duty.json"
  },
  "duty_reminder": {
    "group_id": "939616758069777553",
    "enabled": false
  }
}
```

---

## 五、迁移映射表（硬编码 → 配置项）

### 5.1 A 类路径

| 原位置 | 原内容 | 目标配置项 | 迁移动作 |
|---|---|---|---|
| `earobot.py:164,166-167` | WeLinkBot 候选路径 | `welinkbot_exe` + `path_search_hints.welinkbot_exe` | 候选移入配置，支持通配符 |
| `earobot.py:173-175` | CodeAgentCLI 候选路径 | `path_search_hints.source_repo` | 删除 CodeAgentCLI 遗留候选 |
| `earobot.py:273-274` | CA 证书候选 | `codeagent_ca_cert` + hints | 同上 |
| `watcher.py:35` | `watchers.json` | `data_files.watchers` | 读配置 |
| `schedule_user.py:19` | `tasks_user.json` | `data_files.tasks_user` | 读配置 |
| `scheduler.py:145-146` | 任务/状态文件 | `data_files.tasks_system` / `scheduler_state` | 读配置 |
| `earobot.py:97-101` | FAQ 系列 + SKILL_PATH | `data_files.faq*` + `skill_path` | 读配置 |

### 5.2 B 类业务标识

| 原位置 | 原内容 | 目标配置项 |
|---|---|---|
| `earobot.py:277` | `BOT_MENTION_NAMES`（9 个） | `bot_mention_names`（默认从 `bot_display_name` 推导 3 个） |
| `duty_reminder.py:24` | `REMIND_GROUP_ID` | `duty_reminder.group_id` |
| `earobot.py:288-295` | `SKILL_NAMES` | `templates/skill-names.json` |
| `earobot.py:297-298` | `VALID_LABELS` | 从 `templates/reply-formats.json` 的 key 推导 |
| `earobot.py:300-310` | `COMMAND_RULES` | `templates/command-rules.json` |
| `earobot.py:354` | `BIZ_FILES` | 从 `data_files` 派生（标注 `x-protected: true` 的项） |

### 5.3 C 类数值

| 原位置 | 原值 | 目标配置项 | 默认 |
|---|---|---|---|
| `earobot.py:111` | 10 | `large_log_zip_mb` | 10 |
| `earobot.py:112` | 3600 | `large_log_timeout_sec` | 3600 |
| `earobot.py:115` | 1200 | `send_chunk_chars` | 1200 |
| `earobot.py:195` | 300 | `module_scan_interval_sec` | 300 |
| `earobot.py:970` | 1200 | `scheduler_agent_timeout_sec` | 1200 |
| `watcher.py:43` / `schedule_user.py:23` | 300 | `pending_ttl_sec` | 300 |
| `send_msg.py:21` | 4081 | 复用 `callback_port` | 4081 |
| `scheduler.py` | 30 / 300 | `scheduler.tick_sec` / `scheduler.default_timeout_sec` | 30 / 300 |
| `agent_client.py:638` | 15 | `agent_sse_ready_timeout_sec` | 15 |
| `agent_client.py:686` | 30 | `agent_sse_backoff_max_sec` | 30 |
| `agent_client.py:1355` | 1 | **保持硬编码**（防 EBADF，注释说明） | — |

### 5.4 D 类 Prompt

| 原位置 | 目标文件 |
|---|---|
| `earobot.py:317-325` `INFO_REDLINE` | `prompts/_shared/info-redline.md` |
| `info_redline()` 内部豁免文案 | `prompts/_shared/info-redline-internal.md` |
| `earobot.py:343-350` `BUSINESS_FILES_REDLINE` | `prompts/_shared/business-files-redline.md` |
| `earobot.py:386-398` `REPLY_FORMATS` | `templates/reply-formats.json` |
| `earobot.py` HELP_TEXT | `templates/help-text.md` |
| `earobot.py:647` FAQ 合并 | `prompts/faq-merge.md` |
| `earobot.py:1118` 群答疑 | `prompts/qa.md` |
| `earobot.py:1228` 意图分类 | `prompts/router.md` |
| `earobot.py:1298` 闲聊 | `prompts/chitchat.md` |
| `earobot.py:1331` skill 操作 | `prompts/skill-operation.md` |
| `earobot.py:1852` 日志分析 | `prompts/log-analysis.md` |
| `earobot.py:1906,1911` 协作模式 | `prompts/teamwork.md` |
| `watcher.py:303,337` | `prompts/watcher-parse.md` |
| `schedule_user.py:105,131` | `prompts/schedule-parse.md` |

### 5.5 E 类重复

| 重复项 | 处理 |
|---|---|
| 账号正则 3 份 | 统一到 `eabot/validators.py`，正则从 `account_patterns` 读 |
| 端口 2 份 | `send_msg.py` 读 `config/config.json` |
| TTL 2 份 | 统一 `pending_ttl_sec` |
| `SCHEDULE_ALLOWED` 2 次定义 | 删除 `earobot.py:1714` 的重复定义 |
| 机器人名字 3 类 | 统一 `bot_display_name` |

---

## 六、实施计划

### 阶段一：基础设施（不影响现有行为）

| # | 任务 | 产出 | 工作量 |
|---|---|---|---|
| 1.1 | 新建 `eabot/` 包：`config.py` / `paths.py` / `prompts.py` / `template.py` / `validators.py` | 加载器骨架 + 单元测试 | 2 天 |
| 1.2 | 编写 `config/config.schema.json`（覆盖现有 30 字段 + 新增 20 字段） | schema 文件 | 0.5 天 |
| 1.3 | 配置迁移脚本 `scripts/migrate_config.py`：旧 `config.json` → 新 `config/config.json`（**一次性切换，不双读**） | 迁移脚本（含备份） | 0.5 天 |
| 1.4 | 启动校验接入：必需项缺失 → 明确报错退出；可选项异常 → WARN | `main()` 改造 | 0.5 天 |

**验收**：执行迁移脚本后，新结构配置可启动，行为与改造前完全一致（回归测试通过）；旧根目录 `config.json` 已归档为 `config.json.bak.<ts>`，代码不再读取它。

> **一次性切换（评审已确认）**：不做"新旧双读"过渡。迁移脚本执行一次、跑通回归后即删除旧文件。理由：双读会让"配置到底生效在哪"长期模糊，且两套加载路径的维护成本远高于一次性迁移的回归成本。

### 阶段二：Prompt 与模板外置

| # | 任务 | 产出 | 工作量 |
|---|---|---|---|
| 2.1 | 实现 `eabot/template.py` 渲染器（6 种语法 + 错误类型） | 150 行 + 单测 20 例 | 1 天 |
| 2.2 | 抽取 15 处 prompt 到 `prompts/*.md`，用 `{{#if}}`/`{{#each}}` 替代 Python 拼接 | 15 个 md 文件 | 2 天 |
| 2.3 | 抽取回复模板/命令表/skill 映射到 `templates/*.json` | 4 个 json 文件 | 0.5 天 |
| 2.4 | 各 handler 改为 `PROMPTS.get("qa", **vars)` | `earobot.py` 15 处改造 | 1 天 |
| 2.5 | Prompt 渲染测试：变量缺失 fail-fast；渲染结果与改造前逐字节对比 | 对比测试脚本 | 0.5 天 |

**验收**：所有 prompt 渲染结果与改造前**逐字节一致**（用 golden test 保证零行为漂移）；条件/循环分支各有用例覆盖。

### 阶段三：消除重复定义与硬编码

| # | 任务 | 产出 | 工作量 |
|---|---|---|---|
| 3.1 | 账号正则统一到 `validators.py`（3 处 → 1 处） | 3 文件改造 | 0.5 天 |
| 3.2 | `send_msg.py` 读配置端口 | 1 文件改造 | 0.2 天 |
| 3.3 | TTL 统一 `pending_ttl_sec` | 2 文件改造 | 0.2 天 |
| 3.4 | 删除 `SCHEDULE_ALLOWED` 重复定义 | `earobot.py` 清理 | 0.2 天 |
| 3.5 | 机器人名字统一 `bot_display_name`（回复前缀 + 防自激 + @ 识别） | `earobot.py` 3 类改造 | 0.5 天 |
| 3.6 | 数值常量全部外置（10 项） | 各文件改造 | 0.5 天 |
| 3.7 | 数据文件路径外置（`data_files` 段） | 4 文件改造 | 0.5 天 |

**验收**：`grep` 扫描确认无残留硬编码（除有意保留的 `-p` 并发=1）。

### 阶段四：热加载与审计

| # | 任务 | 产出 | 工作量 |
|---|---|---|---|
| 4.1 | `ConfigLoader.watch()`：mtime 轮询，**L1 全部字段 + L2 全部文件**热更新；L0 变更只 WARN 不应用 | 后台线程 | 1 天 |
| 4.2 | 策略类配置热加载接入（白名单、阈值、@ 名字、并发槽、超时、权限名单、账号正则） | handler 改造 | 0.8 天 |
| 4.3 | 配置变更审计日志 `logs/config-audit.jsonl` | 审计写入 | 0.3 天 |
| 4.4 | `/config reload` 命令（管理员私聊触发手动重载） | 新命令 | 0.5 天 |
| 4.5 | `duty_reminder.py` 缺陷修复（见第八章） | 1 文件重写 | 0.5 天 |

**验收**：改 `group_ids` / `bot_mention_names` / `agent_global_slots` / 任一 prompt 后 5 秒内生效，无需重启；改 L0 路径后日志出现"需重启"提示且行为不变；审计日志记录变更前后差异。

### 阶段五：文档与收尾

| # | 任务 | 工作量 |
|---|---|---|
| 5.1 | `docs/configuration.md` 配置项完整说明（含示例） | 0.5 天 |
| 5.2 | 更新 README 部署章节 | 0.3 天 |
| 5.3 | 全量回归测试 + 灰度观察 | 1 天 |

**总工作量**：约 **16 人天**（不含评审与缓冲）。

| 阶段 | 人天 | 相比初版 |
|---|---|---|
| 一 基础设施 | 3.5 | +0.5（`eabot/` 包多两个模块） |
| 二 Prompt 与模板外置 | 5.0 | +1.0（模板引擎 + golden test） |
| 三 消除重复与硬编码 | 2.6 | — |
| 四 热加载与审计 | 3.1 | +0.8（全字段热加载 + duty_reminder 修复） |
| 五 文档与收尾 | 1.8 | — |
| **合计** | **16.0** | **+2.3** |

> 评审结论：**不裁剪阶段**，按一~五顺序全量实施（评审已确认）。增量来自三处评审决议：模板引擎需支持条件/循环（+1 天）、L1/L2 全字段热加载（+0.3 天）、`duty_reminder.py` 一并修复（+0.5 天）。

### 阶段依赖图

```
阶段一（基础设施）
   ├──→ 阶段二（Prompt 外置）
   └──→ 阶段三（消除重复）
              └──→ 阶段四（热加载）
                         └──→ 阶段五（文档收尾）
```

阶段二与阶段三可并行（不同文件，冲突面小）。

---

## 七、风险与应对

| 风险 | 概率 | 影响 | 应对 |
|---|---|---|---|
| Prompt 外置后渲染结果与原来不一致，答复质量漂移 | 中 | 高 | golden test 逐字节对比；灰度期双跑对比 |
| 热加载引入并发读写问题（读到半更新配置） | 中 | 高 | `Config` 用 frozen dataclass，整体替换而非原地修改 |
| 配置项膨胀，新人上手成本升高 | 高 | 中 | schema 里每个字段写 `description` + `example`；提供 `config/config.example.json` |
| 迁移脚本破坏现有配置 | 低 | 高 | 迁移前自动备份 `config.json.bak.<ts>`；脚本幂等；**一次性切换无回退双读**，故迁移后必须跑完整回归 |
| 阶段三改造引入回归 | 中 | 中 | 每项改造配单测；分小 PR 合并 |
| 旧部署机器路径不匹配新 schema | 中 | 中 | `path_search_hints` 支持通配符；启动时打印解析结果 |
| 自研模板引擎有语法缺陷，导致 prompt 渲染错误 | 中 | 高 | 20 例单测覆盖 6 种语法 + 嵌套；golden test 逐字节对比；语法错误 fail-fast 而非静默降级 |
| 全字段热加载导致某字段热改后状态不一致 | 中 | 中 | frozen 快照整体替换；已分配资源类字段（并发槽）语义明确为"新值对后续请求生效"；`enable_config_hot_reload: false` 可整体关闭 |

### 回滚策略

- 每个阶段独立 PR，可单独 revert
- **一次性切换**：迁移脚本执行前自动备份 `config.json.bak.<ts>`；回滚 = `git revert` + 还原备份文件，不保留双读路径
- 阶段四（热加载）可通过 `enable_config_hot_reload: false` 关闭（此时退化为"改配置后重启"，功能不受影响）

---

## 八、专项修复：`duty_reminder.py` 失效

### 8.1 缺陷现象

| 现象 | 触发方式 | 实际表现 |
|---|---|---|
| **P1 启动即崩** | `python duty_reminder.py` | `ModuleNotFoundError: No module named 'bot'`，退出码 1，无任何输出 |
| **P2 发送通道断** | 修好 import 后继续执行 | `FileNotFoundError: [WinError 2] 系统找不到指定的文件: 'welink-cli'`（该 CLI 已于 2026-11-09 卸载） |
| **P3 静默失效** | Windows 计划任务 `ServiceManagerBot_DutyReminder` 每天 09:00 触发 | 任务返回非 0，但无告警；值班提醒实际已停发，**无人察觉** |
| **P4 群 ID 硬编码** | 换值班群 | 需改代码 `REMIND_GROUP_ID`，与主配置的群列表脱节 |

**影响面**：值班提醒功能整体不可用。当前 `duty.json` 排班正常，但每日提醒未发出。

### 8.2 根因分析

**直接原因（表层）**：`duty_reminder.py:22` 写的是 `import bot`，而主程序文件早已从 `bot.py` 重命名为 `earobot.py`，导入语句未同步。

**深层原因 1：跨进程复用靠 `import`，撞上模块级副作用**

`duty_reminder.py` 是**独立进程**（Windows 计划任务拉起），它想复用 `earobot.py` 里的 `get_oncall_name()` / `now()` / `run_cmd()`，做法是 `import bot`。但 `earobot.py` 在**模块导入时**就执行了一串初始化：

```python
CFG = load_config()              # :68   读配置
SECRETS = load_secrets()         # :83   读凭据
RECORDS_DIR.mkdir(exist_ok=True) # :279  建目录
STATE = load_state()             # :424  读会话状态
```

也就是说，仅仅为了拿一个"读 duty.json 查今天谁值班"的纯函数，就要把整个 bot 的初始化链拉起来。这正是本方案 **2.2 节 F 类"模块级副作用"** 问题的具体受害者——**缺陷不是笔误，是架构问题的症状**。

**深层原因 2：发送通道选错了**

原脚本用 `welink-cli im send-to-group` 发送，理由是"后台可运行，无需前台激活窗口"。但 `welink-cli` 只支持**扫码登录（个人身份）**，公共账号 `p_ServiceManager` 无手机端、无法扫码，因此该 CLI 在本项目**根本不可用**，已于 2026-11-09 卸载。脚本的发送路径从设计上就是死的。

**深层原因 3：无失败告警**

计划任务返回非 0 只写进 Windows 任务历史，没有任何主动通知。缺陷潜伏期从"模块重命名"一直延续到"有人发现群里没提醒"。

**关键约束（不可违背）**

`tasks.json` 里明确记录了原设计意图：

> 值班提醒不走调度器：Windows 计划任务 `ServiceManagerBot_DutyReminder`，个人身份 welink-cli，每天 09:00，**独立于 bot 进程（bot 挂了也能发）**

修复方案必须保住"**bot 进程挂了也能发**"这个能力，因此不能简单地改成"调 bot 的 HTTP 回调"。

### 8.3 修复方案

**候选方案对比**

| 方案 | 改动量 | bot 进程挂了能否发 | 依赖 `welink-cli` | 引入模块副作用 | 结论 |
|---|---|---|---|---|---|
| **A**：`import bot` → `import earobot` | 1 行 | ❌ 仍依赖 welink-cli | 是（已卸载） | ✅ 会拉起全部初始化 | 否决 |
| **B1**：改走 bot 的 HTTP 回调 `/send` | ~30 行 | ❌ 回调端口在 bot 进程内 | 否 | 无 | 否决（违背约束） |
| **B2**：**WS 直连 WeLinkBot**（推荐） | ~70 行 | ✅ 只需 WeLinkBot.exe 在线 | 否 | 无 | **采纳** |

**采纳方案 B2 的设计**

依赖链从 `duty_reminder.py → welink-cli`（已死）改为：

```
duty_reminder.py ──WS 4080──→ WeLinkBot.exe ──→ WeLink 服务器
       ↑
   eabot/duty.py（纯函数查值班）
   eabot/config.py（读配置）
```

`duty_reminder.py` 与 `earobot.py` **完全解耦**：不 import 主程序，不依赖 bot 进程，只依赖 WeLinkBot.exe（与 bot 用的是同一个桥接器，但各自独立连接）。

**新增/改造文件**

| 文件 | 动作 | 内容 |
|---|---|---|
| `eabot/duty.py` | 新增 | `get_oncall_name(d=None) -> str`：纯函数，只依赖 `json`/`pathlib`/`datetime`，读 `data_files.duty` 指向的文件，**零模块级副作用** |
| `eabot/ws_sender.py` | 新增 | `send_text_via_ws(ws_url, secret, account, text, timeout=10) -> bool`：约 40 行，`asyncio.run` 包一层同步接口，连接 → auth → 发 `im_send_text_message_to_single` → 关闭 |
| `duty_reminder.py` | 重写 | 删 `import bot`；读配置 → 查值班 → WS 发送；失败时退出码非 0 并打印明确原因 |
| `earobot.py` | 改造 | `get_oncall_name` 改为 `from eabot.duty import get_oncall_name`（消除重复定义） |
| `config/config.json` | 新增段 | `duty_reminder: { group_id, enabled }`（L1 策略层，热加载）。**触发时间不在此处**——由 Windows 计划任务 `ServiceManagerBot_DutyReminder` 控制（09:00），保持"独立于 bot 进程"的设计 |

**重写后的 `duty_reminder.py` 骨架**

```python
"""值班提醒：每天 09:00 往值班群发当日值班同学。

独立进程，不依赖 earobot.py；只依赖 WeLinkBot.exe（WS 4080）。
用法：
  python duty_reminder.py              # 发送当日值班
  python duty_reminder.py --dry-run    # 只打印不发送
"""
import sys
from datetime import datetime
from pathlib import Path

from eabot.config import ConfigLoader, ConfigError
from eabot.duty import get_oncall_name
from eabot.ws_sender import send_text_via_ws

BASE_DIR = Path(__file__).parent

def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")

def build_message(cfg) -> str:
    who = get_oncall_name() or "（今日无排班）"
    return f"🤖【{cfg.bot_display_name}】今天的值班同学是：{who}"

def main() -> int:
    try:
        cfg = ConfigLoader(BASE_DIR).load()
    except ConfigError as e:
        print(f"[{now()}] 配置错误: {e}")
        return 2
    if not cfg.duty_reminder_enabled:
        print(f"[{now()}] duty_reminder.enabled=false，跳过")
        return 0
    msg = build_message(cfg)
    print(f"[{now()}] 消息: {msg}")
    if "--dry-run" in sys.argv:
        print("[dry-run] 不发送")
        return 0
    if not send_text_via_ws(cfg.ws_url, cfg.ws_secret,
                            cfg.duty_reminder_group_id, msg):
        print(f"[{now()}] 发送失败：WeLinkBot.exe 未运行或 WS 未认证"
              f"（ws_url={cfg.ws_url}，目标群={cfg.duty_reminder_group_id}）")
        return 1
    print(f"[{now()}] 发送成功 → {cfg.duty_reminder_group_id}")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
```

`eabot/ws_sender.py` 核心（同步封装，供独立脚本调用）：

```python
import asyncio, json
import websockets

async def _send(ws_url: str, secret: str, account: str, text: str) -> bool:
    async with websockets.connect(ws_url, open_timeout=5) as ws:
        await ws.send(json.dumps({"type": "auth", "secret": secret}))
        # 等 auth 响应（type == "auth" 且 ok）
        resp = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))
        if resp.get("type") != "auth":
            return False
        await ws.send(json.dumps({
            "type": "action", "action": "im_send_text_message_to_single",
            "params": {"account": account, "text": text}}, ensure_ascii=False))
        return True

async def _send_with_timeout(ws_url, secret, account, text, timeout):
    return await asyncio.wait_for(_send(ws_url, secret, account, text), timeout)

def send_text_via_ws(ws_url, secret, account, text, timeout: int = 10) -> bool:
    """同步封装：内部 asyncio.run 建独立事件循环，供计划任务等非 async 场景调用。

    注意 wait_for 必须在协程内部 await（不能在 asyncio.run 外面裸调）。
    """
    try:
        return asyncio.run(_send_with_timeout(ws_url, secret, account, text, timeout))
    except Exception as e:
        print(f"WS 发送异常: {e}")
        return False
```

**失败处理（补上 P3 的告警缺口）**

| 失败场景 | 处理 |
|---|---|
| 配置文件缺失/校验失败 | 退出码 2，打印修复指引（`python scripts/migrate_config.py`） |
| `duty.json` 无当周排班 | 仍发送，文案为"（今日无排班）"——避免静默 |
| WeLinkBot.exe 未运行（WS 连不上） | 退出码 1，打印"请先启动 WeLinkBot.exe"；Windows 计划任务里配置"任务失败时发送邮件/写事件日志" |
| 发送超时（10s） | 退出码 1，打印目标群与消息前 60 字 |

### 8.4 验收标准

| # | 标准 | 验证方式 |
|---|---|---|
| 1 | `python duty_reminder.py --dry-run` 正常输出当日值班人，退出码 0 | 命令行 |
| 2 | **停掉 bot 进程**后 `python duty_reminder.py` 仍发送成功（仅 WeLinkBot.exe 在线） | 手动验证 |
| 3 | `grep -r "import bot" *.py` 无结果 | 扫描 |
| 4 | 值班群 ID 来自 `config.json` 的 `duty_reminder.group_id`，代码中无 `939616758069777553` | 扫描 |
| 5 | `earobot.py` 与 `duty_reminder.py` 共用同一份 `get_oncall_name` 实现 | 人工评审 |
| 6 | 计划任务连续 3 天正常发送 | 观察群消息 |
| 7 | 发送失败时退出码非 0 且输出可定位原因（不再是静默失败） | 停 WeLinkBot.exe 后运行 |

### 8.5 实施位置

纳入**阶段四 4.5**，工作量 **0.5 人天**（`eabot/duty.py` 0.1 + `eabot/ws_sender.py` 0.2 + `duty_reminder.py` 重写 0.2）。依赖阶段一（`eabot/config.py` 就绪）。

---

## 九、验收标准

### 9.1 功能验收

| # | 标准 | 验证方式 |
|---|---|---|
| 1 | 迁移脚本执行后，新结构配置可启动且行为与改造前一致 | 用迁移后的配置跑一遍全流程 |
| 2 | 所有 prompt 渲染结果与改造前逐字节一致 | golden test |
| 3 | 改 **L1 任一字段**（`group_ids`/`bot_mention_names`/`agent_global_slots`/超时/权限名单）后 5 秒内生效，无需重启 | 逐类手动验证 |
| 4 | 改 **L2 任一 prompt/模板** 后 5 秒内生效，无需重启 | 手动验证 |
| 5 | 改 **L0 任一路径/凭据** 后不热应用，日志出现"需重启"WARN | 手动验证 |
| 6 | 必需配置缺失时启动失败并给出修复指引 | 删字段测试 |
| 7 | 路径解析失败时启动失败（而非静默继续） | 改错路径测试 |
| 8 | 配置变更写入审计日志 | 检查 `logs/config-audit.jsonl` |
| 9 | `duty_reminder.py --dry-run` 可正常输出当日值班人（不再 ImportError） | 命令行验证 |

### 9.2 代码质量验收

| # | 标准 | 验证方式 |
|---|---|---|
| 1 | `grep` 无残留硬编码路径/账号/端口 | 扫描脚本 |
| 2 | 同一语义只有 1 处定义 | 人工评审 |
| 3 | `earobot.py` 行数下降 ≥ 30%（prompt 外置后） | `wc -l` 对比 |
| 4 | 新增模块单测覆盖率 ≥ 80% | `pytest --cov` |

### 9.3 运维验收

| # | 标准 | 验证方式 |
|---|---|---|
| 1 | 换机器部署只需改 `config/config.json` + `secrets.json` | 新机器实操 |
| 2 | 非开发人员可独立修改 prompt 并生效 | 让产品同学改一次文案 |
| 3 | 配置错误有明确错误信息（含字段名 + 期望类型 + 当前值） | 故意配错测试 |

---

## 十、附录

### 10.1 完整硬编码清单（按文件）

#### `earobot.py`（2688 行）

| 行号 | 类型 | 内容 |
|---|---|---|
| 85-108 | 配置读取 | 13 个字段（含默认值散落） |
| 97-101 | 路径 | FAQ / FAQ_pending / FAQ_review / SKILL_PATH |
| 111-112 | 数值 | `LARGE_LOG_ZIP_MB=10`、`LARGE_LOG_TIMEOUT=3600` |
| 115 | 数值 | `SEND_CHUNK_CHARS=1200` |
| 140-141 | 配置读取 | `ws_url`、`ws_secret` |
| 144-158 | 逻辑 | `_resolve_local_path` 路径兼容层 |
| 163-167 | 路径 | WeLinkBot 候选列表（3 个） |
| 170-176 | 路径 | CodeAgentCLI 候选列表（4 个，WeITSM 下全失效） |
| 179-189 | 业务 | `WEITSM_MODULES` 9 模块映射 |
| 195 | 数值 | `MODULE_SCAN_INTERVAL=300` |
| 271-275 | 路径 | CA 证书候选（2 个） |
| 277 | 业务 | `BOT_MENTION_NAMES`（9 个名字） |
| 288-295 | 业务 | `SKILL_NAMES` 6 项 |
| 297-298 | 业务 | `VALID_LABELS` 11 个 |
| 300-310 | 业务 | `COMMAND_RULES` 9 条正则 |
| 317-325 | 文案 | `INFO_REDLINE` |
| 331-338 | 文案 | `info_redline()` 内部豁免文案 |
| 343-350 | 文案 | `BUSINESS_FILES_REDLINE` |
| 354 | 业务 | `BIZ_FILES` 4 个文件 |
| 386-398 | 文案 | `REPLY_FORMATS` 11 个模板 |
| 647 | 文案 | FAQ 合并 prompt |
| 970 | 数值 | `SCHEDULER_AGENT_TIMEOUT=1200` |
| 1118 | 文案 | 群答疑 prompt |
| 1228 | 文案 | 意图分类器 prompt |
| 1298-1305 | 文案 | 闲聊 prompt |
| 1331 | 文案 | skill 操作 prompt |
| 1492-1493, 1510-1511 | 配置读取 | 白名单 4 项 |
| **1714** | **重复定义** | `SCHEDULE_ALLOWED` 第二次定义（应删除） |
| 1852-1866 | 文案 | 日志分析 prompt |
| 1906-1922 | 文案 | 协作模式 prompt（2 份） |
| 2972 | 业务 | 账号正则（第 1 份） |
| HELP_TEXT | 文案 | `/help` 能力清单 |

#### `agent_client.py`（1234 行）

| 行号 | 类型 | 内容 |
|---|---|---|
| 638 | 数值 | SSE 就绪 `timeout=15` |
| 652-686 | 数值 | SSE 重连退避（1 → 30） |
| 1346-1390 | 配置读取 | 9 个字段 |
| 1355 | 数值 | `-p` 并发=1（**有意保留**） |

#### `scheduler.py`（364 行）

| 行号 | 类型 | 内容 |
|---|---|---|
| 42, 116 | 数值 | `timeout_sec=300` 默认 |
| 70, 127, 149, 261 | 数值 | `tick_sec=30` 默认 |
| 145-146 | 路径 | `tasks.json` / `tasks_user.json` / `scheduler_state.json` |

#### `watcher.py`（398 行）

| 行号 | 类型 | 内容 |
|---|---|---|
| 35 | 路径 | `watchers.json` |
| 43 | 数值 | `PENDING_TTL_SEC=300` |
| 166 | 业务 | 账号正则（第 2 份） |
| 303-336 | 文案 | `_PARSE_PROMPT` |
| 337-380 | 文案 | `_BASE_RULES` |

#### `schedule_user.py`（272 行）

| 行号 | 类型 | 内容 |
|---|---|---|
| 19 | 路径 | `tasks_user.json` |
| 23 | 数值 | `PENDING_TTL_SEC=300`（第 2 份） |
| 34, 43 | 数值 | `tick_sec=30` 默认 |
| 105-130 | 文案 | `_PARSE_PROMPT` |
| 131-174 | 文案 | `_BASE_RULES` |

#### `send_msg.py`（57 行）

| 行号 | 类型 | 内容 |
|---|---|---|
| 21 | 数值 | `PORT=4081`（与 `callback_port` 重复） |
| 26-27 | 业务 | 账号正则（第 3 份） |

#### `duty_reminder.py`（44 行）

| 行号 | 类型 | 内容 |
|---|---|---|
| 22 | **缺陷** | `import bot`（模块已不存在，脚本当前不可用）→ 见第八章 |
| 24 | 业务 | `REMIND_GROUP_ID="939616758069777553"` |
| 45-49 | 依赖 | `welink-cli` 子进程调用（CLI 已卸载，公共账号无法登录）→ 见第八章 |

### 10.2 配置项总览（改造后）

| 层 | 字段数 | 说明 |
|---|---|---|
| **L0 基础设施** | **17** | **凭据 4**（`agent_app_id`、`agent_api_key`、`ws_secret`、`codehub_token` 预留）<br>**部署 13**（可执行/配置文件 3 + 路径 6 + 数据文件 1 + 探测候选 1 + 端口 1 + 连接 1） |
| **L1 策略** | **32**（第十一章实施后 41） | 身份/@识别 5（`group_id`、`self_sender`、`admin_acct`、`bot_display_name`、`bot_mention_names`）<br>+ 白名单 4 + 后端 4 + 超时 6 + 阈值 6 + 值班提醒 2 + 热加载开关 1 + 其他 4<br>（待评审：监听 9——见 11.3） |
| **L2 内容** | **16 个文件**（第十一章实施后 18） | prompt 9 + shared 3 + 模板 4（含 help）<br>（待评审：watcher-formats.json + watcher-trigger-context.md——见 11.3） |
| **L3 运行态** | **9 个文件** | 路径纳入 L0 `data_files` |

> L0 层内物理隔离：凭据 → `secrets.json`（gitignore）；部署路径 → `config.json`。

### 10.3 评审结论（一~十章已全部实施，2026-11-10）

| # | 议题 | 评审结论 | 落点 | 实施状态 |
|---|---|---|---|---|
| 1 | 分层是否合理 | 凭据层与部署层合并为 **L0 基础设施层**，最终保留 L0~L3 四层 | 3.2 | ✅ 已实施 |
| 2 | 热加载范围 | **除 L0 外，L1/L2 全部字段与文件均支持热加载**，不设例外 | 3.2、4.2、阶段四 | ✅ 已实施 |
| 3 | Prompt 变量语法 | **需要条件/循环语法**：`{{#if}}`/`{{else}}`/`{{#each}}`/`{{> partial}}`，自研 150 行渲染器 | 4.5.1、阶段二 | ✅ 已实施 |
| 4 | 阶段划分 | **不裁剪**，13 → 16 人天，按一~五全量实施 | 六 | ✅ 已实施（129 单测全绿） |
| 5 | 兼容策略 | **一次性切换**，不做新旧双读；迁移脚本 + 备份 | 1.2 目标、4.2、阶段一、回滚策略 | ✅ 已实施 |
| 6 | `duty_reminder.py` 缺陷 | **单独成章（第八章）**，含现象/根因/方案，纳入阶段四 4.5 一并实施 | 八、阶段四 | ✅ 已实施 |
| 7 | 监听（watcher）配置化 | **新增第十一章专项设计**，2026-11-10 **评审通过**（讨论点结论见 11.4） | 十一 | ⏳ 待实施（阶段六） |

**遗留待确认**：无。第十一章评审通过，按阶段六实施。

---

## 十一、专项设计：监听（watcher）配置化（2026-11-10，评审通过待实施）

> 用户指出的触发点：README 示例 `/监听 当 l00619703 发消息同时包含 "EA." 和 "发布" 时提醒我`
> ——这是 EA 时代的业务示例（工号、关键词），WeITSM 语境下属于 **B 类业务标识硬编码** 的残留。
> 借此对监听功能整体做一次配置化审计，发现除文案外还有一批数值与模板硬编码。

### 11.1 现状盘点：监听链路的硬编码清单

监听链路 = `handle_watch`（命令交互）→ `parse_watcher`（LLM 解析）→ `format_preview`（确认）
→ `build_watcher`（落盘）→ `match/cooldown`（命中）→ `run_watcher_action`（执行+通知）。

| # | 位置 | 类型 | 内容 | 现状影响 |
|---|---|---|---|---|
| 1 | `README.md:190` | B 类·文案 | `/监听 当 l00619703 …"EA." 和 "发布"…` 示例 | EA 时代工号+关键词，误导 WeITSM 用户 |
| 2 | `watcher.py:24`（docstring） | B 类·文案 | 示例群 `1004912721650671813`、label「EA 版本发布监听」 | 同上 |
| 3 | `watcher.py:288` | C 类·数值 | `build_instruction` 触发消息截断 `[:500]` | 调整需改代码 |
| 4 | `watcher.py:296-309` | D 类·模板 | `format_watcher_list`：前缀/空状态示例/条目格式 | 文案改动需改代码 |
| 5 | `watcher.py:312-331` | D 类·模板 | `format_watcher_detail`：11 行固定格式 + 指令截断 `[:200]` | 同上 |
| 6 | `watcher.py:398` | C 类·数值 | `parse_watcher` 调 codeagent 超时 `timeout=120` | 与 `scheduler_agent_timeout` 等并列的散落超时 |
| 7 | `watcher.py:448` | C 类·阈值 | 解析置信度下限 `0.6` | 调松/调紧要改代码 |
| 8 | `watcher.py:453` | C 类·阈值 | label 截断 `[:20]`（回显给用户） | 同上 |
| 9 | `watcher.py:466-483` | D 类·模板 | `format_preview`：确认卡片 6 行 + **"5 分钟内有效"** | ⚠️ 文案把 `pending_ttl_sec=300` 语义写死成"5 分钟"——改 TTL 文案不同步，用户被误导 |
| 10 | `watcher.py:499-503` | C 类·数值 | `build_watcher` 落盘默认：`cooldown_sec=300`、`action="agent"`、`timeout_sec=1800` | 新规则默认值改不了 |
| 11 | `earobot.py:1573-1577` | D 类·模板 | `/监听` 裸命令的用法说明（含示例「变更管理怎么提单」） | 示例是 WeITSM 语义（✓），但改文案要改代码 |
| 12 | `earobot.py:1583` | D 类·模板 | 超上限提示（`WATCH_MAX_PER_USER` 已热加载，但文案格式硬编码） | 同上 |
| 13 | `earobot.py:1589-1591` | D 类·模板 | 解析失败提示 | 同上 |
| 14 | `earobot.py:1533-1539` | B 类·策略 | **notify 策略**：群聊回本群 / 私聊发自己（写死 echo 语义） | 评审已定：**有意保留**（11.4 讨论点 1·方案 A） |
| 15 | `earobot.py:960` | C 类·数值 | `w.get("timeout_sec", 1800)` 执行超时兜底 | 兜底值与 build_watcher 默认重复定义（E 类苗头） |
| 16 | `earobot.py:975-978` | D 类·模板 | 触发通知卡片：`{icon}【监听触发】…` + 答案截断 `[:1500]` | 文案与截断都要改代码 |
| 17 | `earobot.py:982` | C 类·数值 | 通知发送等待 `fut.result(timeout=60)` | 散落超时 |

> 对照设计 9.1 完整清单可确认：阶段一~五已清掉 `REMIND_GROUP_ID`、`PENDING_TTL`、路径类；
> **监听链路是当前残留硬编码最集中的功能**（17 处），也是"改文案要发版"的最后堡垒。

### 11.2 设计目标

1. **示例与文案全部外置**：README 示例、docstring 示例、6 组交互文案 → L2 模板，改文件即热生效
2. **数值/阈值全部外置**：截断长度、置信度、解析超时、通知超时 → L1，热加载生效
3. **新规则默认值可配**：cooldown/action/timeout → L1 默认，落盘时读取
4. **"5 分钟"与 TTL 解耦**：确认卡片的有效期文案从 `pending_ttl_sec` 实时换算注入
5. **不改变既有规则语义**：`watchers.json` 存量规则是 L3 用户数据，本方案**不做迁移**——
   默认值只影响新建规则，存量规则经 `/监听 修改` 自然更新

### 11.3 配置设计

#### L1 策略层新增 9 字段（热加载）

| 字段 | 默认 | 说明 | 替代的硬编码 |
|---|---|---|---|
| `watcher_default_cooldown_sec` | `300` | 新建规则的默认冷却（秒） | watcher.py:499 |
| `watcher_default_timeout_sec` | `1800` | 新建规则的默认执行超时 | watcher.py:503 |
| `watcher_parse_timeout_sec` | `120` | LLM 解析规则的超时 | watcher.py:398 |
| `watcher_min_confidence` | `0.6` | 解析置信度下限（低于则回问） | watcher.py:448 |
| `watcher_label_max_chars` | `20` | 规则标题截断 | watcher.py:453 |
| `watcher_trigger_ctx_max_chars` | `500` | 触发消息注入 instruction 的截断 | watcher.py:288 |
| `watcher_answer_max_chars` | `1500` | 触发通知里答案截断 | earobot.py:978 |
| `watcher_notify_timeout_sec` | `60` | 通知发送等待 | earobot.py:982 |
| `watcher_usage_example` | `有人问「变更管理怎么提单」时，记录到 FAQ_pending` | 用法/空状态里的业务示例（L1 热改即换业务语义） | watcher.py:298、earobot.py:1575、README:190 |

> 9 字段中 8 个是数值/阈值，1 个（usage_example）是字符串——它放 L1 而非写死在
> L2 模板里的理由：示例是**业务语义**（随业务线变化），模板是**排版格式**（相对稳定）；
> 换示例改配置即可，不动 git 文件。README/docstring 示例统一对齐该语义。

#### L2 内容层新增 2 个文件

**`templates/watcher-formats.json`**（交互文案 6 组，全部 `{{var}}` 语法）：

```json
{
  "list_header": "🤖【{{bot_display_name}}·监听】共 {{count}} 条：",
  "list_item": "\n▸ `{{id}}`  {{label}}\n   {{state}} | 条件=`{{cond}}` | 群={{group}}\n   冷却 {{cooldown}}s",
  "list_empty": "🤖【{{bot_display_name}}·监听】你还没有配置监听规则。\n用法示例：{{usage_example}}",
  "detail": "🤖【{{bot_display_name}}·监听】{{label}}\n状态：{{state}}\n群：{{group}}\n发送人：{{from}}\n正则：{{regex}}\n关键词(全部)：{{keywords}}\n关键词(任一)：{{keywords_any}}\n冷却：{{cooldown}} 秒\n动作：{{action}}\n{{instruction_line}}结果发送：{{notify}}",
  "preview": "🤖【{{bot_display_name}}·监听】请确认下面的规则：\n\n📌 标题：{{label}}\n👀 监听群：{{group}}\n👤 发送人：{{from}}\n🔍 条件：{{cond}}\n⚙️ 命中后执行：{{instruction}}\n\n回复「是」创建，「否」取消，「修改 <新描述>」调整（只改触发条件或只改动作都可以，未提到的部分沿用原规则，{{pending_ttl_min}} 分钟内有效）",
  "notify_result": "{{icon}}【监听触发】{{label}}\n触发人：{{sender}}\n耗时 {{cost}}ms\n\n{{answer}}"
}
```

配套 3 个短文案（同文件的扁平键，handle_watch 用）：
`usage`（裸 `/监听` 的用法说明，`{{usage_example}}` 从 L1 注入）、`limit_exceeded`、`parse_failed`。

**关键解耦——`{{pending_ttl_min}}`**：渲染时由代码从 `_live("pending_ttl_sec")` 换算
（`max(1, round(ttl/60))`），文案永远与实际 TTL 一致，根治 #9 的"5 分钟"写死。

**`prompts/_shared/watcher-trigger-context.md`**（执行指令的上下文头）：

```
触发来源：WeLink 群 {{group_id}}，发送人 {{sender}}，消息内容：
{{text}}
```
`build_instruction` 改为渲染此片段 + 拼接规则 instruction，截断长度用 L1 的
`watcher_trigger_ctx_max_chars`。**放 prompts/_shared 的理由**：它是给 agent 的
prompt 语义（触发上下文注入），不是给人看的消息模板；与红线片段同级。

#### L3 运行态：规则级字段的三层兜底

```
规则值（watchers.json，用户经 /监听 修改）
  → L1 默认（watcher_default_*，热加载，只影响新建）
  → schema 兜底（=原硬编码值，防御配置缺失）
```

新建规则落盘时快照化：`build_watcher` 读当前 L1 默认写进规则 JSON——
**规则创建后不再跟随 L1 变化**（用户资产的确定性优先于默认值漂移）。
这与 `pending_ttl_sec`（全局生效，无规则级副本）语义不同，设计上刻意区分。

### 11.4 讨论点（评审记录）

1. **notify 策略是否配置化**（现状 #14：群聊回本群/私聊发自己，写死）
   - 方案 A：保持 echo 语义——notify 是用户数据，每规则已可定制
     `notify` 字段；配置化的是"**默认** notify 策略"，但 echo 是最直觉的默认
   - 方案 B：加 `watcher_default_notify`（`"echo"` / `"sender"` / `{"type":"group","id":"…"}`）
     ——多 3 个语义分支，当前只有你一个用户，收益低
   - ✅ **已定（2026-11-10 用户拍板）：选方案 A，暂不动**——echo 语义保持不变，
     硬编码 #14 **保留**（有意保留项，与 `-p` 并发=1 同类）；将来单用户假设不成立时再评估方案 B
2. **示例文案放哪**：`list_empty`/`usage` 里的示例（WeITSM 语义，如
   「有人问『变更管理怎么提单』时，记录到 FAQ_pending」）随 L1 `watcher_usage_example` 走
   （换业务示例改配置即可），模板只管排版；README 留通用占位示例并指向 `/监听` 裸命令
   查看实时示例——README 不再需要随业务改版
   - ✅ **已定（随 11.3.1 设计默认）：放 L1**——`watcher_usage_example` 字段
3. **8 个数值/阈值字段可否裁剪**：`watcher_label_max_chars`、`watcher_trigger_ctx_max_chars`
   两个截断类若嫌细可并入一个 `watcher_text_max_chars`；其余 6 个各有独立变更场景，建议保留
   （第 9 个 `watcher_usage_example` 是字符串示例，不算数值裁剪范围）
   - ✅ **已定（随设计默认）：8 个字段全部保留，不做合并**——各自变更场景独立
4. **README 语义口径**：原文案「提醒我」实际是"结果回当前会话"（echo），改示例时统一为
   「…时告诉我」并注明结果发回当前对话
   - ✅ **已定（随设计默认）：按此口径改**——实施 6.5 时统一
5. **存量规则默认值**：不迁移（11.2 目标 5）。若想批量改存量 cooldown，可后续加
   `/监听批量冷却 <秒>` 管理命令——不在本方案范围
   - ✅ **已定（随设计默认）：存量规则不迁移**——新建快照化语义

> **评审结论（2026-11-10）**：讨论点 1 由用户显式拍板（方案 A·暂不动）；
> 讨论点 2~5 无异议，按设计默认执行。第十一章**评审通过，可实施**。

### 11.5 实施映射表

| 原位置 | 原值 | 目标 | 动作 |
|---|---|---|---|
| watcher.py:499 | `300` | `watcher_default_cooldown_sec` | build_watcher 读 L1 |
| watcher.py:503 | `1800` | `watcher_default_timeout_sec` | 同上；earobot.py:960 兜底同读 |
| watcher.py:398 | `120` | `watcher_parse_timeout_sec` | parse_watcher 读 L1 |
| watcher.py:448 | `0.6` | `watcher_min_confidence` | parse_watcher 读 L1 |
| watcher.py:453 | `[:20]` | `watcher_label_max_chars` | 同上 |
| watcher.py:288 | `[:500]` | `watcher_trigger_ctx_max_chars` + `_shared/watcher-trigger-context.md` | build_instruction 渲染 |
| watcher.py:296-309 | — | `watcher-formats.json`（list_*） | format_watcher_list 渲染 |
| watcher.py:312-331 | `[:200]` | 同上（detail；指令截断并入 `watcher_label_max_chars`×10 或单独字段，实施时定） | format_watcher_detail 渲染 |
| watcher.py:466-483 | "5 分钟" | `watcher-formats.json`（preview）+ `{{pending_ttl_min}}` | format_preview 渲染 |
| earobot.py:1573-1577 | — | 同上（usage） | handle_watch 渲染 |
| earobot.py:1583/1589 | — | 同上（limit_exceeded/parse_failed） | 同上 |
| earobot.py:975-978 | `[:1500]` | `watcher_answer_max_chars` + `watcher-formats.json`（notify_result） | run_watcher_action 渲染 |
| earobot.py:982 | `60` | `watcher_notify_timeout_sec` | 同上读 L1 |
| README.md:190、watcher.py docstring | EA 示例 | WeITSM 语义示例 | 文档改版 |

### 11.6 实施计划（阶段六，约 1.5 人天）

| # | 任务 | 产出 | 工作量 |
|---|---|---|---|
| 6.1 | schema 扩 9 字段（8 数值/阈值 + usage_example）+ `config.example.json` 同步 + 单测（默认值/热加载/边界） | schema + tests | 0.3 天 |
| 6.2 | `watcher-formats.json` + `_shared/watcher-trigger-context.md` 编写；golden test 用原硬编码文案做期望值逐字节对比 | 2 文件 + golden | 0.4 天 |
| 6.3 | watcher.py/earobot.py 接线（11.5 全表）；渲染失败退化纯文本（沿用 format_group_reply 模式） | 2 文件改造 | 0.5 天 |
| 6.4 | README 示例 + watcher.py docstring + `docs/configuration.md` 场景表更新 | 3 文档 | 0.3 天 |

**验收**：
1. 改 `watcher_min_confidence` → 5 秒内生效（下一条 /监听 创建即按新阈值）
2. 新建规则落盘的 cooldown/timeout 来自当前 L1；存量规则不受影响
3. 改 `pending_ttl_sec` → 确认卡片的"X 分钟内有效"同步变化
4. `watcher-formats.json` 任意文案改动 5 秒热生效（无需重启）
5. golden test：6 组文案 + 上下文头渲染结果与改造前**逐字节一致**
6. `grep` 监听链路无残留硬编码数值/文案（`300/1800/120/0.6/[:500]/[:1500]/60` 等全部消失）

### 11.7 风险与应对

| 风险 | 应对 |
|---|---|
| 模板渲染失败吞掉监听通知 | 渲染 try/except 退化为纯文本（icon+label+answer），沿用阶段四 format_group_reply 模式 |
| detail 模板 11 行变量多、漏注入 | golden test 覆盖全字段；缺变量 fail-fast（渲染器既有语义） |
| 存量规则与新默认值不一致造成困惑 | /监听详情 显示的是规则实际值（非默认），语义自解释；文档写明三层兜底顺序 |
| label/截断类字段被配成极端值 | schema 加 minimum（label ≥ 6、截断 ≥ 100、置信度 0~1 区间） |

---

## 十二、追加设计：问题回显截断配置化 reply_question_max_chars（2026-11-11，待评审）

> **触发背景**：用户在群里发现回复的「📌 问题：{原文}」把原始提问全文回填（含大段代码），
> 让 bot 自己处理；bot 诊断正确（`format_group_reply` :649 的 `shown_question` 无截断，
> 由程序拼装、不归 LLM 记忆管），但它的 Write 被 `_PROTECTED_FILES`（agent_client :265
> 保护清单含 `earobot.py`）拒绝——**安全防线按设计工作**（deny-by-default，防 agent
> 自我提权）。bot 最终给用户的方案是"手动改代码加 3 行截断"。
> 本设计把这个截断参数化，让同类诉求以后**改配置**即可，不再需要改代码。

### 12.1 现状与问题

| # | 现状 | 位置 |
|---|---|---|
| 1 | `shown_question = strip_bot_mention(question)` 后**直接渲染 `{{q}}`，无截断** | earobot.py:649（format_group_reply） |
| 2 | 答案侧已有 `max_reply_len`（默认 6000，超长截断加 `…`）——**问题侧对称缺失** | earobot.py:1273/1420/1443 等 |
| 3 | 长提问回显的实际伤害：① 单条消息被撑到数千字（WeLink 截断风险，靠 SEND_CHUNK_CHARS 分片兜底）② 群里视觉噪音 ③ 每条回复都重复全文 | 群聊实测 |

与设计 2.2 的 C 类（数值阈值硬编码）同类——但这个值**连硬编码都还不是**，
是不存在的功能；本设计补齐它并直接按 L1 配置项落地。

### 12.2 设计

#### 配置项（L1，热加载）

| 字段 | 默认 | 说明 |
|---|---|---|
| `reply_question_max_chars` | `100` | 回复模板里「📌 问题」回显的最大长度；超长截断加 `…`。**0 = 不截断**（回退当前行为） |

- schema：`{"type": "integer", "minimum": 0, "maximum": 2000, "default": 100}`，`x-layer: L1, x-hot-reload: true`
- 默认 100 的依据：bot 当时诊断建议的也是 100；且 `context_window=8` 的群聊语境下，
  100 字足够辨认"在答哪个问题"
- `0 = 不截断`的语义：显式逃生门——有人就是想看全文回显时不用改模板

#### 代码改动（一处函数，约 4 行）

`format_group_reply`（earobot.py :644）：

```python
def format_group_reply(question: str, answer: str, intent: str = "qa") -> str:
    oncall = get_oncall_name()
    oncall_line = (...)
    shown_question = strip_bot_mention(question)
    # 十二章：问题回显截断（L1 热加载；0=不截断回退原行为）
    qmax = int(_live("reply_question_max_chars", 100))
    if qmax > 0 and len(shown_question) > qmax:
        shown_question = shown_question[:qmax] + "…"
    ...
```

- 走 `_live()`（阶段四热加载访问层，与 `max_reply_len` 同款）——改配置 5 秒生效
- 模板**零改动**：`{{q}}` 变量本身不变，截断发生在**注入前**（与答案侧
  `answer[:max_reply_len]` 的既有模式对称——截断是数据准备，不是模板职责）
- **不放进 reply-formats.json 的原因**：模板管排版（哪里显示问题）、配置管长度
  （显示多少）——与 `watcher_usage_example` 放 L1 的"业务语义 vs 排版格式"分离原则一致

#### 不改的东西（边界）

- `send_reply_with_quote` 的引用回复机制不动（WeLink 引用卡片本身带原文，那是 IM 层能力）
- 答案侧 `max_reply_len` 语义不动（6000 默认，已有热加载）
- `recent_context`（上下文组装）不截断——那是给模型的输入，不是给人看的回显

### 12.3 交互效果对比

```
用户（群）：@服务经理Bot 变更管理的部署流程是怎样的，另外我们这边的环境
           变量有一段 [粘贴 800 字配置文件]...帮我看看对不对

改造前（回显全文）：
  📌 问题：变更管理的部署流程是怎样的，另外我们这边的环境变量有一段
  [粘贴 800 字配置文件]...帮我看看对不对
  ✅ 回答：……

改造后（默认 100）：
  📌 问题：变更管理的部署流程是怎样的，另外我们这边的环境变量有一段…
  ✅ 回答：……
```

被 @ 的用户点开引用卡片仍可看全文（IM 层原文无损），回显只是"问题摘要"。

### 12.4 测试与验收

| # | 用例 |
|---|---|
| 1 | golden：短问题（≤100）渲染结果与现状**逐字节一致**（零漂移） |
| 2 | 长问题（>100）：回显 = 前 100 字 + `…`；答案不受影响 |
| 3 | `reply_question_max_chars: 0` → 不截断（回退现状行为） |
| 4 | 热加载：改值 → 5 秒内下一条回复生效（`_live` 既有机制，加单测断言 `_live` 读到新值） |
| 5 | schema：负数/超 2000 拒绝（启动 fail-fast） |
| 6 | CJK 边界：中文 100 字按 Python 字符计数（len 语义，与 max_reply_len 一致） |

### 12.5 实施清单（约 20 分钟）

| # | 文件 | 动作 |
|---|---|---|
| 1 | `config/config.schema.json` | 加字段（见 12.2） |
| 2 | `eabot/config.py` `_L1_POLICY` | 加 `("reply_question_max_chars", int)` |
| 3 | `earobot.py` `format_group_reply` | 截断 4 行（见 12.2） |
| 4 | `tests/test_stage_c_commands.py` 或新文件 | 6 用例 |
| 5 | `docs/configuration.md` | 场景表 +1 行（"问题回显太长"） |

注：`config/config.example.json` 同步加字段（模板入库）。

### 12.6 讨论点（评审记录）

1. **默认值 100 还是 0（不截断）**
   - ✅ **已定（2026-11-11 用户拍板）：默认 100**——长回显是明确的体验问题；0 留作逃生门
2. **截断标记**
   - ✅ **已定（2026-11-11 用户拍板）：`…`**——与答案侧 `max_reply_len` 既有约定一致
3. **agent 知识滞后问题**：本次事件链（agent 被保护清单拒绝 → 降级为人工指引，
   且它建议"改 config 重启"——不知道热加载）暴露 agent 会话知识落后于 MR ① 能力
   - ✅ **已定（2026-11-11 用户拍板）：用户在群里手动让 bot 读最新 docs 变更与
     README**（如「读 docs/config-driven-design.md 第十二章和 README 部署章节，
     总结变更」）——bot 有 Read 权限，读文档即可刷新其对架构的认知；无需代码改动

> **评审结论（2026-11-11）**：讨论点 1~3 全部定案，第十二章**评审通过，可实施**。

---

## 十三、追加设计：配置目录改名 config/ → eabot_config/（2026-11-11，待评审）

> **触发背景**：服务经理Bot 与 WeLinkBot 是**分开部署**的（`D:\00_MyProgramFiles\WeLinkBot`
> 与 `D:\00_MyProgramFiles\EAbot-feature-intent-routing`），各自有自己的 `config/`
> 目录。但如果有用户图省事把 **WeLinkBot.exe 拷进 服务经理Bot 项目目录**启动——
> WeLinkBot 以**自身 exe 所在目录**为工作目录创建/写入 `config/config.json`
> （实测：WeLinkBot 的 `config_path` 存的是绝对路径，配置在其 exe 旁的
> `config/config.json`，含 `robot_api_key`/`ws_port`/`ws_secret`）。
> 此时它会在启动瞬间把**它自己的 config.json 写进 服务经理Bot 的 config 目录**，
> 覆盖/破坏 服务经理Bot 主配置——两个进程共用同一个目录名，冲突是结构性的。

### 13.1 冲突还原（实测事实）

| 事实 | 证据 |
|---|---|
| WeLinkBot 在 exe 旁创建 `config/` | `D:\00_MyProgramFiles\WeLinkBot\config\config.json` 存在，内含 `robot_api_key`、`ws_port=4080`、`config_path`（绝对路径指向自身） |
| WeLinkBot 启动即写盘 | 配置含 `config_path` 字段——启动时生成/回写自身配置文件 |
| 服务经理Bot 主配置同名同位 | `config/config.json`（L0 部署 + L1 策略，gitignore）+ `secrets.json` + `local.json` + `config.schema.json` + `config.example.json` 五个文件全在 `config/` 下 |
| 危害路径 | 用户把 WeLinkBot.exe 放进 服务经理Bot 目录启动 → WeLinkBot 写 `config/config.json` → **服务经理Bot 主配置被覆盖/混杂 WeLinkBot 字段** → 下次 服务经理Bot 热重载读到脏配置 → schema 校验失败或行为漂移 |
| 次生冲突 | `.gitignore` 的 `config/config.json` 规则同时保护两者——若 WeLinkBot 写入的配置被误当 服务经理Bot 配置提交，还会泄漏 `robot_api_key` |

### 13.2 设计：目录改名 `eabot_config/`

**方案**：服务经理Bot 的配置目录从 `config/` 改名为 `eabot_config/`——目录名带上
进程身份，从**命名空间上根治**目录冲突（WeLinkBot 只认 `config/`，两边永不再相遇）。

```
改造前                          改造后
EAbot/                          EAbot/
├── config/                     ├── eabot_config/          ← 服务经理Bot 专属名
│   ├── config.json             │   ├── config.json
│   ├── config.schema.json      │   ├── config.schema.json
│   ├── config.example.json     │   ├── config.example.json
│   ├── secrets.json            │   ├── secrets.json
│   └── local.json              │   └── local.json
                                ├── config/                ← 即使 WeLinkBot 拷进来
                                │   └── (WeLinkBot 写入，不再伤 服务经理Bot)
```

**改名而非其他方案的原因**（备选对比）：

| 备选 | 否决理由 |
|---|---|
| 改 WeLinkBot 侧目录 | WeLinkBot 是第三方 exe（闭源），`config_path` 虽是可配置字段但默认行为改不了；且用户"图省事"场景恰恰是把它拷进来跑 |
| 服务经理Bot 启动时校验 config.json 是否含 WeLinkBot 字段（`robot_api_key`） | 治标——被覆盖已经发生，只能报错不能恢复；且 WeLinkBot 升级后字段变化就漏检 |
| 用环境变量/启动参数指定配置目录 | 对"图省事"用户更不友好——他们恰恰不会配环境变量 |
| **改名 eabot_config/**（采纳） | 一次性、零运行时成本、对双方都防御（不管谁放谁目录里都不冲突） |

### 13.3 实施映射表（改名牵连面审计，共 7 处代码 + 3 类文档）

| # | 文件 | 现状 | 动作 |
|---|---|---|---|
| 1 | `eabot/config.py:239` | `self.config_dir = self.base_dir / "config"` | → `"eabot_config"`（**唯一**的运行时目录定义点） |
| 2 | `scripts/migrate_config.py:43` | `new_dir = BASE_DIR / "config"` | → `"eabot_config"`（迁移目标） |
| 3 | `.gitignore:31-33` | `config/config.json` 等 3 行 | → `eabot_config/…` 3 行（`config/` 整目录不再需要忽略——WeLinkBot 写入的脏文件会显式出现在 git status，正好提醒用户） |
| 4 | `tests/test_config.py`、`test_duty_reminder.py`、`test_migrate.py` | 测试环境 `config` 目录构造 | 改名 + 目录迁移测试更新 |
| 5 | `config/config.schema.json` 等目录内 5 文件 | 物理位置 | `git mv` 整目录（保留历史） |
| 6 | `README.md`、`docs/configuration.md`、`docs/config-driven-design.md` | 全部 `config/config.json` 字样（约 25 处） | 文本批量替换（`config/` → `eabot_config/`） |
| 7 | `eabot/paths.py`、`send_msg.py`、`duty_reminder.py`、`earobot.py` | 经 `ConfigLoader`/`_load_json_tpl` 间接引用 | **零改动**（都走 `config_dir` 单点定义）|

> 关键有利条件：MR ① 已把配置目录收口到 `eabot/config.py:239` 一处——
> 这正是配置化的红利，改名只动一个字符串。

### 13.4 存量部署迁移（一次性，幂等）

目录改名是**破坏性变更**（已有部署的 `config/config.json` 会失联），
提供自动迁移：

1. `ConfigLoader.load()` 启动时检查：`config_dir/config.json` 不存在
   **但** `BASE_DIR/config/config.json` 存在（旧结构）→ **自动目录迁移**：
   `config/*` 整体 `shutil.move` 到 `eabot_config/`（move 前打印日志），
   然后正常加载——用户无感升级
2. 迁移幂等：新目录已存在则跳过
3. `migrate_config.py` 同步支持双入口：根目录旧 `config.json`（MR ① 场景）
   和旧 `config/` 目录（本场景）都能迁到 `eabot_config/`
4. **防误伤**：目录迁移前检查旧 `config/config.json` 是否含 `robot_api_key`
   字段——含则说明已被 WeLinkBot 污染，**拒绝自动迁移**并打印明确指引
   （让用户人工比对恢复），避免把脏配置搬进新目录

### 13.5 顺带收益

- git status 变成"污染探测器"：WeLinkBot 拷进来跑过 → 项目下冒出未跟踪的
  `config/` 目录 → 一眼可见（原先被 gitignore 静默吞掉）
- `agent_space/`、`.cac/` 等其他目录不受影响（不在改名范围）

### 13.6 讨论点（评审记录）

1. **目录名 `eabot_config` vs `eabotconfig` vs `conf`**
   - ✅ **已定（2026-11-11 用户拍板）：`eabot_config`**——下划线风格与仓内 `agent_space` 一致
2. **自动目录迁移放启动时 vs 单独跑脚本**
   - ✅ **已定（2026-11-11 用户拍板）：启动时自动**（用户无感），`migrate_config.py` 保留作显式工具
3. **旧 `config/` 目录迁移后是否删除**
   - ✅ **已定（2026-11-11 用户拍板）：保留不删**——留给 WeLinkBot 有地方写，避免删目录的破坏性动作

> **评审结论（2026-11-11）**：讨论点 1~3 全部定案（用户"按你的意思来"），
> 第十三章**评审通过，可实施**。

### 13.7 风险与应对

| 风险 | 应对 |
|---|---|
| 已部署机器升级后失联（找不到配置） | 13.4 自动目录迁移（无感）；迁移日志留痕 |
| 迁移时配置已被 WeLinkBot 污染 | 13.4-4 防误伤检查（含 robot_api_key 拒迁 + 指引） |
| 文档/注释漏改（config/ 字样残留） | 实施时 grep 全仓扫尾 + 测试断言（新路径存在） |
| 团队成员本地有未提交的 config/ 改动 | 拉取后跑一次启动（自动迁移处理）或 `python scripts/migrate_config.py` |

### 13.8 验收标准

1. `ConfigLoader` 只认 `eabot_config/`；旧 `config/` 目录不再被读取
2. 已有部署启动 → 自动迁移日志 + 配置无缝加载（uuid/会话/白名单零丢失）
3. 把 WeLinkBot.exe 拷进项目目录启动 → 它写 `config/config.json`，
   服务经理Bot 照常运行（`/config show` 显示正常）——**目录冲突免疫**
4. 被污染的旧配置（含 robot_api_key）→ 拒绝自动迁移 + 明确指引
5. 全仓 grep `config/config.json`（不含 `eabot_` 前缀）零命中（文档+代码）
6. 全量单测通过（目录名改动波及的测试全部更新）

---

*文档结束（一~十三章全部实施完成）*

# 架构重构与存量 Bug 治理审计（arch-refactor-and-bugfix-audit）增量设计文档

> 描述对设计文档的增量变更，使用 ADDED / MODIFIED / REMOVED 标记。
> 关联全量设计：`docs/design.md`（当前不存在，本变更为首个设计化变更）
>
> 本版基于 ch35 提交后（a3b400b，2026-11-20 19:57）的**当前工作区最新代码**重新生成，直接覆盖基于 ch35 提交前代码（earobot.py 6233 行口径）的旧版。当前代码基线（设计引用的行号均为本版事实）：
>
> - `earobot.py` 6532 行，111 个顶层函数 + `WSBot` 类（L2823-6338，约 3500 行、70+ 方法）+ `main()`（L6473）+ HTTP 回调层（L6340-6472）
> - ch35 新增代码定位：`_classify_resume_action`（L1141，三十四章中断恢复分流纯函数）、`_classify_resume_scan`（L1157，补检四类 state 判定纯函数）、`_query_group_history`（L1192，网关历史查询、失败静默降级返回 `[]`）、`_notify_resume`（L1244，恢复双通道通知）、`_review_inject_allow`（L1278，/review 注入频控纯函数）、`_cleanup_stale_gateways`（L2725，残留网关清理）、`WSBot._resume_interrupted`（L4873）、`WSBot._replay_scan_on_startup`（L5017，含内嵌 `_scan_local`/`_parse_history` 两个数据源闭包）、`WSBot._handle_mr_replay_cmd`（L4754，管理员补检命令）、`WSBot.__init__` 中 `_resume_pending` 收集（L2869-2876）、`_on_raw_message` 认证成功后的补检/恢复触发（L6184-6192）、`main()` 启动清理调用（L6491）
> - `eabot/config.py` L119-123 实际注册 ch35 配置键 **5 个**：`mr_replay_on_startup`(bool) / `mr_replay_scan_minutes`(int) / `mr_replay_max_per_scan`(int) / `mr_resume_scan_history`(bool) / `mr_resume_scan_groups`(tuple)（注：`mr_replay_max_per_scan` 为单轮上限键，delta-spec 第 8 章所述"4 个新配置项"口径以此为准修正为 5 个，行为均不变）
> - `eabot/` 现有 10 模块：behavior.py(1043 行) / config.py(646) / session.py(263) / template.py(227) / paths.py(101) / prompts.py(62) / duty.py(49) / validators.py(48) / ws_sender.py(48) / errors.py(8)
> - tests/ 16 个测试文件，337 项单测全绿基线
>
> 本变更性质：**行为不变的架构重构与缺陷治理**。设计核心为"目标模块边界 + 依赖方向 + 迁移方案 + 缺陷治理方案"，不新增业务行为。

---

## 1. 架构总览变更

### ADDED
- **分层目标架构（entry → runtime → 业务域 → 支撑域 → 标准库/SDK，单向依赖）**：
  - entry（进程入口/装配）：`earobot.py` 收敛为启动、装配与事件接入；含启动时 `_cleanup_stale_gateways`（L6491）与认证后补检扫描触发（L6184）的装配点
  - runtime（编排）：新增 `RuntimeContext` 依赖注入容器（承载 STATE、CONFIG_LOADER、SECRETS、agent 句柄等运行时依赖），替代模块间对 earobot.py 全局符号的直接引用
  - 业务域：intent routing（意图路由分发）、behavior（行为编排）、mr-review（service / protection / resume / digest 四子域 + faq 协同）
  - 支撑域：config / session / ws_sender / paths / template / prompts / validators / duty / errors / gateway（网关进程与生命周期管理）
- **eabot/ 禁止反向依赖 earobot**：`eabot/` 包内任何模块不得 `import earobot`，以测试断言固化（扫描 `eabot/**/*.py` 源码 import 语句）

### MODIFIED
- [模块结构：eabot/ 分层化扩展 + earobot.py 职责收敛为入口装配] ← (原为: earobot.py 6532 行巨石文件承载入口/路由/检视/补检/恢复/网关/定时任务/FAQ/状态持久化全部职责；eabot/ 仅为阶段一~三局部解耦产物，behavior.py 与 earobot.py 中 ~5000 行业务逻辑双向纠缠（earobot.py 大量调用 `_behavior.*`，如 L5057、L5213），`WSBot` 单类聚合消息收发、MR 检视闭环、恢复、补检、排队、摘要等 70+ 方法)

### REMOVED
- （无）

## 2. 整体设计变更

### ADDED / MODIFIED / REMOVED

**MODIFIED（划分原则）**：由"按演进章节（ch12~35）纵向叠加"改为"按模块域横向分层"：
- **划分原则**：模块域 = intent routing / behavior / session+ws_sender / mr-review[service/protection/resume/digest]+faq / 支撑域（config、errors、validators、duty、paths、template、prompts、gateway）/ entry。ch35 补检扫描与网关清理归入 mr-review 的 **resume 子模块**与 **gateway 生命周期管理**（`_classify_resume_scan` 纯函数可直接迁移）。
- **分解方式**：渐进式分层重构——先收敛入口职责到编排层，再按模块域逐个搬迁；每步行为不变、337 单测全绿后再进行下一步。
- **协调机制**：`RuntimeContext` 依赖注入（业务域通过 context 获取 STATE/config/sender 等能力，不直接 import earobot 全局符号）；`CFG` 全局变量保留过渡兼容并标注"禁新引用"（现有 `_live()` 读配置路径逐步迁移到 context）；`STATE` 跨线程访问收敛为 context 内受控访问点（消除时序竞争面）。
- **技术栈**：纯 Python 标准库 + 既有 SDK（welink WS 网关、codehub CLI、codeagent SDK），不引入新框架/组件/数据库/前端/新外部 API。

**ADDED（架构原则，可验证化）**：

| # | 架构原则 | 可验证约束 |
|---|---------|-----------|
| P1 | 单向依赖：entry → runtime → 业务域 → 支撑域 → 标准库/SDK | 测试断言：无循环 import；eabot/ 无 `import earobot`；业务域不 import entry |
| P2 | 行为不变式：对外可观测行为（含 ch35 补检/网关清理）重构前后逐项一致 | 337 基线单测全绿 + ch35 行为专项单测（state 判定/单轮上限/引用回执/清理规则）全绿 |
| P3 | 异常不逃逸：IO/网络边界必须 try/except + 日志，禁止裸 except | 代码扫描 + 针对性单测（网关历史失败/网关配置缺失/netstat 失败等场景进程存活） |
| P4 | 资源有界：缓存/队列/列表均有上限或过期机制 | 现有先例沿用：`done_msg_ids` 上限 100（L5193）、`_recent` 去重窗口 5s（L2828-2829）；排查中发现的其余无界结构逐一治理 |
| P5 | 配置单一事实来源：默认值/schema/文档/代码行为四者一致 | ch35 的 5 个配置键逐项核对 `eabot/config.py` L119-123、`eabot_config/config.schema.json`、`eabot_config/config.example.json`、`docs/configuration.md` |

## 3. 模块分解设计变更

### ADDED
- **mr-review/resume 子模块**（新建 `eabot/mr_review/resume.py`）：聚合重启恢复三机制——三十四章中断恢复（`_classify_resume_action` L1141、`_notify_resume` L1244、`_resume_interrupted` L4873、`_resume_output` L4937、`_resume_pending` 收集 L2869）与三十五章补检扫描（`_classify_resume_scan` L1157、`_replay_scan_on_startup` L5017、`_scan_local`/`_parse_history` 数据源、`_handle_mr_replay_cmd` L4754 管理员补检入口）。纯函数（`_classify_resume_action`/`_classify_resume_scan`/`_review_inject_allow`）与 IO 函数（`_query_group_history`）直接迁移，签名不变。
- **gateway 生命周期管理**（新建 `eabot/gateway.py`）：聚合 `start_welinkbot`（L2796）、`_ws_port_listening`（L2707）、`_cleanup_stale_gateways`（L2725）、`_query_group_history`（L1192）。归支撑域，可被 entry 与 mr-review/resume 依赖。
- **mr-review/service、protection、digest 子模块**：`WSBot` 中 MR 检视执行链（`_start_mr_review` L5274、`_run_mr_review` L5379、`_execute_mr_output` L3049 及 note/discussion/notify 步骤）、高风险回复保护（`_judge_replies_llm` L3528、`_apply_reply_verdicts` L3590、`_auto_resolve_issues` L3672 等）、定时摘要（`action_mr_owner_digest` L1019、`_build_mr_progress_list` L4292 等）分别归入。
- **RuntimeContext**（新建 `eabot/runtime.py`）：依赖注入容器。

### MODIFIED
- intent routing：`classify_intent`（L1687）、`match_command`（L1649）、`match_chitchat`（L1674）、`_parse_router_label`（L1703）及 handle_* 分发族（L1732-2548）从 earobot.py 迁出，与配置加载解耦 ← (原为: 与入口/行为逻辑交织于 earobot.py)
- behavior：`eabot/behavior.py` 保持既有 36 个纯函数/`MRReviewTask` 类不动，仅调整依赖方向（只依赖支撑域） ← (原为: 被 earobot.py 单向依赖但职责边界未在分层架构中显式声明)
- session+ws_sender：`eabot/session.py`（`SessionRouter`）、`eabot/ws_sender.py` 定位不变，收敛为基础设施层 ← (原为: 定位不变，依赖方向未受控)
- entry：`earobot.py` 收敛为入口装配（main L6473、`WSBot` 骨架、回调装配 L6455）← (原为: 6532 行全职责巨石文件)

### REMOVED
- （无模块删除；仅 `CFG` 全局直读路径进入受控过渡期，最终以 `RuntimeContext` 取代——不删除 `CFG` 符号本身）

## 4. 代码架构设计变更

### ADDED
- `eabot/mr_review/`（子包：`service.py` / `protection.py` / `resume.py` / `digest.py` / `faq.py`）
- `eabot/gateway.py`
- `eabot/runtime.py`（RuntimeContext）
- `eabot/intent/`（子包：`classify.py` / `handlers.py`，按现有函数族归组）
- `eabot/state.py`（`load_state` L474 / `save_state` L487 / `skey` L577 及 STATE 受控访问）

### MODIFIED
- `earobot.py`（根目录）← 体量从 6532 行收敛为入口装配（目标 <500 行，WSBot 仅保留 WS 连接/消息泵骨架，方法体委托各域模块）
- `tests/`：随迁移同步更新 import 路径并新增架构约束断言测试（依赖方向、无反向 import）；测试文件按模块域对齐命名

### REMOVED
- （无目录删除）

## 5. 业务模块变更索引

| 模块 | 子模块 | 变更类型 | 涉及子节 |
|------|--------|----------|----------|
| 治理与质量域 | 架构治理（增量检查） | ADDED | 6.1（实现逻辑/日志） |
| entry | 入口装配 + RuntimeContext | ADDED | 6.1（实现逻辑/类/性能/集成/日志） |
| mr-review | resume（中断恢复 + ch35 补检扫描） | ADDED | 6.1（实现逻辑/性能/集成/日志） |
| mr-review | service / protection / digest / faq | ADDED | 6.1（实现逻辑/性能/集成/日志） |
| gateway | 网关生命周期（含 ch35 残留清理） | ADDED | 6.1（实现逻辑/集成/日志） |
| 支撑域 | config / state / session / ws_sender / behavior / validators / duty / errors | MODIFIED | 7（依赖方向与异常策略收敛） |
| 全局 | 缺陷治理（Bug/异常/性能/配置一致性） | ADDED | 6.1（实现逻辑/性能/日志） |

> 前端（6.2）不涉及：proposal 第 7 节确认无前端维度，本变更纯后端/代码治理。数据库模型（6.1.3）不涉及：项目无数据库。API 接口（6.1.5）不涉及：无对外 REST API 变更（HTTP 回调服务 `start_callback_server` L6455 为既有内部接口，行为不变）。

## 6. ADDED Requirements

### DD-001: 治理与质量域 / 增量检查（ADDED）

#### 6.1 后端

##### DD-001 6.1.1 实现逻辑设计

**关联UC**: UC001

对 ch31~ch35（421ec34、a3b400b）做只读代码检视式增量检查，重点核验当前代码事实：

- **ch35 补检扫描链路**：`WSBot._on_raw_message` 认证成功后 `mr_replay_on_startup` 为 true 时 `asyncio.create_task(self._replay_scan_on_startup())`（L6184-6185）→ 延迟 30s（L5103，不阻塞消息泵）→ 读 `mr_replay_scan_minutes`（默认 10）/`mr_replay_max_per_scan`（默认 3，L5104-5105）→ 群范围 `mr_resume_scan_groups` 优先、空则取全部 `mr_review` 行为群（L5112-5122）→ 数据源① 本地 `chat.jsonl`（`_scan_local` L5028，按 `ts` 字符串比较过滤窗口、跳过 SELF_SENDER、`_behavior.extract_mr_links` 提取 content/quoted 中的链接）→ 数据源② `mr_resume_scan_history` 开启时 `_parse_history`（L5068）调 `_query_group_history`（L1192，POST `http://127.0.0.1:4084/im_query_history_message`，`X-Api-Secret` 取自 welinkbot 配置 `robot_api_key`，任何异常/非 0 code 返回 `[]` 静默降级）→ 逐条 `_classify_resume_scan`（L1157：entry 空→"review"；status=running→"resume"；fail→"review"；done 且 pending_steps 全 ok→"skip"；done 有未完成项→"review"）→ review 分支单轮上限 `max_n`（L5169）、回执模板 `mr_replay_scan_ack` 引用原消息（L5177）、`_start_mr_review(force_recheck=bool(entry), send_emoji=False)`（L5184-5187）→ resume 分支复制 state 条目进 `_resume_pending` 并触发 `_resume_interrupted`（L5159-5167）→ `done_msg_ids` 幂等，落盘截断 100（L5193）。
- **ch35 网关清理链路**：`main()` 启动时 `_cleanup_stale_gateways()`（L6491）→ Windows only（L2732）→ netstat 解析 4080 端口 LISTENING owner（含本地化状态名回退，L2740-2757）→ tasklist CSV 匹配 `WeLinkBot_3.0.4.0.exe` 同名 PID（L2762-2774）→ taskkill 非 owner 同名实例（L2776-2787）→ 任一环节异常打印一行不阻塞启动（L2790-2792）。
- **一致性比对**：与意图路由（`classify_intent` L1687）、MR 检视闭环（`_handle_mr_link` L5203）、FAQ 流程（`answer_question` L1563）的交互边界；补检扫描与消息处理并发启动的时序（`create_task` 后消息泵照常运行，`STATE` 读写存在竞争窗口——纳入 UC003 排查）。
- 发现问题写入问题清单（位置/类别/根因/严重等级/处置状态），全程只读。

##### DD-001 6.1.2 类设计

（无新增类；纯检查活动）

##### DD-001 6.1.3 数据库模型设计

不涉及（项目无数据库）。

##### DD-001 6.1.4 性能方案设计

（不涉及：只读检查，无性能指标数据源）

##### DD-001 6.1.5 API接口设计

不涉及（内部检查活动，无 API）。

##### DD-001 6.1.6 集成设计

不涉及新增集成；被检对象涉及既有 WeLinkBot 网关（WS 4080 / HTTP 4084）、CodeHub、codeagent SDK，均为只读观察。

##### DD-001 6.1.7 日志设计

| 日志类型 | 触发场景 | 记录内容 | 级别 |
|----------|----------|----------|------|
| 运行 | 增量检查结论输出 | 检查范围（commit）、逐文件行为影响结论、问题清单条目 | INFO（文档产出） |

### DD-002: entry / 入口装配 + RuntimeContext（ADDED）

#### 6.1 后端

##### DD-002 6.1.1 实现逻辑设计

**关联UC**: UC002

`earobot.py` 收敛为：`main()`（L6473 保留启动序：模块扫描 → 配置热加载 watch → `_cleanup_stale_gateways`（装配点，委托 `eabot/gateway.py`）→ `start_welinkbot` → `AGENT` 构建 → `WSBot` 实例化 → 回调服务 → 调度器 → `connect()`）、`WSBot` 骨架（WS 连接/认证/消息泵 `_on_raw_message`/去重/批量缓冲，业务方法体委托各域模块）、HTTP 回调装配（L6340-6472）。

`RuntimeContext`（`eabot/runtime.py`）承载：STATE（经 `eabot/state.py` 受控访问）、CONFIG_LOADER/`_live` 配置读取、SECRETS、bot 发送句柄（send_group_message / send_reply_with_quote / send_emoji_reply）、AGENT、RECORDS_DIR/FAQ 路径。业务域函数签名由"读全局"改为"参数收 context 或显式依赖"；`CFG` 保留过渡兼容并加注释"禁新引用"。

迁移顺序（每步 337 单测全绿）：① state/config 支撑先行（纯搬迁）→ ② gateway → ③ mr-review/resume（ch35 纯函数直接迁移）→ ④ mr-review service/protection/digest → ⑤ intent routing → ⑥ behavior 编排收敛 → ⑦ WSBot 方法体委托化收敛。

##### DD-002 6.1.2 类设计

| 类名 | 职责 | 关键方法 | 关联类 |
|------|------|----------|--------|
| RuntimeContext | 运行时依赖注入容器；持有 STATE/config/secrets/sender/agent 句柄；提供受控访问点 | `__init__(state, loader, secrets)`、`live(key, default)`、`state()`、`sender()` | ConfigLoader、SessionRouter、WSBot |
| WSBot（瘦身后） | WS 连接、认证、消息泵、去重/批量缓冲；消息分发委托 intent/behavior 域 | `connect`、`_on_raw_message`、`_safe_handle`、`handle_message`（分发骨架） | RuntimeContext、mr_review/service、intent |
| MRReviewTask（既有，eabot/behavior.py L1007） | 检视任务数据类（签名不变） | — | service/resume |

```mermaid
classDiagram
    class WSBot{ +connect() +_on_raw_message() }
    class RuntimeContext{ +live() +state() +sender() }
    class IntentRouter{ +classify_intent() +dispatch() }
    class MRReviewService{ +start_review() +run_review() }
    class Resume{ +replay_scan() +resume_interrupted() +classify_resume_scan() }
    class Gateway{ +start_welinkbot() +cleanup_stale_gateways() +query_group_history() }
    class ConfigLoader{ +current +watch() }
    WSBot --> RuntimeContext : 注入
    WSBot --> IntentRouter : 分发
    IntentRouter --> RuntimeContext
    RuntimeContext --> ConfigLoader
    WSBot --> MRReviewService
    MRReviewService --> Resume : 恢复/补检
    Resume --> Gateway : 历史查询
    Gateway --> ConfigLoader : welinkbot 配置
```

##### DD-002 6.1.3 数据库模型设计

不涉及（项目无数据库）。

##### DD-002 6.1.4 性能方案设计

| # | 场景 | 并发量 | 数据量 | 目标响应(ms) | 方案 |
|---|------|--------|--------|--------------|------|
| 1 | 启动装配（含网关清理+补检扫描触发） | 单进程 | 39 仓/337 测试 | 启动路径无新增可观测延迟 | `_replay_scan_on_startup` 维持延迟 30s + `create_task` 不阻塞消息泵（L5103 现状保留）；`_scan_local`/`_parse_history` 维持 `run_in_executor` 线程池执行（L5127/5136 现状保留） |
| 2 | 群消息处理 | 单 WS 连接事件循环 | 每日消息量级（无量化数据源） | 不劣于现状 | 消息泵仅做分发；迁移不改去重窗口（5s）与批量防抖（3.0s）时序 |

##### DD-002 6.1.5 API接口设计

不涉及（无对外 API 变更；HTTP 回调 `start_callback_server` L6455 路径与报文契约不变）。

##### DD-002 6.1.6 集成设计

- 集成点：WeLinkBot.exe 网关（WS 4080 收发 / HTTP 4084 网关管理 API）、codeagent SDK（`agent_client.build_agent`，main L6496-6499）、配置热加载（`CONFIG_LOADER.watch(interval=5.0)`，L6487）。
- 外部系统故障应对：网关未就绪 → `_ws_port_listening` 探测跳过启动（L2798）；网关历史 API 失败 → `_query_group_history` 返回 `[]` 静默降级（L1238-1241）；codeagent 不可用 → 既有 SDK/-p 回落链不变。

##### DD-002 6.1.7 日志设计

| 日志类型 | 触发场景 | 记录内容 | 级别 |
|----------|----------|----------|------|
| 运行 | 启动 | 残留网关清理数（现状 L6492 `残留网关清理: N 个`）、补检扫描统计（现状 L5195-5199 范围/群/候选/命中/跳过/恢复/补检） | INFO |
| 运行 | 补检/恢复异常 | 类型+消息（现状 L5181-5183 回执失败、L5201 扫描异常、L1269/1275 通知失败） | WARN |
| 运行 | 消息处理异常 | 异常类型+traceback+群内错误回执（现状 L6155-6166） | ERROR |

### DD-003: mr-review / resume 子模块（中断恢复 + ch35 补检扫描）（ADDED）

#### 6.1 后端

##### DD-003 6.1.1 实现逻辑设计

**关联UC**: UC002（行为不变式核心承载）、UC001（检查对象）、UC003（并发竞争治理）

目标归属（签名不变，仅搬迁）：

| 现位置（earobot.py） | 目标 | 迁移方式 |
|------|------|---------|
| `_classify_resume_action(mode, stage2_exists, slot_free) -> str`（L1141） | `eabot/mr_review/resume.py` | 纯函数直接迁移 |
| `_classify_resume_scan(entry, pending_steps) -> str`（L1157） | 同上 | 纯函数直接迁移（四类 state 判定 + `pending_steps` 双格式兼容：`{step:{"ok":bool}}` 或 `{step:"ok"/"fail"}`，L1179-1185） |
| `_review_inject_allow(now_ts, window, max_per_min, span_sec) -> tuple`（L1278） | 同上 | 纯函数直接迁移 |
| `_query_group_history(group_id, count=50, timeout=15) -> list`（L1192） | `eabot/gateway.py`（resume 依赖它） | IO 函数迁移，保留三级降级：配置不存在（L1204-1206）→ 配置读取失败（L1210-1213）→ 请求异常/非 0 code（L1225-1228、L1238-1241）均返回 `[]` |
| `_notify_resume(bot, gid, msg_id, trigger, url, action, entry)`（L1244） | `resume.py` | 保持"失败不抛"语义（L1268-1269、L1274-1275 双通道各自捕获） |
| `WSBot._resume_interrupted`（L4873）/`_resume_output`（L4937）/`_resume_mr_queue`（L4864） | `resume.py`（改为收 context/bot 句柄的模块级协程） | 行为不变 |
| `WSBot._replay_scan_on_startup`（L5017，含 `_scan_local` L5028 / `_parse_history` L5068） | `resume.py` | 行为不变；`_parse_history` 的 epoch ms→s 归一（L5080-5081）与多字段名兼容（sender/senderAccount/from、msgId/messageId/id，L5084-5091）原样保留 |
| `WSBot._handle_mr_replay_cmd`（L4754） | `resume.py`（管理员补检命令入口） | 行为不变 |
| `_resume_pending` 收集（L2869-2876，`__init__` 扫 `STATE["mr_reviews"]` 中 running 条目） | resume 模块初始化函数，WSBot 装配时调用 | 行为不变 |

行为不变式清单（重构验收对照）：
1. 补检触发：仅 `mr_replay_on_startup=true` 且 WS 认证成功后触发，延迟 30s；
2. 判定路由：`_classify_resume_scan` 四分支 → skip/resume（复制条目+`_resume_interrupted`）/review（首检 `force_recheck=False` 或重检 `force_recheck=bool(entry)`）；
3. 单轮上限：`started >= max_n` 打印"超过单轮上限"日志并 continue（L5169-5172）；
4. 回执：`mr_replay_scan_ack` 模板 + `send_reply_with_quote` 引用原消息（L5174-5180）；
5. 幂等：`done_msg_ids` 落盘截断 100（L5193）；
6. 降级：网关历史失败返回 `[]`，不中断启动与其余群补检。

**并发竞争治理（UC003 设计项）**：补检扫描 `create_task` 与消息处理并发读 `STATE["mr_reviews"]`/`mr_output_pending`，`save_state` 与消息处理路径的 `save_state` 存在丢失更新窗口。方案：`eabot/state.py` 提供 `state.update(key, fn)` 受控变更入口（单一异步锁串行化写-落盘），resume/service 全部改经该入口；读取路径无锁（快照语义，与现状一致）。

##### DD-003 6.1.2 类设计

（无新增类；以模块级函数组织，`MRReviewTask` 数据类沿用 `eabot/behavior.py` L1007）

##### DD-003 6.1.3 数据库模型设计

不涉及（项目无数据库）。

##### DD-003 6.1.4 性能方案设计

| # | 场景 | 并发量 | 数据量 | 目标响应(ms) | 方案 |
|---|------|--------|--------|--------------|------|
| 1 | 启动补检扫描读 chat.jsonl | 1（executor 线程） | chat.jsonl 全量行（按群过滤） | 不劣于现状 | 维持现状：逐行流式读 + chatKey/ts 前置过滤（L5035-5051）；后续治理项：大文件下的窗口内早停（ts 升序假设成立时可 break）作为 UC003 性能排查候选，未确认前不改 |
| 2 | 网关历史查询 | 3 群 × 1 次 | count=50/群 | timeout 15s 上界（现状 L1193） | 维持现状同步 urllib + executor 执行 |

##### DD-003 6.1.5 API接口设计

不涉及（resume 对外仅通过 WSBot 消息行为呈现，无 API）。

##### DD-003 6.1.6 集成设计

- 集成点：WeLinkBot HTTP 4084 `im_query_history_message`（鉴权 `X-Api-Secret`，取 `_live("welinkbot_config")` 指向文件的 `robot_api_key`）；本地 `RECORDS_DIR/chat.jsonl`；`STATE` 落盘文件。
- 故障应对：见 6.1.1 三级降级；`_resume_interrupted` 自身异常仅打印（L5201 同款策略）。

##### DD-003 6.1.7 日志设计

| 日志类型 | 触发场景 | 记录内容 | 级别 |
|----------|----------|----------|------|
| 运行 | 补检扫描完成 | 范围/群数/候选/命中/跳过/恢复/补检（是否含网关历史）（L5195-5199） | INFO |
| 运行 | 超单轮上限 | 上限值+待处理 mr key+msgId（L5170-5171） | WARN |
| 运行 | 降级/失败 | 网关配置缺失/读取失败/查询失败 code/查询异常/回执失败/通知失败/扫描异常（L1205、1211、1226、1239、5182、5201） | WARN |
| 运行 | 网关清理 | 同名进程数/端口 owner/清理数（L2788-2789）、终止明细（L2784） | INFO |

### DD-004: mr-review / service、protection、digest、faq（ADDED）

#### 6.1 后端

##### DD-004 6.1.1 实现逻辑设计

**关联UC**: UC002

- **service**：`_handle_mr_link`（L5203）、`_start_mr_review`（L5274）、`_run_mr_review`（L5379）、`_execute_mr_output`（L3049，note/discussion/notify 三步骤 + `_step` 重试）、排队族（`_enqueue_mr` L4560、`_drain_mr_queue` L4601、`_mr_queue_*` L4527-4696）、`_resolve_mr_number`（L4697）→ `eabot/mr_review/service.py`。
- **protection**：高风险回复保护链（`_judge_replies_llm` L3528、`_audit_reply_judge` L3572、`_apply_reply_verdicts` L3590、`_auto_resolve_issues` L3672、`_delete_old_recheck_notes` L3772、`_filter_closed_risks` L3997 等）→ `protection.py`；high/medium_func 需代码证据/人工关闭的保护规则不变。
- **digest**：`action_mr_owner_digest`（L1019）、`_build_mr_stats_line`（L4249）、进度查询族（L4268-4526）→ `digest.py`。
- **faq**：`load_all_kb`（L694）、`write_kb`（L699）、`merge_pending_to_faq`（L779）、`answer_question`（L1563）、`_mr_faq_path_for`（L1550）→ `faq.py`。**性能治理设计（UC003）**：`load_all_kb` 每次全量读 FAQ.md —— 治理为 mtime 缓存（文件未变直接复用上次内容，行为等价：读语义不变）；配套单测验证缓存命中/失效路径。
- 迁移均签名不变或仅以 context 显式化隐式全局依赖；`WSBot` 方法体变为薄委托。

##### DD-004 6.1.2 类设计

（沿用 `MRReviewTask`；无新增类）

##### DD-004 6.1.3 数据库模型设计

不涉及。

##### DD-004 6.1.4 性能方案设计

| # | 场景 | 并发量 | 数据量 | 目标响应(ms) | 方案 |
|---|------|--------|--------|--------------|------|
| 1 | 每消息 FAQ 命中检查 | 单事件循环 | FAQ.md（现有单文件） | 命中路径无重复磁盘全量读 | `load_all_kb` mtime 缓存（DD-004 6.1.1） |
| 2 | MR 检视并发 | 全局 slot 上限（agent_client 层现状） | 每仓并发 1（`_mr_repo_busy` L4527） | 不变 | 并发控制维持 agent_client 层，service 仅委托 |

##### DD-004 6.1.5 API接口设计

不涉及。

##### DD-004 6.1.6 集成设计

集成点（CodeHub CLI、codeagent、WeLink 发送）故障应对策略维持现状（各步骤 try/except + `_step` 重试，L3085）。

##### DD-004 6.1.7 日志设计

维持 `[MR检视]`/`[MR摘要]` 前缀既有日志（如 L1093、L1136-1137），迁移不改日志文案（行为不变式含日志可观测面）。

### DD-005: gateway / 网关生命周期管理（ADDED）

#### 6.1 后端

##### DD-005 6.1.1 实现逻辑设计

**关联UC**: UC001（检查对象）、UC002（迁移）

`eabot/gateway.py` 聚合：`start_welinkbot`（L2796，端口已监听跳过/未配置假设手动启动/`DETACHED_PROCESS` 启动+5s 等待）、`_ws_port_listening`（L2707，从 `WS_URL` 正则解析 host/port 探测）、`_cleanup_stale_gateways`（L2725，规则不变：仅 Windows、仅杀同名 `WeLinkBot_3.0.4.0.exe` 且非 4080 端口 owner 的 PID、任一解析失败打印不阻塞）、`_query_group_history`（L1192）。依赖仅支撑域（config 读 welinkbot_config 路径）。风险点固化：镜像名硬编码 `WeLinkBot_3.0.4.0.exe`（L2734）——作为配置一致性排查候选项（与 welinkbot 实际版本演进的漂移风险），在 UC003 排查中评估是否改为从 `WELINKBOT_EXE` 推导，评估未定前不动。

##### DD-005 6.1.2 类设计

（无新增类）

##### DD-005 6.1.3 数据库模型设计

不涉及。

##### DD-005 6.1.4 性能方案设计

不涉及（单次启动/单次查询，timeout 15s 上界已固化，L1193）。

##### DD-005 6.1.5 API接口设计

不涉及（`im_query_history_message` 为既有网关侧接口，本设计仅迁移调用方）。

##### DD-005 6.1.6 集成设计

- 集成点：WeLinkBot.exe 进程管理（tasklist/taskkill/netstat）+ HTTP 4084；故障应对见各函数既有 try/except（L2758-2760、2772-2774、2785-2787、2790-2792）。

##### DD-005 6.1.7 日志设计

`[网关清理]` 前缀系列（L2759、2773、2784、2788、2791）、`[补检]` 网关历史降级日志（DD-003 表），迁移不改文案。

### DD-006: 治理与质量域 / 缺陷排查与根因修复（ADDED）

#### 6.1 后端

##### DD-006 6.1.1 实现逻辑设计

**关联UC**: UC003、UC004

四类问题全量排查（eabot/ 全模块 + earobot.py 6532 行，含 ch35 新增路径），分级 critical/major/minor，逐项根因+修复+回归：

| 类别 | 已确认的排查锚点（当前代码事实） |
|------|------|
| Bug/逻辑 | `_classify_resume_scan` 分支边界（pending_steps 双格式兼容 L1179-1185）；`_parse_history` 时间戳归一（L5080-5081）；`_handle_mr_link` 引用多链接提取（L5222-5226 实盘修复过的回归面） |
| 异常处理 | 全量扫描裸 except / 吞错点；IO/网络边界补 try/except+日志；ch35 路径现状已较完备（`_query_group_history`/`_cleanup_stale_gateways`/`_replay_scan_on_startup` 全包），重点转向其余存量路径与 `_scan_local` 的 `except OSError` 覆盖面（L5064-5065，json 解析失败已 continue，文件编码错误路径已 errors=replace） |
| 性能/时序 | `load_all_kb` 每消息全量重读（L694-697，治理方案见 DD-004）；ConfigLoader schema 重复读（热加载轮询路径，排查确认后缓存）；无界缓存排查（`_recent` 有 5s 窗口但字典条目无淘汰——确认是否需要窗口外清理）；STATE 跨线程/跨 task 竞争（治理方案见 DD-003：state.update 受控入口）；ch35 补检扫描与消息处理并发启动竞争（同 DD-003） |
| 配置一致性 | ch35 5 个配置键四源核对（config.py L119-123 / config.schema.json / config.example.json / docs/configuration.md）；`mr_replay_max_per_scan` 文档口径（delta-spec 称"4 个新配置项"与代码 5 键的事实差异，以代码为准修正文档） |

修复纪律：根因修复非症状修补；权限行为（7 群响应 + 6 群白名单、真@才应答）不变；每项修复至少 1 条新增/修改单测覆盖原缺陷场景。

##### DD-006 6.1.2 类设计

（无新增类）

##### DD-006 6.1.3 数据库模型设计

不涉及。

##### DD-006 6.1.4 性能方案设计

| # | 场景 | 并发量 | 数据量 | 目标响应(ms) | 方案 |
|---|------|--------|--------|--------------|------|
| 1 | FAQ 命中路径 | 单事件循环 | FAQ.md 单文件 | 消除每消息全量磁盘读 | mtime 缓存（DD-004） |
| 2 | 配置热加载轮询 | 1（watch 线程，5s 间隔） | config.json + schema | schema 解析不重复 | 排查确认后按 mtime 缓存 schema 验证结果 |
| 3 | STATE 写落盘 | 补检/消息处理并发 | state.json | 无丢失更新 | `state.update` 受控入口 + 异步锁（DD-003） |

##### DD-006 6.1.5 API接口设计

不涉及。

##### DD-006 6.1.6 集成设计

不涉及新增集成；修复涉及的外部系统（WeLink/CodeHub/veda/网关）异常路径治理见 6.1.1。

##### DD-006 6.1.7 日志设计

| 日志类型 | 触发场景 | 记录内容 | 级别 |
|----------|----------|----------|------|
| 审计（文档） | 每个问题/每个修复 | 问题清单条目（位置/类别/根因/严重等级/处置状态）、修复报告条目（根因/改动点/验证方式/验证结果），存放 `docs/changes/arch-refactor-and-bugfix-audit/` | 文档 |
| 运行 | 修复引入的降级点 | 与既有 `[补检]`/`[网关清理]`/`[恢复]` 风格一致的 类型+消息 单行 | WARN |

## 7. MODIFIED Requirements

> 无既有 UC/DD 规格可修改（首个设计化变更）。既有模块的内部变更以 MODIFIED 语义登记：

### DD-101: 支撑域 / config + state + session + ws_sender + behavior + validators + duty + errors

##### DD-101 依赖方向与异常策略（修改）

| 元素 | 修改后 | 原内容 |
|------|--------|--------|
| 依赖方向 | 支撑域仅被 runtime/业务域/entry 单向依赖；`CFG` 全局保留并标注禁新引用，新代码一律经 `RuntimeContext.live()` | earobot.py 与支撑域双向纠缠，`_live()`/CFG 直读散布全部路径 |
| STATE 访问 | `eabot/state.py` 受控入口（读快照 + `update` 串行写） | `STATE` 全局 dict 任意读写 + `save_state`（L487）多处直调，存在丢失更新竞争 |
| 异常策略 | errors.py 从 8 行占位扩展为统一异常分类与降级约定；禁止裸 except | 异常处理策略分散，各路径自定 |
| eabot/ 反向依赖 | 禁止 `import earobot`，测试断言固化 | 无约束 |

###### 7.1.5.1 API 端点变更清单

不涉及（无对外 API）。

### DD-102: entry / earobot.py

##### DD-102 体量与职责（修改）

| 元素 | 修改后 | 原内容 |
|------|--------|--------|
| earobot.py | 入口装配 + WSBot 骨架，目标 <500 行；111 个顶层函数与 WSBot 70+ 方法体全部下沉各域模块 | 6532 行巨石文件（入口/路由/检视/补检/恢复/网关/定时/FAQ/状态持久化全职责） |

###### 7.1.5.1 API 端点变更清单

不涉及（HTTP 回调报文契约不变）。

## 8. REMOVED Requirements

（无）

###### 8.1.5.1 API 影响评估

不涉及（无 API 删除）。

## 合并检查清单

- [x] DD 编号连续无冲突（ADDED：DD-001~DD-006；MODIFIED：DD-101/DD-102，无同编号双状态）
- [x] 章节 1-4 变更层级合规（结构性变更在 1-4，字段/接口级下沉 6-8；6.1.3 数据库/6.1.5 API/6.2 前端均标"不涉及"）
- [x] 设计变更关联 UC 编号（UC001~UC004）
- [x] 新增子模块已创建 specs/{模块}/{子模块}/design.md（不涉及：无子模块级规格化新职责，设计由本文档承载，与 delta-spec 第 3 章口径一致）

## 9. 范围边界

### 9.1 本次范围（IN）

| # | 范围项 | 关联设计元素 | 关联 UC |
|---|--------|--------------|--------|
| 1 | ch31~ch35 增量检查（重点 ch35 补检扫描/网关清理） | DD-001 | UC001 |
| 2 | entry 收敛 + RuntimeContext + WSBot 瘦身 | DD-002、DD-102 | UC002 |
| 3 | mr-review/resume 子模块（中断恢复+补检扫描迁移，行为不变） | DD-003 | UC002 |
| 4 | mr-review service/protection/digest/faq 迁移（含 load_all_kb mtime 缓存） | DD-004 | UC002/UC003 |
| 5 | gateway 生命周期模块（含 ch35 残留清理迁移） | DD-005 | UC002 |
| 6 | 四类缺陷全量排查与根因修复 + STATE 受控访问 | DD-006、DD-101 | UC003 |
| 7 | 支撑域依赖方向收敛 + eabot 反向依赖测试固化 | DD-101 | UC002 |
| 8 | 问题清单 + 修复报告产出 | DD-006（6.1.7） | UC004 |

### 9.2 不在本次范围（OUT）

- 新业务功能、新用户可见行为、新配置项（ch35 的 5 个配置键语义/默认值/开关行为不变）
- ch 系列业务规则本身的重构（只调结构不改规则：检视规则、回复保护规则、摘要口径均不动）
- 数据库/前端/部署架构变更；welink CLI、CodeHub 平台等外部系统组件
- FAQ_review.json 工作区修改与 openspec/ 目录处置
- `WeLinkBot_3.0.4.0.exe` 镜像名硬编码改配置化（仅评估记录，未拍板不动）
- chat.jsonl 大文件早停优化（仅排查候选，确认无风险后另行实施）

### 9.3 边界变更说明

相对 delta-spec 第 8 章"4 个新配置项"口径：当前代码 `eabot/config.py` L119-123 实际注册 **5 个** ch35 配置键（另有 `mr_replay_max_per_scan`，即单轮上限 3 的配置载体）。以代码为准，行为不变式覆盖 5 键；此差异同时作为配置一致性排查项（DD-006）修正文档口径。其余无差异。

## 10. 约束

- **行为不变为最高约束**：群消息响应（真@才应答、7 群响应 + 6 群内部白名单）、MR 检视流程（含 high/medium_func/fail/unknown 四级高风险回复保护）、FAQ 命中、定时 MR 摘要、重启后补检扫描（`mr_replay_scan_minutes` 回溯窗口 / `_classify_resume_scan` 四类 state 判定 / 单轮上限 3（`mr_replay_max_per_scan`）/ 引用原消息回执 / `_query_group_history` 静默降级）、网关残留清理（同名非端口 owner 规则）——重构前后逐项一致。
- **验收基线**：337 项单测全绿；每项修复至少 1 条新增/修改单测；codecheck 通过。
- **技术约束**：纯 Python，不引入新框架/组件；无数据库/前端/新外部 API。
- **迁移纪律**：每步迁移后全量单测必须全绿再进行下一步；测试失败定位为重构破坏则回退该步，不得改测试迁就；每步迁移对应一个独立 git commit（消息标注步序①~⑦），回滚 = `git revert` 该步 commit（不使用 reset --hard，保留审计轨迹）；模块间接口签名变更须同一变更内同步所有调用方。
- **流程约束**：增量检查阶段（UC001）全程只读；设计未定稿不推，评审+实施后一并 commit+push 只推一次（用户既定节奏）。

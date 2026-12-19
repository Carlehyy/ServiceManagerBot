# 服务经理智能团队 TypeScript 架构

作者：胡溢洋 / h00914276  
版本：1.0.0-rc.4（正式运行形态；Python 版仅作回退）

> **ACP-only 升级覆盖说明（2026-12-11，分支 `tmp/acp-module-upgrade-20261211`，未切换现网）**：本文的进程形态、端口与安全隔离仍有效，但以下小节已按现行实现被取代——「Agent 后端」（本机 ACP 是唯一后端，Pi/http/codeagent 旧取值不再启用任何后端，见 `local-acp.md`）、「调度器」（定时任务整体下线，`SMBOT_SCHEDULER` 不再使用）、「FAQ / 记录」与「`/autofix` 权限」（旧 FAQ 工作台与自动修复下线）。后台侧栏现为 8 个页面，`/sessions` 与 `/push` 经 Ctrl+K「更多页面」可达；原 `/overview`、`/roles`、`/system` 页面已下线，`/`、`/overview`、`/schedule`、`/system` 及未知路径跳 `/map`，`/roles` 跳 `/users`，`/models` 跳 `/assistants`。现行口径见 `docs/architecture/local-acp.md`、`docs/guides/runbook.md` 与 `apps/web/src/pages/admin/OWNERSHIP.md`。

本仓库以 **TypeScript 单进程** 为正式运行形态：消息处理、管理 API、管理后台都在 `apps/smbot` + `apps/web` 里。Python 版（`earobot.py` / `eabot/`，PM2 名 `weitsmbot`，端口 4081/4082）保留作回退，不要删除。配置目录仍为 `eabot_config/`（不要改名为 `config/`，以免和 WeLinkBot 冲突）。WeLinkBot.exe 仍是第三方依赖，放在 `gateway/`。

运行、切换与回退步骤见 `docs/guides/runbook.md`。最近一次基线校验见 `docs/releases/1.0.0-rc.4.md`。

## 技术选型

- Node 22+（ACP 迁移 CLI 使用 `node:sqlite`）、TypeScript strict
- HTTP：Fastify 5
- 后台前端：React + Vite（只含 Bot 管理页，不含 3100 采集器业务）
- 测试：Vitest
- 调度 cron：croner（时区 Asia/Shanghai）

## 目录

- `apps/smbot/src/`：正式进程源码（不要放到仓库根 `src/`，那个目录是 WeITSM 工作区，已被 gitignore）
  - `index.ts` 入口：拉起回调 / 管理 / 后台监听。开发期不启动、不接管现网 WeLinkBot，也不连接 4080。
  - `gateway/`：WS/HTTP 协议适配
  - `session/`：一人一场所 `dm_{人}` / `group_{群}_{人}`；空闲 30 分钟或「新任务」/「/会话重置」清上下文；兼容旧的 scene|scope|tier|topic 路由
  - `acl/`：严格轨按 `access_policy` 工号名单管控——白名单可对话、黑名单静默、名单外回固定提示；群聊与私聊共用同一份名单，旧群门禁仅旧轨（`legacyTestMode`）保留
  - `chat/`：收发解析、群引用 / 私聊直回、群只读上下文（默认 50 条 / 4 小时）、入站主路径、附件下载降级
  - `agent/`：可插拔模型后端、并发闸门、会话持久化、工具审计、SDK 权限交互与 Fallback
  - `templates/`：提示词与 JSON 模板（仓库根 `prompts/`、`templates/`，与 Python 共用）
  - `pyre.ts`：Python 正则兼容（`\b`/`\w` Unicode 语义）
  - `features/`：业务模块，只依赖 `features/context.ts` 的 `BotDeps`
  - `bot/`：`assemble.ts` 装配；`orchestrator.ts` 对拍 `wsbot.handle_message`
  - `admin/`：管理 API（配置、FAQ、值班、调度、日志/运行、工具审计；PM2 仅允许本 Bot 的 `smbot` 进程）
- `apps/web/`：管理后台页面
- Python 代码原样保留，作为回退

## 开发期端口（禁止占用 4080/4081/4082）

| 用途 | 默认 | 环境变量 |
| --- | --- | --- |
| 回调 `/send` `/review` | 127.0.0.1:4181 | `SMBOT_CALLBACK_PORT` |
| 管理 API | 127.0.0.1:4182 | `SMBOT_ADMIN_PORT` |
| 后台 UI | 127.0.0.1:3111 | `SMBOT_UI_PORT` |

管理令牌：`SMBOT_ADMIN_TOKEN` 或 `eabot_config/smbot_admin.token`（与现网 `admin_api.token` 分开）。

默认**不**连接 WeLink 网关。`SMBOT_CONNECT_GATEWAY=1` 且目标为 `ws://127.0.0.1:4080` 时会被拒绝，除非同时设置 `SMBOT_ALLOW_PROD_PORTS=1`（仅现网切换时使用）。即使允许生产端口，也**永远不能监听 4080**（那是 WeLinkBot）。

## 开发期安全隔离

- **发送**：未设置 `SMBOT_CONNECT_GATEWAY=1` 时一律走 `OutboxTransport`，只写 `data/smbot-dev/smbot-outbox.jsonl`。
- **运行期数据**：`SMBOT_DATA_MODE` 默认 `isolated`，写 `data/smbot-dev/`；绝不写 Python 的 `data/state.json`、`data/scheduler_state.json`。切换后才设为 `shared`。
- **调度器**：默认不启动；`SMBOT_SCHEDULER=1` 才启动。加载/监听的文件按数据模式决定（`features/scheduler-paths.ts`）：隔离模式只有 `data/smbot-dev/tasks_user.json`；共享模式同时加载 `data/tasks.json`（系统任务）与 `data/tasks_user.json`，并在启动、热加载与到点执行时都可见系统任务——修复了旧版“共享模式从不加载系统 tasks.json”的执行缺口。执行记录写 `scheduler_runs.jsonl`（isolated → `data/smbot-dev/`，shared → `data/`）。
- **agent 回发脚本**：`scripts/smbot_send.py` 只投递到 `SMBOT_CALLBACK_PORT`（默认 4181），拒绝 4081。
- **FAQ / 记录**：隔离模式读现网 `data/FAQ.md`（只读兜底），写入只发生在 `data/smbot-dev/`。
- **CodeHub 写操作**：默认关闭。只有 `SMBOT_CODEHUB_WRITE=1` 时才写；否则保护链只做规划。
- **启动续跑**：会在隔离 `smbot_state.json` 里收集孤儿任务；默认不向群自动续跑。
- **附件下载**：走网关 `im_download_file`；未连接时安全降级返回空路径。

## Agent 后端

`buildAgent` 按 `SMBOT_AGENT_BACKEND` / `smbot_agent_backend` / `agent_backend` 选择（`none` 关闭；`SMBOT_AGENT_ENABLED=0` 强制关闭）：

1. 未配置 / `auto`：`smbot_llm_*` 三件套齐全时走 http，否则走 **Pi**。
2. `pi` / `sdk` / `print`：一律走 **Pi**（现网旧配置 `agent_backend=sdk` 映射到 Pi）。
3. `http`：OpenAI 兼容接口（密钥只进请求头，不进日志）。
4. `codeagent`：显式回退开关，沿用旧逻辑（注入 `SdkRuntime` → 本机 codeagent `-p`；`FallbackAgent` 仅在请求**未被受理**时降级）。
5. Pi 权限门失败、模型未配置或都不可用 → `NullAgent`，**不自动回落 CodeAgent**。

后端选择表、权限门与钉死扩展详见 `pi-backend.md`。

测试用 `FakeAgent` / `FakeSdkRuntime` / `FakeCodeHub`。

## 已知修正（不要退回 Python 的错误行为）

- 定时/监听接收群号：用 `groupIdFromKey` / `receiverFor`，不用 `chat_key[2:]`。
- 空闲重置 / 「新任务」同时清裸会话键与场景化会话键。
- 进度扫描同时认旧键 `g:{gid}` 与新键 `group_{gid}_*`。
- 写工具受保护文件按真实 basename 比较。

## 切换前仍须确认

- 旧 `codeagent_sdk` Runtime 已由 Pi 取代，无需再接入：`agent_backend=sdk` 映射到 Pi；旧 sdk→`-p` 回落链仅剩显式 `SMBOT_AGENT_BACKEND=codeagent` 回退开关。
- 启动后续跑的对外推送只实现了收集与命令入口。
- 隔离模式不会跑系统 `tasks.json` 的 `faq_merge`；共享模式 + `SMBOT_SCHEDULER=1` 才会，这是预期行为（见 `docs/design/scheduled-tasks-v2.md`）。
- `/autofix` 权限保持与 Python 一致（权限内的人都能触发）。
- 切换现网必须显式 `SMBOT_ALLOW_PROD_PORTS=1`，本轮不执行。

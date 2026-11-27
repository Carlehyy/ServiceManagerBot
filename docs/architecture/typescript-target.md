# 服务经理Bot TypeScript 目标架构

作者：胡溢洋 / h00914276

本仓库正在用 TypeScript 重写为一个 Node 进程（消息处理 + 管理 API + 管理后台）。Python 版（`earobot.py` / `eabot/`，PM2 名 `weitsmbot`，端口 4080/4081/4082）在切换前继续提供现网服务。配置目录仍为 `eabot_config/`（不要改名为 `config/`，以免和 WeLinkBot 冲突）。WeLinkBot.exe 仍是第三方依赖，放在 `gateway/`。

## 技术选型

- Node 20+（本机现为 Node 22）、TypeScript strict
- HTTP：Fastify 5
- 后台前端：React + Vite（只迁 Bot 管理页，不含采集器业务）
- 测试：Vitest
- 调度 cron：croner（时区 Asia/Shanghai）

## 目录

- `apps/smbot/src/`：新进程源码（不要放到仓库根 `src/`，那个目录是 WeITSM 工作区，已被 gitignore）
  - `index.ts` 入口：拉起回调 / 管理 / 后台监听。开发期不启动、不接管现网 WeLinkBot，也不连接 4080。
  - `gateway/`：WS/HTTP 协议适配
  - `session/`：一人一场所 `dm_{人}` / `group_{群}_{人}`；空闲 30 分钟或「新任务」/「/会话重置」清上下文；兼容旧的 scene|scope|tier|topic 路由
  - `acl/`：按来源三维名单。空群白名单则群静默；人员拒绝回「没有权限」且不写入可写会话；admin 始终可对话
  - `chat/`：收发解析、群引用 / 私聊直回、群只读上下文（默认 50 条 / 4 小时）、入站主路径
  - `agent/`：可插拔模型后端（见下「Agent 后端」）、并发闸门、会话持久化、工具审计
  - `templates/`：提示词与 JSON 模板（仓库根 `prompts/`、`templates/`，与 Python 共用），`render` 对拍 template.py，`pyFormat` 对拍 str.format
  - `pyre.ts`：Python 正则兼容（`\b`/`\w` Unicode 语义），命令规则 `^/日志分析\b` 等依赖它
  - `features/`：业务模块，只依赖 `features/context.ts` 的 `BotDeps`，互不直接引用
    - `intent/`：命令规则 → 闲聊 → LLM 路由（失败默认 qa）；help / chitchat / skill / 答疑 / 会话 / 配置 handler
    - `watcher.ts`：/监听 命令族、解析校验、待确认、命中 + 冷却、执行并发结果卡片
    - `scheduler.ts`：任务表校验、到点触发、重叠跳过、超时不重试、退避重试、补跑、热重载、通知
    - `schedule-user.ts`：/定时 命令族与 agent 动作
    - `mr-review/`：链接识别、去重窗口、同仓排队 + 并发上限 + 按群轮询、full/quick/recheck 提示词、风险等级表情与汇总；CodeHub 只读端口
    - `autofix.ts`、`log-analysis.ts`、`teamwork.ts`、`duty.ts`、`faq.ts`、`pending.ts`
  - `bot/`：`assemble.ts` 装配全部依赖（入口与端到端测试共用）；`orchestrator.ts` 对拍 `wsbot.handle_message` 的完整顺序
  - `admin/`：管理 API（配置、FAQ、值班、调度、日志/运行、工具审计；PM2 仅允许本 Bot 的 `smbot` 进程）
- `apps/web/`：管理后台页面
- Python 代码原样保留，作为现网与回退

## 开发期端口（环境变量可改，但禁止占用 4080/4081/4082）

| 用途 | 默认 | 环境变量 |
| --- | --- | --- |
| 回调 `/send` `/review` | 127.0.0.1:4181 | `SMBOT_CALLBACK_PORT` |
| 管理 API | 127.0.0.1:4182 | `SMBOT_ADMIN_PORT` |
| 后台 UI | 127.0.0.1:3111 | `SMBOT_UI_PORT` |

管理令牌：`SMBOT_ADMIN_TOKEN` 或 `eabot_config/smbot_admin.token`（与现网 `admin_api.token` 分开，避免互相覆盖）。

默认**不**连接 WeLink 网关。只有显式设置 `SMBOT_CONNECT_GATEWAY=1` 且 `SMBOT_WS_URL` 不是 `ws://127.0.0.1:4080` 时才会连接（同 appid 只能有一个 WS 连接，连 4080 会挤掉现网 Python Bot）。

## 开发期安全隔离

- **发送**：未设置 `SMBOT_CONNECT_GATEWAY=1` 时一律走 `OutboxTransport`，只写 `data/smbot-dev/smbot-outbox.jsonl`，不会进任何群。
- **运行期数据**：`SMBOT_DATA_MODE` 默认 `isolated`，监听 / 用户定时 / 调度状态 / 会话状态 / 群近况写 `data/smbot-dev/`；绝不写 Python 的 `data/state.json`、`data/scheduler_state.json`。切换后才设为 `shared`。
- **调度器**：默认不启动；`SMBOT_SCHEDULER=1` 才启动，且隔离模式下只加载 `data/smbot-dev/tasks_user.json`（不加载系统 `tasks.json`，避免 faq_merge 改共享 FAQ）。
- **agent 回发脚本**：提示词里的 `send_msg_path` 指向 `scripts/smbot_send.py`，只投递到 `SMBOT_CALLBACK_PORT`（默认 4181），拒绝 4081。codeagent 子进程也会注入 `SMBOT_CALLBACK_PORT`。
- **CodeHub**：MR 检视只读（`checkAccess` 走 `codehub-cli mr view`），评论 / discussion / 自动 resolve 不写。

## Agent 后端

`buildAgent` 依次选择（`SMBOT_AGENT_BACKEND` 或配置 `smbot_agent_backend` 可指定 `print` / `http` / `none`）：

1. `http`：OpenAI 兼容接口，需要 `SMBOT_LLM_BASE_URL` + `SMBOT_LLM_MODEL` + 密钥（`SMBOT_LLM_API_KEY` 或 `eabot_config/secrets.json` 的 `smbot_llm_api_key`）。密钥只进请求头，不进日志与结果。
2. `print`：本机 codeagent `-p --session-id/--sessions`（Python `agent_backend=sdk` 也映射到这里，与 Python 降级路径一致）。
3. 都不可用 → `NullAgent`：安全回落，返回空结果，handler 给出「暂时无法回答」类提示。

`SMBOT_AGENT_ENABLED=0` 强制关闭。测试用 `FakeAgent`。

## 尚未迁移（切换前需补齐或确认可不迁）

- SDK 后端（serve / SSE / 权限交互）
- FAQ 合并、审核队列与管理员批复（faq.py：merge / review / apply_review_reply）
- MR 进度汇总与 owner 摘要（digest.py；目前只迁了「检视队列」查询）
- MR 保护链：CodeHub 评论 / discussion / 自动 resolve、回复裁决、坏味道归档（protection.py）
- 启动续跑 / 重放与注入限流（resume.py）、MR 补检 / 编号命令
- 模块扫描（modules.py，`modules_desc` 目前直接取配置）
- 附件下载（网关 action 响应），业务文件完整性检查，write_kb / log_qa

## 启动

在仓库根目录：

```powershell
npm install
npm test          # Vitest：单元 + 对拍 + 端到端（FakeAgent + outbox）
npm run typecheck
npm run build
npm start
# 或开发：npm run dev
```

浏览器打开 http://127.0.0.1:3111/ ，用 `smbot_admin.token` 登录。

## 切换（尚未执行）

把 PM2 `weitsmbot` 从 `python earobot.py` 改到 Node，必须在测试对拍通过、新服务在备用端口验证可用之后，并且可回退到 Python。未满足前不要切换。

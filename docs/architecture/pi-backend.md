# Pi 后端与第一期权限门（隔离开发）

本说明记录历史 `feat/pi-backend` 的行为。`scripts/pi-smoke.ts`、`scripts/pi-dm-smoke.ts` 与 `scripts/pi-identity-smoke.ts` 保留作历史参考，在对应的旧版工作树及其锁定依赖中运行。现行 TypeScript 版使用[本机 ACP](./local-acp.md)。

在本分支里 **Pi 接替原 CodeAgent 的位置，是默认 Agent 后端**；CodeAgent 只保留为显式回退开关。模型由后台「模型配置」管理，见 [pi-model-config.md](./pi-model-config.md)。

## 后端选择（`SMBOT_AGENT_BACKEND` > `smbot_agent_backend` > `agent_backend`）

| 取值 | 行为 |
|---|---|
| 未配置 / `auto` | `smbot_llm_*` 三件套齐全时走 http，否则走 **Pi** |
| `pi` / `sdk` / `print` | 一律走 **Pi**（现网旧配置 `agent_backend=sdk` 映射到 Pi） |
| `codeagent` | 显式回退：旧逻辑（注入 SdkRuntime → `-p`） |
| `http` | 只走 http |
| `none` / `SMBOT_AGENT_ENABLED=0` | 关闭 |

Pi 权限门失败、模型未配置、SDK 运行时异常：返回 `NullAgent` 或拒绝该次请求，**不自动回落 CodeAgent**，也不回退到 ask。

## 钉死的权限扩展

- 包：MasuRii [`pi-permission-system`](https://www.npmjs.com/package/pi-permission-system)
- 版本：**0.8.0**（实施前已核对学生 npm 当前仍是 0.8.0，发布时间 2026-07-03；不跟 `latest`）
- 来源标识：`npm:pi-permission-system@0.8.0`
- gotgenes 分叉只作对照，第一期依赖不使用

## 强制加载

扩展必须安装在受控的 `PI_CODING_AGENT_DIR`（或 `SMBOT_PI_AGENT_DIR`）下：

`{agentDir}/extensions/pi-permission-system`

默认隔离目录是进程 `baseDir/.smbot-pi-agent`，不写现网 `eabot_config/` 或共享 `data/`。

**不能**只放到项目 `{cwd}/.pi/extensions`：未信任的项目扩展可能被 Pi 跳过。启动前校验：

1. 目录位置必须在受控 agentDir 内
2. `package.json` 的 name/version 必须恰好是 `pi-permission-system@0.8.0`
3. 入口文件存在
4. 会话 `loadedExtensions()` 必须包含该扩展；否则拒绝启动该次 Agent

## 平台侧缺口（不依赖扩展自己「尽量正确」）

| 规则 | 落地 |
|---|---|
| 配置解析失败 fail-closed | `parseJsonc` / `parsePolicyText` 抛 `PiGateError(policy_parse_failed)`，不回退到 ask，不启动 Agent |
| ask 无界面 = deny | WeLink、print/-p、以及任何 `hasUI=false` 的通道，`ask` 一律 deny |
| 第一期不启用 ask | `askEnabledForChannel()` 恒为 false；工作台以后若有可点确认界面，再只开那条通道；WeLink / 无界面通道始终 deny |
| 策略里若出现 ask | 规范化时改写成 deny 后再写入 `pi-permissions.jsonc` |
| 禁止 yoloMode | 读取到 `yoloMode: true` 拒绝启动；写入的扩展配置固定为 false；运行时 API 被锁住，无法打开 |
| 扩展未加载 | `assertPermissionExtensionLoaded` 失败则 `PiAgent` 不创建会话 |
| 入口名单 | 现有 pipeline / orchestrator ACL 仍是第一道闸；`allowed=false` / 非 `allow` 的 `aclDecision` 时 `PiAgent` 不 `start`、不 `createSession` |
| 工号 | 从 `dm_{工号}` / `group_{群}_{工号}`（或 `scene\|scope\|tier\|topic` 的 scope）传给 `createSession` / `prompt` |
| 默认策略 | 允许对话的人共用一份保守策略：只读类工具 allow，写文件 / bash / MCP / Skill / 外部目录 deny；被 deny 的项用于启动前不加载 |

## 代码路径

- `apps/smbot/src/agent/pi/policy.ts` — 策略、ask→deny、禁 yolo、JSONC fail-closed
- `apps/smbot/src/agent/pi/runtime.ts` — 受控目录、钉死安装与强制加载校验
- `apps/smbot/src/agent/pi/client.ts` — `PiAgent`（`AgentClient`）
- `apps/smbot/src/agent/pi/sdk-runtime.ts` — 真实运行时 `SdkPiRuntime`
- `apps/smbot/src/agent/pi/models.ts` — 模型配置、生成 Pi `models.json`、测试连接、NO_PROXY
- `apps/smbot/src/agent/factory.ts` — 后端选择（见上表）
- 测试：`apps/smbot/tests/pi-permission.test.ts`、`apps/smbot/tests/pi-models.test.ts`、`apps/smbot/tests/pi-faq-dm.test.ts`、`apps/smbot/tests/dm-context.test.ts`
- 冒烟：`npx tsx scripts/pi-smoke.ts [--seed-preset <key>] [model...]`；私聊记忆 / FAQ / 重启后首条：`SMBOT_LIVE_DIR=<现网目录> npx tsx scripts/pi-dm-smoke.ts`（只用 OutboxTransport，不发 WeLink）

## 真实 Pi SDK

- 依赖钉死：`@earendil-works/pi-coding-agent` / `pi-ai` / `pi-tui` **0.80.10**、`@sinclair/typebox` 0.34.52、`pi-permission-system` **0.8.0**（其 peer 范围上限是 0.80.x，所以不升 1.x）。Node 需 ≥ 22.19。
- `SdkPiRuntime.start()`：把 `PI_CODING_AGENT_DIR` / `PI_PERMISSION_SYSTEM_POLICY_AGENT_DIR` 指向受控目录（扩展在模块加载时读取）；`DefaultResourceLoader` 关闭 skills / prompts / themes / AGENTS.md，并用 `extensionsOverride` **只保留受控目录下的 `pi-permission-system`**；扩展加载有错误即拒绝启动。
- 会话：`SettingsManager.inMemory`、`SessionManager.inMemory`（进程重启后新建会话），`thinkingLevel=off`；工具只开放策略 allow 的只读工具（read/grep/find/ls），再 `excludeTools` 策略显式 deny 的工具；扩展在 agent 启动前还会再剔一遍（冒烟里故意放入 bash 验证过）。
- Pi 工作目录（工具可读范围）：`pi_cwd` > `source_repo`；都没有则用 `{agentDir}/workspace` 空目录。刻意不用仓库根（含 `eabot_config` 凭据）和 `codeagent_cwd`（CodeAgent 产品目录）。
- SDK 会话 `hasUI=false`，扩展里 `ask` 无法确认即 deny；yolo 在启动后被锁死并校验。
- **每会话独立 ResourceLoader**：扩展实例会缓存 ctx，共用一个 loader 时 ctx 属于最后创建的会话，先建的会话再调工具会得到 "extension ctx is stale"。`createSession` 每次新建 loader 并校验钉死的扩展已加载。
- **FAQ 单文件只读**：`withReadOnlyFiles()` 在默认全 deny 策略上只追加 `special["external_directory:<精确文件路径>"]="allow"`（路径按扩展的规范化规则：绝对化、win32 小写、正斜杠）。通配符、目录、相对路径忽略；每次写策略前先清掉旧的 `external_directory:*`，只按装配层传入的白名单重建。`tools.read` 仍受策略控制，写/改/bash/MCP/Skill 与其它外部路径仍全部 deny。
- **会话映射**：SQLite 只存 `pi:<key>` → 会话 ID，会话内容在内存里；读到映射后必须过 `sessionExists`，不存在就当新建。`once:*`（路由等一次性调用）不写映射，用完 `disposeSession`，启动时清掉 `kind='once'` 的遗留行。
- **私聊历史**：Pi 会话重启即丢，所以私聊 prompt 与路由上下文由 `features/dm-history.ts` 从 `records/chat.jsonl`、`records/questions.jsonl` 重建本人最近几轮（按 `dm_<人>` 严格过滤，限轮数/长度/24h）。
- 默认扩展来源：`{baseDir}/node_modules/pi-permission-system`（也可 `SMBOT_PI_PERMISSION_SOURCE` / `pi_permission_source`）。安装到受控目录时会把扩展声明的 `dependencies`（jsonc-parser）一并复制，agentDir 不在仓库内也能加载。
- **已知坑**：Node 22.20 的 `fs.cpSync` 在含中文的 Windows 路径（如 `临时空间`）上直接崩溃（0xC0000409），`runtime.ts` 改用手写递归复制 `copyDirSync`。
- 隔离 worktree 原先的 `node_modules` 是指向主仓库的 junction；为了不改主仓库依赖，已只删除 junction（`rmdir`）并在 worktree 内 `npm ci` 独立安装。

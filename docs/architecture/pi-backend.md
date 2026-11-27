# Pi 后端与第一期权限门（隔离开发）

本说明只覆盖隔离分支 `feat/pi-backend`，**不切换现网**。现网 TypeScript 进程与 WeLink 网关保持原样；CodeAgent（`print` / `sdk`）仍保留作回退后端。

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
- `apps/smbot/src/agent/factory.ts` — `SMBOT_AGENT_BACKEND=pi` 或 `agent_backend=pi` 时走 Pi；失败返回 `NullAgent`，不自动回落 print
- 测试：`apps/smbot/tests/pi-permission.test.ts`

真实 `@earendil-works/pi-coding-agent` SDK 通过 `PiRuntime` 注入。隔离测试使用 `FakePiRuntime`；未注入运行时时拒绝启动该次 Agent。默认 `agent_backend` 不变，现网仍走原 CodeAgent / 回落 `-p`。

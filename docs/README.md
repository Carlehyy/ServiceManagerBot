# 文档索引

> 当前口径（分支 `tmp/acp-module-upgrade-20261211`，ACP-only 升级，未切换现网）：TypeScript smbot，本机 ACP 是唯一 Agent 后端；Pi/CodeAgent 后端、定时任务、消息监听、旧 FAQ 工作台与自动修复已下线，Python 回退版及其数据保留。

## 现行文档（TypeScript smbot + 本机 ACP 助手）

- 运行、切换准备与回退：`guides/runbook.md`
- TypeScript 架构：`architecture/typescript-target.md`
- 本机 ACP Agent（唯一后端；机主独立登记、角色显式绑定、管理接口与边界）：`architecture/local-acp.md`
- 给指定人发消息（角色派发 MCP 接入；原后台手动派发入口已下线）：`guides/mcp-messaging.md`
- 消息推送（独立 `/push` 页与推送专用 MCP `/mcp/message-push`、推送密钥与在线员工目录）：`guides/message-push.md`
- 使用指南：`guides/服务经理Bot使用指南.md`
- 配置说明（TS/Python 共享配置目录的现行口径）：`guides/configuration.md`
- 反馈表访问（配合 Python 回退版的 /autofix 历史能力）：`guides/feedback-sheet-access.md`
- 版本记录见根 `CHANGELOG.md`（1.0.0-rc.3 为上一稳定候选，其后为「本地待发布」）。自测记录：`releases/1.0.0-rc.2.md`、`releases/1.0.0-rc.1.md`

## 管理面与设计

- 设计系统源（getdesign.md 对公开界面的独立分析，非官方品牌授权）：仓库根目录 `DESIGN.md`
- 按 DESIGN.md 落地说明（Mulish 替代、未照搬的社区形态）：`admin-ui-design-md.md`
- oil-ui 二次重构设计说明（含历史验证记录）：`admin-ui-oil-design.md`
- 角色与会话模型迁移说明（治理模式设计，§10-§19 为 access_policy 依据）：`design/roles-and-sessions-migration.md`
- 定时任务 v1（**历史设计**：功能已随 ACP-only 升级下线，文档保留供回退参考）：`design/scheduled-tasks-v2.md`

## 历史参考（不删；描述 Pi 时代口径，现行 ACP-only 下不适用）

- Pi 智能后端（曾是默认后端，已清退）：`architecture/pi-backend.md`
- Pi 模型配置（后台「模型配置」页已下线，`/models` 跳转 `/assistants`）：`architecture/pi-model-config.md`

## 历史归档（`archive/`，不删，仅作回滚参考）

以下四份为 Python 旧版架构文档，已加历史标注归档，描述的是 `earobot.py` + codeagent 时代的架构与部署（Python 回退版本身仍在仓库保留）：

- 定时任务（Python 版）：`archive/scheduled-tasks.md`
- 监听模式（Python 版）：`archive/watchers.md`
- 部署指南（Python 版，HTML）：`archive/deploy-guide.html`
- 架构设计（Python 版，HTML）：`archive/architecture.html`

`archive/` 目录另有更早的历史材料：`archive/EA_CHANGELOG.md`（CodeAgent EA 版本汇编）、`archive/code-review.md`、`archive/agent-space/`。

`design/`、`changes/` 是历史设计与改造记录，不是当前运行入口。

> 统一口径：历史文档描述 Python 旧版或 Pi 时代架构，仅作回滚参考；当前工作区为 TypeScript smbot + 本机 ACP 唯一后端（未切换现网）。

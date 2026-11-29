# 文档索引

## 现行文档（TypeScript smbot + Pi 智能后端）

- 运行、回退与切换：`guides/runbook.md`
- TypeScript 架构：`architecture/typescript-target.md`
- Pi 智能后端（默认后端、显式回退开关、权限门）：`architecture/pi-backend.md`
- Pi 模型配置（后台「模型配置」、内网 provider）：`architecture/pi-model-config.md`
- 当前已整理的稳定候选 1.0.0-rc.3（见根 `CHANGELOG.md`）；其后本地待发布改动见同文件「本地待发布」节。1.0.0-rc.2 自测记录（Pi 默认后端 + 模型配置）：`releases/1.0.0-rc.2.md`
- 稳定候选 1.0.0-rc.1：`releases/1.0.0-rc.1.md`
- 使用指南：`guides/服务经理Bot使用指南.md`
- 配置说明：`guides/configuration.md`
- 反馈表访问：`guides/feedback-sheet-access.md`

## 管理面与设计

- 设计系统源（getdesign.md 对公开界面的独立分析，非官方品牌授权）：仓库根目录 `DESIGN.md`
- 按 DESIGN.md 落地说明（Mulish 替代、未照搬的社区形态）：`admin-ui-design-md.md`
- oil-ui 二次重构设计说明（含历史验证记录）：`admin-ui-oil-design.md`
- 角色与会话模型迁移说明：`design/roles-and-sessions-migration.md`
- 定时任务 v1（后台管理 + 收件人行 + 执行记录 + 共享模式系统任务）：`design/scheduled-tasks-v2.md`

## 历史归档（`archive/`，不删，仅作回滚参考）

以下四份为 Python 旧版架构文档，已加历史标注归档，描述的是 `earobot.py` + codeagent 时代的架构与部署（Python 回退版本身仍在仓库保留）：

- 定时任务（Python 版）：`archive/scheduled-tasks.md`
- 监听模式（Python 版）：`archive/watchers.md`
- 部署指南（Python 版，HTML）：`archive/deploy-guide.html`
- 架构设计（Python 版，HTML）：`archive/architecture.html`

`archive/` 目录另有更早的历史材料：`archive/EA_CHANGELOG.md`（CodeAgent EA 版本汇编）、`archive/code-review.md`、`archive/agent-space/`。

`design/`、`changes/` 是历史设计与改造记录，不是当前运行入口。

> 统一口径：历史文档描述 Python 旧版架构，仅作回滚参考；现网为 TypeScript smbot + Pi 智能后端（CodeAgent 仅显式回退）。

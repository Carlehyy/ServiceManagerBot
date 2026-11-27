# 文档索引

按用途分目录，避免历史设计稿堆在 `docs/` 根下。

- [guides/](guides/)：使用与部署（使用指南、配置说明、部署指南、定时任务、监听、反馈表）
- [architecture/](architecture/)：现行架构与关键设计（架构说明、配置化、多群记忆、行为模式、网关看门狗、Agent 降级）
- [design/](design/)：历史功能设计稿（以 MR 检视系列为主）
- [changes/](changes/)：治理与变更包（问题清单、修复报告、验证材料）
- [archive/](archive/)：changelog、代码评审，以及已归档的 AgentSpace 穿刺材料（`archive/agent-space/`）

仓库内 `.cac/skills/` 是 `chitchat` / `group-answer` 的源副本；运行中的 codeagent 扫描的是 `~/.cac/skills/`，部署时需拷到全局目录（见根目录 README）。

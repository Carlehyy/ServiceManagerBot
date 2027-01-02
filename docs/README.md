# 文档索引

> **现行口径**：TypeScript 单进程（`apps/smbot` + `apps/web`）；企业消息答疑使用 ACP，助手运行在目标机的用户级 Daemon 上；目标机支持 Windows、macOS 和 Linux，当前连接器覆盖 Codex、ZCode 和 DeepSeek Harness，保留原有兼容预设。开发在 macOS 或 Windows 上进行，现网在 Windows 上运行。
>
> **怎么用这份索引**：标「现行」的文档与代码同步维护；标「参考」的文档部分内容仍有效，按备注取用；标「历史」「归档」的文档描述的是已下线的能力或旧架构，只作回滚与设计背景参考。文档与现行代码冲突时，以代码、`architecture/local-acp.md` 和 `guides/runbook.md` 为准。

## 仓库根

| 文档 | 状态 | 内容 |
|---|---|---|
| `AGENTS.md` | 现行 | 编码代理的工作区指令：硬性规则、常用命令、读取地图、交付与提交约定 |
| [README.md](../README.md) | 现行 | 企业智能协作平台概览、超级助理、事件中枢、开放社区、快速开始与系统架构 |
| `DESIGN.md` | 现行 | 管理后台设计规范：ReUI 外观基线加本项目的颜色、排版与组件规则，附旧写法迁移对照 |
| `CHANGELOG.md` | 现行 | 按日期维护的变更与决策记录 |

## 指南（`guides/`）

| 文档 | 状态 | 内容 |
|---|---|---|
| [平台运行](guides/operations.md) | 现行 | 跨案例发现、根因反证、Codex 任务书、改动验证和单案复核 |
| `runbook.md` | 现行 | 运行手册：隔离自测、Daemon 接入启用、`access_policy` 迁移、ACP 工作区迁移、知识治理（隔离自测、启用门槛、回退、待核对处置）、现网切换、回滚、Python 回退、Daemon 故障排查 |
| `configuration.md` | 现行 | 配置文件总览、`SMBOT_*` 环境变量（含知识治理的 WeKnora 接入）、L0–L3 分层与字段清单。第六节起的部署步骤偏 Python 回退版 |
| `平台使用指南.md` | 现行 | 面向成员的使用指南：添加电脑、答疑、业务命令、知识治理、常见问题 |
| `knowledge.md` | 现行（候选实现） | 知识治理：成员 `/knowledge` 与管理员 `/admin/knowledge` 的旅程、私人库的独立口令与权限边界、两把工作区密钥、HTTPS 入口、部署方核对、投产门槛。真实 WeKnora、Windows 真机与现网均未验证 |
| `mcp-messaging.md` | 现行 | 角色派发 MCP `send_message`：范围、令牌与排查 |
| `message-push.md` | 现行 | 独立「消息推送」页 `/push` 与推送专用 MCP `/mcp/message-push` |
| `external-integrations.md` | 现行 | 个人小鲁班发送 Token、独立 MCP 密钥、可选 HTTPS 入口；上游契约待核实 |
| `message-channels.md` | 现行 | 「助手管理 → 我的通道」的六种来源、助手绑定、模型选择、收发协议和运行限制 |
| `smart-routing.md` | 现行 | 事件中枢（Personal Agent）：个人超级助理、明确规则、委派与受阻协调、Webhook 接入、决策续办与预约复查，安全约束与常见问题 |
| `feedback-sheet-access.md` | 历史 | 反馈表读写方法，配合 Python 回退版的 `/autofix`（TS 侧已下线） |

## 架构（`architecture/`）

| 文档 | 状态 | 内容 |
|---|---|---|
| [`daemon-connectors.md`](architecture/daemon-connectors.md) | 现行 | Daemon 连接、命令与遥测、桌面写入冲突、断线续传和验证边界 |
| `local-acp.md` | 现行 | ACP 助手与 Daemon：账号归属、配对与鉴权、证书与公钥指纹、角色绑定、管理后台权限、离线验收与真机验收记录 |
| `typescript-target.md` | 参考 | 进程形态、端口与开发期安全隔离仍有效；「Agent 后端」「调度器」等小节是 Pi 时代口径，已被 `local-acp.md` 取代 |
| `config-driven-design.md` | 参考 | 配置分层（L0–L3）与 `eabot_config/` 的设计依据；涉及已下线能力的章节为历史 |
| `design_behavior-module.md` | 历史 | 行为模式模块；现行仅 Python 回退版使用 |
| `design_agent-fallback-fix.md` | 历史 | Agent 传输失败分级降级；回退链已随 ACP-only 下线 |
| `design_gateway-health-watchdog.md` | 历史 | 重启后补检扫描；定时任务与监听已下线 |
| `multi-group-memory-design.md` | 历史 | Python 旧版的多群 memory 独立化设计 |
| `pi-backend.md` | 历史 | Pi 后端与第一期权限门；Pi 已清退 |
| `pi-model-config.md` | 历史 | 后台「模型配置」页与 Pi 模型接入；页面已下线 |

## 设计与评审记录（`design/`）

| 文档 | 状态 | 内容 |
|---|---|---|
| [后端性能分析](design/backend-performance.md) | 离线基线 | 服务端代码规模、会话与事件查询对照、写入代价、复现方法和未测范围 |
| [平台运行跨案例分析](design/platform-operations.md) | B 阶段设计，已实现范围见[操作指南](guides/operations.md) | 共性问题与证据、[生产架构与验收](design/platform-operations-production.md)、[跨版本规则复现及 Codex 任务书](design/platform-operations-codex.md) |
| [开放社区自建热点话题](design/community-hot-topics.md) | 首版已开发 | AI HOT 源码分析、公网与全员内网信源、平台模型、精选与热榜、切换和验收 |
| [日程管理模块产品设计](design/project-management.md) | 一期开发中 | 新手路径、对象联动、权限、项目生命周期、附件、助手执行、操作记录与指标 |
| [日程管理模块开发计划](design/project-management-plan.md) | 一期开发中 | 四期交付、开发依赖、数据迁移、回退与验收条件 |
| [个人目录备份与还原](guides/assistant-workspace-backup.md) | 现行 | 停服备份、独立校验、还原到新位置并核对成员归属 |
| [超级助理本地预览](guides/personal-assistant-preview.md) | 开发预览 | 合成成员、离线求和、运行限制与平台集成验证 |
| [personal-assistant.md](design/personal-assistant.md) | 技术验证中 | Pi 超级助理的产品范围、工作空间和权限、双平台沙箱选型与离线验证结果 |
| [超级助理扩展接口](guides/assistant-extensions.md) | 开发预览 | 接入 Skill 和 MCP，验证授权、确认、重连与回退 |
| [个人插件使用与开发](guides/personal-plugins.md) | 开发预览 | 添加十一款 Octop 工具、上传个人插件、使用三个示例包、登记 MCP 服务和隔离验证 |
| [超级助理个人插件与 Octop 调研](design/personal-assistant-plugins.md) | 方案建议 | 插件安装与配置、成员隔离、MCP 工具和 Skill 的接入分工 |
| [个人插件一期与二期开发方案](design/personal-assistant-plugins-plan.md) | 已确认方案 | 上传、配置、启停、小鲁班发送、个人 MCP 与 Skill 组合、隔离验收 |
| [HTTP 个人插件与示例](guides/personal-http-plugins.md) | 隔离开发 | 制作 v2 包、部署目标、身份核验与双成员自测 |
| [个人插件第三期开发方案](design/personal-assistant-plugins-phase-3.md) | 已确认方案 | HTTP 声明式插件、动态配置表单、个人身份绑定、免改代码接入与验收 |
| [GitHub 插件与调用记录](guides/personal-plugin-activity.md) | 使用指南 | 个人仓库、调试、授权、回退与离线复查 |
| [个人插件第四期开发方案](design/personal-assistant-plugins-phase-4.md) | 已确认方案 | GitHub 私库、在线调试、私有调用记录与超级助理调用卡片 |
| [超级助理架构评审](design/personal-assistant-review.md) | 重构前评审 | 跨项目操作复现、主会话和个人记忆、共享主机进程隔离、Skill 与 MCP 扩展 |
| [超级助理自主反思](guides/assistant-reflection.md) | 开发预览 | 日常纠正、任务回执、经验效果归因、自动停用和重新试用 |
| [超级助理项目结果学习](guides/assistant-project-outcomes.md) | 隔离开发 | 事务回执、完成顺序、逾期与重新学习 |
| [超级助理二十周模拟](guides/assistant-weeks.md) | 隔离实验 | 个人定稿、偏好改变与后续复核 |
| [超级助理百轮真实模型验证](guides/assistant-long-run.md) | 隔离实验 | 跨会话偏好、成稿对照、截断恢复与失败样本回放 |
| [超级助理个性化评测](guides/assistant-evals.md) | 开发预览 | 七期写作示例、版本验证与自动纠正、指标口径和离线回归 |
| [超级助理 Harness 总体架构](design/personal-assistant-harness.md) | 开发预览与目标设计 | 任务与执行边界、故障注入实测、结果核验、跨会话接续、学习与离线评测 |
| [超级助理与事件中枢协作方案](design/personal-assistant-event-routing.md) | 分成员试用设计与隔离验证 | 助理切换和回退、晨报与晚报、真实模型对照、个人决策、项目进展与长期运行验收建议 |
| [用户画像方案对比](design/user-portrait.md) | 前期调研 | Octop 画像与主流记忆方法对比、个人会话来源、隔离与评测建议 |
| [三个月个人工作洞察实验](design/user-portrait-experiment.md) | 隔离实验 | 260 项合成任务、两种 GLM 模型、逐周依据核查与调用成本 |
| [四类业务岗位的独立复测](design/user-portrait-independent.md) | 隔离实验 | 750 段多轮会话、40 个观察窗口、偏好更新、错漏分析与逐次用量 |
| [个人工作洞察的二次复核实验](design/user-portrait-review.md) | 隔离实验 | 6 位模拟成员、1,035 段会话、60 个窗口，比较初判与复核的正确率和召回率 |
| [个人工作洞察跨行业盲测](design/user-portrait-blind.md) | 隔离实验 | 固定上轮规则，检验 8 个行业的准确性、召回、建议重复与下周复用机会 |
| [普通用户画像与新发现](design/user-portrait-ordinary.md) | 隔离实验 | 10 位模拟用户、13 周会话，逐项核对四维记忆、跨会话发现与下一次任务 |
| [画像筛选与价值排序对照](design/user-portrait-ranking.md) | 隔离实验 | 449 段新会话，同批对比原方案、仅筛选和筛选加排序，核对严格命中与后续任务帮助 |
| [超级助理个性化与自动学习](design/personal-assistant-learning.md) | 开发预览与目标设计 | 跨会话跟进、按场景纠正偏好、从任务结果学习个人 Skill 与评估方法 |
| [Hindsight 中文检索实验](design/personal-assistant-hindsight.md) | 隔离实验 | 27 个合成查询、范围过滤、更新删除、旧写重放与复现条件 |
| [shared-web-apps.md](design/shared-web-apps.md) | 设计记录 | 轻量应用一期的行业调研、网页模板与上传、嵌入运行、共享和版本回退 |
| `roles-and-sessions-migration.md` | 参考 | 一人一角色与按来源分会话的迁移说明；§10–§19 是 `access_policy` 的设计依据 |
| `scheduled-tasks-v2.md` | 历史 | 定时任务 v1 设计；功能已下线 |
| `design_mr-review-*.md`、`design_mr-progress-intent-llm.md`（15 份） | 历史 | MR 自动检视系列设计（排队、重检、续跑、回复判定等）；自动检视在治理轨下整体关闭 |
| `README-mr-review.md` | 历史 | MR 自动检视使用说明（2026-11） |
| `mr-description.md`、`mr-description-2.md`、`mr-description-3.md` | 历史 | 内网开发期的 MR 描述 |
| `permission-config-ux-review.md` | 历史 | 权限配置页体验评审意见 |

## 界面设计记录

| 文档 | 状态 | 内容 |
|---|---|---|
| `apps/web/src/pages/admin/OWNERSHIP.md` | 现行 | 后台页面与字段归属、路由重定向、数字员工、开放社区与知识治理的数据链路 |
| `admin-ui-design-md.md` | 历史 | 2026-12-16 的后台设计说明；现行规范以根 `DESIGN.md` 为准 |
| `admin-ui-oil-design.md` | 历史 | oil-ui 二次重构设计说明 |
| `overview-page-ux-optimization.md`、`system-page-ux-optimization.md` | 历史 | 对应页面已于 2026-12-16 下线 |
| `schedule-page-ux-optimization.md` | 历史 | 定时任务页已下线 |
| `sessions-page-ux-optimization.md` | 历史 | 会话记录页的体验评审建议（2026-12-03）；是否落地以页面代码为准 |

## 变更过程材料（`changes/`）

| 文档 | 状态 | 内容 |
|---|---|---|
| `arch-refactor-and-bugfix-audit/` | 历史 | 2026-11 内网开发期的一次架构重构与存量 Bug 治理审计：需求、增量设计、测试用例、任务清单、验证与修复报告 |

## 归档（`archive/`）

只作回滚参考，不再维护。

| 文档 | 内容 |
|---|---|
| `changelog-versions.md` | 按版本号整理的详细更新记录（1.0.0-rc.1 ～ rc.3 及基线之前的明细），已归档不再维护 |
| `scheduled-tasks.md`、`watchers.md`、`deploy-guide.html`、`architecture.html` | Python 旧版的架构与部署文档，已加历史标注 |
| `EA_CHANGELOG.md` | CodeAgent EA 版本 Changelog 汇编 |
| `code-review.md` | 早期代码检视记录 |
| `agent-space/` | 企业消息 × Agent Space 穿刺联调报告与转发脚本 |

## 发布记录（`releases/`）

| 文档 | 内容 |
|---|---|
| `1.0.0-rc.4.md` | 基线整理与 macOS 上的基线校验结果，含 13 个 Windows 专用测试文件的失败归因 |
| `1.0.0-rc.2.md`、`1.0.0-rc.1.md` | Pi 时代的稳定候选自测记录 |

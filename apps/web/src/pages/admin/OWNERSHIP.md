# 管理后台页面与字段归属

| 分组 | 页面 | 路径 | 目录 |
|---|---|---|---|
| 运行 | 运行总览 | `/overview` | `overview/` |
| 运行 | 会话记录 | `/sessions` | `sessions/` |
| 运行 | 消息推送 | `/push` | `push/` |
| 配置 | 用户配置 | `/users` | `users/` |
| 配置 | 角色配置 | `/roles` | `users/` |
| 配置 | 助手配置 | `/assistants` | `users/` |
| 拓展 | 知识治理 | `/knowledge` | `knowledge/` |
| 拓展 | 系统配置 | `/system` | `system/` |

导航和路由由 `App.tsx` 与 `lib/router.ts` 统一维护。根路径和未知路径归到运行总览，深链刷新由 `apps/smbot/src/http/server.ts` 的 SPA 回退处理。`/schedule` 跳到运行总览，`/models` 跳到助手配置。

## 权限配置与旧书签

三个配置页共用 `/api/admin/access-policy` 和同一份权限草稿。用户配置负责人员黑白名单、后台账号绑定和角色派发 MCP 令牌。群接入规则也在用户配置中管理，通过通用配置接口保存。角色配置负责角色行为、即时推送权限、手动派发和交办审计；角色的助手绑定（绑定 / 改绑 / 解除）在各角色的「配置」里，随共享草稿的「保存权限策略」生效。

助手配置负责登记助手与主机。「主机管理」统一覆盖本地、SSH 与 WSL：按主机检测运行环境，固定支持 npm 安装的预设需确认后才安装，其余按手动指引处理，装完可复检。「新增助手」只选运行位置、已检测为已安装的预设和名称，保存后默认下线；工作目录自动取默认，可再行内调整。每行提供「配置」「测试连接」与「上线 / 下线」：测试连接只握手建会话，不发 prompt；下线保留登记与角色绑定，会话随之作废。助手和主机登记经 `/api/admin/acp/workspace` 保存后立即生效，不进权限策略草稿。机主私有登记（`acp-agents.json`）在这里只显示 ID 与名称，可测试、可上下线、不可编辑。

消息推送页（`push/`）独立于角色派发：按员工目录检索收件人、富文本编写与确认发送，并经 `/api/admin/message-push/keys` 管理推送密钥。推送专用 MCP `/mcp/message-push` 的密钥与用户配置的角色派发 MCP 令牌互不通用，详见 `docs/guides/message-push.md`。

| 旧地址 | 当前去向 |
|---|---|
| `/users#users-people`、`/users#users-command-permits` | 用户配置的人员名单 |
| `/users#users-access-lists` | 用户配置的群接入 |
| `/users#users-bindings` | 用户配置的后台账号绑定 |
| `/users#users-roles`、`/users#users-role-capabilities`、`/users#users-push` | 角色配置 |

## 系统配置

通用表单按 `system/sections.ts` 中的 `USERS_OWNED_CONFIG_KEYS` 跳过权限字段，包括群黑白名单、旧 `group_ids` 与群内成员名单。`admin_acct` 归系统配置，用于系统通知和推导旧名单的迁移候选。现行角色来自专用权限策略。

系统配置维护其余现行运行参数、可编辑文案和运维信息。知识治理目前保留导航入口。

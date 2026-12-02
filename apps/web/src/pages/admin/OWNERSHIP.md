# 管理后台 Tab 目录所有权（00 前置壳子落地，后续任务必须遵守）

本文件由 00（前端 Tab 拆分）写死，是 01–07 并行开发的边界契约。改路由或导航只能由壳子负责人做；各任务只改自己 `pages/admin/<tab>/**` 与自己的后端注册文件（在 `apps/smbot/src/admin/routes.ts` 只允许追加自己的 `registerXxx` 一行）。

## 路由 path 表（保持稳定，勿改名）

| Tab 名称（顶部导航顺序） | 路由 path | 目录（仅对应任务可改） | 负责任务 |
|---|---|---|---|
| 运行总览 | `/overview` | `apps/web/src/pages/admin/overview/**` | 01 |
| 定时任务 | `/schedule` | `apps/web/src/pages/admin/schedule/**` | 02 |
| 知识治理 | `/knowledge` | `apps/web/src/pages/admin/knowledge/**` | 03 |
| 权限配置 | `/users` | `apps/web/src/pages/admin/users/**` | 04 |
| 会话记录 | `/sessions` | `apps/web/src/pages/admin/sessions/**` | 05 |
| 模型配置 | `/models` | `apps/web/src/pages/admin/models/**` | 06 |
| 系统配置 | `/system` | `apps/web/src/pages/admin/system/**` | 07 |

- 登录后默认落在运行总览：`/` 与未知路径都归一到 `/overview`（见 `apps/web/src/lib/router.ts` 的 `normalizeRoute`）。
- 深链由静态站 SPA fallback 保证（`apps/smbot/src/http/server.ts` 的 `setNotFoundHandler` 对非 `/api/` 路径回发 `index.html`）。
- 壳子（00）独占：`App.tsx`、`main.tsx`、`components/layout.tsx`、`lib/router.ts`。发现自己 Tab 的路由漏了，只允许补自己的路由注册并汇报，不得改其它 Tab 的文案或顺序。
- 共享（勿无故改 API）：`pages/Login.tsx`、`lib/api.ts`、`lib/botApi.ts`、`lib/botConfig.ts`、`components/ui/*`。

## 权限配置的区块深链

| 区块 | 深链 |
|---|---|
| 接入范围 | `/users#users-access-lists` |
| 人员与角色 | `/users#users-people` |
| 角色能力 | `/users#users-role-capabilities` |
| 主动推送 | `/users#users-push` |
| 后台绑定 | `/users#users-bindings` |

## 权限配置与系统配置的字段归属（04/07）

「权限配置」使用专用接口维护 `access_policy` 下的人员名单、角色、能力、主动推送和后台绑定。群聊接入名单也从该页维护。

「系统配置」通用表单继续按 `USERS_OWNED_CONFIG_KEYS`（由 `pages/admin/system/ConfigSection.tsx` 再导出）跳过下列字段：

`admins`、`team_members`、`role_policies`、`team_workspace_root`、
`dm_whitelist`、`dm_blacklist`、
`group_whitelist`、`group_blacklist`、`group_ids`、
`group_member_whitelist`、`group_member_blacklist`、
`sender_whitelist`、`sender_blacklist`、
`schedule_allowed`、`watcher_allowed`。

注意：

- `admin_acct` 归系统配置，用作系统通知账号及旧名单缺省派生源。现行管理员角色在权限配置的「人员与角色」分配。
- 旧 `team` 角色、`schedule_allowed`、`watcher_allowed` 属于兼容配置。现行角色授权来自 `access_policy`。
- 治理模式下，后台定时任务的创建、编辑执行内容和重新启用要求绑定工号及 `schedule`、`agent` 能力。编辑执行内容和重新启用还要求可信任务所有者。定时推送开关与收件范围在「主动推送」单独配置。
- 其余全部 L1 字段与 L2 文案（prompts / templates）归系统配置（07）。运维区（进程/端口/日志/PM2，原「运行」页）也归系统配置。

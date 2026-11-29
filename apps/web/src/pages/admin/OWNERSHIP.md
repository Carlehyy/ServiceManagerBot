# 管理后台 Tab 目录所有权（00 前置壳子落地，后续任务必须遵守）

本文件由 00（前端 Tab 拆分）写死，是 01–07 并行开发的边界契约。改路由或导航只能由壳子负责人做；各任务只改自己 `pages/admin/<tab>/**` 与自己的后端注册文件（在 `apps/smbot/src/admin/routes.ts` 只允许追加自己的 `registerXxx` 一行）。

## 路由 path 表（保持稳定，勿改名）

| Tab 名称（顶部导航顺序） | 路由 path | 目录（仅对应任务可改） | 负责任务 |
|---|---|---|---|
| 运行总览 | `/overview` | `apps/web/src/pages/admin/overview/**` | 01 |
| 定时任务 | `/schedule` | `apps/web/src/pages/admin/schedule/**` | 02 |
| 知识治理 | `/knowledge` | `apps/web/src/pages/admin/knowledge/**` | 03 |
| 用户配置 | `/users` | `apps/web/src/pages/admin/users/**` | 04 |
| 会话记录 | `/sessions` | `apps/web/src/pages/admin/sessions/**` | 05 |
| 模型配置 | `/models` | `apps/web/src/pages/admin/models/**` | 06 |
| 系统配置 | `/system` | `apps/web/src/pages/admin/system/**` | 07 |

- 登录后默认落在运行总览：`/` 与未知路径都归一到 `/overview`（见 `apps/web/src/lib/router.ts` 的 `normalizeRoute`）。
- 深链由静态站 SPA fallback 保证（`apps/smbot/src/http/server.ts` 的 `setNotFoundHandler` 对非 `/api/` 路径回发 `index.html`）。
- 壳子（00）独占：`App.tsx`、`main.tsx`、`components/layout.tsx`、`lib/router.ts`。发现自己 Tab 的路由漏了，只允许补自己的路由注册并汇报，不得改其它 Tab 的文案或顺序。
- 共享（勿无故改 API）：`pages/Login.tsx`、`lib/api.ts`、`lib/botApi.ts`、`lib/botConfig.ts`、`components/ui/*`。

## 系统配置必须跳过、改由用户配置编辑的键清单（04/07 遵守，避免双入口）

以下键**只**在「用户配置」Tab（`pages/admin/users/`）编辑；「系统配置」的通用配置表单（`pages/admin/system/ConfigSection.tsx` 的 `USERS_OWNED_CONFIG_KEYS`）必须跳过它们，不得提供第二套编辑器：

`admins`、`team_members`、`role_policies`、`team_workspace_root`、
`dm_whitelist`、`dm_blacklist`、
`group_whitelist`、`group_blacklist`、`group_ids`、
`group_member_whitelist`、`group_member_blacklist`、
`sender_whitelist`、`sender_blacklist`、
`schedule_allowed`、`watcher_allowed`。

注意：

- `admin_acct` **留在系统配置**（系统通知账号 / 名单缺省派生源）；用户配置只以说明文字引用，不提供第二套编辑器。
- `schedule_allowed` / `watcher_allowed` 是**旧名单**，放在用户配置是为了和工号名单一起管理，不得当成「第二套角色白名单」去覆盖 `admins` / `team_members`：`/定时` 与后台定时任务现在**仅管理员**可用，`schedule_allowed` 只保留“旧版按团队角色推导 / 兼容旧名单”的作用，不再单独授权调度；`watcher_allowed` 仍是观察类命令的许可名单。
- 其余全部 L1 字段与 L2 文案（prompts / templates）归系统配置（07）；运维区（进程/端口/日志/PM2，原「运行」页）也在系统配置，不是运行总览。

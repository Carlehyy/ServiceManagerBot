# 服务经理Bot

作者：胡溢洋 / h00914276  
版本：**1.0.0-rc.3**（源码版本；实际部署状态以发布记录为准）

面向服务经理团队的 WeLink 机器人：私聊答疑（角色显式绑定 ACP 助手，本机/SSH/WSL）、意图路由、CodeHub/OneBox/WIKI 查询、日志分析、协作、即时 `/推送`，以及管理后台。

## 当前形态

**正式运行形态是 TypeScript**：一个 Node 进程同时负责消息处理、管理 API 和管理后台（`apps/smbot` + `apps/web`）。

**ACP 是唯一 Agent 后端，支持本机 / SSH / WSL 三个运行位置**：角色在权限策略里显式绑定登记的 ACP 助手才能答疑。助手两种来源：后台「助手管理」按十种固定预设登记本机/SSH/WSL 助手（`eabot_config/acp-workspace.json`，不含凭据，保存立即生效），或机主在 `eabot_config/acp-agents.json` 私有登记自管启动器（仅本机直启）。角色分配与助手绑定由机主经 `PUT /api/admin/access-policy` 或修改配置维护。未绑定/未开通的角色回固定提示，不回落 Pi/CodeAgent 等旧后端（见 `docs/architecture/local-acp.md`）。

Python 版（`earobot.py` / `eabot/`，原 PM2 名 `weitsmbot`，端口 4081/4082）**完整保留，仅作回退**，不要删除；相关历史配置键与数据文件原样保留以便回滚。升级以 TypeScript 自测为准，自测通过并约定维护窗口后再切换现网。

配置目录仍是 `eabot_config/`（不要改名为 `config/`，以免和 WeLinkBot 冲突）。WeLinkBot.exe 仍是第三方网关，放在 `gateway/`。

## 架构

```
WeLinkBot.exe  (网关，WS :4080，第三方，不改)
        ↑↓ WebSocket（仅在明确切换现网后连接）
Node  dist/smbot/index.js
   ├─ 消息编排：严格入站治理（工号黑白名单/可证 @/策略关，fail closed）、会话隔离、意图路由
   ├─ Agent：ACP 助手，本机 / SSH / WSL 拉起（角色显式绑定，一助手一角色；无绑定回固定提示）
   ├─ 业务：CodeHub/OneBox/WIKI 查询、日志分析、协作、即时 /推送 代发
   ├─ 管理 API + Web 工作区（同一进程；管理员工作区 /admin/users 与现有平台业务页，另有角色派发与消息推送 MCP）
   └─ 开发期发送只进隔离发件箱，不连网关、不进生产群
```

会话键：私聊 `dm_{人}`，群聊 `group_{群}_{人}`（一人一场所）。群消息须带可证 @ 才受理（协议验证器落地前群聊整体静默是预期）。

## 快速开始（开发 / 自测）

需要 Node 22+。在独立工作树根目录，用合成数据进行后台自测：

```powershell
npm ci
npm run typecheck
npm test
npm run build
npx tsx apps/smbot/tests/fixtures/acp-preview.ts
```

夹具使用独立临时目录和空闲回环端口，按终端提示登录；自测后关闭夹具。不要用开发默认端口接管正式后台。

开发期默认端口（**禁止占用 4080/4081/4082**）：

| 用途 | 地址 | 环境变量 |
|------|------|----------|
| 回调 `/send` | http://127.0.0.1:4181/send | `SMBOT_CALLBACK_PORT` |
| 管理 API | http://127.0.0.1:4182/api/admin/health | `SMBOT_ADMIN_PORT` |
| 后台 UI | http://127.0.0.1:3111/ | `SMBOT_UI_PORT` |

浏览器使用工号和密码登录；`admin` 是保留的管理员工号。`eabot_config/smbot_admin.token` 仅用于既有 API 的 Bearer 认证，不是网页登录凭据，也不能调用平台账号管理接口。

默认行为（不要改，除非你在做已批准的现网切换）：

- **不**连接 WeLink 网关。不要设置 `SMBOT_CONNECT_GATEWAY=1`。
- 发送只写 `data/smbot-dev/smbot-outbox.jsonl`。
- 运行数据写 `data/smbot-dev/`，不覆盖现网 `data/FAQ.md`、`data/state.json` 等。
- 定时任务已下线：没有调度器与 `SMBOT_SCHEDULER` 开关，`data/tasks.json`、`data/tasks_user.json` 原样保留供 Python 回退；数字员工页的「定时任务」分区建设中，本轮仅占位，不代表功能恢复。
- `scripts/smbot_send.py` 只投递到 4181，**拒绝 4081**；治理模式下回调 `/send` 一律 410（外发验证走 `/推送`、角色派发 MCP 或独立消息推送页 `/push`）。

完整运行、回退与切换步骤见 `docs/guides/runbook.md`。架构说明见 `docs/architecture/typescript-target.md`；ACP 助手登记与角色绑定见 `docs/architecture/local-acp.md`。最近一次完整自测记录见 `docs/releases/1.0.0-rc.2.md`（1.0.0-rc.1/rc.3 见 `CHANGELOG.md`）。Pi 后端与模型配置文档（`docs/architecture/pi-backend.md`、`pi-model-config.md`）已随本次升级转为历史参考。

## 目录

```
ServiceManagerBot/
├── apps/smbot/                 # TypeScript 服务端（正式运行形态）
├── apps/web/                   # 管理后台页面
├── dist/                       # 构建产物（不入库）
├── package.json                # Node 工程（npm start / test / build）
├── ecosystem.smbot.config.cjs  # TS 版 PM2 配置（开发口；不要拿去抢现网端口）
├── earobot.py / eabot/         # Python 版（回退，勿删）
├── ecosystem.config.js         # Python 版 PM2 配置（回退用）
├── eabot_config/               # 配置与密钥（活配置、token 不入库）
├── prompts/  templates/        # 与 Python 共用的提示词和回复模板
├── scripts/                    # 工具脚本（含 smbot_send.py）
├── docs/                       # 文档（guides / architecture / releases）
├── data/                       # 现网数据与知识库；开发写入 data/smbot-dev/
├── gateway/                    # WeLinkBot 安装包（exe 不入库）
└── src/                        # 配置中的 WeITSM 工作区路径（不是本 Bot 源码）
```

## 管理后台前端（apps/web）

- 前端组件统一走 ReUI（`components.json` 的风格为 `radix-nova`）：基础控件是 ReUI 风格下的 shadcn 组件，位于 `apps/web/src/components/ui/`；ReUI 原语（badge、alert、frame、data-grid 等）位于 `apps/web/src/components/reui/`。先复用这两个安装目录与现有业务封装，已有控件不得重复手写。缺少组件时只用项目命令 `npm run reui -- add <名称>` 引入（文件自动落到 `apps/web/src/`，安装产物不手改），不手工复制。Lucide 与 Sonner 沿用现有依赖；只使用 ReUI 的免费组件与示例，不引入第二套组件库。完整约束见 `Agent.md` 与根 `DESIGN.md`，写界面时先读项目内 Skill `.agents/skills/reui/`。
- 后台保留红色品牌、深色侧栏与浅灰画布。根 `DESIGN.md` 是现行设计规范（ReUI 外观基线加本项目的颜色、排版与组件规则）；`docs/admin-ui-design-md.md`、`docs/admin-ui-oil-design.md` 是历史记录，冲突时以 `DESIGN.md`、`Agent.md` 与 `index.css` 的语义令牌为准。
- 颜色只取 `apps/web/src/index.css` 的语义令牌（含 ReUI 的 success / info / warning / destructive 扩展令牌）。`:root` 对应浅色，`.dark` 对应深色，两种主题共用同一套类名，页面里不写 `dark:` 覆盖。品牌横幅另有 `banner-*` 令牌。
- 主题切换由 `next-themes` 提供，支持浅色、深色和跟随系统，存储键为 `smbot-theme`。`apps/web/index.html` 的内联脚本在 React 挂载前应用主题以避免首屏闪烁，解析规则与 `apps/web/src/lib/theme.ts` 一致。
- 壳层沿用 shadcn Sidebar 的 inset 工作区（ReUI 风格下的版本）。头像账户菜单与搜索放在右侧工作区顶栏左侧，主题切换放在侧栏底部。两个工作区之间不设切换入口：`admin` 访问平台页面地址一律回到用户管理，管理员工作区不显示面向平台页面的搜索。
- 账户菜单包含用户信息、修改密码与退出登录。用户信息可编辑显示名并由后台持久化，登录名保留；修改密码与退出登录沿用现有流程，菜单内不切换账号，也不提供头像上传。
- `apps/web/src/ui-conventions.test.ts` 是约定守卫。原生控件、手写面板、硬编码颜色、`space-x/y-*`、页面里的 `dark:` 覆盖、部件上的尺寸类和旧版私有变体都会让测试失败。

## 使用要点

私聊直接发即可；群聊需带可证 @（协议验证器落地前群聊整体静默是预期，见 runbook）。已准入人员的问题由该角色绑定的 ACP 助手处理；未开通 Agent 能力或未绑定助手的角色回固定提示。常用命令：

| 命令 | 说明 |
|------|------|
| `/help` | 能力清单 |
| `/推送 <工号> <内容>` | 显式代发：预览后 `/确认推送` 发送、`/取消推送` 放弃；按角色 `push` 授权裁定（仅即时一种） |
| `/日志分析` | 配日志包或截图 |
| `/codehub` `/onebox` `/wiki` | 查 CodeHub MR/CR/流水线、操作 OneBox、读 WIKI |
| `/teamwork` | 协作模式 |
| `/config` | 管理员热加载配置（`/config show` 查看当前值） |
| `/新话题` `/会话` | 单独发 `/新话题` 开启分支，发 `/会话` 查看列表和当前话题 |
| `/会话 切 main` `/会话 切 t1` | 返回主话题或第一个分支。原会话仍有效时可接着聊 |

已下线命令：`/定时`、`/监听`、`/autofix`（/自动修复）只回固定下线文案，存量任务/规则不再执行（数据保留供 Python 回退）。

登录后分为两个工作区。管理员从根地址登录后进入 `/admin/users`，可以查看账号、按工号/姓名/邮箱创建员工账号、重置员工密码；管理员目前只有用户管理一个工作区：左侧导航只有「用户管理」，平台页面地址（含 `/map` 与旧地址）对管理员一律回到 `/admin/users`，平台页面由平台用户账号使用。初始密码和重置密码只显示一次，由管理员私下交付；员工下次登录须先改密。重置会使旧密码和该账号原有的 Web 登录会话失效，但不会撤销独立的 Bearer 或 MCP 凭据。新建账号不改变机器人消息路由。平台用户完成改密后，可调用既有后台业务接口；本期不做逐接口授权或账号间数据隔离，权限包含消息路由策略与人员名单读写、非密钥配置、助手与主机管理、提示词与模板、消息推送及个人推送/MCP 凭据、会话/日志/审计查看和本应用 PM2 操作。只有新增的平台账号名册、创建和重置接口仅限保留账号 `admin`。密码重置不撤销独立 Bearer、角色派发 MCP 令牌或推送密钥；这些凭据需按各自机制处理。只应向已获准承担上述共享管理能力的人员发放平台账号。

每个账号有一个显示名，显示在顶栏左侧的账户菜单和头像上：默认取管理员录入的姓名，没有姓名时取登录账号；本人可在账户菜单「用户信息」里修改（`PUT /api/auth/profile`，只认登录会话、只允许改显示名），登录账号、密码与会话都不受影响。账户菜单另有修改密码与退出登录。

平台工作区侧栏 8 个页面，按分组为：

- 「服务」含 `/map` 作战地图（空页，建设中，默认首页）、`/digital-employee` 数字员工（页内 `#schedule` 定时任务、`#materials` 资料空间，建设中，本轮仅占位）、`/todo` 待办事项（页内 `#projects` 项目清单、`#calendar` 日历展示，建设中，本轮仅占位）。
- 「共享」含 `/community` 开放社区（页内 `#hot-topics` 热点话题速览、`#best-practices` 优秀实践分享、`#feedback` 优化意见反馈，本轮仅占位）与 `/knowledge` 知识治理。`/knowledge` URL 不变，显示名从「服务经理知识库」改为「知识治理」，沿用原知识库空态页。
- 「配置」含 `/users` 消息路由（原用户页改名，人员名单与群聊、私聊消息入站功能不变）、`/assistants` 助手管理（原助手页改名，助手与主机登记功能不变）、`/integrations` 外部集成（空页，建设中）。

`/sessions` 会话记录与 `/push` 消息推送不在侧栏，页面不变，经 Ctrl+K「更多页面」可达。旧链接兼容：`/overview`、`/schedule`、`/system` 及未知业务路径跳 `/map`，`/roles` 跳 `/users`，`/models` 跳 `/assistants`；旧 `/users#…` 七个分区锚点均落在 `/users`，其中 `#users-people` 人员名单深链保持不变。

权限与角色、ACP 登记与绑定、MCP 消息通道的详细说明见 `docs/guides/服务经理Bot使用指南.md`、`docs/guides/configuration.md`、`docs/architecture/local-acp.md`、`docs/guides/mcp-messaging.md` 与 `docs/guides/message-push.md`（独立消息推送面与推送专用 MCP `/mcp/message-push`，不改变角色派发）。

## 本升级已知边界（不挡住自测，切换前要心里有数）

- ACP 助手是唯一答疑后端：未保存 `access_policy` 全员静默（fail closed）；已准入但角色未绑助手只回固定提示。切换顺序见 runbook「上线顺序警告」。
- SSH/WSL 助手只依赖机主已有条件：远端机器自行安装适配器并完成 CLI 登录，本机 ssh 无提示可登录且主机已受信、WSL 发行版已装；机器人不安装/升级适配器、不用密码装密钥、不做远端文件传输（见 `docs/architecture/local-acp.md`）。
- 旧 TS Pi 后端与「模型配置」页、定时任务、消息监听、旧 FAQ 工作台、自动修复均已下线；数字员工页的「定时任务」分区仅为建设中占位，不代表功能恢复。相关历史设计文档转为历史参考（见 `docs/README.md`），Python 侧代码、配置键与数据不动以便回滚。
- 群聊在协议验证器落地前整体静默是预期（含 @全体）；值班/验收口径按「群聊暂不可用、私聊可用」对待。
- 中断 MR 检视的自动续跑/进度聚合在治理轨下整体关闭；CodeHub 写操作默认关闭。
- `eabot_config/config.schema.json` 的 `access_policy` 已是现行瘦结构，历史 Python 能力键保留供回退；共享 `config.example.json` 保留作旧模板，TS 部署模板用 `eabot_config/smbot.config.example.json`（复制为 `config.json`）。原「系统配置」页已下线，上述字段由配置文件或管理接口维护。

## 发布

当前 `origin` 是自有仓：`https://codehub-dg-g.huawei.com/h00914276/ServiceManagerBot.git`。推送目标是 `origin` 的 `develop`（该分支已存在，按快进推送；不要另建分支，也不要 `--force` 覆盖）。

禁止向 `old-origin`（`https://codehub-dg-g.huawei.com/l30026134/WeITSMbot.git`，旧仓）推送。

本地 `develop` 相对 `origin/develop` 若仍有未推送提交，应先完成文档与敏感信息检查，再决定是否推送。本节只说明目标与禁令，不表示已经推送。

## 安全

- `eabot_config/config.json`、`secrets.json`、token、密钥不入库。
- 信息红线：不对外披露 CodeAgent 产品仓内部信息；服务经理Bot 自身仓默认也不披露。
- 开发期禁止连接 4080、禁止占用 4081/4082，除非已明确进入现网切换并设置 `SMBOT_ALLOW_PROD_PORTS=1`。

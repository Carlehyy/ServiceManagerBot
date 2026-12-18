# 服务经理智能团队

作者：胡溢洋 / h00914276  
版本：**1.0.0-rc.3**（源码版本；本期团队账号、助手管理与 Daemon 电脑接入改动待切换，实际部署状态以发布记录为准）

面向服务经理团队的 WeLink 机器人：私聊答疑（角色显式绑定 ACP 助手，在目标机 Daemon 上运行，第一版支持 Windows 10/11）、意图路由、CodeHub/OneBox/WIKI 查询、日志分析、协作、即时 `/推送`，以及管理后台。

## 当前形态

**正式运行形态是 TypeScript**：一个 Node 进程同时负责消息处理、管理 API 和管理后台（`apps/smbot` + `apps/web`）。

**ACP 是唯一 Agent 后端，助手运行在目标机的用户级 Daemon 上**：角色在权限策略里显式绑定登记的 ACP 助手才能答疑。后台「助手管理」只提供 **ZCode、CodeAgent 3.x、DeepSeek** 三种白名单预设；电脑只能经配对加入——平台生成配对码与安装命令，目标机上的 `smbot-daemon.exe`（Node SEA 单文件）主动出站连上平台的独立接入监听，经双向 WebSocket 通道完成环境检测与 Agent 执行。平台不登录任何主机，目标机不需要 OpenSSH Server；第一版只支持 Windows 10/11 目标机，协议层预留跨平台。登记存于 `eabot_config/acp-workspace.json`（现行 version 3，含账号归属、默认电脑标记，不含明文凭据），保存立即生效。新增或配置助手时，工作目录可以点「浏览」由目标电脑上的 Daemon 逐级列出文件夹后选择（只读、只列文件夹），手输照常可用；旧版 Daemon 会提示先升级。角色分配与助手绑定由机主经 `PUT /api/admin/access-policy` 或修改配置维护。未绑定/未开通的角色回固定提示，不回落旧后端（见 `docs/architecture/local-acp.md`）。

**团队账号由管理员创建**：创建时可选 `admin` / `user`，默认普通成员（`user`）。普通成员只能查看、管理、配对、连接测试和使用自己名下的电脑与助手；管理员在服务端可访问全量资源，界面入口不在本次范围。团队账号角色与消息侧 `access_policy` 的人员角色和 Agent 绑定是两套职责；legacy / 共享角色只能绑定**处于启用状态的管理员账号名下**的助手，普通成员的个人助手不能进入共享角色。助手的「启用 / 停用」只表示配置是否允许接收请求，不代表电脑或 ACP 当前在线；独立「测试连接」窗口只执行 ACP `initialize` 与 `session/new`，不发送 prompt。电脑离线时提问会得到「所在的电脑未连接」固定提示。

每个助手可单独登记一组 WeLink AK/SK，并成对更换。凭据以 AES-256-GCM 加密，主密钥在 Windows 由 DPAPI CurrentUser 保护；界面和接口只显示是否已配置，不回显 AK、SK 或主密钥。本期不新增使用这些凭据的 WeLink 收发链路，连接测试也不验证 WeLink 凭据。

本机、WSL、其他预设与旧机主私有启动器不再作为现行入口；SSH 远程主机方式整体下线，v2 的 SSH 主机与助手在迁移中全部淘汰，`eabot_config/acp-ssh/` 整体移入备份目录。升级时须用 `dist/smbot/agent/acp/migrate-cli.js` 先 dry-run、后显式 `--apply`，清理其登记、角色引用和可恢复的 ACP 会话；本期不再有 `--admin-id`（没有需要统一归属的保留资源）。聊天业务历史、会话业务记录及用户项目目录内容不在清理范围内。若本次切换后电脑与助手列表为空，须按现行「添加电脑 → 环境检测 → 新增助手」流程重新登记，不恢复已淘汰入口。精确命令见运行手册，实际结果只记入发布记录。

Python 版（`earobot.py` / `eabot/`，原 PM2 名 `weitsmbot`，端口 4081/4082）**完整保留，仅作回退**，不要删除；相关历史配置键与数据文件原样保留以便回滚。升级以 TypeScript 自测为准，自测通过并约定维护窗口后再切换现网。

配置目录仍是 `eabot_config/`（不要改名为 `config/`，以免和 WeLinkBot 冲突）。WeLinkBot.exe 仍是第三方网关，放在 `gateway/`。

## 架构

```
WeLinkBot.exe  (网关，WS :4080，第三方，不改)
        ↑↓ WebSocket（仅在明确切换现网后连接）
Node  dist/smbot/index.js
   ├─ 消息编排：严格入站治理（工号黑白名单/可证 @/策略关，fail closed）、会话隔离、意图路由
   ├─ Agent：ACP 助手在目标机 Daemon 上运行（Daemon 主动出站连接平台接入监听；角色显式绑定，一助手一角色；无绑定回固定提示）
   ├─ Daemon 接入：独立监听（默认 443/TLS、仅 /api/daemon/ws）、配对码与节点令牌、安装包下载与在线升级
   ├─ 业务：CodeHub/OneBox/WIKI 查询、日志分析、协作、即时 /推送 代发
   ├─ 管理 API + Web 工作区（同一进程；管理员工作区 /admin/users 与现有平台业务页，另有角色派发与消息推送 MCP）
   └─ 开发期发送只进隔离发件箱，不连网关、不进生产群
```

会话键：私聊 `dm_{人}`，群聊 `group_{群}_{人}`（一人一场所）。群消息须带可证 @ 才受理（协议验证器落地前群聊整体静默是预期）。

## 快速开始（开发 / 自测）

需要 Node 22+（ACP 迁移 CLI 使用 `node:sqlite`）。在独立工作树根目录，用合成数据进行后台自测：

```powershell
npm ci
npm run typecheck
npm test
npm run build
npm run build:daemon
npx tsx apps/smbot/tests/fixtures/acp-preview.ts
```

夹具使用独立临时目录和空闲回环端口，按终端提示登录；里面的电脑是合成 Daemon 主机，环境检测与安装走内存假通道，不连接真实电脑。自测后关闭夹具。不要用开发默认端口接管正式后台。Daemon 接入默认关闭：启用需设置 `SMBOT_DAEMON_LISTEN_HOST` 等变量并构建安装包，见 `docs/guides/configuration.md`。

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
- 定时任务已下线：没有调度器与 `SMBOT_SCHEDULER` 开关，`data/tasks.json`、`data/tasks_user.json` 原样保留供 Python 回退；数字员工聊天页不恢复该能力，原「定时任务」占位分区已移除。
- `scripts/smbot_send.py` 只投递到 4181，**拒绝 4081**；治理模式下回调 `/send` 一律 410（外发验证走 `/推送`、角色派发 MCP 或独立消息推送页 `/push`）。

### 局域网访问

`SMBOT_HOST` 同时决定回调、管理 API 与后台 UI 三个端口的监听地址（`apps/smbot/src/config/ports.ts`，代码默认仍是 `127.0.0.1`）。要让内网其它设备打开后台，用 `ecosystem.smbot.config.cjs` 启动即可，它默认 `SMBOT_HOST=0.0.0.0`：

- 本机 `http://127.0.0.1:3111/` 继续可用；其它设备用 `http://<本机内网 IP>:3111/`，地址以 `ipconfig` 为准。WSL 虚拟网卡地址（如 `172.19.x.1`）只对本机和 WSL 虚拟机可达，内网其它电脑用不到。
- 会话 Cookie 不带 `Domain`，换 IP 或主机名就是另一个站点，需要重新登录一次。`admin` 账号登录后会被改写到 `/admin/users`，`/todo` 这类业务页用普通成员账号打开。
- 非回环绑定下 `/mcp/message-push` 不注册（见 `docs/guides/message-push.md`）；需要回环时用 `SMBOT_HOST=127.0.0.1` 覆盖启动。
- 3111 与 4182 都会把后台页面和全部管理 API 暴露到同一网络，绑定前确认管理员口令已改、并清楚暴露范围。
- 除监听地址外，还需系统防火墙放行入站 TCP 3111（本机已有规则 `smbot UI 3111 (intranet)`，Windows 与 Hyper-V 各一条）；企业网若禁止客户端入站，需要网络侧放行。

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
- 壳层沿用 shadcn Sidebar 的 inset 工作区（ReUI 风格下的版本）。侧栏左上角是工作区名「服务经理智能团队」，左下角是账户入口；顶栏最左是面包屑（当前页面导航），右侧从左到右是搜索与主题切换。两个工作区之间不设切换入口：`admin` 访问平台页面地址一律回到用户管理，管理员工作区不显示面向平台页面的搜索。
- 账户菜单包含用户信息、修改密码、意见反馈与退出登录。用户信息可编辑显示名并由后台持久化，登录名保留；修改密码与退出登录沿用现有流程，菜单内不切换账号，也不提供头像上传。意见反馈对管理员与平台用户均可见，详见下文意见反馈功能说明。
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

登录后分为两个工作区。管理员从根地址登录后进入 `/admin/users`，可以查看账号、按工号/姓名/邮箱创建账号（角色可选 `admin` / `user`，默认 `user`）、重置密码、停用/启用；管理员工作区有两个页面：左侧导航为「账号管理 / 用户管理」与「反馈管理 / 用户反馈」（`/admin/feedback`，全量用户反馈收件箱，见下文）；平台页面地址（含 `/map` 与旧地址）对管理员一律回到 `/admin/users`，平台页面由平台用户账号使用。初始密码和重置密码只显示一次，由管理员私下交付；员工下次登录须先改密。重置会使旧密码、该账号原有的 Web 登录会话和小鲁班 MCP 密钥失效。独立管理 Bearer、角色派发 MCP 令牌与推送密钥继续按各自机制处理。新建账号不改变机器人消息路由。平台用户完成改密后默认进入 `/map`。

平台用户完成首次改密后，可调用既有后台业务接口；现有后台业务 API 只要求有效平台 Cookie 会话或既有管理 Bearer，不按 `admin`/`user` 角色逐接口授权。权限包含消息路由策略与人员名单读写、非密钥配置、助手与电脑配对管理、提示词与模板、消息推送及个人推送/MCP 凭据、会话/日志/审计查看和本应用 PM2 操作。本功能新增的助手相关接口在此之上按资源归属校验：普通成员只能查看、管理、配对、连接测试和使用自己名下的电脑与助手，管理员在服务端可访问全量资源，界面入口不在本次范围；WeLink AK/SK、节点令牌与证书内容不回显，WeLink 身份只显示是否已配置。会话、日志、审计和访问策略等共享视图仍由平台用户共享可见，不按助手归属过滤。账号管理名册、创建、重置和停用/启用接口只接受已完成首次改密的管理员登录会话，Bearer 一律 403。只应向已获准承担上述共享管理能力的人员发放平台账号。

每个账号有一个显示名，显示在侧栏左下角的账户入口与账户菜单里：默认取管理员录入的姓名，没有姓名时取登录账号；本人可在账户菜单「用户信息」里修改（`PUT /api/auth/profile`，只认登录会话、只允许改显示名），登录账号、密码与会话都不受影响。账户菜单另有修改密码、意见反馈与退出登录。

意见反馈是平台的站内反馈通道：平台用户与管理员都可从左下角账户菜单「意见反馈」打开提交弹窗，选择分类（问题 / 建议 / 其他，默认问题）、填写描述（必填，最多 2000 字），并以粘贴或拖拽图片文件的方式添加最多 6 张截图（单张 ≤5MB，仅 PNG/JPEG/WebP/GIF，按文件头校验），清单缩略图可点击放大预览（草稿预览）后再提交；弹窗左下「我的反馈」切换到本人反馈的分页历史，展示分类与处理状态（待处理 / 已处理），截图可放大预览，本人反馈可经二次确认删除（连同截图清理）。管理员工作区「用户反馈」（`/admin/feedback`）是全量收件箱：按状态/分类筛选、服务端分页，详情弹窗查看提交人、描述与截图，并标记「待处理 / 已处理」（状态变更写审计）；导航项显示待处理计数徽章。用户侧接口只认登录会话（Bearer 一律 403）并按归属隔离（他人反馈与截图同形 404）；管理侧接口在服务端强制管理员；提交限频每用户 10 条/小时。反馈数据写 `data/smbot_feedback.json`（isolated 模式在 `data/smbot-dev/`），截图写 `data/feedback-images/<feedbackId>/`（isolated 模式在 `data/smbot-dev/` 下），均为 gitignored 运行态，随 `data/` 整体备份与回滚。

平台工作区侧栏 8 个页面，按分组为：

- 「服务」含 `/map` 作战地图（空页，建设中，平台用户默认首页）、`/digital-employee` 数字员工（正式聊天页：当前成员可用助手、多会话与服务端持久消息，支持多问题 ASK、事件轮询和停止任务，不配侧栏二级菜单）、`/todo` 待办事项（页内 `#projects` 项目清单、`#calendar` 日历展示，建设中，本轮仅占位）。
- 「共享」含 `/community` 开放社区（页内标签页切换热点话题与优秀实践，不配侧栏二级菜单；标签与地址栏锚点联动，依次为 `#hot-topics`、`#best-practices`，可刷新、分享与后退；热点话题展示 AI Hot 最近 7 天的动态（最多 2000 条），按浏览器本地日期分组（收录时间优先，缺失时回退发布时间），日期从新到旧，以左侧时间轴逐页排列，每条独立成卡且无媒体预览，沿用原有分页，整卡点击在新标签页打开 AI Hot 详情页，数据由后端经其官方开放接口转出并做内存缓存与限流；优秀实践建设中，本轮仅占位；原 `#feedback` 锚点回退默认标签，意见反馈已移至账户菜单与管理员工作区）与 `/knowledge` 知识治理。`/knowledge` URL 不变，显示名从「服务经理知识库」改为「知识治理」，沿用原知识库空态页。
- 「配置」含 `/users` 消息路由（原用户页改名，人员名单与群聊、私聊消息入站功能不变）、`/assistants` 助手管理（按账号归属管理 Daemon 电脑与配对、三种白名单助手、环境检测、启用状态、独立连接测试与 WeLink 身份登记）、`/integrations` 外部集成（管理本人连接的页面：每个集成一张卡片，点卡片上的按钮在弹窗里录入 Token、测试发送并管理 MCP 密钥）。

`/sessions` 会话记录与 `/push` 消息推送不在侧栏，页面不变，经 Ctrl+K「更多页面」可达。平台用户的旧链接兼容：`/overview`、`/schedule`、`/system` 及未知业务路径跳 `/map`，`/roles` 跳 `/users`，`/models` 跳 `/assistants`；旧 `/users#…` 七个分区锚点均落在 `/users`，其中 `#users-people` 人员名单深链保持不变。管理员访问上述平台地址仍一律回 `/admin/users`。

权限与角色、ACP 登记与绑定、MCP 消息通道的详细说明见 `docs/guides/服务经理智能团队使用指南.md`、`docs/guides/configuration.md`、`docs/architecture/local-acp.md`、`docs/guides/mcp-messaging.md` 与 `docs/guides/message-push.md`（独立消息推送面与推送专用 MCP `/mcp/message-push`，不改变角色派发）。个人外部集成见 `docs/guides/external-integrations.md`，涵盖小鲁班发送 Token、平台独立 MCP 密钥与可选专用 HTTPS 入口。上游官方地址和协议待核实，当前发送能力须经部署配置开启；异机链路与真实 WeLink 收件尚待验收。

## 本升级已知边界（不挡住自测，切换前要心里有数）

- ACP 助手是唯一答疑后端：未保存 `access_policy` 全员静默（fail closed）；已准入但角色未绑助手只回固定提示。仅支持目标机 Daemon 上的 ZCode、CodeAgent 3.x、DeepSeek（第一版仅 Windows 10/11）；本机、WSL、SSH 主机和其他预设须先按本期迁移口径退役清理，不能继续登记。切换顺序见 runbook「上线顺序警告」。
- 电脑只能经配对添加：平台给出一次性配对码（15 分钟、单次有效）与整条安装命令，目标机执行后 Daemon 主动出站连接平台，平台从不反向连入。非回环地址恒为 `wss://`，平台首次启动接入监听时生成一对长期密钥（RSA 2048）并自签一张证书，安装命令里的 `--pin` 是**平台公钥**指纹（证书 SubjectPublicKeyInfo DER 的 SHA-256，不是整张证书的哈希）；Daemon 每次连接先用只握手的探测 socket 读取平台当前证书、比对公钥指纹与 `--pin`，相符后才以本次探测到的证书作为唯一 CA 建立真正的 WSS，指纹不符时在发出配对码或令牌之前就中止。证书在名字没被覆盖或剩余不足 30 天时用同一把密钥自动重签，公钥指纹不变，因此续期不需要任何电脑重新配对。节点令牌只存在目标机（DPAPI CurrentUser 保护）与平台的 SHA-256 记录里，与浏览器 Cookie、管理 Bearer 完全分离。目标机的 CLI 安装与登录仍由使用者准备，机器人不做远端文件传输也不采集任何 Cookie（见 `docs/architecture/local-acp.md`）。
- 助手 Switch 的「启用」不是在线状态，必须经双向确认对话框修改；连接测试是另一个独立 Dialog，只握手和建会话，不发 prompt，也不反向改写启用状态。
- WeLink AK/SK 只是一助手一组的加密登记，可成对改绑且不回显；本期不接新的 WeLink 收发，不把它作为现有网关、角色派发或独立消息推送已连通的证明。
- 旧 TS Pi 后端与「模型配置」页、定时任务、消息监听、旧 FAQ 工作台、自动修复均已下线；数字员工页的「定时任务」与「资料空间」占位分区和对应二级菜单已移除，当前页面只承载助手聊天，不代表这些旧能力恢复。相关历史设计文档转为历史参考（见 `docs/README.md`），Python 侧代码、配置键与数据不动以便回滚。
- 群聊在协议验证器落地前整体静默是预期（含 @全体）；值班/验收口径按「群聊暂不可用、私聊可用」对待。
- 中断 MR 检视的自动续跑/进度聚合在治理轨下整体关闭；CodeHub 写操作默认关闭。
- `eabot_config/config.schema.json` 的 `access_policy` 已是现行瘦结构，历史 Python 能力键保留供回退；共享 `config.example.json` 保留作旧模板，TS 部署模板用 `eabot_config/smbot.config.example.json`（复制为 `config.json`）。原「系统配置」页已下线，上述字段由配置文件或管理接口维护。
- 意见反馈有内存与存储的运维知悉项：单个满额上传（6 张各 5MB，base64 JSON）实测单请求峰值约 190MiB，服务端以并发护栏（同时最多 2 个提交，名额租约 120 秒）与每用户 10 条/小时限频约束；PM2 `max_memory_restart: 500M` 下需知悉该开销，现网切换前评估是否调整阈值。反馈 JSON 存储上限 8MiB（约数万条量级），到达后提交返回 500、读取不受影响，暂无管理侧批量清理入口；进程在写图与写记录之间崩溃可能残留无主图片目录，可人工清理 `data/feedback-images/`（isolated 模式在 `data/smbot-dev/` 下）。

## 发布

当前 `origin` 是自有仓：`https://codehub-dg-g.huawei.com/h00914276/ServiceManagerBot.git`。推送目标是 `origin` 的 `develop`（该分支已存在，按快进推送；不要另建分支，也不要 `--force` 覆盖）。

禁止向 `old-origin`（`https://codehub-dg-g.huawei.com/l30026134/WeITSMbot.git`，旧仓）推送。

本地 `develop` 相对 `origin/develop` 若仍有未推送提交，应先完成文档与敏感信息检查，再决定是否推送。本节只说明目标与禁令，不表示已经推送。

## 安全

- `eabot_config/config.json`、`secrets.json`、token、密钥不入库；`acp-nodes.json` 节点登记（含令牌哈希与升级签名私钥）、`acp-daemon-tls.json` 接入证书记录、`acp-secrets.json` 密文、`acp-secrets.key` 主密钥保护文件及事务暂存文件同样不入库、不截图、不外发；SSH 方式遗留的 `acp-ssh/` 按历史材料对待，迁移时整体移入受保护的备份目录。`eabot_config/backups/acp-workspace-migration-*` 的回滚配置和 ACP 会话转储也按秘密运行态保护。
- 信息红线：不对外披露 CodeAgent 产品仓内部信息；服务经理智能团队 自身仓默认也不披露。
- 开发期禁止连接 4080、禁止占用 4081/4082，除非已明确进入现网切换并设置 `SMBOT_ALLOW_PROD_PORTS=1`。

# 服务经理Bot

作者：胡溢洋 / h00914276  
版本：**1.0.0-rc.3**（第三个稳定候选：Pi 默认后端；稳定版发布前整理批次）

面向服务经理团队的 WeLink 机器人：群聊/私聊答疑、意图路由、FAQ、定时与监听、MR 检视、日志分析、自动修复，以及管理后台。

## 当前形态

**正式运行形态是 TypeScript**：一个 Node 进程同时负责消息处理、管理 API 和管理后台（`apps/smbot` + `apps/web`）。

Python 版（`earobot.py` / `eabot/`，原 PM2 名 `weitsmbot`，端口 4081/4082）**完整保留，仅作回退**，不要删除。本候选版本以 TypeScript 自测为准，自测通过后再切换现网。

配置目录仍是 `eabot_config/`（不要改名为 `config/`，以免和 WeLinkBot 冲突）。WeLinkBot.exe 仍是第三方网关，放在 `gateway/`。

## 架构

```
WeLinkBot.exe  (网关，WS :4080，第三方，不改)
        ↑↓ WebSocket（仅在明确切换现网后连接）
Node  dist/smbot/index.js
   ├─ 消息编排：ACL、会话隔离、群引用 / 私聊直回、意图路由
   ├─ 业务：FAQ、值班、定时、监听、MR 检视、自动修复、日志分析、协作
   ├─ 管理 API + 管理后台（同一进程）
   └─ 开发期发送只进隔离发件箱，不连网关、不进生产群
```

会话键：私聊 `dm_{人}`，群聊 `group_{群}_{人}`（一人一场所）。群未 @ 的消息只进只读上下文，不跑任务（`mr_review` 群的链接/补检命令除外）。

## 快速开始（开发 / 自测）

需要 Node 20+（本机现为 22）。在仓库根目录：

```powershell
npm install
npm test
npm run typecheck
npm run build
npm start
```

开发期默认端口（**禁止占用 4080/4081/4082**）：

| 用途 | 地址 | 环境变量 |
|------|------|----------|
| 回调 `/send` | http://127.0.0.1:4181/send | `SMBOT_CALLBACK_PORT` |
| 管理 API | http://127.0.0.1:4182/api/admin/health | `SMBOT_ADMIN_PORT` |
| 后台 UI | http://127.0.0.1:3111/ | `SMBOT_UI_PORT` |

用 `eabot_config/smbot_admin.token` 登录后台（与现网 `admin_api.token` 分开）。

默认行为（不要改，除非你在做已批准的现网切换）：

- **不**连接 WeLink 网关。不要设置 `SMBOT_CONNECT_GATEWAY=1`。
- 发送只写 `data/smbot-dev/smbot-outbox.jsonl`。
- 运行数据写 `data/smbot-dev/`，不覆盖现网 `data/FAQ.md`、`data/state.json` 等。
- 调度器默认关闭；设置 `SMBOT_SCHEDULER=1` 后，隔离模式只加载 `data/smbot-dev/tasks_user.json`，共享模式（`SMBOT_DATA_MODE=shared`）才加载并执行系统 `data/tasks.json` 与 `data/tasks_user.json`。
- `scripts/smbot_send.py` 只投递到 4181，**拒绝 4081**。

完整运行、回退与切换步骤见 `docs/guides/runbook.md`。架构说明见 `docs/architecture/typescript-target.md`。最近一次完整自测记录见 `docs/releases/1.0.0-rc.2.md`（上一版 `1.0.0-rc.1.md`；rc.3 未另立自测记录，整理内容见 `CHANGELOG.md`）。Pi 后端与模型配置见 `docs/architecture/pi-backend.md`、`docs/architecture/pi-model-config.md`。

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

## 使用要点

群聊必须 @服务经理Bot 才答疑（`mr_review` 群识别 MR 链接、补检命令除外）。私聊直接发即可。常用命令：

| 命令 | 说明 |
|------|------|
| `/help` | 能力清单 |
| `/定时` | **仅管理员**（`isAdmin`）可用：自然语言创建；确认只认发起人。`schedule_allowed` 只是旧版团队角色名单，不再是授权依据 |
| `/监听` | 自然语言创建；确认只认发起人 |
| `/日志分析` | 配日志包或截图 |
| `/autofix` | 反馈表自动修复（权限与现网 Python 一致：权限内的人可触发） |
| `/teamwork` | 协作模式 |
| `/config` | 管理员热加载配置 |
| `/新任务` `/会话` | 重置或查看会话 |

FAQ、定时、监听、自动修复的详细说明见 `docs/guides/服务经理Bot使用指南.md` 与 `docs/guides/configuration.md`。

管理员可在后台「定时」页创建/编辑/删除任务（标题、频率、任务内容）：任务内容中单独一行写「收件人：h00914276,z00100001」即可在执行成功后逐个私聊这些工号（仅 person 账号，最多 50 个，自动去重）；没有该行则只执行、不通知。每次执行都会把结果全文、状态、耗时和收件人投递明细写入 `scheduler_runs.jsonl`（隔离模式 `data/smbot-dev/`，共享模式 `data/`）。接口与数据格式见 `docs/design/scheduled-tasks-v2.md`。

## 本候选已知缺口（不挡住自测，切换前要心里有数）

- Agent 默认后端为 Pi：`agent_backend` 为空/`auto`/`sdk`/`print`/`pi` 都映射到 Pi；Pi 权限门失败或模型未配置时返回 NullAgent，不自动回落 CodeAgent。旧 `codeagent_sdk` 常驻 serve 回落链仅保留在显式 `SMBOT_AGENT_BACKEND=codeagent` 回退开关与 Python 回退版（见 `docs/architecture/pi-backend.md`）。
- 中断 MR 检视的对外自动续跑 / 历史重放只有收集与命令入口，开发期不会向群自动推送。
- 隔离模式下不会执行系统 `tasks.json` 的午夜 FAQ 合并；只有切到共享数据（`SMBOT_DATA_MODE=shared`）并打开调度器后才按系统任务跑——这是本轮修复的执行缺口，别再把它当成“设计如此”。

## 发布

当前 `origin` 是自有仓：`https://codehub-dg-g.huawei.com/h00914276/ServiceManagerBot.git`。推送目标是 `origin` 的 `develop`（该分支已存在，按快进推送；不要另建分支，也不要 `--force` 覆盖）。

禁止向 `old-origin`（`https://codehub-dg-g.huawei.com/l30026134/WeITSMbot.git`，旧仓）推送。

本地 `develop` 相对 `origin/develop` 若仍有未推送提交，应先完成文档与敏感信息检查，再决定是否推送。本节只说明目标与禁令，不表示已经推送。

## 安全

- `eabot_config/config.json`、`secrets.json`、token、密钥不入库。
- 信息红线：不对外披露 CodeAgent 产品仓内部信息；服务经理Bot 自身仓默认也不披露。
- 开发期禁止连接 4080、禁止占用 4081/4082，除非已明确进入现网切换并设置 `SMBOT_ALLOW_PROD_PORTS=1`。

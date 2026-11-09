# EA_bot — WeLink 群聊自动答疑机器人

基于 **WeLinkBot.exe + WebSocket** 的单进程群聊机器人。监听群聊/私聊消息，通过**意图路由**分发到不同 Handler（答疑、闲聊、CodeHub、OneBox、WIKI、日志分析、自动修复、定时任务、消息监听），各 Handler 调用 codeagent + 对应 Skill 完成任务，结果通过 WS 或 HTTP 回调发回 WeLink。

**两种传输模式可切换**（`config.json` 的 `transport`）：`local` = WeLinkBot.exe 本地桥（默认）；`gateway` = 用数字分身 appid/secret 直连 WeLink 云端网关，无需桌面端登录。业务层（路由/Handler/调度器）两种模式完全共用。

## 架构

```
transport=local（默认）:  WeLinkBot.exe (后台, WS :4080) ⇄ WebSocket ⇄ earobot.py
transport=gateway:        云端网关 appstore-gateway/ws/agent ⇄ WebSocket ⇄ earobot.py
                                       ↑ 归一化后走同一条 handle_message
earobot.py (单进程 asyncio)
   ├─ 收消息：WS 推送 weLinkMessage → parse_ws_message → @检测/引用卡片解析
   ├─ 监听检查：命中 watchers.json 的规则 → 后台线程跑 codeagent → 回群
   ├─ 意图路由：规则优先(/help /定时 /监听 /codehub /onebox /wiki /日志分析 /autofix)
   │             + LLM 兜底分类
   │   ├─ help         → 纯文本能力清单（仅 /help 可达）
   │   ├─ qa           → group-answer skill（FAQ 优先 → 源码分析）
   │   ├─ chitchat     → chitchat skill（闲聊简短回应）
   │   ├─ codehub      → codehub-skill（MR/CR/流水线）
   │   ├─ onebox       → onebox-cli skill（云空间文件操作）
   │   ├─ wiki         → wiki-cli skill（WIKI 文档读写）
   │   ├─ log_analysis → zip 自动解压 + LLM 读取日志诊断
   │   ├─ autofix      → 后台跑 scripts/auto_fix.ps1，逐条修复反馈表问题并实时回群
   │   ├─ teamwork     → 协作模式，后续消息直连 codeagent
   │   ├─ schedule     → 自然语言创建/管理定时任务
   │   └─ watch        → 自然语言创建/管理群消息监听规则
   ├─ 调度器（scheduler.py）：cron 驱动，读 tasks.json + tasks_user.json，30s 一次 tick，
   │   支持漏跑补跑/超时/重试/防重叠/热重载
   ├─ codeagent 调用：信号量串行化，按聊天单位隔离 session
   └─ 发消息：local 走 WS im_send_text_message_to_single / gateway 走 tool_event 帧
      （超长自动分片）/ HTTP 回调 :4081/send
```

## 两种接入模式对比

`local` 与 `gateway` 是**同一条业务流水线的两种进出口**：意图路由、各 Handler、调度器、监听规则、FAQ 全部共用，区别只在「消息从哪进来、回复从哪出去」。

| 维度 | `local` — 公共账号 | `gateway` — 助手（数字分身） |
|------|------------------|---------------------------|
| WeLink 侧身份 | 一个公共账号（`self_sender`） | 数字分身助手 |
| 部署要求 | 需一台常开 PC，跑 `WeLinkBot.exe` 并扫码登录 | 可本机部署，无桌面端、无扫码登录 |
| 掉登录影响 | 掉登录/exe 崩 = 彻底收不到消息 | 进程重启即恢复 |
| 消息渲染 | **不渲染 Markdown**，表格/代码块/加粗都是原样符号 | **卡片形式渲染**，支持 Markdown |
| 主动发消息 | **可以给任何人/群发**，不要求对方先跟 bot 会话 | **不能主动发**（群和私聊都不行），必须先有人给 bot 发消息建立会话；没有会话时发送返回失败 |
| **收**图片/文件（用户发给 bot） | 支持（`im_download_file` 复用桌面端登录态） | **支持**，走云盘直链 + 提取码签名下载 |
| **发**图片/文件（bot 发给用户） | 支持 | **不支持**，出站只有文本帧 |
| 「收到」表情回执 | bot 主动调 `im_add_emoji_reply` | **网关自动回执**，bot 无需发帧 |
| 引用回复 / @人 | 原生支持 | 支持，但引用/@人 需整段切 cloud 协议帧 |
| 多实例 | 受 4080 端口限制 | **同 appid 单连接**，新连接踢掉旧的 |

选型建议：

- 需要**主动推送**（定时汇报、告警）、需要把图片/文件**发出去**、需要给未交互过的同事发消息 → 选 `local`。
  （收图片/文件与表情回执不在这个取舍范围内：两种形式都支持。）
- 需要**无人值守**、希望回复有排版（表格/代码块）、没有常开 PC → 选 `gateway`，但要把「必须由人先来提问」的交互习惯写进使用说明。

```
transport=local（默认）:  WeLinkBot.exe (后台, WS :4080) ⇄ WebSocket ⇄ earobot.py
transport=gateway:        云端网关 appstore-gateway/ws/agent ⇄ WebSocket ⇄ earobot.py
                                       ↑ 归一化后走同一条 handle_message
```

## 目录结构

```
cacEARobot/
├── earobot.py                  # 主程序（WS 收消息 + 意图路由 + 各 Handler）
├── scheduler.py                # 统一调度器（cron 驱动、热重载、补跑）
├── schedule_user.py            # 定时任务的解析/落盘/格式化
├── watcher.py                  # 群消息监听规则的解析/匹配/落盘
├── sender.py                   # 发送通道抽象（BotSender / GatewaySender）
├── welink_gateway.py           # 云端网关传输层（transport=gateway 时启用）
├── send_msg.py                 # 给同事/群发消息的封装脚本（供 codeagent 调用）
├── verify_scheduler.py         # 调度器自检脚本（22 项断言）
├── config.json                 # 机器人配置
├── config/config.json          # WeLinkBot.exe 配置（WS 端口/密钥）
├── WeLinkBot_3.0.4.0-Beta.exe  # WeLink 桌面端
├── FAQ.md                      # FAQ 知识库（正式 Q 编号）
├── FAQ_review.json             # FAQ 待审核队列（运行时，gitignore）
├── FAQ_pending.md              # 自动问答待确认（运行时，gitignore）
├── tasks.json                  # 内置定时任务（faq_merge）
├── tasks_user.json             # 用户创建的定时任务（运行时，gitignore）
├── watchers.json               # 群消息监听规则（运行时，gitignore）
├── scheduler_state.json        # 调度状态/下次触发时间（运行时，gitignore）
├── duty.json                   # 值班排班表
├── duty_reminder.py            # 值班提醒脚本（可选）
├── EA_CHANGELOG.md             # EA 版本 Changelog 汇编（EA.01~EA.35）
├── requirements.txt            # Python 依赖
├── architecture.html           # 架构文档
├── deploy-guide.html           # 部署指南
├── docs/
│   └── feedback-sheet-access.md  # 反馈表（OneBox）读写指南
├── scripts/
│   ├── read_feedback_sheet.ps1   # 读反馈表为 CSV（Edge CDP + WPS API）
│   ├── export_sheet_images.ps1   # 导出反馈表 DISPIMG 截图为 PNG
│   └── auto_fix.ps1              # 反馈表顺序自动修复编排器（/autofix 后端）
├── src/CodeAgentCLI            # codeagent 源码快照（独立 git 仓，gitignore）
├── state.json / records/ / images/ / temp/ / log/   # 运行时数据（gitignore）
└── .cac/skills/                # 本地 Skill 定义
    ├── chitchat/SKILL.md       #   闲聊回应规范
    └── group-answer/SKILL.md   #   群聊答疑规范（含信息红线 / 只读 FAQ 约束）
```

> **Skill 部署提示**：`chitchat` 和 `group-answer` 需同时存在于 `~/.cac/skills/`（全局），因为 codeagent 以 `codeagent_cwd` 为工作目录运行，本地 `.cac/skills/` 不在其扫描路径。全局 Skill（codehub-skill、onebox-cli、wiki-cli）通过 agentcenter 安装。

## 前置条件

- Windows 10/11
- Python 3.12+
- codeagent CLI（正式安装版）
- `pip install -r requirements.txt`（websockets / aiohttp / croniter）

## 快速启动

### 1. 启动 WeLinkBot.exe（仅 local 模式）

双击运行，用机器人 WeLink 账号扫码登录。确认端口已监听：

```powershell
Get-NetTCPConnection -LocalPort 4080 -State Listen
```

### 2. 修改 config.json

| 字段 | 说明 | 示例 |
|------|------|------|
| `transport` | 传输模式：`local`=本地桥，`gateway`=云端网关 | `local` |
| `ws_url` | WeLinkBot WS 地址（local 模式） | `ws://127.0.0.1:4080` |
| `ws_secret` | WS 认证密钥（local 模式，空=不校验） | `""` |
| `gateway_url` | 云端网关地址（gateway 模式） | `ws://api.inner.welink.huawei.com/appstore-gateway/ws/agent` |
| `gateway_channel` | 网关通道标识 | `codeagent` |
| `gateway_appid` / `gateway_secret` | 数字分身凭证，**建议留空**，改用 `secrets.json` 或环境变量 `EA_GATEWAY_APPID` / `EA_GATEWAY_SECRET` | `""` |
| `gateway_config` | 蒜鸟格式凭证文件（`welink_avatar/config.json`）路径，最后兜底 | `""` |
| `gateway_quote_reply` | 网关模式是否引用原消息（低版本 im 客户端不展示） | `true` |
| `gateway_at_list` | 网关模式群内是否 @ 提问人 | `true` |
| `group_id` | 默认群 ID（私聊兜底回复） | `1004912721650671813` |
| `self_sender` | 机器人 WeLink 账号 | `p_codeagenteabot` |
| `admin_acct` | 管理员账号（FAQ 审核报告、跨人操作权限） | `c00949692` |
| `codeagent` | codeagent CLI 路径 | `C:\...\codeagentcli.exe` |
| `codeagent_cwd` | codeagent 工作目录（session 绑定） | `C:\Program Files\CodeAgentCLI` |
| `codeagent_ca_cert` | codeagent CA 证书路径 | `C:\...\cert.pem` |
| `source_repo` | 答疑分析的源码仓库（不存在时自动回退到 `src/CodeAgentCLI`） | `C:\...\innerCC` |
| `enable_intent_router` | 启用意图路由 | `true` |
| `router_timeout_sec` | LLM 路由分类超时 | `60` |
| `callback_port` | HTTP 回调服务端口 | `4081` |
| `answer_timeout_sec` | 答疑超时（日志分析大包自动放宽到 30 分钟） | `300` |
| `max_reply_len` | 群聊回复最大字数 | `800` |
| `context_window` | 上下文消息条数 | `8` |
| `schedule_allowed` | 可用 `/定时` 的账号白名单 | `["c00949692"]` |
| `schedule_max_per_user` | 每人定时任务上限 | `10` |
| `watcher_allowed` | 可用 `/监听` 的账号白名单 | `["c00949692"]` |
| `watcher_max_per_user` | 每人监听规则上限 | `10` |

> 获取群 ID：先跑起来，在群里发条消息，看日志 `[WS 收到]` 里的 `data.groupId`。

### 3. 部署 Skill

```powershell
# 本地 Skill 复制到全局目录（codeagent 从 codeagent_cwd 运行，只扫描 ~/.cac/skills/）
Copy-Item -Recurse .cac\skills\chitchat     $env:USERPROFILE\.cac\skills\chitchat    -Force
Copy-Item -Recurse .cac\skills\group-answer $env:USERPROFILE\.cac\skills\group-answer -Force

# 全局 Skill 通过 agentcenter 安装
codeagent agentcenter install codehub-skill
codeagent agentcenter install onebox-cli
codeagent agentcenter install wiki-cli
```

### 4. 启动机器人

```powershell
python earobot.py
```

预期日志：

```
[...] ═══ EA_bot 单进程架构启动 ═══
[...] 传输: local → ws://127.0.0.1:4080
[...] sessions: N 个聊天会话
[...] source_repo: C:\...\src\CodeAgentCLI
[...] WS 端口已监听，WeLinkBot 已在运行，跳过启动
[...] [回调] HTTP 服务监听 http://127.0.0.1:4081/send
[...] [调度] 共 N 个任务，启用 M 个；tick=30s
[...] [WS] 认证成功，开始监听消息
```

切到 gateway 模式时，`WeLinkBot.exe` 不再拉起，日志变为：

```
[...] 传输: gateway → ws://api.inner.welink.huawei.com/appstore-gateway/ws/agent
[...] [网关] appid=c0094... channel=codeagent
[...] [网关] 已连接 ...，发送 register...
[...] [网关] register_ok，开始监听
```

> 网关凭证读取优先级：环境变量 → `secrets.json` → `config.json` → `gateway_config`。`secrets.json` 已 gitignore，格式 `{"gateway_appid":"...","gateway_secret":"..."}`。
> 同一 appid 只允许一条连接（register 带 `force:true`，新连接会踢掉旧的），所以 gateway 模式不能多开。

> **端口占用**：`OSError: [Errno 10048]` 表示 4081 已被旧实例占用，先 `Get-NetTCPConnection -LocalPort 4081 -State Listen` 查到 PID 并 `Stop-Process`。

### 5. 测试

- **群聊**：`@EA's bot 你的问题`（必须 @）
- **私聊**：直接发消息（不需要 @）
- **命令**：`/help` `/codehub <查询>` `/onebox <操作>` `/wiki <查询>` `/日志分析 <问题> + 日志包`
- **定时**：`/定时 每天 9 点查待我检视的 MR`
- **监听**：`/监听 当 l00619703 发消息同时包含 "EA." 和 "发布" 时提醒我`

## 触发规则

| 场景 | 触发条件 |
|------|----------|
| 群聊 | 消息包含 `@EA's bot`（**必须**，无例外；gateway 模式由网关侧只投递被 @ 的消息，跳过本地判断） |
| 私聊 | 不需要 @，直接触发 |
| 防自激 | 跳过带 `🤖【EA_bot】` 前缀的消息 |
| 去重 | 5 秒内相同 sender+text 只处理一次 |
| 引用回复 | 解析 cardType:65 卡片，提取引用上下文 + 回复内容 |
| 命令识别 | 自动剥掉引用前缀（`姓名 工号：` / `回复 【xxx】: ` / `@EA's bot `），支持多行夹带命令 |

## 意图路由

```
消息 → 规则匹配（/help /定时 /监听 /codehub /onebox /wiki /日志分析 /autofix /teamwork）
  ├─ 命中规则 → 对应 Handler
  └─ 未命中   → LLM 兜底分类（qa/chitchat/codehub/onebox/wiki/log_analysis）→ 对应 Handler
```

| 意图 | Handler | Skill | 说明 |
|------|---------|-------|------|
| help | handle_help | — | 能力清单，**只能由 `/help` 触发**（自然语言"你能干什么"走 qa） |
| qa | answer_question | group-answer | FAQ 优先 → 源码分析 |
| chitchat | handle_chitchat | chitchat | 闲聊简短回应 |
| codehub | handle_codehub | codehub-skill | MR/CR/流水线查询 |
| onebox | handle_onebox | onebox-cli | 云空间文件操作 |
| wiki | handle_wiki | wiki-cli | WIKI 文档读写 |
| log_analysis | handle_log_analysis | log-analysis | 日志包/截图诊断分析 |
| autofix | handle_autofix | — | 反馈表顺序自动修复 |
| teamwork | handle_teamwork | — | 协作模式，后续消息直连 codeagent |
| schedule | handle_schedule | — | 定时任务创建/管理 |
| watch | handle_watch | — | 群消息监听规则创建/管理 |

## 日志分析（/日志分析）

发送格式：`/日志分析 <问题描述>` + 日志压缩包（或截图）。也可先发文字再发文件，5 分钟内自动合并。

1. zip 自动解压到临时目录（失败自动重试 3 次，规避 WeLink 异步写盘未完成）
2. 判断体量：压缩包与解压后总大小取较大值，**超过 10MB 走 30 分钟超时**并提示"压缩包较大"
3. prompt 引导优先看 `debug/*.txt` 与 `projects/*.jsonl`、优先新日期文件
4. 结合 `source_repo` 源码定位根因

## 定时任务（/定时）

自然语言创建，确认后落 `tasks_user.json`，由 `scheduler.py` 统一驱动。

```
/定时 每天9点到21点每隔3小时 挑一条EA新特性宣传
/定时列表          # 查看
/定时详情 <id>     # 详情
/定时暂停 <id>     # 暂停
/定时恢复 <id>     # 恢复
/定时删除 <id>     # 删除
```

创建流程：解析 → 预览确认（`是` / `否` / `修改 <新描述>`）→ 落盘。

- 确认只认**发起人**，别人回"是"不作数；管理员（`admin_acct`）可跨人操作
- 修改支持**增量**：只改时间或只改内容，未提到的部分沿用原配置
- 新建任务**无需重启**：调度器每 tick 检查 `tasks_user.json` 的 mtime，变化即热重载
- 结果投递：发群只发正文（不含任务号/耗时），发个人保留诊断头

## 消息监听（/监听）

按「群 + 发送人 + 关键词」捕获群消息并触发 codeagent 动作。

```
/监听 当 l00619703 发消息同时包含 "EA." 和 "发布" 时 归档并拉取补丁
/监听列表 / /监听详情 <id> / /监听暂停 <id> / /监听恢复 <id> / /监听删除 <id>
```

- 监听在 @ 检查**之前**执行，未 @ 的消息也能命中
- 发送人必须给**完整工号**（`l00619703`），姓名无法在运行时反查
- 关键词需能在原话中字面找到，同规则内 300 秒冷却防刷屏
- 规则存 `watchers.json`，确认/修改逻辑与定时任务一致

## FAQ 知识库与审核流程

`FAQ.md` 是唯一知识库，只含正式 `### Q<n>:` 编号条目，按 7 个章节归类。

```
答疑未命中 → write_kb 写入 FAQ_pending.md
    ↓（每天 00:05，调度器任务 faq_merge）
codeagent 读 FAQ.md 判重/判质 + 章节归类，输出 JSON
    ↓
写入 FAQ_review.json 审核队列，私聊发完整审核请求给管理员
    ↓（管理员回复）
是/编号列表/drop 编号/all/none → 写入 FAQ.md，清空队列
```

- **不回复则一直挂起**，FAQ 不会被改动
- 审核请求超长时自动分片发送（1200 字/片）
- 回复格式：`3,5,7`（只保留这些）/ `drop 3,5`（丢弃这些）/ `all` / `none`
- 队列非空时管理员的普通提问仍照常答疑，不会被当成批复吞掉

## 反馈表自动修复（/autofix）

`/autofix [条数] [--row N] [--dry-run]` 触发 `scripts/auto_fix.ps1`，逐条处理反馈表中
**状态 J 列为空 + EAbot分析结果 L 列为空**的行：

1. 导出该行 DISPIMG 截图 → 2. 生成任务 md → 3. `codeagent -p` 分诊/修复（bug 走 `fix/autofix-r<行号>` 分支 + `git mm` 提 MR）
→ 4. 回写 L 列 → 5. `@@PROGRESS@@` 实时回群，再处理下一条。

浏览器由脚本自动以**后台无窗口（headless）**方式拉起，不弹窗、不打扰用户；持久化 profile 为
`.chrome-cdp/`（已 gitignore，含登录态）。首次使用或登录过期时发送 `/autofix --login` 扫码一次即可。

> 导截图依赖页面真实绘制：启动参数固定 `--force-device-scale-factor=2`（否则只有半分辨率），
> 导出前用 `Page.bringToFront` 确保页面可见（hidden 时会静默导出全白空图）。
> 详见 `docs/feedback-sheet-access.md`。

源码仓需干净并停在基线分支；整轮所有 fix 分支都基于健康检查时记录的基线分支创建，每条处理完切回基线。日志与任务文件落在 `%TEMP%\ea_autofix\`。

## 会话隔离

- **群聊**：`g:{groupId}` — 每个群独立 codeagent session
- **私聊**：`p:{sender}` — 每个用户独立 session
- Session 按 `codeagent_cwd` 绑定，存储于 `~/.cac/projects/<cwd-hash>/<uuid>.jsonl`
- 首次调用自动创建 session，后续复用
- 日志分析与协作模式各自维护独立 session 映射，追问 10 分钟内复用

## 发送通道

| 通道 | 用途 | 说明 |
|------|------|------|
| `bot`（默认） | bot 自身 WS | 与群答疑同一通路、分身身份，**自带超长消息分片** |
| `welink-cli` | **已禁用** | 个人账号凭证易失效（`Credential signature verification failed`），任务照跑但发不出去；现自动回落 `bot` |

HTTP 回调 `/send` 仍保留，供 codeagent 给第三方发通知：

```powershell
python send_msg.py <完整账号> <消息内容...>
```

账号必须是完整 WeLink 账号：①拼音首字母+8位数字（`l00951924`）②拼音首字母+wx+数字（`twx1159283`）；≥10 位纯数字视为群 ID。

## 值班提醒（可选）

每天 9:00 发当日值班同学到值班群（独立于 bot 进程，bot 挂了也能发）：

```powershell
schtasks /Create /TN "EA_DutyReminder" /TR "\"C:\path\to\python.exe\" \"D:\cacEARobot\duty_reminder.py\"" /SC DAILY /ST 09:00
```

排班编辑 `duty.json`：

```json
{
  "weeks": [
    {"start": "2026-09-14", "duty": ["张三", "李四", "王五", "赵六", "钱七"]}
  ]
}
```

> 该脚本走 `welink-cli`。若凭证失效，值班提醒也会静默发不出去，需定期 `welink-cli auth login`。

## 安全约束

- **信息红线**：禁止披露 CodeAgent 产品仓内部信息（MR/CR 编号与标题、合并记录、分支/tag、仓间关系、目录结构、发布计划）。EA_bot 自身仓库开源不受限。
- **业务文件只读**：`watchers.json`、`tasks.json`、`tasks_user.json`、`scheduler_state.json`、`FAQ.md`、`FAQ_review.json` 由 bot 代码维护；`~/.cac/settings.json` 的 `permissions.deny` 已配置 Write/Edit 拦截，prompt 层同时约束 codeagent 不得自行改动，需改监听/定时请用命令。
- **完整性告警**：业务文件 mtime 与基线不符时打告警日志（只告警不阻断）。
- **埋点红线**：定时任务禁止给第三方发消息，只能输出内容由系统回传创建者。

## 常见问题

| 问题 | 处理 |
|------|------|
| WS 连接被拒 | local 模式：WeLinkBot.exe 未启动/未登录，先手动启动并扫码 |
| `[网关] 未配置 appid/secret` | gateway 模式下没读到凭证，检查 `secrets.json` / `EA_GATEWAY_APPID` / `EA_GATEWAY_SECRET` |
| 网关频繁 `duplicate_connection` | 同一 appid 被别处抢占（另一实例或蒜鸟），停掉多余连接 |
| gateway 模式群消息没反应 | 网关只在被 @ 时投递群消息，确认群里 @ 的是数字分身 |
| 发消息返回 true 但群里没收到 | 必须用 `im_send_text_message_to_single`，不是 `im_send_msg` |
| 启动报 `[Errno 10048]` | 端口 4081 被旧实例占用，先 Stop-Process 再启动 |
| codeagent 并发崩溃 (EBADF) | 已用信号量串行化，不要去掉 |
| 答疑超时 | prompt 不要塞 FAQ 全文，传文件路径让 codeagent 自己 Read |
| 日志分析超时 | 大日志包给 30 分钟；小包 900s。源码路径失效会空转，确认 `source_repo` 指向真仓库 |
| 定时任务创建后不触发 | 检查 `[调度]` 日志确认任务已加载；`tasks_user.json` 不存在不应导致调度器崩溃 |
| 定时任务执行成功但没收到消息 | 检查 `send_via`：`welink-cli` 已禁用会自动回落 `bot`；`gateway` 要求当前运行在 gateway 模式，且目标会话必须先有人说过话（助手不能主动发起） |
| chitchat skill 未找到 | 确认 `~/.cac/skills/chitchat/SKILL.md` 存在（codeagent 从 codeagent_cwd 运行，不扫描项目目录） |
| 日志中文乱码 | PowerShell 执行 `chcp 65001` 或用 Windows Terminal |
| 代理干扰 localhost | 代码已设 `NO_PROXY=127.0.0.1` |

## 相关文档

- `architecture.html` — 架构文档（架构图、流程图、路由设计、会话隔离、回调服务、Skill 体系）
- `deploy-guide.html` — 完整部署指南（WS 协议格式、图片处理、扩展方向）
- `EA_CHANGELOG.md` — EA 版本 Changelog 汇编（EA.01~EA.35，新特性与 BugFix）
- `docs/feedback-sheet-access.md` — 反馈表读写指南

## 安全提示

- `config.json` 路径为本机配置；`config/config.json`（含 WS 密钥）已 gitignore
- 机器人用你的账号发消息，群里可见
- 日志和记录含群聊内容，注意保密
- `watchers.json` / `tasks_user.json` / `scheduler_state.json` / `.chrome-cdp/` 含运行时状态与登录态，均已 gitignore
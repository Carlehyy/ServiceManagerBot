# EA_bot — WeLink 群聊自动答疑机器人

基于 **WeLinkBot.exe + WebSocket** 的单进程群聊机器人。监听群聊/私聊消息，通过**意图路由**分发到不同 Handler（答疑、闲聊、CodeHub、OneBox、WIKI），各 Handler 调用 codeagent + 对应 Skill 完成任务，结果通过 WS 或 HTTP 回调发回 WeLink。

## 架构

```
WeLinkBot.exe (后台, WS :4080)
      ↑↓ WebSocket 双向通信
earobot.py (单进程 asyncio)
   ├─ 收消息：WS 推送 weLinkMessage → parse_ws_message → @检测/引用卡片解析
   ├─ 意图路由：规则优先(/help /codehub /onebox /wiki /日志分析) + LLM 兜底分类
   │   ├─ help    → 纯文本能力清单
   │   ├─ qa      → group-answer skill（FAQ 优先 → 源码分析）
   │   ├─ chitchat→ chitchat skill（闲聊简短回应）
   │   ├─ codehub → codehub-skill（MR/CR/流水线）
   │   ├─ onebox  → onebox-cli skill（云空间文件操作）
   │   ├─ wiki    → wiki-cli skill（WIKI 文档读写）
   │   ├─ log_analysis → zip 自动解压 + LLM 读取日志诊断
   │   └─ autofix → 后台跑 scripts/auto_fix.ps1，逐条修复反馈表问题并实时回群
   ├─ codeagent 调用：信号量串行化，按聊天单位隔离 session
   └─ 发消息：WS im_send_text_message_to_single / HTTP 回调 :4081/send
```

## 目录结构

```
cacEARobot/
├── earobot.py                      # 主程序（单进程 WS + 意图路由）
├── config.json                     # 机器人配置
├── config/config.json              # WeLinkBot.exe 配置（WS 端口/密钥）
├── WeLinkBot_3.0.4.0-Beta.exe      # WeLink 桌面端
├── FAQ.md                          # FAQ 知识库
├── duty.json                       # 值班排班表
├── duty_reminder.py                # 值班提醒脚本（可选）
├── architecture.html               # 架构文档（浏览器打开，含架构图/流程图/路由设计）
├── deploy-guide.html               # 完整部署指南
├── docs/
│   └── feedback-sheet-access.md    # EA版本问题反馈表（OneBox在线表格）读写指南
├── scripts/
│   ├── read_feedback_sheet.ps1     # 读取反馈表内容为 CSV（Edge CDP + WPS API，实测可跑）
│   ├── export_sheet_images.ps1     # 导出反馈表 DISPIMG 截图为本地 PNG
│   └── auto_fix.ps1                # 反馈表顺序自动修复编排器（/autofix 的后端）
├── state.json                      # 运行状态（自动生成）
├── records/                        # 聊天/问答记录（自动生成）
├── images/                         # 下载的图片（自动生成）
├── temp/                           # 临时文件（自动生成）
├── log/                            # 日志（自动生成）
├── codeagent/                      # codeagent 源码仓库（答疑分析用）
└── .cac/skills/                    # 本地 Skill 定义
    ├── chitchat/SKILL.md           #   闲聊回应规范
    └── group-answer/SKILL.md       #   群聊答疑规范
```

> **Skill 部署提示**：chitchat 和 group-answer 需同时存在于 `~/.cac/skills/`（全局），因为 codeagent 以 `codeagent_cwd` 为工作目录运行，本地 `.cac/skills/` 不在其扫描路径。全局 Skill（codehub-skill、onebox-cli、wiki-cli）通过 agentcenter 安装，自动放在 `~/.cac/skills/`。

## 前置条件

- Windows 10/11
- Python 3.10+
- codeagent CLI（正式安装版）
- `pip install websockets aiohttp`

## 快速启动

### 1. 启动 WeLinkBot.exe

双击运行，用机器人 WeLink 账号扫码登录。确认端口已监听：

```bash
netstat -an | findstr 4080
```

### 2. 修改 config.json

关键字段：

| 字段 | 说明 | 示例 |
|------|------|------|
| `ws_url` | WeLinkBot WS 地址 | `ws://127.0.0.1:4080` |
| `ws_secret` | WS 认证密钥（空=不校验） | `""` |
| `group_id` | 默认群 ID（私聊兜底回复） | `1004912721650671813` |
| `self_sender` | 机器人 WeLink 账号 | `p_codeagenteabot` |
| `codeagent` | codeagent CLI 路径 | `C:\...\codeagentcli.exe` |
| `codeagent_cwd` | codeagent 工作目录（session 绑定） | `C:\Program Files\CodeAgentCLI` |
| `codeagent_ca_cert` | codeagent CA 证书路径 | `C:\...\cert.pem` |
| `source_repo` | 答疑分析的源码仓库 | `C:\...\codeagent` |
| `enable_intent_router` | 启用意图路由 | `true` |
| `router_timeout_sec` | LLM 路由分类超时 | `60` |
| `callback_port` | HTTP 回调服务端口 | `4081` |
| `answer_timeout_sec` | 答疑超时 | `300` |
| `max_reply_len` | 回复最大字数 | `200` |
| `context_window` | 上下文消息条数 | `8` |
| `welinkbot_exe` | WeLinkBot.exe 路径 | `C:\...\WeLinkBot.exe` |

> 获取群 ID：先跑起来，在群里发条消息，看日志 `[WS 收到]` 里的 `data.groupId`。

### 3. 部署 Skill

```bash
# 本地 Skill 复制到全局目录（codeagent 从 codeagent_cwd 运行，只扫描 ~/.cac/skills/）
cp -r .cac/skills/chitchat ~/.cac/skills/chitchat
cp -r .cac/skills/group-answer ~/.cac/skills/group-answer

# 全局 Skill 通过 agentcenter 安装
codeagent agentcenter install codehub-skill
codeagent agentcenter install onebox-cli
codeagent agentcenter install wiki-cli
```

### 4. 启动机器人

```bash
python earobot.py
```

预期日志：

```
[...] ═══ EA_bot 单进程 WS 架构启动 ═══
[...] WS 端口已监听，WeLinkBot 已在运行，跳过启动
[...] [WS] 连接 ws://127.0.0.1:4080...
[...] [WS] 认证成功，开始监听消息
[...] [回调] HTTP 回调服务启动 on 0.0.0.0:4081
```

### 5. 测试

- **群聊**：`@EA's bot 你的问题` → 1-2 分钟后收到回复
- **私聊**：直接发消息（不需要 @）→ 同上
- **命令**：`/help` `/codehub <查询>` `/onebox <操作>` `/wiki <查询>` `/日志分析 <问题描述> + 日志包/截图`

## 触发规则

| 场景 | 触发条件 |
|------|----------|
| 群聊 | 消息包含 `@EA's bot` |
| 私聊 | 不需要 @，直接触发 |
| 防自激 | 跳过带 `🤖【EA_bot】` 前缀的消息 |
| 去重 | 5 秒内相同 sender+text 只处理一次 |
| 引用回复 | 解析 cardType:65 卡片，提取引用上下文 + 回复内容 |

## 意图路由

```
消息 → 规则匹配（/help /codehub /onebox /wiki /日志分析 /autofix）
  ├─ 命中规则 → 对应 Handler
  └─ 未命中   → LLM 兜底分类（qa/chitchat/codehub/onebox/wiki/help/log_analysis）
                  → 对应 Handler
```

| 意图 | Handler | Skill | 说明 |
|------|---------|-------|------|
| help | handle_help | — | 纯文本能力清单 |
| qa | answer_question | group-answer | FAQ 优先 → 源码分析 |
| chitchat | handle_chitchat | chitchat | 闲聊简短回应 |
| codehub | handle_codehub | codehub-skill | MR/CR/流水线查询 |
| onebox | handle_onebox | onebox-cli | 云空间文件操作 |
| wiki | handle_wiki | wiki-cli | WIKI 文档读写 |
| log_analysis | handle_log_analysis | log-analysis | 日志包/截图诊断分析 |
| autofix | handle_autofix | — | 反馈表顺序自动修复（后台子进程 + 实时回群） |

## 反馈表自动修复（/autofix）

`/autofix [条数] [--row N] [--dry-run]` 触发 `scripts/auto_fix.ps1`，逐条处理反馈表中
**状态 J 列为空 + EAbot分析结果 L 列为空** 的行：

1. 导出该行 DISPIMG 截图 → 2. 生成任务 md → 3. `codeagent -p` 分诊/修复（bug 走 `fix/autofix-r<行号>` 分支 + `git mm` 提 MR）
→ 4. 回写 L 列 → 5. `@@PROGRESS@@` 实时回群，再处理下一条。

浏览器由脚本自动以**后台无窗口（headless）**方式拉起，不弹窗、不打扰用户；持久化 profile 为
`.chrome-cdp/`（已 gitignore，含登录态）。首次使用或登录过期时发送 `/autofix --login` 扫码一次即可。

> 导截图依赖页面真实绘制：启动参数固定 `--force-device-scale-factor=2`（否则只有半分辨率），
> 导出前用 `Page.bringToFront` 确保页面可见（hidden 时会静默导出全白空图）。
> 详见 `docs/feedback-sheet-access.md`。

源码仓需干净并停在基线分支；整轮所有 fix 分支都基于健康检查时记录的基线分支创建，
每条处理完切回基线，避免分支互相叠加。日志与任务文件落在 `%TEMP%\ea_autofix\`。

其余参数：`--row N`（只处理指定行）、`--dry-run`（只分诊不改码不回写）。

## 会话隔离

- **群聊**：`g:{groupId}` — 每个群独立 codeagent session
- **私聊**：`p:{sender}` — 每个用户独立 session
- Session 按 `codeagent_cwd` 绑定，存储于 `~/.cac/projects/<cwd-hash>/<uuid>.jsonl`
- 首次调用自动创建 session，后续复用

## HTTP 回调服务

codeagent 可通过 curl 向指定同事发 WeLink 消息（通知检视、提醒加分等）：

```bash
curl -X POST http://127.0.0.1:4081/send \
  -H "Content-Type: application/json" \
  -d '{"account":"c00949692","text":"消息内容"}'
```

- `account` 必须是完整 WeLink 账号（姓名拼音首字母+工号）
- 回调仅用于通知第三方，不用于回复提问者

## 值班提醒（可选）

每天 9:00 发当日值班同学到值班群：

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

## 知识库

`FAQ.md` 是主知识库。group-answer skill 先查 FAQ 匹配，命中直接引用；未命中分析源码后回答，新答案自动追加到 FAQ.md 末尾。

## 常见问题

| 问题 | 处理 |
|------|------|
| WS 连接被拒 | WeLinkBot.exe 未启动/未登录，先手动启动并扫码 |
| 发消息返回 true 但群里没收到 | 必须用 `im_send_text_message_to_single`，不是 `im_send_msg` |
| codeagent 并发崩溃 (EBADF) | 已用信号量串行化，不要去掉 |
| 答疑超时 | prompt 不要塞 FAQ 全文，传文件路径让 codeagent 自己 Read |
| chitchat skill 未找到 | 确认 `~/.cac/skills/chitchat/SKILL.md` 存在（codeagent 从 codeagent_cwd 运行，不扫描项目目录） |
| 日志中文乱码 | PowerShell 执行 `chcp 65001` 或用 Windows Terminal |
| 代理干扰 localhost | 代码已设 `NO_PROXY=127.0.0.1` |

## 完整文档

- `architecture.html` — 架构文档（架构图、流程图、路由设计、会话隔离、回调服务、Skill 体系）
- `deploy-guide.html` — 完整部署指南（WS 协议格式、图片处理、扩展方向）

## 安全提示

- `config.json` 路径均为本机配置，不要提交公共仓库
- 机器人用你的账号发消息，群里可见
- 日志和记录含群聊内容，注意保密

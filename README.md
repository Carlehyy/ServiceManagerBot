# EA_bot — WeLink 群聊自动答疑机器人

基于 **WeLinkBot.exe + WebSocket** 的单进程群聊答疑机器人。监听群聊消息，被 @ 时调用 codeagent 答疑（FAQ 知识库优先 → 源码分析），答案发回群里。

## 架构

```
WeLinkBot.exe (后台, WS :4080)
      ↑↓ WebSocket 双向通信
earobot.py (单进程 asyncio)
   ├─ 收消息：WS 推送 weLinkMessage → 解析 → @检测
   ├─ 答疑：codeagent -p（FAQ 优先 → 源码分析），信号量串行化
   └─ 发消息：WS action im_send_text_message_to_single
```

## 目录结构

```
cacEARobot/
├── earobot.py                      # 主程序（单进程 WS 架构）
├── config.json                     # 机器人配置
├── config/config.json              # WeLinkBot.exe 配置（WS 端口/密钥）
├── WeLinkBot_3.0.4.0-Beta.exe      # WeLink 桌面端
├── FAQ.md                          # FAQ 知识库
├── duty.json                       # 值班排班表
├── duty_reminder.py                # 值班提醒脚本（可选）
├── deploy-guide.html               # 完整部署指南（浏览器打开）
├── state.json                      # 运行状态（自动生成）
├── records/                        # 聊天/问答记录（自动生成）
├── images/                         # 下载的图片（自动生成）
├── temp/                           # 临时文件（自动生成）
├── log/                            # 日志（自动生成）
├── codeagent/                      # codeagent 源码仓库（答疑分析用）
└── .cac/skills/group-answer/SKILL.md  # 答疑规范
```

## 前置条件

- Windows 10/11
- Python 3.10+
- codeagent CLI（正式安装版）
- `pip install websockets`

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
| `source_repo` | 答疑分析的源码仓库 | `C:\...\codeagent` |
| `session_id` | codeagent 会话 ID（空=自动创建） | `""` |
| `answer_timeout_sec` | 答疑超时 | `300` |
| `welinkbot_exe` | WeLinkBot.exe 路径 | `C:\...\WeLinkBot.exe` |

> 获取群 ID：先跑起来，在群里发条消息，看日志 `[WS 收到]` 里的 `data.groupId`。

### 3. 启动机器人

```bash
python earobot.py
```

预期日志：

```
[...] ═══ EA_bot 单进程 WS 架构启动 ═══
[...] WS 端口已监听，WeLinkBot 已在运行，跳过启动
[...] [WS] 连接 ws://127.0.0.1:4080...
[...] [WS] 认证成功，开始监听消息
```

### 4. 测试

- **群聊**：`@EA's bot 你的问题` → 1-2 分钟后收到回复
- **私聊**：直接发消息（不需要 @）→ 同上

## 触发规则

| 场景 | 触发条件 |
|------|----------|
| 群聊 | 消息包含 `@EA's bot` |
| 私聊 | 不需要 @，直接触发 |
| 防自激 | 跳过带 `🤖【EA_bot】` 前缀的消息 |
| 去重 | 5 秒内相同 sender+text 只处理一次 |

## 答疑流程

```
消息 → parse_ws_message → 提取 question
  → codeagent -p（信号量串行化）
  → FAQ 优先匹配 → 源码分析兜底
  → 截断到 max_reply_len → 加前缀 → WS 回复
```

回复目标：群消息回群，私聊回发送者工号。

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

`FAQ.md` 是主知识库。codeagent 先 Read FAQ 查匹配，命中直接引用；未命中分析源码后回答，新答案自动追加到 FAQ.md 末尾。

## 常见问题

| 问题 | 处理 |
|------|------|
| WS 连接被拒 | WeLinkBot.exe 未启动/未登录，先手动启动并扫码 |
| 发消息返回 true 但群里没收到 | 必须用 `im_send_text_message_to_single`，不是 `im_send_msg` |
| codeagent 并发崩溃 (EBADF) | 已用信号量串行化，不要去掉 |
| 答疑超时 | prompt 不要塞 FAQ 全文，传文件路径让 codeagent 自己 Read |
| 日志中文乱码 | PowerShell 执行 `chcp 65001` 或用 Windows Terminal |
| 代理干扰 localhost | 代码已设 `NO_PROXY=127.0.0.1` |

## 完整部署指南

浏览器打开 `deploy-guide.html`，含 WS 协议格式、图片处理、扩展方向等详细文档。

## 安全提示

- `config.json` 路径均为本机配置，不要提交公共仓库
- 机器人用你的账号发消息，群里可见
- 日志和记录含群聊内容，注意保密

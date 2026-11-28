# 服务经理Bot 定时任务 — 使用与设计说明

> ⚠️ **历史文档**：Python 旧版架构，仅作回滚参考；现网为 TypeScript smbot + Pi 智能后端（CodeAgent 仅显式回退）。
> 归档自 `docs/guides/scheduled-tasks.md`（2026-11-28）；现行运行/回退口径见 `docs/guides/runbook.md` 与 `docs/architecture/pi-backend.md`。

> 用户用自然语言让 服务经理Bot 定时跑 codeagent 并把结果发回来。
> 验证日期：2026-11-02（解析链路与任务落盘实测通过；定时执行待 bot 机验证）

## 一句话

在 WeLink 里对 服务经理Bot 说「每天 9 点帮我看下待我检视的 MR 列表」，它会解析成 cron、回显预览、等你确认，然后到点自动跑 codeagent 并把结果发给你。

## 用法

### 创建

```
/定时 每天 9 点帮我看下待我检视的 MR 列表
/定时 每周一上午 10 点统计本周群里的问题数量
/定时 每 2 小时检查一次流水线有没有失败
```

也支持自然语言直接说（意图路由会识别为 `schedule`）：

```
@eabot 每天早上 9 点提醒我看看 MR
```

### 管理

| 命令 | 作用 |
|---|---|
| `/定时列表` | 列出我的所有任务 |
| `/定时详情 <id>` | 看状态、下次执行、上次结果 |
| `/定时暂停 <id>` | 停止触发（保留配置） |
| `/定时恢复 <id>` | 重新启用 |
| `/定时删除 <id>` | 永久删除 |

### 确认流程

创建时 bot 会先回显：

```
🤖【服务经理Bot·定时】请确认下面的任务：

📌 标题：每日检视MR列表提醒
⏰ 时间：2026-11-03 09:00 起，cron=`0 9 * * *`
📝 指令：查询待用户检视的 Merge Request 列表…
📮 结果发送：私聊你

回复「是」创建，回复「否」取消。（5 分钟内有效）
```

回复 `是` / `好` / `确认` 才会落盘；回复 `否` / `取消` 丢弃；回别的会再问一次。

## 权限规则

| 场景 | 谁能建 | 结果发到哪 |
|---|---|---|
| **私聊** | 任何人 | 只能发给自己 |
| **群聊** | 仅 `schedule_allowed` 白名单 + `admin_acct` | 本群 |

白名单在 `config.json`：

```json
"schedule_allowed": ["c00949692"],
"schedule_max_per_user": 10
```

非白名单用户在群里申请会被拒，并提示改用私聊。

## 安全约束

定时任务 = 无人值守的 codeagent 调用，因此硬性限制：

1. **禁止给第三方发消息** —— `action_agent` 的 prompt 里明确禁止调用 `send_msg.py` 或任何发消息/建群接口
2. **注入信息红线** —— 与群聊共用 `INFO_REDLINE`，防止定时输出内部研发信息
3. **禁止交互** —— prompt 要求「不要询问、不要等待确认」，避免任务卡住
4. **进程级串行** —— `SCHED_AGENT_LOCK` 保证定时任务与群答疑不会并发调 codeagent（并发会 EBADF 崩溃）
5. **每人上限 10 个**，防刷

## 任务存哪

| 文件 | 内容 | 入库 |
|---|---|---|
| `tasks.json` | 系统内置任务（如 `faq_merge`） | ✅ |
| `tasks_user.json` | 用户创建的任务 | ❌（已 gitignore） |
| `scheduler_state.json` | 运行状态（上次执行、下次时间） | ❌（已 gitignore） |

启动时 `load_all_tasks()` 合并两者，**同 id 时用户文件覆盖内置**。

## 任务结构

用户创建的任务长这样：

```json
{
  "id": "user_c00949692_20261102_090015_3e6b",
  "enabled": true,
  "cron": "0 9 * * *",
  "action": "agent",
  "instruction": "查询待用户检视的 Merge Request 列表…",
  "chat_key": "",
  "label": "每日检视MR列表提醒",
  "send_via": "welink-cli",
  "receiver": { "type": "private", "id": "c00949692" },
  "catchup": true,
  "catchup_window_sec": 3600,
  "timeout_sec": 600,
  "retries": 1,
  "notify_on": "always",
  "created_by": "c00949692",
  "created_at": "2026-11-02 09:00:15"
}
```

关键字段：

| 字段 | 说明 |
|---|---|
| `action: "agent"` | 交给 codeagent 执行（区别于预注册的函数动作） |
| `instruction` | 用户原话经模型改写成的可执行指令 |
| `chat_key: ""` | 空 = 每次跑独立会话，**不继承群答疑上下文** |
| `catchup_window_sec` | bot 停机跨过触发点后，1 小时内重启会补跑一次 |
| `notify_on: "always"` | 成功失败都发结果 |

## 执行链路

```
调度器 tick（30s 轮询）
  → 到点
  → _invoke(task)
      → action == "agent"
      → action_agent(instruction, chat_key)
          → 加 SCHED_AGENT_LOCK
          → call_codeagent_with_session()
          → extract_final_reply()
  → _notify(task)
      → CliSender.send_text() → welink-cli → WeLink
  → 状态写 scheduler_state.json
```

## 为什么用 codeagent 解析时间而不是正则

用户表达千变万化（「每天早上九点」「工作日 9 点」「每月 1 号」「每 2 小时」），正则覆盖不全且易错。

方案：把原话 + 当前时间交给 codeagent，要求输出严格 JSON：

```json
{
  "ok": true,
  "label": "每日检视MR列表提醒",
  "cron": "0 9 * * *",
  "instruction": "…",
  "confidence": 0.95,
  "ambiguity": ""
}
```

**四道校验**，任一不过都不创建：

1. `ok` 必须为 true
2. `cron` 必须通过 `croniter.is_valid`
3. `instruction` 不能为空
4. `confidence` ≥ 0.6

模糊表述会被正确拒绝，例如「随便什么时候提醒我喝水」→

> 我没理解清楚时间安排：「有空」表述不明确，无法推导出具体的 cron 时间。需要补充：每天几点提醒、按固定间隔提醒（如每 2 小时），还是只在工作日提醒。

## 已知限制

| 限制 | 说明 |
|---|---|
| **创建后需重启才生效** | 调度器只在启动时读任务表；新任务要重启 bot 才进内存 |
| **待确认 5 分钟过期** | 超时需重新发起 |
| **执行结果依赖 codeagent 能力** | 指令能否完成取决于 codeagent 的工具链 |
| **无执行队列可视化** | 只能靠 `/定时详情` 看单任务状态 |
| **与群答疑抢锁** | 定时任务执行期间，群答疑的 codeagent 调用会排队 |

## 排障

**任务不触发**

1. `grep "任务 {id}" bot日志` 看启动时是否加载
2. `scheduler_state.json` 里 `next_run` 是否正常
3. `enabled` 是否为 true

**任务失败**

看 `scheduler_state.json`：

```json
"last_status": "failed",
"last_report": "TimeoutError: ..."
```

`last_status` 取值：`ok` / `failed` / `timeout` / `skipped_overlap`

**结果没收到**

检查 `last_status` 是否为 ok。若 ok 但没收到，问题在发送端（`welink-cli` 返回非 0）。

## 相关文件

| 文件 | 作用 |
|---|---|
| `schedule_user.py` | 解析、预览、增删改查 |
| `scheduler.py` | 调度执行器（cron、补跑、重试、通知） |
| `sender.py` | 发送通道抽象 |
| `earobot.py` | `handle_schedule` / `action_agent` / 确认流程拦截 |
| `tasks.json` | 内置任务表 |
| `tasks_user.json` | 用户任务（gitignore） |
| `verify_scheduler.py` | 22 项调度器验收 |
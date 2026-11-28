# 服务经理Bot 监听模式 — 关键词触发动作

> ⚠️ **历史文档**：Python 旧版架构，仅作回滚参考；现网为 TypeScript smbot + Pi 智能后端（CodeAgent 仅显式回退）。
> 归档自 `docs/guides/watchers.md`（2026-11-28）；现行运行/回退口径见 `docs/guides/runbook.md` 与 `docs/architecture/pi-backend.md`。

> 盯住群里某个人的某类消息，命中就自动干活。
> 验证日期：2026-11-02（匹配逻辑、工号校验、CRUD、解析、端到端触发均实测通过）

## 一句话

在群里说「当李钒生说 EA.XX已发布 时，拉取最新的 3.X_EA_PATCH 分支并记录 changelog」，服务经理Bot 就长期盯着——下次他真发这种消息，bot 自动拉分支、写 changelog，并把结果发回群。

## 用起来

```
/监听 当李钒生说「EA.XX已发布」时，拉取最新的 3.X_EA_PATCH 分支并记录 changelog
```

bot 回显预览：

```
🤖【服务经理Bot·监听】请确认下面的规则：

📌 标题：EA发布后拉补丁分支记changelog
👀 监听群：1004912721650671813
👤 发送人：李钒生
🔍 条件：且包含「EA.」「已发布」
⚙️ 命中后执行：从群 ... 获取李钒生的消息并解析出 EA 版本号…
回复「是」创建，回复「否」取消。（5 分钟内有效）
```

回「是」后规则常驻。触发时群里会收到：

```
✅【监听触发】EA发布后拉补丁分支记changelog
触发人：l00619703
耗时 42000ms

拉取分支 3.X_EA_PATCH 完成，已记录 EA.30 的 changelog：…
```

### 管理命令

| 命令 | 作用 |
|---|---|
| `/监听列表` | 列出所有规则 |
| `/监听详情 <id>` | 看条件、动作、通知目标 |
| `/监听暂停 <id>` | 停止触发 |
| `/监听恢复 <id>` | 重新启用 |
| `/监听删除 <id>` | 永久删除 |

## 和定时任务的区别

| | 定时任务 `/定时` | 监听模式 `/监听` |
|---|---|---|
| 触发源 | 时间（cron） | 群消息 |
| 缺省条件 | 到点就跑 | 必须配匹配条件 |
| 需要 @ bot | 创建时要 | **触发时不需要** |
| 频率控制 | cron 决定 | `cooldown_sec` 冷却 |

## 关键实现点：监听必须在 debounce 之前

`handle_message` 里有一道门：

```python
if not is_private and not is_mentioned(text):
    return          # 群消息没 @ bot 就丢弃
```

而监听目标恰恰是**没 @ bot 的消息**。所以监听检查挂在 `_on_raw_message` 收到 `weLinkMessage` 时、进入消息缓冲**之前**：

```python
if msg.get("type") == "weLinkMessage":
    parsed = parse_ws_message(msg)
    if parsed:
        self._check_watchers(parsed)      # ← 先查监听
        self._buffer_message(parsed)      # ← 再走正常答疑流程
    return
```

放在后面会被那道 `return` 直接吞掉。

## 匹配条件

三种，互斥（按优先级）：

| 字段 | 语义 | 示例 |
|---|---|---|
| `regex` | 正则匹配（用户明确要求时才用） | `EA\.\d+已发布` |
| `keywords` | **全部**都要包含（AND） | `["EA.", "已发布"]` |
| `keywords_any` | **任一**包含（OR） | `["已发布", "已上线"]` |

三条都空则**永不触发**（防止误配置导致任何消息都触发）。

另外还有两道过滤：

| 字段 | 说明 |
|---|---|
| `group_id` | 限定群；空 = 所有群 |
| `from` | 限定发送人；空 = 任何人 |

## 发送人必须给工号

群消息里 `sender` 是工号（`l00619703`），不是姓名。机器人所在机器不一定装了
`welink-cli`，所以**不做运行时姓名反查**——否则会出现"配置成功但永远不触发"。

创建时校验 `from` 每一项必须是工号格式（`^[a-zA-Z](?:wx\d+|\d{8})$`）：

```
/监听 当李钒生说「EA.30已发布」时，…
→ ❌ 发送人必须是 WeLink 工号（如 l00619703），无法识别：李钒生。
     请补充对应工号后重新创建。

/监听 当 l00619703 说「EA.30已发布」时，…
→ ✅ 解析成功，from=['l00619703']
```

`_sender_hit()` 只做工号精确比对；历史规则里若残留姓名，按不匹配处理。

## 关键词必须来自原话

模型偶尔会补全或改写关键词（如把「EA.XX已发布」变成别的词）。
校验规则：**每个关键词都必须能在用户原话里字面找到**，否则拒绝创建：

```
这些关键词在你的描述里找不到：xxx。
请把要匹配的原话用「」括起来，例如「EA.30已发布」，我会按原文提取关键词。
```

注意：`EA.` 本身**能**匹配 `EA.30已发布`（前缀子串），而 `EA.XX` 不能
（`XX` 是模板占位符，实际消息里是版本号）。

## 冷却

同一个规则 `cooldown_sec`（默认 300 秒）内只触发一次。

**为什么需要**：群消息可能被重复推送，或某人连发几条都含关键词。没有冷却会在一分钟内拉起多个 codeagent 任务。

冷却记录在内存（`_LAST_FIRE`），重启清零——可接受，因为重启本身就是低频事件。

## 执行链路

```
群消息到达（无 @）
  → _on_raw_message
  → _check_watchers(parsed)
      → 逐条 load_watchers() 调 match()
      → 命中且冷却通过
      → 起后台线程 run_watcher_action(w, sender, text, bot)
          → watcher.build_instruction()：把「谁在哪个群说了什么」拼进指令
          → 加 SCHED_AGENT_LOCK（与定时任务共用，防 EBADF）
          → call_codeagent_with_session()
          → 结果通过 run_coroutine_threadsafe 投递回主循环
          → bot.send_group_message() 发到 notify 目标
```

**为什么用独立线程而不是 asyncio 任务**：`run_watcher_action` 内部是阻塞的 subprocess 调用，放线程池才不会卡住收消息。

## 安全约束

与定时任务一致，`action=agent` 的 prompt 里硬性约束：

1. **禁止给第三方发消息**（禁 `send_msg.py`、禁建群）
2. **注入 `INFO_REDLINE`**（防输出内部研发信息）
3. **禁止交互**（不询问、不等待确认）
4. **进程级串行**（`SCHED_AGENT_LOCK`）

另外：**群聊中仅白名单可创建**（`watcher_allowed`，缺省复用 `schedule_allowed`）；私聊任何人都能建，但结果只发给自己。

## 存储

`watchers.json`（已 gitignore）：

```json
{
  "watchers": [{
    "id": "watch_c00949692_20261102_151806_e760",
    "enabled": true,
    "group_id": "1004912721650671813",
    "from": ["李钒生"],
    "keywords": ["EA.", "已发布"],
    "keywords_any": [],
    "regex": "",
    "cooldown_sec": 300,
    "action": "agent",
    "instruction": "从群 ... 获取消息并解析出 EA 版本号…",
    "label": "EA发布后拉补丁分支记changelog",
    "timeout_sec": 1800,
    "notify": {"type": "group", "id": "1004912721650671813"},
    "created_by": "c00949692",
    "created_at": "2026-11-02 15:18:06"
  }]
}
```

`notify` 决定结果发哪：群聊创建的规则发回该群；私聊创建的只发创建者。

## 已知限制

| 限制 | 说明 |
|---|---|
| **创建后需重启才生效** | `load_watchers()` 每次触发都会重新读文件，所以其实**不用重启**——这是相对定时任务的优势 |
| **条件无 OR 组合** | 三种条件是互斥的，不支持「A 且 (B 或 C)」 |
| **消息文本截断 500 字** | 注入指令时截断，避免 prompt 过长 |
| **发送人必须给工号** | 不做姓名反查（机器上可能没有 welink-cli），创建时就会被拒并提示补工号 |
| **与群答疑抢 codeagent 锁** | 触发期间群答疑会短暂排队 |

## 排障

**规则不触发**

1. 看 bot 日志 `[监听] 命中 xxx`
2. 没有这行 → 条件没匹配上。手工验证：
   ```powershell
   python -c "import sys;sys.path.insert(0,'.');import watcher;from pathlib import Path;w=watcher.load_watchers()[0];print(watcher.match(w,'群ID','发送人工号','消息文本'))"
   ```
3. 有这行但显示「处于冷却期」→ 距离上次触发不足 `cooldown_sec`

**触发但没执行**

看日志 `[监听] xxx 执行失败` 或 `结果发送失败`。

**执行了但结果没发到群**

检查规则的 `notify.id` 是否正确、`bot._loop` 是否可用（bot 未完整启动时会失败）。

## 相关文件

| 文件 | 作用 |
|---|---|
| `watcher.py` | 规则存储、匹配、工号校验、解析、CRUD |
| `earobot.py` | `_check_watchers` / `run_watcher_action` / `handle_watch` / 确认流程 |
| `watchers.json` | 规则库（gitignore） |
| `docs/archive/scheduled-tasks.md` | 定时任务（时间维度，同为历史归档） |
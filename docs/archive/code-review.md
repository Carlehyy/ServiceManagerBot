---
phase: code_review
reviewed: 2026-11-06
depth: deep
round: 1
incremental: false
files_reviewed: 7
files_reviewed_list:
  - C:\Users\c00949692\innerArts\EAbot\agent_client.py
  - C:\Users\c00949692\innerArts\EAbot\earobot.py
  - C:\Users\c00949692\innerArts\EAbot\scheduler.py
  - C:\Users\c00949692\innerArts\EAbot\watcher.py
  - C:\Users\c00949692\innerArts\EAbot\schedule_user.py
  - C:\Users\c00949692\innerArts\EAbot\config.json
  - C:\Users\c00949692\innerArts\EAbot\requirements.txt
findings:
  critical: 5
  warning: 14
  info: 6
  total: 25
status: issues_found
---

# EA_bot SDK 迁移 对抗性代码审查（round 1 / deep）

## 审查摘要

本次审查覆盖 `agent_client.py`（新增统一调用层）、`earobot.py`（接入与状态层）、`scheduler.py`、`watcher.py`、`schedule_user.py`、`config.json`、`requirements.txt`。除静态阅读外，还做了以下取证：

- 用实际调用验证 `_judge_permission()` 的黑名单放行/误杀行为（见 CR-03、CR-04、WR-10）。
- 阅读已安装 `codeagent3-sdk==1.2615.2030` 的 `server.py`、`v2/factory.py`、`session_prompt_async.py`、事件模型，核对签名、超时、202 响应解析、事件字段（`sessionID`/`runningSubagents`）。
- 核对 CLI `--help` 确认 `--no-session-persistence` 仅对 `-p` 生效、`--sessions` 语义为续接、`--session-id` 必须 UUID。
- 核查 `tasks.json`（`faq_merge` 1800s + retries 1）与 `schedule_user.build_task()`（用户任务 `timeout_sec=600`、`retries=1`）的实际参数组合。

结论：**四条“关键设计约束”中没有一条完全成立**——

1. `accepted=True` 之后仍存在重发路径（CR-01、CR-05）；
2. 会话前缀隔离本身正确（`sdk:` / `print:` 读写一致，未发现裸键读写），但 SDK 重启后所有 `sdk:` 会话失效且“内部重建一次”实为死代码（WR-01）；
3. 无人值守权限判定可以被绕过，且 `acceptEdits` 让“受保护文件”这条防护对写文件完全失效（CR-02～CR-04）；
4. `-p` 串行约束只在 `PrintAgent` 内部成立，解析类 `-p` 调用完全绕过 gate（WR-09）。

未发现 `STATE` 裸键读写、`ConcurrencyGate` 引用计数泄漏或锁顺序死锁（`_release_ref` 与 `_acquire_chat` 配对正确，排队超时也会回退引用计数）。`_fail_all_waiters` 中的 `list(self._waiters.keys())` 在 CPython 下不会因并发 `pop` 抛 `RuntimeError`，此前的怀疑不成立，未列入发现。

---

## 严重问题（Critical）

### CR-01 服务端已受理后抛异常，`accepted` 丢失，`FallbackAgent` 会用 `-p` 重发同一条指令

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:826-856`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:1046-1050`
- 问题：`_prompt()` 在 `session_prompt_async.sync_detailed(...)` 返回后才设置 `slot["accepted"]=True`。但该 HTTP 调用可能**在服务端已接收并开始执行之后**抛异常，例如：
  - `httpx.ReadTimeout`：SDK 的 `httpx.Client` 被改为 `read=60s`（`agent_client.py:511-516`），serve 在高负载/大仓库索引时首字节可能超过 60s；
  - 连接被重置/对端关闭（尤其在 `close()` 与在途请求竞争时，见 WR-10）；
  - 202 响应体不符合 `AcceptedPromptResponse` 契约（`prompt_id/message_id/workspace_id` 缺失）时，`_parse_response` 内 `AcceptedPromptResponse.from_dict()` 直接抛 `KeyError`；
  - 202 响应 `status != "accepted"` 时 `from_dict` 抛 `ValueError`。

  这些异常从 `_prompt` 抛出，`finally` 只清 `_results/_waiters`，`SdkAgent.ask()` 也只捕获 `TimeoutError`（`agent_client.py:892-897`），于是异常继续上抛到 `FallbackAgent._retry_on_fallback()` 的 `except Exception`，被**当作“未受理”**处理并立刻调用 `-p` 后端重发同一 prompt。这与“`accepted=True` 绝不能重发”的约束直接冲突：agent 可能已经发过 WeLink 消息、提过 MR、改过文件。
- 修复建议：
  1. 在 POST 之前先把 `slot["accepted"]` 置为“可能已受理”的保守状态，或按阶段记录 `slot["phase"]="posting"`；网络类异常（超时、连接重置、解析失败）统一转成 `error="transport_uncertain"` + `accepted=True`，让 `_retry_on_fallback` 拒绝降级。
  2. 对 `session_prompt_async` 的解析异常做显式捕获（`KeyError/ValueError/httpx.HTTPError`），不要让它冒泡成“transport_error”。
  3. 更稳妥：改用 `prompt_id` 查询接口（SDK 已提供 `PromptStatusResponse`）确认是否已执行，再决定是否降级。
  4. 给 `SdkAgent.ask` 增加兜底 `except Exception`，返回 `error="transport_uncertain", accepted=True`，避免任何未知异常被降级层误判。

### CR-02 `agent_permission_mode=acceptEdits` 使 Write/Edit 不再触发权限询问，`_PROTECTED_FILES` 对写文件完全失效

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:745-757`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:254-259`、`C:\Users\c00949692\innerArts\EAbot\config.json:24`
- 问题：会话创建与每次 prompt 都显式传 `permission_mode=acceptEdits`。在该模式下编辑类工具由 CLI 自动批准，**不会产生 `permission.asked` 事件**，因此 `_judge_permission()` 里的 `if permission.lower() in ("write","edit","multiedit","notebookedit")` 分支对真实写操作形同虚设。无人值守的定时任务/监听任务可以自由改写 `config.json`、`secrets.json`、`FAQ.md`、`watchers.json`、`tasks_user.json`（甚至 bot 自身代码），这与项目自述的“业务文件只读/红线”和“危险操作拒绝”约束相矛盾。注意 `_PROTECTED_FILES` 的 Bash 分支仍然生效，因此形成“Bash 改写会被拦、Write/Edit 改写畅通无阻”的错位。
- 修复建议：
  1. 将默认权限模式改为 `default`（或 `dontAsk`），让写操作走 `permission.asked`，再由 `_judge_permission` 放行普通路径、拒绝受保护文件；仅在对已知工作目录（`SOURCE_REPO`）操作时才考虑放宽。
  2. 若必须保留 `acceptEdits`，则在 SDK 配置层用 `--disallowedTools`/settings 明确禁止对 EA_bot 目录的写操作，不能只依赖运行时事件。
  3. 增加启动自检：向 SDK 询问当前会话的 `permission_mode`，若不是预期值则降级或告警。
  4. 把 `_PROTECTED_FILES` 的判定抽成统一函数，同时覆盖 `Write/Edit/MultiEdit/NotebookEdit/Bash` 与 `metadata` 的多种键名。

### CR-03 危险命令黑名单可被常见写法绕过（实测确认）

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:168-206`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:241-251`
- 问题：用 `_judge_permission({"permission":"Bash","metadata":{"command":...}})` 实测，以下命令全部返回 `allow`：

  | 命令 | 结果 |
  |---|---|
  | `rm -rf build` / `rm -rf .` / `rm -rf ..` | allow |
  | `Remove-Item C:/x -Recurse`（无 `-Force`） | allow |
  | `del /q C:/x` | allow |
  | `Move-Item` / `Copy-Item` | allow |
  | `Stop-Process -Name x`（无 `-Force`） | allow |
  | `taskkill /im x.exe`（无 `/f`） | allow |
  | `git checkout -- .` / `git restore .` | allow |
  | `powershell -EncodedCommand ZgBvAG8A` | allow |

  根因：`rm` 规则要求 `-r` 和 `-f` 分别出现在两个被 `\s` 分隔的片段中（`rm -rf` 合并写法不匹配），且绝对目标规则只覆盖 `/`、`*`、`~`、`$home`；PowerShell 规则要求 `-Recurse` 与 `-Force` 同时出现；`git` 规则只覆盖 `reset --hard`/`clean -fd`/`push --force`/`branch -d`，不覆盖丢弃工作区改动的 `checkout -- .`、`restore`、`worktree` 等。`-EncodedCommand` 完全绕过文本匹配。
- 修复建议：
  1. 把判定从“正则黑名单”改成“**白名单 + 目标路径约束**”：Bash 只允许只读类命令/明确允许的命令前缀，删除、移动、覆盖、进程终止、git 破坏性操作一律 `reject`。
  2. 无论如何都应覆盖 `rm -rf`/`rm -fr`/`rm -r -f` 的等价写法、`Remove-Item -Recurse`（无论是否带 `-Force`）、`del|erase /q`、`Move-Item/Move/Copy-Item`、`taskkill`（任何形式）、`Stop-Process`（任何形式）、`git restore/checkout -- .`、`powershell -EncodedCommand`（直接 reject）。
  3. 对 `powershell/pwsh` 优先 `reject` 未知 `-EncodedCommand`/`-Command` 内容，或至少解码后再判定。
  4. 补单元测试把上述命令作为固定用例，避免回归。

### CR-04 未识别工具名、`metadata` 键名变体、`patterns` 字段均默认放行

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:227-262`
- 问题：`_judge_permission()` 的分支只覆盖 `bash/shell/powershell/pwsh/cmd/runcommand` 与 `write/edit/multiedit/notebookedit`，其余一律 `return "allow", f"tool:{permission}"`。实测 `permission="Execute"`（携带 `rm -rf /`）→ `allow`；`permission="shell_execute"` → `allow`。同时：
  - 命令行只读 `meta.get("command")`，而 SDK 事件模型 `EventPermissionAskedProperties` 明确包含 `patterns: list[str]`。实测 `{"patterns":["rm -rf /"],"command":""}` → `allow`。
  - 写文件只读 `meta.get("filepath") or meta.get("path")`；实测 `{"filePath": "C:/x/config.json"}` → `allow`；`NotebookEdit` 使用 `notebook_path`，实测 `state.json` → `allow`。

  这意味着未来 SDK 新增工具、MCP 工具、或用 camelCase/`patterns` 传参时，整个安全网失效。
- 修复建议：
  1. 改为**默认拒绝**：只有显式识别的工具 + 明确的只读/安全请求才 `allow`，其余 `reject` 或拒绝并记录待人工处理。
  2. 参数提取做归一化：大小写/下划线/camelCase 全部映射（`command|cmd|patterns[]`、`filepath|file_path|filePath|path|notebook_path|target`）。
  3. `patterns` 中任一元素命中危险规则即拒绝；将其视为与 `command` 等价的执行内容。
  4. 对 `is_danger` 做布尔归一化（字符串 `"false"` 不应被判为真）。

### CR-05 调度器重试会在 agent 已受理并执行后重跑同一指令（重复副作用）

- 文件：`C:\Users\c00949692\innerArts\EAbot\scheduler.py:333-350`、`C:\Users\c00949692\innerArts\EAbot\scheduler.py:362-375`、`C:\Users\c00949692\innerArts\EAbot\earobot.py:768-790`
- 问题：`schedule_user.build_task()` 给用户任务固定 `timeout_sec=600`、`retries=1`；而 `action_agent()` 内部使用常量 `SCHEDULER_AGENT_TIMEOUT=1200` 调 `ask_agent`，完全不看 `task.timeout_sec`。`_invoke()` 用 `asyncio.wait_for(asyncio.to_thread(fn), timeout=task.timeout_sec + 30)`：`to_thread` 的线程**不可取消**，630s 时抛 `TimeoutError` 只结束了 awaiting 的任务，后台线程仍在 `gate.run` 里执行同一个 prompt。随后 `_run_task` 进入重试分支，再次 `to_thread(action_agent)`，以同一个 `chat_key`（`sched:{instruction[:16]}`）排队；第一次执行结束后第二次立刻拿到 chat 锁，**把同一指令再执行一遍**——这正是“accepted 后绝不能重发”的反例，会造成重复发消息/重复提 MR/重复改文件。
- 修复建议：
  1. 让 `action_agent` 接受调度器传入的 `timeout_sec`，并保证 `内层 agent 超时 < 外层 wait_for 超时`（当前关系正好相反）。
  2. 对 `action="agent"` 的任务禁用自动 `retries`，或把重试决策移到 agent 层并带上 `accepted` 语义：已受理则不重试。
  3. 外层超时后不要启动新的执行线程，改为把任务标记为 `unknown_state` 并等待/查询原执行结果（可用 `prompt_id` 状态接口）。
  4. 报告文案不要写死 `>{task.timeout_sec}s`，应反映真实内层超时。

---

## 警告（Warning）

### WR-01 SDK 404 被归类为 `session_lost`，`http_404` 分支是死代码，“内部重建一次”的承诺不成立

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:832-836`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:903-914`、`C:\Users\c00949692\innerArts\EAbot\earobot.py:1817-1822`
- 问题：`_classify_error()` 先匹配 `"404"` 并返回 `session_lost`（`agent_client.py:152-162`），因此 `_prompt` 对 404 设置的是 `error="session_lost"`，`SdkAgent.ask` 中 `slot.get("error") == "http_404"` 的分支永远不会命中，`handle_teamwork` 里 `res.error in ("http_404", "session_lost")` 的 `http_404` 也永远不出现。注释“会话失效已由 agent_client 内部重建一次”与实现不符：实际行为是丢弃会话、返回失败，随后 `FallbackAgent` 以 `-p` 新会话重跑（上下文丢失）。serve 每次重启/会话被清理后，每个活跃 `chat_key` 的下一轮都会如此，用户体验是“突然失忆”且日志误导。
- 修复建议：区分“POST 阶段 404（确定未受理，可安全重建并重试一次）”与“运行期 session 关闭（不可重发）”，分别给出 `http_404` / `session_lost`；把重建重试实现成真正的 `attempts==1` 分支，并补一条重启恢复的集成测试。同步修改 `handle_teamwork` 的错误集合。

### WR-02 事件只按 `sessionID` 归属，缺少 `messageID/promptID` 关联，超时残留事件会污染下一轮

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:813-856`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:589-626`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:858-864`
- 问题：`_results`/`_waiters` 只用 `sid` 做键。`_prompt` 超时后 `_cancel()` 只是尽力而为（异常仅打印），`finally` 立刻 `pop` 掉槽位并释放 chat 锁。下一轮同一 `chat_key` 立刻注册新槽位，上一轮尚未终止的 `message.part.delta`、`message.updated`（`type=="result"`）、`session.idle` 都会落进新槽位：轻则答案混入上一轮正文/思考，重则收到旧 `session.idle` 提前唤醒，返回空串或半截答案且 `accepted=True` 不再降级。`event_message_part_delta_properties` 明确带 `messageID`、`partID`，POST 202 也返回 `message_id/prompt_id`，但目前完全未使用。
- 修复建议：槽位记录本次 `prompt_id`/`message_id`；`_dispatch` 对 `message.part.delta`、`message.updated`、`session.error` 按 `messageID` 过滤；`session.idle` 仅在当前轮已收到 result 或明确属于当前 `prompt_id` 时唤醒。对超时后的会话加“冷却”，在旧轮 `session.idle` 到达前不注册新槽位。

### WR-03 SSE 断流期间仍会受理新 prompt，每条消息空等满超时且无法降级

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:966-977`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:542-578`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:826-851`
- 问题：`health()` 只在启动时被调用一次（`build_agent`），运行期 `ask()` 从不检查 `_stream_alive`。SSE 重连（backoff 最长 30s，且没有任何“补发/回放”）期间提交的 prompt 会拿到 202、`accepted=True`，但事件永远到不了，最终只能等满 `timeout`（答疑 1200s、日志最多 3600s）且因 `accepted=True` 不允许降级。用户侧表现为“机器人静默超时”，且排队中的请求会逐个放大延迟。
- 修复建议：`_prompt` 在 POST 之前检查 `_stream_alive`，不可用时立即返回 `error="stream_lost", accepted=False`；SSE 重连成功后清理断流期间残留槽位；`health()` 定期巡检，连续失败时主动切换后端（带 `accepted` 保护）。

### WR-04 `_auto_permission` / `_auto_answer` 在 SSE 读线程里做同步 HTTP，造成事件处理队头阻塞

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:656-729`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:513-514`
- 问题：`permission_reply.sync_detailed()` / `question_reply.sync_detailed()` 直接在 SSE 订阅线程执行，客户端 `read=60s`。服务端慢时，整个事件流（包括其他会话的 delta/result/idle）会停摆最多 60s，进而导致其他在途请求误判超时。此外 `_pending_perms` 只在 in-flight 期间去重，服务端若在回复成功后再次推送同一 `id`，会重复回复/重复打印。
- 修复建议：把权限/提问回复投递到独立工作线程（或 `asyncio.run_coroutine_threadsafe` 到专用 loop），SSE 线程只做解析与调度；对被回复过的 `req_id` 保留短 TTL 去重集合。

### WR-05 没有否定选项时 `answers` 会回 `[""]`，服务端可能拒绝或反复询问

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:701-729`
- 问题：模型提问的选项若全为肯定式（如仅 “继续”“稍后”“查看详情”），代码找不到否定词就构造 `answers=[[ "" ]]`。`QuestionReplyRequest.answers` 类型为 `list[list[str]]`，空字符串既不是合法选项标签，也不表达“未确认”，服务端大概率报错；报错后该 question 无人应答，请求会一直挂到超时。`_auto_answer` 还没有类似权限的 `_pending` 去重。
- 修复建议：没有否定项时不要猜测：选择显式的安全选项（如“取消/跳过”之外的“否”），或直接忽略该请求并记录告警，让上层超时后终止；对 question 的 `id` 做与 permission 相同级别的 in-flight 去重，并对重复推送返回同一答复。

### WR-06 `/teamwork` 状态机存在“无法退出/重复首次 prompt”的死角

- 文件：`C:\Users\c00949692\innerArts\EAbot\earobot.py:1760-1831`、`C:\Users\c00949692\innerArts\EAbot\earobot.py:2097-2106`、`C:\Users\c00949692\innerArts\EAbot\earobot.py:2466-2485`
- 问题：
  1. 首次提问失败（`res.ok=False`）时 `_teamwork_sessions[ck]["session_id"]` 保持空串，但 `ask_agent_result` 可能已经创建了 SDK 会话；于是 `is_teamwork_active()` 通过 `AGENT.has_session()` 判为活跃，而 `handle_teamwork` 的 `is_first` 判为首次——下一条消息会把首次任务的 prompt **重新发进同一个会话**，语义重复。
  2. 退出判断要求内存里 `session_id` 非空（`earobot.py:2471`），上述情形下裸 `/teamwork` 永远退不出协作模式。
  3. `earobot.py:1807` 的 `bot._teamwork_sessions[ck]["session_id"] = ...` 未做 `ck in ...` 保护；`1821` 的 `bot._teamwork_sessions[ck]` 也未做 `bot` 判空。若用户在此期间发 `/teamwork` 退出（事件循环线程 pop 掉该键），工作线程会抛 `KeyError`，被 `_safe_handle` 转成错误消息。
- 修复建议：`is_first` 改为同时参考 `AGENT.has_session(f"teamwork:{ck}")`；`/teamwork` 退出条件改为 `AGENT.has_session()` 或内存标记；所有 `_teamwork_sessions` 访问统一走 `setdefault`/`if ck in`，并统一在 `STATE_LOCK` 或独立 `threading.Lock` 下修改。

### WR-07 `action_agent` 忽略任务自身超时，外层 +30s 兜底既不能取消线程也无法反映真实结果

- 文件：`C:\Users\c00949692\innerArts\EAbot\earobot.py:787-788`、`C:\Users\c00949692\innerArts\EAbot\scheduler.py:373-375`
- 问题：注释称 `wait_for`“只作兜底报告”，但 `action_agent` 固定 1200s，用户任务声明 600s，余量 +30s 远小于两者差（600s）。结果是：任务在 630s 被报告为 `timeout`，而 agent 仍在执行；`last_status/last_report` 与事实不符，监控/告警会误报，且掩盖了 CR-05 的重复执行。改动 `+30` 只是把误报推迟了 30s，没有修正单位/来源不一致。
- 修复建议：把 `task.timeout_sec` 透传给 `action_agent(**params)` 并作为 `ask_agent` 的超时；外层 `wait_for` 应设为 `inner_timeout + 小余量` 且显式注释依赖关系；超时报告区分“已中止”和“已超时但仍在执行”。

### WR-08 排队与执行各自拿满 `timeout`，实际最坏耗时接近 2 倍

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:121-135`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:848-851`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:375-381`
- 问题：`ConcurrencyGate.run()` 的注释声称“排队与执行共享同一个 deadline”，但 `fn()` 内部（`_prompt` 的 `ev.wait(timeout=timeout)`、`PrintAgent` 的 `runner(timeout=int(timeout))`）又使用完整 `timeout`。当前有 3 个全局 slot、多 chat 并发，排队场景真实存在；日志分析 `timeout=3600` 时最坏约 2 小时，超过 `LARGE_LOG_TIMEOUT` 预期，并进一步放大调度器/用户等待。
- 修复建议：把 gate 计算出的 `remain` 传给 `fn`（例如 `fn(deadline=deadline)`），`_prompt` 使用 `max(0, deadline - now)`；或让 `_prompt` 自己承担整个 deadline，gate 仅负责锁。

### WR-09 解析类 `-p` 调用绕过 `ConcurrencyGate`，“`-p` 必须串行”的约束只覆盖一部分

- 文件：`C:\Users\c00949692\innerArts\EAbot\earobot.py:554`、`C:\Users\c00949692\innerArts\EAbot\schedule_user.py:166`、`C:\Users\c00949692\innerArts\EAbot\watcher.py:373`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:1095-1108`
- 问题：`merge_pending_to_faq`、`parse_schedule`、`parse_watcher` 直接 `run_cmd([..., "-p", ...])`，与 `PrintAgent` 的 gate（print_slots 默认 1）以及彼此的调用完全无互斥。原 `SCHED_AGENT_LOCK` 的约束被删除后，注释“并发 codeagent 进程会 EBADF 崩溃”的风险在这三条路径上重新出现（例如用户正在创建定时任务、同时午夜 FAQ 合并触发）。这些调用还会与 SDK `serve` 子进程并存，资源竞争（内存/文件句柄）不可控。
- 修复建议：把 `-p` 执行也统一收口到一个模块级 gate（例如 `agent_client.PRINT_GATE`），或让 `parse_schedule/parse_watcher/merge_pending_to_faq` 改走 `ask_once()`（无会话、同样单轮），从根上消除“绕过统一入口”的分叉。

### WR-10 关闭阶段的竞争：`ask_once` 无 `closed` 检查，`close()` 打断在途 POST 会触发 `-p` 降级

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:874-876`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:927-964`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:979-1005`
- 问题：`ask()` 只在入口检查 `_closed`；`ask_once()` 完全不检查。`close()` 先 `_fail_all_waiters("closed")`，再 `httpx_client.close()`、`server.close()`。若某 handler 线程此时正处于 `session_prompt_async` 调用中，客户端关闭会让 POST 抛异常（见 CR-01 的同一路径），`FallbackAgent` 会在进程退出过程中再拉起一个 `-p` 子进程；同时 SSE 线程未被 join，`_stream_alive` 的收尾只依赖 `_closed` 判断，存在短暂窗口内 `_dispatch` 继续处理事件。
- 修复建议：`ask_once` 同样做 `_closed` 检查；`close()` 先置 `_closed` 并等待在途请求（有界 join），再关闭 HTTP/server；`FallbackAgent` 增加 `closed` 状态，`close()` 之后禁止降级。

### WR-11 Bash 受保护文件判定用子串匹配，误杀只读命令

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:248-251`
- 问题：实测 `cat FAQ.md`、`type config.json`、`git diff config.json` 均被 `reject`（`touches_protected_file`）。而 `answer_question` 的 prompt 明确要求“先读取 FAQ 查知识库”（`earobot.py:1002-1004`）。若模型选择用 Bash 而非 Read，会被拒并可能反复尝试/改道，增加超时风险；同时真正的绕过（Python `open()` 拼接文件名）仍然存在。
- 修复建议：区分读写意图——对 Bash 仅拒绝明显的写/删/移动重定向（`>`, `>>`, `rm`, `mv`, `Set-Content`, `Out-File`, `sed -i` 等）指向受保护文件；只读命令（`cat/type/grep/head/tail/git diff`）放行。更彻底的做法是对文件系统类操作使用沙箱/只读挂载，而非文本匹配。

### WR-12 `PrintAgent._session_for()` 在 per-chat 锁之外执行，并发下会创建两个会话并互相覆盖

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:312-340`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:370-381`
- 问题：`SdkAgent` 特意把 `_get_session()` 放进 `_once()`（chat 锁内）以避免会话分裂（`agent_client.py:883-890`），`PrintAgent` 却在 `ask()` 一开始就调用 `_session_for()`（锁外）。同一 `chat_key` 的两个并发调用（例如群答疑与调度器共用同一 chat_key、或降级后重入）可能各生成一个 UUID，后写 `self._sessions`/store 覆盖先写，先到线程仍用旧 UUID 执行 → 上下文分裂、孤儿会话残留。
- 修复建议：与 SdkAgent 对齐，把 `_session_for()` 移入 `_call()` 的 gate 临界区，或给 `_session_for` 加双重检查（锁内 re-check）。

### WR-13 `session_age` 的 `updated_at` 只在创建/重建时写入，TTL 实际是“自创建起算”

- 文件：`C:\Users\c00949692\innerArts\EAbot\earobot.py:336-345`、`C:\Users\c00949692\innerArts\EAbot\earobot.py:357-361`、`C:\Users\c00949692\innerArts\EAbot\earobot.py:1686-1690`、`C:\Users\c00949692\innerArts\EAbot\earobot.py:2552-2553`
- 问题：`StateSessionStore.set()` 只在会话首次创建时被调用，`_get_session`/`_session_for` 复用已有会话时不会刷新 `updated_at`。因此 `agent_log_session_ttl_sec=600` 的含义是“从建会话起 10 分钟后一律丢弃”，而不是“10 分钟不活跃才丢弃”。一次超过 10 分钟的大日志分析后，用户紧接着追问会被判为新分析、强制 `drop_session`，上下文丢失（虽然与迁移前的 `ts` 语义一致，但与代码注释“距上次使用/创建的秒数”和用户直觉不符）。
- 修复建议：每次成功复用会话时刷新 `updated_at`（`touch(key)`），或在 `_get_session` 成功后调用 `store.touch`；文档/注释同步改为“最近一次使用时间”。

### WR-14 启动期一次 SSE 抖动会导致整个进程永久降级为串行 `-p`，且启动可能被拉长 100s 以上

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:523-526`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:966-977`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:1123-1141`
- 问题：`_stream_ready.set()` 在 `_stream_events` 的 `finally` 中无条件执行——即使第一次连接立即失败也会置位；随后 `build_agent` 调用 `sdk.health()`，此时 `_stream_alive=False` → 判定不健康 → `sdk.close()` 并返回纯 `PrintAgent`。之后 SSE 即便能重连也没有机会恢复（进程生命周期内不再重建 SDK），于是所有请求退回“单进程串行 + 每轮起子进程”的旧模式，吞吐骤降。启动耗时方面：`_stream_ready.wait(15)` + `health()` 的 `global_health`（30s 超时）+ `create_code_agent_server(timeout=60)`，最坏可达约 105s 才进入 WS 连接，`main()` 是串行执行的。
- 修复建议：`_stream_ready` 仅在真正收到首个事件/连接建立成功时置位；启动健康检查使用更短超时（如 5s）并在失败时启动后台重试重建 SDK；`build_agent` 返回可恢复的 `FallbackAgent`（带“定期尝试恢复主后端”的能力），而不是一次性永久降级。

### WR-15 `session.error` 在缺少 `final` 字段时被当作终态，可能在服务端重试期间提前判失败

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:627-639`
- 问题：`props.get("final") is False` 只对显式 `false` 生效；SDK 模型的 `final` 是可选字段（`EventSessionErrorProperties.final: bool | Unset`）。若服务端某次重试事件的 `final` 未携带（`UNSET`/`None`），而错误文案又不含 `_TRANSIENT_HINTS` 中的关键词（如 “upstream connect error”），会被当作终态写入 `slot["error"]` 并唤醒等待者。由于此时 `accepted=True`，`FallbackAgent` 会拒绝降级，用户直接收到失败。
- 修复建议：只有 `final is True` 才视为终态；`final` 缺失时按“仍在重试”处理（配合绝对上限，避免无限等待）；补充更多瞬时错误特征（5xx、connection reset、EOF）。

---

## 信息（Info）

### IN-01 死代码/未使用结构

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:76-77`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:518-521`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:644-649`、`C:\Users\c00949692\innerArts\EAbot\earobot.py:353-355`
- 问题：`_cwd_hash()` 未被调用；`_loop`/`agent-sdk-loop` 线程创建后没有任何任务投递（`close()` 里 stop/join 属于纯开销）；`_dispatch()` 末尾 `if etype == "permission.asked"` 分支位于 598-603 提前 `return` 之后，永不执行；`StateSessionStore.kind_of()` 未被使用。
- 修复建议：删除或明确保留理由；若后续计划用 `kind_of` 做路由，补上调用点。

### IN-02 `PrintAgent` 的 `accepted` 语义永远为 False，`ca_cert`/`cwd` 参数未使用

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:299-310`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:392-398`
- 问题：`PrintAgent.ask` 从不设置 `accepted=True`。当前调用方不依赖该字段，暂时无害，但与协议注释“一旦为 True 绝不能重发”形成单边语义；若将来把 print 作为主后端或增加自动重试，将无法判断是否已执行。`ca_cert`/`cwd` 被保存但从未传给 runner（实际 cwd/CA 由 `earobot.run_cmd` 全局处理）。
- 修复建议：明确协议语义（print 后端“无法判断受理状态”，应返回 `accepted=False` 并在文档标注禁止自动重试），或让 runner 接受 `accepted` 回调；删除未使用参数或真正透传。

### IN-03 配置项声明与使用不完全对齐，SDK 依赖仅为注释且默认后端是 sdk

- 文件：`C:\Users\c00949692\innerArts\EAbot\config.json:21-25`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:1100-1103`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:1116-1119`、`C:\Users\c00949692\innerArts\EAbot\requirements.txt:13-18`
- 问题：`agent_print_slots` 被读取但未在 `config.json` 声明（依赖默认值 1）；`agent_app_id`/`agent_api_key` 从 `secrets.json` 读取但未在配置样例中体现（本机 secrets 已含这两键）；`requirements.txt` 把 `codeagent3-sdk` 写成注释，而 `config.json` 默认 `agent_backend="sdk"`——按 requirements 干净安装的新机器会因 import 失败静默回落 `-p`，运维难以发现。
- 修复建议：把可调项全部写入 `config.json`（含 `agent_print_slots`）；在 README/config 注释中说明 `secrets.json` 必填键；提供 `requirements-sdk.txt` 或在安装文档中显式增加 SDK 安装步骤，并在启动日志中显著打印当前实际后端。

### IN-04 结果消息格式依赖服务端私有约定，SDK v2 模型中无对应定义

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:615-626`、`C:\Users\c00949692\innerArts\EAbot\agent_client.py:640-642`
- 问题：`_dispatch` 依赖 `message.updated` 的 `info.type=="result"`、`info.result`、`info.stop_reason`，但已安装 SDK 的 v2 模型里 `AssistantMessage` 没有 `type=="result"`、也没有 `stop_reason` 字段；`session.idle.runningSubagents` 则有模型佐证。代码注释称“实测验证”，但该结构未进入 OpenAPI 模型，属于非契约行为，SDK/服务端升级后可能静默退化为仅靠 deltas 拼接。
- 修复建议：把事件解析集中到一个带 schema 校验的适配层，对关键事件做存在性断言并在启动时打点；在测试中固化一个真实事件样本；不依赖私有字段时回退到 `message.part.delta` + `session.idle`。

### IN-05 每条消息都会创建并删除一个 SDK 会话用于意图路由

- 文件：`C:\Users\c00949692\innerArts\EAbot\agent_client.py:927-964`、`C:\Users\c00949692\innerArts\EAbot\earobot.py:1131`
- 问题：`ask_once` 每次 `classify_intent` 都 `session_create` → `prompt_async` → `session_delete`。高频群聊下产生大量会话创建/删除开销与服务端日志噪音；`finally` 中删除会话时若请求已受理但结果未到，会删掉仍在执行的会话（虽然路由 prompt 无副作用，但属于“未知状态删除”）。
- 修复建议：为路由复用固定 `once:router` 会话（带失败重建），或改用低成本分类接口/规则+缓存；删除会话前依据 `slot.timed_out/accepted` 判断。

### IN-06 调度任务的 chat_key 由 `instruction[:16]` 生成，长度相同前缀会串会话

- 文件：`C:\Users\c00949692\innerArts\EAbot\earobot.py:787-788`
- 问题：`chat_key or f"sched:{instruction[:16]}"`——两个用户任务指令前 16 字符相同（如都从“请检查昨天的构建日志…”开头）会共享同一会话，上下文互相污染；任务被修改后 chat_key 也会变化，导致上下文断档。
- 修复建议：调度器把 `task.id` 通过 `params` 传给 `action_agent`，使用 `sched:{task.id}` 作为稳定会话键。

### IN-07 错误回执会把内部异常原文发到群

- 文件：`C:\Users\c00949692\innerArts\EAbot\earobot.py:2611-2625`
- 问题：`_safe_handle` 把 `type(e).__name__: e` 直接发回群/私聊。异常文本可能包含本机绝对路径、内部仓库名、代理地址等，与 `INFO_REDLINE` 的约束不一致（例如 `httpx.ConnectError` 会带 URL）。属于信息泄露的低烈度问题。
- 修复建议：对用户只回固定文案 + 错误码；完整堆栈仅写本地日志。

---

## 复核清单（供下一轮增量审查）

1. 修复 CR-01 后，逐一验证 4 条路径：POST 超时、POST 连接重置、202 解析异常、202 `status != accepted`，确认都不会进 `-p`。
2. 修复 CR-02 后，用一次真实无人值守任务尝试写 `config.json`，确认产生 `permission.asked` 且被 REJECT（或工具层直接拒绝）。
3. 修复 CR-03/CR-04 后，把本报告表格中的命令与 `Execute`/`filePath`/`notebook_path`/`patterns` 用例固化为单元测试。
4. 修复 CR-05 后，用 `timeout_sec=60, retries=1` 的测试任务验证：只执行一次，且状态报告与事实一致。
5. 修复 WR-01 后，重启 serve，验证每个 `chat_key` 的下一轮能自动重建会话并成功（而不是降级 `-p`）。
6. 修复 WR-02 后，构造“超时 → 新请求立即到达”的时序，确认旧轮 delta/idle 不会进入新槽位。
7. 修复 WR-14 后，人为断网 5s 再恢复，确认进程仍在 SDK 后端且能自愈。
# 定时任务 v1（后台管理 + 多收件人 + 执行记录）设计

状态：已实现（TS 主线，Python 回退版保持兼容）
范围：`apps/smbot` 的调度内核、后台 API、`/定时` 命令、执行记录与文档/测试；不含 `apps/web` 页面实现。

## 1. 背景与目标

旧版定时任务有三处硬伤：

1. 后台只能整体替换系统任务表，不能增删改单个任务，也没有校验与审计；
2. 执行结果只能按任务自带的 `receiver`/`notify_on` 发，一个任务只能通知一个人；
3. TypeScript 版在共享模式（`SMBOT_DATA_MODE=shared`）下从不加载系统 `data/tasks.json`，切到现网后午夜 FAQ 合并等系统任务不会跑。

v1 目标：

- 仅管理员在后台创建/编辑/删除任务（标题、频率预设、任务内容）；
- 任务内容中用独立一行「收件人：工号列表」声明执行成功后私聊的人；没有该行则只执行不通知；
- 每次执行保留结果全文、状态、耗时、收件人投递明细；
- 修复共享模式不加载系统 `tasks.json` 的执行缺口；
- Python 回退版可继续读同一份任务文件（忽略新字段），现网数据不被隔离开发写入。

非目标：定时任务的非管理员自助创建（仍仅 `isAdmin`）、后台页面美化、任务依赖/编排、跨机分布式调度。

## 2. 数据文件与模式

| 文件 | isolated（默认） | shared | 说明 |
|---|---|---|---|
| 系统任务表 | `data/tasks.json`（只读，不加载） | `data/tasks.json`（加载执行，后台可写） | 路径来自 `data_files.tasks_system`，经 `dataFilePath` + `assertInside` 校验；越界时装配日志告警并回退默认 `data/tasks.json` |
| 用户任务表 | `data/smbot-dev/tasks_user.json` | `data/tasks_user.json` | 由 `runtimeDataPath(baseDir, "tasks_user", mode)` 计算；TS 侧不使用 `data_files.tasks_user`（该配置只影响 Python 回退版的 `/定时` 路径） |
| 调度状态 | `data/smbot-dev/smbot_scheduler_state.json` | `data/smbot_scheduler_state.json` | 每任务最近一次执行状态；任务被删除时清理 |
| 执行记录 | `data/smbot-dev/scheduler_runs.jsonl` | `data/scheduler_runs.jsonl` | 每行一条 JSON；5000 条上限，裁剪到最近 4000 条 |

路径统一由 `apps/smbot/src/features/scheduler-paths.ts` 计算：

```ts
schedulerPaths(baseDir, mode, systemTasksFile)
// => { userTasksFile, systemTasksFile, stateFile, runsFile, loadFiles, watchFiles }
```

- isolated：`loadFiles = watchFiles = [userTasksFile]`，系统任务不加载、不热监听；
- shared：`loadFiles = watchFiles = [systemTasksFile, userTasksFile]`，启动/热加载/到点执行都能看到系统任务。

`assemble.ts` 把 `loadFiles` 交给 `TaskRunner`，同时接上 `statePath` 与 `runsPath`；`index.ts` 只在 `SMBOT_SCHEDULER === "1"` 时启动调度器（默认关闭不变）。

### 2.1 多文件合并与坏数据容忍

`loadAllTasks(files)` 按 `loadFiles` 顺序合并，后加载的显式字段覆盖先加载的：

- 只合并文件里**显式出现**的 `timezone`/`tick_sec`；用户任务表没写时不再用默认值覆盖系统表的显式值（例如系统表 `UTC` + 用户表无 `timezone` → 仍为 `UTC`）；
- 顶层 `timezone` 非法 → 日志告警并回退 `Asia/Shanghai`，**只影响时区，不影响任务加载**；`tick_sec` 非法 → 日志告警并沿用已有值；单个文件 JSON 损坏 → 跳过该文件继续加载其余文件；
- 用户任务表不存在（共享模式首次启动的常见情况）是正常路径，不告警、不中断启动；
- 单个任务 `cron` 合法但算不出下次时间（如 `0 0 30 2 *`）或时区非法 → `start`/`checkReload`/`tick`/补跑都**只跳过该任务**并记日志，其他任务照常调度；定时器回调与 `spawn` 链都有兜底 `catch`，不会产生未处理 rejection 拖垮进程。

## 3. 收件人约定

解析器是纯函数 `apps/smbot/src/features/schedule-recipients.ts`（后台 API 与 `/定时` 共用）：

```
任务内容第一行
收件人：h00914276,z00100001   ← 必须自成一整行
任务内容最后一行
```

规则：

- 行首可空白，并容忍一个 Markdown 列表符（`-`、`*`、`•`，如 `  - 收件人：h00914276`）；`收件人` 后的冒号支持全/半角；同一任务可出现多行，按出现顺序合并；
- 分隔符：`,` `，` `、` `;` `；` 或空白；允许前后空白；
- 每个工号必须是 **person 账号**（`accountKind(token) === "person"`），群 ID/非法串报错；大小写按原样保留；
- 自动去重（保留首次出现顺序），超过 50 个截断并给 warning；
- 收件人行存在但工号为空 → 报错（提示要“只执行不通知”就删掉整行）；
- 去掉收件人行后的正文为空 → 报错；
- `cleanedInstruction` 用于实际执行（收件人行不会进入 agent prompt），任务文件里仍保存原文；
- `收件人：` 出现在句子中间（如「把结果发给收件人：h00914276」）不识别，必须独立成行；正文提到「收件人」但没解析出任何收件人行时返回非阻断 warning（提示补写独立行或明确只执行不通知），任务仍可保存/预览。

返回结构：

```ts
interface RecipientParseResult {
  recipients: string[]
  cleanedInstruction: string
  warnings: string[]   // 重复去重、超过 50 截断
  errors: string[]     // 非法工号、空名单、正文为空
}
```

`Task.recipients?: string[]` 是写入任务文件的规范化名单（便于后台展示/审计），执行时以 `instruction` 现场解析结果为准，避免文件被手工改动后 `recipients` 过期。

## 4. 执行与投递语义

`TaskRunner.runTask(task, trigger)`：

1. 解析 `instruction` 得到 `recipients` 与 `cleanedInstruction`；解析错误只记日志并继续（非法项不投递），不阻断任务本身。
2. 同一任务上一轮未结束 → 直接落一条 `skipped_overlap` 记录（`attempts: 0`、`recipients: []`、`delivery_status: "none"`），不执行。
3. 执行动作（`agent`/内置动作），失败按 `retries` 退避重试，超时不重试；最终 `status` ∈ `ok | failed | timeout`。
4. 投递：
   - `status !== "ok"` → 所有收件人记 `skipped`，不发任何消息；
   - `status === "ok"` 且有收件人 → 逐个 `messenger.sendTo(结果全文, {type:"private", id})`，每个都单独 `try/catch`；成功 `sent`，返回 false 记 `failed`（`error: "发送未成功"`），抛异常记 `failed`（`error: String(e)`）；
   - 有收件人时**不再**走旧的 `receiver` 单发/管理员简报；
   - 无收件人时沿用旧行为：`notify_on`（`never`/`failure`/`always`）、`raw_notify`、群/私聊 `receiver`。
5. 无论投递结果如何，任务状态只由执行结果决定；单个收件人失败不会把任务判失败。
6. 写且只写一条执行记录（见 §5）。记录写失败只打日志，不影响任务。

`checkReload` 的状态清理规则（区分“文件/任务不存在”和“文件暂时读不到”）：

- 任务文件被删除、或某任务从文件里被移除 → 清理该文件这些任务在 `state.tasks[id]` 的残留状态，并记“清理已删除任务状态”日志（其他文件里的同名任务不受影响）；
- 文件仍存在但解析失败（坏 JSON、缺 id、cron 非法等）→ **不**清理该文件原任务的 `state.tasks[id]`，只提示“文件解析失败，保留任务状态”；文件修好后任务按原 `last_fired_at` 继续补跑/调度；
- 任务只是被 `enabled:false` 停用 → 状态保留，不清（重新启用后还能看到上次执行）；

## 5. 执行记录 `scheduler_runs.jsonl`

模块：`apps/smbot/src/features/scheduler-runs.ts`。

```ts
type RunStatus = "ok" | "failed" | "timeout" | "skipped_overlap"
type RecipientDeliveryStatus = "sent" | "failed" | "skipped"
type DeliveryStatus = "none" | "ok" | "partial" | "failed"

interface SchedulerRunRecord {
  run_id: string          // run_<base36 毫秒>_<6 位 hex>
  task_id: string
  label: string
  fired_at: string        // Asia/Shanghai 本地时间 "YYYY-MM-DD HH:mm:ss"
  finished_at: string
  duration_ms: number
  status: RunStatus
  attempts: number
  trigger: "cron" | "catchup"
  result: string          // 结果全文（失败时是错误摘要）
  recipients: { id: string; status: RecipientDeliveryStatus; error?: string }[]
  delivery_status: DeliveryStatus
}
```

- `deliveryStatusOf`：无收件人 `none`；全 `sent` `ok`；全失败 `failed`；混合 `partial`。
- 追加写：同一文件用进程内 Promise 链串行化，`mkdir -p` + `appendFile`；**不**用 `atomicWriteText`（2MB 上限且同步，会截断大结果）。
- 行数统计带缓存；超过 `MAX_RUN_RECORDS = 5000` 时写临时文件 + rename 裁剪到最近 `KEPT_RUN_RECORDS = 4000` 条。
- 读取容忍坏行/非对象（跳过），按 `run_id`/`task_id` 匹配，返回最新在前；`limit` 默认 50，夹在 1..500。
- 记录不含任何密钥；`result` 是任务输出原文，可能较大，后台展示自行截断。

## 6. 后台 API（`apps/smbot/src/admin/schedule.ts`）

统一前缀 `/api/admin/schedule`，鉴权沿用后台既有 cookie/Bearer preHandler；操作者取 `req.authUser?.username || "bearer-token"`。写操作都记 `logs/admin-audit.jsonl`（分类「定时任务」）。

| 方法与路径 | 说明 |
|---|---|
| `GET /api/admin/schedule` | 返回 `{ok, system, user, state, paths:{system,user,schedulerState,runs}, mode, schedulerEnabled, canWriteSystem, userTasksPresent}` |
| `PUT /api/admin/schedule` | 只接受 `{system}` 整体替换系统任务表；隔离模式 409；保留 `timezone`/`tick_sec`/未知顶层字段，缺省才补默认；`timezone` 必须是合法 IANA 名、`tick_sec` 必须是 5..3600 的整数，否则 400 且不改文件；读-改-写在同文件锁内串行（并发 PUT 不丢未知字段）；`{user}` 明确 400 并提示改用 `/tasks` |
| `POST /api/admin/schedule/tasks` | 新建用户任务；可传 `id`（`[A-Za-z0-9_-]{1,80}`），不传则生成 `web_<base36>_<6hex>`；与系统任务/已有用户任务冲突 409 |
| `PATCH /api/admin/schedule/tasks/:id` | 部分更新；body 里 `id` 不一致 400；系统任务只读 409；不存在 404；改 `instruction` 时重算 `recipients` 并返回解析 warning；**不改** `notify_on`（有收件人时执行阶段本就不看它，无收件人时保留原行为，避免编辑指令意外改变通知对象） |
| `DELETE /api/admin/schedule/tasks/:id` | 删除用户任务；系统任务 409；不存在 404；成功 `{ok:true, deleted:id}` |
| `POST /api/admin/schedule/preview` | `{cron?, instruction?}` → `{ok,nextRuns(3),recipients,cleanedInstruction,warnings,errors}`；cron 非法/为空 400；收件人问题以 `errors[]` 返回 200 |
| `GET /api/admin/schedule/runs?taskId=&limit=` | 读取执行记录（最新在前）；`limit` 非 1..500 整数 400 |

### 6.1 校验规则

- `label`：非空，≤ 80 字符；
- `cron`：`isValidCron`（croner）语法校验；后台新建/编辑用户任务还会试算 `nextRunAfter`（时区取任务表顶层 `timezone`，默认 `Asia/Shanghai`），算不出下次执行时间则 400。PUT 系统任务表只校验语法，算不出下次执行的任务由运行时 `safeNextRunAfter` 兜底：记日志并跳过该任务，不影响其他任务；
- `timezone`（仅 PUT 系统任务表）：合法 IANA 时区名（`Intl.DateTimeFormat` 校验）；`tick_sec`：5..3600 的整数；
- `instruction`：非空，≤ 20000 字符；去掉收件人行后正文非空；收件人错误直接 400；
- `enabled`：布尔；
- `timeout_sec`：整数 60..3600；`retries`：整数 0..3；
- `catchup` / `catchup_window_sec`：后台 `/tasks` 接口不收这两个入参（新建固定 `catchup:true`、窗口 3600s）；配置文件里由 `loadTaskFile` 做 `Number()` 转换后使用，不做范围校验；
- `id`：自定义时匹配 `^[A-Za-z0-9_-]{1,80}$`。

错误响应统一 `{ok:false, error:string, fields?:[{field,message}]}`（`fail()` 辅助）；被拒绝的写也会落审计。

### 6.2 并发与原子性

- 每个数据文件一把进程内 Promise 锁（`withFileLock`），同文件读-改-写串行，避免并发 PATCH/POST/PUT 丢更新；PUT 系统任务表的校验是纯函数、在锁外完成，读-改-写与审计在锁内，路由返回锁的 Promise（不会提前响应）；
- 写入先写同目录临时文件再 `rename`，保证崩溃时文件不会半截；
- 系统任务表合并基于“当前文件内容 + 输入字段”，不会因只提交 `tasks` 清掉 `note`/`timezone`/`tick_sec`；
- 隔离模式写系统任务表在落盘前拒绝（409），并记录拒绝审计；
- `assemble.ts` 对 `data_files.tasks_system` 做边界与类型校验：相对/绝对路径越界、或值不是非空字符串（数字/对象等）时记告警并回退默认 `data/tasks.json`，不读写基目录外文件，也不阻塞启动；后台 `GET /schedule` 读取同一配置时同样按缺省路径处理，不因坏配置 500。

## 7. 默认值

新建用户任务缺省：

```json
{
  "enabled": true,
  "action": "agent",
  "send_via": "bot",
  "receiver": { "type": "private", "id": "<操作者>" },
  "notify_on": "never",
  "raw_notify": false,
  "catchup": true,
  "catchup_window_sec": 3600,
  "timeout_sec": 600,
  "retries": 1,
  "params": {},
  "chat_key": "",
  "created_by": "<操作者>",
  "creator_role": "admin"
}
```

`notify_on`：后台新建任务固定写 `never`（有收件人时执行成功后私聊全部收件人；无收件人时只执行不通知）；`/定时` 聊天创建时按有无收件人行推导：有收件人 → `never`，无收件人 → `always`（沿用旧“发创建人”行为）。`created_at` 写 Asia/Shanghai 本地时间字符串。

## 8. `/定时` 命令对齐

`apps/smbot/src/features/schedule-user.ts` 与后台共用解析器与校验规则：

- 预览：有收件人显示「执行成功后私聊 a、b（共 N 人）」，否则显示「私聊你 / 本群」；附加 `⚠️` 警告与 `❌` 错误，并展示去掉收件人行后的指令；
- 有收件人错误时拒绝进入待确认，提示示例 `「收件人：h00914276,z00100001」`；
- 创建时写入规范化 `recipients` 与 `notify_on`；
- 详情展示收件人名单；
- 权限保持：仅 `isAdmin`；`schedule_allowed` 为兼容旧名单，不再单独授权。

## 9. 与 Python 回退版的兼容

- Python 读同一份 `tasks_user.json`/`tasks.json`：新增的 `recipients` 字段被忽略（仍按 `receiver` + `notify_on` 发），不会报错；
- Python 不写 `scheduler_runs.jsonl`，回退后 TS 再启动时该文件照常追加；
- TS 隔离模式绝不写现网 `data/`（系统表只读且不加载；用户/状态/记录都在 `data/smbot-dev/`）；
- 切换生产由 runbook 控制：先停 Python，再带 `SMBOT_ALLOW_PROD_PORTS=1`/`SMBOT_DATA_MODE=shared`/`SMBOT_SCHEDULER=1` 启动 TS。

## 10. 测试与自测

自动化：

- `apps/smbot/tests/schedule-recipients.test.ts`：分隔符/多行合并/去重/超过 50/非法工号/整行删除/句中不识别/缩进与 Markdown 列表符/正文提及只告警；
- `apps/smbot/tests/scheduler-runs.test.ts`：并发追加串行、坏行容忍、过滤/limit、5000→4000 裁剪、`deliveryStatusOf`；
- `apps/smbot/tests/scheduler-paths.test.ts`：isolated/shared 的加载与监听文件集合；
- `apps/smbot/tests/admin-schedule.test.ts`：GET 字段、POST 默认值/校验/冲突、PATCH/DELETE 与系统任务只读、PUT 合并保留未知字段、PUT 非法时区/心跳 400 且不改文件、并发 PUT 串行不丢字段、隔离模式 409、preview、runs、审计、401；
- `apps/smbot/tests/parity-features.test.ts`：收件人逐个私聊、单收件人失败不改任务状态、失败不投递、`skipped_overlap` 记录、多文件 meta 合并优先级、坏时区/缺用户任务表/算不出下次时间的任务不拖垮调度器；
- `apps/smbot/tests/assemble.test.ts`：`data_files.tasks_system` 相对/绝对越界时回退默认且不加载基目录外文件，基目录内自定义路径照旧生效；
- `apps/smbot/tests/parity-e2e.test.ts`：`/定时` 创建带收件人任务 → 调度执行 → 私聊收件人 + 执行记录。

手工冒烟（隔离，绝不碰现网 `data/`）：

```powershell
$env:SMBOT_BASE_DIR = Join-Path $env:TEMP ("smbot-smoke-" + [guid]::NewGuid())
$env:SMBOT_DATA_MODE = "isolated"
$env:SMBOT_SCHEDULER = "1"
$env:SMBOT_CONNECT_GATEWAY = "0"
$env:SMBOT_CALLBACK_PORT = "43181"
$env:SMBOT_ADMIN_PORT = "43182"
$env:SMBOT_UI_PORT = "33111"
npm.cmd start
# 另开窗口用 smbot_admin.token 调 API：
#   POST /api/admin/schedule/tasks  {label,cron,instruction:"...\n收件人：h00914276"}
#   POST /api/admin/schedule/preview 验证 nextRuns/recipients
#   到点后看 $env:SMBOT_BASE_DIR\data\smbot-dev\scheduler_runs.jsonl 与 smbot-outbox.jsonl
```

也可用 `TaskRunner` 直接跑单测级冒烟（见 `parity-features.test.ts`），不需要起网关。

## 11. 已知限制

- `runs` 只保留最近 5000 条，历史分析靠备份文件；
- 收件人上限 50，超长结果按消息分片发送，不保证跨分片的原子性；
- 时区取（合并后的）任务表顶层 `timezone`，默认 `Asia/Shanghai`，非法值告警后回退；暂不支持按任务覆盖；后台只校验 IANA 名，不校验该时区与现网/Python 是否一致；
- 后台页面由 `apps/web` 另行实现，本设计的 API 已按页面需要提供 `preview` 与 `runs`；
- Python 回退版不认 `recipients`，回退期间行为回到“单收件人”。

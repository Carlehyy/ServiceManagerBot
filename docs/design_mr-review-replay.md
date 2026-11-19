# MR 检视存量消息补触发设计方案（二十章）

- 版本：v1.0（待评审）
- 日期：2026-11-19
- 前置：十六章（行为模块）、十八章（重新检视）、十九章（进度汇总）
- 背景：2026-11-19 实盘——邓运发 10:06 引用 bot 检视消息说「处理完成了」，因当时意图词缺口走了答疑；事后只能由我临时写外部脚本（`-p` + 手工补产出）补处理。bot 无"存量消息补触发"能力。

---

## 一、需求与业务闭环

### 1.1 问题

| 现状 | 后果 |
|---|---|
| 消息处理纯事件驱动（WS 推送 → `handle_message`），进程内无历史消息重放入口 | 消息一旦被误判（答疑/忽略），只能让用户重发，体验差 |
| 意图词缺口/重启丢消息等场景会漏处理 | 作者修复后说"处理完成了"可能没人理 |

### 1.2 业务闭环推演

```
定位（msgId / 发送者 / 引用） → 判定语义（首检 or 重检） → 复用检视链路 → 产出（Note/Discussion/通知/表情） → 幂等记录
```

| 环节 | 数据来源 | 状态 |
|---|---|---|
| 定位 | `records/chat.jsonl`（msgId/ts/sender/content/quoted/chatKey）+ `state.json`（mr_reviews） | ✅ 已实测 |
| 语义判定 | state 有无该 MR 的 done 记录 → 首检 or 重检 | ✅ 逻辑同十八章 |
| 触发 | 复用 `_handle_mr_link`（链接/引用/发送者三种定位）+ `_run_mr_review` | ✅ 已存在 |
| 产出 | 复用 `_execute_mr_output`（Note/Discussion/通知）+ 表情/概要 | ✅ 已存在 |
| 幂等 | 新增 `state.mr_replay.done_msg_ids`（最近 100 条） | 🆕 |

**无阻断级缺失**。

---

## 二、方案概述

### 2.1 双入口

| 入口 | 形态 | 适用场景 |
|---|---|---|
| **A. 管理员命令** | `@bot 补检 <msgId>` / `@bot 重检 <发送者>` / **`@bot 补检`（引用一条消息）** | 已知漏处理，人工补 |
| **B. 启动补偿扫描** | bot 启动后自动扫描最近 N 分钟内"疑似漏处理"的消息 | 重启丢消息等场景自动兜底（默认关闭） |

### 2.2 与十八章的关系

十八章的重检入口要求"**当前消息**含意图词"；本章是"**历史消息**补触发"——定位后**复用**十八章的 recheck 流程（历史结论注入、Note 🔄#N 标注），不重复实现。

---

## 三、实现逻辑设计

### 3.1 管理员命令（入口 A）

#### 3.1.1 命令形态

| 命令 | 参数 | 行为 |
|---|---|---|
| `补检 <msgId>` | 纯数字（如 `89752700028590367`） | 从 chat.jsonl 精确找该消息 → 按其 content/quoted 定位 MR → 首检（无记录）或重检（已有记录） |
| `重检 <发送者>` | 工号（如 `d30049018`）或 `我` | 按发送者找未闭环 MR（复用 `find_open_review_targets`）：唯一→重检；多个→列清单请指明；无→提示 |
| `补检`（**引用一条消息**） | 无参数 | 引用消息的 content/quoted 定位 MR（**最实用**——客户端看不到 msgId，引用即可） |

> **说明**：WeLink 客户端不显示 msgId，`补检 <msgId>` 主要供管理员从日志/记录中查到后操作；日常用"引用 + 补检"。

#### 3.1.2 处理流程

```
@bot 消息 → 匹配补检/重检命令正则
  ├─ 权限校验（按群白名单 mr_progress_allowed_by_group，与十九章一致）
  ├─ 定位：
  │    msgId 模式   → chat.jsonl 查 msgId（同群、非 bot 消息）
  │    发送者模式   → state 过滤 trigger_by=发送者 且未闭环
  │    引用模式     → quoted_content 提取链接
  ├─ 语义判定：state 有该 MR done 记录 → 重检（force）；否则 → 首检
  ├─ 复用 _handle_mr_link 的检视启动（含并发/同 repo 互斥/去重窗口豁免）
  └─ 群内引用回复确认（"已受理补检：<mr>，结果稍后推送"）
```

#### 3.1.3 异常处理

| 场景 | 处理 |
|---|---|
| msgId 不存在 / 非本群 / bot 自身消息 | 回复「未找到该消息（需本群、非 bot 消息）」 |
| 消息里无 MR 链接也无引用链接 | 回复「该消息未包含 MR 链接，无法定位」 |
| 发送者无未闭环 MR | 回复「未找到 <工号> 触发过、结论为叉的 MR」 |
| 多个未闭环 MR | 列清单（≤5）请指明 |
| 进行中 / 同 repo 忙 / 并发满 | 沿用现有提示文案 |
| 该 msgId 已补检过 | 幂等：回复「该消息已补检过（<mr>）」 |

### 3.2 启动补偿扫描（入口 B）

#### 3.2.1 触发与范围

| 项 | 设计 |
|---|---|
| 触发时机 | bot 启动且 WS 认证成功后，延迟 30 秒执行一次（等待状态就绪） |
| 扫描范围 | 最近 `mr_replay_scan_minutes`（默认 30）分钟内的 chat.jsonl 记录 |
| 群范围 | 仅 `mr_review` 行为模式的群 |
| 消息筛选 | ① 非 bot 自身 ② 含 MR 链接**或** quoted 含链接 ③ 含重检意图词 ④ **该 msgId 未在幂等记录中** ⑤ 该 MR 在 state 中**无 done 记录**或**结论为叉且消息时间晚于 last_finished_ts** |
| 默认开关 | `mr_replay_on_startup`：**默认 `false`**（关闭）——误触发会写 MR 评论（外部可见），先人工验证再开 |

#### 3.2.2 防误触发（关键）

| 措施 | 说明 |
|---|---|
| **必须含链接**（正文或引用） | 纯"改好了"无链接不自动补（避免闲聊误触发）；无链接的漏处理走入口 A |
| 必须含意图词 | 复用 `RECHECK_INTENT_RE` |
| 幂等 | `done_msg_ids` 记录已补 msgId（最近 100 条，超出淘汰） |
| 单次上限 | 一次最多补 3 条（防启动时批量检视打满并发） |
| 群内提示 | 每条补检发一条引用回复：「检测到未处理的检视请求，已自动补检：<mr>」——用户可感知，非静默 |

#### 3.2.3 时序

```
启动 → WS 认证成功 → sleep 30s
  → 读 chat.jsonl 最近 N 分钟
  → 筛选（见 3.2.1）
  → 逐条：判重 → 触发检视（最多 3 条）→ 记录 done_msg_ids → 群内提示
```

### 3.3 关键实现点

| 编号 | 项 | 说明 |
|---|---|---|
| K1 | 命令正则 | `补检|补跑|重跑检视`（+ 可选 msgId/账号参数，线性正则防 ReDoS）；在十九章进度分支**之后**、答疑之前拦截 |
| K2 | 权限 | 复用 `mr_progress_allowed_by_group`（按群白名单，未配置回退 `mr_progress_allowed`）——管理员命令不开放给普通群友 |
| K3 | 定位纯函数 | `find_chat_msg(records_path, group_id, msg_id)` → dict/None；`find_msgs_by_sender(...)` 复用 state |
| K4 | 语义判定 | `state.mr_reviews[key].status == "done"` → 重检（force=True）；否则首检 |
| K5 | 幂等 | `state.mr_replay.done_msg_ids`（list，上限 100）；补检前检查 |
| K6 | 启动扫描 | 独立异步任务（不阻塞消息泵）；`mr_replay_on_startup=false` 时跳过 |
| K7 | 配置 | `mr_replay_on_startup`（bool，默认 false）、`mr_replay_scan_minutes`（int，默认 30）、`mr_replay_max_per_scan`（int，默认 3）——均 L1 热加载 |
| K8 | 日志 | `[补检] 命令 来源=msgId|sender|quote 定位=<mr> 语义=首检|重检`；`[补检] 启动扫描 命中=N 补检=M` |

### 3.4 时序图（管理员命令 · 引用模式）

```
群友引用 bot 检视消息 @bot 说"补检"
  → 权限校验（白名单）
  → quoted 提取 MR 链接
  → state 判定：有 done 记录 → 重检（force）
  → 群内引用回复"已受理补检：<mr>"
  → _run_mr_review（recheck prompt + 历史结论注入）
  → 产出：Note 🔄#N + Discussion + 通知 + 结论表情/概要
  → state: recheck_seq++ / done_msg_ids 记录
```

---

## 四、影响分析

| 项 | 影响 |
|---|---|
| 现有功能 | 命令拦截位置在进度分支之后、答疑之前——不影响进度查询/正常答疑；命令词（补检/补跑）与现有意图词（重检/再检）不冲突（"补检"不在 RECHECK_INTENT_RE 中，需新增到命令正则，**不**加入免 @ 意图词，避免误触发） |
| 数据 | state 新增 `mr_replay` 节点（向后兼容）；chat.jsonl 结构不变 |
| 配置 | 新增 3 个 L1 字段（schema + dataclass + example） |
| 外部副作用 | 补检会写 MR 评论/通知——因此启动扫描默认关闭、单次上限 3、必须有链接 |
| 回滚 | 配置置 false/命令词从正则移除即可；代码 revert |

---

## 五、监控与日志

| 事件 | 日志 |
|---|---|
| 命令受理 | `[补检] 命令 来源=<msgId|sender|quote> 定位=<repo#id> 语义=<首检|重检> sender=<账号>` |
| 命令拒绝 | `[补检] 拒绝(无权限/未找到/无链接): sender=... 原因=...` |
| 启动扫描 | `[补检] 启动扫描 范围=<N分钟> 扫描=<K条> 命中=<M> 补检=<X> 跳过=<原因分布>` |
| 幂等命中 | `[补检] 跳过(已补检): msgId=...` |

---

## 六、评审要点（已定案 2026-11-19，按推荐项）

| # | 要点 | 选项 | 定案 |
|---|---|---|---|
| 1 | 权限范围 | A 复用按群白名单（mr_progress_allowed_by_group）／B 仅 admin_acct | **A**（与进度查询一致，群主也能补） |
| 2 | 命令形态 | A 三种全做（msgId/发送者/引用）／B 只做"引用 + 补检"（客户端看不到 msgId） | **A**（msgId 供管理员从日志操作，成本低） |
| 3 | 启动补偿默认开关 | A 默认关闭／B 默认开启 | **A**（会写外部评论，先人工验证） |
| 4 | 启动扫描 N 默认值 | 15 / 30 / 60 分钟 | **30** |
| 5 | 启动扫描筛选条件 | A 含链接 + 意图词／B 仅 @bot + 意图词（不论链接） | **A**（防误触发） |
| 6 | 补检群内提示 | A 引用回复确认（"已受理/已自动补检"）／B 静默 | **A** |

> 状态：**已实施并验证**（2026-11-19）。

## 八、实施结果（2026-11-19）

| 项 | 实现 |
|---|---|
| 命令词 | `补检|补跑|补跑检视`（**不用"重检"**——它是十八章免 @ 意图词，会在链接分支先被消费）；拦截位置在链接分支**之前** |
| 权限 | 复用 `_mr_progress_allowed(group_id)`（按群白名单，回退全局）；非管理员回拒绝提示 |
| 三模式 | ① `补检 <msgId>`（纯数字 → `find_chat_msg` 定位，从 content 或 quoted 取链接）② `补检 <工号>`（`valid_account` → `find_open_review_targets`，唯一/多个/无三态）③ `补检` + 引用（quoted 取链接）；参数先去 @ 残留 |
| 语义判定 | state 该 MR `status=="done"` → `force_recheck=True`（重检）；否则首检 |
| 回执 | `mr_replay_ack` 模板（已受理补检：<url>（首次检视/重新检视））；不额外回「收到」表情（send_emoji=False，命令本身有明确回执） |
| 启动扫描 | `_replay_scan_on_startup`：WS 认证成功后按配置开关启动；延迟 30s；窗口 `mr_replay_scan_minutes`；单次上限 `mr_replay_max_per_scan`；筛选=非 bot + 含链接（正文/引用）+ 重检意图词 + 该 MR 无 done 记录或结论为叉；幂等 `state.mr_replay.done_msg_ids`（上限 100）；每条群内 `mr_replay_scan_ack` 提示 |
| 纯函数 | `REPLAY_CMD_RE`、`find_chat_msg`、`scan_chat_replay_candidates`（单测覆盖群过滤/bot 排除/意图词/闭环排除/时间窗） |
| 配置 | `mr_replay_on_startup`(false)、`mr_replay_scan_minutes`(30)、`mr_replay_max_per_scan`(3)——L1 热加载 |
| 测试 | 2 组单测；命令路径模拟 8 用例（权限拒绝/msgId 不存在/工号无目标/多目标/无参数/引用定位/msgId 定位全部符合预期）；全量 275 绿 |

**说明**：`重检 <发送者>` 能力由 `补检 <工号>` 覆盖（"重检"一词保留给十八章的免 @ 意图词动线）。

---

## 七、实施步骤（评审通过后）

1. behavior.py：`find_chat_msg` 纯函数 + 命令正则 `REPLAY_CMD_RE` + 单测
2. earobot.py：`_handle_mr_replay_cmd`（三模式定位 + 权限 + 语义判定 + 复用 `_handle_mr_link`）
3. earobot.py：`_replay_scan_on_startup` 异步任务（配置开关 + 筛选 + 幂等 + 上限）
4. config：3 个 L1 字段（schema/dataclass/example）+ 模板（`mr_replay_ack`）
5. 测试：纯函数单测 + 命令路径（mock 发送）+ 启动扫描（临时 chat.jsonl）
6. 文档：configuration.md 补 3 字段；设计文档回写实施结果

预估工作量：1.5 人天。
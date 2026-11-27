# MR 检视排队机制设计方案（二十三章）

- 版本：v1.0（待评审）
- 日期：2026-11-19
- 前置：十六章（行为模块）、十七章（并发 3 + 同 repo 互斥）、十八章（重检）
- 背景（实盘）：MR 173 重检请求到达时，同仓库的 171 正在检视 → **被直接拒绝**（"该仓库已有 MR 检视进行中，请稍后重贴"）。作者/管理员需手动重贴，体验差且易遗漏。

---

## 一、需求与业务闭环

### 1.1 现状

| 场景 | 当前行为 | 问题 |
|---|---|---|
| 同 repo 已有检视在跑 | 拒绝 + 提示重贴 | 作者需人工重试，易遗漏（173 至今未检视） |
| 全局并发已满（3） | 拒绝 + 提示重贴 | 同上 |
| 重启 | 无队列（本就拒绝） | — |

### 1.2 目标

| 场景 | 期望 |
|---|---|
| 同 repo 忙 | **入队等待**，前一个完成后自动启动 |
| 并发满 | **入队等待**，有空位自动启动 |
| 入队 | 群内提示「已排队（第 N 位），前面还有 M 个」 |
| 队列满 / 超时 | 明确提示（拒绝/过期丢弃） |
| 重启 | **恢复队列**并继续调度（TTL 内） |

### 1.3 业务闭环

```
触发（链接/重检/补检）→ 判定（可立即执行？）
  ├─ 是 → 启动（现有逻辑）
  └─ 否 → 入队（去重/上限/TTL 校验）→ 群内提示位置
调度器（任务结束时触发 drain）→ 选取可执行项（并发有空位 + 同 repo 空闲 + 未过期）→ 启动 → 回执
```

**无阻断级缺失**。

---

## 二、方案概述

### 2.1 队列模型

- **单一 FIFO 队列**（内存 `self._mr_queue` + `state["mr_queue"]` 持久化）
- 调度约束：`running < mr_review_max_concurrent` **且** 该 repo 无 pending/running
- 出队顺序：FIFO（同 repo 的后续项被跳过，直到该 repo 空闲）

### 2.2 与现有机制的关系

| 机制 | 关系 |
|---|---|
| 同 repo 互斥（K6） | 保留——从"拒绝"改为"入队" |
| 全局并发（3） | 保留——从"拒绝"改为"入队" |
| 24h 去重窗口 | 保留——窗口内且无重检意图 → 仍静默跳过（不入队） |
| 进行中（同 MR） | 保留——同 MR 已在跑/在队列 → 提示"已在队列中（第 N 位）"，不重复入队 |

---

## 三、实现逻辑设计

### 3.1 队列项结构

```python
{
  "key": "repo#mrId", "repo": ..., "mr_id": ..., "mr_url": ...,
  "sender": ..., "group_id": ..., "msg_id": ..., "text": ...,
  "force_recheck": bool,
  "enqueued_ts": float,      # 入队时间（TTL 判定）
  "notified": bool,          # 入队提示是否已发
}
```

### 3.2 入队（`_start_mr_review` 改造）

原「同 repo 忙 / 并发满」分支 → 改为：

```
if 同repo忙 or 并发满:
    if 同 key 已在队列 → 回复"已在队列中（第 N 位）"；return consumed
    if len(queue) >= mr_queue_max → 回复"队列已满（N），请稍后重试"；return
    queue.append(item)
    持久化 state["mr_queue"]
    回复"已排队（第 N 位，前面还有 M 个），完成后自动检视"
    print [MR队列] 入队 key 位置=N 原因=同repo|并发满
    return consumed
```

### 3.3 调度（`_drain_mr_queue`）

触发点：
1. `_run_mr_review` 结束（finally 之后）
2. 入队后（立即尝试，可能并发有空位）

逻辑：

```
while True:
    running = count(pending/running)
    if running >= max_conc: break
    pick = 第一个满足「repo 无 pending/running 且 未过期」的队列项
    if not pick: break
    remove from queue; 持久化
    重建 MRReviewTask（字段同现有）
    启动 asyncio.create_task(_run_mr_review(task))
    print [MR队列] 出队启动 key 等待=Xs
```

### 3.4 TTL 与清理

| 项 | 设计 |
|---|---|
| TTL | `mr_queue_ttl_sec`（默认 1800s=30 分钟）——入队超时 → 移除 + 群内提示「排队超时未执行（前面任务耗时过长），请重贴链接」 |
| 清理时机 | 每次 drain 前；入队前 |
| 队列上限 | `mr_queue_max`（默认 10）——满则拒绝 |
| 重启恢复 | 启动时加载 `state["mr_queue"]`，过滤过期项，延迟 10s 后 drain（等 WS 就绪） |

### 3.5 群内反馈

| 时机 | 文案（模板，L2 热加载） |
|---|---|
| 入队 | `⏳ 已排队（第 {{pos}} 位，前面还有 {{ahead}} 个），完成后自动检视：{{mr_url}}` |
| 已在队列 | `⏳ 该 MR 已在队列中（第 {{pos}} 位），无需重复提交。` |
| 队列满 | `⚠️ 检视队列已满（{{max}} 个），请稍后重试：{{mr_url}}` |
| 排队超时 | `⌛ 排队超时（{{minutes}} 分钟未执行），请重贴链接：{{mr_url}}` |
| 出队执行 | 回「收到」表情（对原消息）+ 正常检视流程（完成时概要引用原消息） |

### 3.6 异常与安全

| 场景 | 处理 |
|---|---|
| 出队时 MR 已被合入/关闭 | 正常检视（现有 merged 降级逻辑）；或预检 state=merged → 跳过 + 提示 |
| 出队时同 MR 已有 done 记录（期间被其他途径处理） | 跳过 + 日志（避免重复评论） |
| 队列项引用的 msgId 已失效（WeLink 缓存过期） | 引用回复自动退化为普通消息（现有 send_reply_with_quote 行为） |
| 重启后 WS 未就绪 | drain 延迟 10s；失败重试 1 次 |
| state 文件损坏 | 队列清空（日志 WARN），不影响检视主流程 |
| 队列持久化失败 | 内存队列仍生效（重启后丢失，可接受） |

### 3.7 时序图

```
A(171) 运行中
B(173) 触发 → 同 repo 忙 → 入队[0] → 群内"已排队（第 1 位）"
A 完成 → _drain_mr_queue → 173 出队 → 启动 → 完成 → 群内概要（引用 B 的原消息）
```

---

## 四、影响分析

| 项 | 影响 |
|---|---|
| 现有功能 | 同 repo/并发满从"拒绝"变"排队"——原提示文案被新文案替代；其余（去重窗口、进行中、补检、重检）不变 |
| 数据 | state 新增 `mr_queue`（list，向后兼容） |
| 配置 | 新增 `mr_queue_max`(10)、`mr_queue_ttl_sec`(1800)（L1 热加载） |
| 性能 | drain 为 O(队列长度)，队列 ≤10——可忽略 |
| 外部副作用 | 排队项最终会执行检视（写 MR 评论）——与用户明确提交的请求一致 |
| 回滚 | 配置 `mr_queue_enabled=false` → 恢复"直接拒绝"行为 |

---

## 五、监控与日志

| 事件 | 日志 |
|---|---|
| 入队 | `[MR队列] 入队 key=<k> 位置=<N> 原因=<同repo|并发满>` |
| 已在队列 | `[MR队列] 重复入队忽略 key=<k> 位置=<N>` |
| 出队启动 | `[MR队列] 出队启动 key=<k> 等待=<Xs> 队列剩余=<N>` |
| 超时丢弃 | `[MR队列] 排队超时丢弃 key=<k> 等待=<Xs>` |
| 队列满 | `[MR队列] 拒绝(队列满) key=<k>` |
| 重启恢复 | `[MR队列] 恢复队列 条数=<N> 过滤过期=<M>` |

---

## 六、评审要点（待拍板）

| # | 要点 | 选项 | 推荐 |
|---|---|---|---|
| 1 | 排队范围 | A 同 repo + 全局并发满都排队／B 仅同 repo 排队（并发满仍拒绝） | **A**（两种等待本质相同） |
| 2 | 队列上限 | 5 / 10 / 20 | **10** |
| 3 | 排队 TTL | 15 / 30 / 60 分钟 | **30** |
| 4 | 重启恢复 | A 恢复队列（TTL 内继续调度）／B 重启丢弃 | **A**（避免漏检视） |
| 5 | 同 MR 重复入队 | A 提示"已在队列中（第 N 位）"／B 静默忽略 | **A** |
| 6 | 出队执行时是否回「收到」表情 | A 回（对原消息，可感知开始执行）／B 不回 | **A** |
| 7 | 排队超时文案 | A 群内提示（请重贴）／B 静默丢弃 | **A** |
| 8 | 默认开关 | A 默认开启（`mr_queue_enabled=true`）／B 默认关闭 | **A** |

---

## 七、实施步骤（评审通过后）

1. `earobot`：`_mr_queue` 初始化 + `_enqueue_mr` + `_drain_mr_queue` + TTL 清理
2. `_start_mr_review`：同 repo/并发满分支改入队；幂等/上限判定
3. `_run_mr_review`：结束处调用 `_drain_mr_queue`
4. 启动恢复：state 加载 + 延迟 drain
5. 模板：`mr_queue_ack` / `mr_queue_dup` / `mr_queue_full` / `mr_queue_expired`
6. 配置：`mr_queue_enabled` / `mr_queue_max` / `mr_queue_ttl_sec` + schema/dataclass/example
7. 测试：入队/去重/上限/TTL/调度（mock `_run_mr_review`）单测；重启恢复模拟
8. 文档：configuration.md + 设计文档回写实施结果

预估工作量：1.5 人天。

---

## 八、评审定案（2026-11-19）

| # | 要点 | 定案 |
|---|---|---|
| 1 | 排队范围 | **A**：同 repo + 全局并发满都排队 |
| 2 | 队列上限 | **10** |
| 3 | 排队 TTL | **30 分钟** |
| 4 | 重启恢复 | **A**：恢复队列（TTL 内继续调度） |
| 5 | 同 MR 重复入队 | **A**：提示"已在队列中（第 N 位）" |
| 6 | 出队执行时回「收到」表情 | **A**：回 |
| 7 | 排队超时文案 | **A**：群内提示（请重贴） |
| 8 | 默认开关 | **A**：默认开启 |

### 8.1 新增需求（同批评审）：队列状态查询

管理员 @bot 询问"队列 / 排队 / 检视中"时，列出**全部检视中 + 排队中**的 MR 清单：

| 项 | 设计 |
|---|---|
| 触发 | 消息命中 `QUEUE_QUERY_RE`（`队列|排队|待检|检视中|正在检视|进行中.*MR`）——在进度查询判定**之前**（避免"进行中"被进度问法误吞） |
| 权限 | 同进度查询（按群白名单 `mr_progress_allowed_by_group`，回退全局） |
| 群范围 | MR 专用群 |
| 输出 | 统计头（检视中 N / 排队中 M）+ 两段明细：<br>🔄 `{{url}}` —— 检视中（已 {{elapsed}} 分钟，触发人 {{sender}}）<br>⏳ `{{url}}` —— 排队第 {{pos}} 位（已等待 {{waited}} 分钟，触发人 {{sender}}） |
| 空态 | 「📊 当前没有检视中或排队中的 MR。」 |
| 数据源 | `self._mr_tasks`（status=pending/running）+ `self._mr_queue` |
| 模板 | `mr_queue_status_header` / `mr_queue_status_running` / `mr_queue_status_queued` / `mr_queue_status_empty`（L2 热加载） |

---

## 九、实施结果（2026-11-19）

| 项 | 实现 |
|---|---|
| 队列 | `self._mr_queue`（内存）+ `state["mr_queue"]`（持久化，`_mr_queue_save`）；`_mr_queue_expire`（TTL 清理）、`_mr_queue_position` |
| 入队 | `_enqueue_mr`：同 key 已在队列 → `mr_queue_dup`；队列满（`mr_queue_max`）→ `mr_queue_full`；否则 append + 持久化 + `mr_queue_ack`（位置/前方数量） |
| 改造 | `_start_mr_review` 的「同 repo 忙」「并发满」分支：`mr_queue_enabled=true` → 入队；false → 保留原拒绝提示（可回退） |
| 调度 | `_drain_mr_queue`：先清理 TTL 过期（`mr_queue_expired` 提示）；循环取第一个「repo 空闲」项出队启动（`send_emoji=True`），直到并发满或队列空 |
| 触发 | `_run_mr_review` 结束处 + 入队后自然尝试（下次任务结束时）；启动恢复 `_resume_mr_queue`（WS 认证后延迟 10s） |
| 状态查询 | `QUEUE_QUERY_RE` 在进度判定**之前**；`_mr_queue_status_text` 输出统计头 + 检视中（已耗时/触发人）+ 排队中（位置/已等待/触发人）；空态模板 |
| 模板 | `mr_queue_ack/dup/full/expired/status_header/status_running/status_queued/status_empty`（L2） |
| 配置 | `mr_queue_enabled`(true) / `mr_queue_max`(10) / `mr_queue_ttl_sec`(1800)——L1 热加载 |
| 测试 | 单测（QUEUE_QUERY_RE 正负例）；队列逻辑自测 7/7（入队/去重/满/TTL/出队启动/状态清单/空态）；全量 277 绿 |

**实施中修复**：队列方法块曾被重复插入两次（编辑重复），已删除重复块并验证语法。
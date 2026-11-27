# MR 检视并发提升 + 任务事务化 + 整体设计 review（二十四章）

- 版本：v1.0（待评审）
- 日期：2026-11-19
- 前置：十七章（速度优化）、二十三章（排队）
- 需求：① 并发 3→5；② 每个检视任务基于线程/子代理做**事务设计**；③ 整体 review 其他设计问题；④ 队列改为**按群轮询**（已定案）

---

## 一、事实核查（review 依据）

| 项 | 实测 |
|---|---|
| 检视并发 | `mr_review_max_concurrent=3`（schema 上限 5） |
| agent 全局槽 | `agent_global_slots=5`（`agent_client.py:1390` `ConcurrencyGate(slots)`）——**检视与答疑共享** |
| 每会话串行 | `ConcurrencyGate` 先 chat 锁后 slot；检视用独立 chat_key（`mr_review:<repo#id>`）→ 不同 MR 可并行 ✓ |
| 线程模型 | `_run_mr_review` 是 asyncio 协程；所有阻塞调用（agent/脚本/codehub-cli）走 `run_in_executor`（默认线程池，3.12 为 min(32,cpu+4)） |
| Discussion 去重 | ✅ 已有（文件路径 + 关键词重叠 ≥0.6 跳过） |
| state 并发安全 | ✅ `STATE_LOCK`（RLock） |
| 日志规模 | 单日约 1-2MB；重启即备份（当前 23 个备份共 0.8MB） |
| 队列 | 二十三章：全局 FIFO（本次改为按群轮询） |

**结论**：`agent_global_slots=5` 是并发提到 5 的**硬约束**——5 个检视会占满全部槽位，答疑/路由排队（`queue_timeout`）。

---

## 二、方案概述

### 2.1 并发 3→5

| 改动 | 值 | 理由 |
|---|---|---|
| `mr_review_max_concurrent` | 3 → **5** | 用户目标 |
| `agent_global_slots` | 5 → **8** | 检视最多占 5，留 3 给答疑/路由，避免饿死 |
| 检视专属线程池 | 新增 `ThreadPoolExecutor(max_workers=5)` | 隔离检视的阻塞调用（subprocess 最长 120s）与答疑默认池 |

### 2.2 队列按群轮询（已定案）

- 调度时记录 `last_group`：**同一群最多连续出队 1 个**，下一个从其他群取（轮询）
- 仅 1 个群有排队项时照常连续出队（不空转）
- 实现：`_drain_mr_queue` 内维护"本轮已出队的群"，优先取群不在该集合中的最早项；若全部群都在集合中，清空集合再来一轮

### 2.3 检视任务事务设计

**事务边界**：一次检视 = 分析事务（只读）+ 产出事务（写外部系统）。

```
分析事务（agent，只读，失败无副作用）
  → 提交点：结论 risk 有效
产出事务（bot 执行，逐步可重试/可补偿）：
  ① Note ② risks ③ Discussion ④ 通知 ⑤ 表情 ⑥ 群内概要 ⑦ state 落盘
```

| 机制 | 设计 |
|---|---|
| **意图记录** | 产出开始前写 `state.mr_output_pending[key] = {seq, steps: [...], ts}`（崩溃后可知未完成产出） |
| **幂等** | Note：重检覆盖机制（先删旧）+ 首检按 key 判重；Discussion：skill 已有指纹去重；通知：state 记录 `notified_seq`；表情：重复无害 |
| **重试** | 单步失败重试 1 次（间隔 2s）；仍失败 → 记 `failed_steps`，继续后续步骤（不阻塞结论送达） |
| **补偿** | `output_pending` 保留 24h；下次该 MR 重检时，若 pending 存在 → 先补未完成步骤再继续 |
| **线程隔离** | 产出整体在专属线程池执行（`run_in_executor(_mr_executor, ...)`），异常不污染事件循环 |
| **事务状态** | 完成后删除 pending；群内概要标注「⚠️ 部分产出失败（Note/Discussion/通知）」 |

**子代理（大 MR 并行分析）**：本次**不实施**（P6 二期）——先观察 5 并发后的耗时；若仍慢再启用。

---

## 三、整体 review：发现的问题清单

| # | 级别 | 问题 | 影响 | 处理 |
|---|---|---|---|---|
| 1 | **P0** | 5 并发 vs `agent_global_slots=5` → 答疑饿死 | 群友提问排队超时 | 本章实施（slots→8） |
| 2 | **P0** | 产出非事务：Note/Discussion/通知分步执行，部分失败无重试/补偿（MR 172/356 实盘漏产出即此类） | MR 评论缺失、作者未收到通知 | 本章实施（2.3） |
| 3 | **P1** | 队列全局 FIFO 无群公平（已定案） | 单群可挤占其他群 | 本章实施（2.2 轮询） |
| 4 | **P1** | 重启后 state 中 `status=running` 的孤儿条目永不更新 | 进度汇总把中断检视当"未检视"；无数据损坏 | 本章实施：启动时把 running → `interrupted`（附时间） |
| 5 | **P1** | 检视阻塞调用与答疑共享默认线程池 | 5 并发 + 长 subprocess 可能挤占答疑线程 | 本章实施（专属池） |
| 6 | **P2** | `_mr_running` 与 `_mr_tasks` 双计数（前者仅日志用） | 日志数字可能漂移 | 本章顺手统一（只用 `_mr_tasks` 计数） |
| 7 | **P2** | 日志无轮转（单日 1-2MB，重启即备份） | 长期运行需人工清理 | 建议：按 10MB 轮转保留 5 份（可选） |
| 8 | **P2** | Discussion 去重阈值 0.6（关键词重叠）可能误跳过新问题 | 偶发漏发 | 观察，暂不调 |
| 9 | ✅ | state 双写锁、Discussion 去重、403 预检、同 repo 互斥、表情失败不影响流程 | — | 无问题 |
| 10 | ✅ | 检视 chat_key 独立 → 并发无会话串扰 | — | 无问题 |

---

## 四、实现逻辑

### 4.1 并发与槽位

```python
# config.json
"mr_review_max_concurrent": 5,
"agent_global_slots": 8,
```

启动时日志打印：`[并发] 检视上限=5 agent槽=8`。

### 4.2 专属线程池

```python
self._mr_executor = ThreadPoolExecutor(max_workers=5, thread_name_prefix="mr-review")
# 检视内所有 run_in_executor(None, ...) → run_in_executor(self._mr_executor, ...)
# 关闭：进程退出时 shutdown(wait=False)
```

### 4.3 事务化产出（`_execute_mr_output` 改造）

```
pending = state.mr_output_pending.setdefault(key, {"seq": recheck_seq, "steps": {}, "ts": now})
for step in [note, risks, discussion, notify]:
    if pending["steps"].get(step) == "ok": continue      # 幂等：已完成跳过
    ok = run_with_retry(step)                            # 重试 1 次
    pending["steps"][step] = "ok" if ok else "fail"
    save_state()
# 表情/概要/state 落盘（不进入 pending，失败可忽略）
if all ok: del state.mr_output_pending[key]
else: 保留 pending（24h），群内概要标注失败项
```

### 4.4 按群轮询调度

```python
used_groups = set()
while queue and running < max_conc:
    pick = first item where repo idle and group not in used_groups
    if not pick:
        if all groups used: used_groups.clear(); continue
        break
    start(pick); used_groups.add(pick.group_id)
```

### 4.5 重启孤儿清理

启动时：`for k,v in state.mr_reviews: if v.status == "running": v.status = "interrupted"; v.interrupted_at = now`

---

## 五、影响分析

| 项 | 影响 |
|---|---|
| 并发 | 检视吞吐 3→5；`agent_global_slots` 8 增加 serve 会话压力（需观察） |
| 产出 | 幂等 + 重试 + 补偿：MR 172/356 类"漏产出"不再发生 |
| 队列 | 轮询调度：群间公平，但单群吞吐略降（仅在该群连续提交时） |
| 数据 | state 新增 `mr_output_pending`；`running` → `interrupted` 迁移 |
| 回滚 | 并发/槽位为配置项；事务与轮询为代码逻辑（可 revert）；`mr_output_pending` 字段向后兼容 |

---

## 六、评审要点（待拍板）

| # | 要点 | 选项 | 推荐 |
|---|---|---|---|
| 1 | 并发方案 | A 检视 5 + slots 8（共享池）／B 检视/答疑分池（改 agent_client） | **A**（改动小，8 槽足够） |
| 2 | 事务补偿策略 | A 记录 pending + 下次重检补／B 立即重试 3 次后放弃 | **A**（跨重启仍有效） |
| 3 | 专属线程池大小 | 5 / 8 | **5**（与检视并发一致） |
| 4 | 大 MR 子代理并行 | A 本次不做（二期）／B 本次做 | **A**（先观察 5 并发效果） |
| 5 | review 问题处理范围 | A P0+P1 全做／B 只做 P0 | **A**（P1 成本低、收益明确） |
| 6 | 日志轮转 | A 本次加（10MB×5）／B 不加（现状可接受） | **A**（顺手） |
| 7 | 重启孤儿清理 | A running → interrupted／B 保持 running | **A** |
| 8 | 队列轮询 | 已定案：每群最多连续出队 1 个 | ✅ |

---

## 七、实施步骤（评审通过后）

1. config：`mr_review_max_concurrent=5`、`agent_global_slots=8`（schema/config/example）
2. `_mr_executor` 专属线程池 + 替换检视内 executor 调用 + 退出 shutdown
3. `_execute_mr_output` 事务化（pending/幂等/重试/补偿）+ 概要标注
4. `_drain_mr_queue` 按群轮询
5. 启动孤儿清理（running → interrupted）
6. `_mr_running` 统一为 `_mr_tasks` 计数
7. 日志轮转（可选）
8. 测试：事务幂等/补偿单测；轮询调度单测；并发 5 演练
9. 文档：configuration.md + 设计文档回写

预估工作量：2 人天。

---

## 八、评审定案与实施结果（2026-11-19）

### 8.1 定案

| # | 要点 | 定案 |
|---|---|---|
| 1 | 并发方案 | **A**：检视 5 + `agent_global_slots=8`（共享池） |
| 2 | 事务补偿 | **A**：pending 记录 + 下次重检补 |
| 3 | 专属线程池 | **5**（实施中调整为并发×2=10，因单任务同时占 agent+脚本两类线程） |
| 4 | 大 MR 子代理并行 | **A**：本次不做 |
| 5 | review 范围 | **A**：P0+P1 全做 |
| 6 | 日志轮转 | **A**：启动时清理旧备份，保留 5 个 |
| 7 | 重启孤儿清理 | **A**：running → interrupted |
| 8 | 队列轮询 | 每群最多连续出队 1 个 |

### 8.2 实施结果

| 项 | 实现 |
|---|---|
| 并发 | `mr_review_max_concurrent=5`、`agent_global_slots=8`（config/example 同步） |
| 专属线程池 | `self._mr_executor`（`max_workers=max(4, 并发×2)`）；检视路径 12 处 `run_in_executor(None, ...)` 切到专属池（agent 调用/skill 脚本/issue 拉取/resolve/Note id 查询） |
| 事务化产出 | `state.mr_output_pending[key] = {seq, ts, steps{}}`；`_step(name, fn)` 幂等（ok 跳过）+ 失败重试 1 次（间隔 2s）；全部成功删 pending，失败保留（下次重检自动重做）；群内概要标注「⚠️ 部分产出失败：note/discussion/notify」 |
| 轮询调度 | `_drain_mr_queue` 维护 `used_groups`，同群最多连续出队 1 个；全部群轮完才重置 |
| 孤儿清理 | 启动时 `state.mr_reviews` 中 `running` → `interrupted`（附时间）并落盘 |
| 计数统一 | `_mr_running` 保留但仅兼容；并发/队列判定统一以 `_mr_tasks` 的 pending/running 计数 |
| 日志轮转 | 启动时清理 `logs/*.bak-*`，仅保留最近 5 个 |
| 测试 | 轮询调度自测 PASS（两群交替、不连续同群）；全量 277 单测绿 |

**验证提示**：并发 5 + slots 8 上线后需观察 1-2 天：`queue_timeout` 频率、API 429/超时、serve 重启次数、进程内存。
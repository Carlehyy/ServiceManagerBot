# 详细设计：MR 检视速度优化（mr-review-speed）

> 状态：**待评审**（v1.0，2026-11-18；评审定案后实施，与十六章一并按 MR 节奏提交）
> 背景：十六章行为模块实盘演练暴露检视过慢——MR 354（3 个 .vue 文件）耗时 **26 分钟**，quick 模式（1 行 diff）实测 **~5 分钟**，均远超预期
> 关联：`docs/design_behavior-module.md`（十六章，检视触发链路）、mr-reviewer skill（检视执行体）

---

## 一、方案概述

### 1.1 现状量化（实测数据）

| 样本 | 规模 | 总耗时 | Stage 1 | **Stage 2（AI 分析）** | Stage 3-5 |
|---|---|---|---|---|---|
| MR 354（heds-eops-web） | 3 个 .vue | **26 min** | ~7 s | **~22 min（85%）** | ~3 min |
| MR 892（itsm-wecode） | 4 文件 | 进行中 | ~7 s | Step0 ~7 min | — |
| MR 282 quick（1 行 diff） | 1 文件 | ~5 min | — | ~4 min | — |

**工具调用统计（MR 354 检视会话）**：

| 指标 | 数值 |
|---|---|
| 工具调用总数 | **134 次**（bash 70 / grep 29 / read 28 / 写 7） |
| 外部依赖下载 | 7 次（npm view / tarball / Invoke-WebRequest 追 @aurora 组件源码） |
| 单轮平均耗时 | ~11.6 秒（模型推理为主） |
| 134 × 11.6s | **≈ 26 分钟 = 实测总耗时** |

### 1.2 根因（一阶变量：工具调用轮次）

1. **agent 自主探索发散**：3 个 .vue 文件判清约需 10 次工具调用，实际用 134 次——**工具调用轮次与耗时线性正相关**（每次调用一轮模型推理 ~10s），这是唯一的一阶变量。
2. **无预置上下文**：agent 需自己 read 变更文件（28 次）、grep 调用链（29 次）、甚至下载外部组件包源码（7 次）来获取"分析所需的原料"——这些原料本可在 Stage 1 一次性备好。
3. **prompt 无预算约束**：`prompts/mr-review.md` 只说"完整执行 Stage 0~5"，没有文件数上限、工具调用预算、外部依赖禁区。
4. **quick 模式不"快"**：quick 只是产出轻（不发评论/通知），但 agent 仍按"快速检视"自由探索（实测 ~5 分钟）——**探索成本没减**。
5. 非瓶颈（已验证）：clone 有缓存复用（~7s）；Stage 3-5 共 ~3 分钟；-p 冷启动 ~30-60s；SDK 与 -p 同样慢（354 走 SDK 也 26 min）。

### 1.3 优化组合与目标

| 优先级 | 措施 | 机制 | 预期收益 |
|---|---|---|---|
| **P1** | **预置检视上下文**（Stage 1.5 新增） | 脚本生成 `review-context.md`：MR 元信息 + 完整 diff + 变更文件全文（每文件 ≤**500 行**）+ 直接引用者摘要（≤**10 处**）。agent 读 1 个文件即得全部原料 | 探索类调用（read/grep/下载）从 ~64 次降到 ~5 次 |
| **P2** | **prompt 工具预算与禁区** | `prompts/mr-review.md` 明确：禁止 npm/外部依赖源码下载；禁止读取非变更文件（除非证明必要）；grep ≤10 次；读取文件 ≤15 个；预算耗尽直接基于已有信息出结论 | 剩余发散调用再削 30-50% |
| **P3** | **quick 零探索** | quick prompt 只要求：读预置上下文 → 输出 `RISK:<level>`；工具预算 3 次 | quick ~5 min → **≤2 min** |
| **P4** | **并发提升**（可选） | `mr_review_max_concurrent` 上限 3→**5**、默认保持 1（高峰手动调 2-5）；工作目录按 repo 隔离（已有），**同 repo 互斥**（同 repo 多 MR 共享 clone 目录会 checkout 冲突）。**代价**（用户 2026-11-18 问"能否 4-5 并发"）：①检视与答疑共享 `agent_global_slots=5`——4-5 检视占满槽位致答疑排队；②`-p` 后端全局串行=1（设计定案防 EBADF）无法规避槽位；③4-5 个 MR 须来自不同 repo；④模型 API 并发配额未知，需实测限流；⑤可选配合调大 `agent_global_slots`（5→8），但 serve 并发升高有历史稳定性风险需观察。**建议先 2 并发实测再加** | 吞吐 ×2-5（不同 repo）
| **P5** | **两段式反馈**（可选） | 链接命中→收到表情→quick 先行（≤2min）发"快速分级：X，完整检视中"→full 后台完成后按最终结论发表情+评论+通知 | 用户感知：2 分钟内看到初步结论 |

**量化目标**：full 模式 354 类 MR **26 min → ≤10 min**（工具调用 134 → ≤40）；quick **≤2 min**（工具调用 ≤5）。

---

## 二、实现逻辑设计

### 2.1 优化后的流程

```
链接命中（行为模块，已实现）
  │ 收到表情
  ▼
Stage 1 数据准备（已实现，~7s：coordinator + clone 缓存）
  │
  ├─【新】Stage 1.5 预置上下文 build_review_context.py（~2s）
  │     生成 review-context.md：
  │       - MR 元信息（标题/描述/作者/分支/base←head）
  │       - 完整 diff（逐文件，单文件 >N 行截断标注）
  │       - 变更文件全文（每文件 ≤300 行，超长截断标注行号）
  │       - 直接引用者摘要（grep 变更文件路径/组件名，≤5 处，只给命中行）
  ▼
Stage 2 AI 分析（prompt 注入 context 路径 + 工具预算）
  │   agent 读 review-context.md（1-2 次调用）→ 按需验证 ≤10 次
  │   禁止：npm/tarball/外部源码、无证据的跨仓探索
  ▼
Stage 3 报告 → Stage 4 Note/Discussion → Stage 5 通知（已实现，~3min 不变）
  │
  ▼
结论表情（勾/叉）+ 概要消息（引用回复，已实现）
```

### 2.2 时序图（优化后 full 模式）

```
agent会话       build_review_context.py      文件系统                   计时
  │                     │                       │
  │──Stage1 完成───────▶│                       │
  │                     │ 读 coordinator/diff    │
  │                     │ 读变更文件全文 ───────▶│
  │                     │ grep 引用者 ──────────▶│
  │◀─review-context.md──│ 写 ~/.mr-reviewer/temp/mr_{repo}_{id}/
  │                     │                       │
  │──Read review-context.md（1 次）              │  ~2s 准备
  │──按需验证 ≤10 次（grep/read）                │  ~2-3 min 分析
  │──输出分析 JSON → 报告 → 评论 → 通知          │  ~3 min
  │                                             │  = ≤10 min 总计
```

### 2.3 关键实现点

| # | 点 | 设计 |
|---|---|---|
| K1 | 上下文生成器 | skill 新增 `scripts/1-prepare-data/build_review_context.py`：入参 coordinator 路径；输出同目录 `review-context.md`。单文件全文 ≤ `mr_review_context_max_lines`（默认 **500**，超出截断+标注"…（截断，原 N 行）"）；diff 单文件 ≤ 500 行；引用者 grep ≤**10** 处（评审要点 1 定案 B） |
| K2 | 注入方式 | `prompts/mr-review.md` / `mr-review-quick.md` 增加 `{{context_path}}` 变量（bot 侧由 `product_coordinator_path().parent / "review-context.md"` 推导传入）；agent 第一步只读该文件 |
| K3 | 工具预算（软约束） | prompt 中写明预算（`mr_review_tool_budget` 默认 40）："超出预算请直接基于已有信息输出结论并在结论中标注置信度"——agent 遵守度有限，由 P1 的原料前置兜底 |
| K4 | 禁区 | 明确禁止：npm/yarn/pip 安装或下载、读取 `node_modules`/外部包源码、访问非本 MR 仓库的外部 URL。理由：354 的 7 次外部下载纯属追组件内部实现，对结论无增量（该风险已由 yaml.lock 版本+emits 清单判出） |
| K5 | quick 零探索 | quick prompt 改为：读 context → 按风险类别（功能/接口契约/安全/规范）判级 → 输出 `RISK:<level>`；预算 3 次。**禁止**任何 grep/read 其他文件 |
| K6 | 并发按 repo 互斥 | 并发计数改为"按 repo 组互斥"：同 repo 同时只跑 1 个（clone 目录共享）；不同 repo 可并行至 `mr_review_max_concurrent`（1~3） |
| K7 | 两段式（可选开关） | `mr_review_two_stage`（默认 false）：true 时 quick 先跑（预算 3 次）发概要"⏳ 快速分级：{risk}，完整检视进行中"→ full 后台跑完按最终结论发表情/评论/通知（quick 结论与 full 不一致时以 full 为准，概要中说明） |
| K8 | 关联正确性问题（顺带修复） | `mr_repo_manager.py:161-173` 目录已存在时**直接复用不 fetch**——检视的是上次 clone 的旧代码。修复：复用前 `git fetch origin <branch> && git checkout FETCH_HEAD`（增量，~2s），保证检视的是 MR 当时的代码 |

### 2.4 异常场景设计

| 异常 | 处理 |
|---|---|
| context 生成失败（文件读不到/编码错） | 降级：prompt 不注入 context_path，agent 回到原探索模式（慢但不失败）；日志 WARN |
| 变更文件超长（>300 行） | 截断 + 标注，agent 可对截断文件按需 read 全文（计入预算） |
| 二进制/超大文件 | 跳过内容，只给 diff 摘要行 |
| agent 无视预算继续发散 | 软约束兜底：产物（评论/通知）不受影响，仅耗时回退；监控日志记录实际调用数用于后续调参 |
| 并发时同 repo 冲突 | repo 组互斥（K6），排队提示沿用现有机制 |

---

## 三、类设计 / 数据模型

### 3.1 新增脚本（skill 侧）

```
scripts/1-prepare-data/build_review_context.py
    class ReviewContextBuilder:
        __init__(coordinator_path, max_lines=500, max_diff_lines=500, max_refs=10)
        def build() -> Path          # 生成 review-context.md，返回路径
        def _render_meta() -> str    # 元信息段
        def _render_diffs() -> str   # diff 段（逐文件截断）
        def _render_file_contents() -> str  # 变更文件全文（截断）
        def _render_refs() -> str    # 引用者摘要（grep ≤5）
```

### 3.2 配置项（服务经理Bot `eabot_config/config.schema.json`，L1 热加载）

| 字段 | 默认 | 说明 |
|---|---|---|
| `mr_review_context_max_lines` | **500** | 预置上下文中单文件全文上限（超出截断；评审要点 1 定案 B） |
| `mr_review_tool_budget` | 40 | 工具调用预算（prompt 软约束，仅写入提示） |
| `mr_review_two_stage` | false | 两段式反馈开关（quick 先行 → full 补全） |

（并发 `mr_review_max_concurrent`、深度 `mr_review_depth` 沿用十六章已有字段。）

---

## 四、性能设计

| 场景 | 现状 | 优化后（预期） |
|---|---|---|
| full（354 类，3-4 文件） | 26 min / 134 次调用 | **≤10 min / ≤40 次** |
| full（282 类，1 行） | ~12 min | ≤6 min |
| quick | ~5 min | **≤2 min / ≤5 次** |
| 吞吐（并发 2） | 1 个/26min | 2 个/10min（不同 repo） |
| 用户感知（两段式） | 26 min 后见结论 | 2 min 见初步分级，10 min 内完整结论 |

依据：P1 把探索类调用（~64 次）削到 ~5 次，P2 再削发散调用，P3 把 quick 压到纯判级。若实测未达目标，按"工具调用计数"日志调预算参数（无需改代码）。

---

## 五、影响分析

| 维度 | 影响 |
|---|---|
| 检视质量 | 预置上下文覆盖变更文件全文 + 直接引用者——**判级所需信息不减少**；风险在于"深层调用链问题"可能需要超出预置范围的探索，由 K3 预算留出 10 次按需验证 + K8 修正旧代码缓存保证结论可信 |
| 现有功能 | 检视触发链路（十六章）不变；Stage 3-5 不变；skill 升级需重打本改造（同步包维护） |
| 配置 | 3 个新 L1 字段，全部有默认值（不配置=优化默认生效） |
| 兼容性 | 旧版 prompt（无 context_path）仍可运行（降级路径） |
| 回滚 | 删除 `build_review_context.py` 调用 + prompt 回退旧版即恢复原流程；代码回滚 = revert 单 commit |
| 安全 | context 只含 MR 公开信息与仓库代码（内部仓内容本就在内部群讨论范围）；不引入外部网络访问（K4 反而**减少**外部访问面） |

## 六、监控与日志设计

| 日志点 | 内容 |
|---|---|
| context 生成 | `[MR检视] context 生成 files=N diff_lines=M refs=K 耗时=Xs` |
| 工具调用计数 | 检视完成时统计会话工具调用数（bot 日志 `[agent] 自动放行` 行计数）→ `[MR检视] 完成 ... calls=N elapsed=Xs`——**优化效果的量化依据** |
| 预算超限 | agent 回复含"预算"标注时记录 |
| 降级 | context 失败/旧缓存修正失败 WARN |

## 七、验证方案

| # | 验证 | 断言 |
|---|---|---|
| 1 | 354 重放（修复版） | 总耗时 ≤10 min；工具调用 ≤40；结论与优化前一致（risk=high 不变） |
| 2 | 282 重放 quick | ≤2 min；`RISK:medium` 一致 |
| 3 | context 正确性 | 变更文件全文/diff/引用者与 MR 实际一致（抽样比对） |
| 4 | 降级路径 | 删除 context 文件 → 检视仍可完成（慢路径） |
| 5 | 并发 | 不同 repo 两 MR 并行成功；同 repo 两 MR 互斥排队 |
| 6 | 旧缓存修复 | 已存在 clone 目录 fetch 后检视到 MR 当时代码（对比 commit） |
| 7 | 两段式（开） | quick 2 min 内出概要；full 完成后表情按最终结论 |
| 8 | 单测 | build_review_context 纯函数测试（截断/引用/编码）+ 全量回归 |

## 八点六、实施结果（2026-11-18，P1/P2/P3/P4/K8 已实施）

| 项 | 结果 |
|---|---|
| 代码 | skill 新增 `build_review_context.py`（49KB/0.26s 实测生成）；`prompts/mr-review.md`/`mr-review-quick.md` 注入 context+预算+禁区；`mr_repo_manager.py` K8 fetch；服务经理Bot schema/config +2 字段（context_max_lines/tool_budget）、`_run_mr_review` 注入 4 个 prompt 变量、**同 repo 互斥 K6**（并发 3 前置） |
| 测试 | 247 全绿（+3 context 单测：截断/引用者/路径逃逸拒绝） |
| **quick 重放** | MR 354（3 文件）quick 模式 **265 秒（4.4min）**，`RISK:medium` 正确解析；基线对比——优化前 quick 对 1 行 diff MR 282 就要 303 秒。P1/P3 生效（更大的 MR 反而更快），**但未达 ≤2min 目标** |
| quick 判级观察 | quick 对 354 判 **medium**，而 full 精判 **high**（禁用态绕过）——quick 粗判偏乐观，印证评审要点 4 关闭两段式的决定（避免初步结论误导） |
| 剩余瓶颈 | skill **Stage 1 编排**（agent 逐个跑 coordinator/clone 检查等脚本，每轮推理 ~10-20s）——quick 的 4.4min 大半耗在此。**三期方向**：bot 侧预生成 coordinator+context（agent 零脚本执行、只读分析）→ quick 可达 ≤2min |
| 354 full 重放 | 未做（会重复发 MR 评论/通知作者）；等下次真实 MR 在群内观察即可 |

| # | 议题 | 结论 |
|---|---|---|
| 1 | 上下文预置边界 | **方案 B**：变更文件全文 ≤500 行/文件、引用者 ≤10 处 |
| 2 | 工具预算 | **软提醒**：prompt 写入预算 40（quick 3），超限不拦截、日志记录实际调用数供调参 |
| 3 | 并发 | **保留 3**（上限 schema 5；已实施，含同 repo 互斥 K6） |
| 4 | 两段式 | **关闭（A）**：一次结论一次表情，`mr_review_two_stage` 不实施（二期） |
| 5 | K8 旧缓存修复 | **修**：clone 目录复用前 fetch 最新 |

## 八点五、评审要点（原始记录，供追溯）

1. ~~上下文预置的边界~~ **已定案（方案 B）**：变更文件全文 ≤**500** 行/文件、引用者 ≤**10** 处——更准优先；超限截断标注，预算内按需补读
2. **工具预算 40**：软约束（agent 可越界）——是否接受"软约束+监控调参"，还是要求硬中断（复杂度高，不推荐）？
3. **并发上限与默认值**：上限 3→5、默认保持 1（用户问 4-5 并发：可行，但检视与答疑共享 `agent_global_slots=5`——4-5 检视会挤占答疑槽位；建议先 2 实测 API 限流与答疑延迟，再逐步升）
4. **两段式默认开关**：默认 false（保持现状语义：一次结论一次表情）还是默认 true（体验优先，但会出现"初步分级 → 最终结论"两次消息）？
5. **K8 顺带修复旧代码缓存**：属于正确性修复（非速度），是否随本方案一起做？

## 八点五、大 MR 并行检视评估（P6，二期，用户 2026-11-18 提问）

**问题**：MR 规模较大时是否拉起多个子代理并行检视？

**结论：有条件适合，优先级在 P1 之后（P1 先落地实测，大 MR 仍 >15min 再启用）。**

**可行机制**：Stage 2 的"逐文件深度探索"天然是 map-reduce 结构——按文件分组派 N 个子代理并行分析（各自写 per-file 中间结果），主代理汇总 → stage2 → 报告。代码读取只读，共享 clone 目录可并行读。

**启用条件（建议）**：
- 变更文件 ≥8 或 diff ≥800 行（小 MR 拆分+汇总开销抵消收益，负优化）
- 并发子代理 ≤3（`agent_global_slots` 共 5，须保答疑槽位）
- 子代理失败降级：N-1 成功时继续（缺的文件标注"未覆盖"），全失败回退串行

**代价**：token 成本 ×N；汇总一致性风险（局部高风险可能被主代理稀释——汇总 prompt 要求保留全部 high 级发现）；skill 流程改造复杂度（Stage 2 拆三段）。

**预期**：354 类拆 3 子代理 ≈ 11min（受最慢子代理支配）；对 10+ 文件大 MR 收益显著。**与 P1 叠加**：P1 消灭无谓探索（134→40 次），并行分摊必要工作量——先 P1，后 P6。

## 九、实施步骤与工作量

| 步骤 | 内容 | 估时 |
|---|---|---|
| 1 | `build_review_context.py` + 单测 | 0.5 天 |
| 2 | prompt 改造（full/quick 注入 context + 预算/禁区）+ K8 fetch 修复 | 0.5 天 |
| 3 | 并发 repo 互斥 + 两段式（若启用） | 0.5 天 |
| 4 | 354/282 重放计时验证 + 日志调参 + 文档 | 0.5 天 |

合计约 2 人天。**预期收益：full 26→≤10 分钟（-60%+），quick 5→≤2 分钟，工具调用 -70%**。若 P1 单独生效即达标，P4/P5 可延后。
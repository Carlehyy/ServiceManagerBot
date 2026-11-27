# 详细设计：MR 重新检视机制（mr-review-recheck，十八章）

> 状态：**待评审**（v1.0，2026-11-18；评审定案后实施，与十六章/十七章一并按 MR 节奏提交）
> 需求来源：用户 2026-11-18——"第一次检视打了叉，MR 作者解决问题后，怎么触发重新检视？把链接重发一次？"
> 关联：`docs/design_behavior-module.md`（十六章行为模块）、`docs/design_mr-review-speed.md`（十七章速度优化）

---

## 一、需求与现状

### 1.1 场景（MR 355 例）

```
T0:      群内贴 MR 链接 → 自动检视 → high → 叉（Note/Discussion 已写入 MR）
T0+N小时: 作者修复问题，推送新提交 → 希望 bot"再看一眼"确认修复
```

### 1.2 现状缺口

| 现状行为 | 问题 |
|---|---|
| 重贴 MR 链接 | 被 **24h 去重窗口**（`mr_review_dedup_window_sec`）以"窗口内已检视"静默跳过——**无法触发** |
| 命令入口 | 无（`/重检` 不存在） |
| 检视上下文 | 重跑 Stage 1 会拉最新提交（K8 fetch 已生效 ✓），但 **prompt 无历史结论**——agent 不知道"上次发现了什么"，无法针对性验证修复 |
| 产出 | 无重检语义——Note 会原样再发一条，与首检无区分 |

---

## 二、方案概述

### 2.1 双触发入口

| 入口 | 形式 | 实现 | @ 要求 |
|---|---|---|---|
| **自然语言（单一入口，用户定案）** | 贴链接时带重检意图词：`修复了，再检一下 <url>`、`重新检视 <url>`、`<url> 再看一遍`、`已解决，复检` | `_handle_mr_link` 识别文本中的意图词（正则：`重新检视|再检|再看|复检|修复了|已修复|解决[了的是]`）→ 命中即**豁免 24h 去重窗口**，强制重检 | **免 @**（链接分支位于 @检测前，与首检一致） |

> 命令入口（`/重检`）已裁剪（用户定案单一入口）：不加 command-rules 规则、不注册 handler——意图词覆盖所有场景且免 @，更贴合"作者修复后顺手说一句"的动线。

零学习成本（自然说法即触发），单一入口无歧义。

### 2.2 重新检视与首检的差异

| 维度 | 首检 | **重检（recheck）** |
|---|---|---|
| 去重 | 24h 窗口 | **豁免**（force） |
| Stage 1 | clone/fetch + coordinator | 同左（K8 fetch 保证最新提交） |
| 检视上下文 | MR 元信息 + diff + 文件全文 + 引用者 | 同左（diff 自动含新提交）**+ 历史结论段**（上次检视的 risks，从 temp 的 `mr_risks.json` 读取） |
| prompt 指令 | "分析风险" | "重点验证以下旧发现是否已解决，并检查新提交是否引入新问题" |
| 产出 | Note + Discussion + 通知 + 表情/概要 | **新 Note**（标注"重新检视 #N"）+ Discussion + 通知 + 新表情/概要（引用回复到重检触发消息） |
| 状态 | `state.json.mr_reviews[key]` | 同 key 更新 + `recheck_count` 递增 |

---

## 三、实现逻辑设计

### 3.1 流程

```
群消息（mr_review 群）
  │
  ├─ 链接分支（先于 @检测，已实现）
  │     ├─ 提取 URL → 去重检查
  │     │     ├─ 命中"窗口内已检视" → 【新】检查重检意图词
  │     │     │     ├─ 有 → force 重检（豁免窗口）──────────┐
  │     │     │     └─ 无 → 静默跳过（现状）                │
  │     └─ 未命中窗口 → 正常首检                            │
  │                                                        ▼
  │                              ┌──── 重检任务（复用 _run_mr_review，force=True）────┐
  │                              │ 1. 读旧结论：temp/mr_{repo}_{id}/mr_risks.json     │
  │                              │ 2. prompt 注入历史结论 + "验证修复"指令             │
  │                              │ 3. Stage 1 重跑（fetch 最新）→ Stage 1.5 context   │
  │                              │    → Stage 2 分析 → Stage 3 报告                   │
  │                              │ 4. 产出：新 Note（"重新检视 #N"标注）+ Discussion   │
  │                              │    + 通知作者（含"重新检视"标识）                    │
  │                              │ 5. 结论表情 + 概要（引用回复触发消息）               │
  │                              │ 6. state: recheck_count++ / 记录本轮 risk           │
  │                              └───────────────────────────────────────────────────┘
```

### 3.2 关键实现点

| # | 点 | 设计 |
|---|---|---|
| K1 | 意图词识别 | 正则 `recheck_intent = r"(重新检视\|再检\|复检\|再看一?遍\|再看一下\|修复[了的是]\|已修复\|解决[了的是])"`——在 `_handle_mr_link` 的去重分支处判定；命中 → force |
| K2 | 触发权限 | 全员可触发（与首检一致，`mr_review_trigger_accounts` 可收紧——用户定案不收紧） |
| K3 | 去重豁免 | `_mr_skip_reason(key)` 返回"窗口内已检视"时，若 force → 跳过该限制；"进行中"仍跳过（同 MR 不可并行，与 K6 一致） |
| K4 | 历史结论注入 | 读 `temp/mr_{repo}_{id}/mr_risks.json`（上次检视产出，若在）→ 转摘要文本（每条：级别/问题/位置）注入 prompt 的"历史发现"段；agent 指令：**逐条判定"已解决/未解决/部分解决"并给出证据，再检查新提交** |
| K5 | recheck prompt | 新增 `prompts/mr-review-recheck.md`（变量：mr_url/context_path/coordinator_path/context_max_lines/tool_budget/history_summary/recheck_seq）——Stage 4/5 不执行（与十七章两阶段一致：agent 只分析+本地报告，**产出由 bot 执行**） |
| K6 | 产出执行 | bot 在 agent 完成后调 skill 脚本：`mr_note_poster.py`（Note 内容加"🔄 重新检视 #N"标注）+ `mr_discussion_poster.py`（重检发现的新问题按级别发）+ `mr_notify_after_analysis.py`（作者通知含"重新检视"标识）——**与撤回取消机制（二期）天然衔接：产出在 bot 侧，可取消** |
| K7 | 状态 | `state.json.mr_reviews[key]`：`recheck_count`（int，默认 0）、`last_risk`、`last_finished_ts`；窗口去重以 `last_finished_ts` 计算 |
| K8 | 并发/互斥 | 沿用全局并发（3）与同 repo 互斥（重检同 repo 时若首检还在跑 → "进行中"跳过 ✓） |

### 3.3 时序图（重检）

```
作者(修复后)   群消息              earobot                    agent会话            CodeHub
  │"修复了，再检一下<url>"│                        │                     │
  │──────────▶│──链接分支────────▶│                       │                     │
  │           │  意图词命中→force  │                       │                     │
  │           │◀─收到表情─────────│                       │                     │
  │           │            create_task(recheck)           │                     │
  │           │                   │──prompt(历史结论+验证指令)─▶│                │
  │           │                   │      （fetch 最新提交）    │──Stage0-3────────▶│
  │           │                   │◀──risk+报告文件────────────│  （仅本地产出）    │
  │           │                   │──Note(重检标注)──────────────────────────────▶│
  │           │                   │──Discussion(新问题)──────────────────────────▶│
  │           │                   │──通知作者(重检标识)───────────────────────────▶│
  │◀──────────┤◀─勾/叉表情+概要───│                       │                     │
```

### 3.4 异常场景

| 异常 | 处理 |
|---|---|
| 重检时无历史结论（mr_risks.json 缺失，如 temp 被清） | prompt 历史段置"（无历史记录，按首检流程）"——退化为普通 full 检视 |
| 旧发现全部已解决 | 结论通常 none/low → 勾表情 + 概要"全部旧发现已解决" |
| 重检发现**新** high | 正常发 Discussion（major）+ 叉表情——MR 上新旧两条检视意见并存 |
| 首检还在跑时请求重检 | "进行中"跳过（K8 沿用）——等首检完成后再触发 |
---

## 四、数据模型

`state.json.mr_reviews[dedup_key]` 扩展字段（向后兼容，旧记录无新字段按默认值处理）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `recheck_count` | int | 重检次数（首检 0） |
| `recheck_seq` | int | 本轮重检序号（Note 标注"重新检视 #N"用） |
| `history_summary` | string | 注入 prompt 的历史结论摘要（审计） |

---

## 五、影响分析

| 维度 | 影响 |
|---|---|
| 现有功能 | 首检流程零改动；去重窗口对无意图词的重贴**保持**（防刷屏价值不变）；仅新增"意图词豁免 + force 路径" |
| MR 产出 | 同 MR 可能多条 Note（首检+重检）——设计选择"并存留痕"；resolve 人工操作 |
| 检视成本 | 每次重检 = 一次完整检视成本（~13-26min full / ~2-4min quick）——由触发人自主决定 |
| 配置 | 无新增配置项（深度跟随 `mr_review_depth`）；command-rules.json 加 1 条规则 |
| 回滚 | 移除意图词识别 + command 规则即回到现状；代码回滚 revert 单 commit |
| 安全 | 重检触发权限与首检一致（`mr_review_trigger_accounts`，默认全员）；Discussion resolve 人工操作无越权 |

## 六、监控与日志

| 日志点 | 内容 |
|---|---|
| 重检触发 | `[MR检视] 重检请求 mr={key} seq=N trigger={sender} force=意图词` |
| 历史结论读取 | `[MR检视] 重检历史 N 条旧发现` |
| 完成 | `[MR检视] 重检完成 mr={key} seq=N risk={level} (旧发现: 已解决X/未解决Y)` |

## 七、验证方案

| # | 验证 | 断言 |
|---|---|---|
| 1 | 意图词识别 | 7 类说法均命中；无意图词重贴仍被窗口跳过 |
| 2 | 重检豁免边界 | 无意图词重贴仍被窗口跳过；进行中互斥仍生效 |
| 3 | 历史结论注入 | prompt 含上次 risks 摘要；mr_risks.json 缺失时退化首检 |
| 4 | 产出标注 | 新 Note 含"重新检视 #1"；通知含重检标识 |
| 5 | 状态 | recheck_count 递增；24h 窗口按 last_finished_ts 重算 |
| 6 | 单测 | 意图词正则 7 类 + force 豁免逻辑 + 历史摘要构建 |

## 八、评审记录（2026-11-18 全部定案）

| # | 议题 | 结论 |
|---|---|---|
| 1 | 触发入口 | **单一入口（自然语言意图词，免 @）**；命令入口裁剪 |
| 2 | 触发权限 | **全员**（与首检一致，作者修复后自己请求最自然） |
| 3 | Note 策略 | **多条并存**（首检 + 重检留痕） |
| 4 | 旧 Discussion resolve | **v1 人工**（自动 resolve 二期） |
| 5 | 重检深度 | **跟随 `mr_review_depth` 配置** |

## 八点五、无链接动线的 MR 定位算法（用户 2026-11-18 定案，待实施）

**缺口**：作者说"已经修复了，重检一下" @bot 时通常**不贴链接**——当前入口要求消息带链接，导致走了答疑路径（实盘：陈珂 17:39 @bot"已经修复了，重检一下"未触发）。

**MR 定位算法**（消息无链接但含重检意图词时，按序定位目标 MR）：

1. **引用消息**：解析该消息引用（quote）的内容——若引用文本含 MR 链接（extract_mr_link）→ 该 MR；若引用内容是检视概要（bot 的产出）且群内仅一个未闭环 MR → 该 MR。
2. **按发送者账号找未闭环 MR**：`state.json.mr_reviews` 筛选 `trigger_by == sender（忽略大小写）` 且 `status == done` 且 `risk_level ∈ {high, medium_func, fail}`（未闭环 = 结论为叉）的条目，按 finished_ts 取最新：
   - 命中 1 个 → 该 MR
   - 命中 0 个 → 引用回复"未找到你触发过、结论为叉的 MR，请贴 MR 链接"
   - 命中多个 → 引用回复列出去重后的 MR 编号清单，请发送者指明
3. 都未命中 → 引用回复引导贴链接。

**驳回处置三步 SOP（与 MR 定位算法配套，用户 2026-11-18 确认）**：作者群里驳回检视意见（"非问题"）→ ① `mr review resolve` 代作者关闭该 Discussion；② 新条目入 服务经理Bot MR 知识库（`prompts/_shared/mr-knowledge.md`，注明来源 MR 与日期）；③ **原 MR 链接消息追加勾表情**（`im_add_emoji_reply` U+2060[勾]，复检通过/闭环语义——首检叉与新勾并存可区分）。356 已三步全执行（实盘验证：msgId 89749521795085758，IM.0000 成功）。

**实现要点**：quoted 解析需前移至链接分支前（当前在答疑段）；`to_state` 补 `group_id` 字段（按群筛选的前提）。**触发权限不变**（全员；按账号筛选时天然限定本人触发过的 MR）。

## 九、实施步骤与工作量

| 步骤 | 内容 | 估时 |
|---|---|---|
| 1 | 意图词识别 + force 豁免 | 0.5 天 |
| 2 | mr-review-recheck prompt + 历史结论注入 + bot 产出执行（Note/Discussion/通知挪到 bot） | 0.5 天 |
| 3 | 状态扩展（recheck_count）+ 单测 | 0.5 天 |
| 4 | 实盘演练（MR 355 或新 MR：首检叉 → 作者修复 → 重检验证）+ 文档 | 0.5 天 |

合计约 2 人天。**注意**：第 2 步"产出执行挪到 bot"与撤回取消机制（二期）是同一架构改造——本设计先落"重检"，撤回取消复用同一骨架。

## 十、实施结果（2026-11-18）

| 项 | 结果 |
|---|---|
| 代码 | `eabot/behavior.py`：`RECHECK_INTENT_RE`（7 类意图词）+ `has_recheck_intent` + `build_history_summary`（缺失/坏 JSON 退化空串）+ `MRReviewTask` 扩展（is_recheck/recheck_seq/history_summary，进 to_state）；`earobot.py`：`_handle_mr_link` 意图词豁免（仅"窗口内已检视"时判定，"进行中"互斥优先）、`_run_mr_review` 三分支 prompt 选择（首检 full/quick + 重检 recheck/quick+历史段）、`_execute_mr_output` 前往 coordinator 顶层补写 recheck_seq 供 Note 标注 |
| prompt | `prompts/mr-review-recheck.md`（新）：逐条验证历史发现（✅/❌/⚠️三态+代码证据）+ 检查新提交 + RISK:none=修复确认通过；`mr-review-quick.md` 加 `{{#if history_summary}}` 历史段（quick 重检支持） |
| 测试 | 253 全绿（+4：意图词 7 类变体/纯链接不命中/历史摘要构建与降级/recheck 字段进 state） |
| 生效 | 2026-11-18 17:21 重启（PID 39292）——recheck 全链路已在线上 |
| 实盘演练 | **待验证**：等 MR 64 作者修复后在群里说"修复了，再检一下 <链接>"观察全链路（豁免窗口→历史注入→验证结论→新 Note/概要） |
| Note 标注 | bot 在 `_execute_mr_output` 前往 coordinator 顶层写 `recheck_seq`（skill 的 mr_note_poster 读取渲染"🔄 重新检视 #N"） |
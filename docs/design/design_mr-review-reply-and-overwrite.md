# MR 检视补漏：作者回复识别 + 复检 Note 覆盖（二十二章）

- 版本：v1.0（待评审）
- 日期：2026-11-19
- 前置：十八章（重新检视）、二十一章（自动关闭已解决 issue）
- 背景（两处实盘漏项）：
  1. MR 3265 的 `task-element/src/InfoDialog.vue:7`、`task-product-select/index.vue:19` 两条 Discussion 下，作者邓运发已回复「忽略该问题」，bot 未处理（仍 open）。二十一章只读了 Discussion 首条（bot 意见），**忽略了后续回复**。
  2. 复检 Note 目前每次新发一条（🔄#1、🔄#2…并存）；用户要求**只保留最后一次复检结果**（如 3265 触发第二次复检时，第一次复检的 Note 应删除/覆盖）。

---

## 一、需求与业务闭环

### 1.1 需求 1：作者回复识别

| 场景 | 期望 |
|---|---|
| 作者在 bot 的 Discussion 下回复「忽略该问题 / 非问题 / 不需要处理」 | 重检时识别该回复 → 判定「不成立」→ 自动 resolve（关闭） |
| 作者回复「已修复」但代码未改 | 仍按代码证据判定（回复不单独构成关闭依据） |
| 其他人（非作者/非检视者）回复 | 不作为关闭依据 |

### 1.2 需求 2：复检 Note 覆盖

| 场景 | 期望 |
|---|---|
| 第 N 次复检完成 | 删除之前所有**复检** Note，只保留最新一条 |
| 首检 Note | **保留**（基线留痕） |
| 删除失败 | 记日志，仍发新 Note（退化为并存，不阻塞） |

### 1.3 技术核查（已完成）

| 项 | 结论 |
|---|---|
| Discussion 回复可读 | ✅ `mr review list` 的 `notes[]` 含全部回复（`notes[1].author=d30049018`、`body="忽略该问题"`） |
| Note 可删除 | ✅ `codehub-cli mr review delete <mrId> --note-id <id> [-y]`（帮助明确"Delete a review note"） |
| Note id 获取 | ✅ `individual_note=true` 的 `notes[0].id`（实测 3265：146728484=首检、146733834=🔄#1） |
| 复检 Note 识别 | ✅ body 含「🔄 重新检视 #N」标记；且 author=bot |

**无阻断级缺失**。

---

## 二、方案概述

### 2.1 需求 1：把 Discussion 回复注入判定链

```
_fetch_open_issues（增强：取全部 notes）
  → 识别非 bot 回复（作者/检视者/管理员）
  → 注入 prompt：「已有回复：<作者>: <内容>」
  → agent 判定 ISSUE:<id>|不成立|依据作者回复
  → 二十一章自动 resolve 机制（无需新增执行逻辑）
```

**关键点**：不新增"关闭"执行路径——复用二十一章；只增强**输入**（回复内容）和**判定依据**（prompt 规则）。

### 2.2 需求 2：发新复检 Note 前删除旧复检 Note

```
重检产出阶段（_execute_mr_output 之前）
  → 列出该 MR 全部 Note（individual_note=true，author=bot）
  → 筛出「🔄 重新检视 #」标记的旧复检 Note（state 记录的 note_id 优先）
  → 逐条 delete --note-id
  → 再发新 Note（🔄#N）
```

---

## 三、需求 1 实现逻辑

### 3.1 拉取增强（`_fetch_open_issues`）

| 字段 | 变更 |
|---|---|
| `notes` | 从「仅 notes[0]」改为**遍历全部 notes** |
| 新增 `replies` | `[{author, body}]`——非 bot 作者的回复（按时间序） |
| 新增 `reply_hint` | 关键词命中的强信号标注（见 3.3） |

### 3.2 prompt 注入（`format_open_issues`）

```
- ISSUE:<id> 位置：<file:line> 问题：<bot 意见摘要>
  已有回复：d30049018「忽略该问题」
```

recheck prompt 判定规则追加：

```
若某条意见下已有 MR 作者/检视者/管理员的明确回复表示「忽略 / 非问题 / 不需要处理 / 误报」，
且回复未附新证据推翻，则判「不成立」，证据写明「依据作者回复：<原文摘要>」。
若回复表示「已修复」，仍须以代码证据为准，不得仅凭回复判已解决。
```

### 3.3 关键词兜底（双保险）

| 项 | 设计 |
|---|---|
| 强信号词 | `忽略该问题|忽略此问题|非问题|不是问题|不需要处理|无需处理|误报|可忽略`（线性正则） |
| 作用 | 仅在 prompt 中标注「（作者回复含忽略语义，强信号）」——**不直接关闭**（避免"这不是问题吗？"等否定语境误判） |
| 最终判定 | 仍由 agent 输出 `ISSUE:<id>|不成立`，bot 才 resolve |
| agent 未输出该条 | 不关闭（保守） |

### 3.4 回复来源白名单

| 来源 | 是否可作为关闭依据 |
|---|---|
| MR 作者（coordinator.mr_info.author_username / assignee） | ✅ |
| 检视触发者 / 群管理员（`mr_progress_allowed_by_group`） | ✅ |
| 其他群友 | ❌（仅作参考，不构成关闭依据） |

### 3.5 知识库联动（可选，见评审要点）

作者回复的忽略理由若属通用模式（如"该组件不渲染该属性"），**不自动写入** 服务经理Bot MR 知识库——由人工在群里确认后手动追加（避免自动污染）。

### 3.6 异常与安全

| 场景 | 处理 |
|---|---|
| 回复内容超长 | 摘要截断 150 字符 |
| 回复含"不是问题吗？"等疑问句 | 关键词仅作提示；最终由 agent 语义判定 |
| 作者回复"已修复"但代码未改 | prompt 明确"以代码证据为准" |
| 拉取失败 | 降级：无回复信息，正常重检（不关闭） |

---

## 四、需求 2 实现逻辑

### 4.1 旧复检 Note 识别

| 优先级 | 方式 |
|---|---|
| 1 | `state.mr_reviews[key].recheck_note_ids`（历史记录，需新增字段） |
| 2 | 兜底：`mr review list` 中 `individual_note=true` + `author=bot` + body 含「🔄 重新检视 #」 |

### 4.2 执行顺序（关键）

```
重检 agent 完成 → 解析结论 → [删除旧复检 Note] → 发新 Note（🔄#N）
```

- **必须先删后发**：避免新 Note 被误识别为"旧"而删除
- 删除前再次校验 `author == bot`（不触碰他人评论）
- 逐条 `mr review delete <mrId> --note-id <id> -y`，失败重试 1 次

### 4.3 边界

| 场景 | 处理 |
|---|---|
| 首检 Note | **保留**（无 🔄 标记，不匹配） |
| 删除失败（权限/网络） | 记日志，继续发新 Note（退化为并存） |
| 新 Note 发布失败 | 已删除旧 Note → 无 Note 残留；需在群内提示"评论写入失败"（复用现有产出失败提示） |
| 并发 | 同 MR 互斥（既有机制）保证不会并发删除/发布 |
| 历史遗留（🔄#1 等无 state 记录） | 兜底标记识别可清理 |

### 4.4 幂等与状态

- 新 Note 发布成功后，记录 `recheck_note_ids=[<新 note_id>]`（替换旧列表）
- 若发布失败，保留旧记录（下次重检再清）

---

## 五、影响分析

| 项 | 影响 |
|---|---|
| 现有功能 | 需求 1 仅增强 prompt 输入与判定规则（不改执行路径）；需求 2 新增删除动作（仅 bot 自己的复检 Note） |
| 数据 | state 新增 `recheck_note_ids`（list，向后兼容） |
| 配置 | 新增 `mr_recheck_note_overwrite`（bool，默认 true，L1）——可一键回退为"并存留痕" |
| 外部副作用 | 删除自己发的旧复检 Note（用户明确要求）；不触碰他人评论 |
| 回滚 | 配置置 false → 恢复并存；需求 1 由 prompt 规则控制（可移除规则） |

---

## 六、监控与日志

| 事件 | 日志 |
|---|---|
| 回复识别 | `[回复识别] mr=<repo#id> 意见=<id[:8]> 作者回复=<作者>「<摘要>」` |
| 判定关闭 | `[自动关闭] 依据作者回复关闭 discussion=<id[:8]>`（并入二十一章日志） |
| 删除旧 Note | `[复检覆盖] mr=<repo#id> 删除旧复检 Note=<ids> 成功=<n> 失败=<m>` |
| 新 Note | `[复检覆盖] 发布新 Note id=<id> seq=<N>` |

---

## 七、评审要点（待拍板）

| # | 要点 | 选项 | 推荐 |
|---|---|---|---|
| 1 | 作者回复判定方式 | A 仅关键词直判／B 仅 LLM（注入 prompt）／C 关键词提示 + LLM 最终判定 | **C**（避免否定语境误判，又不漏强信号） |
| 2 | 可作关闭依据的回复来源 | A 仅 MR 作者／B 作者 + 检视者 + 群管理员／C 任何人 | **B** |
| 3 | 忽略理由是否自动写知识库 | A 自动写／B 不自动（人工确认后手动追加） | **B** |
| 4 | 依据回复关闭后是否打勾表情（原 MR 消息） | A 打／B 不打 | **B**（重检 Note 已公示） |
| 5 | 复检 Note 覆盖范围 | A 仅旧复检 Note（保留首检）／B 所有 bot Note（含首检） | **A** |
| 6 | 旧 Note 识别 | A state 记录优先 + 🔄 标记兜底／B 仅 🔄 标记 | **A** |
| 7 | 删除失败处理 | A 记日志继续发新 Note（退化并存）／B 中止发布并提示 | **A** |
| 8 | 默认开关 `mr_recheck_note_overwrite` | A 默认开启／B 默认关闭 | **A** |

---

## 八、实施步骤（评审通过后）

1. `behavior.py`：`REPLY_IGNORE_RE`（关键词）、`format_open_issues` 增强（replies/reply_hint）、单测
2. `earobot._fetch_open_issues`：遍历全部 notes、提取回复、来源白名单过滤
3. `prompts/mr-review-recheck.md`：回复判定规则段
4. `earobot`：`_delete_old_recheck_notes(repo, mr_id, state_entry)`（list → 过滤 → delete → 统计）
5. 接线：`_execute_mr_output` 前调用删除；Note 发布后回写 `recheck_note_ids`
6. config：`mr_recheck_note_overwrite`（L1，默认 true）+ schema/dataclass/example
7. 测试：回复识别/来源过滤单测；Note 删除 mock；全量回归
8. 文档：configuration.md + 设计文档回写实施结果

预估工作量：1 人天。

> **存量补漏**：3265 的两条「忽略该问题」回复，评审通过后可一次性手动 resolve（或触发一次重检由新逻辑自动关闭）。

---

## 九、评审定案与实施结果（2026-11-19）

### 9.1 评审定案

| # | 要点 | 定案 |
|---|---|---|
| 1 | 回复判定方式 | **C**：关键词提示（强信号）+ LLM 最终判定 |
| 2 | 可作关闭依据的回复来源 | **B**：MR 作者 + 检视者 + 群管理员 |
| 3 | 忽略理由写知识库 | **自动写入** `prompts/_shared/mr-knowledge.md`（仅实质理由 ≥10 字；去重 + 上限 50） |
| 4 | 依据回复关闭后打勾表情 | **B**：不打（重检 Note 已公示） |
| 5 | 覆盖范围 | **A**：仅旧复检 Note（首检保留，固定 2 条） |
| 6 | 旧 Note 识别 | **A**：state.recheck_note_ids 优先 + 🔄 标记兜底 |
| 7 | 删除失败 | **A**：记日志继续发新 Note（退化并存） |
| 8 | `mr_recheck_note_overwrite` | **默认开启** |

### 9.2 实施结果

| 项 | 实现 |
|---|---|
| 回复提取 | `_fetch_open_issues` 遍历全部 notes，提取非 bot 回复（author+body，300 字截断）→ `replies` |
| 回复注入 | `format_open_issues` 渲染「已有回复：<作者>「<内容>」」，命中忽略词标注「（含忽略语义，强信号）」 |
| 判定规则 | recheck prompt 新增：作者/检视者/管理员的「忽略/非问题」回复可判不成立；「已修复」仍以代码为准；疑问句/其他人不构成依据 |
| 关闭执行 | 复用二十一章 resolve；判「不成立」时触发知识库写入 |
| 知识库 | `_record_ignore_reason`：仅回复 ≥10 字（实质理由）写入，格式 `- [MR <repo>#<id> <日期>] <理由>`；`append_mr_knowledge` 去重 + 上限 50 |
| Note 覆盖 | `_delete_old_recheck_notes`：state.recheck_note_ids 优先，兜底 🔄 标记 + author=bot；`mr review delete --note-id -y` 重试 2 次；在发新 Note **之前**执行 |
| Note 记录 | 发布成功后 `_latest_recheck_note_ids` 查回 note_id 写入 state（`_run_mr_review` 落盘改为合并保留字段） |
| 配置 | `mr_recheck_note_overwrite`（L1，默认 true）+ schema/dataclass/example/configuration.md |
| 测试 | 3 组单测（回复渲染/忽略正则/知识库去重+上限）；全量 271 绿 |
| 实盘验证 | 3265：拉取 2 条意见均带「忽略该问题」强信号；Note 识别正确（首检 146728484 保留、🔄#1 146733834 标记为待删） |
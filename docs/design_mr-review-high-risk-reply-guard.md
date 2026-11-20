# 三十章：高风险问题回复判定保护（防「非问题」糊弄）

> 状态：**v1.2 已实施（2026-11-20）**
> 关联：二十七章（作者回复 LLM 判定）、二十一章（自动关闭）、二十六章（位置级去重）

---

## 一、背景与问题

### 1.1 用户提出的场景

> 如果严重问题，MR 作者不修改代码，只回复个「非问题 / 忽略 / 暂不修改」，能在复检的时候糊弄过去吗？

**当前答案：能。**

### 1.2 现状链路

```
复检
  → _fetch_open_issues（未关闭意见，不含风险级别）
  → _judge_replies_llm（LLM 判作者回复语义）
  → _apply_reply_verdicts（NON_ISSUE + 作者回复 → 直接 resolve）
  → 关闭的意见从 open_issues 移除
  → 复检 agent 分析（看不到已关闭意见）
```

关键代码：

| 位置 | 现状 |
|---|---|
| `eabot/behavior.py:544` | `REPLY_CLOSABLE = ("NON_ISSUE",)`——唯一关闭条件，**无严重级别判断** |
| `earobot.py:3275` `_apply_reply_verdicts` | 只要 `NON_ISSUE` + 作者回复 → `_resolve_issue` |
| `earobot.py:3213` `_judge_replies_llm` | 目标为「所有有作者回复的未关闭意见」，不区分级别 |
| `prompts/mr-reply-judge.md` | `NON_ISSUE` 含「非问题/忽略/误报/不需要处理/已确认无需修改」；**未定义「暂不修改」** |

### 1.3 后果

| 作者回复 | 判定 | 结果 |
|---|---|---|
| 「非问题 / 忽略 / 误报」 | `NON_ISSUE` | **高风险也直接关闭**，代码未改 |
| 「暂不修改 / 以后再说」 | 未定义 | 可能 `DISCUSSION`（保持）或 `NON_ISSUE`（关闭），**不稳定** |
| 「已修复」 | `FIXED_CLAIM` | 不关闭，等代码证据（安全） |

高风险意见被关闭后：
- 复检 agent 不再看到该问题；
- 进度统计的 `unresolved=0` → MR 可能判「已闭环」；
- 作者无需改一行代码即可「通过」。

### 1.4 另一条隐藏路径

即使堵住 `_apply_reply_verdicts`，复检 agent 的 `ISSUE:<id>|不成立` 仍可能**仅凭作者回复**判不成立并关闭（`prompts/mr-review-recheck.md` 当前规则允许「依据作者回复判不成立」）。因此必须**同时**收紧 agent prompt。

---

## 二、目标与非目标

### 2.1 目标

1. **高风险问题不能仅凭作者回复关闭**：`high` / `medium_func` / `fail` 必须由**代码证据**或 **committer/管理员在 CodeHub 手动 resolve**；**`medium_func` 同样不允许作者回复直接关闭**。
2. 中低风险保持现有体验：作者明确「非问题/忽略」→ 可自动关闭。
3. 「暂不修改 / 以后再说 / 先放着」**不得**判为 `NON_ISSUE`，应保持 open。
4. 复检 agent 对高风险问题：作者回复非问题**不足以**判「不成立」，必须有代码证据。
5. 可配置、可回滚、有审计。

### 2.2 非目标

- 不追溯已关闭的历史意见。
- 不新增管理员审批工作流（先保留「管理员在 CodeHub 手动 resolve」作为兜底；审批命令可后续做）。
- 不改中低风险的回复判定体验。
- 不改 Discussion 的创建/去重/自动关闭的其他路径。

---

## 三、业务闭环推演

| 环节 | 现状 | 优化后 |
|---|---|---|
| 未关闭意见 | 不含风险级别 | 增加 `risk_level`（high/medium_func/medium/low/unknown） |
| 回复判定 | NON_ISSUE 一律可关 | NON_ISSUE 仍判定，但**是否执行关闭**由代码按级别决定 |
| 代码决策 | 无级别判断 | `auto_close_levels` 白名单；高风险 → 保留 |
| 复检 agent | 可能仅凭回复判不成立 | 高风险必须代码证据；「暂不修改」按未解决 |
| 关闭通道 | 回复判定 + agent 判定 | 中低风险：回复判定；高风险：agent 代码证据 / 管理员手动 |
| 进度 | 关闭即闭环 | 高风险未关闭 → 仍计未闭环 |

无阻断项。

---

## 四、方案选型

| 方案 | 做法 | 评价 |
|---|---|---|
| A | **级别白名单**：只有 medium/low/none 允许回复关闭；high/medium_func/fail 保留 | ✅ 推荐：最小改动，复用代码证据通道 |
| B | 高风险回复非问题 → 群内提示管理员确认，管理员命令后关闭 | ⚠️ 更严谨，但引入审批工作流，改动大 |
| C | 要求作者回复含实质证据（长度/代码引用） | ❌ 主观、易绕过（复制一段话即可） |
| D | 完全禁止回复关闭，所有意见都等代码证据 | ❌ 中低风险体验退化，误报无法快速闭环 |

**采用 A**，并同步收紧复检 agent 的高风险判定规则（B 作为后续可选增强）。

---

## 五、详细设计

### 5.1 为每条意见补充风险级别

`_fetch_open_issues` 返回值新增 `risk_level`：

| 来源 | 规则 |
|---|---|
| Discussion 正文首行 | 解析 `🔴 high risk` / `🟡 medium risk` / `🔵 low risk` |
| `mr_risks.json`（同 MR 产物） | 按 `(file_path, line)` 匹配；若为 `medium_func` → 覆盖为 `medium_func` |
| 都取不到 | `unknown` |

> `medium_func` 在 Discussion 正文里被归一显示为 `medium`，必须回查 `mr_risks.json` 才能识别。

### 5.2 关闭白名单

新增配置：

```json
"mr_reply_judge_auto_close_levels": ["medium", "low", "none"]
```

`_apply_reply_verdicts` 逻辑：

```python
auto_levels = set(_live("mr_reply_judge_auto_close_levels",
                        ["medium", "low", "none"]))
for did, v in verdicts.items():
    if v["verdict"] != "NON_ISSUE":
        continue
    it = by_id[did]
    level = str(it.get("risk_level") or "unknown").lower()
    if level not in auto_levels:
        # 高风险：不因作者回复关闭，保留给代码证据/管理员
        result["protected"] += 1
        audit(..., action="protected_level")
        print(f"[回复判定] 保留高风险意见 discussion={did[:8]} level={level}")
        continue
    ...  # 原有 resolve 逻辑
```

- `high` / `medium_func` / `fail` / `unknown` → **保留**（unknown 保守处理）。
- 保留的意见**不**从 `open_issues` 移除 → 复检 agent 能看到并复核代码。

### 5.3 复检 agent prompt 收紧

`prompts/mr-review-recheck.md`：

1. `format_open_issues` 输出增加级别标签：
   ```
   - ISSUE:<id> [high] 位置：... 问题：...
   ```
2. 新增规则：
   - **high / medium_func**：作者回复「非问题/忽略」**不足以**判 `不成立`；必须提供代码证据（文件:行 + 说明）。代码未变或无法证明 → `未解决` / `部分解决`。
   - **medium / low / none**：作者明确否定且无新证据 → 可判 `不成立`。
   - **「暂不修改 / 以后再说 / 先放着」**：不是否定，按 `未解决`（或 `部分解决`）处理。
3. `不成立` 的证据要求：必须写代码依据；仅写「依据作者回复」对高风险无效。

### 5.4 回复判定 prompt 收紧

`prompts/mr-reply-judge.md`：

- `NON_ISSUE` 仅限：明确否定（非问题/忽略/误报/无影响/不需要处理/已确认无需修改）。
- 新增明确排除：
  - 「暂不修改 / 以后再说 / 先放着 / 暂缓」→ `DISCUSSION`（defer，不是否定）。
  - 「已修复/改好了」→ `FIXED_CLAIM`（不关闭）。
  - 疑问句/反问 → `QUESTION`。
- 保守原则不变：模糊 → `DISCUSSION`。

**语义区分（为什么「暂不修改」不能判 NON_ISSUE）**：

| 作者回复 | 语义 | 判定 | 是否关闭 |
|---|---|---|---|
| 非问题 / 忽略 / 误报 / 无影响 | **否认问题存在** | `NON_ISSUE` | medium/low/none 可关；high/medium_func 保留 |
| 暂不修改 / 以后再说 / 先放着 / 暂缓 | **承认问题，但推迟处理** | `DISCUSSION` | **不关闭（所有级别）** |
| 已修复 / 改好了 | 声称已修复 | `FIXED_CLAIM` | 不关闭（等代码证据） |
| 这不是问题吗？ | 反问 | `QUESTION` | 不关闭 |

- 「暂不修改」不是「问题不存在」，而是「问题存在但这次不改」。如果判 `NON_ISSUE` 并关闭，等于把「未修复的真实问题」从 MR 上抹掉——这正是本章要堵的漏洞。
- 保持 open 的效果：MR 上仍能看到该问题；复检时 agent 会按代码证据判「未解决」；如果团队决定接受风险，由 **committer/管理员在 CodeHub 手动 resolve**，留下明确的人工决策记录。
- 如果作者确实认为问题不存在，应回复「非问题/误报/无影响」，而不是「暂不修改」；两者语义不同，系统区别处理。

### 5.5 群内/Note 透明化（可选但推荐）

复检产出时，对被保留的高风险意见增加一行提示：

```
⚠️ 以下高风险意见作者回复「非问题」，但代码未提供证据，保留待处理：
- [high] file:line
```

位置：
- 群内概要末尾（1 行）；
- Note 的「本轮已关闭的意见」段旁增加「保留待确认」段。

> 不新增独立消息，避免噪音；只在有保护项时出现。

### 5.6 committer / 管理员兜底

- **MR committer / 管理员**可直接在 CodeHub 上手动 resolve（现有能力）；bot 不代劳、不自动关闭。
- 作者回复「非问题」**不构成** high / medium_func 的关闭依据。
- 后续可选：新增命令 `@bot 忽略 <MR编号> <issueId>`（管理员确认后关闭）；本章不做。

---

## 六、配置设计

| Key | 默认 | 说明 |
|---|---|---|
| `mr_reply_judge_auto_close_levels` | `["medium","low","none"]` | 允许「作者回复 NON_ISSUE」自动关闭的级别；high/medium_func/fail/unknown 默认保留 |

- L1 热加载。
- 同步 `eabot/config.py`、`config.schema.json`、`config.example.json`、`docs/configuration.md`。
- **回滚**：设为 `["high","medium_func","medium","low","none","unknown"]` 恢复旧行为。

---

## 七、影响分析（迭代项目）

| 影响项 | 说明 |
|---|---|
| 行为变化 | 高风险问题不再因作者回复自动关闭；需代码证据或管理员手动 resolve |
| 中低风险 | 体验不变（NON_ISSUE 仍可关闭） |
| 复检 agent | 高风险 `不成立` 必须有代码证据；「暂不修改」按未解决 |
| 进度统计 | 高风险未关闭 → 仍计未闭环（更准确） |
| 历史数据 | 不追溯已关闭意见 |
| 配置 | 新增 1 个 key；回滚可恢复旧行为 |
| API/DB | 无变更 |
| 性能 | 无额外 LLM 调用；`mr_risks.json` 本地读取 |

---

## 八、失败与降级

| 场景 | 处理 |
|---|---|
| `mr_risks.json` 缺失 | 仅用 Discussion 正文级别；`medium_func` 无法识别时按 `medium` 处理（可配置为保守 unknown） |
| 正文级别解析失败 | `unknown` → 默认保留（保守） |
| 回复判定 LLM 失败 | 回退关键词（现有）；高风险仍受白名单保护 |
| 复检 agent 失败 | 意见保持 open（现有） |
| 配置值非法 | 回退默认 `["medium","low","none"]` |

---

## 九、日志与审计

```
[回复判定] 保留高风险意见 discussion=ac155c28 level=high（作者回复非问题，需代码证据）
[回复判定] 关闭 discussion=be9f2da0 level=medium 依据=作者回复「无影响」
[自动关闭] 判定=不成立:1,已解决:1,保留:2 ...
```

`logs/mr-reply-judge.jsonl` 增加字段：

```json
{"issue_id":"...","verdict":"NON_ISSUE","risk_level":"high",
 "action":"protected_level","evidence":"作者回复「非问题」"}
```

---

## 十、测试计划

### 10.1 单测

| 用例 | 预期 |
|---|---|
| high + NON_ISSUE + 作者回复 | **不关闭**（protected） |
| medium_func + NON_ISSUE | **不关闭** |
| medium/low/none + NON_ISSUE | 关闭（现有） |
| unknown + NON_ISSUE | 不关闭（保守） |
| `mr_risks.json` 中 medium_func 覆盖正文 medium | 识别为 medium_func → 不关闭 |
| `format_open_issues` 含 `[high]` | 输出正确 |
| 回复判定「暂不修改」 | `DISCUSSION`（不关闭） |

### 10.2 实盘回放

| 场景 | 预期 |
|---|---|
| 高风险意见 + 作者「非问题」+ 代码未改 | 意见保持 open；MR 仍判未闭环 |
| 高风险意见 + 作者「非问题」+ 代码已改 | agent 判已解决 → 关闭 |
| 中风险意见 + 作者「无影响」 | 关闭（现有行为） |
| 作者「暂不修改」 | 保持 open |

### 10.3 回归

- 全量单测（当前 317）全绿。
- 中低风险自动关闭不受影响。
- 复检 Note / 进度 / 定时摘要不受影响。

---

## 十一、评审要点（请拍板）

| # | 问题 | 推荐 |
|---|---|---|
| 1 | 受保护的级别 | **已定案：high / medium_func / fail / unknown 全部保护**（medium_func 不允许作者回复关闭） |
| 2 | 可自动关闭的级别 | **medium / low / none** |
| 3 | `unknown` 处理 | **保守保留**（不自动关闭） |
| 4 | 「暂不修改」语义 | **DISCUSSION（保持 open）** |
| 5 | 复检 agent 高风险 `不成立` | **必须有代码证据**，作者回复不算 |
| 6 | 兜底关闭 | **committer / 管理员在 CodeHub 手动 resolve**（本章不做审批命令） |
| 7 | 群内/Note 提示 | **保留项增加 1 行提示**（无保护项不显示） |

> 回滚方式已写在第六节（配置）和第七节（影响分析），不需要单独评审。

---

## 十二、评审结论（2026-11-20）

| 项 | 结论 |
|---|---|
| 受保护级别 | **high / medium_func / fail / unknown**（已定案） |
| medium_func 是否允许作者回复关闭 | **不允许**——与 high 一样，必须明确证据 / 修改代码 / committer 手工关闭 |
| 关闭条件 | 代码证据（agent 判已解决/不成立且有代码依据）或 **committer/管理员在 CodeHub 手动 resolve** |
| 作者回复「非问题/忽略/暂不修改」 | 对 high / medium_func **均不构成关闭依据** |
| 其余评审点 | 待确认（见第十一节 2~8） |

---

## 十三、实施清单（评审通过后）

| 步骤 | 文件 | 内容 |
|---|---|---|
| 1 | `earobot.py` `_fetch_open_issues` | 解析正文级别 + `mr_risks.json` 交叉识别 `medium_func` |
| 2 | `earobot.py` `_apply_reply_verdicts` | 级别白名单；保护项不关闭、写审计 |
| 3 | `eabot/behavior.py` `format_open_issues` | 输出 `[high]`/`[medium_func]` 标签 |
| 4 | `prompts/mr-reply-judge.md` | 「暂不修改」→ DISCUSSION；NON_ISSUE 范围收紧 |
| 5 | `prompts/mr-review-recheck.md` | 高风险必须代码证据；「暂不修改」按未解决 |
| 6 | 配置 | `mr_reply_judge_auto_close_levels` + schema/example/docs |
| 7 | 产出提示 | 群内概要/Note 增加「保留待确认」行 |
| 8 | 单测 | 10.1 全部用例 + golden prompt 更新 |
| 9 | 实盘 | 10.2 表格逐条验证 |

---

## 十四、实施记录（2026-11-20）

| 项 | 落地 |
|---|---|
| 级别解析 | `eabot/behavior.py`：`ISSUE_RISK_RE`、`PROTECTED_RISK_LEVELS`、`parse_issue_risk_level`（正文 + `mr_risks.json` 位置映射，识别 `medium_func`） |
| 意见数据 | `_fetch_open_issues` 新增 `risk_level`；`format_open_issues` 输出 `[high]`/`[medium_func]` 标签，并对高风险回复加提示 |
| 关闭白名单 | `_apply_reply_verdicts`：`mr_reply_judge_auto_close_levels` 白名单；保护项不关闭、写审计 `protected_level` |
| 配置 | `mr_reply_judge_auto_close_levels`（默认 `["medium","low","none"]`），L1 热加载 |
| Prompt | `mr-reply-judge.md`：暂不修改/以后再说 → DISCUSSION；`mr-review-recheck.md`：high/medium_func 不成立必须有代码证据 |
| 产出 | 群内概要增加「保留 N 条高风险意见」；Note 增加「⚠️ 保留待确认」段 |
| 本地化守护 | `mr-reviewer-localize` 第 7 项增加「保留待确认」检查；golden 已同步 |
| 单测 | **320 全绿**（新增 3 条） |

**实施中的修正**：

- 发现并修复了一处缩进问题：二十七章的「回复判定结果合并」块原本在 `elif task.is_recheck` 分支外，会导致部分复检在合并后继续落入 `else` 全量检视；已移入 recheck 分支内。
- `medium_func` 在 Discussion 正文里被归一为 `medium`，必须回查 `mr_risks.json` 才能识别；缺失时按正文级别（可能降级为 medium）。
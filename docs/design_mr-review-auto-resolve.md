# MR 重检自动关闭已解决 issue 设计方案（二十一章）

- 版本：v1.0（待评审）
- 日期：2026-11-19
- 前置：十八章（重新检视）、二十章（补触发）
- 背景：首检提出的 Discussion（行级 issue）由 bot 创建、assignee 为 MR 作者；**作者无法自行关闭**（需 MR 作者/有权限者操作，实际由 bot 创建的意见通常只能作者或维护者 resolve）。作者修复后触发重检，重检判定"已解决"的意见应被自动关闭，否则 MR 页面长期挂着过期意见（如 MR 172 的 4 条未解决意见中 2 条已部分/完全修复）。

---

## 一、需求与业务闭环

### 1.1 需求

| 场景 | 期望 |
|---|---|
| 首检提 issue → 作者修复 → 重检 | 重检判定"✅ 已解决"的 issue **自动 resolve**（关闭） |
| 重检判定"⚠️ 部分解决 / ❌ 未解决" | 保持 open（不误关） |
| 重检判定"不成立（误报）" | resolve（关闭并说明） |

### 1.2 技术事实（已核查）

| 项 | 结论 |
|---|---|
| "删除"评论 | ❌ CodeHub 不提供删除他人评论的 API——**只能 resolve（标记已解决）** |
| `codehub-cli mr review list <mrId>` | ✅ 返回 discussions：`id`、`notes`（正文）、`individual_note`（False=行级 issue）、`resolved`、位置、`author` |
| `codehub-cli mr review resolve <mrId> --discussion <id>` | ✅ 已实盘验证（MR 356，exit 0，返回 severity_cn） |
| 权限 | ✅ bot 账号可 resolve 自己创建的 Discussion |

### 1.3 业务闭环

```
重检前：拉取 unresolved 行级 issue（id/位置/正文/作者）
  → 注入 recheck prompt（带 issue_id）
  → agent 逐条判定并输出结构化行 ISSUE:<id>|状态|证据
  → bot 解析：已解决/不成立 → resolve；部分/未解决 → 保持
  → Note 中列出"本轮已关闭 N 条意见"（透明可追溯）
```

**无阻断级缺失**。

---

## 二、方案概述

### 2.1 核心思路：让 agent 直接引用 issue_id

不做"位置+语义"的事后匹配（易错），而是：

1. bot 在重检开始前拉取该 MR 的**未解决行级 issue 清单**（含 id）
2. 作为 prompt 变量注入（替换/补充现有 `history_summary` 的"历史发现"段）
3. recheck prompt 要求每条输出结构化判定行：

```
ISSUE:<discussion_id>|已解决|证据（文件:行 + 说明）
ISSUE:<discussion_id>|部分解决|证据
ISSUE:<discussion_id>|未解决|证据
ISSUE:<discussion_id>|不成立|证据
```

4. bot 解析 → 对 `已解决` / `不成立` 的 id 调 resolve

### 2.2 与十八章的关系

十八章重检已有"历史结论注入"（读 `mr_risks.json` 的摘要文本）。本章升级为**结构化注入**（带 issue_id），并新增 resolve 执行。两者兼容：`mr_risks.json` 仍用于风险摘要展示；issue 清单用于判定与关闭。

---

## 三、实现逻辑设计

### 3.1 数据获取（重检前）

| 步骤 | 实现 |
|---|---|
| 拉取 | `codehub-cli mr review list <mrId> -p <repo> --host green --format json`（timeout 20s） |
| 过滤 | `individual_note == False`（行级 issue）且 `resolved == False` 且 `author == bot 账号`（**只动自己提的**） |
| 提取 | `id`、位置（file_path + line）、正文首行（问题摘要） |
| 失败降级 | 拉取失败 → 跳过自动关闭（记日志），不影响检视主流程 |

### 3.2 prompt 注入

新增 prompt 变量 `open_issues`（结构化列表文本）：

```
历史未关闭意见（共 N 条，逐条判定并输出 ISSUE:<id>|状态|证据）：
- ISSUE:07e7f5db... 位置：src/api/x.js:70 问题：appall 接口契约需验证
- ISSUE:d10cd853... 位置：UserSearchServiceImpl.java:205 问题：preciseQuery 覆盖度
```

recheck prompt 追加输出规范：

```
逐条输出（每条一行，id 必须原样引用）：
ISSUE:<id>|已解决|证据
ISSUE:<id>|部分解决|证据
ISSUE:<id>|未解决|证据
ISSUE:<id>|不成立|证据
最后一行：RISK:<high|medium_func|medium|low|none>
```

### 3.3 解析与执行

| 步骤 | 实现 |
|---|---|
| 解析 | 正则 `^ISSUE:([0-9a-f]{8,64})\|(已解决|部分解决|未解决|不成立)\|(.+)$`（线性、无嵌套量词） |
| 校验 | id 必须出现在**注入的 open_issues 清单**中（防 agent 编造 id） |
| 执行 | 对 `已解决` 与 `不成立` 逐条 `codehub-cli mr review resolve <mrId> --discussion <id>`（timeout 20s） |
| 幂等 | 执行前检查 resolved 状态（清单已过滤）；失败重试 1 次，仍失败记日志跳过 |
| 统计 | 返回 `{resolved: N, kept: M, failed: K}` |

### 3.4 输出透明化

- **Note**：追加一段「本轮已关闭的意见（N 条）」列出 id 摘要 + 位置（可追溯）
- **群内概要**：追加「已自动关闭 N 条已解决意见」
- **WeLink 通知**：同上摘要

### 3.5 异常与安全

| 场景 | 处理 |
|---|---|
| 拉取 issue 清单失败 | 跳过自动关闭，正常检视（日志 WARN） |
| agent 未输出 ISSUE 行 | 不关闭任何意见（日志 WARN） |
| agent 输出未知 id | 忽略该行（防编造/误关） |
| resolve 失败（403/网络） | 重试 1 次 → 记日志跳过，不影响结论 |
| MR 已 merged | 平台拒绝写操作（403）→ 跳过并记 `merged_skip`（复用十六章降级逻辑） |
| **误判风险** | 只对"已解决/不成立 + 有证据"执行；"部分解决/未解决"一律不关；Note 公开列出关闭清单，人工可复核 |
| 权限 | 自动关闭**仅作用于 bot 自己创建的 Discussion**（author 过滤）——不触碰他人意见 |

---

## 四、影响分析

| 项 | 影响 |
|---|---|
| 现有功能 | 仅重检链路新增（首检不变）；resolve 是新增外部动作，失败不影响检视结论/产出 |
| prompt | `mr-review-recheck.md` 新增 `{{open_issues}}` 变量 + ISSUE 输出规范（首检 prompt 不变） |
| 数据 | 无 state 结构变更（resolve 结果写日志 + Note） |
| 外部副作用 | 自动关闭意见（外部可见）——严格限定"已解决/不成立 + 有证据 + bot 自己提的"，且 Note 公示 |
| 回滚 | 配置 `mr_auto_resolve_issues=false` 一键关闭（默认 **true**，评审要点 6 定案） |

---

## 五、监控与日志

| 事件 | 日志 |
|---|---|
| 拉取清单 | `[自动关闭] 拉取未关闭意见 mr=<repo#id> 共=<N> 条（bot 提的=<M>）` |
| 判定解析 | `[自动关闭] 解析判定 已解决=<a> 不成立=<b> 部分=<c> 未解决=<d>` |
| 执行结果 | `[自动关闭] resolve 成功=<x> 失败=<y> 跳过=<z>` |
| 异常 | `[自动关闭] 拉取失败/解析失败/resolve 失败: <原因>` |

---

## 六、评审要点（已定案 2026-11-19，按推荐项）

| # | 要点 | 选项 | 定案 |
|---|---|---|---|
| 1 | 关闭方式 | A resolve（标记已解决）／B 删除 | **A**（平台无删除 API，唯一可行） |
| 2 | 判定来源 | A agent 结构化输出 ISSUE:<id>\|状态（注入 id）／B bot 按位置+语义事后匹配 | **A**（更可靠，id 不会错配） |
| 3 | "不成立（误报）"是否也关闭 | A 关闭／B 保持 open | **A**（误报留着是噪音） |
| 4 | "部分解决"是否关闭 | A 保持 open／B 关闭 | **A**（保守） |
| 5 | 关闭范围 | A 仅 bot 自己创建的 Discussion／B 所有未解决 | **A**（不能动他人意见） |
| 6 | 默认开关 | A 默认开启／B 默认关闭 | **A**（价值明确，且保护充分：id 校验+仅已解决+Note 公示） |
| 7 | 关闭后在 Note 公示清单 | A 公示／B 不公示 | **A**（可追溯，人工可复核） |

> 状态：**已实施并验证**（2026-11-19）。

## 八、实施结果（2026-11-19）

| 项 | 实现 |
|---|---|
| prompt | `prompts/mr-review-recheck.md` 新增 `{{open_issues}}` 段 + ISSUE 判定输出规范（状态枚举 + id 原样引用 + 证据不足判部分解决） |
| 纯函数 | `eabot/behavior.py`：`ISSUE_VERDICT_RE`、`parse_issue_verdicts(text, valid_ids)`（id 白名单校验防编造）、`format_open_issues(issues)` |
| 拉取 | `earobot._fetch_open_issues(repo, mr_id)`：codehub-cli review list → 过滤行级未关闭 + **仅 bot 自己创建**（notes[0].author==self_sender）；位置取 `position.new_path/new_line`（note.file_path 常为 None，实盘修正） |
| 执行 | `earobot._resolve_issue`（`mr review resolve`，重试 1 次）+ `_auto_resolve_issues`（解析→仅「已解决/不成立」→ resolve→统计） |
| 接线 | `_run_mr_review` 重检分支：拉取→注入→解析→执行；结果写 coordinator.auto_resolved（供 Note 渲染）+ 群内概要追加「已自动关闭 N 条」 |
| Note 公示 | skill `mr_note_poster.build_note_content` 渲染「✅ 本轮已关闭的意见（N 条）」段（id 前 8 位 + 位置） |
| 配置 | `mr_auto_resolve_issues`（L1，默认 true）+ schema/dataclass/example/configuration.md |
| 测试 | 3 组单测（解析+过滤编造 id+格式渲染）；全量 268 绿 |
| 实盘验证 | MR 3265 拉取到 3 条未关闭意见（bot 提的），位置正确渲染（svg-icon/main.vue:6 等）；解析模拟判定通过（未执行真实 resolve，等下次重检自动生效） |

**遗留说明**：本次未对历史 MR 做批量补关闭（仅后续重检自动生效）；如需清理存量，可逐个触发重检。

---

## 七、实施步骤（评审通过后）

1. `prompts/mr-review-recheck.md`：新增 `{{open_issues}}` + ISSUE 输出规范
2. earobot.py：`_fetch_open_issues(repo, mr_id)`（codehub-cli 拉取 + 过滤 + 降级）
3. earobot.py：`_parse_issue_verdicts(text, valid_ids)` 纯函数（解析 + id 校验）
4. earobot.py：`_auto_resolve_issues(repo, mr_id, verdicts)`（resolve + 重试 + 统计）
5. 接线：`_run_mr_review` 重检分支（拉取 → 注入 → 解析 → 执行 → 结果并入 Note/概要/通知）
6. config：`mr_auto_resolve_issues`（bool，默认 true，L1）+ schema/example
7. 测试：解析纯函数单测（含编造 id / 未知状态 / 无 ISSUE 行）+ 拉取/执行 mock
8. 文档：configuration.md + 设计文档回写实施结果

预估工作量：1 人天。
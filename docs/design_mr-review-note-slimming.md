# 二十八章：MR 检视汇总 Note 瘦身（去重复述）

> 状态：**v1.1 已实施（2026-11-20）**
> 关联：二十一章（自动关闭）、二十二章（Note 覆盖）、二十六章（位置级去重）

---

## 一、背景与事实核查

### 1.1 用户问题

以 MR 1362 为例，bot 已经基于代码行写了精确的行级意见，但同时又发了一条长篇汇总评论，
内容与行级意见**逐字重复**：

> “你都已经在下面基于代码行写了非常精确和有针对性的检视意见了，那么这个还有必要长篇大论吗？”

### 1.2 1362 的三类产物（实测）

| 链接锚点 | 类型 | 是否有位置 | 长度 | 内容 |
|---|---|---|---|---|
| `note_87ae4089…` | **Note（全局评论）** | 无 | **1330 字符** | 结论 + 风险等级 + 「检视风险详情（共 2 项）」完整描述/消减措施 |
| `note_ac155c28…` | **Discussion（行级意见）** | `ApprovalFormUtils.java:103` | 556 字符 | 中风险：问题描述 + 消减措施（与上面第 1 项**重复**） |
| `note_472ebc76…` | **Note（独立全局评论）** | 无 | 345 字符 | 低风险：单测缺失（与上面第 2 项**重复**） |

**结论**：

- `87ae4089` 是 **Note**（type=null，无 position），不是 Discussion。
- `ac155c28` 是 **Discussion**（type=DiffNote，有 position）。
- `472ebc76` 是**独立 Note**（type=null，无 position），是低风险项的独立评论；当前
  `send_discussion_level` 默认 `high,medium`，低风险**本不该**再单独发评论——该条属历史遗留产物。

### 1.3 根因

`mr_note_poster.py` 的 `_format_risks_section()` 把 `analysis_stage2.json` 的**全部风险**
（high/medium/low）完整渲染进 Note；而 `mr_discussion_poster.py` 又按
`send_discussion_level` 把 high/medium 作为行级 Discussion 再发一遍。

**同一份内容被渲染两次**：一次在 Note（全局），一次在代码行（行级）。

---

## 二、目标与非目标

### 2.1 目标

1. Note 回归「**结论 + 索引 + 非行级风险详情**」，不再复述行级意见的完整描述/消减措施。
2. 行级意见（Discussion）保持现状：精确、有位置、可 resolve。
3. 不在代码行上的风险（低风险 / 无有效位置）**不丢失**，仍可在 Note 中看到完整详情。
4. 兼容复检 Note 复用（PUT 覆盖同一条），内容变短不影响机制。
5. 可配置、可回滚（一键恢复当前“长篇”行为）。

### 2.2 非目标

- 不改 Discussion 的提交逻辑、阈值、去重、自动关闭。
- 不删除历史遗留的独立风险 Note（有作者回复，平台也不允许删除）。
- 不改群内概要 / 作者通知的文案（另行评估）。
- 不引入新的外部服务。

---

## 三、业务闭环推演

| 环节 | 现状 | 优化后 |
|---|---|---|
| 数据源 | `analysis_stage2.json`（全部风险）+ `mr_risks.json`（Discussion 用） | 不变 |
| 行级意见 | high/medium + 有位置 → Discussion | 不变 |
| 汇总 Note | 全部风险完整渲染 | 行级风险只留一行索引；非行级风险保留完整详情 |
| 作者阅读 | Note 与行级意见重复 | Note 快速看结论/索引；细节在代码行 |
| 复检 | PUT 覆盖同一条 Note | 不变（内容更短） |
| 失败兜底 | 部分产出失败在群内标注 | 不变；Discussion 失败时 Note 索引仍指向该行（重检会重试） |

无阻断项。

---

## 四、方案选型

| 方案 | 做法 | 评价 |
|---|---|---|
| A | 删除汇总 Note，只保留行级意见 | ❌ 无行级意见时（低风险/无位置/无问题）MR 上没有任何检视痕迹；作者会以为没检视 |
| B | Note 只保留标题 + 结论，不列任何风险 | ❌ 低风险/无位置风险丢失；不符合“信息不丢失” |
| **C** | **Note = 结论 + 计数 + 行级风险一行索引 + 非行级风险完整详情** | ✅ **推荐**：去重、不丢信息、改动小 |
| D | 保留 Note 全文，但把行级意见改短 | ❌ 行级意见需要精确；且仍重复 |
| E | 调换顺序（先 Discussion 后 Note），按实际提交结果渲染 | ⚠️ 可拿到真实结果，但要改事务顺序与失败语义，风险大 |

**采用 C**，并提供 `full`（当前行为）/ `summary`（最简）两档用于对比与回滚。

---

## 五、详细设计

### 5.1 判定「已作为行级意见提交」

与 `mr_discussion_poster.py` 完全一致，**纯规则计算**（不依赖实际提交结果）：

```
line_posted(risk) =
    normalize(risk.risk_level) ∈ send_discussion_level
    AND risk.file_path 非空
    AND risk.line_number 可解析为正整数
```

- `send_discussion_level` 读取 skill 配置 `~/.mr-reviewer/config.json`（默认 `["high","medium"]`）。
- 若该风险在 Discussion 阶段因“已有相同指纹”被跳过：说明历史上已有一模一样的行级意见，
  Note 的索引仍然有效。
- 若 Discussion 提交失败：群内概要会标注“部分产出失败”，下次复检会重试；Note 索引指向该行，
  不影响作者定位。

### 5.2 三种渲染模式

新增配置 `mr_note_detail_mode`：

| 模式 | Note 内容 | 用途 |
|---|---|---|
| `auto`（默认） | 结论 + 计数 + 行级风险**一行索引** + 非行级风险**完整详情** | 推荐 |
| `full` | 当前行为（全部风险完整详情） | 回滚 / 对照 |
| `summary` | 结论 + 计数（不列任何风险） | 极简，适合风险很多的仓库 |

### 5.3 `auto` 模式渲染规则

```
✅ MR代码检视完成（🔄 重新检视 #N）
🔗 <url>
MR标题：<title>

⚡ 风险等级：🟡 medium

共 N 项：🔴 a / 🟡 b / 🔵 c；其中 M 条已作为行级意见提交

## 行级意见索引（M 条）
- 【🟡 中风险-1】`file:line` —— 已提交行级意见（见该行评论）
- 【🟡 中风险-2】`file:line` —— 已提交行级意见（见该行评论）

## 未提交行级意见的详情（K 项）
- **【🔵 低风险-3】<problem>**
  - 位置：`file:line`
  - 描述：<description>
  - 消减措施：<mitigation>
```

规则：

1. 计数：按 high/medium/low 分别统计。
2. `M` = `line_posted` 为真的风险数；`K` = 其余风险数。
3. 行级索引只输出：级别标签 + `problem`（截断 60 字）+ 位置 + 固定文案
   「已提交行级意见（见该行评论）」。**不输出 description / mitigation**。
4. 非行级详情：保持现有完整字段（problem/位置/描述/消减措施）。
5. 若 `M=0`，省略「行级意见索引」段；若 `K=0`，省略「未提交行级意见的详情」段。
6. 无任何风险：只保留结论行（与当前一致）。
7. 复检的「✅ 本轮已关闭的意见」段、footer（Powered By / 模型）保持不变。

### 5.4 条数上限

`mr_note_max_items`（默认 20）：

- 行级索引最多列 20 条，超出输出 `… 其余 X 条行级意见见代码行`。
- 非行级详情最多列 20 条，超出输出 `… 其余 X 条未展开`。
- 目的：极端情况下避免 Note 再次变成长篇。

### 5.5 1362 优化前后对比

| 项 | 优化前 | 优化后（auto） |
|---|---|---|
| Note 长度 | 1330 字符 | 约 500–600 字符 |
| 中风险 | Note 全文 + Discussion 全文（重复） | Note 一行索引 + Discussion 全文 |
| 低风险 | Note 全文 + 独立 Note 全文（重复） | Note 全文（仅此一处） |
| 作者阅读路径 | 两处读同样内容 | 结论/索引 → 需要时点进行级意见 |

### 5.6 历史遗留的独立风险 Note

`472ebc76`（低风险独立 Note）是旧版本/旧配置产物。当前 Discussion 阈值已排除 low，
新流程**不会再产生**这类评论。

处理建议：**不自动删除**——它下面有作者回复，平台也不允许删除（HTTP 405）；
它不影响新流程，保留即可。

---

## 六、配置设计

| Key | 默认 | 说明 |
|---|---|---|
| `mr_note_detail_mode` | `auto` | `auto` / `full` / `summary` |
| `mr_note_max_items` | `20` | 索引/详情各自的最大条数 |

- L1 热加载，改配置约 5 秒生效。
- 同步更新 `eabot_config/config.schema.json`、`config.example.json`、`docs/configuration.md`。

---

## 七、实现设计

### 7.1 改动点

| 文件 | 改动 |
|---|---|
| `~/.cac/skills/mr-reviewer/scripts/4-submit-review/mr_note_poster.py` | `build_note_content(..., note_mode, max_items)`；`_format_risks_section(...)` 支持三模式；CLI 新增 `--noteMode` / `--maxItems` |
| `earobot.py` `_do_note` | 追加 `--noteMode`（读 `mr_note_detail_mode`）与 `--maxItems`（读 `mr_note_max_items`） |
| `eabot/config.py` / schema / config.json / example | 新增 2 个配置 |
| `mr-reviewer-localize` skill | 新增第 15 项适配检查（Note 瘦身逻辑，防 skill 升级覆盖） |
| 文档 | `docs/configuration.md`、`docs/README-mr-review.md` |

### 7.2 伪代码

```python
def _format_risks_section(stage2, mode="auto", levels=("high","medium"), max_items=20):
    all_risks = [(lvl, r) for lvl, key in (("high","high_risks"), ...) for r in stage2.get(key) or []]
    total = len(all_risks)
    if mode == "full":
        return _render_full(all_risks, max_items)
    counts = Counter(lvl for lvl, _ in all_risks)
    header = f"共 {total} 项：🔴 {counts['high']} / 🟡 {counts['medium']} / 🔵 {counts['low']}"
    if mode == "summary":
        return header
    posted = [(lvl, r) for lvl, r in all_risks if _line_posted(lvl, r, levels)]
    others = [(lvl, r) for lvl, r in all_risks if not _line_posted(lvl, r, levels)]
    ...  # 索引 + 非行级详情
```

### 7.3 兼容与幂等

- 复检 Note 复用（`--noteId` PUT）不变；旧 Note 会被新内容覆盖。
- 首检 Note 保留；不涉及删除。
- 失败不影响 Discussion/通知步骤。

---

## 八、影响分析（迭代项目）

| 影响项 | 说明 |
|---|---|
| 行为变化 | 仅 Note 渲染；Discussion/通知/表情/进度统计不变 |
| 信息完整性 | 行级风险详情仍在 Discussion；非行级风险详情仍在 Note；无丢失 |
| 复检 | Note 内容变短，PUT 覆盖同一条；历史摘要/风险过滤不受影响 |
| 自动关闭 | 不受影响（基于 Discussion id 与回复判定） |
| 配置 | 新增 2 个 key，均有默认值；旧配置无需改 |
| API/DB | 无变更 |
| 回滚 | `mr_note_detail_mode=full` 立即恢复当前行为 |
| 风险 | Discussion 失败时 Note 无完整详情 → 群内已标注“部分产出失败”，下次复检重试 |

---

## 九、失败与降级

| 场景 | 处理 |
|---|---|
| `analysis_stage2.json` 缺失 | Note 只输出结论（现有行为） |
| `send_discussion_level` 读取失败 | 回退 `["high","medium"]` |
| 风险字段缺失（无 file/line） | 归入“未提交行级意见的详情” |
| Note 模式值非法 | 回退 `auto` |
| Note 提交失败 | 事务步骤失败，下次复检重做（现有） |

---

## 十、测试计划

### 10.1 单测（skill 脚本内可独立运行）

| 用例 | 预期 |
|---|---|
| `auto` + 1 中风险（有位置）+ 1 低风险 | 中风险仅索引；低风险完整详情 |
| `auto` + 2 高风险（有位置） | 两条索引，无详情段 |
| `auto` + 1 中风险（无行号） | 归入详情段 |
| `auto` + 0 风险 | 仅结论行 |
| `full` | 与当前输出一致（回归基线） |
| `summary` | 仅计数行 |
| `max_items=1` + 3 条 | 1 条 + “其余 2 条” |
| 非法 mode | 回退 auto |

### 10.2 实盘回放

| MR | 预期 |
|---|---|
| 1362 | Note 约 500–600 字符；中风险一行索引；低风险完整详情 |
| 171 | 复检 Note 变短；已关闭意见段保留；行级意见不受影响 |
| 173 | 同上 |

### 10.3 回归

- 全量单测（当前 294）全绿。
- 首检/复检 Note 均正常发布；`[NOTE_ID]` 记录正常。
- 复检 PUT 覆盖正常。

---

## 十一、评审要点（请拍板）

| # | 问题 | 推荐 |
|---|---|---|
| 1 | 汇总 Note 是否保留 | **保留**（无行级意见时是唯一检视痕迹） |
| 2 | 行级风险在 Note 中的呈现 | **一行索引**（级别+问题摘要+位置+“已提交行级意见”） |
| 3 | 非行级风险（低风险/无位置） | **Note 保留完整详情**（唯一载体） |
| 4 | 默认模式 | **`auto`**；保留 `full`/`summary` |
| 5 | “已提交行级意见”的判定依据 | **按 `send_discussion_level` + 位置规则预判**（不改事务顺序） |
| 6 | 条数上限 | **20**（索引/详情各自） |
| 7 | 历史独立低风险 Note | **不自动删除**（有回复、平台限制） |
| 8 | 是否纳入 `mr-reviewer-localize` | **是**（防 skill 升级覆盖） |

---

## 十二、实施清单（评审通过后）

| 步骤 | 文件 | 内容 |
|---|---|---|
| 1 | `mr_note_poster.py` | 三模式渲染 + CLI 参数 |
| 2 | `earobot.py` | `_do_note` 传 `--noteMode` / `--maxItems` |
| 3 | `eabot/config.py` / schema / config.json / example | 新增 2 个配置 |
| 4 | `mr-reviewer-localize` | 第 15 项适配检查 + golden 同步 |
| 5 | `tests/` 或 skill 自测脚本 | 10.1 全部用例 |
| 6 | 文档 | configuration.md / README-mr-review.md |
| 7 | 实盘 | 1362 复检，确认 Note 长度与内容 |

---

## 十三、实施记录（2026-11-20）

| 项 | 落地 |
|---|---|
| 渲染 | `mr_note_poster.py`：`note_mode`（auto/full/summary）+ `_line_posted` + 索引/详情分段 + `max_items` 截断 |
| CLI | `--noteMode` / `--maxItems` |
| 编排 | `earobot._do_note` 传 `--noteMode`（`mr_note_detail_mode`）与 `--maxItems`（`mr_note_max_items`） |
| 配置 | `mr_note_detail_mode`（默认 auto）、`mr_note_max_items`（默认 20），L1 热加载 |
| 单测 | 299 全绿（新增 5 条 Note 瘦身用例） |
| 实盘渲染 | MR 1362：auto **933 字符**（原 full **1330**）；行级风险的描述/消减不再重复 |
| 本地化守护 | `mr-reviewer-localize` 扩到 **16 项**（新增第 16 项 Note 瘦身），golden 已同步 |

**实施中的修正**：

- stage2 条目内可能没有 `risk_level`，等级以分组键（high_risks/medium_risks/low_risks）为准 → `_line_posted(..., level)` 显式传入。
- 测试动态加载 skill 模块时，模块会替换 `sys.stdout`；恢复后必须 `detach()`，否则包装器被 GC 时关闭底层 buffer，导致后续测试 I/O 失败。
- 测试加载后清理模块插入的 `sys.path`（`scripts/common`），避免污染其他测试。
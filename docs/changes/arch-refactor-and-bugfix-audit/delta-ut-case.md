# 架构重构与存量 Bug 治理（arch-refactor-and-bugfix-audit）单元测试用例

> 基于 delta-spec/delta-design/validation-design 生成，完成后合并到对应子模块的单元测试清单。
> 本版基于 ch35 提交后（a3b400b）最新代码与最新版上游产物（delta-spec/delta-design/validation-design 均为 ch35 后口径）生成，为此变更 UT 用例的最终版首产。
> 测试体系口径（validation-design §4 交叉核验）：**unittest**（`python -m unittest discover -s tests`），337 项基线全绿；新增用例沿用既有风格——模块内 `unittest.TestCase` + `_Env` 临时目录 fixture（test_config.py 模式）+ 纯函数直接导入断言（test_behavior_module.py 模式）+ `unittest.mock`（patch/Mock/AsyncMock）。现有用例不删不弱化，只增补（qaAnswers 拍板）。

---

## 0 设计与需求一致性声明

> **核心约束（specone 对齐）**：测试意图与业务规则来源于 delta-spec 功能规则与 delta-design 接口契约，**禁止直接按实现代码推导测试意图与业务规则**；实现代码仅用于校准签名与补充未覆盖分支（实现与需求不一致时修改实现代码，不修改用例意图）。

### 0.1 需求来源映射

| 被测单元 | 关联需求 | 关联设计 | 需求原文摘录 | 设计契约摘录 |
|----------|----------|----------|--------------|--------------|
| 意图路由分发（classify_intent/match_command） | UC002 规则 3 | DD-002 6.1.1、§3 MODIFIED（intent routing 迁移） | "对外行为契约（群消息响应…）重构前后行为完全一致" | "签名不变，仅搬迁；入口层不直接绕过路由层调用行为实现细节" |
| 高风险回复保护（PROTECTED_RISK_LEVELS） | UC002 规则 3 / §8 约束 | DD-004 6.1.1（protection） | "MR 检视流程（含 high/medium_func/fail/unknown 四级高风险回复保护）…均须与变更前一致" | "high/medium_func 需代码证据/人工关闭的保护规则不变" |
| FAQ 命中（load_all_kb/answer_question） | UC002 规则 3 / UC003 规则 3 | DD-004 6.1.1（faq + mtime 缓存） | "FAQ 知识库命中…重构前后逐项一致" | "`load_all_kb` 治理为 mtime 缓存…行为等价：读语义不变；配套单测验证缓存命中/失效路径" |
| 白名单权限（真@才应答/7 群+6 群白名单） | UC002 规则 3 / §4.5 / KB-01、KB-11 | DD-002 P2、DD-006 修复纪律 | "真@才应答、7 群响应 + 6 群内部白名单（MR 红线豁免）" | "权限行为不变；修复纪律：权限行为不变" |
| ch35 补检扫描（_classify_resume_scan 等） | UC001 规则 1/2/3 / UC002 规则 3 / KB-04~KB-06 | DD-003 6.1.1（六条行为不变式清单） | "四类 state 判定…单轮上限 3…引用原消息回执…静默降级" | "不变式 1~6：触发/判定路由/单轮上限/回执模板/幂等截断 100/三级降级" |
| 网关残留清理（_cleanup_stale_gateways） | UC001 规则 4 / KB-07 | DD-005 6.1.1 | "仅清理残留实例，正常实例保留" | "仅杀同名 `WeLinkBot_3.0.4.0.exe` 且非 4080 端口 owner 的 PID、任一解析失败打印不阻塞" |
| eabot/ 架构约束（禁 import earobot） | UC002 规则 2 / KB-追溯兜底 | DD-002 §1/§2 P1、DD-101 | "不存在循环依赖，入口层不直接绕过路由层调用行为实现细节" | "`eabot/` 包内任何模块不得 `import earobot`，以测试断言固化" |
| STATE 受控访问（state.update） | UC003 规则 3 / KB-13 | DD-003 6.1.1（并发竞争治理）、DD-101 | "时序竞争——含 ch35 补检扫描与消息处理的并发…消除隐患且对外行为与结果不变" | "`eabot/state.py` 提供 `state.update(key, fn)` 受控变更入口（单一异步锁串行化写-落盘）" |
| ConfigLoader schema 缓存 | UC003 规则 3 | DD-006 6.1.1（性能/时序锚点）/ 6.1.4 | "排查发现性能隐患（重复 IO…）…消除隐患且对外行为不变" | "schema 解析不重复：排查确认后按 mtime 缓存 schema 验证结果" |
| behavior.py IO 异常路径 | UC003 规则 1 | DD-006 6.1.1（异常处理锚点）、DD-101 异常策略 | "该路径异常被正确捕获并按既有降级策略处理，不中断主流程，且有单测覆盖" | "IO/网络边界必须 try/except + 日志，禁止裸 except（P3）" |
| `_live("mr_replay_on_startup", False)` 兜底不对称 | UC003 规则 4（配置一致性）/ 7.5 AC-04 | DD-006 6.1.1（配置一致性锚点） | "排查发现配置项默认值与文档、代码行为不一致…三者一致" | "四源核对；AC-04 已登记为 UC003 配置一致性排查锚点" |

### 0.2 一致性自检清单

- [x] 每个 DTC 的断言验证具体预期值，来源标注为 spec 规则编号（非实现代码）
- [x] 用例类型（ADDED/MODIFIED/REMOVED）与 delta-design 方法变更操作类型一致（本变更为重构+治理：迁移函数用例为 MODIFIED——迁移后 import 路径/归属更新、断言不变；新增治理点用例为 ADDED；无 REMOVED）
- [x] 被测方法签名与 delta-design 类设计一致（实现代码已存在时以实际签名为准并标注差异：`_classify_resume_scan(entry, pending_steps)` 等当前签名与 DD-003 迁移表一致）
- [x] 异常路径用例关联 delta-design 异常场景设计（DD-003 三级降级、DD-005 集成故障应对、DD-006 异常处理锚点）
- [x] 实现代码与用例意图冲突时已在"风险点"记录并标记需修改实现（见 §9：AC-04 兜底不对称、`_recent` 无淘汰为登记排查项，未拍板不改实现）

---

## 1 测试策略

- **测试框架**：Python **unittest** + `unittest.mock`（patch/Mock/AsyncMock）；执行命令 `python -m unittest discover -s tests`（与 validation-design §4 实测口径一致，qaAnswers 中"pytest"表述以实测 unittest 为准）
- **测试起点**：从 spec 行为不变式与设计契约出发，不从实现代码分支推导；实现代码仅校准签名（如 `classify({"status": "running"}, None) == "resume"` 的预期值来自 UC001 规则 1，而非代码分支本身）
- **三层验证落位**（validation-design §5）：基线 337 项（既有，不动）→ 步进回归（每步迁移后全量跑，用例本身即回归载体）→ 修复点验证（本清单 ADDED 用例）
- **风格约定**（与 tests/ 现状一致）：纯函数直接导入断言；IO 函数用 `_Env` 临时目录 + mock；接线类断言沿用源码文本检查（`ROOT.joinpath("earobot.py").read_text()`）作为过渡手段，迁移后改为对新模块文件的同款检查
- **现有用例不删不弱化，只增补**（qaAnswers 拍板；delta-design §10 迁移纪律"不得改测试迁就"）

## 2 被测单元清单

> 归属列为**迁移后目标归属**（DD-003/004/005 迁移表）；迁移前测试写法与迁移后一致（仅 import 路径变化），实施阶段按步序①~⑦逐步切换 import 并保持 337+新增全绿。

| 被测类/模块 | 完整限定名 | 所属模块/层 | 被测方法 | 实现状态 | 用例类型 | 关联spec | 关联UC | 测试决策 | 决策原因 |
|--------|-----------|-------------|----------|----------|---------|---------|--------|---------|---------|
| intent 路由 | earobot（→ eabot/intent/classify.py） | 路由层 | `classify_intent` / `match_command` / `match_chitchat` | 已实现 | MODIFIED | UC002 规则 3 | UC002 | 需要测试 | 行为不变式核心：分发行为重构前后一致（KB-01） |
| MR 高风险保护 | earobot（→ eabot/mr_review/protection.py） | 业务域/mr-review | `PROTECTED_RISK_LEVELS` 口径及保护判定 | 已实现 | MODIFIED | UC002 §8 | UC002 | 需要测试 | 四级口径 high/medium_func/fail/unknown 不变（KB-02） |
| FAQ | earobot（→ eabot/mr_review/faq.py） | 业务域/mr-review | `load_all_kb` / `answer_question` | 已实现 | MODIFIED+ADDED | UC002 规则 3 / UC003 规则 3 | UC002/UC003 | 需要测试 | 命中行为不变 + mtime 缓存治理新增验证（KB-03/KB-13） |
| 白名单权限 | earobot / eabot（session+config） | 路由/基础设施 | 群白名单与真@判定路径 | 已实现 | MODIFIED | UC002 §4.5 | UC002 | 需要测试 | 权限行为不变，修复不得触碰（KB-01/KB-11） |
| 补检扫描 | earobot（→ eabot/mr_review/resume.py） | 业务域/mr-review | `_classify_resume_scan` / `_replay_scan_on_startup` / `_handle_mr_replay_cmd` | 已实现 | MODIFIED | UC001 规则 1/2/3 | UC001/UC002 | 需要测试 | ch35 行为不变式专项（KB-04~KB-06） |
| 网关历史查询 | earobot（→ eabot/gateway.py） | 支撑域/gateway | `_query_group_history` | 已实现 | MODIFIED | UC001 规则 3 | UC001/UC003 | 需要测试 | 三级降级静默返回 []（KB-08） |
| 网关清理 | earobot（→ eabot/gateway.py） | 支撑域/gateway | `_cleanup_stale_gateways` | 已实现 | MODIFIED | UC001 规则 4 | UC001/UC002 | 需要测试 | 不误杀正常实例（KB-07） |
| 架构约束断言 | 新测试文件（test_architecture.py） | 全局 | eabot/**/*.py import 扫描 | 未实现-design-derived | ADDED | UC002 规则 2 | UC002 | 需要测试 | DD-002 P1"以测试断言固化" |
| STATE 受控访问 | eabot/state.py（新建） | 支撑域/state | `state.update(key, fn)` | 未实现-design-derived | ADDED | UC003 规则 3 | UC003 | 需要测试 | 丢失更新治理验证（KB-13、DD-003 并发治理） |
| ConfigLoader | eabot/config.py | 支撑域/config | schema 加载/`_validate` 缓存 | 已实现（缓存未实现） | ADDED | UC003 规则 3 | UC003 | 需要测试 | schema 重复读治理验证（DD-006 性能锚点） |
| behavior | eabot/behavior.py | 业务域/behavior | IO 触达函数异常路径 | 已实现 | ADDED | UC003 规则 1 | UC003 | 需要测试 | IO 异常有日志不崩溃（P3/DD-101） |
| 配置兜底锚点 | earobot.py（`_live` 调用点） | entry | `_live("mr_replay_on_startup", False)` | 已实现 | ADDED | UC003 规则 4 | UC003 | 需要测试 | AC-04 排查锚点固化（validation-design 7.5/8.2） |

## 3 类概述与测试因子

### 3.1 intent 路由（classify_intent / match_command / match_chitchat）

#### 3.1.1 类概述
| 属性 | 值 |
|------|------|
| 完整限定名 | earobot（迁移后 eabot/intent/classify.py） |
| 类类型 | Util（模块级函数族） |
| 外部依赖 | CFG/`_live` 配置读取（迁移后 RuntimeContext.live） |
| 关联spec/UC | UC002 规则 3 / KB-01 |
| 测试类型 | 方法测试（纯函数 + mock 配置） |

#### 3.1.2 测试因子提取（IBO 模型）
| 因子类型 | 因子名称 | 有效取值 | 无效取值 | 来源 |
|---------|---------|---------|---------|------|
| 输入因子 | 消息文本 | 命令文本/MR 链接/FAQ 问句/chitchat 问候 | 空文本、纯@无内容 | UC002 规则 3 |
| 行为因子 | 路由分支 | command/mr_link/faq/chitchat/ignore 分发正确 | 未知意图误路由 | UC002 规则 3 |
| 输出因子 | 意图标签 | 与重构前一致的标签集合 | 标签新增/改名（禁止） | UC002 规则 4（不新增用户可见行为） |

#### 3.1.3 因子组合策略
**本次选用**：BC（基本选择），原因：因子 3 个、消息形态分支既有 337 基线已大量覆盖，本变更只补"迁移后等价"锚点用例。

### 3.2 mr-review/resume（补检扫描）

#### 3.2.1 类概述
| 属性 | 值 |
|------|------|
| 完整限定名 | earobot（迁移后 eabot/mr_review/resume.py） |
| 类类型 | Util/Service（纯函数 + WSBot 协程） |
| 外部依赖 | STATE、CONFIG（5 个 ch35 键）、chat.jsonl、网关 HTTP 4084、WeLink 发送 |
| 关联spec/UC | UC001 规则 1/2/3、UC002 规则 3 / KB-04~KB-06 |
| 测试类型 | 方法测试 + 接口Mock测试 |

#### 3.2.2 测试因子提取（IBO 模型）
| 因子类型 | 因子名称 | 有效取值 | 无效取值 | 来源 |
|---------|---------|---------|---------|------|
| 输入因子 | entry（state 条目） | {"status": "running"}/{"status": "fail"}/{"status": "done"}/None/{} | {"status": "queued"/"unknown"}（保守→review） | UC001 规则 1 |
| 输入因子 | pending_steps | {}（全 ok）/{"step":{"ok":False}}/{"step":"ok"/"fail"} 双格式 | None | DD-003 迁移表（双格式兼容 L1179-1185） |
| 行为因子 | 单轮上限 | 候选 ≤3 全处理 | 候选 >3：本轮仅处理 3 条并打日志 | UC001 规则 2 |
| 行为因子 | 降级 | 网关历史查询失败 → [] | 抛异常中断启动（禁止） | UC001 规则 3 |
| 输出因子 | 动作标签 | "review"/"resume"/"skip" | 其他值（禁止） | UC001 规则 1 |

#### 3.2.3 因子组合策略
**本次选用**：AC（全组合），原因：state×pending_steps 核心因子 2 个，四类 state 判定是 KB-05 行为不变式的全部取值域，必须全枚举（既有 test_classify_resume_scan_all_branches 已覆盖，本变更加 MODIFIED 断言锚点与迁移后重跑）。

### 3.3 eabot/state.py（STATE 受控访问，新建）

#### 3.3.1 类概述
| 属性 | 值 |
|------|------|
| 完整限定名 | eabot.state（未实现-design-derived，签名以 DD-003 为准：`state.update(key, fn)`） |
| 类类型 | Service（受控访问点 + 单一异步锁） |
| 外部依赖 | STATE dict、state.json 落盘、asyncio.Lock |
| 关联spec/UC | UC003 规则 3 / KB-13 |
| 测试类型 | 方法测试（并发） |

#### 3.3.2 测试因子提取（IBO 模型）
| 因子类型 | 因子名称 | 有效取值 | 无效取值 | 来源 |
|---------|---------|---------|---------|------|
| 行为因子 | 并发写 | 多个 update 串行执行、终态一致 | 丢失更新（某次 fn 结果被覆盖） | UC003 规则 3 |
| 输出因子 | 落盘 | 每次写后 state.json 与内存一致 | 落盘滞后/损坏 | DD-003 并发治理 |

#### 3.3.3 因子组合策略
**本次选用**：AC，原因：单因子（并发正确性），核心场景固定。

### 3.4 其余被测单元因子说明

| 被测单元 | 核心因子 | 策略 | 来源 |
|---------|---------|------|------|
| 高风险保护 | 风险等级 high/medium_func/fail/unknown ×（有/无代码证据、人工关闭标志） | BC | KB-02 |
| FAQ mtime 缓存 | 文件未变/已变（mtime 变化）/首载/文件缺失 | AC | DD-004 6.1.1 |
| 网关清理 | 同名非 owner PID/owner PID/非同名进程/解析失败 | AC | UC001 规则 4 |
| ConfigLoader schema 缓存 | schema mtime 未变/已变/首载 | AC | DD-006 6.1.4 |
| behavior IO 异常 | mock IO 抛 OSError/Exception → 捕获+日志+不抛 | EC | UC003 规则 1 |
| 架构约束 | eabot/**/*.py 源码 import 语句 | AC（全扫描） | DD-002 P1 |
| 配置兜底 | `_live` 兜底 False vs schema true | EC | validation-design 7.5 AC-04 |

## 4 Mock 依赖策略

### 4.1 Mock 策略总表

| 被测单元 | 依赖项 | Mock行为 | Mock数据 |
|--------|--------|----------|----------|
| _replay_scan_on_startup | `_live` | patch 返回指定配置值 | {"mr_replay_on_startup": True, "mr_replay_scan_minutes": 10, "mr_replay_max_per_scan": 3, "mr_resume_scan_history": False, "mr_resume_scan_groups": ("G1",)} |
| _replay_scan_on_startup | `_scan_local`/`_parse_history` | 返回构造的候选消息列表 | 含 MR 链接、ts 窗口内/外、SELF_SENDER 行 |
| _replay_scan_on_startup | `_start_mr_review`/`_resume_interrupted`/`send_reply_with_quote` | Mock 记录调用 | 断言 force_recheck/send_emoji/引用 msgId |
| _query_group_history | urllib.request / 配置读取 | 抛异常 / 返回非 0 code / 配置缺失 | 三级降级各一路 |
| _cleanup_stale_gateways | subprocess（netstat/tasklist/taskkill） | 返回构造的进程表 | owner PID=100，同名 PID=200/300，异名 PID=400 |
| load_all_kb | 文件系统 | `_Env` 临时目录控制 mtime | FAQ.md 首载/未变/重写 |
| state.update | save_state | Mock 记录落盘时序 | 并发 10 次 fn |
| behavior IO | behavior 内 IO 调用点 | 抛 OSError | 断言日志与不崩溃 |
| ConfigLoader | schema 文件 mtime | `_Env` 控制触碰时间 | 未变/已变 |

> 真实进程/网络/WeLink 发送一律 mock，不在 UT 中起真网关（与既有 337 项口径一致）。

## 5 UT 用例清单

### 5.1 intent 路由

#### DTC-101: 意图路由分发行为不变（迁移后等价锚点）
- **优先级**：P0
- **用例类型**：MODIFIED
- **测试类型**：正常
- **关联spec/UC**：UC002 规则 3 / KB-01

**Mock 设置**：
| 依赖项 | Mock行为 |
|--------|----------|
| `_live`/CFG | patch 为基线配置（enable_intent_router=true 等现状值） |

**输入参数**：
| 参数名 | 类型 | 值 |
|--------|------|----|
| 消息样本集 | list | 既有 337 基线覆盖的代表性样本：命令文本、MR 链接消息、FAQ 问句、chitchat 问候、纯@无内容 |

**预期输出/行为**：每条样本的意图标签与路由分发目标与重构前（ch35 基线）逐条一致。
**断言验证**：对样本集断言 `classify_intent(msg)`/`match_command(msg)` 返回标签与冻结的期望表（ch35 基线采集）完全相等；断言不出现新增标签集合（UC002 规则 4：不新增用户可见行为）。迁移后 import 从 earobot 切换为 eabot.intent.classify，断言不变。

#### DTC-102: chitchat 禁止空承诺（迁移后保持）
- **优先级**：P1
- **用例类型**：MODIFIED
- **测试类型**：边界
- **关联spec/UC**：UC002 规则 3（ch31~34 行为不变式延续）

**Mock 设置**：无（纯文本匹配）。
**输入参数**：
| 参数名 | 类型 | 值 |
|--------|------|----|
| msg | str | 纯@无实质内容 / chitchat 问候 |

**预期输出/行为**：chitchat 分支不产生"我会去做 MR 检视"类空承诺回复。
**断言验证**：`match_chitchat` 命中时路由不落入 mr_review 分支（复用 421ec34 前行为断言样本）。

### 5.2 mr-review/protection（高风险回复保护）

#### DTC-201: PROTECTED_RISK_LEVELS 四级口径不变
- **优先级**：P0
- **用例类型**：MODIFIED
- **测试类型**：边界
- **关联spec/UC**：UC002 §8 约束 / KB-02

**Mock 设置**：无（常量与纯判定）。
**输入参数**：
| 参数名 | 类型 | 值 |
|--------|------|----|
| risk_levels | tuple | 实际 `PROTECTED_RISK_LEVELS` 取值 |

**预期输出/行为**：集合恰为 {"high", "medium_func", "fail", "unknown"}。
**断言验证**：`self.assertEqual(set(PROTECTED_RISK_LEVELS), {"high", "medium_func", "fail", "unknown"})`（预期值来源 delta-spec §8，非代码）；迁移后 import 切换 eabot.mr_review.protection。

#### DTC-202: high/medium_func 无代码证据不自动关闭
- **优先级**：P0
- **用例类型**：MODIFIED
- **测试类型**：正常
- **关联spec/UC**：UC002 §8 / KB-02

**Mock 设置**：
| 依赖项 | Mock行为 |
|--------|----------|
| `_judge_replies_llm` | 返回构造的 verdict（risk=high，无 code_evidence） |

**输入参数**：
| 参数名 | 类型 | 值 |
|--------|------|----|
| verdict | dict | {"risk": "high", "code_evidence": None, "manual_close": False} |

**预期输出/行为**：该问题不进入 `_auto_resolve_issues` 自动关闭路径。
**断言验证**：`_apply_reply_verdicts`/`_auto_resolve_issues` 处理后该 issue 状态非 closed（需人工关闭或补代码证据）；对 medium_func 同款断言一条；对 fail/unknown 级对照断言（可按既有策略自动处理）。

### 5.3 mr-review/faq（FAQ 命中 + mtime 缓存）

#### DTC-301: FAQ 命中行为不变（迁移后等价锚点）
- **优先级**：P0
- **用例类型**：MODIFIED
- **测试类型**：正常
- **关联spec/UC**：UC002 规则 3 / KB-03

**Mock 设置**：`_Env` 临时目录放置构造 FAQ.md。
**输入参数**：既有基线已覆盖的 FAQ 问句样本（命中/未命中/边界长度）。
**预期输出/行为**：`answer_question` 命中返回与重构前一致；未命中走既有非命中路径。
**断言验证**：命中时返回内容含知识条目关键词；未命中不伪造回答（与 ch31 基线样本一致）。

#### DTC-302: load_all_kb mtime 缓存命中（未变不重读）
- **优先级**：P0
- **用例类型**：ADDED
- **测试类型**：正常
- **关联spec/UC**：UC003 规则 3 / KB-13

**Mock 设置**：
| 依赖项 | Mock行为 |
|--------|----------|
| 文件系统 | `_Env` 写 FAQ.md 后不再触碰 |
| `Path.read_text`（或等价读点） | Mock 计数 |

**输入参数**：连续调用 `load_all_kb(path)` 两次，文件未变。
**预期输出/行为**：两次返回内容一致且第二次命中缓存（磁盘读次数不增加）。
**断言验证**：`self.assertEqual(read_count, 1)`；两次返回值 `assertEqual`（读语义等价，DD-004 6.1.1）。

#### DTC-303: load_all_kb mtime 缓存失效（文件变更后重读）
- **优先级**：P0
- **用例类型**：ADDED
- **测试类型**：边界
- **关联spec/UC**：UC003 规则 3 / KB-13

**Mock 设置**：`_Env` 写 FAQ.md → 读 → 追加新条目（mtime 变化）→ 再读。
**输入参数**：FAQ.md 内容两次不同。
**预期输出/行为**：缓存失效，第二次读到新内容（不返回旧缓存）。
**断言验证**：`self.assertIn(new_entry, load_all_kb(path))`；read_count 增加 1。

#### DTC-304: load_all_kb 首载与文件缺失
- **优先级**：P1
- **用例类型**：ADDED
- **测试类型**：异常
- **关联spec/UC**：UC003 规则 1

**Mock 设置**：`_Env` 空目录。
**输入参数**：不存在的 FAQ.md 路径首载。
**预期输出/行为**：返回空结果/既有缺省行为，不抛未捕获异常。
**断言验证**：按迁移前行为断言（空知识库不崩溃）；与 DD-004"读语义不变"一致。

### 5.4 白名单权限（真@才应答 / 7 群 + 6 群白名单）

#### DTC-401: 真消息@才应答，无@不响应
- **优先级**：P0
- **用例类型**：MODIFIED
- **测试类型**：边界
- **关联spec/UC**：UC002 规则 3、§4.5 / KB-01、KB-11

**Mock 设置**：patch 群配置为基线 7 响应群 + 6 白名单群集合。
**输入参数**：
| 参数名 | 类型 | 值 |
|--------|------|----|
| 消息 | dict | 响应群内：真@bot / 无@ / @他人 |

**预期输出/行为**：真@bot 才触发应答路径；无@与@他人均被过滤。
**断言验证**：`_safe_handle`/分发入口的调用计数仅真@样本为 1，其余为 0。

#### DTC-402: 白名单群（内部 6 群）非 MR 红线消息不应答、MR 链接仍响应（红线豁免）
- **优先级**：P0
- **用例类型**：MODIFIED
- **测试类型**：边界
- **关联spec/UC**：UC002 §8 约束 / KB-01

**Mock 设置**：patch 群集合为白名单群 id。
**输入参数**：白名单群内普通问句消息 / 含 MR 链接消息。
**预期输出/行为**：普通问句不进入公开应答；MR 链接仍进入检视流程（红线豁免）。
**断言验证**：普通问句的应答发送 Mock 零调用；MR 链接消息的 `_handle_mr_link` 路径被调用 1 次。

### 5.5 mr-review/resume（ch35 补检扫描）

#### DTC-501: _classify_resume_scan 四类 state 全分支（迁移后等价）
- **优先级**：P0
- **用例类型**：MODIFIED
- **测试类型**：正常/边界
- **关联spec/UC**：UC001 规则 1 / KB-05

**Mock 设置**：无（纯函数）。
**输入参数**（预期值表来源 UC001 规则 1，与既有 test_classify_resume_scan_all_branches 同域，本用例迁移后在新模块重复执行）：
| 参数名 | 类型 | 值 |
|--------|------|----|
| entry | dict/None | None、{}、{"status":"running"}、{"status":"fail"}、{"status":"done"}、{"status":"queued"}、{"status":"unknown"} |
| pending_steps | dict/None | None、{}、{"stage1":{"ok":True},"stage2":{"ok":True}}、{"stage1":{"ok":True},"stage2":{"ok":False}}、{"stage1":{"ok":None}} |

**预期输出/行为**：entry 空→"review"；running→"resume"；fail→"review"；done 且全 ok→"skip"；done 有未完成→"review"；未知→"review"（保守）。
**断言验证**：逐行 `assertEqual`（预期表见上，来源 spec 非代码）；另补 pending_steps 旧格式 `{"stage1":"ok","stage2":"fail"}` 双格式兼容断言（DD-003 迁移表 L1179-1185 契约）。

#### DTC-502: 补检扫描单轮上限 3（mr_replay_max_per_scan）
- **优先级**：P0
- **用例类型**：MODIFIED
- **测试类型**：边界
- **关联spec/UC**：UC001 规则 2 / KB-05

**Mock 设置**：
| 依赖项 | Mock行为 |
|--------|----------|
| `_live` | 返回 {"mr_replay_on_startup": True, "mr_replay_scan_minutes": 10, "mr_replay_max_per_scan": 3, "mr_resume_scan_history": False, "mr_resume_scan_groups": ("G1",)} |
| `_scan_local` | 返回 5 条窗口内含 MR 链接消息（全部判定为 review） |
| `_start_mr_review`/`send_reply_with_quote` | Mock 计数 |

**输入参数**：5 条候选、上限 3。
**预期输出/行为**：本轮仅处理 3 条，打出"超过单轮上限"类日志，超出 2 条留待下轮，已处理 MR 不重复补检（done_msg_ids 幂等）。
**断言验证**：`_start_mr_review` 调用计数 == 3；日志断言含上限信息（沿用 L5170-5171 文案口径）；二次执行时前 3 条因幂等不再触发。

#### DTC-503: 补检回执引用原消息（mr_replay_scan_ack 模板 + send_reply_with_quote）
- **优先级**：P1
- **用例类型**：MODIFIED
- **测试类型**：正常
- **关联spec/UC**：UC001 规则 1 / KB-06

**Mock 设置**：同 DTC-502，候选 1 条。
**输入参数**：原消息 msgId=M1、群 G1。
**预期输出/行为**：回执经 `send_reply_with_quote` 发送且引用 M1，模板为 `mr_replay_scan_ack`。
**断言验证**：发送 Mock 参数含 msg_id=M1；消息体与模板渲染结果一致。

#### DTC-504: _query_group_history 三级降级均静默返回 []
- **优先级**：P0
- **用例类型**：MODIFIED
- **测试类型**：异常
- **关联spec/UC**：UC001 规则 3 / KB-08、DD-003 6.1.6 故障应对

**Mock 设置**：
| 依赖项 | Mock行为 |
|--------|----------|
| 配置读取 | ① welinkbot_config 不存在 ② 配置读取抛异常 |
| urllib 请求 | ③ 抛网络异常 / 返回 code!=0 |

**输入参数**：group_id="G1"（三级各一轮）。
**预期输出/行为**：三种故障均返回 `[]`，不抛异常，不中断调用方。
**断言验证**：三场景 `assertEqual(_query_group_history("G1"), [])`；调用方（补检扫描）继续执行其余群补检（G2 正常路径仍被处理）。

#### DTC-505: 补检扫描不中断启动与其余群补检（降级端到端）
- **优先级**：P1
- **用例类型**：MODIFIED
- **测试类型**：异常
- **关联spec/UC**：UC001 规则 3

**Mock 设置**：G1 历史查询抛异常，G2 返回 2 条候选。
**输入参数**：mr_resume_scan_groups=("G1","G2")、mr_resume_scan_history=True。
**预期输出/行为**：G1 静默降级，G2 补检正常执行。
**断言验证**：G2 的 `_start_mr_review` 被调用；整个扫描协程正常返回（无异常逃逸）。

#### DTC-506: resume 分支复制 state 条目并触发 _resume_interrupted
- **优先级**：P1
- **用例类型**：MODIFIED
- **测试类型**：正常
- **关联spec/UC**：UC001 规则 1 / DD-003 不变式 2

**Mock 设置**：候选消息对应 STATE 中 status="running" 条目；`_resume_interrupted` Mock。
**输入参数**：1 条 running 状态候选。
**预期输出/行为**：判定 "resume"，条目复制进 `_resume_pending` 并触发 `_resume_interrupted`，不走 `_start_mr_review`。
**断言验证**：`_resume_interrupted` 调用 1 次；`_start_mr_review` 零调用。

#### DTC-507: 补检扫描延迟触发不阻塞消息泵
- **优先级**：P2
- **用例类型**：MODIFIED
- **测试类型**：正常
- **关联spec/UC**：UC001 非功能要求 / DD-002 6.1.4 场景 1

**Mock 设置**：patch asyncio.sleep；认证回调触发。
**输入参数**：mr_replay_on_startup=True。
**预期输出/行为**：补检以 create_task 异步启动（延迟 30s 语义保留），认证回调立即返回。
**断言验证**：认证处理函数调用不因扫描等待完成（create_task 被调用且调用方不被 await 阻塞）。

#### DTC-508: 管理员补检命令动线（_handle_mr_replay_cmd 群内/私聊）
- **优先级**：P1
- **用例类型**：MODIFIED
- **测试类型**：正常/边界
- **关联spec/UC**：delta-spec 术语表"行为不变式" / KB-09

**Mock 设置**：`_start_mr_review` Mock；STATE 预置/不预置对应 MR 条目。
**输入参数**：群内"补检 <MR编号>"消息、私聊补跑/补检/重检/复检消息、非管理员账号消息。
**预期输出/行为**：管理员命令路由到正式流程（force_recheck 语义正确）；非管理员不触发。
**断言验证**：管理员样本 `_start_mr_review` 调用且 force_recheck 参数与命令类型对应（补检已有条目→True）；非管理员零调用。

### 5.6 gateway（网关残留清理）

#### DTC-601: _cleanup_stale_gateways 仅杀同名非端口 owner 实例
- **优先级**：P0
- **用例类型**：MODIFIED
- **测试类型**：正常
- **关联spec/UC**：UC001 规则 4 / KB-07

**Mock 设置**：
| 依赖项 | Mock行为 |
|--------|----------|
| subprocess（netstat） | 返回 4080 端口 owner PID=100 |
| subprocess（tasklist） | CSV 含 PID 100/200/300 同名 WeLinkBot_3.0.4.0.exe，PID 400 异名进程 |
| subprocess（taskkill） | Mock 记录被杀 PID |

**输入参数**：上述进程表（Windows 平台判定 patch 为 True）。
**预期输出/行为**：仅 200、300 被 taskkill；100（owner）与 400（异名）保留。
**断言验证**：taskkill 调用参数集合 == {200, 300}；不含 100/400。

#### DTC-602: 清理任一环节异常不阻塞启动
- **优先级**：P1
- **用例类型**：MODIFIED
- **测试类型**：异常
- **关联spec/UC**：UC001 规则 4 / DD-005 6.1.6

**Mock 设置**：netstat subprocess 抛 OSError。
**输入参数**：触发 `_cleanup_stale_gateways()`。
**预期输出/行为**：打印一行错误（不抛异常），函数正常返回。
**断言验证**：调用不抛异常；返回值为 None（启动流程可继续）。

#### DTC-603: 非 Windows 平台跳过清理
- **优先级**：P2
- **用例类型**：ADDED
- **测试类型**：边界
- **关联spec/UC**：DD-005 6.1.1"仅 Windows"

**Mock 设置**：patch 平台判定为非 Windows。
**输入参数**：触发 `_cleanup_stale_gateways()`。
**预期输出/行为**：不执行任何 netstat/taskkill。
**断言验证**：subprocess Mock 零调用。

### 5.7 架构约束断言（新建 test_architecture.py）

#### DTC-701: eabot/ 全模块禁止 import earobot
- **优先级**：P0
- **用例类型**：ADDED
- **测试类型**：边界
- **关联spec/UC**：UC002 规则 2 / DD-002 §1、P1

**Mock 设置**：无（源码静态扫描）。
**输入参数**：
| 参数名 | 类型 | 值 |
|--------|------|----|
| 目标文件集 | list | `eabot/**/*.py` 全部（含 mr_review/intent/gateway/runtime/state 新建模块） |

**预期输出/行为**：所有源码 import 语句（含 `import earobot`、`from earobot import ...`、`import earobot.x`、函数内延迟 import）均不含 earobot。
**断言验证**：用 ast 解析每个文件全部 Import/ImportFrom 节点（含嵌套函数体内节点，沿用源码扫描风格但改 AST 遍历以覆盖延迟 import），断言模块名不以 "earobot" 开头；发现即失败并列出文件与行号。

#### DTC-702: 无循环依赖（业务域不 import entry）
- **优先级**：P1
- **用例类型**：ADDED
- **测试类型**：边界
- **关联spec/UC**：UC002 规则 2 / DD-002 P1

**Mock 设置**：无（import 图静态分析）。
**输入参数**：eabot/ 全模块 import 图。
**预期输出/行为**：eabot 内部无环；业务域模块（mr_review/intent/behavior）不 import earobot（entry）。
**断言验证**：对 eabot 包内模块做 BFS 拓扑检测，断言无环（业务域→支撑域方向单向）。

### 5.8 eabot/state.py（STATE 受控访问，新建）

#### DTC-801: state.update 并发串行化无丢失更新
- **优先级**：P0
- **用例类型**：ADDED
- **测试类型**：并发
- **关联spec/UC**：UC003 规则 3 / KB-13、DD-003 并发竞争治理

**Mock 设置**：`save_state` Mock 记录调用时序；fn 为计数自增（`lambda cur: cur + 1`）。
**输入参数**：
| 参数名 | 类型 | 值 |
|--------|------|----|
| 并发次数 | int | 10 个并发 `state.update("counter", fn)` |

**预期输出/行为**：10 次 update 全部生效（终值 = 初值 + 10），每次写伴随落盘。
**断言验证**：终态 counter == 10；save_state 调用计数 == 10；无异常。

#### DTC-802: state.update 写后内存与落盘一致
- **优先级**：P1
- **用例类型**：ADDED
- **测试类型**：正常
- **关联spec/UC**：UC003 规则 3 / DD-003

**Mock 设置**：真实临时 state.json（`_Env`）。
**输入参数**：`state.update("mr_reviews", fn)` 修改一个嵌套字段。
**预期输出/行为**：fn 返回值写回 STATE 且 state.json 内容与内存一致。
**断言验证**：读回文件 JSON 断言等于内存快照。

### 5.9 eabot/config.py（schema 重复读治理）

#### DTC-901: ConfigLoader schema 解析 mtime 缓存命中
- **优先级**：P1
- **用例类型**：ADDED
- **测试类型**：正常
- **关联spec/UC**：UC003 规则 3 / DD-006 6.1.4 场景 2

**Mock 设置**：`_Env`（test_config.py 模式，真实 schema 拷贝）；schema 文件读 Mock 计数。
**输入参数**：连续多次 load/validate（schema 未变）。
**预期输出/行为**：schema 只解析一次，后续复用缓存；校验结果与逐次解析完全一致。
**断言验证**：schema 读/解析计数 == 1；多次 load 的配置 dict `assertEqual`。

#### DTC-902: schema 变更后缓存失效
- **优先级**：P1
- **用例类型**：ADDED
- **测试类型**：边界
- **关联spec/UC**：UC003 规则 3

**Mock 设置**：`_Env` 写 schema → load → 修改 schema（mtime 变化，如增删一个键定义）→ 再 load。
**输入参数**：两版 schema。
**预期输出/行为**：第二次使用新 schema 校验（新键规则生效）。
**断言验证**：新 schema 规则对配置的校验行为生效（如新增 required 键后缺配会报 ConfigError）。

### 5.10 eabot/behavior.py（IO 异常路径）

#### DTC-1001: behavior IO 抛异常有日志不崩溃
- **优先级**：P1
- **用例类型**：ADDED
- **测试类型**：异常
- **关联spec/UC**：UC003 规则 1 / DD-006 异常处理锚点、DD-101 P3

**Mock 设置**：
| 依赖项 | Mock行为 |
|--------|----------|
| behavior 内 IO 调用点（文件/网络触达函数，按实施时排查确认的清单） | 抛 OSError / Exception |
| logging | Mock 捕获日志记录 |

**输入参数**：触发被测 behavior 函数的正常业务参数。
**预期输出/行为**：异常被捕获、记录一行 WARN/ERROR（类型+消息，风格与 `[补检]`/`[网关清理]` 一致），函数不向上抛异常。
**断言验证**：调用不 raise；日志 Mock 断言存在对应记录；返回值为既有降级值（None/空/默认）。

### 5.11 配置兜底锚点（AC-04）

#### DTC-1101: `_live("mr_replay_on_startup", False)` 兜底与 schema 默认 true 对称性排查锚点
- **优先级**：P1
- **用例类型**：ADDED
- **测试类型**：边界
- **关联spec/UC**：UC003 规则 4 / validation-design 7.5 AC-04、DD-006 配置一致性锚点

**Mock 设置**：`_Env`（真实 schema，config.json **不写** mr_replay_on_startup 键）。
**输入参数**：缺省配置下调用 `_live("mr_replay_on_startup", False)` 及 loader.load()。
**预期输出/行为**：**现状锚点断言**——运行时有效默认为 true（loader `_validate` 填充 schema default），`_live` 兜底 False 在该路径下不被命中；实施阶段若将兜底值改为 True（对称修复），本用例同步断言两者一致。
**断言验证**：`cfg["mr_replay_on_startup"] is True`（来源：schema default，四源核验结论）；若排查后修改兜底，则断言 `_live` 返回值与 schema default 相等。此用例即 DD-006 配置一致性排查的"可执行锚点"，防止修复时引入行为翻转（UC002 规则 4：配置开关行为不变）。

### 5.12 步进回归门禁（迁移等价性）

#### DTC-1201: 每步迁移后全量单测全绿门禁
- **优先级**：P0
- **用例类型**：ADDED
- **测试类型**：正常
- **关联spec/UC**：UC002 规则 1、UC002 分支/异常流程 / KB-14、DD-002 迁移顺序、§10 迁移纪律

**Mock 设置**：无（全量执行）。
**输入参数**：步序①~⑦ 每步迁移后的代码状态。
**预期输出/行为**：`python -m unittest discover -s tests` 全绿（337 基线 + 本清单新增），无 skip 化/删弱（KB-14：不得改测试迁就）。
**断言验证**：测试进程退出码 0、用例计数 ≥ 337+新增数；若失败，回退该步（`git revert` 步序 commit），禁止修改断言。此 DTC 为流程型门禁，落位为 CI/本地执行脚本检查，不新增单个 unittest 方法。

## 6 需求场景追溯

| 需求场景 | 测试用例 | 状态 |
|----------|----------|------|
| 意图路由分发行为不变（KB-01） | DTC-101、DTC-102 | 可测试 |
| 高风险保护四级口径（KB-02） | DTC-201、DTC-202 | 可测试 |
| FAQ 命中不变 + mtime 缓存治理（KB-03/KB-13） | DTC-301~DTC-304 | 可测试 |
| 真@才应答/白名单红线豁免（KB-01/KB-11） | DTC-401、DTC-402 | 可测试 |
| 补检触发/判定/单轮上限/回执/幂等（KB-04~KB-06） | DTC-501~DTC-503、DTC-506、DTC-507 | 可测试 |
| 网关历史三级降级不中断（KB-08） | DTC-504、DTC-505 | 可测试 |
| 管理员补检/重检命令动线（KB-09） | DTC-508 | 可测试 |
| 网关清理不误杀/不阻塞（KB-07） | DTC-601~DTC-603 | 可测试 |
| eabot 禁反向 import / 无循环依赖（UC002 规则 2） | DTC-701、DTC-702 | 可测试 |
| STATE 受控访问无丢失更新（KB-13） | DTC-801、DTC-802 | 可测试 |
| ConfigLoader schema 缓存（KB-13） | DTC-901、DTC-902 | 可测试 |
| behavior IO 异常降级（UC003 规则 1） | DTC-1001 | 可测试 |
| 配置兜底不对称排查锚点（AC-04/UC003 规则 4） | DTC-1101 | 可测试 |
| 5 个 ch35 配置键语义/默认值不变（KB-10） | DTC-502（max_per_scan=3）、DTC-1101（on_startup 默认）、既有 test_replay_scan_defaults_wired（MODIFIED 重跑） | 可测试 |
| 337 基线 + 步进全绿纪律（KB-12/KB-14） | DTC-1201 | 可测试（门禁型） |
| 问题清单/修复报告一一对应（KB-15，UC004） | — | 无法单元测试（文档产物，人工/评审验证，见 §9 风险点） |
| 增量检查只读性（UC001 非功能） | — | 无需测试（流程约束，代码零变更由 git status 验证） |

## 7 覆盖度分析

### 7.1 覆盖度校验
| 覆盖类型 | 已覆盖 | 未覆盖 | 覆盖率 |
|----------|--------|--------|--------|
| 正常 | 14（DTC-101/201/202/301/302/401/402/501/503/506/508/601/802/901） | 0 | 100% |
| 边界 | 9（DTC-102/303/502/603/701/702/902/1101） | 0 | 100% |
| 异常 | 5（DTC-304/504/505/602/1001） | 0 | 100% |
| 并发 | 1（DTC-801）+ 时序（DTC-507） | 0 | 100% |
| 架构约束 | 2（DTC-701/702）+ 门禁 1（DTC-1201） | 0 | 100% |

（合计 DTC 27 项：正常 14、边界 8、异常 5，另含并发/架构/门禁归类见 6 章追溯表。）

### 7.2 强制场景枚举检查（6维度）
| 维度 | 检查结果 |
|------|----------|
| 参数校验 | 已覆盖（DTC-501 entry=None/{}、pending_steps=None；DTC-502 候选>上限） |
| 权限校验 | 已覆盖（DTC-401/402/508 非管理员零调用；KB-11） |
| 数据状态 | 已覆盖（DTC-501 四类 state、DTC-801/802 STATE 终态一致） |
| 并发冲突 | 已覆盖（DTC-801 串行化、DTC-507 create_task 时序；DD-003 竞争治理） |
| 外部依赖失败 | 已覆盖（DTC-504/505 网关 API、DTC-602 netstat、DTC-1001 behavior IO、DTC-304 文件缺失） |
| 边界值 | 已覆盖（DTC-502 上限 3 恰值、DTC-601 owner PID 恰在同名集合、DTC-303 mtime 恰变） |

### 7.3 逆向校验
| 校验项 | 结果 |
|--------|------|
| 权限角色 | 已覆盖（DTC-401/402 群白名单角色、DTC-508 管理员/非管理员） |
| 规则说明 | 已覆盖（DTC-201 四级口径集合断言、DTC-501 判定预期表） |
| 异常场景 | 已覆盖（§7.1 异常 5 项，全部对应 DD 异常设计章节） |
| 外部依赖失败 | 已覆盖（网关/进程/文件系统三类） |
| 状态字段 | 已覆盖（DTC-501 status 取值域、DTC-801/802 STATE） |
| 唯一索引 | 不适用（无数据库；done_msg_ids 幂等语义由 DTC-502 覆盖为最接近项） |

## 8 设计追溯矩阵

| DTC编号 | delta-design章节 | spec UC | 关联spec |
|---------|------------------|---------|----------|
| DTC-101/102 | DD-002 6.1.1、§3 MODIFIED intent | UC002 | UC002 规则 3/4 |
| DTC-201/202 | DD-004 6.1.1 protection | UC002 | UC002 §8 约束 |
| DTC-301 | DD-004 6.1.1 faq | UC002 | UC002 规则 3 |
| DTC-302~304 | DD-004 6.1.1 faq + 6.1.4 场景 1 | UC003 | UC003 规则 1/3 |
| DTC-401/402 | DD-002 §2 P2、DD-006 修复纪律 | UC002 | UC002 §4.5、§8 |
| DTC-501 | DD-003 6.1.1（迁移表+不变式 2） | UC001/UC002 | UC001 规则 1 |
| DTC-502 | DD-003 不变式 3/5 | UC001 | UC001 规则 2 |
| DTC-503 | DD-003 不变式 4 | UC001 | UC001 规则 1（回执） |
| DTC-504/505 | DD-003 6.1.1 三级降级、6.1.6 | UC001/UC003 | UC001 规则 3 |
| DTC-506 | DD-003 不变式 2 | UC001 | UC001 规则 1 |
| DTC-507 | DD-002 6.1.4 场景 1 | UC001 | UC001 非功能 |
| DTC-508 | DD-003 迁移表（L4754） | UC002 | delta-spec §8 约束（KB-09） |
| DTC-601~603 | DD-005 6.1.1/6.1.6 | UC001/UC002 | UC001 规则 4 |
| DTC-701/702 | DD-002 §1/§2 P1、DD-101 | UC002 | UC002 规则 2 |
| DTC-801/802 | DD-003 6.1.1 并发竞争治理、DD-101 | UC003 | UC003 规则 3 |
| DTC-901/902 | DD-006 6.1.1 性能锚点 / 6.1.4 场景 2 | UC003 | UC003 规则 3 |
| DTC-1001 | DD-006 6.1.1 异常处理锚点、DD-101 P3 | UC003 | UC003 规则 1 |
| DTC-1101 | DD-006 6.1.1 配置一致性（AC-04） | UC003 | UC003 规则 4 |
| DTC-1201 | DD-002 6.1.1 迁移顺序、§10 迁移纪律 | UC002 | UC002 规则 1、分支流程 |

## 8.1 自loop优化记录

| 轮次 | 触发原因 | 补充用例 | 校验结果 | 状态 |
|------|----------|----------|----------|------|
| 1 | 初版覆盖度校验发现：单轮上限的"已处理 MR 不重复补检"幂等断言未独立成例；网关清理缺非 Windows 跳过分支 | DTC-502 补幂等二次执行断言、DTC-603 | 覆盖度达标（7.1 全 100%、6 维度无缺项） | 闭环 |

## 9 风险点

- **AC-04 兜底不对称**（DTC-1101）：`_live("mr_replay_on_startup", False)` 与 schema 默认 true 不对称，当前无行为差异；实施阶段若做对称修复，须先跑 DTC-1101 确认运行时默认仍为 true，防止行为翻转。修复属 UC003 排查处置，未拍板前不动实现。
- **DTC-1001 依赖实施期排查清单**：behavior.py 具体 IO 触达点清单由 DD-006 排查产出，本用例的 mock 目标在实施阶段按排查结论校准（意图不变：IO 异常→日志→不崩溃）。
- **源码文本断言的过渡性**：既有 test_replay_scan_defaults_wired 等"源码含某字符串"式断言在迁移后需同步把检查对象从 earobot.py 切到新模块文件（断言文案不变），属 MODIFIED 范畴；实施时逐条登记避免遗漏。
- **UC004 治理产物（问题清单/修复报告）无法单测**：以人工评审 + validation 阶段核对（KB-15）覆盖，UT 不伪造覆盖。
- **DTC-1201 为流程门禁**：不落单个测试方法，落位为每步迁移后的本地执行检查；若团队需要机器门禁可后续脚本化（不在本变更范围新增 CI 组件）。
- **Windows-only 路径**（_cleanup_stale_gateways）：DTC-601~603 依赖平台判定 patch，开发机为 Windows（与部署一致），跨平台行为不额外覆盖（DD-005 声明仅 Windows）。

## 10 依赖关系

- 上游依赖：delta-spec（UC001~UC004 行为不变式与 5 配置键语义表）、delta-design（DD-001~006/DD-101/DD-102 迁移表与治理方案）、validation-design（15 条 KBI + 7.5 字段核验 + AC-04）。
- 实施依赖：DTC-701/702/801/802/901/902 依赖新模块（eabot/state.py、runtime.py 等）落地（步序①~⑦）；DTC-501~508/601~603 迁移前后均可执行（迁移前 import earobot，迁移后切换 import），作为步进回归载体。
- 对 337 基线的依赖：DTC-101 的"冻结期望表"以 ch35 基线行为采集为准，实施第一阶段先固化样本期望再动代码。
- 无外部测试组件依赖（unittest + mock，全部标准库；不引入 pytest，validation-design §8.2 口径）。

## 11 合并检查清单

- [x] 12 章节齐全
- [x] 强制场景6维度已检查
- [x] 逆向校验已完成
- [x] 需求场景追溯零遗漏（UC001~UC004 + KB-01~KB-15 全条目落位；UC004 文档产物显式标注"无法单元测试"）
- [x] 断言验证具体预期值（预期值均标注 spec/design 来源）
- [x] 覆盖度报告已生成（§7）
- [x] 设计与需求一致性自检完成（§0）
- [x] 自loop优化记录已填写（§8.1）

## 12 约束

- 测试体系为 **unittest**（`python -m unittest discover -s tests`），不引入 pytest/新框架（validation-design §4/§8.2 实测口径）。
- 现有 337 项用例不删不弱化，只增补；测试失败定位为重构破坏则回退该步（`git revert`），不得改测试迁就（KB-14、DD §10）。
- 所有 DTC 预期值以 delta-spec/delta-design 为唯一来源；实现与用例意图冲突时改实现。
- 真实网络/进程/WeLink 发送一律 mock；不起真网关、不跑真 MR 检视。
- 新增用例文件建议命名与模块域对齐（test_architecture.py、test_state_controlled.py、test_gateway_cleanup.py、test_faq_cache.py、test_config_schema_cache.py、test_behavior_io_degrade.py、test_resume_scan_invariant.py），实施阶段可合并到既有文件（沿用 test_behavior_module.py 的 TestCh35 等类组织），但 DTC 编号与追溯关系不变。
- 本清单用例数（27 项 DTC）为设计下限；实施阶段允许在同一意图下合并/拆分测试方法，DTC 追溯编号必须在测试 docstring 中标注。

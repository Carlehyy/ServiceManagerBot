# 架构重构与存量 Bug 治理审计（arch-refactor-and-bugfix-audit）设计阶段验证

> 验证 delta-spec/delta-design 的完整性、一致性、可实施性。发现问题时按 interactionMode 修复上游 artifact。
> 本版基于 ch35 提交后（a3b400b，2026-11-20）重新生成的最新版上游产物（proposal/delta-spec/delta-design/requirement-adversarial-report 均为 ch35 后口径），替代基于 ch35 提交前代码的旧版 validation-design，直接覆盖。代码核验基线：earobot.py 6532 行、eabot/ 10 模块、tests/ 16 文件 337 项单测实测全绿（`python -m unittest discover -s tests`）。
> 验证策略（用户已确认，三层）：(1) 基线验证——重构前全量跑 tests/（337 项）确认绿色；(2) 步进回归——每迁移一个函数族/模块后全量跑；(3) 修复点验证——每个 Bug 修复补针对性单测。静态检查用 codecheck CLI（已安装授权，重点异常处理缺失/裸 except）。行为不变靠测试断言覆盖（意图路由/高风险保护四级/FAQ 命中/白名单权限/ch35 补检扫描 state 判定/单轮上限/降级/网关清理不误杀）+ `eabot/` 禁 import earobot 测试断言固化。性能治理（load_all_kb mtime 缓存、ConfigLoader schema 重复读、STATE 受控访问）验证缓存命中与首载正确性，不做基准测试。无二方件，验证手段均自研（unittest + codecheck，见 4 节口径备注），不引入新组件。

## 1. 文档链对应关系检查

<!-- 关键关注点：proposal→delta-spec→delta-design 追溯完整，UC→DD 映射无遗漏 -->

### 1.1 需求追溯
| 需求来源 | 对应规格 | 对应设计 | 状态 |
|----------|----------|----------|------|
| US-01 增量检查（ch31~ch35，重点 ch35 补检扫描/网关清理） | UC001 检查 ch31~ch35 增量提交行为正确性 | DD-001 治理与质量域/增量检查 | ✅ |
| US-02 架构重构与模块化解耦（行为不变） | UC002 保持行为不变的重构与模块解耦 | DD-002 entry/RuntimeContext、DD-003 mr-review/resume、DD-004 service/protection/digest/faq、DD-005 gateway、DD-102 earobot.py 收敛 | ✅ |
| US-03 存量 Bug 排查与根因修复 | UC003 排查并根因修复存量缺陷 | DD-006 缺陷排查与根因修复、DD-101 支撑域依赖方向与异常策略 | ✅ |
| US-04 治理产出（问题清单与修复报告） | UC004 输出可追溯的问题清单与修复报告 | DD-006 6.1.7 日志/审计文档设计 | ✅ |
| 非功能需求（兼容性/可测试性/性能/可维护性，proposal §5） | delta-spec §4.2 各 UC 非功能要求 + §8 约束 | delta-design DD-002 P1~P5 架构原则（可验证约束）+ §10 约束 | ✅ |
| 范围外清单（proposal §6） | delta-spec §4.7 不包含清单 | delta-design §9.2 OUT 清单 | ✅ |

### 1.2 检查结果
通过。US→UC 一一对应（US-01→UC001、US-02→UC002、US-03→UC003、US-04→UC004）；UC→DD 映射完整：UC001→DD-001（+DD-003/005 检查对象）、UC002→DD-002/003/004/005/101/102、UC003→DD-006/101（+DD-003 并发竞争治理、DD-004 load_all_kb mtime 缓存）、UC004→DD-006 6.1.7。配置项数量口径已在对抗审查 R1/R2 修复后三产物统一为 **5 个**（`mr_replay_on_startup`/`mr_replay_scan_minutes`/`mr_replay_max_per_scan`/`mr_resume_scan_history`/`mr_resume_scan_groups`），无遗漏映射。

## 2. 遗漏检查

<!-- 关键关注点：功能/设计/代码架构/日志/前端DFX/非功能/性能/模块文件 -->

### 2.1-2.7 遗漏检查项
| 检查维度 | 已覆盖 | 缺失 | 状态 |
|----------|--------|------|------|
| 功能遗漏 | F01~F04 功能清单（delta-spec §4.7）全部映射 UC/DD；ch35 两大新机制（补检扫描/网关清理）在 UC001/UC002 验收标准、DD-001 检查链路、DD-003 六条行为不变式清单中逐项覆盖；管理员补检/重检命令动线（`_handle_mr_replay_cmd` 群内/私聊双入口）经对抗审查 AC-02 修复后已纳入行为不变式（delta-spec 术语表 + §8 约束） | 无 | ✅ |
| 设计遗漏 | 四层目标架构（entry→runtime→业务域→支撑域→标准库/SDK）、RuntimeContext 依赖注入、7 步迁移顺序（DD-002 6.1.1 ①~⑦）、回滚机制（每步独立 commit + `git revert`，对抗审查 R3 修复）、STATE 受控访问 `state.update`（DD-003）、`eabot/` 禁 `import earobot` 断言（delta-design §1/§2 P1） | 无 | ✅ |
| 代码架构遗漏 | 目标模块清单完整：`eabot/mr_review/`（service/protection/resume/digest/faq）、`eabot/gateway.py`、`eabot/runtime.py`、`eabot/intent/`、`eabot/state.py`（delta-design §4）；迁移表逐函数列出现位置行号/目标/迁移方式（DD-003 6.1.1 表） | 无 | ✅ |
| 日志设计遗漏 | DD-001/002/003/006 均有日志表；DD-003 6.1.7 明确"迁移不改日志文案（行为不变式含日志可观测面）"，ch35 既有日志（补检统计 L5195-5199、网关清理 L2788-2789）逐条登记 | 无 | ✅ |
| 前端DFX遗漏 | proposal §7、delta-spec §4.8、delta-design §5 均声明"不涉及（无前端）" | 无 | ✅ |
| 非功能遗漏 | 可测试性（每修复≥1 单测）、性能（load_all_kb mtime 缓存/ConfigLoader schema 缓存/STATE 串行化，DD-004/006 6.1.4 表）、可维护性（earobot.py 目标 <500 行，DD-102）均有落点 | 无 | ✅ |
| 性能遗漏 | DD-002/003/004/006 四张性能方案表覆盖启动装配/消息处理/补检扫描/FAQ 命中/配置轮询/STATE 落盘六个场景；无界缓存排查项（`_recent` 淘汰）已登记 DD-006 锚点表 | 无 | ✅ |

## 3. 一致性检查

<!-- 关键关注点：数据模型/接口/业务规则跨文档一致 -->

| 检查项 | delta-spec | delta-design | 一致性 |
|--------|------------|--------------|--------|
| 数据模型 | 无数据库维度（§4.7 不包含）；治理产物结构（问题清单条目字段：位置/类别/根因/严重等级/处置状态/修复建议，§4.3） | 同样声明不涉及数据库（DD-001~006 6.1.3 均"不涉及"）；DD-006 6.1.7 审计文档条目字段与 spec §4.3 一一对应 | ✅ |
| 接口 | 无对外 API（§4.7 不包含）；模块间接口约束：签名变更须同一变更内同步所有调用方（§8） | DD-002 6.1.5/7.1.5.1 均"不涉及 API"；HTTP 回调 `start_callback_server` 报文契约不变；迁移表逐函数标注"签名不变，仅搬迁"或"以 context 显式化隐式全局依赖" | ✅ |
| 业务规则 | 行为不变式（术语表+§8）：真@才应答、7 群响应+6 群白名单（MR 红线豁免）、高风险回复保护（high/medium_func/fail/unknown 四级）、FAQ 命中、定时摘要、补检扫描（回溯窗口/state 判定/单轮上限 3/引用回执/静默降级）、网关清理（同名非端口 owner）、管理员补检/重检命令 | DD-003 六条行为不变式清单逐项对应（触发条件/判定路由/单轮上限 `mr_replay_max_per_scan`/回执模板/幂等截断 100/三级降级）；DD-002 P2 原则将全套不变式绑定"337 基线全绿 + ch35 行为专项单测"；DD-004 protection 子模块明确四级保护规则不变 | ✅ |
| 配置一致性 | 5 个 ch35 配置键语义表（§4.3：true/10/3/false/[]），本变更不新增/修改/删除配置项 | DD-005/§9.1 声明 5 键语义/默认值/开关行为不变；DD-006 四源核对（config.py L119-123 / config.schema.json / config.example.json / docs/configuration.md，对抗审查实测四源默认值一致 ✓） | ✅ |
| 验证基线 | 337 项单测全绿 + 每修复≥1 新增单测（§8 约束） | DD §10 同口径 + codecheck 通过 + 每步迁移全量单测全绿的步进纪律 | ✅ |

## 4. 完整性检查

<!-- 关键关注点：功能逻辑/流程逻辑/代码架构/日志/前端DFX/性能/模块文件同步 -->

| 完整性维度 | 状态 | 备注 |
|------------|------|------|
| 文档完整性 | ✅ | proposal/delta-spec/delta-design 三产物章节齐备（定位/术语/模块索引/ADDED Requirements/约束/合并检查清单/范围边界）；双目录（openspec/ 与 docs/changes/）同步一致（对抗报告 R4 diff 校验 ALL-SYNCED） |
| 内容完整性 | ✅ | 4 个 UC 全字段完整（含 Given/When/Then 规则说明、分支/异常流程、输入/输出、非功能要求）；8 个 DD（DD-001~006 + DD-101/102）实现逻辑/类/性能/集成/日志各小节完整，不涉及项显式标注；迁移函数表覆盖 ch35 全部新增符号（`_classify_resume_action`/`_classify_resume_scan`/`_query_group_history`/`_notify_resume`/`_review_inject_allow`/`_cleanup_stale_gateways`/`_resume_interrupted`/`_replay_scan_on_startup`/`_handle_mr_replay_cmd`/`_resume_pending` 收集） |

**代码事实交叉核验**（tests/ 现状抽查）：tests/ 为 unittest 风格（`python -m unittest discover -s tests`），16 个 test_*.py 无 conftest.py，fixture 采用模块内 `_Env` 临时目录辅助类 + 真实 schema 文件拷贝（test_config.py），纯函数直接导入断言（test_behavior_module.py 106 项含 ch35 覆盖：`test_classify_resume_scan_all_branches` L1333 四分支、`test_replay_scan_defaults_wired` L1362、`test_classify_resume_action` L1287、`test_resume_pending_wired_on_auth` L1323、`test_scan_replay_candidates` L577）。**结论**：ch35 行为已有单测基础，"步进回归"每步全量跑 337 项的策略可直接落地；新增架构约束断言（无反向 import/无循环依赖）与修复点单测应沿用既有 unittest+临时目录风格，与 delta-design §4 tests/ 描述（"随迁移同步更新 import 路径并新增架构约束断言测试"）一致。注意：qaAnswers 表述"pytest"，实测项目用 unittest discover，验证执行以 `python -m unittest discover -s tests` 为准（该命令已在对抗审查实测复现 `Ran 337 tests ... OK`）。

## 5. 可实施性检查

| 检查项 | 结论 |
|--------|------|
| 设计可实施性 | 可。7 步迁移顺序（state/config 支撑 → gateway → mr-review/resume → service/protection/digest → intent routing → behavior 收敛 → WSBot 委托化）由易到难、每步 337 单测全绿门禁 + 每步独立 commit（标注步序①~⑦）+ `git revert` 回滚（禁 reset --hard，保留审计轨迹），实操性与可回退性均已明确；`CFG` 保留过渡兼容、`_live()` 渐进迁移到 RuntimeContext，避免一次性大爆炸改法。行为不变验证三层落地路径清晰：(1) 基线验证——重构前全量跑 tests/（337 项）确认绿色；(2) 步进回归——每迁移一个函数族/模块后全量跑；(3) 修复点验证——每个 Bug 修复补针对性单测。 |
| 技术可行性 | 可行。纯 Python 标准库 + 既有 SDK，无新框架/组件；DD-003 并发竞争治理（`state.update` 受控入口 + 单一异步锁）与 DD-004 mtime 缓存均为常规成熟手法；纯函数（`_classify_resume_scan` 等）签名不变直接迁移风险低；外部依赖（网关 HTTP 4084/netstat/taskkill）均已按现有降级策略封装。codecheck CLI 已安装授权，静态检查（重点异常处理缺失/裸 except）可执行。 |

## 6. 与基线文档兼容性检查

| 基线文档 | 兼容性 | 备注 |
|----------|--------|------|
| spec.md | ✅（不适用） | `docs/spec.md` 当前不存在，本变更为首个规格化变更（delta-spec 头部声明 UC 编号自 UC001 起在本变更内分配），无既有 UC 冲突 |
| design.md | ✅（不适用） | `docs/design.md` 当前不存在，本变更为首个设计化变更（delta-design 头部声明），DD 编号连续无冲突（ADDED DD-001~006，MODIFIED DD-101/102，无同编号双状态） |

## 7. 关键业务信息追溯

<!-- 关键关注点：从 proposal 提取 KBI（行为规则/数据契约/流程时序/权限控制/非功能指标，以及其他可测试信息），逐条追溯 spec/design 覆盖。允许重组，禁止缺失/降级；缺失或降级 → Critical。五类为提取引导非白名单；proposal 不存在（快速模式）时整表豁免 -->

| 编号 | 类型 | 关键业务信息（可测试表述） | 来源 | spec 覆盖 | spec 状态 | design 覆盖 | design 状态 |
|------|------|---------------------------|------|-----------|-----------|-------------|-------------|
| KB-01 | 行为规则 | 真@才应答；7 群响应 + 6 群内部白名单（MR 红线豁免）重构前后不变 | proposal §1/§5、US-02 | 术语表"行为不变式"+ UC002 规则 3 + §8 约束 | ✅ | DD-002 P2、§10 约束 | ✅ |
| KB-02 | 行为规则 | MR 高风险回复保护四级（PROTECTED_RISK_LEVELS=high/medium_func/fail/unknown），high/medium_func 需代码证据/人工关闭，规则不变 | proposal §1（ch 系列）、US-02 验收 | 术语表"行为不变式"+ §8 约束 | ✅ | DD-004 protection 子模块"保护规则不变"、§10 约束 | ✅ |
| KB-03 | 行为规则 | FAQ 知识库命中行为不变 | proposal §5 兼容性、US-02 | 术语表+§8 | ✅ | DD-004 faq 子模块、DD-002 P2 | ✅ |
| KB-04 | 行为规则 | 补检扫描：仅 `mr_replay_on_startup=true` 且 WS 认证成功后触发、延迟 30s、回溯窗口 10 分钟 | US-01 验收 1 | 术语表"补检扫描"+ UC001 规则 1 + §8 | ✅ | DD-003 不变式清单 1、DD-001 链路核验（L6184-6185、L5103） | ✅ |
| KB-05 | 行为规则 | `_classify_resume_scan` 四类 state 判定（未处理→首检/中断 running→复检/失败→首检重检/done 全 ok→skip/done 有未完成→重检），单轮上限 3 生效（`mr_replay_max_per_scan`），不重复补检已完成 MR | US-01 验收 1/2 | UC001 规则 1/2 + UC002 规则 3 + §4.3 配置表 | ✅ | DD-003 不变式清单 2/3、DD-006 锚点（pending_steps 双格式兼容 L1179-1185） | ✅ |
| KB-06 | 行为规则 | 补检回执引用原消息（`mr_replay_scan_ack` 模板 + `send_reply_with_quote`）；`done_msg_ids` 幂等、落盘截断 100 | US-01 验收（引用原消息回执，proposal §3.1） | UC001 规则 + §8 约束 | ✅ | DD-003 不变式清单 4/5（L5174-5180、L5193） | ✅ |
| KB-07 | 行为规则 | 网关残留清理仅杀同名非端口 owner 实例（`WeLinkBot_3.0.4.0.exe` 且非 4080 端口 owner），正常实例保留，任一环节异常不阻塞启动 | US-01 验收 4 | UC001 规则 4 + 术语表"网关残留清理" + §8 | ✅ | DD-001 清理链路（L2725-2792）、DD-005"规则不变"、DD-003 不变式 6 | ✅ |
| KB-08 | 行为规则 | `_query_group_history` 失败三级降级返回 `[]`，不中断启动流程、不影响其余 MR 群补检 | US-01 验收 3 | UC001 规则 3 + UC003 规则 1 | ✅ | DD-003 三级降级（L1204-1241）、DD-005 集成设计 | ✅ |
| KB-09 | 流程时序 | 管理员补检/重检命令动线（群内"补检 <MR编号>"与私聊补跑/补检/重检/复检，`_handle_mr_replay_cmd` 入口）行为不变 | US 系列隐含，对抗审查 AC-02 修复补强 | 术语表"行为不变式"+ §8 约束（R2 修复后） | ✅ | DD-003 迁移表（L4754）+ §10 约束 | ✅ |
| KB-10 | 数据契约 | 5 个 ch35 配置项语义/默认值/开关行为不变：`mr_replay_on_startup`(true)/`mr_replay_scan_minutes`(10)/`mr_replay_max_per_scan`(3)/`mr_resume_scan_history`(false)/`mr_resume_scan_groups`([]) | US-02 验收 4（R1 修复后 5 键） | §4.3 配置语义表（5 行全）+ UC002 规则 4 | ✅ | DD-005/§9.1/§10、DD-006 P5 四源核对 | ✅ |
| KB-11 | 权限控制 | 既有权限模型不变（白名单/真@应答）；UC003 修复不得改变权限行为 | proposal §6 范围外、§5 | §4.5 权限设计（不涉及新权限，既有保持）+ UC003 规则 | ✅ | DD-006 修复纪律"权限行为不变"、§10 | ✅ |
| KB-12 | 非功能指标 | 337 项基线单测全绿；每项修复至少 1 条新增/修改单测覆盖原缺陷场景 | US-03 验收 4、§5 可测试性 | UC003 规则 5 + §8 验收基线 | ✅ | DD §10 验收基线 + 每步全量回归纪律 | ✅ |
| KB-13 | 非功能指标 | 消除已识别性能隐患（load_all_kb 重复 IO / ConfigLoader schema 重复读 / STATE 时序竞争），不引入新退化，不做基准测试 | US-03 验收 3、§5 性能 | UC003 规则 3/4 | ✅ | DD-004 6.1.4（mtime 缓存）、DD-006 6.1.4（三场景）、DD-003 `state.update` | ✅ |
| KB-14 | 流程时序 | 迁移纪律：每步全量单测全绿再进行下一步；测试失败定位为重构破坏则回退该步（`git revert` 独立 commit），不得改测试迁就 | US-02 验收 1（引申）、对抗审查 AC-03/R3 | UC002 分支/异常流程 | ✅ | DD-002 迁移顺序 + §10 迁移纪律（commit+revert 机制 R3 修复后） | ✅ |
| KB-15 | 其他 | 治理产物一一对应可追溯：问题清单（位置/现象/根因/严重级别/状态）与修复报告（根因/改动/验证方式/结果），无未验证即声称修复条目；遗留项须标注原因不被无声略去 | US-04 验收 1/2 | UC004 规则 1/2 + 分支流程 | ✅ | DD-006 6.1.7 审计文档 + §9.1 第 8 项 | ✅ |

**统计**：共提取 15 条 | 行为规则 8 / 数据契约 1 / 流程时序 2 / 权限控制 1 / 非功能指标 2 / 其他 1

**兜底检查**：五类之外的其他可测试业务信息已逐条核对——静态检查（codecheck CLI，重点异常处理缺失/裸 except，DD-006 锚点表覆盖）、`eabot/` 禁 `import earobot` 断言（DD-002 §1/§2 P1 测试断言固化）、日志可观测面不变（DD-003/004 6.1.7"迁移不改日志文案"）、增量检查全程只读（UC001 非功能+§8）、AC-04 `_live("mr_replay_on_startup", False)` 兜底与 schema 默认 true 不对称已登记为 UC003 排查锚点——均无遗漏、无降级。

## 7.5 字段存在性验证

<!-- 关键关注点：涉及数据字段时，用代码现状交叉核验字段存在性与语义。导出无值 ≠ 字段缺失，须判定映射断链还是真缺失 -->

本变更不涉及数据库/导出字段，涉及的数据字段为 **5 个 ch35 配置键**（行为不变式的配置载体），按代码现状四源核验（`eabot/config.py` / config.schema.json / config.example.json / docs/configuration.md；对抗审查已实测，本验证复核采信）：

| 字段名 | spec 声明 | design 声明 | 代码现状（四源核验） | 判定 | 严重级别 |
|--------|-----------|-------------|---------------------|------|----------|
| `mr_replay_on_startup` | §4.3 默认 true | DD-005/§10 默认 true 不变 | `eabot/config.py` L119 注册(bool)；schema 默认 true；example true；docs 一致；注意 `_live` 兜底 False（AC-04，见下） | 已存在，语义一致 | Info（兜底值不对称已登记 UC003 排查锚点） |
| `mr_replay_scan_minutes` | §4.3 默认 10 | 同左 | config.py L120(int)；schema/example/docs 三源均 10 | 已存在，语义一致 | — |
| `mr_replay_max_per_scan` | §4.3 默认 3（R2 修复后补齐） | DD-003 不变式 3 引用、§9.3 口径修正 | config.py L121(int)；schema/example/docs 三源均 3 | 已存在，语义一致 | — |
| `mr_resume_scan_history` | §4.3 默认 false | 同左 | config.py L122(bool)；schema/example/docs 三源均 false | 已存在，语义一致 | — |
| `mr_resume_scan_groups` | §4.3 默认 [] | 同左 | config.py L123(tuple)；schema/example/docs 三源均 [] | 已存在，语义一致 | — |

**核验结论**：共核验 5 个字段 | 已存在 5 / 新增 0 / 语义未明确 0 | Critical 0 / Warning 0（Info 1：AC-04 兜底值不对称——`earobot.py` L6184 `_live("mr_replay_on_startup", False)` 与 schema 默认 true 不对称；因 loader 侧 `_validate` 填充 schema default，运行时有效默认仍为 true，当前无实际行为差异；已登记为 UC003 配置一致性排查锚点，实施阶段处置，不构成本验证 Warning 级设计缺陷）

## 8. 验证结论

<!-- GATE_RESULT critical=0 warnings=0 -->
<!-- LLM: 必须将上方 GATE_RESULT 的 critical/warnings 更新为实际计数。引擎 parseFindings 优先读此锚点。 -->

GATE_RESULT: critical=0 warnings=0

### 8.1 总体评价
- [x] **[核心]** 通过 — 设计完整、一致、可实施
- [ ] 有警告 — 存在次要问题，建议修复后继续
- [ ] 不通过 — 存在严重问题，必须修复

### 8.2 问题汇总
| 优先级 | 问题描述 | 修复建议 |
|--------|----------|----------|
| 低（信息级，不阻塞） | AC-04：`_live("mr_replay_on_startup", False)` 代码兜底值与 schema 默认 true 不对称（运行时无行为差异） | 已登记为 UC003 配置一致性排查锚点（requirement-adversarial-report Retained Risks），实施阶段随 DD-006 配置一致性排查统一处置，本阶段不改代码 |
| 低（口径提示） | qaAnswers 表述"pytest"，项目实测为 unittest 体系（`python -m unittest discover -s tests`，337 项全绿实测复现） | 验证执行以 unittest discover 命令为准；新增单测沿用既有 unittest+临时目录 fixture 风格（tests/test_config.py `_Env` 模式），不引入 pytest 依赖 |

### 8.3 下一步行动
继续。设计阶段验证通过（对抗审查 P1×1/P2×2 均已修复并经代码实测复核；本验证零新增 Critical/Warning），可进入后续阶段（测试用例设计/任务拆分）。实施期按三层验证策略执行：基线验证（重构前全量 337 项）→ 步进回归（每步迁移后全量）→ 修复点验证（每修复补针对性单测），配 codecheck 静态检查与架构断言（无循环依赖/eabot 禁反向 import）。

## 9. 修复记录
| 轮次 | 修复内容 | 结果 |
|------|----------|------|
| 1 | （继承对抗审查轮）R1 proposal 配置口径 4→5 键；R2 delta-spec 补 `mr_replay_max_per_scan` 行为不变式与管理员补检/重检命令动线；R3 delta-design 迁移纪律补每步独立 commit + `git revert` 回滚机制——三处修复均经代码实测复核，本验证确认已生效 | 已修复（已验证） |
| 2 | 本轮验证未发现需修复项（critical=0，warnings=0；2 条信息级备注见 8.2，均已登记处置路径） | 无需修复 |

## 10. 修订记录
| 版本 | 修改内容 |
|------|----------|
| 1.0 | 初始版（基于 ch35 提交前代码口径生成，旧版作废） |
| 2.0 | 基于 ch35 提交后（a3b400b，2026-11-20）最新上游产物重新生成并覆盖：需求追溯/KBI 追溯更新至 5 配置键口径与 UC001~UC004；7.5 字段核验更新为 5 键四源实测；新增 tests/ 现状交叉核验（unittest 体系 + ch35 既有测试覆盖）；8.2 更新 AC-04 锚点与 unittest 口径备注 |

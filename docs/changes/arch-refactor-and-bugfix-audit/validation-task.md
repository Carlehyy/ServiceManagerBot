# 架构重构与存量 Bug 治理审计（arch-refactor-and-bugfix-audit）任务阶段验证

> 验证 tasks.md 的分解质量、设计一致性、粒度、依赖、测试覆盖。发现问题时按 interactionMode 修复 tasks.md。
> 本报告验证对象：`D:\00_MyProgramFiles\EAbot-feature-intent-routing-Refactor\changes\arch-refactor-and-bugfix-audit\tasks.md`（31 项任务：T0 门禁 3 项 + T01~T28）。代码事实抽查基于旧仓 `D:\00_MyProgramFiles\EAbot-feature-intent-routing`（只读，HEAD ccb8a3b，2026-11-23）。

## 1. 任务分解检查

### 1.1 任务清单
任务总数 **31 项**，分层分布：

| 分层 | 任务 | 数量 |
|------|------|------|
| 全局前置门禁（T0 系列） | T0.1（目录复制）、T0.2（基线单测）、T0.3（codecheck 基线） | 3 |
| 测试（TDD Red-phase/锚点） | T01~T06 | 6 |
| 后端-领域层（步序③④⑤⑥） | T07~T13 | 7 |
| 后端-应用层（步序①⑦） | T14~T16 | 3 |
| 后端-基础设施层（步序①②+支撑域） | T17~T19 | 3 |
| 后端-性能方案实现 | T20~T21 | 2 |
| 后端-日志实现（核验活动） | T22 | 1 |
| 增量检查与排查修复批次 | T23~T27 | 5 |
| 治理产物输出（UC004） | T28 | 1 |

数据模型（§2）/接口层（§4）/前端（§4）均显式标注"不涉及"，与 delta-spec §4.8（无前端）、delta-design §5（无前端）、"项目无数据库"口径一致——不涉及项均有依据，非遗漏。

### 1.2 分解质量评估
| 评估维度 | 结论 |
|----------|------|
| MECE完整性 | 完整——DD-001~006/DD-101/DD-102 共 8 个设计元素全部有任务对应（❌=0）；UC001~UC004 全覆盖；delta-ut-case 30 项 DTC 全部落位（11 项 ADDED 型独立测试任务 + 18 项 MODIFIED 型步进内嵌 + DTC-1201 流程门禁），无遗漏、无重复造测试任务 |
| 粒度均匀性 | 均匀——每任务修改文件 1~5 个；T07（resume 迁移，9 个函数/协程）与 T12（intent 迁移，classify+handlers 两文件）粒度偏大但函数族内聚、单一职责成立，符合"一次 AI 执行可完成"上限 |
| 依赖最简性 | 最简——迁移主线步序（①state/runtime→②gateway→③resume→④service/protection/digest/faq→⑤intent→⑥behavior→⑦WSBot/entry）即依赖链；§3 头部统一声明"隐含依赖 T23"避免逐条重复标注；T28 收口全部前置 |
| 测试先行性 | 是——T02/T03/T04/T06（Red）先于 T17/T20/T21/T25（Green）；T01/T05 为现状 Green 锚点固化（架构门禁/配置兜底防翻转），设计定位明确，非 TDD 例外 |

## 2. 任务与设计一致性检查

<!-- 关键关注点：每任务引用 DD-NNN；DTC-NNN 有对应任务 -->

### 2.1 DD 覆盖矩阵

| 设计元素 | DD编号 | 对应任务 | 状态 |
|----------|--------|----------|------|
| 增量检查（ch31~35 只读检视） | DD-001 | T23（T0.3 基线告警辅助） | ✅ |
| entry 收敛 + RuntimeContext + 分层架构 + 迁移顺序 | DD-002 | T0.1、T0.2、T01、T12、T13、T14、T15、T16、T17、T22 | ✅ |
| mr-review/resume（中断恢复+补检扫描+STATE 并发治理） | DD-003 | T02、T07、T17、T22 | ✅ |
| mr-review service/protection/digest/faq（含 load_all_kb 缓存） | DD-004 | T03、T08、T09、T10、T11、T20 | ✅ |
| gateway 网关生命周期（含 ch35 残留清理） | DD-005 | T18（T23 检查对象） | ✅ |
| 缺陷排查与根因修复（四类+产物） | DD-006 | T0.3、T04、T05、T06、T21、T23、T24、T25、T26、T27、T28 | ✅ |
| 支撑域依赖方向与异常策略 | DD-101 | T01、T02、T13、T17、T19、T25 | ✅ |
| entry/earobot.py 体量与职责收敛 | DD-102 | T15、T16 | ✅ |

**DD 覆盖结论：8/8，❌=0。**

### 2.2 UC 覆盖矩阵

| UC | 内容 | 覆盖任务 | 状态 |
|----|------|----------|------|
| UC001 | 增量检查（ch31~ch35 只读检视） | T23（+T24 检查对象含 ch35 新增路径） | ✅ |
| UC002 | 重构主线（行为不变） | T0.1/T0.2、T01、T07~T17、T22 | ✅ |
| UC003 | 排查修复（四类） | T17（STATE 治理）、T20/T21（性能）、T24（排查）、T25（异常）、T26（配置一致性）、T27（其余）、T06（Red 证据） | ✅ |
| UC004 | 问题清单 + 修复报告 | T28 | ✅ |

**UC 覆盖结论：4/4，每个 UC 至少被一个任务覆盖，且与 US-01~US-04 一一对应。**

### 2.3 任务落点真实性抽查（旧仓只读核验，2026-11-23 HEAD ccb8a3b）

- **顶层函数（earobot.py，30 个抽查）**：`load_state`(L483)/`save_state`(L496)/`skey`(L586)/`load_all_kb`(L703)/`write_kb`(L708)/`merge_pending_to_faq`(L788)/`action_mr_owner_digest`(L1028)/`_classify_resume_action`(L1150)/`_classify_resume_scan`(L1166)/`_query_group_history`(L1209)/`_notify_resume`(L1261)/`_review_inject_allow`(L1295)/`_mr_faq_path_for`(L1567)/`answer_question`(L1580)/`match_command`(L1666)/`match_chitchat`(L1691)/`classify_intent`(L1704)/`_parse_router_label`(L1720)/`_ws_port_listening`(L2724)/`_cleanup_stale_gateways`(L2742)/`start_welinkbot`(L2813)/`start_callback_server`(L6503)/`main`(L6521) 等 **全部存在** ✅
- **WSBot 方法（21 个抽查）**：`_execute_mr_output`(L3066)/`_judge_replies_llm`(L3559)/`_audit_reply_judge`(L3603)/`_apply_reply_verdicts`(L3621)/`_auto_resolve_issues`(L3703)/`_delete_old_recheck_notes`(L3803)/`_filter_closed_risks`(L4028)/`_build_mr_stats_line`(L4280)/`_build_mr_progress_list`(L4323)/`_enqueue_mr`(L4603)/`_drain_mr_queue`(L4644)/`_resolve_mr_number`(L4740)/`_handle_mr_replay_cmd`(L4797)/`_resume_mr_queue`(L4907)/`_resume_interrupted`(L4916)/`_resume_output`(L4980)/`_replay_scan_on_startup`(L5060)/`_handle_mr_link`(L5246)/`_start_mr_review`(L5317)/`_run_mr_review`(L5422)/`_safe_handle`(L6196)/`_on_raw_message`(L6216) **全部存在** ✅
- **关键常量/锚点**：`PROTECTED_RISK_LEVELS = ("high","medium_func","fail","unknown")`（eabot/behavior.py L549，T09 迁移目标 protection.py 属正常迁移）✅；`_live("mr_replay_on_startup", False)` 全仓唯一命中（earobot.py L6232，AC-04/DTC-1101 锚点成立）✅
- **ch35 配置键 5 个**：eabot/config.py L119~123 依次注册 `mr_replay_on_startup`/`mr_replay_scan_minutes`/`mr_replay_max_per_scan`/`mr_resume_scan_history`/`mr_resume_scan_groups` ✅
- **eabot/ 10 模块**：behavior(1075)/config(646)/session(263)/template(227)/paths(101)/prompts(62)/duty(49)/validators(48)/ws_sender(48)/errors(8 行占位，与 T19"8 行占位→扩展"描述一致) ✅；**eabot/ 当前无任何 `import earobot`**（T01 基线断言前提成立）✅
- **tests/ 16 个测试文件**（test_agent_fallback ~ test_watcher_config）✅；**全量单测实测：`Ran 346 tests ... OK`**（见 6.2 问题 W1，基线计数已修正）

**落点真实性结论：任务声明的全部修改文件/函数在旧仓当前代码中存在，无虚构落点。**

## 3. 任务粒度检查

> tasks.md 未提供预估工时字段（拆分规范以"一次 AI 执行可完成、建议修改 1~5 个文件"为粒度标准），下表以该标准评估。

| 任务编号 | 预估工时 | 粒度评估 | 建议 |
|----------|----------|----------|------|
| T0.1~T0.3 | — | 理想（单一动作/验证） | 无 |
| T01 | — | 理想（单测试文件、2 断言） | 无 |
| T02 | — | 理想（单测试文件） | 无 |
| T03 | — | 理想（单测试文件） | 无 |
| T04/T05 | — | 理想（同文件并入，口径清晰） | 无 |
| T06 | — | 可接受（mock 目标按 T24 清单校准，边界由上游产出限定） | 无 |
| T07 | — | 可接受（偏大：9 个函数/协程 + 测试切换；但同属 resume 函数族、单一模块目标，内聚成立） | 无 |
| T08~T11 | — | 理想（每任务单一子模块 + import 切换） | 无 |
| T12 | — | 可接受（偏大：classify.py + handlers.py 两新文件；按函数族归组，单一职责成立） | 无 |
| T13/T14 | — | 理想（依赖方向/容器单点改造） | 无 |
| T15 | — | 可接受（WSBot 70+ 方法体委托化，但均为机械薄委托，验收锚点明确 DTC-507） | 无 |
| T16 | — | 理想（收尾门禁，<500 行硬指标） | 无 |
| T17~T19 | — | 理想（单模块/单策略） | 无 |
| T20/T21 | — | 理想（单点 Green 实现） | 无 |
| T22 | — | 理想（纯核验活动） | 无 |
| T23/T24 | — | 可接受（只读检视/排查范围大但零代码变更，产出为清单条目） | 无 |
| T25~T27 | — | 可接受（按 T24 清单逐点修复，范围由上游产出动态限定） | 无 |
| T28 | — | 理想（文档产出） | 无 |

**粒度结论：31 项任务全部可单次 AI 执行完成；无过大任务（T07/T12/T15 偏大但内聚，不建议再拆——拆分会破坏"每步迁移一个函数族 + 独立 commit 回滚粒度"的迁移纪律）。**

## 4. 任务依赖检查

### 4.1 依赖关系图
```
门禁与检查（先行）：
T0.1 → T0.2 → T0.3
T0.2 → T23（UC001 只读检查）→ T24（UC003 只读排查）
T0.2 → T01/T02/T03/T04/T05（Red/锚点测试先行）
                       └→ T06（Red，待 T24 校准 mock 目标）

迁移主线（步序①~⑦，每步全量回归 + 独立本地 commit，禁 push）：
T02+T23 → T17（①state）→ T14（①runtime）→ T18（②gateway）→ T07（③resume）
T07 → T08（④service）∥ T09（④protection）∥ T10（④digest）∥ T11（④faq）
T08~T11 → T12（⑤intent）→ T13（⑥behavior）→ T19（支撑域收敛）→ T15（⑦WSBot 委托化）→ T16（⑦entry 收敛验收）

治理线（与迁移主线并行，均在 Refactor 目录）：
T03+T11 → T20（FAQ mtime 缓存 Green）
T04 → T21（schema 缓存 Green）
T24 → T06（Red 校准）→ T25（异常补齐 Green）
T05+T24 → T26（配置一致性）
T24 → T27（其余 Bug/逻辑+性能修复）

收尾：
T15 → T22（日志核验）
T16+T20+T21+T22+T23+T24+T25+T26+T27 → T28（问题清单+修复报告）
```

### 4.2 依赖问题
| 问题类型 | 涉及任务 | 说明 |
|----------|----------|------|
| 循环依赖 | — | 无（逐边核验：T17←{T02,T23}；T14←{T17,T23}；T18←{T17,T23}；T07←{T14,T18,T23}；T08~T11←T07；T12←{T08~T11}；T13←T12；T19←T13；T15←{T13,T19,T23}；T16←{T15,T20,T21}；T20←{T03,T11}；T21←T04；T25←{T06,T24}；T26←{T05,T24}；T27←T24；T28 收口全部——DAG 成立，无环） |
| 缺失依赖 | — | 无（§3 头部"全部代码变更任务隐含依赖 T23"统一声明，显式 Depends On 与其不冲突；T16 依赖 T20/T21 因入口收敛时缓存治理须已落位，正确） |

**补充核验（非缺陷，记录说明）**：T22（日志核验）仅依赖 T15——日志文案随域模块迁移（T07~T15）即定型，T16（entry 收敛）不改文案，且 T28 终检依赖同时含 T16/T22，覆盖闭环成立，可接受。

### 4.3 用户拍板前置条件落实检查（T0 门禁）
| 拍板前置条件 | 落实情况 | 状态 |
|--------------|----------|------|
| (1) 文档+代码均入 Refactor 目录 | T0.1 建目录整体复制（验收含原目录 `git status` 零变更）；T23/T28 产物路径显式指向 `...-Refactor\docs\changes\...`；拆分规范"本变更特有纪律"再固化 | ✅ |
| (2) 整体 copy 后重构、原目录只读 | T0.1 全量复制（含 .git，保留本地 commit 回滚能力）+ 技术约束"复制后原目录即为只读参照物" | ✅ |
| (3) 不推远端、仅本地 commit | T0 系列约束 + §3 迁移纪律"独立本地 commit / 禁 push 远端" + 拆分规范特有纪律，三处固化 | ✅ |
| 全部实施任务依赖 T0 | T0.1←T0.2←T0.3 链式门禁；T01~T05 显式依赖 T0.2；T06←T24←T23←T0.2；§3 全部代码变更任务经"T23←T0.2"传递依赖 T0；T28 依赖链末端收口——**31 项任务全部传递依赖 T0.1** | ✅ |

## 5. 测试任务检查

### 5.1 测试覆盖
| 检查项 | 结论 |
|--------|------|
| TDD成对（Red在前） | 是——T02(Red)→T17(Green)、T03(Red)→T20(Green)、T04(Red)→T21(Green)、T06(Red)→T25(Green) 四对齐全；T01/T05 为现状 Green 锚点固化（架构门禁/兜底防翻转），设计定位明确非缺对 |
| 测试覆盖充分 | 是——30 项 DTC 全部落位（映射矩阵见下），基线 346 项不动 + 新增只增补 |
| 集成测试与ut-case对应 | 是——每任务验收显式引用 DTC 编号；DTC-504/507 双落位（T07 主 + T18/T15 装配等价）口径一致 |

**DTC 落位映射矩阵（30 项全覆盖）**：

| DTC | 型 | 落位任务 |
|-----|----|----------|
| DTC-101/102 | MODIFIED | T12（迁移后等价锚点） |
| DTC-201/202 | MODIFIED | T09 |
| DTC-301 | MODIFIED | T11 |
| DTC-302/303/304 | ADDED | T03（Red）+ T20（Green） |
| DTC-401/402 | MODIFIED | T12 |
| DTC-501~508 | MODIFIED | T07（验收"DTC-501~508 全绿"；DTC-504 另落 T18、DTC-507 另落 T15） |
| DTC-601/602/603 | MODIFIED/ADDED | T18 |
| DTC-701/702 | ADDED | T01（另于 T13/T19/T16 验收复引为门禁） |
| DTC-801/802 | ADDED | T02（Red）+ T17（Green） |
| DTC-901/902 | ADDED | T04（Red）+ T21（Green） |
| DTC-1001 | ADDED | T06（Red）+ T25（Green） |
| DTC-1101 | ADDED | T05（锚点）+ T26（验收） |
| DTC-1201 | ADDED（流程门禁） | §3 迁移纪律每步验收（退出码 0、用例计数 ≥ 346+新增） |

## 6. 验证结论

<!-- GATE_RESULT critical=0 warnings=1 -->
<!-- LLM: 必须将上方 GATE_RESULT 的 critical/warnings 更新为实际计数。引擎 parseFindings 优先读此锚点。 -->

### 6.1 总体评价
- [x] **[核心]** 通过 — 任务分解完整、与设计一致、粒度合理
- [ ] 有警告 — 存在次要问题
- [ ] 不通过 — 存在严重问题

（两处事实性偏差已于本轮直接修复 tasks.md 并同步两处副本；剩余 1 项低级警告为上游文档口径漂移，不影响可执行性。）

### 6.2 问题汇总
| 优先级 | 问题描述 | 修复建议 |
|--------|----------|----------|
| 中（已修复） | W1 基线单测计数过期：tasks.md 全文以"337 项基线"为验收口径，但旧仓当前 HEAD（ccb8a3b）实测 `python -m unittest discover -s tests` = **Ran 346 tests ... OK**（ch36/ch37 提交在 a3b400b 之后新增 9 项）；若不修正，T0.2 验收第一步即失败 | 已修复：全文 337→346，T0.2 验收补实测口径注记 |
| 低（已修复） | W2 DTC 计数口径：tasks.md 引用"27 项 DTC"，delta-ut-case 实际编号条目 30 项（其 §7.1"合计 27"恰好只统计到 DTC-902，漏计 DTC-1001/1101/1201） | 已修复：tasks.md 两处"27 项 DTC"→"30 项 DTC"；上游 delta-ut-case §7.1 统计口径建议后续修订（不阻塞本阶段） |
| 低（遗留警告） | W3 行号/体量口径漂移：delta-design 基于 a3b400b（ch35），当前 HEAD 已含 ch36/ch37——earobot.py 现 6580 行（设计口径 6532）、eabot/behavior.py 1075 行（1043）、函数行号整体 +9~+17（如 `start_welinkbot` L2813 vs L2796）；tasks.md 中 T10"L4268-4526"、T12"L1732-2548"、T24"6532 行"等行号引用随之上漂 | 任务落点以函数名/模块名为锚（已逐项实测存在），行号仅辅助定位，不阻塞；建议实施期一律以函数名定位、T24 排查以当前实际行数为准，无需改 tasks.md |
| 低（记录说明） | W4 `PROTECTED_RISK_LEVELS` 现位于 eabot/behavior.py L549（非 earobot.py）：T09 保护链迁移将其随迁至 protection.py 属正常迁移，DTC-201 断言 import 切换至 eabot.mr_review.protection 与此一致 | 无需处置（记录以免实施时误判落点缺失） |

### 6.3 下一步行动
继续（进入实施阶段：T0.1 建目录复制 → T0.2 基线 346 项绿 → T0.3 codecheck 基线 → 按依赖图执行）。

## 7. 修复记录
| 轮次 | 修复内容 | 结果 |
|------|----------|------|
| 1 | W1：tasks.md 全文 "337"→"346"（25 处），T0.2 验收补"实测口径"注记（337 为 ch35/a3b400b 时点计数，ch36/ch37 新增 9 项） | 已修复（Refactor 主目录 + openspec 副本两处同步） |
| 1 | W2：tasks.md "27 项 DTC"→"30 项 DTC"（头部引用与 §1 落位策略说明共 2 处） | 已修复（两处同步） |
| 1 | W3：行号漂移——评估为不阻塞（落点锚为函数名，全部实测存在），按建议记录，未改 tasks.md | 遗留（低，随实施自然消解） |

## 8. 修订记录
| 版本 | 修改内容 |
|------|----------|
| 1.0 | 初始：任务分解/设计一致性/DD 与 UC 覆盖/粒度/依赖（含 T0 前置条件核验）/测试覆盖（30 项 DTC 矩阵）/落点真实性抽查（60+ 函数与常量实测）验证；修复基线计数 337→346 与 DTC 计数 27→30 |

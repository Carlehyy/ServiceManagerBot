# 需求对抗审查报告（arch-refactor-and-bugfix-audit）

> 审查对象：本变更 proposal.md / delta-spec.md / delta-design.md（基于 ch35 后 a3b400b 重新生成的最新版，旧报告作废覆盖）。
> 审查时间：2026-11-20。执行角色：PLM Harness 需求对抗审查（Producer/Challenger/Acceptance Verifier/Repairer/Gatekeeper 单代理轮转，共 1 轮收敛，自动推进未向用户提问）。
> 代码基线：a3b400b（HEAD），全部锚点在当前工作区实测核验。

## Source Artifacts Reviewed

| 产物 | 路径 | 版本说明 |
|------|------|----------|
| proposal.md | openspec/changes/arch-refactor-and-bugfix-audit/proposal.md | ch35 后重生成版 |
| delta-spec.md | 同目录 delta-spec.md | ch35 后重生成版 |
| delta-design.md | 同目录 delta-design.md | ch35 后重生成版（行号口径 6532 行） |
| 代码核验 | earobot.py / eabot/config.py / eabot_config/* / docs/configuration.md / tests/ | 当前工作区实测 |

**事实核验结论（Producer 重述经代码裁决）**：
- earobot.py 6532 行、111 个顶层函数 ✓（wc -l / grep -c 实测）
- 抽查约 20 个行号锚点全部命中：`_classify_resume_action` L1141、`_classify_resume_scan` L1157、`_query_group_history` L1192、`_notify_resume` L1244、`_review_inject_allow` L1278、`_cleanup_stale_gateways` L2725、`_ws_port_listening` L2707、`classify_intent` L1687、`answer_question` L1563、`load_all_kb` L694、`_handle_mr_link` L5203、`_start_mr_review` L5274、`_run_mr_review` L5379、`_judge_replies_llm` L3528、`action_mr_owner_digest` L1019、`_execute_mr_output` L3049、`_resume_interrupted` L4873、`_replay_scan_on_startup` L5017、`_handle_mr_replay_cmd` L4754、`WSBot` L2823、`start_callback_server` L6455、`main` L6473、认证后补检触发 L6184、启动清理调用 L6491 ✓
- eabot/ 10 模块及各文件行数（1043/646/263/227/101/62/49/48/48/8）全部 ✓
- `eabot/config.py` L119-123 注册 ch35 配置键 **5 个** ✓；schema/example/docs 三处默认值（true/10/3/false/[]）全部一致 ✓
- 337 项单测实际运行 `Ran 337 tests ... OK` ✓；tests/ 16 个 test_*.py ✓
- ch35 提交中 earobot.py 变更 764 行 ✓（"ch35 新增 764 行"口径成立）
- `_classify_resume_scan` 四分支判定逻辑（entry 空→review / running→resume / fail→review / done 且 pending_steps 全 ok→skip / done 有未完成→review，含 pending_steps 双格式兼容 L1179-1185）与设计 DD-003 描述逐条一致 ✓

## Attack Cases

| ID | Severity | Target | Finding | Suggested Repair | Status |
|----|----------|--------|---------|------------------|--------|
| AC-01 | P1 | proposal.md、delta-spec.md | 配置项数量口径错误：proposal（§1/§3.1/US-01/US-02 验收标准）与 delta-spec（UC001 流程、4.3 配置表、UC001/UC002 规则说明、§8 约束）均写"4 个新配置项"，但 `eabot/config.py` L119-123 实际注册 **5 个**（含 `mr_replay_max_per_scan`，默认 3，为"单轮上限 3"不变式的配置载体）。单轮上限是行为不变式核心条目，其配置载体在规格中被遗漏，契约不完整 | 统一修正为 5 个配置项，4.3 配置语义表补 `mr_replay_max_per_scan` 行，各 Given 子句补 `mr_replay_max_per_scan=3` | 已修复（R1/R2） |
| AC-02 | P2 | delta-spec.md | 行为不变式清单遗漏管理员补检/重检命令动线：`_handle_mr_replay_cmd`（L4754，群内"补检 <MR编号>" L5721 与私聊补跑/补检/重检/复检 L5774 两个入口）是对外可观测行为且在 delta-design DD-003 迁移表中列为迁移对象，但 delta-spec 术语表"行为不变式"与 §8 约束清单未包含——迁移该入口时无规格级不变式保护 | 行为不变式术语与 §8 约束补"管理员补检/重检命令动线行为不变" | 已修复（R2） |
| AC-03 | P2 | delta-design.md | 回滚可行性未给出机制：§10 迁移纪律仅说"回退该步"，未定义步骤边界与回滚操作方式，7 步渐进迁移在巨石文件上手工回退实操性存疑 | 迁移纪律补"每步一个独立 git commit（标注步序①~⑦），回滚 = git revert 该步 commit" | 已修复（R3） |
| AC-04 | Info | earobot.py L6184 | 代码级 fallback 默认值不对称：`_live("mr_replay_on_startup", False)` 兜底为 False，而 schema 默认 true（loader 侧 `_validate` 填充 schema default，运行时有效默认 true，与文档一致），当前无实际不一致，属 UC003 配置一致性排查候选 | 登记为 UC003 排查锚点，不在本审查修代码 | 记录（实施阶段处置） |
| AC-05 | Info | 三产物 | "行为不变"可验证定义完整性核验：ch35 补检扫描（回溯窗口/state 判定/单轮上限 3/引用回执/静默降级）与网关清理（同名非端口 owner）均已纳入 delta-spec 术语表、§8 约束、DD-003 六条不变式清单与 DD-002 P2 原则——修复 AC-02 后**完整**；337 单测基线与实测一致；每步回归基线（全量单测全绿）明确 | 无需修复 | 通过 |
| AC-06 | Info | 三产物 | 行号锚点真实性核验：抽查 20+ 处全部命中、模块数/各文件行数/顶层函数数/测试文件数与代码事实一致，无虚构锚点 | 无需修复 | 通过 |

## Scorecard

| 维度 | 评估 |
|------|------|
| 代码锚点真实性 | 优（20+ 锚点实测全命中，无虚构） |
| 行为不变式完整性 | 修复后优（ch35 两机制 + 管理员补检命令均在列；遗留仅 AC-04 兜底值登记项） |
| 验证基线可执行性 | 优（337 实测全绿，可复现命令 `python -m unittest discover -s tests`） |
| 回滚可行性 | 修复后良（每步独立 commit + git revert 机制已明确） |
| 文档口径一致性 | 修复后优（4→5 键口径统一；config.py/schema/example/docs 四源默认值实测一致） |

## Repairs Applied

1. **R1（proposal.md，对应 AC-01）**：§1 "4 个配置项"→"5 个配置项"（补 `mr_replay_max_per_scan`）；§3.1 改"5 个新配置项（含单轮上限键）"；US-01 验收标准 Given 补 `mr_replay_max_per_scan=3`；US-02 验收标准 "4 个"→"5 个"。
2. **R2（delta-spec.md，对应 AC-01/AC-02）**：UC001 基本流程 "4 个"→"5 个"；4.3 配置语义表补 `mr_replay_max_per_scan`（默认 3）行；UC001 规则说明 Given 补 `mr_replay_max_per_scan=3`；UC002 规则 4 列全 5 键；术语表"行为不变式"与 §8 约束补管理员补检/重检命令动线（`_handle_mr_replay_cmd` 入口）。
3. **R3（delta-design.md，对应 AC-03）**：§10 迁移纪律补每步独立 git commit + `git revert` 回滚机制（禁 reset --hard，保留审计轨迹）。
4. 三份修复后产物已用 Read+Write/Edit 同步至 `docs/changes/arch-refactor-and-bugfix-audit/` 同名文件，diff 校验双目录完全一致（ALL-SYNCED）。

## Retained Risks

- AC-04：`_live("mr_replay_on_startup", False)` 兜底值与 schema 默认 true 不对称——已登记为 UC003 配置一致性排查锚点，实施阶段处置（当前运行时行为无差异，不构成需求缺陷）。
- 6532 行级行号锚点将随后续实施提交漂移，属固有风险；实施阶段以函数名+语义定位为准，行号仅作重生成时点快照。

## Human Questions

无。全部问题均可由代码事实裁决，已自动处置完毕。

## Loop Summary

- 轮次：1 轮（Challenger 攻击 6 例 → Verifier 定级 P1×1 / P2×2 / Info×3 → Repairer 最小化修复 3 处产物文档 → diff 复核双目录同步一致 → 收敛，无需第 2 轮）。
- **Gatekeeper 决定：pass**。P1/P2 全部修复且经代码实测复核；无 P0 阻塞项；无需人工裁决项。
- 计数：P0=0，P1=1（已修复），P2=2（已修复），Info=3（2 项核验通过、1 项登记为实施阶段排查锚点）。

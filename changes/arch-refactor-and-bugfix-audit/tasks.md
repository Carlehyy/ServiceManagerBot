# 架构重构与存量 Bug 治理审计（arch-refactor-and-bugfix-audit）任务清单

> 基于 delta-spec（UC001~UC004）/ delta-design（DD-001~DD-006、DD-101/DD-102）/ delta-ut-case（30 项 DTC）/ validation-design（15 条 KBI）拆解为可执行任务。遵循 TDD 铁律：Red→Green→Refactor。
>
> **用户拍板前置条件（2026-11-23，全局强制）**：
> (1) 本次重构所有文档（问题清单/修复报告等全部产物）均放入 `D:\00_MyProgramFiles\EAbot-feature-intent-routing-Refactor`；
> (2) 改代码前整体 copy `D:\00_MyProgramFiles\EAbot-feature-intent-routing` 到 Refactor 目录，重构只在新目录进行，**原目录只读不动**；
> (3) 重构后代码**不提交、不推送远端 git 仓**；Refactor 目录内可做**本地 commit**（便于逐步回滚），**禁止 push**；新代码仓/新分支由用户后续规划。

## 0. 全局前置门禁（T0 系列，用户拍板）

> 所有其他任务（测试/迁移/排查/修复/产出）均依赖 T0 系列完成；其中全部代码变更类任务另隐含依赖 T23（UC001 增量检查完成，见 3.8 节前置说明）。

- [x] T0.1 建立 Refactor 目录并整体复制代码库 [DD-002] [UC002]
  - 修改：新建 `D:\00_MyProgramFiles\EAbot-feature-intent-routing-Refactor`（自 `D:\00_MyProgramFiles\EAbot-feature-intent-routing` 全量复制，**含 .git**——保留本地 commit 回滚能力，直接全量复制、不排除任何文件）
  - 验收：Refactor 目录文件清单与原目录一致（含 .git、eabot/、tests/、earobot.py、prompts/、eabot_config/ 等）；原目录保持只读不动（原目录 `git status` 无新增变更）
  - **技术约束**: 复制后原目录即为只读参照物，禁止在原目录产生任何写入（含 git 操作）；复制为一次性全量快照，后续所有任务的工作目录均为 Refactor 目录
  - Depends On: 无

- [x] T0.2 Refactor 目录全量跑 unittest 确认 346 项基线绿 [DD-002] [UC002]
  - 修改：无代码变更（仅执行验证）
  - 验收：`python -m unittest discover -s tests`（Refactor 目录内）输出 `Ran 346 tests ... OK`（实测口径：2026-11-23 当前 HEAD ccb8a3b 全量 346 项绿；上游文档口径 337 为 ch35/a3b400b 时点计数，ch36/ch37 提交新增 9 项所致，以 T0.2 实际运行计数为准）
  - **技术约束**: 测试体系为 unittest（禁引入 pytest）；若失败禁止修改测试代码，须定位为复制/环境问题并修复后重跑
  - Depends On: T0.1

- [x] T0.3 codecheck 可用性检查 [DD-006] [UC003]
  - 修改：无代码变更；基线告警记录进问题清单初稿（存放 Refactor 目录，见 T23 路径）
  - 验收：codecheck CLI 在 Refactor 目录可执行静态检查（重点：异常处理缺失/裸 except），基线告警数目与分布记录在案
  - **技术约束**: codecheck 为已安装授权的既有 CLI，不新增组件；本任务仅记录不修复（修复归 3.8 节批次）
  - Depends On: T0.2

## 1. 测试（TDD Red-phase）

> delta-ut-case.md 30 项 DTC 落位策略（不重复造测试任务）：
> - **ADDED 型独立测试**列于本节（T01~T06），作为 Red-phase 规格；
> - **MODIFIED 型**（DTC-101/102、201/202、301、401/402、501~508、601~603）为步进回归载体，**内嵌于 3.x 各迁移任务的"先迁移/补测试（import 切换）→ 实现 → 全量回归"步骤**，断言不变、仅 import 路径随迁移切换；
> - **DTC-1201 为流程型门禁**：不落单个测试方法，落位于每步迁移验收（全量 unittest 退出码 0、用例计数 ≥ 346+新增；失败 `git revert` 该步 commit，禁止修改断言）。

- [x] T01 新增 test_architecture.py 架构约束断言（Green 锚点固化） [DD-002] [DD-101] [UC002] [DTC-701] [DTC-702]
  - 修改：`tests/test_architecture.py`（新增）
  - 验收：当前 eabot/ 现状下两断言通过（作为架构门禁基线先行固化）：① eabot/**/*.py 全部 import 语句（AST 遍历，含函数体内延迟 import）不含 earobot（DTC-701）；② eabot 包内模块 import 图 BFS 拓扑检测无环、业务域（mr_review/intent/behavior）不 import entry（DTC-702）。迁移全程随每步全量回归执行
  - **技术约束**: 用 ast 解析 Import/ImportFrom 节点（禁正则文本扫描，须覆盖延迟 import）；纯标准库，无环境约束
  - Depends On: T0.2

- [x] T02 编写 eabot/state.py STATE 受控访问测试（Red） [DD-003] [DD-101] [UC003] [DTC-801] [DTC-802]
  - 修改：`tests/test_state_controlled.py`（新增，命名与模块域对齐）
  - 验收：测试失败（Red）——eabot/state.py 尚不存在；覆盖：10 个并发 `state.update("counter", fn)` 串行化、终值=初值+10、save_state 调用计数=10（DTC-801）；写后内存与 state.json 落盘内容一致（DTC-802）
  - **技术约束**: unittest + Mock（save_state 记录调用时序）；签名以 DD-003 为准（`state.update(key, fn)`）；`_Env` 临时目录承载真实 state.json
  - Depends On: T0.2

- [x] T03 编写 load_all_kb mtime 缓存测试（Red） [DD-004] [UC003] [DTC-302] [DTC-303] [DTC-304]
  - 修改：`tests/test_faq_cache.py`（新增）
  - 验收：测试失败（Red）——当前无缓存实现：文件未变连续两次调用 read_count 不为 1（DTC-302）；mtime 变化后读到新内容、首载与文件缺失不崩溃（DTC-303/304 锚点同时就位）
  - **技术约束**: `_Env` 临时目录 fixture（test_config.py 模式）控制 mtime；读点 Mock 计数
  - Depends On: T0.2

- [x] T04 编写 ConfigLoader schema 缓存测试（Red） [DD-006] [UC003] [DTC-901] [DTC-902]
  - 修改：`tests/test_config_schema_cache.py`（新增）
  - 验收：测试失败（Red）——当前 schema 逐次解析：连续多次 load/validate 解析计数 > 1（DTC-901）；schema 变更（mtime 变化）后新规则生效断言就位（DTC-902）
  - **技术约束**: 真实 schema 拷贝 + `_Env`（test_config.py 模式）；多次 load 的配置 dict 断言相等
  - Depends On: T0.2

- [x] T05 编写配置兜底锚点测试（现状锚点固化） [DD-006] [UC003] [DTC-1101]
  - 修改：`tests/test_config_schema_cache.py`（并入，口径见 delta-ut-case §12）
  - 验收：当前通过（Green 锚点）——config.json 不写 `mr_replay_on_startup` 键时 loader 有效默认为 true（schema default 填充），`_live("mr_replay_on_startup", False)` 兜底在该路径不被命中；本锚点用于防止 T26 对称修复时引入行为翻转
  - **技术约束**: `_Env` 真实 schema；断言预期值来源 schema default（四源核验结论），非实现代码
  - Depends On: T0.2

- [x] T06 编写 behavior IO 异常路径测试（Red，mock 目标按排查清单校准） [DD-006] [DD-101] [UC003] [DTC-1001]
  - 修改：`tests/test_behavior_io_degrade.py`（新增）
  - 验收：对 T24 排查产出的 behavior IO 触达点清单逐点断言：异常捕获 + 一行 WARN/ERROR 日志（类型+消息）+ 不向上抛 + 返回既有降级值；未捕获点先 Red（即缺陷证据，修复后 Green）
  - **技术约束**: mock 目标清单以 T24 排查结论为准（DTC-1001 意图不变：IO 异常→日志→不崩溃）；日志风格与 `[补检]`/`[网关清理]` 一致
  - Depends On: T24

## 2. 数据模型

不涉及（项目无数据库；STATE/state.json、chat.jsonl、FAQ.md 等文件契约不变，由行为不变式与全量回归承载）。

## 3. 后端实现

> **迁移纪律（delta-design §10，每步强制）**：每步迁移一个函数族 → Refactor 目录内 `python -m unittest discover -s tests` 全量回归（346 基线 + 本清单新增，DTC-1201 门禁）→ 独立**本地** commit（消息标注步序①~⑦）→ 失败 `git revert` 该步 commit（禁 reset --hard、禁改测试迁就、**禁 push 远端**）。
> **隐含依赖**：本节全部代码变更任务 Depends On: T23（UC001 增量检查完成且结论已记录）——下列条目不再重复标注。

### 3.1 领域层

- [x] T07 新建 eabot/mr_review/resume.py（步序③：中断恢复 + ch35 补检扫描迁移） [DD-003] [UC001] [UC002] [UC003]
  - 修改：`eabot/mr_review/resume.py`（新建）、`earobot.py`（原位函数删除/过渡 re-export）、`tests/`（import 切换，断言不变）
  - 内容：`_classify_resume_action`/`_classify_resume_scan`/`_review_inject_allow` 纯函数直接迁移（签名不变）；`_notify_resume`（失败不抛语义保留）；`_resume_interrupted`/`_resume_output`/`_resume_mr_queue`/`_replay_scan_on_startup`（含 `_scan_local`/`_parse_history` 数据源，epoch ms→s 归一与多字段名兼容原样保留）/`_handle_mr_replay_cmd` 改为收 context/bot 句柄的模块级协程；`_resume_pending` 收集改为模块初始化函数（WSBot 装配时调用）
  - 验收：DTC-501~508（迁移后等价）全绿 + 346 全量绿；DD-003 六条行为不变式逐条对照通过（触发/判定路由/单轮上限/回执模板/幂等截断 100/三级降级）；步序③ 本地 commit
  - **技术约束**: 签名不变或仅以 context 显式化隐式全局依赖；pending_steps 双格式兼容（`{step:{"ok":bool}}` 与 `{step:"ok"/"fail"}`）原样保留；`[补检]`/`[恢复]` 日志文案不变
  - Depends On: T14, T18, T23

- [x] T08 新建 eabot/mr_review/service.py（步序④a：MR 检视执行链） [DD-004] [UC002]
  - 修改：`eabot/mr_review/service.py`（新建）、`earobot.py`、`tests/`
  - 内容：`_handle_mr_link`（引用多链接提取回归面保留）、`_start_mr_review`、`_run_mr_review`、`_execute_mr_output`（note/discussion/notify 三步骤 + `_step` 重试）、排队族（`_enqueue_mr`/`_drain_mr_queue`/`_mr_queue_*`）、`_resolve_mr_number`
  - 验收：346 + 新增全绿；MR 检视闭环行为不变（`force_recheck`/`send_emoji` 语义不变）；步序④ 本地 commit
  - **技术约束**: 并发控制维持 agent_client 层（`_mr_repo_busy` 语义不变）；`[MR检视]` 日志文案不变
  - Depends On: T07

- [x] T09 新建 eabot/mr_review/protection.py（步序④b：高风险回复保护） [DD-004] [UC002] [DTC-201] [DTC-202]
  - 修改：`eabot/mr_review/protection.py`（新建）、`earobot.py`、`tests/`
  - 内容：`_judge_replies_llm`/`_audit_reply_judge`/`_apply_reply_verdicts`/`_auto_resolve_issues`/`_delete_old_recheck_notes`/`_filter_closed_risks` 等保护链
  - 验收：DTC-201/202 全绿（`PROTECTED_RISK_LEVELS` 四级口径 high/medium_func/fail/unknown 不变；high/medium_func 无代码证据不自动关闭）；346 全量绿；步序④ 本地 commit
  - **技术约束**: 保护规则不变（只搬迁不改规则）；迁移不改日志文案
  - Depends On: T07

- [x] T10 新建 eabot/mr_review/digest.py（步序④c：定时摘要与进度查询） [DD-004] [UC002]
  - 修改：`eabot/mr_review/digest.py`（新建）、`earobot.py`、`tests/`
  - 内容：`action_mr_owner_digest`、`_build_mr_stats_line`、`_build_mr_progress_list` 及进度查询族（L4268-4526）
  - 验收：346 全量绿；定时 MR 摘要与进度查询口径不变；`[MR摘要]` 日志文案不变；步序④ 本地 commit
  - **技术约束**: 摘要口径与聚合规则不动（只调结构不改规则）
  - Depends On: T07

- [x] T11 新建 eabot/mr_review/faq.py（步序④d：FAQ 迁移，行为不变） [DD-004] [UC002] [DTC-301]
  - 修改：`eabot/mr_review/faq.py`（新建）、`earobot.py`、`tests/`
  - 内容：`load_all_kb`/`write_kb`/`merge_pending_to_faq`/`answer_question`/`_mr_faq_path_for`
  - 验收：DTC-301（命中行为不变）全绿；346 全量绿；步序④ 本地 commit（mtime 缓存治理独立为 T20，不在本步混入）
  - **技术约束**: 本步纯搬迁、读语义不变；缓存改造仅限 T20
  - Depends On: T07

- [x] T12 新建 eabot/intent/（步序⑤：意图路由迁移） [DD-002] [UC002] [DTC-101] [DTC-102] [DTC-401] [DTC-402]
  - 修改：`eabot/intent/classify.py`（`classify_intent`/`match_command`/`match_chitchat`/`_parse_router_label`）、`eabot/intent/handlers.py`（handle_* 分发族，L1732-2548 按函数族归组）、`earobot.py`、`tests/`
  - 验收：DTC-101/102（迁移后等价锚点，冻结期望表逐条一致、无新增标签集合）+ DTC-401/402（真@才应答、7 群响应 + 6 群白名单 MR 红线豁免）全绿；346 全量绿；步序⑤ 本地 commit
  - **技术约束**: 路由与配置加载解耦（向下仅依赖行为层接口/支撑域）；分发标签集合不变（UC002 规则 4）
  - Depends On: T08, T09, T10, T11

- [x] T13 behavior 编排收敛（步序⑥） [DD-002] [DD-101] [UC002]
  - 修改：`eabot/behavior.py`（依赖方向调整：只依赖支撑域、经 context 显式依赖；36 个纯函数与 `MRReviewTask` 类不动）、`earobot.py`
  - 验收：behavior 不 import entry/runtime 全局符号（DTC-701/702 全绿）；346 全量绿；步序⑥ 本地 commit
  - **技术约束**: 仅调整依赖方向与调用接线，不改任何业务规则
  - Depends On: T12

### 3.2 应用层

- [x] T14 新建 eabot/runtime.py（RuntimeContext，步序①） [DD-002] [UC002]
  - 修改：`eabot/runtime.py`（新建）；`earobot.py`（装配点接入）
  - 内容：RuntimeContext 依赖注入容器——STATE（经 eabot/state.py 受控访问）、CONFIG_LOADER/`_live` 配置读取、SECRETS、bot 发送句柄（send_group_message/send_reply_with_quote/send_emoji_reply）、AGENT、RECORDS_DIR/FAQ 路径；`CFG` 全局保留过渡兼容并加注释"禁新引用"
  - 验收：`RuntimeContext.live()/state()/sender()` 可用；346 全量绿；步序① 本地 commit（与 T17 同步序）
  - **技术约束**: 不删除 `CFG` 符号本身；现有 `_live()` 读配置路径渐进迁移，不一次性大爆炸
  - Depends On: T17, T23

- [x] T15 WSBot 方法体委托化收敛（步序⑦a） [DD-002] [DD-102] [UC002]
  - 修改：`earobot.py`（WSBot 仅保留 WS 连接/认证/消息泵 `_on_raw_message`/去重窗口 5s/批量缓冲 3.0s，业务方法体改薄委托各域模块）
  - 验收：346 + 新增全绿（补检/恢复触发装配——认证成功后 `create_task(_replay_scan_on_startup())` 与延迟 30s 语义等价，DTC-507）；去重/防抖时序不变；步序⑦ 本地 commit
  - **技术约束**: 消息泵仅做分发；不改去重窗口与批量防抖时序（DD-002 6.1.4 场景 2）
  - Depends On: T13, T19, T23

- [x] T16 earobot.py 入口收敛验收（步序⑦b，收尾门禁） [DD-002] [DD-102] [UC002]
  - 修改：`earobot.py`（收敛为 `main()` 启动序——模块扫描 → 配置热加载 watch → `_cleanup_stale_gateways`（委托 eabot/gateway.py）→ `start_welinkbot` → AGENT 构建 → WSBot 实例化 → 回调服务 → 调度器 → connect()——+ WSBot 骨架 + HTTP 回调装配）
  - 验收：earobot.py 目标 <500 行；DTC-701/702 全绿；346 + 新增全量绿；codecheck 通过；启动序逐项不变
  - **技术约束**: HTTP 回调 `start_callback_server` 路径与报文契约不变；DD-102 体量目标为验收标准
  - Depends On: T15, T20, T21

### 3.3 基础设施层

- [x] T17 新建 eabot/state.py（步序①：STATE 受控访问） [DD-002] [DD-003] [DD-101] [UC002] [UC003]
  - 修改：`eabot/state.py`（新建）：`load_state`/`save_state`/`skey` 迁移 + `state.update(key, fn)` 受控变更入口（单一异步锁串行化写-落盘；读取路径无锁、快照语义与现状一致）
  - 验收：T02 Red → Green（DTC-801/802 并发无丢失更新、写后内存与落盘一致）；346 全量绿；步序① 本地 commit
  - **技术约束**: `save_state` 既有直调点在本步同步切换到受控入口（模块间接口变更须同一变更内同步所有调用方）；读快照语义不变
  - Depends On: T02, T23

- [x] T18 新建 eabot/gateway.py（步序②：网关生命周期管理） [DD-005] [UC001] [UC002] [DTC-601] [DTC-602] [DTC-603] [DTC-504]
  - 修改：`eabot/gateway.py`（新建）、`earobot.py`、`tests/`
  - 内容：`start_welinkbot`、`_ws_port_listening`、`_cleanup_stale_gateways`（仅 Windows、仅杀同名 `WeLinkBot_3.0.4.0.exe` 且非 4080 端口 owner、任一解析失败打印不阻塞——规则不变）、`_query_group_history`（三级降级返回 `[]` 原样保留：配置不存在→配置读取失败→请求异常/非 0 code）
  - 验收：DTC-601/602/603 + DTC-504 全绿；`[网关清理]` 日志文案不变；346 全量绿；步序② 本地 commit
  - **技术约束**: 依赖仅支撑域（config 读 welinkbot_config 路径）；`WeLinkBot_3.0.4.0.exe` 镜像名硬编码**评估不改**（DD-005 风险点：仅登记为 T24 排查项，未拍板不动）
  - Depends On: T17, T23

- [x] T19 支撑域依赖方向收敛 + errors.py 异常策略扩展 [DD-101] [UC002] [UC003]
  - 修改：`eabot/errors.py`（8 行占位 → 统一异常分类与降级约定）、`eabot/config.py`/`session.py`/`ws_sender.py` 等（`CFG` 直读路径标注"禁新引用"并完成向 RuntimeContext 的收尾迁移）
  - 验收：DTC-701/702 全绿（eabot 无反向 import、无循环依赖、业务域不 import entry）；裸 except 清零（codecheck + 人工核验）；346 全量绿；独立本地 commit
  - **技术约束**: 支撑域仅被 runtime/业务域/entry 单向依赖；异常策略统一为"IO/网络边界 try/except + 日志、禁止裸 except"（P3）
  - Depends On: T13

### 3.4 接口层

不涉及新增 API（HTTP 回调 `start_callback_server` 报文契约不变，由 346 全量回归与 T15 装配等价承载）。

### 3.5 性能方案实现

- [x] T20 load_all_kb mtime 缓存实现（Green） [DD-004] [UC003] [DTC-302] [DTC-303] [DTC-304]
  - 修改：`eabot/mr_review/faq.py`（`load_all_kb` 治理为 mtime 缓存：文件未变直接复用上次内容）
  - 验收：T03 Red → Green（缓存命中 read_count==1、mtime 变化后失效重读、首载与文件缺失降级）；返回值与逐次读完全等价（读语义不变）；346 全量绿；独立本地 commit
  - **技术约束**: 行为等价改造（消除每消息全量磁盘读），不改命中/未命中行为；缓存仅内存级，进程生命周期内有界
  - Depends On: T03, T11

- [x] T21 ConfigLoader schema 缓存实现（Green） [DD-006] [UC003] [DTC-901] [DTC-902]
  - 修改：`eabot/config.py`（热加载轮询路径 schema 验证结果按 mtime 缓存）
  - 验收：T04 Red → Green（schema 只解析一次、变更后缓存失效新规则生效、多次 load 配置 dict 相等）；346 全量绿；独立本地 commit
  - **技术约束**: 缓存键为 schema 文件 mtime；校验结果与逐次解析完全一致（行为等价）
  - Depends On: T04

### 3.6 集成实现

不涉及新增集成（WeLinkBot 网关 WS 4080/HTTP 4084、CodeHub CLI、codeagent SDK、配置热加载 watch 均为既有集成点，迁移后故障应对策略不变，由各迁移任务步进回归与 DTC-504/505/602 降级用例承载）。

### 3.7 日志实现

- [x] T22 日志可观测面不变性核验 [DD-002] [DD-003] [DD-004] [UC002]
  - 修改：无代码变更（核验活动；发现文案漂移即登记进问题清单并回退对应步序 commit 修复）
  - 验收：`[MR检视]`/`[MR摘要]`/`[补检]`/`[网关清理]`/`[恢复]` 前缀系列日志及启动/扫描统计（范围/群数/候选/命中/跳过/恢复/补检、清理数等）迁移前后逐条一致（行为不变式含日志可观测面）
  - **技术约束**: 只比对不重写；核验结论（含"无差异"）写入问题清单附录
  - Depends On: T15

### 3.8 增量检查与存量缺陷排查修复批次（UC001/UC003）

- [x] T23 UC001 增量检查（ch31~ch35 只读检视） [DD-001] [UC001]
  - 修改：无代码变更（全程只读）；问题清单初稿 `D:\00_MyProgramFiles\EAbot-feature-intent-routing-Refactor\docs\changes\arch-refactor-and-bugfix-audit\问题清单.md`
  - 内容：对 421ec34 与 a3b400b 逐文件做行为影响分析——重点 `_classify_resume_scan` 四类 state 判定、`_query_group_history` 三级降级、`_cleanup_stale_gateways` 清理规则、5 个 ch35 配置键、补检扫描与消息处理并发的时序（STATE 读写竞争窗口）；并与意图路由/MR 检视闭环/FAQ 流程做一致性比对
  - 验收：每个发现按条目结构（位置/类别=Bug/逻辑/异常/性能/配置一致性/根因/严重等级/处置状态/修复建议）写入问题清单；检查结论明确（无风险记录"无风险"，无法判定标记"需人工复核"，不得无声略去）
  - **技术约束**: 全程只读（原目录与 Refactor 目录均不改代码，以 git status 验证零变更）；产出物全部落 Refactor 目录（用户拍板）
  - Depends On: T0.2

- [x] T24 UC003 全量四类排查（只读） [DD-006] [UC003]
  - 修改：无代码变更；问题清单补全（四类：Bug/逻辑错误、异常处理缺失、性能/时序、配置一致性）
  - 内容：全量扫描 eabot/ 10 模块 + earobot.py 6532 行（含 ch35 新增 764 行）——已知锚点逐项核：`pending_steps` 双格式兼容、`_parse_history` 时间戳归一、`_handle_mr_link` 多链接提取回归面、裸 except/吞错点（结合 T0.3 codecheck 基线）、`load_all_kb` 重复读、schema 重复读、STATE 竞争、`_recent` 无淘汰、AC-04 兜底不对称、`WeLinkBot_3.0.4.0.exe` 硬编码漂移风险；产出 behavior IO 触达点清单（T06 校准用）
  - 验收：delta-design DD-006 锚点表逐项有结论；behavior IO 触达点清单产出；每项登记条目结构完整
  - **技术约束**: 只读排查；性能项不做基准测试（以隐患消除+验证方式呈现）；评估未拍板的项（如 chat.jsonl 早停、镜像名改配置化）仅登记不动
  - Depends On: T23

- [x] T25 异常处理补齐修复批次 [DD-006] [DD-101] [UC003]
  - 修改：按 T24 排查清单逐点修复（裸 except 改分类捕获、吞错点补日志、IO/网络边界补 try/except）；落点为 eabot 各模块 + earobot.py
  - 验收：T06 全绿（异常→日志→不崩溃→降级值）；每项修复 ≥1 新增/修改单测覆盖原缺陷场景；346 全量绿；codecheck 异常类告警清零或标注遗留原因；独立本地 commit
  - **技术约束**: 根因修复非症状修补；权限行为（7 群响应 + 6 群白名单、真@才应答）不变；降级日志与既有 `[补检]`/`[网关清理]` 风格一致
  - Depends On: T06, T24

- [x] T26 配置一致性修复批次 [DD-006] [UC003] [DTC-1101]
  - 修改：AC-04 处置（按 T05 锚点验证后决定：`_live("mr_replay_on_startup", False)` 兜底对称化为 True，或记录不改及原因）；四源（eabot/config.py / config.schema.json / config.example.json / docs/configuration.md）不一致项修正（文档侧为主）
  - 验收：DTC-1101 全绿且无行为翻转（运行时有效默认仍 true）；5 个 ch35 配置键四源一致；346 全量绿；独立本地 commit
  - **技术约束**: 修复前必须先跑 T05 锚点确认现状；若改兜底值，同一变更内同步所有调用方与文档
  - Depends On: T05, T24

- [x] T27 其余 Bug/逻辑与性能遗留项修复批次 [DD-006] [UC003]
  - 修改：T24 问题清单中除 T20/T21/T25/T26 已覆盖项外的其余 Bug/逻辑/性能/时序条目，逐项根因修复（无则记录"无遗留"结论）
  - 验收：每项修复 ≥1 针对性新增/修改单测且全绿；346 全量绿；不修复的遗留项标注原因与建议后续动作（不被无声略去）；独立本地 commit
  - **技术约束**: 修复针对根因；时序类修复不得改变对外行为与结果（如 STATE 竞争治理经 T17 受控入口承载，此处只做补充收尾）；权限行为不变
  - Depends On: T24

### 3.9 治理产物输出（UC004）

- [x] T28 问题清单与修复报告产出 [DD-006] [UC004]
  - 修改：`D:\00_MyProgramFiles\EAbot-feature-intent-routing-Refactor\docs\changes\arch-refactor-and-bugfix-audit\问题清单.md`（定稿）、`...\修复报告.md`（新增）
  - 验收：问题清单覆盖每个发现（位置/现象/根因/严重等级/处置状态=已修复/遗留/修复建议），修复报告覆盖每个修复（根因分析/改动点/验证方式/验证结果），二者一一对应可追溯；无未验证即声称修复的条目；遗留项附原因与建议后续动作；验证结论与实际单测运行结果一致
  - **技术约束**: 产出物全部落 Refactor 目录（用户拍板，不写原目录）；处置状态枚举仅 已修复/遗留
  - Depends On: T16, T20, T21, T22, T23, T24, T25, T26, T27

## 4. 前端实现

不涉及（proposal 第 7 节、delta-spec §4.8、delta-design §5 均确认无前端维度）。

## 任务依赖关系（TDD 顺序）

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

## 设计覆盖审计

<!-- 关键关注点：每个 DD-NNN 设计元素至少有一个任务覆盖 -->

| DD编号 | 设计元素 | 覆盖任务 | 状态 |
|--------|----------|----------|------|
| DD-001 | 治理与质量域/增量检查（ch31~35 只读检视） | T23（T0.3 基线告警辅助） | ✅ |
| DD-002 | entry 收敛 + RuntimeContext + 分层架构 + 迁移顺序 | T0.1、T0.2、T01、T12、T13、T14、T15、T16、T17、T22 | ✅ |
| DD-003 | mr-review/resume 子模块（中断恢复+补检扫描+STATE 并发治理） | T02、T07、T17、T22 | ✅ |
| DD-004 | mr-review service/protection/digest/faq（含 load_all_kb 缓存设计） | T03、T08、T09、T10、T11、T20 | ✅ |
| DD-005 | gateway 网关生命周期（含 ch35 残留清理） | T18（T23 检查对象） | ✅ |
| DD-006 | 治理与质量域/缺陷排查与根因修复（四类+产物） | T0.3、T04、T05、T06、T21、T23、T24、T25、T26、T27、T28 | ✅ |
| DD-101 | 支撑域依赖方向与异常策略（config/state/session/ws_sender/behavior/validators/duty/errors） | T01、T02、T13、T17、T19、T25 | ✅ |
| DD-102 | entry/earobot.py 体量与职责收敛（6532 行 → <500 行） | T15、T16 | ✅ |

> 审计结论：DD-001~DD-006、DD-101、DD-102 共 8 个设计元素全部有任务覆盖，无缺失（0 个 ❌）。

---

## AI代码任务拆分规范

- 每个任务使用唯一编号（如：T01；门禁系列为 T0.1~T0.3）
- 每个任务保持单一职责，可在一次AI执行中完成（建议修改1～5个文件）
- 每个任务明确列出修改、新增、删除的文件
- 明确任务依赖关系（Depends On）
- 每个任务定义明确的验收标准（功能、编译、测试）
- 任务边界明确，不得修改无关文件、实现无关功能或修复无关Bug
- **技术约束字段 [MUST]**：每个任务条目必须包含 `**技术约束**:` 行内字段（T01~T28 与 T0.1~T0.3 均已包含）
- **本变更特有纪律（用户拍板，优先级最高）**：全部工作在 Refactor 目录进行，原目录只读不动；仅本地 commit、禁止 push 远端；产出物（问题清单/修复报告）落 Refactor 目录；每步迁移 346+新增全量回归通过后再进行下一步，失败 `git revert` 该步 commit、禁止改测试迁就

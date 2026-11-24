# 代码检视（REVIEW.md）— arch-refactor-and-bugfix-audit / SDDP codecheck 阶段

> 检视对象：Refactor 工作副本（`D:\00_MyProgramFiles\EAbot-feature-intent-routing-Refactor`，
> 修复后 HEAD = **3d8f5b0**，复制点 ccb8a3b 之后 34 个未推送本地 commit，
> 386 项 unittest 全绿；原仓只读）。
> 检视范围：`earobot.py`（492 行入口装配）+ `eabot/` 全模块（22 个生产文件
> ~11062 行）+ 根目录辅助脚本（watcher / scheduler / schedule_user /
> agent_client / send_msg / sender / duty_reminder / verify_scheduler）。
> 检视方式：六个重点维度逐模块人工检视（init 装配 / 薄委托 mock 兼容 /
> STATE 受控访问 / 异常降级 / 缓存失效边界 / WSBot 骨架时序）+ codecheck CLI
> 全量静态检查（结果见《codecheck-result.md》）。
> 编号口径：R-nn（本阶段 review 发现）；P-nn / F-nn 沿用《问题清单.md》
> 《修复报告.md》；DD / UC 沿用 delta-design / delta-spec。

## 一、检视结论总览

| 重点维度 | 结论 | 依据 |
|----------|------|------|
| 模块 init 装配正确性 | 无问题 | earobot.py 全部 12 个 `*.init()` 装配点逐一核对（见 §2.1） |
| 薄委托 mock 兼容 | 无问题 | 386 项全绿（含 test_behavior_module 等 mock.patch 系）；earobot.WSBot 薄壳子类保留 |
| STATE 受控访问 | 无新问题（残余项已登记） | P-12 / 新登记 R-04（同类读路径，见 §4） |
| 异常降级路径 | 无新问题 | P-01~P-06 修复在迁移代码中原样落位（逐一复核）；P-16 by-design 14 点复核成立 |
| 缓存失效边界 | 无问题 | faq/config/session 模板三处 mtime 缓存边界复核（见 §2.5） |
| WSBot 骨架时序 | 发现 2 个真问题（R-01/R-02），已修复 | 均为基线存量缺陷随迁移原样带入（见 §3） |

**本阶段发现真问题 2 项（R-01/R-02），全部修复（commit 3d8f5b0，386 项全绿，
本地未推送）；风格/低风险记录不修 5 项（§4）。**

## 二、六个重点维度检视记录

### 2.1 模块 init 装配正确性（DD-002 / DTC-701/702）

- **装配时序**：earobot.py import 期依次装配 `_livecfg` → `_state` →
  `RUNTIME` → `SESSION_STORE`/`bootstrap_sessions` → `_mr_resume` →
  `_scheduler_tasks` → `_agent_io` → `_mr_service/protection/digest/faq` →
  `_intent_classify/handlers` → `_messaging` → `_logsink` → `_gateway` →
  `_wsbot` → `_callback_server`。全部 `init()` 在各自首个调用点之前完成；
  `AGENT` / `WSBot._query_mr_remote` / `earobot.WSBot` 类名均经 **lambda
  晚绑定**引用（`agent_getter=lambda: AGENT`、`query_getter=lambda:
  WSBot._query_mr_remote`、`ask_agent=lambda *a, **k: _agent_io.ask_agent(...)`
  ——后者在 `_agent_io` import 之前装配，lambda 体内延迟解析，成立）。
- **热加载闭包**：`live` 一律以闭包注入（调用时读 `earobot._live`），
  `live_config` / `logsink` / `intent_handlers` / `wsbot` 的 L1 访问族
  （`group_ids` / `internal_group_ids` / `mr_review_group_ids` /
  `bot_mention_names` / `max_reply_len` / `public_sender_max_rounds`）经
  `live_config.py` 单点提供，兜底值与 import 快照一致（`bot_mention_names`
  空→硬编码兜底、`bot_display_name` 空→`_BOT_DISPLAY_NAME`）。
- **装配失效安全**：`faq._KB_CACHE` 在 `init()` 内重置（重新装配即失效，
  新路径首载真实读盘）；`config.ConfigLoader._schema_cache` 按 mtime 失效，
  schema 缺失路径（`mtime=None`）正确落 `FileNotFoundError → ConfigError`。
- **反例核对**：`earobot.py` L94-98 对 `_livecfg` 访问族做模块级别名导出
  （`_group_ids = _livecfg.group_ids` 等）——别名指向的是**函数对象**，
  热加载语义不因别名而丢失（每次调用经 `_LIVE` 闭包读当前快照），无问题。

### 2.2 薄委托 mock 兼容（DD-002 / DD-102）

- `earobot.WSBot` 为 `_wsbot.WSBot` 的空壳子类（earobot.py L413-415）：
  `mock.patch.object(earobot.WSBot, ...)` 与 `object.__new__(earobot.WSBot)`
  两条既有测试路径继续成立（test_behavior_module 全绿为证）。
- `_wsbot` 域内全部依赖经 `init()` 注入为**模块级名字**（`skey` /
  `recent_context` / `match_command` 等 50+ 项），`mock.patch` 模块属性即可
  拦截；MR 委托方法（`_mr_state` / `_mr_entry` / `_mr_skip_reason` /
  `_resolve_mr_number` / `_query_group_history` 等）保持 `state` / `live`
  参数显式传入（`_state_getter()` 调用时读 earobot 当前 STATE——
  `mock.patch(earobot.STATE)` 兼容语义不变，见 resume.py / service.py 头注）。
- 本阶段新增 `tests/test_codecheck_review.py` 也按同一约定驱动
  `object.__new__(earobot.WSBot).handle_message`，验证薄壳可测性成立。

### 2.3 STATE 受控访问（DD-003 / DD-101 / DTC-801/802）

- `eabot/state.py`：`update(key, fn)` / `persist()` / `save_state` 同一
  `STATE_LOCK`（RLock）内串行；`StateSessionStore` 全方法持锁；`save_state`
  tmp 文件名含 pid+tid（并发 replace 防覆盖）。写路径（resume / service /
  wsbot teamwork / 队列持久化）已全部经 `_state.update`，逐点复核成立。
- `load_state` 损坏降级含 ERROR + 原文件保留（P-05/F-05 在位）。
- 残余非受控点：`resume.py:453` `STATE.setdefault("mr_replay", {})`
  （P-12 已登记，单写方场景）；本阶段新登记同类读路径 `service._mr_state`
  的 `state.setdefault("mr_reviews", {})`（R-04，见 §4——读 accessor 的
  空表初始化，与 P-12 同判：记录不修）。

### 2.4 异常降级路径（DD-006 / DTC-1001）

- P-01~P-06 修复在迁移后代码中的落位逐点复核：`messaging.recent_context`
  / `behavior.scan_chat_*` / `service._resolve_mr_number` / `resume._scan_local`
  的坏行计数 WARN（`_behavior._log_jsonl_bad_lines`）；`digest._audit_progress_intent`
  / `protection._audit_reply_judge` 落盘失败 WARN；`service._drain_mr_queue`
  超时通知失败 WARN；`state.load_state` 解析失败 ERROR；`agent_client`
  serve 清理 WARN——全部在位，文案与降级值不变。
- P-16 的 13 处生产 by-design 吞错点逐点复核成立（本轮 codecheck
  G.ERR.07 命中 14 条 = 13 生产 + 1 测试，与 P-16 表一一映射，仅
  resume.py 两处行号因 R-02 修复位移 311→317、354→360，见
  《codecheck-result.md》§4）。
- 无裸 `except:`（errors.py 策略达成，codecheck 无对应告警）。

### 2.5 缓存失效边界（DD-004 T20 / DD-006 T21 / DTC-302~304、901/902）

- `faq.load_all_kb`：缓存键 = (path, mtime, text)；`init()` 重置；文件缺失
  （`stat` OSError）→ 返回空串不缓存。**边界**：mtime 粒度内（同秒）两次
  写入可能读到旧值——FAQ.md 写入方为午夜合并与人工编辑，无同秒双写场景，
  判无实际风险（记录于 §4 R-05）。
- `ConfigLoader._schema_snapshot`：mtime 缓存 + schema 缺失/损坏路径不污染
  缓存（异常直接上抛 `_schema_props` 转 ConfigError）；`_schema_required`
  失败静默返回 []（required 检查降级，与既有口径一致）。
- `intent/handlers._session_tpl`：mtime 缓存 + 解析失败缓存空 dict（同
  mtime 内不重读，避免坏 JSON 每问一次 IO 打日志刷屏）——失效语义正确。
- `wsbot._recent` 去重窗口字典：每次 `_is_duplicate` 调用时整体淘汰过期项
  （有界），与基线一致（T23 结论复核成立）。

### 2.6 WSBot 骨架时序（DD-002 / DD-003 / DTC-501~508）

- 启动序：`main()` 模块扫描 → 热加载 watch → 残留网关清理 → 拉起 WeLinkBot
  → AGENT 构建+注册 → WSBot 实例化+sender 注册 → 回调服务 → 调度器 →
  `connect()`——与设计启动序一致。
- 认证成功触发序：补检扫描（延迟 30s，`mr_replay_on_startup` 兜底 True 与
  schema 对称——P-07/F-07 在位）→ 队列恢复（延迟 10s）→ 中断恢复（延迟
  12s，排队恢复之后）——三层 `create_task` 不阻塞消息泵，时序正确。
- 消息泵：`_on_raw_message` → auth/response/weLinkMessage 三分支；
  `_check_watchers` 先于 `_buffer_message`（免 @ 消息被 debounce 后的 @ 判定
  滤掉）；`_flush_batch` 合并同 sender 消息；action 响应按 `_reqId` 优先
  路由、无 id 时按 action 名兜底——迁移前后一致。
- 断连重连：`ping_timeout=60`（ch32 实盘口径）+ 5s 重连 + finally 清
  ws/authenticated——保留。
- **发现**：协作分支与恢复通知路径的两处时序相关缺陷（R-01/R-02，见 §3）。

## 三、发现并修复的真问题（2 项）

### R-01 handle_message 协作分支引用未赋值局部变量 loop【已修复】

- **位置**：`eabot/wsbot.py` handle_message 协作分支（修复前 L1153；修复后
  注释块 L1148-1153）。
- **类别**：Bug/逻辑（UnboundLocalError） ｜ **严重级别**：高
- **现象**：`/teamwork <任务描述>`（带描述进入协作模式并立刻执行）路径上，
  `await loop.run_in_executor(...)` 引用了**该分支之后**（意图路由段 L1193，
  修复后约 L1199）才赋值的局部变量 `loop` → UnboundLocalError 被
  `_safe_handle` 捕获，用户只收到错误回执——**带任务描述的协作首条消息
  必失败**（不带描述的 `/teamwork` 不走该 executor 段，故此前未暴露）。
- **根因**：函数内 `loop` 存在后置赋值点（L911 管理员批复分支的条件赋值 /
  L1193 意图路由段），Python 将其编译为局部变量；协作分支位于两赋值点之间
  的"裸引用"路径。
- **基线对照**：原仓 earobot.py（只读核验）L6394 引用 / L6434 赋值——
  **同一缺陷在基线即存在**，T16-E5 迁移原样带入；DD-003「行为不变式」
  恰好把该坏行为一并保留。
- **修复**（commit 3d8f5b0）：改读 `asyncio.get_running_loop()`
  （本协程必在事件循环内），最小侵入、不改其余路径。
- **验证**：`tests/test_codecheck_review.py::TestTeamworkWithTaskLoopBound`
  ——修复前 Red（实测 UnboundLocalError: cannot access local variable 'loop'
  at wsbot.py:1153），修复后 Green（进场提示 + 任务回答两条群消息发出）；
  全量 386 项 OK。

### R-02 _resume_interrupted 的 4 处 _notify_resume 裸调用（协程从未调度）【已修复】

- **位置**：`eabot/mr_review/resume.py` `_resume_interrupted`（notify /
  skip / output / requeue 四分支，修复前 L247/251/255/259，修复后
  create_task 包裹）。
- **类别**：Bug/逻辑（协程未调度） ｜ **严重级别**：高
- **现象**：`_notify_resume` 为 `async def`（"失败不抛"语义，内部全捕获），
  但 4 个分支全部**裸调用**——既无 `await` 也无 `asyncio.create_task`，
  协程对象创建后从未执行（仅遗留 "coroutine ... was never awaited"）。
  **后果**：bot 重启恢复中断检视时，DD-003 设计的「恢复双通道通知」（群内
  引用回复 + 私信触发人）从未真正发送——恢复的 requeue/output 分支本体
  （经 create_task）能跑，用户却收不到任何"已自动续跑/重新排队"通知。
- **根因**：三十四章实现时通知与动作执行方式不一致（动作 create_task、
  通知裸调用），迁移与 T24 排查均未识别（T24 的 by-design 研判只覆盖
  `except` 吞错，不覆盖"协程未调度"）。
- **基线对照**：原仓 earobot.py L5197/5201/5205/5209 同款裸调用——**基线
  存量缺陷**，T07 迁移原样带入；delta-design DD-003 明确写"_notify_resume
  保持'失败不抛'语义（双通道各自捕获）"——设计与实现的偏差。
- **修复**（commit 3d8f5b0）：4 处统一 `asyncio.create_task(_notify_resume(...))`
  （与同分支 `_resume_output` / `_enqueue_mr` 的派发方式一致）。
- **验证**：`TestResumeNotifyScheduled` 2 项——notify_only 分支（修复前
  notified=0 次，修复后 `["notify_only"]`）与 auto+无 stage2 的 requeue
  分支（通知 + `_enqueue_mr` 均被调度）；全量 386 项 OK。
- **影响面说明**：此修复改变对外可观测行为——按**设计意图**（DD-003 六条
  行为不变式之「通知双通道」）补齐，非行为翻转；本阶段任务授权"发现真
  问题直接修复"。

### 修复 commit 与回归

| commit | 内容 | 回归 |
|--------|------|------|
| 3d8f5b0（本地，未推送） | R-01 + R-02 修复 + tests/test_codecheck_review.py（3 项针对性用例，Red→Green） | `python -m unittest discover -s tests` → **Ran 386 tests ... OK**（383 + 3） |

## 四、记录不修项（风格/低风险，5 项）

| 编号 | 位置 | 现象 | 不修原因 | 建议后续动作 |
|------|------|------|----------|--------------|
| R-03 | `eabot/wsbot.py` L179 注释 / L182 赋值 / L1397 docstring | 注释说"按 sender 攒 1 秒内的消息 / 1 秒到期"，实际 `_batch_debounce = 3.0` | 基线同款（原 earobot.py L2996 即 3.0 + 1 秒注释）；改注释属文案修正，为守"迁移逐字保留"未动 | 独立变更统一注释口径（连带 `handle_message` 头注释） |
| R-04 | `eabot/mr_review/service.py` `_mr_state` | 读 accessor 用 `state.setdefault("mr_reviews", {})` 直接变更 STATE（未走受控入口） | 与 P-12 同判：仅初始化空表、无并发写方（写路径全走 `_state.update`）；改动扩大面 | 与 P-12 合并处理（出现第二写方时统一切受控入口） |
| R-05 | `eabot/mr_review/faq.py` `_KB_CACHE` | mtime 缓存在同秒双写下可能读到旧内容 | FAQ.md 写入方为午夜合并 + 人工编辑，无同秒双写场景；init 重装配已覆盖路径变更 | 无（口径保留）；若未来 FAQ 高频自动写盘，改 (mtime, size) 双键 |
| R-06 | `scheduler.py` L255 | `from scheduler import load_all_tasks` 自导入（模块内引用自身符号） | 根目录既有脚本（ch18-26 引入，非本变更迁移面）；功能正确（模块已在 sys.modules），与 scheduler_tasks.py 调用风格统一 | 独立变更改直接调用（去自导入） |
| R-07 | `eabot/wsbot.py` L225 | `# {group_id: {...}}` 结构说明注释被 codecheck 记为 G.PRJ.05"注释代码" | 迁移原样的结构文档注释（描述 `_mr_progress_ctx` 字段结构），非死代码 | 无 |

## 五、与前序产物的一致性核对

- 《问题清单.md》P-01~P-16 / 《修复报告.md》F-01~F-08：逐项在当前代码上
  复核落位（§2.3/2.4），全部成立；本阶段未推翻任何前序研判。
- `validation-summary.md` GATE（critical=0 warnings=0）：其结论基于
  "383 项 + codecheck Critical=0"，仍然成立；本阶段在其基础上新增 2 项
  修复（R-01/R-02）与 3 项针对性测试，不产生新的未决项。
- delta-design DD-002/DD-003 的两处"设计-实现偏差"（R-01/R-02）以**修复
  实现**消除（实现向设计对齐，非设计修订）。

## 六、检视结论（GATE）

- **review 发现真问题 2 项（R-01/R-02），修复 2 项**，全量回归
  **Ran 386 tests ... OK**（383 基线 + 本阶段新增 3），独立本地 commit
  3d8f5b0（未推送）。
- 风格/低风险记录不修 5 项（R-03~R-07），均附原因与建议后续动作。
- codecheck 全量：**Critical = 0**（Major 542 / Minor 886，增量全部来自
  新增测试代码，生产告警计数与 T28 验收口径一致——见《codecheck-result.md》）。

GATE_RESULT(review): critical=0 warnings=0

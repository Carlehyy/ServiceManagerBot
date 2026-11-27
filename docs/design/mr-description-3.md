# MR 描述：agent 传输失败分级降级 + @ 名单历史名治理（第十四章 + 第十五章）

> 分支：`feature/intent-routing-configuration-driven` → 目标：`feature/intent-routing`
> 建议范围：`6cde7fe..<head>`（3 个 commit，承接首段 MR `9c499d1..abfd987` 与第二段 `abfd987..9ffd787`）
> 净 diff：**约 10 files changed, +760 / -19**
> 测试：**226 个单元测试全绿**（第二段交付 215 个，本段新增 11 个）
> 实施依据：`docs/design_agent-fallback-fix.md` v1.1（评审记录全留痕，随第一个 commit 进入）

---

## 一、这个 MR 做了什么

两章增量，均来自**真实生产事故**：

### 第十四章：agent 传输失败分级降级（ch14）

**起因**：2026-11-12 18:30~18:32，bot 连续 3 条提问统一回兜底文案，每条恒定 ~17-18s（3×5s connect 超时）；`/help` 正常。根因：SDK 常驻 serve 僵死后，**路由靠 `session_create_failed` 降级存活，答疑却被 `transport_uncertain`/`stream_lost` 保守语义连坐**——两条调用路径行为不对称。

**修复策略**：把"传输失败"按『证据是否证明请求未受理』分为三级，只对"可证明未受理"的级别开放降级：

| 级别 | 判定 | 新错误标签 | 降级策略 |
|---|---|---|---|
| A. 请求从未发出 | 流已断的 pre-check 命中；ConnectError/ConnectTimeout（TCP 握手阶段，请求体未上 socket） | `stream_down` / `connect_failed` | **允许降级 -p** |
| B. 已发出、结果未知 | ReadTimeout、连接重置、在途断流唤醒 | `transport_uncertain` / `stream_lost` | 维持现状：不降级 |
| C. 明确已受理 | 服务端返回错误、事件流已开始 | （现有标签） | 维持现状：不降级 |

**关键实施发现**：本机实测 `httpx.ConnectTimeout` **不是** `ConnectError` 的子类（MRO 两支：`ConnectTimeout → TimeoutException → TransportError` 与 `ConnectError → TransportError`），守卫元组必须显式并列——v1.0 设计文档的错误注释被实施时的 test_02 抓出修正。

| Fix | 内容 |
|---|---|
| Fix 1 | `_prompt` POST 异常分级：connect 阶段 → `connect_failed`（accepted=False）；其余保守 `transport_uncertain`（accepted=True）。判定用**守卫式 isinstance**（`_CONNECT_PHASE_ERRORS` 元组；httpx 不可用时空元组永不匹配→保守，失效方向安全） |
| Fix 1b | pre-check 流断拆新标签 `stream_down`，与"在途被断流唤醒"的 `stream_lost` 严格区分（后者可能已在服务端执行，重发危险） |
| Fix 2 | httpx connect 超时 5s→2s（本机回环健康时握手 <10ms，死亡场景每跳省 3s） |
| Fix 4 | `_safe_handle` 打印完整 traceback（本次定位被迫靠 SDK debug 文件侧写的教训） |
| Fix 5 | 失败日志补打 `error_detail`（截断 300 字符，不含凭据） |

**故障演练**（`tests/_drill_fallback.py`，跑完即删）：完整重放 11-12 事故——建会话缓存 → 杀 serve → ask：**PHASE3 ok=True degraded=True，13.2s 出真答案**（事故时 17s 兜底文案），日志佐证 `SDK 未受理即失败(stream_down)，降级 -p` + `续用已有会话: sdk:drill:g:0 → print:drill:g:0`（上下文不丢）。

### 第十五章：@ 名单历史名撞车抢答修复 + 历史名全量治理（ch15）

**起因**：2026-11-17 群内用户 `@EA's bot`（**另一 bot 实例**的显示名）提问，WeITSMbot 抢答。根因：`eabot_config/config.json` 未配置 `bot_mention_names` → 回退内置 `BOT_MENTION_NAMES` → 内置名单第一个就是本 bot 改名前的历史名 `"EA's bot"`——**历史兼容名与另一实例现用名撞车**，正则 `@\s*EA's bot(?![A-Za-z0-9_])` 命中他人 bot 的 @。防自激只拦自身 sender/前缀，拦不住"别人家孩子叫了我们的小名"。

**修复（三层，代码层根治 + 组件对齐 + agent 知识文案）**：

| 位置 | 问题 | 修复 |
|---|---|---|
| `earobot.py` 内置兜底名单 | 混着 3 代机器人历史名（EA's bot/CodeAgentEABot/AutoFixBot 系）——设计文档 v1.3 当初就标记过（"混着 3 代机器人的名字"），config 未配置时复发 | 收敛为 WeITSMbot 系 3 名 + 注释记录撞车事故缘由；改名/撞名场景运维仍走 `bot_mention_names` 配置（L1 热加载，5 秒生效） |
| `agent_space/forward.py` | 防自激前缀硬编码 `"🤖【WeITSMbot"`——bot 改名即漏防自激（设计文档第二章记录过的缺陷模式在此复发；earobot.py 已用热加载显示名，forward 未跟上） | 改读 config `bot_display_name`（回退 `self_sender` 去 `p_` 推导，与 earobot 同规则） |
| `.cac/skills/group-answer/SKILL.md`（源+部署副本） | agent 知识文案自称旧名 "EA_bot"——agent 群里答疑可能自称旧名 | 改 "WeITSMbot"，两副本同步 |

**配套排查结论**（全仓历史名残留扫描）：prompts/ 零旧名；templates/ 全走 `{{bot_display_name}}` 变量；welink-cli 残留全在注释/已禁用路径；docs 的 EA_bot 叙事与 design 文档缺陷留痕**有意保留**。文档 `docs/configuration.md` 4.3 节补"serve 死亡自愈"运维说明。

---

## 二、代码清单

| 文件 | 变化要点 |
|---|---|
| `agent_client.py` | `_CONNECT_PHASE_ERRORS`/`_is_connect_phase_error` 新增（守卫式 isinstance）；`_prompt` 异常分级 + pre-check 拆 `stream_down` 标签；`FallbackAgent._retry_on_fallback` 白名单放行 `stream_down`/`connect_failed`；connect 2s |
| `earobot.py` | `_safe_handle` traceback；失败日志补 detail；内置 `BOT_MENTION_NAMES` 收敛为现用名 3 个 |
| `agent_space/forward.py` | `BOT_DISPLAY_NAME` 读 config 推导；防自激前缀去硬编码 |
| `.cac/skills/group-answer/SKILL.md` | EA_bot → WeITSMbot（源仓库文件） |
| `tests/test_agent_fallback.py` | **新增 11 用例**：ConnectError/ConnectTimeout/ReadTimeout/普通异常分级、pre-check stream_down、Fallback 门控（降级/不降级两向）、守卫元组构成、降级白名单不变量 |
| `tests/test_stage_b_wiring.py` | 原"agent_client 零改动"守卫测试（前提已被经评审的本次修改取代）替换为**降级白名单不变量测试**（拒绝名单必须含 stream_lost/closed、必须不含 stream_down/connect_failed） |
| `docs/design_agent-fallback-fix.md` | ch14 设计文档 v1.0→v1.1，评审 4 项决议留痕 + 实施结果（含 ConnectTimeout 非子类的实测修正） |
| `docs/configuration.md` | 4.3 补 serve 死亡自愈说明（日志特征/排查/恢复手段） |
| `.cac/skills/group-answer/SKILL.md` 部署副本 | `~/.cac/skills/` 同步（部署机本地产物，不入库，此处仅说明） |

### 有意不改的

- `agent_client.py` 的 `transport_uncertain`/`stream_lost` 保守分支——防重复副作用的核心防线（请求已发出结果未知时重发危险）
- `session_create_failed`/`http_404` 既有降级路径（已正确，事故中路由靠它存活）
- `agent_fallback_to_print` 配置语义不变（新标签默认受它管辖，无新配置项）
- forward.py 的 `is_mentioned` 宽松匹配（`name in text` 无 @ 也命中）——独立转发组件语义，与 earobot 的 `@\s*名字` 差异留待该组件正式启用时单独评审
- docs/*.md、README 的 EA_bot 叙事性旧名与 design 文档缺陷留痕——文档历史记录不清洗

---

## 三、测试证据

**226 个单测全绿**（+11）：

| 新增/调整 | 用例数 | 关键断言 |
|---|---|---|
| `test_agent_fallback.py` | 11 | ConnectError/ConnectTimeout → accepted=False+connect_failed；ReadTimeout/普通异常 → accepted=True+transport_uncertain；pre-check → stream_down；Fallback：stream_down/connect_failed 降级调用 PrintAgent，transport_uncertain/stream_lost 不降级；守卫元组含两个 httpx 异常类 |
| `test_stage_b_wiring.py`（改） | — | 降级白名单不变量：拒绝名单 ⊇ {stream_lost, closed} 且 ∩ {stream_down, connect_failed} = ∅ |
| 全量回归 | 226 | 含 ch14 之前交付的 215 个零回归 |

**真实故障演练**：杀 serve 重放 11-12 事故全过（见第一章）；线上 bot 进程（父 PID 过滤）全程未受影响。

**ch15 本机验证**：config 配置 `bot_mention_names` 热加载生效（审计 `config_reload` 记录 bot_mention_names old→new）；日志复现 `sender=y30014633 @EA's bot …被@，开始答疑` 的事故路径已随内置名单收敛+配置覆盖双重封闭。

---

## 四、部署说明（评审人/合入者须知）

1. **ch14 重启后生效**（失败分级是代码路径；正常路径零触碰，健康 serve 下无任何行为变化）
2. **ch15 的 @ 名单**：内置兜底已收敛；部署机 config 若显式配了 `bot_mention_names` 以配置为准（热加载）。改名/撞名运维场景：改 config 5 秒生效，无需重启
3. **故障自愈行为变化**：serve 死亡时答疑从"整批兜底文案"变为"降级 -p 复用同一会话出真答案"（延迟约 +5~10s）；`logs/bot-stdout.log` grep `降级` 可发现 serve 死亡
4. **回滚**：ch14/ch15 各自独立 commit 可分别 revert；ch15 若回滚需同时回滚 config 的 `bot_mention_names`（否则内置名单回退到含历史名状态，撞车复发）
5. **上游适配提示**（committer 注意）：上游已删 `tests/test_stage_b_wiring.py`，cherry-pick 时该文件的修改按 modify/delete 冲突丢弃即可，不影响其余；`agent_client.py` 上游与本分支逐字节一致，预期干净合入

---

## 五、评审定案索引（设计文档 v1.1 留痕）

| # | 议题 | 结论 |
|---|---|---|
| 1 | ConnectError 识别机制 | 方式 C·守卫式 isinstance（原类型名匹配方案经评审升级；`httpx` 不可用时守卫退化保守，两种失效方向都安全） |
| 2 | connect 5s→2s | ✅ 通过 |
| 3 | stream_down/stream_lost 双标签 | ✅ 接受（pre-check 与在途唤醒语义必须区分；一刀切 accepted=False 会把 HTTP 4xx/5xx 等其他生产者误放行） |
| 4 | Fix 4/5 日志增强 | ✅ 随本次一起实施 |
| ch15 | 内置名单收敛 vs 仅配 config | 双层都做：config 是运维入口（热加载），内置名单是兜底（防 config 清空复发撞车） |

---

*MR 描述完。3 commit 净 +760/-19，风险集中在 ch14 失败路径（正常路径零触碰 + 11 用例 + 真实演练三重保障）；ch15 为 15 行小改（名单收敛 + 防自激去硬编码 + 文案旧名）。*

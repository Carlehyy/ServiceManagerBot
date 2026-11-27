# 详细设计：bot 行为模式模块（behavior-module）

> 状态：**待评审**（v1.0，2026-11-18；评审定案后随实施一并提交，MR 节奏见项目记忆）
> 需求来源：用户 2026-11-18 提出三项——①抽取可配置的行为模块；②默认行为（@bot → 收到表情 → 回复）；③MR 检视行为（MR 群免 @ 识别合入链接 → 自动调 codehub-cli skill 检视 → 按结论回 ×/√ 表情）
> 关联现状：`earobot.py:2551 send_emoji_reply`（已实现的表情回执）、`handle_message` 判定链（earobot.py:2599 起）、mr-reviewer skill（本机已跑通全链路）、watcher.py（既有"免 @ 监听"先例）

---

## 一、方案概述

### 1.1 需求还原与定案

| # | 需求原文 | 设计解读与定案 |
|---|---|---|
| 1 | 抽取行为模块 + 配置文件设计行为模式 | 新增**行为模式（Behavior Profile）**抽象：每个监控群可配置一种行为模式，模式决定"消息进入判定链的入口与动作序列"；配置放 L1（5 秒热加载） |
| 1.1 | 默认行为：@bot → 先回"收到"表情 → 给出回复 | 即**现状行为**：把 earobot.py:2656 的"收到"表情 + 后续答疑路由固化成 `default` 模式的配置化表达，行为**零漂移** |
| 1.2 | MR 检视行为：特性 MR 群免 @ 识别 MR 合入链接 → 自动调 codehub-cli 的 skill 检视 → 结论 medium 以上回 ×、medium 及以下回 √ | 新增 `mr_review` 模式：在 default 之上**叠加**"链接监听"分支（MR 群里 @bot 答疑仍保留）；链接触发 mr-reviewer skill 检视，按其结论 risk_level 映射表情回执 |

**结论映射定案**（按需求字面，评审要点 1 可改）：mr-reviewer 输出 `risk_level ∈ {high, medium, low, none}`——

- `high` → 表情 **×**（实测 emoji：`U+2060[叉]`）
- `medium` / `low` / `none` → 表情 **√**（实测 emoji：`U+2060[勾]`）

（需求原文"medium以上→×、medium及以下→√"按互补语义取 high→×；若意图是 medium 也算 ×，改一行映射配置即可。）

### 1.2 技术选型与实现策略

1. **行为模式 = 判定链上的可配置分支，不是独立引擎**：服务经理Bot 是单进程 asyncio 消息泵，行为模块实现为 `handle_message` 入口处的「模式解析 + 分发」，两种模式共享既有设施（表情回执、路由、agent_client），不做新进程/新框架。
2. **配置化**（沿用四层体系，全部 L1 热加载）：新增 `group_behaviors`（群→模式映射）+ `mr_review_*` 细项；schema 校验、`/config` 热生效，与现有 68 字段同机制。
3. **检视执行复用 mr-reviewer skill**：不重复实现检视逻辑。bot 通过既有 `agent_client`（SDK 常驻会话优先，故障自动降级 `-p`——十四章机制直接受益）发起一个 `mr_review` 场景会话，prompt 指示 agent 按 mr-reviewer 流程检视指定 MR URL；**结论读取走 skill 的产物约定**（`~/.mr-reviewer/temp/mr_{repo}_{mrId}/mr_coordinator.json` 的 `risk_level` 字段），不解析聊天文本。
4. **表情协议复用**：`send_emoji_reply`（earobot.py:2551）原样复用，仅传入不同 `emoji_id`。**表情名已实测**（2026-11-18 用户从 WeLink 直发表情抓 WS 推送）：`U+2060[收到]` / `U+2060[勾]`（√） / `U+2060[叉]`（×）——协议 `U+2060[中文名]` 对所有表情同构，**名字用中文而非符号本体**。
5. **安全基线**（security-rules）：MR URL 按**白名单正则**提取（仅 codehub 域名 + `merge_requests/<数字>`，规则 6.10）；URL 作为 CLI/会话参数传递用参数列表不拼 shell（规则 6.13）；正则避免嵌套量词防 ReDoS（规则 6.15）；token 由 codehub-cli 自管、bot 不触碰凭据（规则 9.1.5/9.1.1）；日志记 URL 与工号、不记消息全文（规则 12.2/9.1.5）。

### 1.3 两个模式的动作序列

| 模式 | 消息入口 | 动作序列 |
|---|---|---|
| `default`（默认，未配置群兜底） | 监控群 @bot / 私聊 | 收到表情 → 既有路由（FAQ 审批/命令/意图路由/答疑） |
| `mr_review`（MR 群） | 同左，**外加**免 @ 的链接扫描 | a) 链接消息：收到表情 → 异步检视 → 完成后 ×/√ 表情 + 概要消息；b) @bot 消息：与 default 完全一致 |

---

## 二、实现逻辑设计

### 2.1 流程图（mr_review 模式消息处理）

```
群消息到达（parse_ws_message）
  │
  ├─ 防自激 / 群白名单 / 防死循环 / 去重          ← 现有判定链不变
  │
  ├─ 【新】行为模式解析 _group_behavior(group_id)
  │     └─ group_behaviors 查表（L1 热加载）→ "default" | "mr_review"
  │
  ├─【新·仅 mr_review】MR 链接识别（免 @）
  │     ├─ 正则提取 URL（白名单域 + /merge_requests/<数字>）
  │     ├─ 命中 → 去重检查（同 MR 进行中 / 已完成窗口内 → 跳过）
  │     │     ├─ 发「收到」表情（受理回执）
  │     │     └─ 提交异步检视任务（asyncio.create_task，不阻塞消息泵）──┐
  │     └─ 未命中 → 落回 @bot 判定（未 @ 忽略；@ 了走 default 流程）   │
  │                                                                    │
  ├─【default / mr_review 的 @bot 分支】                               │
  │     收到表情 → FAQ 审批 / 命令路由 / 意图路由 / 答疑               │
  │                                                                    ▼
  │                              ┌──────────────── 异步检视任务 ────────────────┐
  │                              │ 1. 组装 prompt（prompts/mr-review.md）        │
  │                              │ 2. agent_client.ask（scene=mr_review 会话，   │
  │                              │    超时 mr_review_timeout_sec=1800）          │
  │                              │ 3. agent 按 mr-reviewer skill 检视            │
  │                              │    （clone 仓/分析/Note 评论/作者通知）        │
  │                              │ 4. 读产物 ~/.mr-reviewer/temp/mr_{repo}_{id}/ │
  │                              │    mr_coordinator.json → risk_level           │
  │                              │ 5. risk_level → 表情映射：                    │
  │                              │      high → ×，medium/low/none → √           │
  │                              │ 6. 发结论表情 + 概要消息（可选开关）           │
  │                              │ 7. 状态落盘 state.json.mr_reviews + 审计      │
  │                              │ 异常：clone 失败/超时/产物缺失 → ⚠ 提示消息   │
  │                              └──────────────────────────────────────────────┘
```

### 2.2 时序图（MR 链接 → 结论表情）

```
群成员      WeLink        earobot(handle_message)      agent_client            codeagent会话           WeLinkBot WS
  │ 贴MR链接    │                  │                          │                       │                     │
  │────────────▶│────────消息推送──▶│                          │                       │                     │
  │             │                  │ 模式解析=mr_review         │                       │                     │
  │             │                  │ 正则命中 merge_requests/42 │                       │                     │
  │             │                  │ 去重：首次                 │                       │                     │
  │             │◀─im_add_emoji───│ send_emoji_reply(收到)     │                       │                     │
  │             │                  │ create_task(检视)          │                       │                     │
  │             │                  │────ask(prompt=检视MR)─────▶│───SDK/‑p 会话────────▶│                     │
  │             │                  │        （异步，消息泵继续）           │──mr-reviewer skill──▶│(clone/分析/评论)   │
  │             │                  │                           │                       │ 产物coordinator.json│
  │             │                  │◀──结果(risk_level=medium)──│◀────会话结束──────────│                     │
  │             │                  │ 映射: medium→√             │                       │                     │
  │◀────────────┤◀─im_add_emoji───│ send_emoji_reply(√)        │                       │                     │
  │◀────────────┤◀─im_send_text───│ 概要:"检视完成:风险medium…" │                       │                     │
```

### 2.3 关键实现点

| # | 点 | 设计 |
|---|---|---|
| K1 | 模式解析 | 新函数 `_group_behavior(group_id) -> str`：读 L1 `group_behaviors` dict，缺省 `"default"`；5 秒热生效 |
| K2 | 链接正则（白名单） | `r"https?://(codehub-[gd](-g)?\.huawei\.com)/[\w\-/]+/merge_requests/(\d+)"`——域白名单防任意 URL 注入（规则 6.10）；无嵌套量词防 ReDoS（规则 6.15）；捕获 mrId 供去重与产物路径 |
| K3 | 免 @ 语义 | 仅对**链接命中**豁免 @；MR 群其余消息仍走 @bot 判定——MR 群同时保留答疑能力（评审要点 2） |
| K4 | 去重与并发 | ①同 mrId「进行中」跳过；②同 mrId「已完成」在 `mr_review_dedup_window_sec`（默认 86400，即一天）内跳过（防刷屏+防重复检视）；③全局并发 `mr_review_max_concurrent`（默认 1，检视为分钟级重任务且共享本机 ~/.mr-reviewer 工作目录，串行安全）——超发时回文本「MR 检视排队中」 |
| K5 | 异步执行 | `asyncio.create_task` 后台执行，不阻塞消息泵；任务内 agent 调用复用十四章降级机制（serve 死亡自动 -p） |
| K5a | 检视深度分支 | `mr_review_depth`：`full`（默认）→ 完整 mr-reviewer 流程（agent 会话跑 skill：clone+分析+Note 评论+作者通知）；`quick` → 会话内先用 codehub-cli 拉 MR 元信息+diff 摘要，agent 仅输出 risk_level 单值，**不写 MR 评论、不发通知**（避免轻量模式污染 MR）；两种模式共用结论读取与表情映射（quick 的结论由会话回复按约定格式 `RISK:<level>` 解析——quick 模式不经 skill 产物） |
| K6 | 结论读取 | 产物路径 `~/.mr-reviewer/temp/mr_{repo}_{mrId}/mr_coordinator.json`（repo 由 URL 域名后路径推导，规则见 mr-reviewer 产物约定）；读 `risk_level`；文件缺失/解析失败 → 失败分支 |
| K7 | 结论映射 | 配置 `mr_review_emoji_map`（默认 `{"high": "叉", "medium": "勾", "low": "勾", "none": "勾", "fail": "叉"}`），表情名经 `U+2060[名]` 协议编码（勾/叉为实测有效名）；`fail`（检视失败）默认同 × 并另发文本说明 |
| K8 | 概要消息 | 检视完成后发一条文本：`MR#42 检视完成：风险等级 🟡 medium（详情见 MR 评论区）`——开关 `mr_review_summary_reply`（默认 true）；文案走 `templates/behavior-formats.json`（L2） |
| K9 | 权限 | 触发白名单 `mr_review_trigger_accounts`（默认空=群内全员可触发；配了则仅名单内工号的链接生效，规则 4.6 最小权限） |
| K10 | WeLink 表情名（**双向实测完成**） | 2026-11-18 实测：①接收方向（用户直发表情抓 WS 推送）——`√`→`U+2060[勾]`、`×`→`U+2060[叉]`，协议同构但名字是中文；②发送方向（bot 对新鲜消息实际回表情，用户肉眼确认）——**勾/叉渲染正常**，符号本体 `U+2060[√]` PC 字体异常小、移动端不渲染（废弃）。**重要**：无效表情名同样返回 `errorCode=IM.0000`——**errorCode 不可作为有效性判据，须肉眼验证**。表情名仍配置化（`mr_review_emoji_map`），后续可热改 |

### 2.4 异常场景设计

| 异常类别 | 场景 | 处理 | 依据 |
|---|---|---|---|
| 系统错误 | agent 检视超时（1800s） | 回 ⚠ 表情 + 文本「检视超时，可重贴链接重试」；任务标记 fail | 结论可信优先，不误报 ×/√ |
| 系统错误 | 产物 coordinator.json 缺失（skill 中断） | 同上按 fail 处理，日志记 agent 回复末 200 字 | 规则 11.2 |
| 系统错误 | serve 死亡 | agent_client十四章降级机制自动 -p，检视变慢但继续 | 既有机制复用 |
| 用户输入错误 | 群里贴的不是 MR 链接（普通 URL/文字） | 正则不命中，无动作（mr_review 群内 @bot 照常答疑） | 白名单正则 |
| 用户输入错误 | 贴了 MR 链接但仓无权限/clone 失败 | agent 检视 fail → ⚠ + 文本提示联系检视 owner | 结论可信优先 |
| 业务逻辑错误 | 同一 MR 短时间重复贴 | 去重跳过（进行中/窗口内），日志记 skip | 防重复检视与刷屏 |
| 业务逻辑错误 | MR 群里 bot 自己回复中含 MR 链接 | 防自激判定（sender==self / 前缀）在链接识别**之前**拦截 | 现有判定链顺序 |
| 安全类异常 | 恶意构造超长消息注入正则 | 消息先截断（复用 300 字符级截断）再正则；正则线性 | 规则 6.15/6.8 |
| 系统负载 | 多群同时贴多链接 | 并发上限 1 排队 + 排队提示；队列上限 5，溢出丢弃并提示 | 过载控制 |

---

## 三、类设计

```python
# eabot/behavior.py（新增，~150 行）
class BehaviorProfile:            # 行为模式（数据类）
    name: str                     # "default" | "mr_review"
    def allows_link_scan(self) -> bool

class MRLinkExtractor:            # 链接识别（纯函数集合）
    MR_URL_RE                     # 白名单正则（域+merge_requests/数字）
    @staticmethod extract(text) -> tuple[mr_url, repo, mr_id] | None

class MRReviewTask:               # 一次检视任务的生命周期
    mr_url, repo, mr_id, trigger_by, status    # pending/running/done/fail
    async def run(self, bot)      # agent 会话→读产物→映射→表情+概要→落盘

class BehaviorDispatcher:         # handle_message 入口的模式分发（挂到 WeLinkBotSession）
    @staticmethod resolve(group_id) -> BehaviorProfile
    async def handle_mr_link(self, bot, msg, mr) -> bool   # 返回 True 表示消息已被链接分支消费
```

- `BehaviorDispatcher.resolve` 与 `MRLinkExtractor.extract` 为**纯函数**（零模块级副作用，便于单测——与 `eabot/duty.py` 同风格）
- `handle_message` 改动点：在**去重之后、「收到」表情之前**插入 `handle_mr_link` 分支（命中则该消息由链接分支消费，不进 @bot 流程；未命中原流程原样）
- `send_emoji_reply` 复用不改；仅新增 `MRReviewTask.run` 内部的结论表情调用

类图（文字版）：

```
WeLinkBotSession ──uses──▶ BehaviorDispatcher ──uses──▶ MRLinkExtractor(纯函数)
        │                        │
        │                        └─owns─▶ MRReviewTask ──uses──▶ agent_client(既有)
        │                                              │
        └─uses──▶ send_emoji_reply(既有,不动)          └─reads─▶ ~/.mr-reviewer/.../mr_coordinator.json
```

---

## 四、数据模型设计

### 4.1 配置（`eabot_config/config.schema.json` 新增 L1 字段，全部热加载）

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `group_behaviors` | object（群ID→模式名） | `{}` | 每群行为模式；未配置群= `"default"`；非法模式名 schema 拒绝 |
| `mr_review_timeout_sec` | int 300~7200 | 1800 | 单次检视超时 |
| `mr_review_max_concurrent` | int 1~3 | 1 | 并发上限（共享 ~/.mr-reviewer 工作目录，默认串行）；并发满时回排队提示，不建队列（实施收敛） |
| `mr_review_dedup_window_sec` | int 0~604800 | 86400 | 同 MR 完成后的免检窗口 |
| `mr_review_trigger_accounts` | array | `[]` | 触发白名单，空=全员 |
| `mr_review_emoji_map` | object | `{"high":"叉","medium":"勾","low":"勾","none":"勾","fail":"叉"}` | risk_level→表情名（实测有效中文名，发送时加 `U+2060[]` 协议封装） |
| `mr_review_summary_reply` | bool | true | 完成后是否发概要文本 |
| `mr_review_depth` | string 枚举 `full`/`quick` | `full` | 检视深度（评审要点 4 定案）：full=完整 mr-reviewer 流程（clone+AI 分析+Note 评论+通知作者，~5min）；quick=轻量快速分级（只拉 MR 元信息与 diff 摘要，agent 判级，**不发 MR 评论/通知**，实测 ~3-5min——`-p` 冷启动+agent 推理为主，快的是"产出轻"不是"启动快"） |

### 4.2 运行态（`state.json` 新增 `mr_reviews` 表；schema 兼容——state.json 无 schema 锁，新增 key 幂等）

| 字段 | 类型 | 说明 |
|---|---|---|
| `mr_url` | string | MR 链接（去重键：repo+mr_id） |
| `status` | string | pending / running / done / fail |
| `risk_level` | string | high / medium / low / none / ""（fail 时空） |
| `emoji_sent` | string | 实际发出的表情名（× / √ / ⚠） |
| `trigger_by` | string | 触发人工号 |
| `started_at` / `finished_at` | string | 时间戳（审计与窗口去重计算） |

无数据库，沿用 state.json 单文件 + 内存缓存（与 session_topics/watchers 同机制）。

---

## 五、性能/过载控制设计

| 项 | 设计 | 依据 |
|---|---|---|
| 消息泵零阻塞 | 检视为 `create_task` 后台任务；正则线性、单消息一次匹配（<1ms） | 消息泵实时性不回退 |
| 重任务串行 | 检视并发=1（默认）+ 队列 5 + 溢出提示；单次分钟级（clone+AI 分析实测 ~5min） | 单机 ~/.mr-reviewer 目录互斥；agent 串行闸（ConcurrencyGate）天然对齐 |
| 超时熔断 | 任务级超时 1800s 强制 fail，不悬挂 | 过载控制：尽早失败 |
| agent 槽位 | mr_review 会话占 `agent_global_slots` 名额，与答疑共享；slot 满时排队（既有机制） | 不新增并发模型 |

## 六、监控&告警与日志设计

单机 Python 常驻脚本，无监控平台接入（与现状一致，stdout→`logs/bot-stdout.log`）。

| 日志点 | 级别 | 内容 |
|---|---|---|
| 模式命中 | info | `[行为] group=xxx mode=mr_review` |
| 链接命中/去重跳过 | info | `[MR检视] 命中 url=... mrId=42 trigger=y30014633` / `跳过(进行中|窗口内)` |
| 任务生命周期 | info | `[MR检视] 开始/完成/失败 mrId=42 risk=medium emoji=√ 耗时=312s` |
| 结论回执 | info | `[MR检视] 发[√]表情 receiver=... msgId=...`（复用 send_emoji_reply 既有日志） |
| 异常 | error | traceback（复用 _safe_handle 十四章增强）+ fail 原因 |

日志遵循规则 12.2（时间戳/事件/主体/成败/详细描述）、9.1.5（不记消息全文与凭据）、12.5（既有 logs 滚动）；故障自查入口：grep `[MR检视]`。

---

## 七、影响分析（迭代项目）

| 维度 | 影响 |
|---|---|
| 现有功能 | **default 群零漂移**：判定链仅在去重后插入一个"模式≠mr_review 则直接放行"的短路分支；「收到」表情位置不动；MR 群的 @bot 答疑也走原路径 |
| 群白名单语义 | mr_review 模式仍受 `group_ids` 约束（白名单外群不处理）；`group_behaviors` 是白名单内的**模式细分**，二者正交 |
| watcher 监听 | 互不影响：watcher 规则按 `watcher_allowed` 与规则定义生效，行为模块只管"群消息进 handle_message 的主判定"；MR 群同样可配 watcher |
| 数据库变更 | 无 DB；state.json 新增 key（幂等兼容） |
| 配置变更 | schema 扩 9 个 L1 字段（向后兼容：全部有默认值，不配置=现状行为） |
| 安全 | URL 白名单正则、参数化传递、凭据不落 bot、日志脱敏（详见 1.2-5） |
| 回滚方案 | `group_behaviors` 清空（或该群改回 default）→ MR 行为整体失效，5 秒热生效；代码回滚 = revert 单 commit + 重启 bot |
| 升级部署 | 重启 bot 生效（新代码）；配置热加载即时调整模式归属 |

## 八、测试方案（预计 12 用例，`tests/test_behavior_module.py`）

| # | 用例 | 断言 |
|---|---|---|
| 1 | 模式解析 | 未配置群→default；配置群→mr_review；热加载改配置生效 |
| 2 | 链接提取 | codehub-g/-d-g 域命中并捕获 mrId；非 codehub 域/非 MR 路径不命中 |
| 3 | 免 @ 语义 | mr_review 群贴链接（无 @）→ 进入检视分支；纯文本（无 @）→ 忽略；@bot → 走答疑 |
| 4 | 受理回执 | 链接命中→ send_emoji_reply("收到") 被调 |
| 5 | 去重 | 同 mrId 进行中→跳过；窗口内 done→跳过；窗口外→重新检视 |
| 6 | 并发 | 并发 2 链接→第 2 个排队提示；队列溢出→丢弃提示 |
| 7 | 结论映射 | high→×；medium/low/none→√；emoji_map 配置覆盖生效 |
| 8 | 产物读取 | coordinator.json risk_level 正确读取；缺失→fail 分支 ⚠ |
| 9 | 概要消息 | summary_reply=true 时发概要文本；false 时只发表情 |
| 10 | 失败路径 | agent 超时/异常→⚠+提示文本，任务标 fail，不误发 ×/√ |
| 11 | 防自激优先 | bot 自己回复（含 MR 链接）→ 链接分支不触发 |
| 12 | 金零漂移 | default 群消息处理与改造前逐字节一致（golden） |
| 13 | 检视深度分支 | `depth=full` 走 skill 产物读取；`depth=quick` 解析会话回复 `RISK:<level>` 且**不调用** Note 提交/通知；热加载切换生效 |

**真实验证**：MR 群贴真实 MR 链接 → 观察收到表情 → 检视完成 → 按结论表情；`U+2060[√]/[×]` 表情渲染为实施第一步验证项（K10）。

## 九、评审记录（2026-11-18 全部定案）

| # | 议题 | 结论 |
|---|---|---|
| 1 | 结论映射 | **方案 A（按字面）**：`high→×`；`medium/low/none→√`（medium 算通过）。改 `mr_review_emoji_map` 一行可调 |
| 2 | MR 群答疑 | **保留**：mr_review 是 default 的叠加，@bot 提问照常答疑 |
| 3 | 触发权限 | **方案 A**：按预制的 MR 链接正则通配，**匹配即检视**（不另设账号白名单；`mr_review_trigger_accounts` 字段保留为可选收紧手段） |
| 4 | 检视深度 | **支持配置**：新增 `mr_review_depth`（`full` 默认 / `quick`），full=完整 mr-reviewer 流程，quick=轻量快速分级（不发 MR 评论/通知） |
| 5 | 表情名实测 | **已解决**（双向实测）：√=`[勾]`、×=`[叉]`；符号本体 `[√]` 废弃（PC 字体异常小/移动端不渲染）；errorCode 不可作判据 |

## 十、工作量与实施步骤

| 步骤 | 内容 | 估时 |
|---|---|---|
| 1 | ~~表情名实测~~（已完成 2026-11-18：勾/叉）+ eabot/behavior.py（提取/分发/任务） | 0.5 天 |
| 2 | handle_message 接线 + schema 9 字段 + templates/behavior-formats.json | 0.5 天 |
| 3 | 12 单测 + 全量回归（226 存量） | 0.5 天 |
| 4 | MR 群真实链路演练（贴链接→收到→检视→结论表情）+ 文档 | 0.5 天 |

合计约 2 人天。风险集中点：WeLink 表情协议实测（有配置化兜底）、检视产物路径推导（repo 名从 URL 提取的边界——多级组名仓库）。

## 十一、实施结果（2026-11-18）

| 项 | 结果 |
|---|---|
| 代码 | `eabot/behavior.py`（纯函数 + MRReviewTask）；`earobot.py` 接线（`_handle_mr_link` / `_run_mr_review`，**分支位于防自激后、@检测前**）；`eabot/config.py` + schema 各 **8 字段**（实施收敛：去掉 link_pattern/queue_max——正则内置白名单、并发满回提示不建队列）；`templates/behavior-formats.json`；`prompts/mr-review.md` / `mr-review-quick.md` |
| 测试 | `tests/test_behavior_module.py` 17 用例；**全量 243 绿**（226 存量零回归） |
| 本机配置 | MR 群 `812115498060886761` → `mr_review`（`group_behaviors`）；`mr_review_depth=full` |
| **实盘 bug（已修）** | 首版把链接分支插在"去重后、收到表情前"，但 **@检测在判定链更早位置**（群白名单之前）——未 @ 的链接在 @检测处直接 return，永远走不到分支（2026-11-18 11:07 实盘复现：荣福川贴链接被「群消息未@机器人，忽略」）。修复：分支移至 **@检测之前** + 分支自带群白名单检查；静态测试断言"分支位置必须早于 @检测"防回退 |
| quick 真实链路 | ✅ `-p` 模式跑通：agent 调 codehub-cli 出 `RISK:medium` 被正确解析（实测 ~5min，修正了设计初稿的 ~30s 估算） |
| **full 真实链路** | ✅ **演练通过**（2026-11-18 11:45→12:11，MR 群实盘）：链接免@命中 →「收到」表情 → 后台检视 26 分钟（3 文件小 MR，agent 追组件依赖较发散）→ `risk=high emoji=叉` → 群内概要消息。同群第二条链接并发满被拒并提示。**结论：全链路正确** |
| **实盘 bug：产出职责断层（已修）** | prompt 先行改造（"agent 不执行 Stage 4/5，产出由调度方统一执行"）但 bot 侧**未实现**统一执行——MR 172（deployment-process，15:32 首个新 prompt 检视）有表情/概要但** MR 评论 0 条**（354/892 跑在旧 prompt 时代掩盖了缺口）。修复：`_run_mr_review` 新增 `_execute_mr_output`（两阶段提交阶段 2）：Note → mr_risks.json 补生成（从 analysis_stage2 合并三组）→ Discussion → 通知作者，单步失败不互相阻断、日志 ✓/✗；`risk` 为空（失败检视）不产出。**顺带收益：撤回取消（二期）在此拦截**。已重启生效（PID 26860），172 产出已补齐 |
| 后续优化项（演练观察） | ①full 模式耗时 26min（预估 5min）——agent 追外部组件源码发散，可在 `prompts/mr-review.md` 加收敛约束（只分析变更文件+直接调用方，不下载外部组件源码）；②概要/排队消息改为**引用原 MR 消息回复**（`send_reply_with_quote`，用户 2026-11-18 要求）；③`send_emoji_reply` 日志文案硬编码"发[收到]表情"导致排查误导——已修为显示实际表情名 |

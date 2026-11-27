# MR 自动检视使用说明（服务经理Bot）

> 适用版本：ch16 ~ ch25（2026-11）
> 维护：胡溢洋 h00914276

---

## 一、它能做什么

在配置为 `mr_review` 模式的 WeLink 群里：

| 能力 | 触发方式 |
|---|---|
| **自动检视 MR** | 直接贴 CodeHub MR 链接（**无需 @bot**） |
| **重新检视** | 贴链接/引用消息 + 说「修复了」「重检一下」等；或 @bot 说「重检一下」（引用/按发送者定位） |
| **补检历史消息**（管理员） | @bot `补检 <msgId>` / `补检 <工号>` / 引用消息 + `补检` |
| **进度查询**（管理员） | 「今天还有多少 MR 没闭环」「检视了多少个 MR 提了多少 issue」「清单列一下」 |
| **队列状态**（管理员） | 「待检队列」「有哪些在排队」「哪些在检视中」 |
| **负责人待合入提醒** | 每天 10:30 / 15:00 / 17:30 自动私发（赵博涵、邱昌华） |
| **待办口径（三十三章）** | 赵博涵 / 邱昌华均=`all_pending`（管理员视角：群内未闭环+待合入全列，标注 @作者，无待办不发送） |
| **管理注入入口（三十四章）** | `curl -X POST http://127.0.0.1:4081/review -H "Content-Type: application/json" -d '{"url":"<MR链接>"}'`——后台 CodeAgent 会话贴 URL/「补检+编号」触发检视，流程与真实消息完全一致（仅本机+管理员+5次/分钟频控） |
| **重启中断恢复（三十四章）** | running 状态实时落盘；重启后按进度自动恢复（分析已完成→续跑产出；未完成→重新排队），私信+群内双通道通知，上限 3 个（`mr_review_resume_mode=auto`） |
| **重启后补检扫描（三十五章）** | 每次启动自动回溯 10 分钟：3 个 MR 群的链接消息逐条检查（未处理/中断/产出未完成/失败）→ 自动补检（首检/复检），引用原消息回执，单轮上限 3 |

---

## 二、快速上手

### 2.1 检视一个 MR

```
https://codehub-g.huawei.com/<组>/<仓>/merge_requests/<编号>
```

直接贴到 MR 群即可。bot 会：

1. 立即对该消息回「收到」表情
2. 后台检视（不阻塞群聊，约 5~20 分钟）
3. 完成后：MR 评论区写 Note + 行级意见、私聊通知作者、群内引用回复结论、原消息打结论表情

### 2.2 让 bot 重新检视

作者修复后，任选一种：

| 方式 | 示例 |
|---|---|
| 贴链接 + 意图词 | `修复了，再检一下 <链接>` |
| 引用 bot 的检视消息 + 意图词 | 引用 + `处理完成了`（**@bot**） |
| 只 @bot + 意图词（自动定位） | `@bot 重检一下`（找该发送者最近未闭环的 MR） |
| 管理员补检 | `@bot 补检 <msgId>` / `@bot 补检 d30049018` / 引用 + `@bot 补检` |

**意图词**（任一即可）：`重检`、`重新检`、`再检`、`复检`、`再看一遍`、`修复了/已修复`、`解决了`、`处理完了/处理好了/已处理`、`改完了/改好了/修改完成`、`修复完成`

---

## 三、结论与表情语义

| 检视结论 | 表情 | 含义 |
|---|---|---|
| `high` | **叉** | 确定性功能缺陷（代码证据 + 必现路径 + 必然影响三要素齐全） |
| `medium_func` | **叉** | 功能性风险但三要素不全（需联调确认） |
| `medium` | **勾** | 非功能/规范类，确认不影响功能 |
| `low` / `none` | **勾** | 极轻微建议 / 无风险 |
| 检视失败（fail） | **叉** | 超时、无权限（403）、agent 异常等 |

> 群消息上可同时看到「叉 + 勾」：叉=首检结论，勾=意见闭环（作者驳回后补打）。

### 判级收紧规则（减少"严重"误报）

- `high` 必须三要素齐全，缺一降级
- **不得判 high 的类别**：接口契约/联调类、性能、兼容性、规范风格、依赖版本类
- 吃不准 → `medium_func`（重视但不误标严重）

---

## 四、产出物

| 产出 | 位置 | 说明 |
|---|---|---|
| **Note 汇总评论** | MR 评论区 | 结论 + 计数 + 行级意见索引 + 非行级风险详情（`mr_note_detail_mode=auto`；不再与行级意见重复） |
| **Discussion 行级意见** | MR 对应代码行 | 按 `send_discussion_level`（默认 high/medium）；已有指纹去重 |
| **作者通知** | WeLink 私聊 | 概要（风险级别 + 每条风险一行） |
| **群内概要** | 原群（引用原消息） | 结论 + 风险摘要；失败时含原因 |
| **结论表情** | 原消息 | 勾/叉 |

### Note 瘦身（二十八章）

- 同一份风险**不再渲染两遍**：会作为行级 Discussion 提交的风险（等级命中 `send_discussion_level` 且有位置），在 Note 中只留**一行索引**（问题 + 位置 + “已提交行级意见”）
- 不会作为行级意见的风险（低风险 / 无位置）在 Note 中保留**完整详情**（描述 + 消减措施）——保证信息不丢失
- 模式：`auto`（默认）/ `full`（旧行为）/ `summary`（仅结论+计数）
- 条数上限：`mr_note_max_items`（默认 20，超出提示“其余 N 条省略”）
- 历史遗留的独立低风险 Note 不自动删除（有作者回复，平台限制）

### 复检的特殊处理

- Note 带「🔄 重新检视 #N」标注
- **只保留一条复检 Note**（第 2 次起直接 PUT 覆盖同一条，不新增；首检 Note 保留）
  - 首次复检创建后把 Note id 记入 `state.recheck_note_id`，后续复检复用它
  - 历史遗留的旧复检 Note 会被清理；**平台不允许删除有回复的评论**（HTTP 405），此时改为复用该条（覆盖更新），保证不再新增
  - 若复用的 Note 已被人工删除（404），自动退回新建并记录新 id
- 逐条验证历史发现：✅已解决 / ⚠️部分解决 / ❌未解决 / 不成立（误报）
- **自动关闭已解决的意见**：判定「已解决/不成立」的行级意见自动 resolve
- **LLM 判定 MR 作者回复**（二十七章）：
  - 复检 agent 分析**之前**，先用独立轻量 prompt 判定作者回复语义
  - `NON_ISSUE`（无影响/非问题/误报/不需要处理…）→ 直接关闭；不要求固定措辞
  - `FIXED_CLAIM`（已修复）→ 不关闭，仍以代码证据为准
  - `QUESTION`（反问/疑问）→ 不关闭（避免「这不是问题吗？」被误关）
  - 只认 **MR 作者**回复；其他角色（检视者/管理员/路人）仅上下文
  - **高风险保护**：`high` / `medium_func` / `fail` / `unknown` **不能**仅凭作者回复关闭；必须代码证据或 committer/管理员在 CodeHub 手动 resolve
  - 「暂不修改 / 以后再说」→ `DISCUSSION`（保持 open），不算「非问题」
  - 关闭后该意见退出历史摘要 / 风险清单 / 新意见比对
  - LLM 失败 → 回退关键词兜底；仍不确定 → 保持 open
  - 实质理由（≥10 字符）自动写入 服务经理Bot MR 知识库；审计日志 `logs/mr-reply-judge.jsonl`

---

## 五、权限

| 功能 | 权限 |
|---|---|
| 贴链接触发检视 | 全员（`mr_review_trigger_accounts` 为空时） |
| 重检（带链接） | 全员 |
| 重检（无链接，按发送者定位） | 全员（需 @bot） |
| **补检命令** | 按群白名单 `mr_progress_allowed_by_group`（回退 `mr_progress_allowed`） |
| **进度查询** | 同上；非白名单用户问进度类问题会收到「仅对管理员开放」提示 |
| **队列状态** | 同上 |

当前群管理员：

| 群 | 管理员 |
|---|---|
| 812115498060886761 | h00914276、z00804913 |
| 995260277618623347 | h00914276、q00807353 |
| 1009370256319407149 | h00914276、q00807353 |

---

## 六、进度查询（管理员）

| 问法 | 回答形态 |
|---|---|
| 「今天下午还有多少 MR 没闭环」 | 统计头 + 未检视/未闭环明细 |
| 「检视了多少个 MR，提了多少个 issue」 | 一行统计 |
| 「…，列一下」/ 追问「列一下」 | 统计 + 完整清单（10 分钟内追问复用时间范围） |
| 「待检队列 / 有哪些在排队 / 哪些在检视中」 | 检视中（已耗时/触发人）+ 排队中（位置/已等待/触发人） |

**紧凑输出**（只列非零分类，去掉 bot 前缀与重复状态）：

```
📊 今天（9:00起）该群共 2 个 MR：已闭环 1 / 已合入 1

**已闭环 · 待合入（1）：**
- https://.../merge_requests/174  （意见已全部关闭，待合入）

**已合入（1）：**
- https://.../merge_requests/191
```

- 零值分类（如未检视 0 / 未闭环 0）不占篇幅；非零的「未检视/未闭环」始终显示
- 条目不再带 `--【服务经理Bot进度检视】：` 前缀
- 「已合入」不再重复显示 reason；「未闭环」保留 `还有 N 个 issue 未闭环`

**归类口径**：

| 分类 | 判定 |
|---|---|
| 未检视 | state 无记录 |
| 未闭环 | 结论为叉（high/medium_func/fail）且仍有未关闭 issue |
| **已闭环** | 结论为勾，**或**意见已全部关闭（unresolved=0） |
| 已合入 | CodeHub state=merged |
| 已关闭 | CodeHub state=closed（MR 撤销，无需关注） |
| **无法访问** | 403 无权限（单列，不算未闭环） |

时间词：今天下午=13:30 / 今天=9:00 / 上午=9:00 / 本周=周一 9:00 / 无=今天 9:00

**意图判定（二十九章）**：

- 由独立 LLM 判定 `INTENT`（PROGRESS_STATS / PROGRESS_LIST / PROGRESS / QUEUE / NOT_PROGRESS）+ `TIME` + `SECTIONS` + `LIST`，不再依赖固定关键词
- 非标准问法（「今天检视了几个」「还有哪些没处理」「进展如何」）可正常识别
- 技术问答（「进度查询怎么配置」「这个 MR 为什么没过」）不再被误吞，正常走答疑
- 失败降级：LLM 不可用 → 关键词兜底 → 仍不确定 → 答疑
- 权限不变：意图确认后仍由代码校验 `mr_progress_allowed_by_group`；非管理员明确拒绝
- 成本：默认只对「宽口径信号」或「10 分钟内有进度上下文」的消息调 LLM

---

## 七、行为与限制

| 机制 | 说明 |
|---|---|
| 免 @ 触发 | 贴链接即可（仅 MR 专用群） |
| 24h 去重 | 同 MR 24 小时内不重复检视（带意图词可强制重检） |
| 同 repo 互斥 | 同一仓库同时只跑 1 个检视（clone 目录共享） |
| 并发 | 全局最多 **5 个**（`mr_review_max_concurrent`） |
| **排队** | 同 repo 忙 / 并发满 → 自动排队（上限 10、超时 30 分钟），按群轮询调度 |
| 403 预检 | 无权限仓库立即提示「请联系管理员开通」，不白跑检视 |
| merged 降级 | 检视期间 MR 被合入 → 跳过写评论，仅通知作者并提示 |
| 事务化产出 | Note/Discussion/通知 分步幂等 + 重试 + 失败公示（下次重检自动重做） |
| 重启恢复 | 排队中的检视在重启后继续调度；中断的检视标记 interrupted |
| 输出无 OneBox 依赖 | 详情全部内嵌在 MR 评论与通知中 |

---

## 八、配置速查（`eabot_config/config.json`）

| 配置 | 默认 | 说明 |
|---|---|---|
| `group_behaviors` | — | 群 → `mr_review`（哪些群启用自动检视） |
| `mr_review_depth` | `full` | `full`（评论+通知）或 `quick`（仅结论） |
| `mr_review_max_concurrent` | `5` | 检视并发上限 |
| `mr_review_timeout_sec` | `1800` | 单次检视超时 |
| `mr_review_dedup_window_sec` | `86400` | 去重窗口 |
| `mr_review_trigger_accounts` | `[]` | 触发白名单（空=全员） |
| `mr_review_emoji_map` | 见上表 | 结论 → 表情 |
| `mr_review_summary_reply` | `true` | 是否发群内概要 |
| `mr_review_context_max_lines` | `500` | 预置上下文单文件上限 |
| `mr_review_tool_budget` | `40` | agent 工具调用预算（软提醒） |
| `mr_auto_resolve_issues` | `true` | 重检自动关闭已解决/不成立的意见 |
| `mr_reply_judge_enabled` | `true` | LLM 判定 MR 作者回复语义（NON_ISSUE 直接关闭） |
| `mr_reply_judge_timeout_sec` | `120` | 回复判定超时 |
| `mr_reply_judge_max_replies` | `5` | 每条意见最多送入判定的回复数 |
| `mr_reply_judge_max_chars` | `500` | 单条回复截断长度 |
| `mr_reply_judge_audit` | `true` | 判定审计日志 `logs/mr-reply-judge.jsonl` |
| `mr_reply_judge_auto_close_levels` | `["medium","low","none"]` | 允许作者回复自动关闭的级别；high/medium_func/fail/unknown 受保护 |
| `mr_progress_intent_mode` | `llm_prefilter` | 进度意图判定：llm_prefilter/llm/keyword |
| `mr_progress_intent_timeout_sec` | `60` | 进度意图判定超时 |
| `mr_progress_intent_max_chars` | `500` | 判定时消息截断长度 |
| `mr_progress_intent_audit` | `true` | 判定审计日志 |
| `mr_note_detail_mode` | `auto` | Note 详略：auto（行级只留索引）/full/summary |
| `mr_note_max_items` | `20` | Note 索引/详情各自条数上限 |
| `mr_recheck_note_overwrite` | `true` | 复检 Note 只留最新 |
| `mr_queue_enabled` | `true` | 排队开关（false=直接拒绝） |
| `mr_queue_max` | `10` | 排队上限 |
| `mr_queue_ttl_sec` | `1800` | 排队超时 |
| `mr_progress_allowed` | `["h00914276"]` | 进度查询全局默认白名单 |
| `mr_progress_allowed_by_group` | 见权限表 | 按群白名单 |
| `mr_replay_on_startup` | `true` | 重启后补检扫描开关（三十五章） |
| `mr_replay_scan_minutes` | `10` | 补检回溯窗口 |
| `mr_replay_max_per_scan` | `3` | 单轮最多补检条数 |
| `mr_resume_scan_history` | `false` | 叠加网关历史消息（CLI 就绪后可开） |
| `mr_resume_scan_groups` | `[]` | 补检扫描群范围（空=全部 mr_review 群） |
| `agent_global_slots` | `8` | SDK 全局并发槽（检视 5 + 答疑 3） |

均支持 L1 热加载（5 秒生效），除任务表（`tasks.json`）需重启。

---

## 九、运维

| 项 | 位置/命令 |
|---|---|
| 运行日志 | `logs/bot-stdout.log`（启动时自动备份，保留最近 5 个） |
| 检视关键字 | `[MR检视]`、`[MR队列]`、`[自动关闭]`、`[复检覆盖]`、`[MR摘要]`、`[进度汇总]` |
| 状态文件 | `state.json`（`mr_reviews` / `mr_queue` / `mr_output_pending`） |
| 检视产物 | `~/.mr-reviewer/temp/mr_<repo>_<id>/` |
| skill 依赖 | `~/.cac/skills/mr-reviewer`（升级 skill 后需重做本地适配：x-auth-token、服务经理Bot 通道、详情内嵌、OneBox 跳过） |
| 定时任务 | `tasks.json`（`mr_digest_*` 6 条；改 `enabled:false` 停用） |

**重启**：停旧进程 → 清孤儿 `codeagentcli` → 验证 4081 释放 → 后台启动 → 验证 4081 归属。

---

## 十、常见问题

| 现象 | 原因与处理 |
|---|---|
| 贴链接没反应 | 不在 MR 专用群 / 不在群白名单 / 24h 内已检视（加「重检」）/ 同 MR 进行中 |
| 结论是 fail | 无权限（403，看群内提示）、超时、agent 后端异常；查 `[MR检视]` 日志 |
| 群里没收到概要 | 检视失败、MR 已合并（仅通知作者）、`mr_review_summary_reply=false` |
| MR 评论区是空的 | 检视期间 MR 被合入（平台拒绝写评论）→ 看群内提示 |
| 作者没收到通知 | 检查账号格式/大小写（已自动归一）、WeLink 送达状态 |
| 排队提示"暂不受理" | `mr_queue_enabled=false`（旧行为）或队列已满（10） |
| 进度里显示「无法访问」 | 该仓库 bot 无读权限（403），需申请 |
| 进度里「未闭环」但 issue 已全关 | 已修复（unresolved=0 判已闭环）；若仍异常查 CodeHub 返回 |
| 表情没显示 | WeLink 对无效表情名也返回成功码；表情名以实测为准（勾/叉/收到） |

---

## 十一、变更历史（本功能）

| 章 | 内容 |
|---|---|
| ch16 | 行为模块 + MR 群自动检视（免 @ 链接、结论表情、产出） |
| ch17 | 检视速度优化（预置上下文、工具预算/禁区、quick 零探索） |
| ch18 | 重新检视（意图词、历史结论注入、复检 Note 标注） |
| ch19 | 进度汇总（未检视/未闭环/已闭环/已合入/已关闭、统计型、清单追问） |
| ch20 | 存量消息补触发（补检命令 + 启动补偿扫描） |
| ch21 | 重检自动关闭已解决 issue（ISSUE 判定 + resolve） |
| ch22 | 作者回复识别 + 复检 Note 只留最新 + 知识库自动写入 |
| ch23 | 检视排队（同 repo/并发满入队、TTL、重启恢复）+ 队列状态查询 |
| ch24 | 并发 5 + slots 8、产出事务化、按群轮询、孤儿清理 |
| ch25 | 负责人待合入定时摘要（赵博涵/邱昌华，每天 3 次） |
| ch26 | 复检 Note 永久复用同一条 + 位置级去重 + 行号漂移匹配 |
| ch27 | MR 作者回复语义 LLM 判定（NON_ISSUE 自动关闭，替代关键词猜测） |
| ch28 | 汇总 Note 瘦身（行级风险只留索引，非行级保留详情） |
| ch29 | 进度查询意图 LLM 判定（INTENT/TIME/SECTIONS/LIST，替代关键词） |

> 设计文档见 `docs/design_*.md`；运行配置见 `docs/configuration.md`。

---

## 十二、架构图

### 12.1 总体结构

```
                         ┌──────────────────────────────┐
                         │        WeLink 群 / 私聊        │
                         └───────────────┬──────────────┘
                                         │ WS 推送 (ws://127.0.0.1:4080)
                                         ▼
┌────────────────────────────────────────────────────────────────────┐
│                         earobot.py（单进程）                        │
│                                                                    │
│  handle_message()                                                  │
│    ├─ 防自激 / 去重 / 白名单                                        │
│    ├─ 【MR 群】补检命令 _handle_mr_replay_cmd ──┐                   │
│    ├─ 【MR 群】链接识别 _handle_mr_link ────────┤                   │
│    ├─ 【MR 群】进度/队列查询 _handle_mr_progress │                   │
│    └─ 其他：FAQ / 命令 / 答疑（agent）           │                   │
│                                                 ▼                   │
│                                     _start_mr_review（单 MR）       │
│                                       ├─ 403 预检                   │
│                                       ├─ 去重窗口/进行中/同repo      │
│                                       ├─ 并发满/同repo忙 → 入队      │
│                                       └─ 启动 _run_mr_review        │
│                                                 │                   │
│  ┌──────────────────────────────────────────────▼───────────────┐   │
│  │ 检视任务（asyncio 协程 + 专属线程池 10）                      │   │
│  │  1. 分析：agent（SDK serve，chat_key=mr_review:<repo#id>）    │   │
│  │     └─ 调用 mr-reviewer skill（Stage 1 + 分析 + 上下文）      │   │
│  │  2. 判定：解析 RISK: / ISSUE: 行                              │   │
│  │  3. 关闭：resolve 已解决/不成立的意见（二十一章）              │   │
│  │  4. 产出事务：Note → Discussion → 通知（幂等/重试/补偿）      │   │
│  │  5. 反馈：结论表情 + 群内概要（引用原消息）                    │   │
│  │  6. 收尾：state 落盘 → 调度队列 _drain_mr_queue               │   │
│  └──────────────────────────────────────────────────────────────┘   │
│                                                                    │
│  scheduler（cron）── mr_owner_digest ── 私聊摘要（10:30/15:00/17:30）│
└────────────────────────────────────────────────────────────────────┘
        │                     │                        │
        ▼                     ▼                        ▼
  CodeHub（codehub-cli）  mr-reviewer skill        state.json
  · MR 信息 / state       ~/.cac/skills/mr-reviewer  · mr_reviews
  · issue 列表 / resolve  · 脚本 + prompts          · mr_queue
  · Note 创建/删除        · 产物 temp/mr_<repo>_<id> · mr_output_pending
```

### 12.2 一次检视的数据流

```
群消息(链接)
  → chat.jsonl 落盘（含引用原文）
  → _start_mr_review：预检 403 → 去重/互斥/并发判定（满则入队）
  → 回「收到」表情
  → _run_mr_review（专属线程池）
      → agent 分析（skill：拉 MR → clone/fetch → 预置上下文 → 逐条规则）
      → 解析结论（RISK:high|medium_func|medium|low|none|fail）
      → [重检] 拉取未关闭意见 → 注入 → 解析 ISSUE 判定 → resolve 已解决/不成立
      → 产出事务（pending → Note → Discussion → 通知 → 全部成功删 pending）
      → 结论表情（叉/勾）+ 群内概要（引用原消息）
      → state 落盘 + drain 队列
  → 定时摘要任务读取 state + 实时查 CodeHub → 私聊负责人
```

---

## 十三、skill 依赖细节

### 13.1 依赖关系

| 项 | 说明 |
|---|---|
| skill 路径 | `~/.cac/skills/mr-reviewer`（可用配置 `mr_review_skill_dir` 覆盖） |
| 调用方式 | bot 以 `subprocess` 调 skill 的 Python 脚本；agent 侧按 skill 的 SKILL.md 执行分析 |
| 产物目录 | `~/.mr-reviewer/temp/mr_<repo>_<id>/`（repo 的 `/` 换 `_`） |
| 产物文件 | `mr_coordinator.json`（MR 元信息/风险等级）、`analysis_stage2.json`（风险详情）、`mr_risks.json`（行级意见来源）、`review-context.md`（预置上下文） |
| 职责边界 | **agent 只做分析（Stage 0-3）**；Note/Discussion/通知/表情全部由 **bot 执行**（两阶段提交） |

### 13.2 bot 调用的脚本清单

| 脚本 | 用途 | 调用时机 |
|---|---|---|
| `scripts/1-prepare-data/build_review_context.py` | 生成预置上下文（diff + 变更文件全文 + 引用者） | agent 分析前（速度优化 P1） |
| `scripts/1-prepare-data/mr_repo_manager.py` | clone / fetch（复用前先 fetch 最新） | agent Stage 1 |
| `scripts/4-submit-review/mr_note_poster.py` | 发 Note 汇总评论（含风险详情、🔄#N、已关闭意见） | 产出事务第 1 步 |
| `scripts/4-submit-review/mr_discussion_poster.py` | 发行级意见（含指纹去重） | 产出事务第 2 步 |
| `scripts/5-welink-notify/mr_notify_after_analysis.py` | 私聊通知作者（走 服务经理Bot 通道） | 产出事务第 3 步 |

### 13.3 本地适配清单（**skill 升级后需逐项重做**）

| # | 适配项 | 位置 | 原因 |
|---|---|---|---|
| 1 | 认证头 `PRIVATE-TOKEN` → **`x-auth-token`** | 5 个脚本、10 处 | idaas token 只认 x-auth-token（PRIVATE-TOKEN 返回 401） |
| 2 | WeLink 通知双通道 | `mr_welink_notifier.py` | 小鲁班 auth 未配置时回退 服务经理Bot `send_msg.py`；账号统一小写 |
| 3 | 风险详情**内嵌** Note / 通知 | `mr_note_poster.py` / `mr_welink_notifier.py` | 不依赖 OneBox 云端链接 |
| 4 | OneBox 上传**优雅跳过** | `upload_report_to_onebox.py` | 未配置时 exit 0，不中断流程 |
| 5 | `share_url` / 报告链接链路清理 | 3 个脚本 | OneBox 已弃用，避免死代码 |
| 6 | `normalize_risk_level` 支持 **medium_func→medium** | `common/generate_report_filename.py` | 服务经理Bot 扩展等级，避免显示 unknown |
| 7 | Note 渲染「🔄 重新检视 #N」+「本轮已关闭的意见」 | `mr_note_poster.py` | 十八章/二十一章展示需求 |
| 8 | 错误信息捕获 **stdout**（非仅 stderr） | `mr_notify_after_analysis.py` | send_msg.py 失败信息打在 stdout，否则日志为空 |
| 9 | 去掉 3ms 博客链接；署名改 `服务经理Bot-mr-reviewer` | `mr_note_poster.py` / `mr_welink_notifier.py` | 品牌与噪音控制 |
| 10 | `mr_repo_manager` 复用前 **fetch 最新** | `mr_repo_manager.py` | K8：避免检视到旧代码 |
| 11 | （服务经理Bot 侧）服务经理Bot MR 知识库 | `prompts/_shared/mr-knowledge.md` | 误报反馈沉淀，三个检视 prompt 共享 |
| 12 | **去重 marker 与署名一致** | `mr_discussion_poster.py` 的 `REVIEWER_MARKER` + `LEGACY_REVIEWER_MARKERS` | 改署名后 marker 未同步 → 识别不到自己发过的意见 → 重复提交（MR 173 实盘：同位置 5 条相同意见） |

> 升级 skill 后的验证顺序：`py_compile` 全部脚本 → 用 `--help` 跑通 → 对一个测试 MR 走完整链路 → 确认 Note/通知/关闭意见正常。

### 13.4 与 skill 的版本兼容

- skill 版本记录在 `~/.cac/skills/mr-reviewer/SKILL.md`（当前 v3.2.0）
- bot 侧不锁定版本，但依赖：产物文件名、脚本路径、`--repo/--mrId` 等 CLI 参数、`send_discussion_level` 配置
- **升级后必须核对**：上述 11 项适配 + 脚本参数是否变更（参数变更会导致产出步骤失败，日志见 `[MR检视] Note 失败/Discussion 失败`）
- 桌面包：`Desktop\mr-reviewer-skill-改造同步包\`（含改造后文件与说明，供与 skill 作者同步）

---

## 十四、群内答疑 FAQ（MR 专用群）

| 项 | 内容 |
|---|---|
| 文件 | `FAQ_MR_REVIEW.md`（仓库根目录） |
| 生效范围 | `group_behaviors = mr_review` 的群（当前 3 个：812…、100937…、995260…）；其他群/私聊只用通用 `FAQ.md` |
| 触发 | 群成员 @bot 提问（检视/复检/合入/检视意见处理/进度/队列/命令） |
| 优先级 | MR 群：先查 `FAQ_MR_REVIEW.md`，未命中再查 `FAQ.md`；其他场景只用 `FAQ.md` |
| 只读 | bot 不改 FAQ 文件；新答案仍走 `FAQ_pending.md` → 每日审核合并流程 |

实现：`_mr_faq_path_for(chat_key)` 按群行为返回 MR FAQ 路径；`prompts/qa.md` 在 `mr_faq_path` 非空时注入「优先查阅」段。
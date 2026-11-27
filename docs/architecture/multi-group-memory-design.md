# 服务经理Bot 多群 memory 独立化详细设计方案（MR ②）

| 项 | 内容 |
|---|---|
| 文档版本 | v1.3（评审通过稿） |
| 编写日期 | 2026-11-10 |
| 目标分支 | `feature/intent-routing-configuration-driven`（MR ② 建议新拉 `feature/multi-group-memory`，基于 MR ① 合入后的 `feature/intent-routing`） |
| 前置依赖 | MR ①（配置化六阶段，`bc7fb05`）——本方案复用其 `eabot/` 基础设施与热加载机制 |
| 参考资料 | `docs/config-driven-design.md`（体例与分层沿用）；走读两仓提炼的模型——astrbot_plugin_user_policy（namespace 组合键 / binding 持久化）、vectorize-io/hindsight（bank 存储隔离、retain/consolidation 分离） |
| 状态 | ✅ **评审通过**（1~4 已定案，见七节评审记录；仅剩分支策略按推荐默认）——待 MR ① 合入后实施 |

---

## 一、背景与目标

### 1.1 背景

服务经理Bot 的 agent 会话（`agent_client.py`）目前以 **`chat_key` 为唯一隔离单位**：一个群（`g:490481024`）= 一条连续会话历史。这在"单业务答疑机器人"阶段是合理的，但随着功能扩展暴露出三个问题：

| 问题 | 表现 | 根因 |
|---|---|---|
| **P1 话题互相污染** | 同群里先问"变更管理部署"，再问"资质管理接口"，后者会继承前者全部上下文——回答会串台（把变更管理的结论当资质管理的前提） | 群级单一 session，所有话题共享一条历史 |
| **P2 红线边界与会话边界错位** | 内部群（红线豁免、可谈 MR）与普通群（完整红线）**共用同一套 FAQ/sessions 语义**：`answer_question` 的 prompt 每次按 chat_key 动态注入红线，但 **session 历史里没有红线记忆**——在内部群聊过的 MR 细节，如果上下文被携带到任何跨群场景（如 teamwork 私聊续聊），就可能泄漏 | 会话隔离单位与红线分级的隔离单位不一致 |
| **P3 场景会话与群会话纠缠** | `log:{ck}`、`teamwork:{ck}` 已经是"chat_key 前缀式"的场景会话——说明**场景隔离的需求早已存在**，但目前只是字符串拼接约定，无统一模型、无管理命令、无 TTL 策略 | 缺统一的 namespace 抽象 |

**触发事件**：团队 2026-11-09 规划 MR ② 专项；同时走读 astrbot_plugin_user_policy（会话层隔离的成熟实现）与 hindsight（存储层隔离的工业实现）完成，两者的隔离模型可互为印证地落到 服务经理Bot。

### 1.2 目标

1. **场景隔离**：群/私聊/协作/日志分析/监听执行各自独立会话，互不污染（解决 P1/P3）
2. **群间隔离强化**：不同群默认各自会话（现状已满足，本方案显式化并加管理面）；内部群与普通群的会话**从 key 构造上就分开**，杜绝跨层携带（解决 P2）
3. **话题隔离（可选能力）**：同一群内"开新话题"命令，切断历史继承
4. **可观测可管理**：`/会话` 管理命令族（列表/详情/重置/换话题），会话映射落盘、重启不丢
5. **不推翻现有架构**：`agent_client` 的 `chat_key` 参数语义不变（调用方零改动或最小改动），namespace 是**在 key 构造处收口**，不是在每个 handler 里散落

### 1.3 非目标

- 不做多租户（多 bot 实例）——会话 key 本就含群号，天然隔离
- 不做长期记忆存储（向量库/事实抽取）——那是 hindsight 的领域；服务经理Bot 的"记忆"= codeagent session 历史 + FAQ，**保持现状**，将来若上记忆库，bank 接口预留对接（见 8.2）
- 不做跨 bot 的记忆共享/导入
- 不做按"群成员"粒度的会话隔离（astrbot 有，我们暂不需要——群答疑场景下成员级隔离反而割裂群内共同上下文；仅留扩展位）

---

## 二、现状盘点

### 2.1 会话 key 的全部现状（审计结果）

当前所有 ask_agent 调用点的 key 构造（earobot.py，行号为 2026-11-10 @ bc7fb05）：

| 调用点 | key | 场景 |
|---|---|---|
| `answer_question` :1163 | `chat_key or f"g:{GROUP_ID}"` | 群答疑（**主会话，无前缀**） |
| `handle_chitchat` :1313 | 同上 | 闲聊（**与答疑共用主会话**） |
| `handle_skill_intent` :1335 | 同上 | codehub/onebox/wiki（**同上**） |
| `handle_log_analysis` :1869 | `f"log:{ck}"` | 日志分析（场景前缀，TTL=LOG_SESSION_TTL 追问续用） |
| `handle_teamwork` :1905/:1917 | `f"teamwork:{ck}"` | 协作模式（进/退切换，退出 drop） |
| `action_agent` :931 | `chat_key or f"sched:{instruction[:16]}"` | 定时任务（无人值守） |
| `run_watcher_action` :959 | `f"watch:{wid}"` | 监听执行（**按规则 id，非群**——已经是最细粒度） |
| `classify_intent` | `ask_once`（临时会话，用完即删） | 意图路由 |
| `merge_pending_to_faq` :661 | `run_cmd -p --no-session-persistence` | FAQ 合并（无会话） |

### 2.2 现有支撑机制（可直接复用）

- **`StateSessionStore`**（earobot.py:437-466）：`sessions` 表持久化（key→session_id）+ `session_meta`（kind/created_at/updated_at）+ STATE_LOCK 线程安全——**namespace 表可以完全复用这张表的扩展**
- **`agent_client._ns()`**（:906）：`sdk:{chat_key}` 前缀已实现"后端命名空间"（SDK/-p 互续）；**证明 key 前缀式扩展是既定模式**
- **`ConcurrencyGate`**（:87-131）：每 key 串行锁——namespace 粒度的锁自动获得（key 变细 → 锁变细 → **并发度还会提升**）
- **会话续用逻辑**（:931-959）：`-p` 时代裸键/print: 键的向后兼容迁移——MR ② 的 key 变更需要同款迁移

### 2.3 问题定位（对照 2.1）

- 主会话（qa/chitchat/skill 共用）在**同一 key** 上滚动，话题串台无解
- `log:`/`teamwork:` 是**手写字符串前缀**，散落 7 处，构造规则不统一（`{ck}` 有无兜底不一致、退出/过期策略各写各的）
- 红线分级（internal/public）在 prompt 层动态注入，但 key 不感知——P2 的错位

---

## 三、设计方案

### 3.1 核心抽象：SessionKey（namespace 构造器收口）

新增 `eabot/session.py`，**唯一**负责把"业务身份"翻译成 agent 会话 key。所有 handler 不再手写 f-string key。

```python
# eabot/session.py
"""
会话命名空间（MR ②）：把 业务身份 → agent 会话 key 的构造收口到唯一模块。

模型（走读提炼）：
- astrbot_plugin_user_policy：namespace = hash(scope × persona)
  → 借其「组合键」思想，但用可读拼接（不 hash，运维可直接看 state.json 排障）
- hindsight：bank = 存储隔离单位，含审计/权限
  → 借其「bank」命名与扩展位，将来接外部记忆库时每 namespace 即一 bank
"""

def session_key(*, chat_key: str, scene: Scene, topic: str = "main",
                tier: str = "", persona: str = "") -> str:
    """构造会话 key。

    scene   : 场景（chat=群答疑主会话/chitchat/skill/log/teamwork/watch/sched）
    topic   : 话题槽（同群多话题；默认 main；/新话题 轮换）
    tier    : 红线分层（internal/public——从群白名单推导，构造期固化，
              避免红线在会话续用中途变更导致历史串层）
    persona : 人格槽（预留，MR ② 只留参数不实现选择逻辑）
    """
```

**Key 格式**（`|` 分隔，人读友好）：

```
{scene}|{scope}|{tier}|{topic}
  ├─ scope = chat_key（g:490481024 / p:h00914276 / watch:{wid} / sched:{hash16}）
  ├─ tier  = "internal" | "public"   ← 红线分层固化进 key（P2 根治）
  └─ topic = "main" | "t1" | "t2"…   ← 话题轮换槽

实际例子：
  chat|g:490481024|internal|main     ← 490481024 群答疑（内部群）
  chat|g:1028026356555883083|public|main  ← 普通群答疑
  log|p:h00914276|internal|main      ← 私聊日志分析
  teamwork|g:490481024|internal|t2   ← 协作模式话题槽 2
  watch|watch_w12|public|main        ← 监听执行（规则 w12）
```

**为什么 tier 固化进 key**：红线分级是"群的属性"，会话是"群的记忆"。如果群今天被移出内部白名单，其 internal 历史会话应**整体作废**（key 变了自然重建为 public），而不是"同一 session 历史里一半 internal 一半 public 的回答口径"——**隔离单位对齐，是比"动态注入"更强的红线保证**。

### 3.2 Scene 枚举与迁移映射

| 现状 key | 新 key（scene） | 行为变化 |
|---|---|---|
| `{chat_key}`（qa/chitchat/skill 共用） | `chat\|{ck}\|{tier}\|main` | **拆分**：qa/skill 共用 `chat`（同属答疑上下文，串台是有益的）；chitchat 单列 `chitchat\|{ck}\|{tier}\|main`（闲聊历史不污染技术上下文） |
| `log:{ck}` | `log\|{ck}\|{tier}\|main` | 仅格式变，TTL 追问机制不变 |
| `teamwork:{ck}` | `teamwork\|{ck}\|{tier}\|main` | 仅格式变；topic 槽接 `/新话题` |
| `watch:{wid}` | `watch\|{wid}\|{tier}\|main` | tier 按规则创建时所在群固化（存规则 JSON 里） |
| `sched:{hash}` | `sched\|{task_label_hash}\|public\|main` | 无人值守一律 public（现状红线已是完整版，对齐固化） |

> **qa 与 chitchat 拆分的理由**：走读 astrbot 后确认——闲聊上下文与技术答疑混在一个 conversation，是"话题污染"最典型的形态（模型会把玩笑当背景事实）。拆开后 chitchat 场景的轻量回答不再影响主答疑质量。**这是行为变化，请评审确认**（讨论点 2）。

### 3.3 会话管理器：SessionRouter

新增 `eabot/session.py` 内 `SessionRouter`（薄层，包 `agent_client` 的 key 语义）：

```python
class SessionRouter:
    """会话路由：key 构造 + topic 轮换 + 旧 key 迁移 + 观测。"""

    def __init__(self, store: "StateSessionStore"):
        self._store = store          # 复用 earobot 的 state.json 持久化
        self._topics: dict[str, int] = {}   # scope → 当前 topic 序号（内存态，
                                             # 落盘经 store 扩展 "topics" 表）

    def key(self, chat_key: str, scene: Scene, tier: str = "") -> str:
        """主入口：handler 只传业务身份，key 规则全部在这里。"""

    def rotate_topic(self, chat_key: str, scene: Scene) -> str:
        """话题轮换：main→t1→t2…；旧 topic 会话保留（可 /会话切回）。"""

    def current_topic(self, chat_key: str, scene: Scene) -> str: ...
    def switch_topic(self, chat_key: str, scene: Scene, topic: str) -> bool: ...
    def list_sessions(self, chat_key: str = "") -> list[dict]: ...
    def reset(self, chat_key: str, scene: Scene, topic: str | None = None) -> None: ...
```

**落盘结构**（state.json 新增段，向后兼容——老键不动，新键并存）：

```json
{
  "sessions": {
    "chat|g:490481024|internal|main": "sdk-session-uuid-1",
    "chat|g:490481024|internal|t1":   "sdk-session-uuid-2"
  },
  "session_meta": { "…|main": {"kind": "chat", "created_at": …, "updated_at": …} },
  "session_topics": { "g:490481024": 1, "p:h00914276": 0 }   ← 轮换游标
}
```

### 3.4 旧 key 迁移（一次性 + 惰性）

**原则：不迁移会话内容，只迁移"下一次续用"的指向。**

- 启动时扫描 `STATE["sessions"]` 的**裸键**（`g:xxx`/`p:xxx`）：按当前群白名单推导 tier，改写为新格式（值/uuid 不变——**服务端 session 无损续用**，这正是 `_ns` 已验证的"sdk/-p 同库互续"能力）
- `log:{ck}`/`teamwork:{ck}` 同理改写为 `log|{ck}|{tier}|main`
- 已带 `sdk:` 前缀的内部键：`sdk:g:490481024` → `sdk:chat|g:490481024|public|main`（agent_client._ns 自动加前缀，迁移在 router 层做）
- **迁移幂等**：键已带 `|` 结构即跳过；迁移动作写审计日志（沿用 MR ① 的 config-audit 模式，落 `logs/session-audit.jsonl`）

### 3.5 管理命令族：`/会话`

| 命令 | 权限 | 语义 |
|---|---|---|
| `/会话` / `/会话列表` | 会话内所有人（私聊/本群） | 列当前会话点（场景×话题×活跃时间×是否当前） |
| `/会话详情 <scene>` | 同上 | 单场景会话详情（创建时间/最近活跃/历史话题数） |
| `/新话题` | **所有群成员**（评审定案：暂不做权限控制，与 @ 提问同门槛） | `rotate_topic`：当前 chat 场景切到新 topic 槽——**历史切断**（旧 topic 保留可切回） |
| `/会话切 <t1/t2/…>` | 同上（所有群成员） | 切回指定话题槽 |
| `/会话重置` | 管理员 or 发起人 | drop 当前（或指定）会话，下一条消息重建——现有 `AGENT.drop_session` 的产品化封装 |

命令注册走 MR ① 的 `templates/command-rules.json` + `watcher-formats.json` 同款模板机制（文案外置、热加载）。命令文案模板 `templates/session-formats.json`。

### 3.6 红线与会话的联动（P2 的完整闭环）

```
群 → internal_group_ids？
  ├─ 是 → key 带 internal → 红线豁免版 prompt + internal 会话历史
  └─ 否 → key 带 public  → 完整红线 prompt + public 会话历史

群被移出内部白名单（热加载生效）→ 下一轮 key 构造 tier=public
  → internal|main 会话仍在 state.json（不删）
  → 新消息走全新 public 会话，历史从零——**不会携带任何 internal 期上下文** ✅
```

`info_redline(chat_key)` 的实现改为**同时校验 key 构造**（防御深度）：会话 key 里的 tier 与当前白名单推导不一致时打 WARN（配置变更与会话状态的漂移提示）。

#### 3.6.1 记忆生命周期（评审定案 2026-11-10：群号绑定 + 永不自动清理）

**key 与群号永久绑定，与白名单状态解耦**。白名单变更是"切换"，不是"失效"：

| 场景 | 行为 |
|---|---|
| 群 A 在白名单 10 天后移出 | internal 会话（uuid-X，含 10 天记忆）**保留**；该群后续走全新 public 会话（uuid-Y） |
| 5 天后重新加入 | key 回到 `internal\|main` → **uuid-X 命中续用并继续更新**（10 天前的记忆无缝接上）；中间 5 天的 public 会话（uuid-Y）同样保留，**平行不合并** |
| 退出后永不回来 | internal 会话永久留在 state.json，**无 TTL、无自动回收**；`/会话列表` 可见（含 last_active），`/会话重置` 人工清理 |

**设计依据**：
- 续用零额外逻辑——`scope + tier` 组合键使 internal 条目在移出期间原样留存，重新加入天然命中，无需恢复/迁移代码
- 平行不合并是有意语义：public 期（完整红线口径）与 internal 期（豁免口径）的回答混进同一条历史会产生口径污染；两段各自完整、审计可查
  **✅ 已确认（2026-11-10 用户复核）：完整续用 + 平行不合并就是正确行为**——中间 public 段不并进 internal 会话，两段历史各自完整
- "永不自动清理"是产品决策而非实现偷懒：群记忆是用户资产，清理必须经人工审视（`/会话列表` → 决策 → `/会话重置`）

### 3.7 配置项（L1 热加载，接入 MR ① 体系）

| 字段 | 默认 | 说明 |
|---|---|---|
| `session_topic_enabled` | `true` | `/新话题` 能力总开关 |
| `session_topic_max` | `5` | 每会话点保留的话题槽数（超限回收最旧，LRU） |
| `session_chitchat_split` | `true` | 闲聊与答疑会话拆分（评审确认项，可关） |
| `session_migration_enabled` | `true` | 启动时旧 key 迁移（一次性操作完成后可关，防误伤） |
| `session_audit_enabled` | `true` | 会话迁移/重置/轮换审计日志 |

schema 扩 5 字段（`config/config.schema.json`），全部 L1 热加载。

### 3.8 与 agent_client 的集成方式（最小侵入）

**改动一个函数签名都不用**——`agent_client.ask(prompt, chat_key=…)` 的 `chat_key` 参数照旧接收完整 namespace key。改动只在：

1. **earobot 各 handler**：`chat_key or f"g:{GROUP_ID}"` → `ROUTER.key(chat_key, Scene.CHAT)`（约 7 处字符串构造点，每处一行）
2. **StateSessionStore**：新增 `session_topics` 表读写（+15 行）
3. **agent_client._get_session 的兼容续用链**：alt 键列表加 router 迁移后的新键（+3 行）
4. **ConcurrencyGate**：零改动（key 变细 = 锁变细，天然获益）
5. **duty/scheduler/watcher 的无 chat_key 场景**：key 构造统一走 router（sched/watch scene）

---

## 四、走读借鉴点对照表（设计溯源）

| 本方案元素 | 来源仓 | 借鉴/改造 |
|---|---|---|
| namespace = scope×tier×topic 组合键 | astrbot memory_isolation | 借"组合键"思想；**改造**：可读拼接替代 sha256（运维可直读 state.json） |
| binding 落盘 + 切换续用 | astrbot `_shared_conversation_id` + agent_client 兼容续用链 | 两者印证：会话 id 可跨 key 结构迁移续用 → 3.4 迁移方案的可行性依据 |
| topic 轮换保留旧槽 | astrbot persona 切换拷贝初始历史 | **简化**：不拷贝历史（服务经理Bot 场景切换=断上下文，非继承） |
| bank 命名与扩展位 | hindsight `list_banks`/`_resolve_bank` | 预留：SessionRouter 的 key 即未来 bank id；8.2 对接外部记忆库时每 namespace 一 bank |
| 会话审计 | hindsight webhooks/audit | 简化落地：`logs/session-audit.jsonl` |
| 写合并/原子写 | astrbot auto_persona + 服务经理Bot 现有 save_state | 已有，无新增 |

---

## 五、实施计划（3 阶段，约 3 人天）

### 阶段 A：SessionKey + SessionRouter 骨架（1 人天）

| # | 任务 | 产出 |
|---|---|---|
| A1 | `eabot/session.py`：session_key 构造器 + Scene 枚举 + tier 推导 | 模块 + 单测（key 格式/tier 判定/非法输入） |
| A2 | SessionRouter：topic 轮换/列表/重置 + state.json 扩表 | +单测（轮换/LRU/持久化往返） |
| A3 | 旧 key 迁移函数（幂等）+ 审计 | +单测（裸键/log:/teamwork:/sdk: 四类迁移、二次执行幂等） |

### 阶段 B：handler 接线 + 红线联动（1 人天）

| # | 任务 | 产出 |
|---|---|---|
| B1 | earobot 7 处 key 构造点改走 router | 零行为变化验证（tier=当前白名单推导时渲染结果不变） |
| B2 | chitchat 拆分（`session_chitchat_split` 可关） | 行为开关 + 回归 |
| B3 | 红线 tier 校验 WARN（key 与白名单漂移提示） | +单测 |
| B4 | agent_client 兼容续用链加新键 | 会话续用回归（-p/SDK 互续不破坏） |

### 阶段 C：/会话 命令族 + 文档（1 人天）

| # | 任务 | 产出 |
|---|---|---|
| C1 | `/会话` 5 命令 + `templates/session-formats.json` + command-rules 注册 | 命令可用 |
| C2 | schema 扩 5 字段 + configuration.md 场景表 | 文档 |
| C3 | 全量回归 + golden（key 构造的期望值固化） | 测试 |

### 验收标准

1. **隔离**：两个群各问一个问题，`state.json` 中两个独立 session；同群 `/新话题` 后再问，新 session id
2. **红线闭环 + 记忆生命周期**（3.6.1 定案）：
   - 把某群移出内部白名单（热加载）→ 该群下一问自动换 public 会话（新 uuid-Y），旧 internal 会话（uuid-X）原样保留
   - 把该群**重新加回**白名单 → 下一问命中 uuid-X **续用**（非新建）；期间 uuid-Y 不受影响
   - 两个 uuid 均在 `/会话列表` 可见，需 `/会话重置` 人工清理（无自动回收）
3. **迁移无损**：升级部署后首条消息续用迁移前的 uuid（`session-audit.jsonl` 有迁移记录）
4. **零侵入**：`git diff agent_client.py` 仅兼容链 +3 行
5. `/会话` 族命令可用，文案热加载
6. 全量单测通过（现有 150 + 新增约 30，含"移出→移回→续用 uuid-X"的三态用例）

---

## 六、风险与应对

| 风险 | 概率 | 影响 | 应对 |
|---|---|---|---|
| key 变更后老会话断续（用户体感"失忆"） | 中 | 中 | 3.4 迁移保 uuid 续用；白名单切换记忆保留（3.6.1）；`session_migration_enabled` 开关；审计可回溯 |
| chitchat 拆分改变回答风格（闲聊不再"记得"之前玩笑） | 高 | 低 | `session_chitchat_split` 默认 true 但可关；评审确认（讨论点 2） |
| topic 槽泄漏（用户忘了自己在 t3） | 中 | 低 | `/会话` 列表始终显示当前槽；`format_group_reply` 脚注不提示（避免噪音）——评审确认（讨论点 3） |
| state.json 随群数×话题槽数增长（永不清理） | 低 | 低 | 单条会话仅 ~100 字节映射；`/会话列表` 人工审视 + `/会话重置`；将来群多时可加导出归档命令 |
| 重新加入后"平行不合并"造成上下文断层感（internal 记忆跳过 public 期） | 中 | 低 | 有意语义（防口径污染）；如需合并是显式功能（`/会话合并` 候选，暂不做）——3.6.1 已说明 |
| watch/sched key 格式变化影响在跑任务 | 低 | 中 | 规则 JSON 里 tier 固化——迁移时为存量规则补 tier 字段（阶段 B1） |

---

## 七、评审关注点（评审记录）

1. **tier 固化进 key**（3.1）
   - ✅ **已定（2026-11-10 用户拍板）：接受，并附加"记忆生命周期"定案**——key 与群号永久绑定；退出白名单**不清理**、重新加入**无损续用并更新**、两段历史平行不合并、永不自动清理需人工审视（完整语义见 3.6.1）
2. **chitchat 拆分**（3.2）
   - ✅ **已定（2026-11-10 用户拍板）：拆**——`session_chitchat_split: true`（默认开）；闲聊与技术答疑分会话，技术上下文纯净；不习惯可热改 false 回合并行为
3. **topic 轮换的 UI 噪音**
   - ✅ **已定（2026-11-10 用户拍板）：A·不带提示**——命令回执已足够；看当前话题用 `/会话列表`
4. **`/新话题` 权限**
   - ✅ **已定（2026-11-10 用户拍板）：暂不做权限控制，所有群成员可用**——与 @ 提问同门槛（伤害等级：低、可逆、限本群；将来若滥用，加白名单校验仅 5 行）
5. **MR ② 分支策略**
   - ✅ **已定（2026-11-10 用户拍板）：不等 MR ① 合入，直接续在 `feature/intent-routing-configuration-driven` 分支提交**——三个实施阶段各成一个 commit，标题格式统一：
     `服务经理Bot 多群 memory 独立化详细设计方案MR_阶段 A：SessionKey + SessionRouter 骨架`
     `服务经理Bot 多群 memory 独立化详细设计方案MR_阶段 B：handler 接线 + 红线联动`
     `服务经理Bot 多群 memory 独立化详细设计方案MR_阶段 C：/会话 命令族 + 文档`

> **评审结论（2026-11-10）**：讨论点 1~5 **全部定案**（用户逐项拍板）。**方案评审通过，立即在当前分支实施**。

---

## 八、附录

### 8.1 与 MR ① 的关系

复用：`eabot/` 包结构、StateSessionStore、热加载（`_live`）、命令模板机制、schema 扩展、审计日志模式、golden test 方法论。**零冲突**：本方案不动 config 六阶段任何字段语义。

### 8.2 将来对接外部记忆库（hindsight 式）的预留

SessionRouter 的 key（`chat|g:490481024|internal|main`）天然就是 bank id：
- 若将来部署 hindsight：每 namespace 建一个 bank，retain/recall 工具注册进 codeagent 的 skill 面（走 MCP）
- 若自建轻量记忆（FAQ 已是雏形）：bank = FAQ 章节分组
- **本方案不实现、只保证 key 结构可映射**——不引入过早抽象

### 8.3 现状 key 审计明细（file:line，@bc7fb05）

见 2.1 表格。评审时可抽查任何一行核对。

---

*文档结束——评审通过（2026-11-10），待实施*

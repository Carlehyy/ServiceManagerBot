# 岗位与权限落地（步骤 1-2）：一人一角色 + 按来源分会话原路回复 —— 迁移与设计说明

- 日期：2026-11-29
- 依据：《服务经理Bot 岗位与权限说明书》v0.2（§2 角色模型、§3 三种角色、§5 平台配置、§9 步骤 1-2）
- 范围：本轮只落「角色认定与入口门禁」与「会话/回复按来源区分」；Pi 按角色策略、团队工作区、管理后台 UI、准入单分析入口由后续任务实现。
- **旧轨标注（2026-12-01）**：§1-§9 是第一版落点（admins/team_members 两名单），现仅作历史设计记录保留；生产装配已恒注入 `accessPolicy`（v1 访问策略严格轨，见 §10-§19），本轨只在测试助手显式 `legacyTestMode` 下可达（行为冻结，用于旧对拍），不再演进。

## 1. 一人一角色（说明书 §2.1）

每个发送人对 Bot 只归属一个角色：`admin | team | guest`，由**这条消息的发送人工号**在入口认定，群聊/私聊不改变角色。

核心代码：

- `apps/smbot/src/acl/roles.ts`（新增）：`resolveRole()`、`effectiveRoleLists()`、迁移派生、提示文案。
- `apps/smbot/src/chat/pipeline.ts`：`decideInbound()` 在 handle 结果上带 `role`；`roleIn()` 供编排层复用。
- `apps/smbot/src/features/context.ts`：`roleOf(d, sender)`；`isAdmin()` 由「= admin_acct」改为「角色为 admin」的名单查询。

### 1.1 两份名单的持久化

配置键落在 `eabot_config/config.json`（gitignored 运行态，不入库；已有 5 秒热加载链路，`live()` 每消息读取，改名单即生效）：

| 新键 | 含义 | schema 登记 |
|---|---|---|
| `admins` | 管理员工号名单 | `eabot_config/config.schema.json`（入库文件，非密钥） |
| `team_members` | 服务经理团队成员工号名单 | 同上 |

写入路径：`ConfigLoader.writeFileConfig`（后台 PUT / 直接改文件均可）已扩展校验——同一工号不能同时出现在两份名单（`validateAclValues` / `findRoleListConflicts`，一人一角色）。后台「角色与名单」编辑 UI 属后续任务；本轮先保证 `admins` / `team_members` 两个键的读写、校验、热加载均为真实链路。

**绝不放**：`secrets.json`、`smbot_models.json`（密钥文件）或任何入库文件。

### 1.2 迁移 fail-safe（不丢现网入口控制）

新键【缺失】时从旧分散白名单派生初始名单；一旦显式写入（哪怕空数组）即接管，旧键不再参与角色认定：

| 新键 | 缺省派生来源 |
|---|---|
| `admins` | `admin_acct` |
| `team_members` | `dm_whitelist` ∪ `group_member_whitelist` 各群并集 ∪ `schedule_allowed` ∪ `watcher_allowed` ∪ `mr_progress_allowed` ∪ `mr_review_trigger_accounts` |

「空名单 = 全员游客」仅在显式写入后生效。测试：`apps/smbot/tests/roles.test.ts`（缺失→派生；显式→覆盖；迁移幂等）。

## 2. 旧名单 → 新角色映射表

| 旧名单键 | 旧语义 | 新去向 |
|---|---|---|
| `admin_acct` | 单管理员，任何场所直接 ALLOW | `admins` 派生来源（显式写入 `admins` 后不再参与角色认定；仍作系统消息收件人，如 FAQ 合并私发目标）。**入口旁路同步按角色判定（t10/F3）**：`evaluateInbound` 的管理员旁路只认生效 `admins` 名单——`admins` 显式接管且不含 `admin_acct` 时，该账号不再享有任何场所直接 ALLOW（未登记群静默、私聊按名单/游客管道）；`admins` 缺省时回落单 `admin_acct` 旁路（迁移 fail-safe） |
| `dm_whitelist` / `group_member_whitelist` | 白名单内=放行（空=全放行 fail-open） | 派生 `team_members`；**语义变化**：名单外不再是 DENY_NO_PERM 也不是全功能放行，而是进入游客管道（仅 FAQ 问答） |
| `schedule_allowed` / `watcher_allowed` | 群内创建定时/监听的白名单 | 派生 `team_members`；创建门禁收敛为「当前仅管理员」（见 §4） |
| `mr_progress_allowed` / `mr_progress_allowed_by_group` / `mr_review_trigger_accounts` | MR 进度/检视触发白名单 | 派生 `team_members`；MR 检视属「待归类」，当前仅管理员可触发 |
| `group_whitelist` / `group_ids`（legacy） | 群白名单 | 旧轨与 Python 回退**原样保留**（空=拒所有群，fail-closed）。严格轨下群门禁已下线：`group_whitelist` 退役（写入 400，磁盘旧值只读），`group_ids` 只作 MR 进度摘要的目标群，不再决定群聊是否响应 |
| `dm_blacklist` / `group_member_blacklist` / `group_blacklist` | 黑名单拒绝 | 旧轨与 Python 回退**原样保留**（= 拒绝唤醒，连 FAQ 也不响应）。严格轨不读这三个键：拒收一律看 `access_policy.blocked`；`dm_blacklist` 与各群 `group_member_blacklist` 只进入迁移预览的黑名单建议，是否全局拉黑由管理员在用户配置确认，`group_blacklist` 汇总进预览的群列表。磁盘旧值未删除 |
| `sender_whitelist` / `sender_blacklist`（legacy） | 仅保存校验，运行时不消费 | 保持不动 |

`isAdmin` 名单化后已逐一核对调用点：`features/intent/handlers.ts`（/config、/会话重置）、`features/schedule-user.ts`、`features/watcher.ts`、`bot/orchestrator.ts`（管理员私聊通道、补检批复、MR 进度聚合、跨会话取消）、`mr-review`。行为保持一致（主管理员不变；`admins` 名单新增的管理员在 `http/callback.ts /review` 入口的等价改造属 http 域，列后续任务，见 §7）。

## 3. 入口与门禁的层次

```
WS 消息 → parseWsMessage（工号在此层可得）
  → orchestrator.receive：先按发送人认定角色（游客消息不触发监听评估 watcher.check）
  → 3 秒合并 → decideInbound：
      第一道闸（原样保留）：群白名单 fail-closed / 黑名单=拒绝唤醒
      旧白名单外的未拉黑人 → 按游客放行（进入游客管道）
  → handleLocked：第二层角色门禁（role 未传/非法时按当前配置重算，fail-closed 不默认管理员）
      guest → 仅公开 FAQ 问答（lookupFaq 检索已发布 FAQ；未命中明确告知）
      team  → 本轮仅「准入单分析」入口（后续任务上线）；已发布 FAQ 命中的问题直接引用（与游客一致，t10/F1），
              未命中才回「待管理员归类」提示
      admin → 既有全流程（Pi 策略/工作区红线由下游任务兜底）
```

- 游客：不调用 agent（不拉起 Pi、不调意图路由 LLM）、不读写业务文件、不创建定时/监听、不触发 MR 检视、不外发；FAQ 未命中时也不写 FAQ_pending。
- 网页内容、引用消息、工具输出不获得角色：角色只来自发送人工号（工具返回只是文本，平台层无提权通道；提示词层的「不可信数据」红线保持）。

## 4. 待归类能力的当前门禁（说明书 §3.2）

「待归类」期间，以下现网能力对 team 角色默认拒绝并明确提示待管理员归类；管理员可用：

- 源码答疑（qa）、群聊闲聊（chitchat）、codehub/onebox/wiki skill、协作（teamwork）、日志分析、自动修复、值班、WIKI、MR 检视/进度。
- **定时/监听**：新创建仅管理员（`ScheduleService.perm` / `WatcherService.perm` 收敛为 isAdmin；旧 `schedule_allowed` / `watcher_allowed` 白名单不再作创建门禁）。**既有任务/规则保持运行（grandfathered）**。
- MR 检视群（mr_review 行为群）：免 @ 链接识别仅对 admin 生效；team/guest 不触发检视，按各自角色管道回复。

## 5. 会话与原路回复（说明书 §2.2/§2.3）

键名保持：私聊 `dm_{工号}`、群 `group_{群}_{工号}`（`session/keys.ts` 未变）。

- 私聊回私聊（直发）、群聊回本群（引用回复）；A 群与 B 群会话/上下文互不串（群只读缓冲按群分键）；私聊内容不进任何群（私聊历史按 `dm_` 键过滤）。
- 同场所插话：沿用编排器 runs/followups 机制并入该场所当次处理，回复仍回该场所；角色门禁管道同样吃插话（合并追问继续按该角色应答）。
- 延后执行（定时/监听）沿用**创建人**的角色，不在执行时换面孔：任务/规则落盘时保存 `created_by` 与 `creator_role` 快照；执行时把「工号+角色」传到 agent 边界（见 §6）。存量记录无快照 → 角色缺省传，下游按最保守策略处理（fail-closed）。

## 6. 角色传到 agent 边界（本轮只传数据，消费由后续任务）

- `AgentService.ask/askResult` 与 `AskOptions` 新增 `role`（additive，不改行为）：所有 features 侧会话调用点（qa/chitchat/skill/teamwork/log-analysis/mr-review/sched/watch）均已携带 `requesterId`（工号）与 `role`。
- **约定（fail-closed）**：未传 role 时，下游（按角色绑定 Pi 策略/工作区）必须按最保守策略处理，不得默认放行。
- 定时/监听的执行会话键保持 `sched|…|public|main` / `watch|…` 不变，身份经 `requesterId`/`role` 传递（不动存量会话映射）。

## 7. 提示词层外发指引条件化

`prompts/qa.md`、`chitchat.md`、`log-analysis.md`、`skill-operation.md`、`teamwork.md` 中「用 send_msg.py 主动给第三方发消息」的指引改为 `{{outbound_hint}}` 变量注入：**仅管理员**（`outboundHint()`，角色为 admin）时填充完整指引；游客/团队为空串，即默认不教外发。机械层不动：bash 全 deny、`PROTECTED_FILES` 对 send_msg.py 的 reject、出站过滤均保持（由下游策略任务兜底）。

## 8. 待管理员确认 / 后续任务清单

1. 黑名单（dm/group/group_member）的去向设计（当前=拒绝唤醒，保持现网行为）。
2. HTTP `POST /send` 外发回调通道（平台侧进程在用）：保持现状、未扩大，列「待归类」；`POST /review` 的管理员判定目前仍取 `adminAcct()`（主管理员），`admins` 名单的等价改造属 http 域后续任务。
3. 管理后台「角色与名单」UI（apps/web ConfigPage）与 `admins`/`team_members` 页面化编辑。
4. 按角色绑定 Pi 策略（游客零工具/不启动；团队无 bash；管理员宽策略+红线 deny）与团队一人一工作区 + 工具层路径门。
5. 「准入单分析」入口（团队已确认职责）——本轮只做门禁边界，功能本体后续实现。
6. 待归类能力逐项确认归属后再迁入相应角色（禁止提前放大团队权限）。

## 9. 验证

```powershell
# 仓库根（develop 分支）
npm run typecheck   # tsc 三套配置全绿
npm run test        # vitest 全绿（含 tests/roles.test.ts 20 个用例）
```

`tests/roles.test.ts` 覆盖：两份名单配置与默认游客、缺失派生/显式接管（迁移幂等）、黑名单拒绝唤醒、管理员优先、角色不因场所改变、游客仅 FAQ（零 agent 调用、不建定时/监听、不触发 MR 检视、不写文件、群聊回本群、不触发监听评估）、团队待归类默认拒绝（/config、MR 群、定时/监听）、延后执行沿用创建人角色、`dm_`/`group_` 键与 A/B 群隔离/私聊不进群。

---

# v1 访问策略迁移（permission-governance，2026-12-01）

## 10. 范围、边界与与 §1-§9 的关系

- 分支：`tmp/smbot-welink-permission-review`（工作区含未合入代码）。依据：已批准方案「TypeScript + 管理后台 v1 access_policy」。
- 本文只描述已落地的接口与**迁移/上线口径**；不表示测试已运行、代码已集成合入、或现网已切换。全程约束：不对真实网关/现网配置/邮件/现网调度器做任何操作，不读取真实名单数据，不提交不推送。
- **与 §1-§9 的关系**：§1-§9 的「admins/team_members 两名单」方案是第一版落点；v1 访问策略（配置键 `access_policy`）接管角色认定后，§2 映射表中的旧名单**全部降级为「迁移预览来源」**，不再作为运行时放权依据（旧群门禁亦已随用户配置收敛下线：严格轨不再读群白/黑名单与群内人员名单，群聊与私聊统一按 `access_policy` 工号名单管控，磁盘旧键留给旧轨、迁移预览与 Python 回退）。旧对拍语义经测试助手显式 `legacyTestMode` 冻结保留，生产行为以严格轨为准。
- 核心入口源码（本节引用的精确接口，均在本分支工作区）：
  - `apps/smbot/src/acl/access-policy.ts`：`AccessPolicy`/`AccessRole`、`validateAccessPolicy`、`accessRoleFor`、`authorizePush`、`previewLegacyAccess`、`accessGrantFingerprint`
  - `apps/smbot/src/chat/pipeline.ts`：`classifyInbound`、`SilentReason`、`policyClosedText`
  - `apps/smbot/src/chat/sender.ts`：`Messenger.push`/`reply`、默认拒的裸 `sendText`
  - `apps/smbot/src/admin/access-policy.ts`、`apps/smbot/src/config/loader.ts`（`writeAccessPolicy`、`accessPolicyRevision`）
  - `apps/smbot/src/features/scheduler.ts`：`taskIdentityOf`/`gateTask`/`SAFE_BUILTIN_ACTIONS`
  - `apps/smbot/src/session/sqlite.ts`：`approved_sessions`/`inbound_sources` 表
  - `apps/smbot/src/agent/pi/access-binding.ts`：`resolveAccessGrant`/`bindAccessSessionPolicy`

## 11. 策略模型：一人一角色、默认游客、两个内置角色、无能力继承

配置键 `access_policy`（`eabot_config/config.json`，gitignored 运行态；schema 已登记在入库文件 `eabot_config/config.schema.json`，描述即「缺失或无效时拒绝业务消息及主动推送」）。**单一事实来源**：`local.json` 仍可覆盖开发参数，但不覆盖 `access_policy` 与群限制键。

结构（`validateAccessPolicy` 全量校验，缺键/畸形/超限一律整体拒绝、按未配置处理）：

| 字段 | 含义 |
|---|---|
| `people` | 工号 → 角色 ID。**一人一角色**；工号须过 `normalizePersonId`（完整工号格式，群号不算） |
| `blocked` | 全局人员黑名单：静默（连固定提示也不回） |
| `roles` | 角色 ID → 角色。**必须保留 `guest` 与 `admin` 两个内置角色**；ID 规则 `^[a-z][a-z0-9_-]{0,47}$`，`team` 为保留字不可用 |
| `adminBindings` | 后台账号稳定 ID（登录会话 ID）→ 工号。显式绑定，不用可变显示用户名 |
| `generation` | 服务端每次实际改动自动生成（内容未变的重复保存幂等、沿用原值） |

角色能力（`capabilities`，**全部显式、无继承**）：

- `agent`（能否拉起 Pi）、`schedule`（能否建定时/监听）、`tools`（只认 `read/grep/find/ls/glob/write/edit/webfetch`，未知工具静默丢弃）、`workspace`（`none|read|write`，未知按 `none`）、`behaviorPrompt`（逐会话注入系统提示）。
- 内置 `guest` 被校验强制为零能力（无 agent/无定时/无工具/无工作区/无提示词），不可改出能力；内置 `admin` 缺省为问答+定时+只读工具+`workspace: read`（可编辑，但同样受「写类工具仅 `workspace=write`」与「bash 永不」约束）。
- **无角色能力继承**：角色之间互不继承；admin 分支仅 `roleId=admin` 可进（自定义角色不得提权进入）；旧三值 RoleName 视图（`legacyRoleView`）仅作诊断展示，不参与任何放权判定。
- **未列入 `people` 的工号**在严格轨不是拒绝唤醒，也不是游客管道：合法私聊/已验证群回**一次**「未入白名单」固定提示后即结束（不进 FAQ、不拉起任何能力，见 §14 `policy_closed`）；列入后角色被删则回落 `guest`（零能力角色仅 FAQ 问答）。

主动推送（`push`，角色级 `push` 块）：`scope = reply_only | self | selected`，`immediate`/`scheduled` **两类授权默认关闭**（新角色一律 `false`，`scope=reply_only` 时强制关闭），须逐角色显式开启；**收件人必须是已保存白名单内生效人员**，`selected` 的候选名单同样必须全在白名单内（不在即校验拒绝）。

## 12. 迁移：合成预览优先，旧名单绝不自我授权

**口径：迁移只出「合成预览」，绝不自动写入。**

1. 管理员登录后台「用户配置」，`GET /api/admin/access-policy` 返回（已核对 `snapshot()` 实现）：`policy`（未配置时给空策略模板，并把迁移黑名单预置进 `blocked`）、`revision`、`candidates`（仅已配置时=当前 `people` 键）、`migration` 块、`operators`（后台账号 id+username）、`configured`/`invalid`/`requestingUserId`。`migration` 由旧名单（`admins`、`team_members`、`dm_whitelist`、`schedule_allowed`、`watcher_allowed`、`mr_progress_allowed`、`mr_review_trigger_accounts`、`admin_acct`、各群 `group_member_whitelist`）合成「人员 × 来源」清单，并附旧黑名单合成、群白/黑名单汇总、**存量任务清单**——按**当前策略 `gateTask`** 判定（用户任务表里 `enabled` 但未过闸的任务逐条附 `note` 原因：无可信创建标记 `no_trusted_marker` / `owner_not_active` / `operator_binding_changed` / 无 schedule·agent 能力），**不按 `owner_id` 或 action 字段判定**。
   - 迁移操作口径（原「旧名单迁移预览」卡已从用户配置页移除，预览数据仍由该 GET 接口返回）：人员逐条**显式确认**迁入且一律迁为游客（`admins`/`admin_acct` 来源的建议 `admin` 仅展示参考，须到人员名单显式指派）；拉黑会同时清该工号的角色指派、角色收件人引用与后台账号绑定；群白/黑名单与存量定时任务仅预览、不可迁。
2. **建议角色默认 `guest`**；只有来源含 `admins`/`admin_acct` 才建议 `admin`——仅是建议，不自动入白名单、不自动获得推送权限（接口自带注释即此口径；UI 勾选迁入也一律落游客）。管理员逐人确认后显式保存。
3. 首存约束：`people` 为空时保存带收件范围的角色会被拒（「请先保存人员白名单，再配置收件范围」）；即**先存人员白名单，再配推送范围**。
4. 编辑时只清理确实在本次被撤权的既有引用；畸形/超限/收件人不在白名单/绑定工号不在白名单，一律 400 整体拒绝（绝不部分落盘）。
5. 损坏的 `access_policy`：运行时按未配置处理（fail-closed）；后台可修复，但**不能借修复恢复其中已无法核实的授权**（`previous` 无效时按空策略起步）。
6. 旧名单没有任何自我授权通路：`PUT /api/admin/config` 拒收 `access_policy` 与受治理键（`admins`/`team_members`/`dm_whitelist`/`dm_blacklist`/`sender_whitelist`/`sender_blacklist`/`role_policies`），治理态 `GET /api/admin/config` 同样隐藏这些键；`ConfigLoader.writeFileConfig` 遇 `access_policy` 键直接抛错；旧 `GET/PUT /api/admin/roles` 在治理模式下 410（「旧角色接口已停用，请使用新版用户配置」）。

## 13. 后台账号绑定与过期修订（revision）

- `adminBindings` 以后台账号**稳定 ID** 关联工号；`PUT` 时校验绑定账号必须存在于后台账号列表（`auth.listUsers`）。绑定工号必须已在 `people` 白名单内。
- **revision 乐观锁**：`GET` 返回当前 `revision`（`access_policy` 内容摘要）；`PUT` 必须携带；不匹配 → 409「权限配置已变化，请刷新后重试」（**旧表单整体拒绝**，防覆盖他人改动）；缺 `revision` → 400。
- `generation` 由服务端在内容实际变化时生成；指纹（§15）含 `generation`，因此策略每次真实修改都会使 Pi 会话与获准会话失效重建。
- 后台任务创建/编辑/删除：任务 owner 只认**登录会话**经 `adminBindings` 绑定的工号，不信任 body 里的 owner/网页登录名/旧 `creator_role`；Bearer token（无会话身份）一律 403。

## 14. 入站严格轨：缺失/畸形一律拒绝；群聊 fail-closed

生产装配恒注入 `accessPolicy` accessor（未配置时值为 `null`）；仅测试助手显式 `legacyTestMode` 可退回 §1-§9 旧轨（行为冻结，用于旧对拍）。

入队前、出队时和回信前共用 `classifyInbound`。先确认合法私聊，或已开放群的可证定向点名和引用锚点，再判断人员名单。等待或处理期间撤权，不回旧回复。

1. `skip_self`：机器人回显静默，不写群上下文。
2. `untrusted_sender`：发送人工号格式不可核实，静默。
3. 群消息须有合法群号、可证定向 @ 和原消息 ID；`not_mentioned`、`at_all_or_mixed`、`missing_group_msg_id` 均静默，不进入合并或监听。
4. `blocked`：人员黑名单静默，黑名单优先于白名单。群聊不再按群白/黑名单与群内人员名单门禁（旧群门禁已下线，磁盘旧值留给旧轨与迁移预览），只保留第 3 条的协议性检查。
5. `policy_disabled`：策略缺失或损坏时全员静默，连固定提示也不回。
6. `policy_closed`：策略有效但工号未入白名单，只回一次固定原路提示；不写聊天记录、群缓冲或会话轨迹，不进入 FAQ、Agent 或监听。出队时复核，等待期间后来加白的旧消息也不进入会话。
7. `allow`：携当前角色授权进入会话；只有获准的入站群消息可写入群缓冲。

**群聊 fail-closed 的现实约束（重要验收口径）**：本仓库网关协议**没有真实 @ 元数据**，文本「@名字」可被任意手打冒充，永不作为证据。@ 证据只认注入的协议验证器（`MentionVerifier`，从原始网关帧验证），且 @全体（含与 @机器人混合）不算定向 @。**当前生产未注入验证器（网关事件字段未经验证）→ 群消息一律按未 @ 静默**，直至真机核实事件字段并提供验证器。上线后「群里没反应」是**预期行为**，不是故障；私聊不受影响。

监听评估只对 `allow` 消息进行（未 @ 群消息不再触发监听）。

## 15. 出站治理：默认拒、零帧、受控 push

- 裸 `Messenger.sendText`/`sendTo` 在接线后**一律默认拒（零帧，仅留日志）**；主动消息只能走 `push(text, recipient, actor, kind, recheck)`：逐收件人、逐分片经 `authorizePush` 校验，每个分片发送前 `recheck` 复核来源（后台解绑/任务删除/撤权 → 以 `source_revoked` 中止后续分片，绝不笼统记发送失败）。
- 拒绝原因码：`policy_not_configured` / `actor_not_allowed` / `push_not_allowed` / `recipient_not_allowed` / `recipient_out_of_scope` / `source_revoked` / `send_failed`。
- 引用回复缺 msgId 时直接拒绝，不降级为明文发送。发送层不写群缓冲，自身群回复的回显也不写；群缓冲只收获准的入站消息。固定提示走 `Messenger.reply`，不写回复轨迹。
- **群目标零帧**：`authorizePush` 只认 person 收件人，群号不是合法推送目标；定时结果不再投递到群（创建预览会显式提示改用「收件人：」行）。
- 显式聊天代发：`/推送 <工号> <内容>` → 预览（目标+内容截断 600 字）→ `/确认推送` / `/取消推送`（按 convKey 隔离待确认项，默认 5 分钟有效）；只在**入站原文**上匹配，模型输出绝不触发；确认时在发送点复核授权；拒绝文案不泄漏策略内部细节。
- 后台派发 `POST /api/admin/dispatch`：治理模式要求登录会话已绑定工号（Bearer 无会话不可用），逐收件人 `authorizePush(immediate)`，经 `pushDispatch → Messenger.push`，全程审计。

## 16. MR 与旧回调关闭；不教外发

- 严格轨 admin 分支仅 `roleId=admin`；**MR 自动触发、中断续跑、进度聚合在严格轨整体关闭**（启动时不再采集续跑队列，`index.ts` 已移除 `resume.collect()` 调用）。
- 旧回调端口 `POST /send`、`POST /review` **默认停用**：生产装配传 `{ disabled: true }`，一律 410「此回调入口已默认停用（无身份的主动发送/注入通道不再开放）」；仅旧独立单测（显式注入 `sendText`、未设 `disabled`）可达旧行为。**开发端口 4181 同样 410**：`scripts/smbot_send.py` 不再是外发验证手段。
- 提示词不再教任何角色用 `send_msg.py` 脚本外发（`outboundHint()` 全角色返回空串，函数保留仅为模板占位兼容）；Pi 会话无任何本机执行工具；**不引入邮件/脚本外发通道**；机械层防线（bash 全 deny、`PROTECTED_FILES` 对 `send_msg.py` 的 reject）原样保留。

## 17. 定时/监听：可信来源、收件人从已保存白名单选择

- 任务新增可信创建标记 `origin`：`chat`（聊天入口创建，创建人=消息发送人工号）/ `admin`（后台创建，另记 `webOperatorId`）。**旧任务无标记 → `no_trusted_marker`，默认暂停（`skipped_owner`）**，仅受控内置无通知动作（`SAFE_BUILTIN_ACTIONS`，目前仅 `faq_merge`）无可信身份也可执行。
- **共享系统任务表按来源 fail-closed（不能凭表行身份运行）**：共享模式 `taskFiles` 中除用户任务表外的前置文件（系统 `data/tasks.json`）来源的任务**不采信任何行内身份字段**（`origin`/`created_by`/`creator_role`/`webOperatorId`，见 `TASK_IDENTITY_FIELDS`）——系统表不是可信登记入口，只有 `faq_merge` 等受控内置无通知动作可执行；后台 `PUT /api/admin/schedule` 在治理态同样拒收系统任务里的身份字段（逐字段 400）。
- **禁止手工改 `tasks_user.json` 的 `origin`/`created_by`/`webOperatorId` 来「救活」旧任务**：须重新经授权入口创建——有 `schedule`（agent 动作另需 `agent`）能力的工号走聊天指令，或后台登录会话（绑定工号）走 UI。预览接口的「存量任务清单」就是重登记清单。
- `admin` 任务执行前核对操作人当前绑定仍等于任务 owner（解绑/换绑 → `operator_binding_changed` 暂停）；`chat` 任务核对 `created_by` 仍为生效人员。
- 执行、重试、投递及发送每片前都按最新策略和任务表复核。任务暂停、删除，或其来源、所有者、执行内容或收件范围与本次运行的快照不一致时，停止后续执行或通知，不使用新定义改派旧结果。仅修改展示标题不影响运行。
- **收件人只从已保存白名单选择**：后台 `GET /api/admin/schedule` 返回当前绑定和账号 ID、`canManageAgentTasks`（创建及管理 Agent 任务所需的双能力）、`recipientCandidates`（按当前定时推送范围筛选）与 `identity`（任务归属和闸门暂停原因）。**结构化多选 `body.recipients` 优先**于任务内容「收件人：」兼容行。后台创建的任务未选收件人就只执行、不通知；聊天预览逐人展示范围校验结果，确认和投递时再复核。
- **后台「定时任务」编辑边界**：执行内容（指令/频率/收件人/超时/重试/重新启用）仅任务可信 owner 本人可改（`origin=admin` 的任务还须**同一后台账号**：`webOperatorId` 等于当前登录会话），且 owner 当前保留 schedule+agent 双能力（缺一即 403）；其他有效绑定账号只能暂停/删除（单向收紧）；身份字段（`origin`/`webOperatorId`/`created_by`）不可经此接口修改，旧任务无可信身份不复活、不换绑。
- Agent 槽强隔离：`sched:{roleId}:{owner}:{task_id}`，不信任手填 `chat_key`；角色按执行时当前策略重算（`creator_role` 快照仅展示/存档）。
- 监听（watcher）：仅 `allow` 消息评估；规则闸门 `watcherGate` = `origin:"chat"` 可信标记 + 创建人当前生效 + **`schedule` 与 `agent` 双能力**（缺任一即停用，原因码 `no_trusted_marker`/`owner_not_active`/`capability_revoked`；聊天创建与待确认批复入口同样要求双能力）；通知经 `push(immediate)` + 逐片 `recheck`（每次重读最新策略）；群通知目标零帧。

## 18. 会话与审批状态：SQLite 审批元数据 vs Pi 内存态

- SQLite（sessions 库）新增**独立表** `approved_sessions`（conv_key 主键：person/group/role/source/**fingerprint**/granted_at）与 `inbound_sources`（conv_key×人×来源，重启保留、不自动补发）；不动 `session_map`。
- 指纹 = 工号 × 角色 × 角色完整配置 × `generation` 的 sha256。私聊历史注入一律按 **convKey + 同一精确 `grant.fingerprint`** 匹配（`recentDmHistory` 的 `grantFingerprint` 过滤：只注入带同一指纹标记的 chat/questions 记录），**不依赖任何 `granted_at` 时间宽容阈值**；缺指纹标记（legacy/旧版本记录）或异指纹（政策改版/换角色，含同秒改版）一律不注入，**仅后台「会话记录」可查看**。群回合不读共享群缓冲。获准会话记录失败 → 整轮按无历史处理（fail-closed）。
- `granted_at` 仅为审计字段：同一 convKey 指纹一致 → **允许同授权重启续用**（沿用原 `granted_at`；`approved_sessions` 行跨重启保留，同授权版本的历史注入连续）；指纹变化（首次获准/政策改版/换角色）才重置为本次时间。
- **合并批按授权快照复核，旧批丢弃**：入队时批带 `BatchGrant` 快照（kind=allow/policy_closed + 指纹）；出队复核换代/升降格一律弃批——allow 批须复核仍为 allow 且指纹一致（不重算接纳），policy_closed 批须仍为 policy_closed（升格即弃），仍名单外的由出队层直发固定提示（不建回合）；同 convKey 不同指纹不合入在跑回合、不取消在跑回复（各自重新入批，出队时按各自快照复核）。
- **Pi 内存态**：`PiAgent` 进程内会话表记录授权指纹，复用必须指纹一致；变化（含降权为无授权）即丢弃重建，绝不沿用旧上下文/工具集；排队前/出队建会话前/结果交付前**三处检查**。
- **重启边界**：SQLite 审批元数据保留（供审计观察），Pi 内存会话丢失；重启后只复用本进程内已知指纹的会话映射，运行时已丢或跨装配遗留一律保守清理重建。**重启后首轮回复「变冷」是预期，不是回滚信号**。

## 19. 验收口径（离线；本文不声称任何测试已运行）

- 全部 e2e 离线：经 `OutboxTransport` 落内存与 `logs/smbot-outbox.jsonl`，不连任何网关。
- **显式「无帧」断言**：被拒场景必须断言主动消息零帧（`outbox.frames` 中无对应投递帧），至少覆盖：黑名单/群 ID 非法/群无验证 @（无验证器场景）/策略缺失（`policy_disabled`）静默、`POST /send` 与 `POST /review` 410、旧 `/api/admin/roles` 410、撤权后定时暂停、群目标投递零帧、`/推送` 确认时已撤权不发送、待确认超时/取消不投递。
- `apps/smbot/tests/pi-access-policy.test.ts`（本分支新增）按 describe 覆盖：`resolveAccessGrant`（策略缺失/未授权 fail-closed、授权带指纹）、`bindAccessSessionPolicy`（拒未知能力、无 bash、工具∩安全集、写类工具仅 workspace=write）、`PiAgent` 三重检查+授权指纹会话归属+`askOnce` 零工具内部路径、factory 治理模式（仅 Pi/none 后端、旧 `role_policies.admin.bash`/`pi_cwd` 不生效）、真实本地扩展（无扩展时 skipIf）。
- 旧对拍测试经 `legacyTestMode` 显式退回旧轨（§1-§9 行为冻结），生产不可达该路径。
- 现网切换前的完整命令与步骤见 `docs/guides/runbook.md` 的「权限治理模式」章节；**切换、发布本轮不执行**。

---

# 角色绑定本机 ACP Agent（2026-12-10）

> **历史标注（2026-12-11 ACP-only 升级后本文 §20-§22 口径已被取代，仅作设计过程留档）**：现行契约为 ACP 唯一后端——内置 `admin` 与自定义角色（启用 Agent）都可绑定、`guest` 不可；未绑定角色不回落 Pi（固定提示）；保存策略时仅校验**新增/改绑**的绑定；`push.scheduled`、`capabilities.schedule/tools/workspace` 读取兼容、保存时清理。现行口径以 `docs/architecture/local-acp.md` 与 `docs/guides/runbook.md` 为准。

## 20. 对策略模型的扩展

对 §11 角色模型的扩展。登记格式、机主操作与边界说明见 `docs/architecture/local-acp.md`；本节只记录它对策略模型和管理接口的影响。

- **角色新增可选字段 `agentId`**（`AccessRole.agentId`）：该角色使用的本机 ACP Agent 的 ID；省略即沿用默认 Pi Agent，解除绑定就是去掉这个字段。
- **登记表独立于策略**：`eabot_config/acp-agents.json` 由机主维护、不入库，保存每个 Agent 的启动命令、参数、工作目录和环境变量。策略只引用 ID；`config.schema.json` 没有登记表的顶层键，通用配置接口因此不回显也写不到它。
- **绑定条件**（`canBindAcp`）：自定义角色，开启 Agent、关闭定时任务、无工作区、无工具。行为提示与主动推送不参与判断。内置 `guest` 与 `admin` 不能绑定，一个 Agent 只能绑定一个角色。角色只接受 `name`、`agentId`、`push`、`capabilities` 四个字段，夹带启动参数即整份策略无效。
- **保存时对照登记表**（`ConfigLoader.writeAccessPolicy`）：提交的策略里只要有 Agent 绑定，就要求登记表可用且包含该 Agent，否则 400，`config.json` 与登记表都不改动。登记表损坏或 Agent 被移除后，带绑定的保存一律被拒；修好登记表或先把角色改为「不绑定」才能继续保存。
- **授权指纹**：`accessGrantFingerprint` 的输入包含整个角色（含 `agentId`），改绑或解除绑定都会让该角色人员的原有授权失效。登记表每次被重新读取都会开启新一代，所有 ACP Agent 的会话随之换代。
- **黑名单仍然优先**（§11、§14）：被拉黑的人员即使指派了绑定 ACP 的角色，也拿不到角色与授权；保存时一并撤销他的角色指派、收件人引用与后台账号绑定，解黑后只回到游客。

管理接口 `GET`、`PUT /api/admin/access-policy` 在 §12 列出的字段之外增加两个字段：

| 字段 | 含义 |
|---|---|
| `agents` | 登记表的公开快照：`{ id, name }` 数组，按 ID 排序。不含启动命令、参数、工作目录与环境变量 |
| `agentRegistryStatus` | 登记表状态：`ready` 可用，`missing` 文件不存在，`invalid` 文件无法解析 |

登记表与策略的版本号（`revision`）相互独立：机主改了登记表，下一次读取即反映，`revision` 不变。

PUT 因绑定被拒时的 `errors`：

| 情形 | 提示 |
|---|---|
| 绑定了未登记的 Agent | 角色 X 绑定了未登记的 ACP Agent Y |
| 登记表无法解析 | 本机 ACP 登记配置无效，无法校验角色 X 的绑定 |
| 同一个 Agent 绑定到两个角色 | ACP Agent Y 已由角色 X 绑定，不能同时绑定角色 Z |
| 内置角色，或能力不满足绑定条件 | 角色 X 绑定本地 ACP 时必须是自定义角色，启用 Agent 并关闭定时、工作区和工具 |
| `agentId` 不符合 ID 语法，或角色里有其他字段 | 角色 X 配置或能力无效 |

## 21. 边界

- 启动参数只存在于机主维护的登记表；管理后台只读写 Agent 的 ID。
- 机器人不经过 shell，按登记表原样启动 Agent，参数逐个传入。启动器是否受限由机主保证；传输层不降低 Agent 进程的操作系统权限。
- 机器人不声明文件与终端能力，Agent 经协议发来的权限请求一律得到 `cancelled`，其余请求得到 method not found。这只是协议层的不代办，不是沙箱：Agent 进程与机器人使用同一个操作系统账号，能自行读写文件和执行命令。
- Agent 的环境变量就是登记表里的 `env`，不并入机器人进程的环境变量。

## 22. 验收口径（离线）

只用临时目录与合成数据，不启动真实 Agent，不连接网关或现网服务：

- `apps/smbot/tests/acp-registry.test.ts`：登记文件的格式与上限、三种状态、公开快照只含 ID 与名称、替换即换代、入库示例可被真实规则读取。
- `apps/smbot/tests/acp-access-policy.test.ts`：绑定条件、绑定唯一性、角色不能夹带启动参数、黑名单优先、保存时对照登记表、schema 与运行时规则一致。
- `apps/smbot/tests/acp-admin-interface.test.ts`：管理接口的公开快照、登记表与策略相互独立、保存校验与审计、经接口拉黑、通用配置接口碰不到登记表。

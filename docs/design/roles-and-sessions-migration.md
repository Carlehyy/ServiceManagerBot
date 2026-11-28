# 岗位与权限落地（步骤 1-2）：一人一角色 + 按来源分会话原路回复 —— 迁移与设计说明

- 日期：2026-11-29
- 依据：《服务经理Bot 岗位与权限说明书》v0.2（§2 角色模型、§3 三种角色、§5 平台配置、§9 步骤 1-2）
- 范围：本轮只落「角色认定与入口门禁」与「会话/回复按来源区分」；Pi 按角色策略、团队工作区、管理后台 UI、准入单分析入口由后续任务实现。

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
| `group_whitelist` / `group_ids`（legacy） | 群白名单 | **原样保留**：空=拒所有群（fail-closed），仍是第一道闸 |
| `dm_blacklist` / `group_member_blacklist` / `group_blacklist` | 黑名单拒绝 | **原样保留**：= 拒绝唤醒（连 FAQ 也不响应）。目标模型中黑名单无对应物，去向待管理员归类确认，未删除未放宽 |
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

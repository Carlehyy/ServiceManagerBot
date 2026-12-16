# 服务经理Bot 运行手册（ACP-only 升级工作副本）

作者：胡溢洋 / h00914276

本手册覆盖开发自测、现网切换准备和 Python 回退。**切换与发布本轮不执行**，只把步骤写清楚。

> 本版对应分支 `tmp/acp-module-upgrade-20261211` 的 ACP-only 升级：本机 ACP 成为唯一 Agent 后端，旧 TS Pi/模型配置、定时任务、消息监听、旧 FAQ 工作台与自动修复下线；即时 `/推送`、角色派发 MCP 与独立消息推送面保留，原后台「手动派发」入口已随角色界面下线。升级未切换现网（`3111` 仍连真实 WeLink 网关，维护窗口未获批不动）。上一稳定候选是 1.0.0-rc.3。

## 隔离自测

在独立工作树根目录运行：

```powershell
npm ci
npm run typecheck
npm test
npm run build
npx tsx apps/smbot/tests/fixtures/acp-preview.ts
```

夹具在新的临时目录播种合成账号、权限策略、历史 Pi 会话与一条本地假 ACP 问答。它在空闲回环端口启动后台，使用 Outbox 记录出站消息。按终端提示使用合成账号实登。设置 `ACP_PREVIEW_POLICY_READ_FAILURES=2` 可验证策略加载失败后的手动重试。用 Ctrl+C 关闭自测实例。正式入口固定为 `http://127.0.0.1:3111`。

`POST /send` 与 `POST /review` 返回 `410`。即时派发用授权的聊天命令或角色派发 MCP 验证，也可使用独立「消息推送」面。定时和监听的旧数据文件留作回退。

给指定人发消息的角色派发 MCP `send_message`，其范围、令牌与排查见 [mcp-messaging.md](./mcp-messaging.md)；原后台「手动派发」卡片已随角色界面下线。MCP 令牌文件 `eabot_config/smbot_mcp_tokens.json`（只存哈希）按凭据对待，已 gitignore，不入库。

独立「消息推送」面（后台 `/push` 页与推送专用 MCP `/mcp/message-push`）见 [message-push.md](./message-push.md)：走在线员工目录与推送密钥，是另一条能力线，不改变角色派发口径。其密钥文件 `eabot_config/smbot_push_mcp_keys.json`（只存哈希）与目录 Cookie 文件 `eabot_config/smbot_w3_cookie.txt`（由后台「登录员工目录」自助获取的个人登录 Cookie，数小时过期）同为 gitignored 运行态，按凭据/敏感数据对待，不入库；`/mcp/message-push` 只在 UI 监听绑定回环地址时注册，现网非回环绑定下不存在属预期。

## 权限治理模式（access_policy v1）迁移与验收（只写步骤，本轮不切换）

本节对应分支 `tmp/smbot-welink-permission-review` 起步的治理模式，并随 ACP-only 升级更新（设计细节见 `docs/design/roles-and-sessions-migration.md` §10-§19）。治理模式下角色认定只有一个事实来源：`eabot_config/config.json` 的 `access_policy` 键（gitignored 运行态，不入库；共享 `config.schema.json` 的 `access_policy` 已同步现行瘦结构，历史 Python 键保留供回退）。**本任务不执行切换、不碰真网关/现网配置/邮件，不提交不推送**；以下是切换前的准备与验收步骤。

### 开发自测的替代口径（治理模式）

- 治理模式下 `POST /send` **一律 410（含开发端口 4181）**：`python scripts/smbot_send.py` 不再是外发验证手段。外发验证改用：聊天入口 `/推送 <工号> <内容>` + `/确认推送`（需该工号角色开通 immediate 推送）、角色派发 MCP `send_message`，或独立「消息推送」页 `/push`；原后台「手动派发」入口已下线。
- 使用上文的隔离夹具验证问答。实际部署时，`access_policy` 缺失或无效会使机器人入口静默。切换前先在隔离环境核对待迁入人员与角色绑定。
- 旧 e2e 对拍测试经 `legacyTestMode` 显式退回旧轨，不受治理逻辑影响。

### 迁移步骤（合成预览优先，旧名单绝不自我授权）

1. **备份先行**：切换前备份 `eabot_config/`（含 `config.json`、`acp-agents.json`）与 `data/`（含 sessions SQLite 库、`tasks_user.json`、`watchers.json`）。恢复必须**整文件恢复备份**，不要只删 `config.json` 里的 `access_policy` 键——删除后仍是治理严格轨的「策略缺失=全员静默」，不等于回退。
2. 登录后台后，通过 `GET /api/admin/access-policy` 的 `migration` 字段查看合成预览：旧名单（`admins`/`team_members`/`dm_whitelist`/`schedule_allowed`/`watcher_allowed`/`mr_progress_allowed`/`mr_review_trigger_accounts`/`admin_acct`/各群 `group_member_whitelist`）合成的人员×来源清单、黑名单建议（`dm_blacklist` 与各群 `group_member_blacklist` 的并集）、群白/黑名单汇总。**预览只作建议，不自动入白名单**；迁入的人员一律落游客（建议 admin 仅展示参考）。旧群内黑名单在严格轨不再生效：其中仍需拒收的人，由管理员在消息路由里拉黑（全局生效，含私聊）。界面已不再提供「旧名单迁移预览」卡片，核对预览数据直接调该 GET 接口。
3. **首存**：先保存人员白名单（`people`，一人一角色；建议角色默认游客，仅 `admins`/`admin_acct` 来源建议管理员）。两个内置角色 `guest`/`admin` 必须保留，`guest` 保持零能力。**空名单=未列名的人只得到「未入白名单」固定提示，不等于全员服务**——切流前至少把必须服务的人列名。
4. 新增人员或从黑名单移回白名单时，先在「消息路由」保存为游客；角色分配由机主直接调 `PUT /api/admin/access-policy` 或修改配置完成，界面不再提供角色成员维护。拉黑或移除人员会清除角色指派、推送收件人引用与后台账号绑定，重新加入不会恢复这些授权。角色的能力与推送使用 `capabilities={agent, behaviorPrompt}` 与 `push={scope, recipients, immediate}`（推送范围 reply_only/self/selected，收件人必须在已保存白名单内；主动推送只剩**即时**一种授权，`scheduled` 已随定时任务一并清退）。旧字段（`push.scheduled`、`capabilities.schedule/tools/workspace`）**读取兼容、保存时自动清理**，类型不符的旧值仍按无效处理。**没有人员白名单时保存带收件范围的角色会被拒**（先名单、后范围）。
5. **绑定后台账号**（`adminBindings`：后台账号稳定 ID → 白名单内工号；由机主经 `PUT /api/admin/access-policy` 维护，界面不再提供绑定卡片）。对外派发、MCP 代发都以该绑定为准；Bearer token（无登录会话）不能派发。
6. 每次保存携带 `GET` 返回的 `revision`；他人改过会 409（旧表单整体拒绝），刷新重填后再存。
7. **定时/监听不迁移**：定时任务与消息监听已整体下线，存量 `tasks_user.json`/`watchers.json` 不再执行、不再推送（`/定时`、`/监听` 命令回固定下线文案），TS 侧也没有重登记入口。这些文件保持原样即可，回退 Python 后按旧语义继续跑；**不要**为「迁移」手工改写它们。
8. 旧人员名单留作迁移和 Python 回退。人员通过消息路由页保存，角色和账号绑定由机主经 `PUT /api/admin/access-policy` 或修改配置维护，旧 `/api/admin/roles` 返回 `410`。群白/黑名单与群内成员名单键已退役：通用配置接口写入返回 400，磁盘旧值只读兼容（旧轨与 Python 回退仍读），**不得清理**。`group_ids` 不再参与入站管控，只作 MR 进度摘要的目标群；原系统配置页已下线，不再有界面编辑入口，可编辑 `eabot_config/config.json` 或经通用配置接口维护；磁盘上仍启用的旧 ID 原样保留。

### 上线顺序警告

- 顺序必须是：**先在消息路由页保存人员白名单，并由机主经 `PUT /api/admin/access-policy` 或修改配置准备后台账号绑定、角色分配与 ACP 助手绑定，再切 TypeScript 进程**。新代码 + 无策略 = 机器人对全员静默（私聊也只静默不提示）；有策略但角色未绑 ACP 助手 = 已准入人员只收到固定提示。
- **群聊在协议验证器落地前整体静默是预期**：当前网关事件字段未经验证，群消息一律按「未定向 @」处理（含 @全体）。值班/验收口径按「群聊暂时不可用、私聊可用」对待，不要当作故障回滚。
- 主动推送只剩即时一种：`/推送` 与角色派发 MCP `send_message` 都按角色 `push` 授权裁定，没有定时投递；原后台「手动派发」入口已随角色界面下线。后台另有独立「消息推送」页（`/push`，经 Ctrl+K「更多页面」可达）与推送专用 MCP（`/mcp/message-push`），走员工目录与推送密钥，不按角色 `push` 授权、也不改变上述角色派发口径，见 [message-push.md](./message-push.md)。

### 离线验收清单（切换前；本文不声称已运行，实际验收结果由发布负责人在发布记录中填写）

```powershell
npm run typecheck
npm test        # 全部离线：OutboxTransport 落内存/logs/smbot-outbox.jsonl，不连网关
npm run build
```

重点核对（对应 `apps/smbot/tests/inbound-strict.test.ts`、`apps/smbot/tests/access-policy-admin.test.ts` 等用例的验收口径）：

- **无帧断言**：静默/被拒场景必须断言零帧——黑名单/群 ID 非法/群无验证 @（含 @全体）/缺 msgId/策略缺失静默（`outbox.frames` 长度为 0）、`POST /send` 410、`POST /review` 410、旧 `/api/admin/roles` 410、群目标投递零帧、`/推送` 确认时已撤权与待确认超时/取消（无主动投递帧）。
- 入站口径按 pipeline 实现：策略缺失/畸形 → 全员静默（含私聊）；策略有效但发送人未列名 → 合法私聊（或已验证群 @）回「未入白名单」固定提示一次；黑名单/群 ID 非法/群消息无可证 @（含 @全体）/缺 msgId → 一律静默零帧。群聊与私聊共用同一份工号名单，不再按群名单门禁（群聊仅保留协议性检查）。
- `/推送` 预览→确认流：未授权收件人拒绝文案不含内部细节；确认时已撤权则不发送。
- 已准入但未开通/未绑定 ACP：固定提示一次（见 `docs/architecture/local-acp.md` 4.3 节），无表情、无业务问答记录；`/定时`、`/监听`、`/autofix` 回固定下线文案，不触发任何执行。
- 保存策略：缺 revision 400、旧 revision 409、畸形 400 整体不落盘；`access_policy` 不能经 `PUT /api/admin/config` 写入；旧字段（`scheduled`/`schedule`/`tools`/`workspace`）读取兼容、保存后落盘为清理后的 canonical 形态。
- 本机 ACP 登记与绑定：`npx vitest run apps/smbot/tests/acp-registry.test.ts apps/smbot/tests/acp-access-policy.test.ts apps/smbot/tests/acp-admin-interface.test.ts apps/smbot/tests/acp-router.test.ts apps/smbot/tests/acp-orchestrator.test.ts`。只用临时目录与合成数据，不启动真实 Agent；覆盖登记文件的格式与上限、绑定条件与唯一性（内置管理员与自定义角色可绑、游客不可）、黑名单优先、保存时仅新增/改绑对照登记表、管理接口只公开 Agent 的 ID 与名称、通用配置接口碰不到登记表。
- MCP 消息通道：`npx vitest run apps/smbot/tests/mcp.test.ts`（令牌、限流、授权链与审计，不连网关）。
- 消息推送面：`npx vitest run apps/smbot/tests/admin-message-push.test.ts apps/smbot/tests/mcp-message-push.test.ts`（Web 发送/密钥管理与推送 MCP 全链路，合成目录与合成账号，不连网关）。
- 重启后：SQLite 审批元数据（`approved_sessions`/`inbound_sources`）保留；ACP 会话不跨进程续用（重启、登记表换代或改绑后旧会话失效，首轮回复变冷是预期），改策略后按授权指纹失效重建。

### 备份与回滚（尊重边界）

- `access_policy` 属运行态：不提交、不推送、不导出到工单/截图里。
- **复原只有「备份 + 旧代码 + 旧配置」这一条路**：治理行为没有就地关闭的开关——回退治理前的行为 = 停掉治理版进程 + 整文件恢复 `eabot_config/config.json` 切换前备份 + 跑治理前的旧代码（治理前 TypeScript 或 Python 回退）。只删 `config.json` 里的 `access_policy` 键不是回退（删键后仍是「策略缺失=全员静默」）；SQLite 库恢复同理整文件恢复（治理新增两张独立表，不动 `session_map`，Python 不读它们，无需清理）。
- `tasks_user.json` 新增 `origin`/`webOperatorId`/`recipients` 字段：回退 Python 后被忽略、不报错（Python 仍按 `receiver` 发）；治理前备份是回滚基准。

### 本机 ACP Agent 登记（机主操作；切换前核对）

内置管理员与自定义角色可以使用本机已登记的 ACP Agent（游客不可）。ACP 是唯一 Agent 后端，需答疑的角色都要显式分配一个助手。登记与绑定是两件事，格式和规则见 `docs/architecture/local-acp.md`。

- **登记表独立于策略**：`eabot_config/acp-agents.json` 由机主直接编辑，写明每个 Agent 的启动命令、参数、工作目录和环境变量。它不是 `config.json` 的配置项，管理后台只拿到 Agent 的 ID 与名称，不读写启动参数。
- **绑定由机主维护**：角色分配与助手绑定界面已下线，由机主直接调 `PUT /api/admin/access-policy` 或修改配置完成（一助手一角色）；绑定的角色必须显式开启 Agent 能力，解除绑定等于停用该角色的智能问答。未绑定的已准入角色只收到固定提示，没有默认后端。
- **顺序**：先登记，再由机主绑定。保存策略时只校验**新增/改绑**的绑定（未登记会被拒）；既有绑定原样保存不依赖登记表。下线 Agent 时顺序相反：先由机主在权限策略里解除绑定，再从登记表删除。
- **登记表损坏时**：绑定该 Agent 的角色人员收到固定回复；原样保留的绑定仍可保存（可借机解绑修复），新增/改绑被拒。
- **备份**：`acp-agents.json` 的环境变量里通常有 Agent 自己的密钥，按凭据文件对待。备份 `eabot_config/` 时一并备份，备份件同样不入库、不外发。
- **停用与回滚**：由机主经 `PUT /api/admin/access-policy` 或修改配置解除所有角色的助手绑定，即停用本机 ACP，各角色智能问答随之停用（固定提示）。Python 回退版不读 `acp-agents.json`，回退后不会启动任何已登记的 Agent；回退 Python 仍按上文「备份与回滚」整文件恢复切换前的 `config.json` 并使用旧代码。
- **修改绑定的注意事项**：机主可经 `PUT /api/admin/access-policy` 或直接修改配置维护。绑定不合规会让整份策略按无效处理，所有人员都得不到服务；专用接口保存会校验，直接修改配置没有这层保护。

### Python 回退边界（不等价；本轮不切换）

- Python 版**没有** `access_policy` 概念：回退即回到旧名单语义（旧白名单 fail-open、管理员单账号旁路），治理能力（一人一角色、推送授权、ACP 助手绑定、无帧默认拒）全部失效，定时/监听等已下线能力也会随 Python 回退一并恢复旧形态。因此迁移期间旧名单键必须保留，不得清理。
- 回退操作沿用下文「Python 回退」一节；如 TypeScript 期间改过共享文件（FAQ/`watchers.json`/`tasks_user.json`），以切换前备份为准回滚。

## 现网切换（等维护窗口；本文不声称已执行）

**当前 `3111` 上运行的是升级前的 TypeScript 实例，且已连接真实 WeLink 网关**：切换必须等约定的维护窗口，本轮只写清步骤，不执行、不预先占用生产端口。

前提：候选版本离线验收通过、维护窗口已约定、回滚路径（见上文「备份与回滚」）已核实。

建议步骤：

1. **核对现有入口**：确认 `3111` 的监听进程、运行目录与实际返回的前后端版本；确认它与 4081/4082 的共用关系、以及它连接的 4080 WeLink 网关（WeLinkBot.exe 仍在 4080 登录）。切换瞬间同一网关账号只允许一个连接实例，不要另起第二份去抢。
2. **留档回滚材料**：把现运行的前后端产物（`dist/`）与启动配置、环境变量快照留档；再次 `npm test`、`npm run build`，确认候选产物版本。
3. 同一维护窗口内**原地替换目标进程**：停掉现有 TS 进程释放 4081/4082/3111，用候选版本以相同生产参数拉起（**必须**同时带上这些环境变量）：

   - `SMBOT_ALLOW_PROD_PORTS=1`（否则进程会拒绝监听 4081/4082、拒绝连 4080）
   - `SMBOT_CALLBACK_PORT=4081`
   - `SMBOT_ADMIN_PORT=4082`
   - `SMBOT_UI_PORT=3111`（管理后台；不要去抢 4080，也不要改 3100 采集器）
   - `SMBOT_CONNECT_GATEWAY=1`
   - `SMBOT_WS_URL=ws://127.0.0.1:4080`
   - `SMBOT_DATA_MODE=shared`
   - 定时任务已下线：没有调度器开关（`SMBOT_SCHEDULER` 不再使用），`data/tasks.json`、`data/tasks_user.json` 与调度状态/执行记录文件留在原地不再读写（供回退与留档），切换前一并备份。
   - Agent 只走 ACP：切换前先登记助手（后台「助手管理」按预设登记，或机主维护私有登记），再由机主经 `PUT /api/admin/access-policy` 或修改配置为需答疑的角色分配并绑定助手（见上文「本机 ACP Agent 登记」）。旧 `agent_backend` 取值（auto/pi/sdk/print/http/codeagent）不再启用任何后端，仅 `none` 与 `SMBOT_AGENT_ENABLED=0` 可整体停用；Pi 后端与「模型配置」页已下线（`/models` 跳转到 `/assistants`）。

4. PM2 沿用现网应用名与启动方式（见 `ecosystem.smbot.config.cjs` 的思路，**生产端口不要写进开发默认配置**）。不要用开发默认值 4181 去接现网网关。
5. **窗口内验收**（结果记入发布记录，由发布负责人填写，本文不代填）：4080 仍是 WeLinkBot；4081/4082/3111 是新进程、实际资源版本为候选版本；日志出现网关认证成功；用已授权工号私聊验证可收到回复、后台登录后关键页面与授权接口可用。确认 `/map` 为默认首页，旧链接按重定向表可达，`/users#users-people` 的人员名单深链验收口径不变。**群里 @ 机器人没有反应是预期**——协议验证器落地前群聊整体静默（见上文「上线顺序警告」），不要当作切换失败，也不要声称真机群聊已验证。
6. 数据：

   - 切换前备份 `data/` 与 `eabot_config/`。`tasks.json`、`tasks_user.json`、`watchers.json` 与调度状态/执行记录（`smbot_scheduler_state.json`、`scheduler_runs.jsonl`）TS 升级后不再读写，留在原地供回退。
   - 会话状态文件名是 `data/smbot_state.json`（不会覆盖 Python 的 `data/state.json`）。
   - 管理令牌仍可用 `smbot_admin.token`；不要和 Python 的 `admin_api.token` 混写。

7. CodeHub 写操作默认关闭（`SMBOT_CODEHUB_WRITE`）。治理轨下 MR 自动触发/中断续跑/进度聚合整体关闭，该开关当前无对外效果；确认保护链无误后再考虑。
8. 中断检视的自动续跑：治理轨下整体关闭（`index.ts` 不再采集续跑队列，`SMBOT_RESUME` 不再恢复对外续跑）；旧口径仅保留在测试助手显式 `legacyTestMode` 的旧轨里，不作为上线项。
9. 窗口内验收失败或需回退时：停掉候选进程，按「备份与回滚」整文件恢复并跑留档的旧版产物；若要退到 Python 回退版，见下节。

## Python 回退（更深的回退档位）

若需退到 Python 回退版（先按上文「备份与回滚」恢复治理前的 `config.json`——Python 读取带 `access_policy` 的配置会在加载时失败）：

1. 停止 Node 进程（PM2 名 `smbot` 或手动启动的 `dist/smbot/index.js`），释放 4081/4082/3111。
2. 确认 WeLinkBot.exe 仍在 4080。
3. 用原来的 `ecosystem.config.js` 启动 `weitsmbot`（`python earobot.py`）。
4. 确认 4081/4082 恢复监听，群里 @ 机器人可回复（Python 旧轨语义：按旧名单放行，定时/监听/自动修复随回退恢复旧形态，**非权限等价**，见下节边界）。
5. Python 读的是原 `data/state.json` 与 `data/scheduler_state.json`。若 TypeScript 期间改过共享的 `FAQ.md` / `watchers.json` / `tasks_user.json`，以切换前备份为准回滚这些文件。

不要删除 `earobot.py`、`eabot/`、`requirements.txt` 或 Python 测试。

## 发布

- 当前 `origin`：`https://codehub-dg-g.huawei.com/h00914276/ServiceManagerBot.git`
- 推送目标：`origin` 的 `develop`（该分支已存在，按快进推送；不要另建分支，也不要 `--force` 覆盖）
- 禁止推送 `old-origin`：`https://codehub-dg-g.huawei.com/l30026134/WeITSMbot.git`（旧仓）
- 不要提交密钥、token、活配置、`node_modules`、日志、隔离预览配置或过程截图。
- `data/FAQ_review.json` 已从版本库移除，并由 `.gitignore` 忽略，不要再入库。
- `data/duty.json`、`data/tasks.json` 仍在版本库中；日常运行改动属运行态，不要混进功能提交。
- 本节只说明目标与禁令，不表示已经推送。

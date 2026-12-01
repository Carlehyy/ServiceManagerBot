# 服务经理Bot 运行手册（1.0.0-rc.3）

作者：胡溢洋 / h00914276

本手册覆盖开发自测、现网切换准备和 Python 回退。**切换与发布本轮不执行**，只把步骤写清楚。

## 开发自测（默认）

在仓库根目录：

```powershell
npm install
npm test
npm run typecheck
npm run build
npm start
```

默认监听：

- 后台 UI：http://127.0.0.1:3111/
- 管理 API：http://127.0.0.1:4182/api/admin/health
- 回调端口：http://127.0.0.1:4181/（端口仍监听，但 `POST /send`、`POST /review` **一律 410**——生产装配传 `disabled: true`，无身份的主动发送/注入通道已默认停用）

必要约束：

- 不要设置 `SMBOT_CONNECT_GATEWAY=1`。
- 不要占用 4080/4081/4082。
- 不要 `pm2 start ecosystem.smbot.config.cjs` 去替代现网；开发可直接 `npm start` / `node dist/smbot/index.js`。
- `SMBOT_DATA_MODE` 默认 `isolated`，数据写 `data/smbot-dev/`。
- 调度器默认关闭。隔离模式不加载系统 `data/tasks.json`（仅 `SMBOT_DATA_MODE=shared` + `SMBOT_SCHEDULER=1` 时加载并执行）。
- `python scripts/smbot_send.py <账号> <消息>` 只打到 4181（`SMBOT_CALLBACK_PORT=4081` 会被拒绝），且当前装配下 `/send` 返回 410——**它不再是外发自测手段**（替代口径见下文「权限治理模式」一节）。

登录后台使用 `eabot_config/smbot_admin.token`，不要改写现网 `admin_api.token` 或 `eabot_config/config.json` 里的生产名单（保存会使仍在运行的 Python 热加载）。

## 权限治理模式（access_policy v1）迁移与验收（只写步骤，本轮不切换）

本节对应分支 `tmp/smbot-welink-permission-review`（设计细节见 `docs/design/roles-and-sessions-migration.md` §10-§19）。治理模式下角色认定只有一个事实来源：`eabot_config/config.json` 的 `access_policy` 键（gitignored 运行态，不入库；schema 登记在 `eabot_config/config.schema.json`）。**本任务不执行切换、不碰真网关/现网配置/邮件/现网调度器，不提交不推送**；以下是切换前的准备与验收步骤。

### 开发自测的替代口径（治理模式）

- 治理模式下 `POST /send` **一律 410（含开发端口 4181）**：`python scripts/smbot_send.py` 不再是外发验证手段。外发验证改用：聊天入口 `/推送 <工号> <内容>` + `/确认推送`（需该工号角色开通 immediate 推送），或后台「对外派发」（需后台账号绑定工号）。
- 开发自测仍可用 `npm start`（隔离模式、不连网关）；未保存 `access_policy` 时机器人对全员静默是**预期**（策略缺失 fail-closed），先在后台「用户配置」保存一份策略再测对话。
- 旧 e2e 对拍测试经 `legacyTestMode` 显式退回旧轨，不受治理逻辑影响。

### 迁移步骤（合成预览优先，旧名单绝不自我授权）

1. **备份先行**：切换前备份 `eabot_config/`（含 `config.json`）与 `data/`（含 sessions SQLite 库、`tasks_user.json`、`watchers.json`、调度状态）。恢复必须**整文件恢复备份**，不要只删 `config.json` 里的 `access_policy` 键——删除后仍是治理严格轨的「策略缺失=全员静默」，不等于回退。
2. 登录后台「用户配置 → 角色、派发与审计」（`GET /api/admin/access-policy`）查看 `migration` 合成预览：旧名单（`admins`/`team_members`/`dm_whitelist`/`schedule_allowed`/`watcher_allowed`/`mr_progress_allowed`/`mr_review_trigger_accounts`/`admin_acct`/各群 `group_member_whitelist`）合成的人员×来源清单、旧黑名单、群白/黑名单汇总，以及**存量任务清单**（用户任务表里启用但按当前策略 `gateTask` 未放行的任务，逐条附暂停原因——**不按 owner_id 或 action 字段判定**）。**预览只作建议，不自动入白名单**；「旧名单迁移预览」卡里勾选迁入的人员一律落游客（建议 admin 仅展示参考）。
3. **首存**：先保存人员白名单（`people`，一人一角色；建议角色默认游客，仅 `admins`/`admin_acct` 来源建议管理员）。两个内置角色 `guest`/`admin` 必须保留，`guest` 保持零能力。**空名单=未列名的人只得到「未入白名单」固定提示，不等于全员服务**——切流前至少把必须服务的人列名。
4. 再配置角色的推送范围与能力：推送范围（reply_only/self/selected，收件人必须在已保存白名单内；`immediate`/`scheduled` **两类授权默认关闭**，须逐角色显式开启）、工具与工作区（写类工具仅工作区=write；bash 永不）。**没有人员白名单时保存带收件范围的角色会被拒**（先名单、后范围）。
5. **绑定后台账号**（`adminBindings`：后台账号稳定 ID → 白名单内工号）。后续建定时任务、对外派发都以该绑定为准；Bearer token（无登录会话）不能建任务。
6. 每次保存携带 `GET` 返回的 `revision`；他人改过会 409（旧表单整体拒绝），刷新重填后再存。
7. **旧任务重登记**：无 `origin` 标记的旧任务（预览里的「存量任务清单」）在新策略下默认暂停（`skipped_owner`，执行记录可查）。**不要手工编辑 `tasks_user.json` 的 `origin`/`created_by`/`webOperatorId` 字段**：由具备 schedule（agent 动作另需 agent）能力的工号经聊天入口、或后台绑定会话重新创建。仅 `faq_merge` 等受控内置无通知动作无标记也可继续执行。
   - **共享系统任务表（`data/tasks.json`）同样不能凭表行身份运行**：治理态下系统表来源的任务一律不采信行内身份字段（`origin`/`created_by`/`creator_role`/`webOperatorId`），仅 `faq_merge` 等受控内置无通知动作可执行；后台编辑系统任务表时携带身份字段会被逐字段 400 拒收。
   - **后台「定时任务」编辑边界**：执行内容（指令/频率/收件人/超时/重试/重新启用）仅任务可信所有者本人可改（后台创建的任务还须同一后台账号），且该工号当前保留 schedule+agent 双能力；其他有效绑定账号只能暂停/删除。
8. 旧名单键一律不要再改（治理模式下 `PUT /api/admin/config` 已拒收 `access_policy` 与受治理键，`GET` 也不再返回它们；旧 `/api/admin/roles` 410）；但**也不要删除**——回退 Python 时仍靠它们兜底（见下）。

### 上线顺序警告

- 顺序必须是：**先在后台保存好 `access_policy`（至少人员白名单+后台账号绑定），再切 TypeScript 进程**。新代码 + 无策略 = 机器人对全员静默（私聊也只静默不提示）。
- **群聊在协议验证器落地前整体静默是预期**：当前网关事件字段未经验证，群消息一律按「未定向 @」处理（含 @全体）。值班/验收口径按「群聊暂时不可用、私聊可用」对待，不要当作故障回滚。
- 定时结果不再投递到群；需要通知的任务在创建时从**已保存白名单**勾选收件人（后台只出候选，无自由输入；聊天入口用「收件人：」行，创建预览会逐人给出可投递/不可投递原因）。

### 离线验收清单（切换前；本文不声称已运行）

```powershell
npm run typecheck
npm test        # 全部离线：OutboxTransport 落内存/logs/smbot-outbox.jsonl，不连网关
npm run build
```

重点核对（对应 `apps/smbot/tests/pi-access-policy.test.ts` 等用例的验收口径）：

- **无帧断言**：静默/被拒场景必须断言零帧——黑名单/群门禁未过/群无验证 @/策略缺失静默（`outbox.frames` 长度为 0）、`POST /send` 410、`POST /review` 410、旧 `/api/admin/roles` 410、撤权后定时暂停（无投递帧）、群目标投递零帧、`/推送` 确认时已撤权与待确认超时/取消（无主动投递帧）。
- 策略缺失/畸形时私聊静默、合法私聊回「未入白名单」固定提示一次。
- `/推送` 预览→确认流：未授权收件人拒绝文案不含内部细节；确认时已撤权则不发送。
- 保存策略：缺 revision 400、旧 revision 409、畸形 400 整体不落盘；`access_policy` 不能经 `PUT /api/admin/config` 写入。
- 重启后：SQLite 审批元数据（`approved_sessions`/`inbound_sources`）保留，Pi 会话保守重建（首轮回复变冷是预期）；改策略后旧 Pi 会话按指纹失效重建。

### 备份与回滚（尊重边界）

- `access_policy` 属运行态：不提交、不推送、不导出到工单/截图里。
- **复原只有「备份 + 旧代码 + 旧配置」这一条路**：治理行为没有就地关闭的开关——回退治理前的行为 = 停掉治理版进程 + 整文件恢复 `eabot_config/config.json` 切换前备份 + 跑治理前的旧代码（治理前 TypeScript 或 Python 回退）。只删 `config.json` 里的 `access_policy` 键不是回退（删键后仍是「策略缺失=全员静默」）；SQLite 库恢复同理整文件恢复（治理新增两张独立表，不动 `session_map`，Python 不读它们，无需清理）。
- `tasks_user.json` 新增 `origin`/`webOperatorId`/`recipients` 字段：回退 Python 后被忽略、不报错（Python 仍按 `receiver` 发）；治理前备份是回滚基准。

### Python 回退边界（不等价；本轮不切换）

- Python 版**没有** `access_policy` 概念：回退即回到旧名单语义（旧白名单 fail-open、管理员单账号旁路），治理能力（一人一角色、推送授权、可信任务来源、无帧默认拒）全部失效。因此迁移期间旧名单键必须保留，不得清理。
- 回退操作沿用下文「Python 回退」一节；如 TypeScript 期间改过共享文件（FAQ/`watchers.json`/`tasks_user.json`），以切换前备份为准回滚。

## 现网切换（下一步才做，本轮不做）

前提：本候选自测通过、WeLinkBot.exe 已在 4080 登录、Python `weitsmbot` 已主动停止（切换瞬间只允许一个客户端连同一 appid）。

建议步骤：

1. 再次 `npm test`、`npm run build`，确认构建产物是候选版本。
2. 停止 Python 现网进程（PM2 名 `weitsmbot`，入口 `python earobot.py`）。不要删代码树。
3. 用 TypeScript 进程接管生产端口（**必须**同时带上这些环境变量）：

   - `SMBOT_ALLOW_PROD_PORTS=1`（否则进程会拒绝监听 4081/4082、拒绝连 4080）
   - `SMBOT_CALLBACK_PORT=4081`
   - `SMBOT_ADMIN_PORT=4082`
   - `SMBOT_UI_PORT=3111`（管理后台；不要去抢 4080，也不要改 3100 采集器）
   - `SMBOT_CONNECT_GATEWAY=1`
   - `SMBOT_WS_URL=ws://127.0.0.1:4080`
   - `SMBOT_DATA_MODE=shared`
   - `SMBOT_SCHEDULER=1`（若需要午夜 FAQ 合并等系统任务；**共享模式下才会加载执行系统 `data/tasks.json`**，隔离模式只跑隔离 `tasks_user.json`）
   - 定时任务在后台「定时任务」页管理：治理模式下创建需登录会话绑定工号，且该工号具备 schedule+agent 双能力（Bearer 令牌不能建）；执行内容（指令/频率/收件人/超时/重试/重新启用）仅任务可信所有者本人可改（后台创建的任务还须同一后台账号），其他有效绑定账号只能暂停/删除；收件人从已保存白名单候选勾选（结构化多选优先，兼容任务内容「收件人：工号[,工号]」行）→ 执行成功后逐个私聊（仅 person 账号、最多 50 个、自动去重），无收件人只执行不通知。共享系统 `data/tasks.json` 来源的任务不采信行内身份，仅 `faq_merge` 等受控内置无通知动作可执行。每次执行记录写入 `scheduler_runs.jsonl`（shared 在 `data/`，isolated 在 `data/smbot-dev/`），看板接口 `GET /api/admin/schedule/runs`。详见 `docs/design/scheduled-tasks-v2.md`
   - Agent 默认走 Pi（`agent_backend` 为 sdk/print/pi/未配置都映射到 Pi）：先在后台「模型配置」保存 provider 与默认模型，并保证 `node_modules/pi-permission-system` 已安装。**治理模式下后端只允许 Pi/none**：显式 `SMBOT_AGENT_BACKEND=codeagent` 或 `http` 会被拒绝（禁止无闸回退），CodeAgent 不再是可选后端。详见 `docs/architecture/pi-backend.md`

4. PM2 建议用独立应用名 `smbot`（见 `ecosystem.smbot.config.cjs` 的思路，**生产端口不要写进开发默认配置**）。不要用开发默认值 4181 去接现网网关。
5. 确认：4080 仍是 WeLinkBot；4081/4082/3111 是 Node；日志出现网关认证成功；**验证用已授权工号的私聊**（保存过 `access_policy` 后私聊可收到回复）。**群里 @ 机器人没有反应是预期**——协议验证器落地前群聊整体静默（见上文「上线顺序警告」），不要当作切换失败，也不要声称真机群聊已验证。
6. 数据：

   - `watchers.json`、`tasks_user.json`、FAQ 在 `shared` 下使用现网 `data/` 文件，切换前备份 `data/` 与 `eabot_config/`。
   - 会话状态文件名是 `data/smbot_state.json`（不会覆盖 Python 的 `data/state.json`）。
   - 调度状态是 `data/smbot_scheduler_state.json`，执行记录是 `data/scheduler_runs.jsonl`（Python 回退版不写这个文件，回退前如需留档先备份）。
   - 后台只允许在 shared 模式改系统任务表 `data/tasks.json`；隔离模式返回 409 且不落盘。用户任务写入 `data/tasks_user.json`，会保留 `recipients` 字段——Python 回退版忽略该字段（仍按 `receiver` 发），不会因此报错。
   - 管理令牌仍可用 `smbot_admin.token`；不要和 Python 的 `admin_api.token` 混写。

7. CodeHub 写操作默认关闭（`SMBOT_CODEHUB_WRITE`）。治理轨下 MR 自动触发/中断续跑/进度聚合整体关闭，该开关当前无对外效果；确认保护链无误后再考虑。
8. 中断检视的自动续跑：治理轨下整体关闭（`index.ts` 不再采集续跑队列，`SMBOT_RESUME` 不再恢复对外续跑）；旧口径仅保留在测试助手显式 `legacyTestMode` 的旧轨里，不作为上线项。

## Python 回退

若 TypeScript 现网出现问题：

1. 停止 Node 进程（PM2 名 `smbot` 或手动启动的 `dist/smbot/index.js`），释放 4081/4082。
2. 确认 WeLinkBot.exe 仍在 4080。
3. 用原来的 `ecosystem.config.js` 启动 `weitsmbot`（`python earobot.py`）。
4. 确认 4081/4082 恢复监听，群里 @ 机器人可回复（Python 旧轨语义：按旧名单放行，**非权限等价**，见下节边界）。
5. Python 读的是原 `data/state.json` 与 `data/scheduler_state.json`。若切换期间 TypeScript 改过共享的 `FAQ.md` / `watchers.json` / `tasks_user.json`，以切换前备份为准回滚这些文件。

不要删除 `earobot.py`、`eabot/`、`requirements.txt` 或 Python 测试。

## 发布

- 当前 `origin`：`https://codehub-dg-g.huawei.com/h00914276/ServiceManagerBot.git`
- 推送目标：`origin` 的 `develop`（该分支已存在，按快进推送；不要另建分支，也不要 `--force` 覆盖）
- 禁止推送 `old-origin`：`https://codehub-dg-g.huawei.com/l30026134/WeITSMbot.git`（旧仓）
- 不要提交密钥、token、活配置、`node_modules`、日志、隔离预览配置或过程截图。
- `data/FAQ_review.json` 已从版本库移除，并由 `.gitignore` 忽略，不要再入库。
- `data/duty.json`、`data/tasks.json` 仍在版本库中；日常运行改动属运行态，不要混进功能提交。
- 本节只说明目标与禁令，不表示已经推送。

# 服务经理智能团队 运行手册（ACP-only 与团队助手平台改造工作副本）

作者：胡溢洋 / h00914276

本手册覆盖开发自测、迁移、现网切换准备和 Python 回退。这里记录的是操作约定，不代表候选版本已发布；现网版本和连接状态以实际核对为准。未经批准的维护窗口，不改动 `3111` 或其网关连接。实机记录仅保留 2026-12-16 指定 Windows 隔离环境的专项结果，不外推为所有环境。后续执行人必须把实际命令、时间和结果另记入发布记录。

> 本期在 ACP-only 基础上改造团队账号和助手管理：助手仅经 SSH 在 Windows / Linux 主机运行，只保留 ZCode、CodeAgent 3.x、DeepSeek 三种白名单。Windows 检测与启动规划使用一次性 PowerShell，实际 ACP 由 cmd 直接拉起原生入口，PowerShell 不驻留 stdio。本机、WSL、其他预设与旧私有启动器须通过专用迁移退役。旧 TS Pi/模型配置、定时任务、消息监听、旧 FAQ 工作台与自动修复保持下线；即时 `/推送`、角色派发 MCP 与独立消息推送面保留。每助手 WeLink AK/SK 只做加密登记，本期不接新的 WeLink 收发。上一稳定候选是 1.0.0-rc.3。

## 隔离自测

在独立工作树根目录运行：

```powershell
npm ci
npm run typecheck
npm test
npm run build
npx tsx apps/smbot/tests/fixtures/acp-preview.ts
```

夹具在新的临时目录播种合成账号、权限策略、历史 Pi 会话与一条本地假 ACP 问答。它在空闲回环端口启动后台，使用 Outbox 记录出站消息。按终端提示使用合成账号实登。设置 `ACP_PREVIEW_POLICY_READ_FAILURES=2` 可验证策略加载失败后的手动重试。用 Ctrl+C 关闭自测实例。正式入口固定为 `http://127.0.0.1:3111`（现网以 `SMBOT_HOST=0.0.0.0` 绑定，本机回环地址与内网地址 `http://<本机内网 IP>:3111/` 同时可用）。意见反馈功能可用同一批合成账号验证：平台用户从账户菜单「意见反馈」提交带截图的反馈、查看/删除历史；管理员在「用户反馈」查看全量列表并标记处理状态。反馈数据写入夹具的临时运行目录，不触碰现网数据。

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

1. **备份先行**：切换前备份整个 `eabot_config/`（含 `config.json`、旧 `acp-agents.json`、`acp-workspace.json`、团队账号文件、`acp-ssh/`、`acp-secrets.json` 与 `acp-secrets.key`）及 `data/`（含 sessions SQLite 库、`tasks_user.json`、`watchers.json`、`smbot_feedback.json` 与 `feedback-images/` 截图目录）。WeLink 密文与当时使用的主密钥来源必须配套，SSH 私钥和主密钥按凭据保护。恢复必须**整文件恢复备份**，不要只删 `config.json` 里的 `access_policy` 键——删除后仍是治理严格轨的「策略缺失=全员静默」，不等于回退。
2. 登录后台后，通过 `GET /api/admin/access-policy` 的 `migration` 字段查看合成预览：旧名单（`admins`/`team_members`/`dm_whitelist`/`schedule_allowed`/`watcher_allowed`/`mr_progress_allowed`/`mr_review_trigger_accounts`/`admin_acct`/各群 `group_member_whitelist`）合成的人员×来源清单、黑名单建议（`dm_blacklist` 与各群 `group_member_blacklist` 的并集）、群白/黑名单汇总。**预览只作建议，不自动入白名单**；迁入的人员一律落游客（建议 admin 仅展示参考）。旧群内黑名单在严格轨不再生效：其中仍需拒收的人，由管理员在消息路由里拉黑（全局生效，含私聊）。界面已不再提供「旧名单迁移预览」卡片，核对预览数据直接调该 GET 接口。
3. **首存**：先保存人员白名单（`people`，一人一角色；建议角色默认游客，仅 `admins`/`admin_acct` 来源建议管理员）。两个内置角色 `guest`/`admin` 必须保留，`guest` 保持零能力。**空名单=未列名的人只得到「未入白名单」固定提示，不等于全员服务**——切流前至少把必须服务的人列名。
4. 新增人员或从黑名单移回白名单时，先在「消息路由」保存为游客；角色分配由机主直接调 `PUT /api/admin/access-policy` 或修改配置完成，界面不再提供角色成员维护。拉黑或移除人员会清除角色指派、推送收件人引用与后台账号绑定，重新加入不会恢复这些授权。角色的能力与推送使用 `capabilities={agent, behaviorPrompt}` 与 `push={scope, recipients, immediate}`（推送范围 reply_only/self/selected，收件人必须在已保存白名单内；主动推送只剩**即时**一种授权，`scheduled` 已随定时任务一并清退）。旧字段（`push.scheduled`、`capabilities.schedule/tools/workspace`）**读取兼容、保存时自动清理**，类型不符的旧值仍按无效处理。**没有人员白名单时保存带收件范围的角色会被拒**（先名单、后范围）。
5. **绑定后台账号**（`adminBindings`：后台账号稳定 ID → 白名单内工号；由机主经 `PUT /api/admin/access-policy` 维护，界面不再提供绑定卡片）。对外派发、MCP 代发都以该绑定为准；Bearer token（无登录会话）不能派发。
6. 每次保存携带 `GET` 返回的 `revision`；他人改过会 409（旧表单整体拒绝），刷新重填后再存。
7. **定时/监听不迁移**：定时任务与消息监听已整体下线，存量 `tasks_user.json`/`watchers.json` 不再执行、不再推送（`/定时`、`/监听` 命令回固定下线文案），TS 侧也没有重登记入口。这些文件保持原样即可，回退 Python 后按旧语义继续跑；**不要**为「迁移」手工改写它们。
8. 旧人员名单留作迁移和 Python 回退。人员通过消息路由页保存，角色和账号绑定由机主经 `PUT /api/admin/access-policy` 或修改配置维护，旧 `/api/admin/roles` 返回 `410`。群白/黑名单与群内成员名单键已退役：通用配置接口写入返回 400，磁盘旧值只读兼容（旧轨与 Python 回退仍读），**不得清理**。`group_ids` 不再参与入站管控，只作 MR 进度摘要的目标群；原系统配置页已下线，不再有界面编辑入口，可编辑 `eabot_config/config.json` 或经通用配置接口维护；磁盘上仍启用的旧 ID 原样保留。

### ACP 工作区 v2 与旧位置退役迁移

现行 `acp-workspace.json` 为 version 2，主机和助手必须有明确的团队账号 `ownerId`，助手与主机归属一致。version 1 不在服务读取时静默转换。旧 `scripts/migrate_config.py` 不是本次 ACP 迁移工具，不能拿来代替。

执行前由管理员创建所需团队账号并记录账号 ID；普通成员后续只管理自己的资源，管理员的服务端能力覆盖全量，界面入口不在本次范围。CLI 对保留的合规 SSH 资源采用**统一归属**：初始管理员解析与后台运行时一致，`enabled` 缺省视为启用；没有显式有效角色时，唯一且用户名精确为 `admin` 的账号视为管理员，优先该账号，否则取最小管理员 ID。也可用 `--admin-id` 指定一个正整数账号 ID；解析不出则拒绝计划并要求显式指定。dry-run 只读，不回写账号文件。执行人必须核对归属，需要继续用于共享角色时应选择启用管理员账号；CLI 不会按名称拆分给多个成员。若统一归属不符合预期，不要执行 `--apply`。

先构建，再从包含 `dist/` 的候选工程目录执行。以下命令只说明用法，不表示已在运行态执行：

```powershell
npm run build

# dry-run：自动解析初始管理员；不写文件
node dist/smbot/agent/acp/migrate-cli.js --base-dir "<运行目录>"

# dry-run：显式指定保留资源的统一归属账号；将 1 换成实际账号 ID
node dist/smbot/agent/acp/migrate-cli.js --base-dir "<运行目录>" --admin-id 1

# dry-run：会话库不在默认的 <运行目录>/data/smbot_sessions.db 时显式指定
node dist/smbot/agent/acp/migrate-cli.js --base-dir "<运行目录>" --admin-id 1 --sessions-db "<会话库路径>"

# 核对 dry-run 后，用同一组参数显式写入
node dist/smbot/agent/acp/migrate-cli.js --base-dir "<运行目录>" --admin-id 1 --apply
```

默认不加 `--apply` 只输出计划。`--base-dir` 指向含 `eabot_config/` 的运行目录，不是 `eabot_config/` 本身。需要清理非默认会话库时，apply 同样必须带 `--sessions-db`。apply 可重复执行，已完成步骤不会重做；部分完成时根据 `partial` / `error` 输出修复后重跑。被改写的配置先备份到 `eabot_config/backups/acp-workspace-migration-<时间>/`，删除的 ACP 恢复行先保存为转储，最后写 `report.json`。这些回滚材料含配置、身份标识和可能的敏感运行态，必须按秘密文件保护，不入库、不外发。

迁移范围必须逐项核对：

- **退役并删除登记**：本机助手、WSL 主机 / 发行版、没有 SSH 主机的助手、三种白名单之外的预设，以及旧 `acp-agents.json` 私有启动器。删除指向这些助手 ID 的消息侧角色 `agentId` 引用，不自动改绑其他助手。
- **显式保留和统一归属**：保留的合规 SSH 主机与 ZCode / CodeAgent 3.x / DeepSeek 助手统一归到 dry-run 输出的 `adminId`。核对它来自初始管理员解析还是 `--admin-id`，不按名称猜测个人归属；无法解析且未指定 ID 时停止写入。
- **精确清理 ACP 会话**：删除上述退役或失效助手的可恢复 ACP 会话映射 / 运行态记录，防止同名 ID 重建后续用旧会话。
- **明确保留**：聊天消息、问答和会话业务历史、知识库、用户项目目录及其内容不因本次迁移删除；远端 CLI 不卸载，远端工作目录不清空。不得用删除整份业务 SQLite、清空聊天记录或删除项目目录代替精确迁移。

建议顺序：停止候选服务写入 → 完整备份 → 预览并保存脱敏核对清单 → 解决账号归属和引用歧义 → 执行写入 → 重跑预览 / 校验确认无待迁移项 → 在隔离实例核对成员资源范围和消息侧未绑定提示 → 再进入维护窗口。切换后若助手列表为空，需按现行 SSH-only 与三种白名单口径重新登记，不得从回滚材料恢复已淘汰入口。迁移工具的实际输出和实机结果由执行人记录，不在本手册代填。

### 上线顺序警告

- 顺序必须是：**先完成 ACP v2 迁移与团队账号准备，在消息路由页保存人员白名单，并由机主经 `PUT /api/admin/access-policy` 或修改配置准备后台账号绑定、角色分配与 ACP 助手绑定，再切 TypeScript 进程**。普通成员只管理 / 使用自己的 SSH 主机与助手；管理员的服务端资源范围是全量，界面入口不在本次范围。新代码 + 无策略 = 机器人对全员静默（私聊也只静默不提示）；有策略但角色未绑 ACP 助手 = 已准入人员只收到固定提示。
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
- SSH ACP、账号归属与绑定：`npx vitest run apps/smbot/tests/acp-launch.test.ts apps/smbot/tests/acp-environments.test.ts apps/smbot/tests/acp-managed-router.test.ts apps/smbot/tests/acp-ssh-identity.test.ts apps/smbot/tests/acp-ssh-service.test.ts apps/smbot/tests/acp-workspace-admin.test.ts apps/smbot/tests/acp-access-policy.test.ts apps/smbot/tests/acp-secrets.test.ts apps/smbot/tests/acp-workspace-journal.test.ts`。只用临时目录与合成数据，不启动真实 Agent；覆盖三预设白名单、SSH-only、Windows 一次性 PowerShell 检测与脚本生成、cmd 直启原生 ACP、DeepSeek preflight stdout 保真、临时文件清理、Linux 兼容、成员 / 管理员资源边界、共享角色仅管理员资源、专用公钥和首次指纹确认。全量 `npm test` 另覆盖团队账号管理和消息路由回归。
- WeLink 密文与交互边界：核对每助手一组 AK/SK、成对改绑、AES-256-GCM、Windows DPAPI CurrentUser 主密钥保护、接口无回显、工作区 / 密文两文件事务；本期没有新 WeLink 收发。界面验收分别点击 Switch 启用与停用，确认两个方向都有确认对话框；「测试连接」是独立 Dialog，协议轨迹只含 ACP `initialize` / `session/new`，不得出现 `session/prompt`，也不改变启用状态。
- ACP v2 迁移：使用合成旧工作区、旧私有登记、角色引用、ACP 映射、聊天业务历史与项目文件，核对本机 / WSL / 其他预设精确退役、保留 SSH 资源统一归到预期 `adminId`，以及业务历史和项目内容未删除。实际预览和写入使用前文 `migrate-cli.js` 命令，未加 `--apply` 时确认运行态未改动。
- MCP 消息通道：`npx vitest run apps/smbot/tests/mcp.test.ts`（令牌、限流、授权链与审计，不连网关）。
- 消息推送面：`npx vitest run apps/smbot/tests/admin-message-push.test.ts apps/smbot/tests/mcp-message-push.test.ts`（Web 发送/密钥管理与推送 MCP 全链路，合成目录与合成账号，不连网关）。
- 重启后：SQLite 审批元数据（`approved_sessions`/`inbound_sources`）保留；ACP 会话不跨进程续用（重启、登记表换代或改绑后旧会话失效，首轮回复变冷是预期），改策略后按授权指纹失效重建。

### 备份与回滚（尊重边界）

- `access_policy` 属运行态：不提交、不推送、不导出到工单/截图里。
- **复原只有「备份 + 旧代码 + 旧配置」这一条路**：治理行为没有就地关闭的开关——回退治理前的行为 = 停掉治理版进程 + 整文件恢复 `eabot_config/config.json` 切换前备份 + 跑治理前的旧代码（治理前 TypeScript 或 Python 回退）。只删 `config.json` 里的 `access_policy` 键不是回退（删键后仍是「策略缺失=全员静默」）；SQLite 库恢复同理整文件恢复（治理新增两张独立表，不动 `session_map`，Python 不读它们，无需清理）。
- `tasks_user.json` 新增 `origin`/`webOperatorId`/`recipients` 字段：回退 Python 后被忽略、不报错（Python 仍按 `receiver` 发）；治理前备份是回滚基准。

### 助手工作区报无效且存在事务日志

`eabot_config/acp-workspace.journal.json` 存在时，后台会在下一次读写工作区前尝试自动收尾：

- 所有正式文件都已经是事务后的字节 → 只清理暂存文件与事务日志。
- 否则 → 把已经替换为事务后内容的文件恢复成事务前字节，再清理暂存文件与事务日志。

以下情况会卡在「主机配置无效 / 工作区无效」，且**一个字节都不会写或删**：日志无法解析，或其中的正式路径 / 暂存文件名不合规；正式文件当前内容既不是事务前、也不是事务后的字节（例如被第三方改过）。ACP 模块刻意不写控制台日志，因此后台日志没有额外输出是预期，不能据此判断没有事务故障。

人工处置必须按以下顺序：

1. **进入维护窗口**：确认没有管理员或成员正在操作后台，不再发起工作区或 WeLink 身份保存。
2. **完整备份**：备份整个 `eabot_config/`，明确包含事务日志和所有 `*.tmp` 暂存文件。备份中可能有配置、密文和身份材料，按秘密运行态保护，不入库、不外发。
3. **只读核对事务两侧**：查看日志中每个正式文件的 `before` / `after`（base64）及当前字节，判断各文件处于事务前、事务后，还是两侧之外。`null` 分别表示事务前不存在或事务后应删除。密文文件在日志中仍是密文，不含 AK/SK 明文；不要把解码内容贴进工单或过程截图。
4. **整体选择一侧恢复**：人工决定保留“事务前”或“事务后”，按对应 base64 字节整文件恢复，不能只改几个 JSON 字段。同一事务的所有条目必须一致选边，尤其 `acp-workspace.json` 与 `acp-secrets.json` 必须同成同败；不得把工作区留在事务前、密文留在事务后，或反过来。若当前文件含需要保留的第三方修改、无法判定归属侧，停止手工恢复，改用第 2 步备份整体回滚。
5. **移走事务残留**：正式文件恢复到同一侧后，把事务日志与相关暂存文件移出配置目录，放入受保护留档区，而不是直接删除。随后重启后台，避免残留再次触发自动收尾。
6. **核对恢复结果**：确认助手列表恢复、主机和助手归属正确、WeLink 只显示预期的已配置 / 未配置状态；不得为核对而回显 AK/SK。若无法确认两侧含义或恢复后仍无效，使用备份整体回滚，不继续试写。

### 团队账号与 SSH ACP 助手登记（切换前核对）

ACP 是唯一 Agent 后端，需答疑的消息侧角色都要显式绑定一个已登记助手。格式和完整边界见 `docs/architecture/local-acp.md`。

- **团队账号**：管理员可创建管理员或普通成员账号，角色可选 `admin` / `user`、默认 `user`，一次性初始密码只显示一次，首次登录必须改密。账号管理名册、创建、重置和停用 / 启用只接受已完成首次改密的管理员 Cookie 会话，Bearer 一律 403。普通成员只能管理、连接测试和使用自己的主机 / 助手；管理员服务端可管理全量，界面入口不在本次范围。
- **主机仅 SSH**：Windows 为主要目标，Linux 兼容；只登记主机地址 / 可选端口，不登记密码或私钥。助手只选 ZCode、CodeAgent 3.x、DeepSeek，必须引用同账号主机。旧 `acp-agents.json` 不再是自管本机启动器入口。
- **专用密钥与材料**：平台按“成员 + 主机 + 地址 + 端口”生成 Ed25519 密钥对，端口留空与显式 22 使用同一份材料；后台只展示公钥，服务端限制私钥 ACL，不保存密码。用户把公钥安装到 Windows OpenSSH 目标账号（管理员账号可能是 `%ProgramData%\ssh\administrators_authorized_keys`）或 Linux 账号；后台的 SSH 设置对话框给出可直接粘贴执行的命令（Windows 自动判断管理员账号与窗口权限，Linux 修正目录权限），并在折叠说明里提供开启 SSH 服务、核对指纹和常见报错的排查步骤。删除主机或变更地址 / 端口会带重试清理旧材料；SSH 管理和助手启动共用注册表配置目录。
- **指纹扫描与信任**：首选 `ssh-keyscan`，缺失、启动失败、超时、非零退出或无唯一 Ed25519 密钥时自动回退到普通 ssh 握手。回退只产生待确认候选指纹，确认时重新扫描比对；真实连接始终严格检查 `known_hosts`。三处 `UserKnownHostsFile` 引用共用 Windows 正斜杠、选项内引号与 `%` → `%%` 规则。
- **Windows 实际启动**：一次性 PowerShell 解析运行时并写入唯一临时 `.cmd`，随后由 `cmd.exe /D /V:OFF /S /C` 直启原生 ACP，PowerShell 不驻留 stdio。DeepSeek 另有只重定向 `console.*` 到 stderr 的 preflight `.cjs`；独立 WMI 清理进程以 `-WindowStyle Hidden` 启动，延迟 1 秒删除临时文件，不依赖 Agent 自行收尾。Linux 使用固定登录 shell。
- **Windows 部署形态**：平台本机 ssh 全部隐藏窗口，但目标机由 sshd 派生的控制台没有隐藏参数。成员主机的 OpenSSH Server 必须以 Windows 服务运行（会话 0）；手工交互式 sshd 会在连接时闪窗，不能作为正式部署方式。
- **安装位置检测**：先查 PATH、`CLI_INSTALL_DIR`、`NVM_SYMLINK`、默认目录和 npm 全局根，未命中再查卸载登记、开始菜单快捷方式和运行中进程，并逐项校验程序文件。自选目录且未加入 PATH 的安装也可识别；HKCU、用户开始菜单和进程可见性以 SSH 登录账号为准。ZCode 需要 Node.js 22+ 与 `zcode-acp-server`，CodeAgent 3.x 需安装程序，DeepSeek 需桌面端与 `@openma/deepseek-harness-acp`。无法可靠定位的解压即用版本应按提示改用安装程序。
- **检测与复检原因**：主机管理列表和安装说明弹窗会显示未找到 Node.js、适配包、程序本体或 DeepSeek Harness 桌面端等具体原因。安装后复检仍失败时优先返回具体原因，没有原因时才给通用建议。
- **启用不是在线**：新助手默认停用，Switch 启用 / 停用都需确认。独立「测试连接」Dialog 只执行 ACP `initialize` 和 `session/new`，不发 prompt、不改启用状态；握手成功也不能声称真实问答或模型推理已验收。
- **WeLink 身份**：每助手可登记一组 AK/SK，成对改绑且不回显；AES-256-GCM 加密，Windows 默认以 DPAPI CurrentUser 保护 `acp-secrets.key`。本期只保存、不使用，不进入 Agent 环境或 SSH 命令，不接新的 WeLink 收发。
- **主密钥来源固定**：优先级为环境变量 `SMBOT_ACP_MASTER_KEY`（64 位 hex，或 base64 编码的 32 字节）> 配置目录 `acp-secrets.key`。投产后来源和密钥都不能更换；换钥后已登记 AK/SK 无法解密，需要成员重新填写。环境变量值不得写入页面、命令历史或工单。
- **Windows DPAPI 运维限制**：默认密钥只能由同一 Windows 账号在同一台机器解密，更换服务运行账号或迁移机器后需要成员重新填写 AK/SK。DPAPI 依赖系统自带 PowerShell；运行账号无法调用时，必须在首次登记 AK/SK 之前配置 `SMBOT_ACP_MASTER_KEY`，不能等已有密文后再换来源。
- **legacy / 共享角色只用管理员资源**：角色分配与绑定由机主经 `PUT /api/admin/access-policy` 或修改配置完成，一助手一角色，绑定角色必须显式开启 Agent。只有 `ownerId` 属于处于启用状态的管理员账号的助手能进入消息侧共享角色；普通成员的个人助手只能由本人在后台管理、连接测试和使用，保存共享角色绑定时拒绝，运行时再以 `acp_agent_personal` fail-closed。团队账号归属不替代消息侧授权；未绑定的已准入角色只收到固定提示。
- **保存与删除顺序**：先登记，再绑定；删除助手时先解除消息侧绑定，再删除登记和配套 WeLink 密文。保存携带 `revision`，成员不能通过整份工作区请求伪造 `ownerId` 或夹带他人资源。
- **备份与回滚**：工作区、密文、主密钥保护文件、SSH 身份与信任材料都按敏感运行态备份，密文与主密钥来源配套。Python 回退版不读取这些现行登记；回退仍按上文整文件恢复旧 `config.json` 和配套旧代码，不能只恢复单个版本字段。

### Windows 隔离实测记录（2026-12-16）

环境为 **Windows 11 + 临时回环 sshd + 平台侧系统 OpenSSH 9.5**，30 秒连接测试超时未放宽，未发送 prompt。以下耗时只描述本次环境：

| Agent | initialize | session/new | 合计 | 关闭耗时 |
|---|---:|---:|---:|---:|
| ZCode | 2868 ms | 272 ms | 3141 ms | 600 ms |
| CodeAgent 3.x | 5225 ms | 770 ms | 5995 ms | 553 ms |
| DeepSeek | 3194 ms | 2002 ms | 5196 ms | 688 ms |

- 三种 Agent 的正常关闭和临时 `.cmd` / `.cjs` 删除均已核对。人为 100 ms 超时与仅终止本机 ssh 客户端的断开清理由 ZCode 验证，远端进程和临时文件无残留；另外两种 Agent 没有这两项结果。
- 成员专用密钥从生成、首次指纹确认到再检查通过共 2352 ms。修正版指纹回退 0.57 秒取得正确指纹；错误指纹不写文件，正确指纹确认后恰好一行。
- 安装检测在本机原样、剥离 PATH 与默认目录、仅保留注册表来源三种场景下均识别三种 Agent，单次 1.6–2.0 秒；快路径命中时不执行第二层。
- 未覆盖边界：特殊字符 `& ( ) % ^ !`、中文和空格路径的检测与临时批处理回环由 Windows 执行级测试覆盖，但未经真实 SSH 启动 Agent 验证；清理调用已在本机执行级测试中真实执行，隐藏效果未在目标机桌面观察；目标机默认 shell 为 PowerShell 的完整运行未测；真实 Linux 主机只有兼容性单元测试；超时 / 断开清理未覆盖 CodeAgent 和 DeepSeek；正式后台 `3111` 与真实问答不在本项结论内。

### SSH 故障排查

- **无法取得主机指纹**：按以下顺序排查：
  1. 核对主机地址、端口、目标 sshd 服务和网络可达性，确认没有填密码或 SSH config 别名；平台只接受主机名 / IP 或 `用户名@主机`。
  2. 用系统 `ssh-keyscan -T 8 -t ed25519 -p <端口> <主机名>` 复现首选扫描。Windows 11 OpenSSH 9.5 若对支持 `sntrup761x25519-sha512@openssh.com` 的服务端报 `choose_kex: unsupported KEX method`，或机器繁忙导致间歇失败，不要把它误判为目标主机没有 Ed25519 密钥。
  3. 若 keyscan 可执行文件完全缺失，先修复系统 OpenSSH；当前实现会对这种启动错误直接报错，不进入回退。若 keyscan 已执行但失败，确认普通 `ssh.exe` 可用后重新执行平台检测。平台会自动回退到 ssh 握手：关闭全部认证方式、不执行远端命令，只把候选主机公钥写入系统临时目录下 `smbot-hostkey-` 前缀的一次性文件，读取后立即删除整个目录；普通 ssh 客户端不受上述 keyscan 协商问题影响。
  4. 两种方式都失败时，再检查系统临时目录的创建 / 删除权限、目标 sshd 日志和间歇性资源压力。正常回退不应留下 `smbot-hostkey-*` 残留。
  5. 取得候选指纹后，通过可信渠道与目标主机实际 Ed25519 公钥指纹比对。确认时平台会重新扫描，一致才写入该成员该主机的 `known_hosts`；真实连接始终 `StrictHostKeyChecking=yes`，不得把回退阶段的 `StrictHostKeyChecking=no` 用到正式连接。

### Python 回退边界（不等价；本轮不切换）

- Python 版**没有** `access_policy` 概念：回退即回到旧名单语义（旧白名单 fail-open、管理员单账号旁路），治理能力（一人一角色、推送授权、ACP 助手绑定、无帧默认拒）全部失效，定时/监听等已下线能力也会随 Python 回退一并恢复旧形态。因此迁移期间旧名单键必须保留，不得清理。
- 回退操作沿用下文「Python 回退」一节；如 TypeScript 期间改过共享文件（FAQ/`watchers.json`/`tasks_user.json`），以切换前备份为准回滚。

## 平台登录账号的验收与回滚

- 备份 `eabot_config/smbot_admin_users.json` 和 `eabot_config/smbot_admin_sessions.json`；两者仅保存在受保护的运行目录。前者含账号资料与密码哈希，后者含会话哈希，均不入库、不外发。切换前核实保留账号 `admin` 的密码已脱离默认值，并核实存量工号不存在归一化冲突；有不符合工号规则的旧账号时，先确认如何映射，保留原账号 ID 与绑定。
- 先用合成数据验证闭环：`admin` 从根地址进入 `/admin/users`，分别创建默认 `user` 与显式 `admin` 角色账号并看到一次性密码；平台用户以工号登录、改密后默认进入 `/map`，侧栏「服务 / 共享 / 配置」三组八个页面完整可见，`/sessions`、`/push` 经 Ctrl+K「更多页面」可达。重置后旧密码和原 Web 会话失效，其他账号仍可使用；停用后登录与原会话失效，重新启用后停用前的会话不恢复。检查普通成员和独立 Bearer 令牌均不能调用账号管理接口，管理员登录会话可以，且平台用户仍能经 `/users#users-people` 读到消息路由策略和人员表单。
- 再用两个合成普通成员 A/B 验证本功能新增的归属隔离：双方均可使用既有共享业务接口，但只能查看、管理、连接测试和使用自己的主机与助手；跨成员读取、改配、测试、SSH 操作和 WeLink 身份登记均被拒绝，AK/SK 与 SSH 私钥无回显。管理员可通过服务端接口访问两者资源，界面入口不在本次范围。
- **发布准入：**现有后台业务 API 只要求有效平台 Cookie 会话或既有管理 Bearer，不按 `admin`/`user` 角色逐接口授权。任何完成首次改密的平台账号都可访问消息路由策略与人员名单、非密钥配置、助手和主机登记/连接测试/环境安装、提示词与模板、会话/日志/审计、宿主诊断与本应用 PM2 操作，以及消息推送和个人推送密钥；这些能力可能更改机器人策略、触达在线员工、启动本机或远端助手、安装软件或重启服务。**只向已获准承担上述共享管理与运维能力的人员发放账号。**管理员工作区的 UI 分流不是旧业务接口的服务端授权。本功能新增的助手相关接口另按资源归属校验：普通成员只能查看、管理、连接测试和使用自己名下的主机与助手，管理员在服务端可访问全量资源、界面入口不在本次范围；WeLink AK/SK 与 SSH 私钥在任何接口都不回显，WeLink 身份只返回是否已配置，SSH 设置仅展示公钥。
- 共享消息推送页允许已登录平台账号向在线目录内任意在职员工逐个发送；角色派发 MCP 使用单独令牌和角色策略，但旧后台策略 API 同样能被平台账号调用，因此本版本不应视为按员工角色隔离。审计和会话内容也由平台账号共享可见。
- 账号管理名册、创建、重置和停用/启用接口只接受已完成首次改密的管理员登录会话，Bearer 一律 403。开户不自动授予机器人消息路由权限。员工密码重置只影响 Web 登录，不会撤销独立管理 Bearer、角色派发 MCP 令牌或推送密钥；当前没有管理员代撤销他人令牌/密钥的产品入口，疑似泄露时须按各自存储与运行手册人工处理。
- 若账号功能回退，停止候选进程，在维护窗口恢复切换前的账号文件和原前后端产物；撤销 Web 会话并重新登录，不带回已被撤销的旧会话，也不直接把新建账号交给不区分角色的旧代码。记录窗口内可能回退的账号变更，不记录凭据或真实名单。

## 现网切换（等维护窗口；本文不声称已执行）

**切换前必须现场核对 `3111` 上实际运行的实例、版本、进程和 WeLink 网关连接**；不要沿用手册中的历史状态作判断。经批准后仅在约定的维护窗口切换，不提前占用生产端口，也不声称候选版本已经部署。

前提：候选版本离线验收通过、维护窗口已约定、回滚路径（见上文「备份与回滚」）已核实。

建议步骤：

1. **核对现有入口**：确认 `3111` 的监听进程、运行目录与实际返回的前后端版本；确认它与 4081/4082 的共用关系、以及它连接的 4080 WeLink 网关（WeLinkBot.exe 仍在 4080 登录）。切换瞬间同一网关账号只允许一个连接实例，不要另起第二份去抢。
2. **留档回滚材料**：把现运行的前后端产物（`dist/`）与启动配置、环境变量快照留档；再次 `npm test`、`npm run build`，确认候选产物版本。
3. 同一维护窗口内**原地替换目标进程**：停掉现有 TS 进程释放 4081/4082/3111，用候选版本以相同生产参数拉起（**必须**同时带上这些环境变量）：

   - `SMBOT_ALLOW_PROD_PORTS=1`（否则进程会拒绝监听 4081/4082、拒绝连 4080）
   - `SMBOT_CALLBACK_PORT=4081`
   - `SMBOT_ADMIN_PORT=4082`
   - `SMBOT_UI_PORT=3111`（管理后台；不要去抢 4080，也不要改 3100 采集器）
   - `SMBOT_HOST=0.0.0.0`（局域网访问：回调 / 管理 API / 后台 UI 三个端口共用这一监听地址。绑全网卡后本机 `http://127.0.0.1:3111` 仍可用，内网其它设备用 `http://<本机内网 IP>:3111/`；地址以 `ipconfig` 为准，WSL 虚拟网卡地址只对本机和 WSL 虚拟机可达。**现网即以此形态运行**，回环绑定会让内网访问整体失效；非回环绑定下 `/mcp/message-push` 不注册属预期，见 [message-push.md](./message-push.md)）
   - `SMBOT_CONNECT_GATEWAY=1`
   - `SMBOT_WS_URL=ws://127.0.0.1:4080`
   - `SMBOT_DATA_MODE=shared`
   - 定时任务已下线：没有调度器开关（`SMBOT_SCHEDULER` 不再使用），`data/tasks.json`、`data/tasks_user.json` 与调度状态/执行记录文件留在原地不再读写（供回退与留档），切换前一并备份。
   - Agent 只走 ACP：切换前完成工作区 v2 迁移和团队账号归属核对，由平台用户在后台「助手管理」登记 SSH 主机与三白名单助手，再由机主经 `PUT /api/admin/access-policy` 或修改配置为需答疑的角色分配并绑定助手（见上文「团队账号与 SSH ACP 助手登记」）。本机 / WSL / 其他预设不能继续登记。旧 `agent_backend` 取值（auto/pi/sdk/print/http/codeagent）不再启用任何后端，仅 `none` 与 `SMBOT_AGENT_ENABLED=0` 可整体停用；Pi 后端与「模型配置」页已下线（`/models` 跳转到 `/assistants`）。

4. PM2 沿用现网应用名与启动方式（见 `ecosystem.smbot.config.cjs` 的思路，**生产端口不要写进开发默认配置**）。不要用开发默认值 4181 去接现网网关。
5. **窗口内验收**（结果记入发布记录，由发布负责人填写，本文不代填）：4080 仍是 WeLinkBot；4081/4082/3111 是新进程、实际资源版本为候选版本；日志出现网关认证成功；既有消息侧授权接口按发布要求可用，但本期不把私聊真实问答作为助手验收手段。必须在原地址 `http://127.0.0.1:3111` 分别实际登录管理员和平台用户：确认管理员从根入口进入 `/admin/users`，平台页面地址均回该处；平台用户完成改密后默认进入 `/map`，三组八个侧栏页面与 Ctrl+K「更多页面」的 `/sessions`、`/push` 可达，旧链接和 `/users#users-people` 的人员名单深链仍可达。平台用户在「助手管理」只能查看、管理、连接测试和使用自己的 SSH 主机 / 助手；核对公钥安装和首次指纹确认、三预设环境检测、Switch 双向确认、独立 ACP 测试 Dialog，以及 WeLink AK/SK 改绑无回显。管理员的全量资源能力经服务端接口核对，界面入口不在本次范围。连接测试只发 `initialize` / `session/new`，不得发 prompt，也不据此声称新 WeLink 收发或真实问答已验证。**群里 @ 机器人没有反应是预期**——协议验证器落地前群聊整体静默（见上文「上线顺序警告」），不要当作切换失败，也不要声称真机群聊已验证。
6. 数据：

   - 切换前备份 `data/` 与 `eabot_config/`。除工作区和策略外，必须包含团队账号 / 会话文件、`acp-ssh/` 私钥与信任、`acp-secrets.json` 密文和配套主密钥来源；这些文件不入库、不出现在过程截图。`tasks.json`、`tasks_user.json`、`watchers.json` 与调度状态/执行记录（`smbot_scheduler_state.json`、`scheduler_runs.jsonl`）TS 升级后不再读写，留在原地供回退。聊天业务历史与用户项目目录不属于旧 ACP 会话清理范围。
   - 会话状态文件名是 `data/smbot_state.json`（不会覆盖 Python 的 `data/state.json`）。
   - 管理令牌仍可用 `smbot_admin.token`；不要和 Python 的 `admin_api.token` 混写。

7. CodeHub 写操作默认关闭（`SMBOT_CODEHUB_WRITE`）。治理轨下 MR 自动触发/中断续跑/进度聚合整体关闭，该开关当前无对外效果；确认保护链无误后再考虑。
8. 中断检视的自动续跑：治理轨下整体关闭（`index.ts` 不再采集续跑队列，`SMBOT_RESUME` 不再恢复对外续跑）；旧口径仅保留在测试助手显式 `legacyTestMode` 的旧轨里，不作为上线项。
9. 窗口内验收失败或需回退时：停掉候选进程，按「备份与回滚」整文件恢复并跑留档的旧版产物；若要退到 Python 回退版，见下节。
10. **临时实例收尾**：原 `3111` 登录验收和必要复核完成后，关闭所有隔离预览 / 临时验收服务，核对其回环端口已经释放、没有第二个实例连接同一 WeLink 网关账号。清理临时合成账号与数据，保留受保护的回滚材料；最终只保留约定的正式实例。发布记录填写实际版本、验收项与临时服务关闭结果，不能用构建成功代替这些核对。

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

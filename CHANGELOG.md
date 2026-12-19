# 更新记录

## 1.0.0-rc.4 — 2026-12-19（基线）

自 1.0.0-rc.3 以来的全部改动随本次基线整理并入本版本。版本号只标记代码基线，不代表每个条目都已部署；部署与验收状态见各条目说明与 `docs/releases/1.0.0-rc.4.md`。

### 基线整理

- 开发与托管形态：代码托管改为 GitHub 私有仓（默认分支 `main`），日常开发在 macOS 上进行，现网与目标机仍是 Windows 10 / 11。文档里的内网 CodeHub 远端与 `develop` 分支约定停用。
- 文档入口：`AGENTS.md` 成为编码代理的唯一工作区指令（合并原 `Agent.md`），`Agent.md` 删除，并写入工作流程（先澄清需求再开发 → 对抗式自审 → 单元自测 → 按用户旅程真机验证）；`README.md` 收紧为总览，细节归位到运行手册与页面归属文档；`DESIGN.md` 收编旧写法迁移对照与安装约定；`docs/README.md` 重写为标注现行 / 历史 / 归档的全量索引；新增基线记录 `docs/releases/1.0.0-rc.4.md`。
- 凭据清理：移除 `docs/archive/agent-space/forward.py` 里硬编码的网关凭据，改为从本机配置读取；该目录入库的配置改名为 `config.example.json`（空值模板），`config.json` 不再入库。
- 基线元数据：新增 `.gitattributes`、`.editorconfig`、`.nvmrc`；`.gitignore` 补 macOS 与代理工具目录；`package.json` 版本升到 `1.0.0-rc.4`。
- macOS 基线校验：`npm ci`、`npm run typecheck`、`npm run build` 与合成预览夹具通过；`npm test` 有 13 个文件、62 条用例因 Windows 专用语义失败；`npm run build:daemon` 只能在 Windows 上运行。逐文件归因见 `docs/releases/1.0.0-rc.4.md`。本次未在 Windows 上复跑，也未部署到现网。

### 自 rc.3 以来的功能与修复

- 角色权限与会话模型：一人一角色认定与入口、按来源分会话原路回复；Pi 策略按角色绑定、团队一人一工作区与路径门、默认禁执行；管理后台维护名单与三角色策略及交办审计。
- 管理面 00–07：七个核心 Tab 壳子（路由与目录边界）；运行总览业务模块图；定时任务管理面；知识治理 FAQ；用户配置（角色 / 接入 / 命令许可名单）；会话记录分页与按需详情；模型配置（结构化发现、输入类型与推理档位）；系统配置归位（6 小节及 `/logs`、`/l2` 契约修复）。
- 三轮管理面视觉：管理后台视觉与交互改版；oil-ui 二次重构（真实数据驱动的动态 SVG 总览，合并 `fa4f77f`）；按根目录 `DESIGN.md` 落地（冷灰画布、品牌绿主操作、Mulish 500/700，合并 `bc2f849`）。
- 定时任务 v1（后端）：仅管理员在后台创建/编辑/删除任务（标题、频率预设、任务内容）；任务内容中单独一行「收件人：工号列表」→ 执行成功后逐个私聊（仅 person、去重、≤50），无该行只执行不通知；每次执行把结果全文/状态/耗时/收件人投递明细写入 `scheduler_runs.jsonl`（5000 条上限、裁剪到 4000）；新增 `GET/PUT /api/admin/schedule`、`/tasks`（POST/PATCH/DELETE）、`/preview`、`/runs`，系统任务表仅 shared 模式可写且保留未知字段；`/定时` 与后台共用收件人解析和校验；修复 TS 共享模式从不加载系统 `tasks.json` 的执行缺口（新增 `features/scheduler-paths.ts`，shared 同时加载系统+用户任务，任务删除后清理状态）；执行记录/状态/用户任务在隔离模式仍只写 `data/smbot-dev/`，Python 回退版忽略新字段可继续读。设计见 `docs/design/scheduled-tasks-v2.md`。
- 模型配置页 UX 与平台→Pi 自动同步：每张 API 卡片默认折叠、新增/已编辑标记、按卡片保存（revision/409 乐观锁、`previousId` 密钥继承、`clearKey` 显式清空），移除「导入预置模型/保存全部」；空/缺失/空 providers 配置幂等预置 `codeagent-llm`（12 个模型），损坏 JSON/结构损坏只报错不覆盖；平台配置为唯一事实源，启动即同步并每 5s 单向幂等投影到 Pi `models.json`/`settings.json`（内容不变不落盘、手改 Pi 会被覆盖、失败下轮自愈），GET 不写 Pi（仅空配置首次预置平台）、PUT 在 Pi 写失败时仍 200 + `pi.ok=false`/`syncError` 并自动重试。配套后端/前端单元测试与隔离实例 API + 真实浏览器验收；文档更新 `docs/architecture/pi-model-config.md`。
- 意见反馈：账户菜单「修改密码」下方新增「意见反馈」（admin/user 均可见），弹窗支持分类（问题/建议/其他，默认问题）、描述（必填 ≤2000 字）、粘贴/拖拽截图最多 6 张（单张 ≤5MB，PNG/JPEG/WebP/GIF，按文件头校验）；弹窗左下「我的反馈」分页历史、截图放大预览（写反馈草稿缩略图亦可点击预览，返回回到写反馈并聚焦来源缩略图）、二次确认删除本人反馈（连同截图清理）；管理员工作区新增「用户反馈」（`/admin/feedback`）全量收件箱：状态/分类筛选、服务端分页、详情与截图预览、标记待处理/已处理（写审计）、导航待处理计数徽章；移除开放社区 `#feedback` 占位标签（旧锚点回退默认标签，优秀实践占位保留）；用户侧接口只认登录会话（Bearer 403）并按归属隔离（他人反馈/截图同形 404），管理侧接口服务端强制管理员，提交限频每用户 10 条/小时；数据写 `data/smbot_feedback.json` 与 `data/feedback-images/`（isolated 模式在 `data/smbot-dev/` 下），gitignored 运行态，随 `data/` 整体备份回滚；上传走 base64 JSON（路由级 bodyLimit），不新增依赖；同步 OWNERSHIP/README/使用指南/runbook 与受影响测试。
- Daemon 电脑接入（SSH 远程主机下线）：助手改由目标电脑上的用户级 Daemon 拉起，Daemon 主动出站连接平台新增的独立接入监听（默认 443/TLS，只接受 `/api/daemon/ws`），经双向 WebSocket 完成配对、环境检测与 ACP 执行；平台不再经 SSH 登录任何主机，目标机不再需要 OpenSSH Server。电脑只能经「助手管理 → 我的电脑 → 添加电脑」配对加入：平台给出 12 位一次性配对码（15 分钟有效）与整条安装命令，目标机执行 `smbot-daemon.exe install --server … --pair … --pin …` 后自动注册登录后自启动；节点令牌平台只存 SHA-256，撤销或重新配对即轮换并使助手指纹变化，非回环连接恒为 `wss://`，Daemon 固定的平台身份是长期密钥的公钥指纹（证书 SubjectPublicKeyInfo DER 的 SHA-256）而不是证书本身：接入证书由 Node 原生 DER 编码器自签（RSA 2048、sha256WithRSA、CA:TRUE、EKU serverAuth、SAN 含公开主机名与本机计算机名），不调用 PowerShell / .NET 签发、不写任何 Windows 证书存储，有效期 365 天、剩余不足 30 天时用同一把密钥自动重签并热替换到监听，公钥指纹不变，续期因此不需要任何电脑重新配对；只有接入证书记录丢失、换 Windows 系统账号运行或迁移时没有带走该文件才需要全员重新配对。新增 `apps/smbot-daemon`（TypeScript → Node SEA 单文件 EXE，第一版未做 Windows 代码签名，`npm run build:daemon` 产出 `smbot-daemon.exe` 与 `release.json`），平台提供公开的 `/api/daemon/download` 与在线升级（Ed25519 签名、256 KiB 分块、失败回滚；旧进程退休时删不掉的 `.old` 残留由接手的新进程在接管后约 60 秒清理）。对使用者的影响：助手页的「主机管理 / SSH 设置」换成「我的电脑」与配对对话框，不再有证书到期提示（管理接口也不再返回剩余天数），电脑离线时提问回「所在的电脑未连接」固定提示；每位成员至多一台默认电脑，可随时撤销或重新配对，撤销后助手绑定保留。迁移要求：`acp-workspace.json` 升到 version 3（v1 / v2 读到即判无效），v2 的 SSH 主机与其助手在迁移中全部淘汰、`eabot_config/acp-ssh/` 整体移入备份目录，迁移 CLI 不再接受 `--admin-id`；切换前要先在平台配好 `SMBOT_DAEMON_LISTEN_HOST` / `SMBOT_DAEMON_PUBLIC_HOST` 等变量并构建安装包，切换后由成员逐台添加电脑、检测环境、重建助手并重新绑定角色。本次改造已在同一台 Windows 11 电脑上完成真机验收（真实 Daemon 安装包 + TLS：会话与续聊、证书换发与撤销、在线升级、经 Daemon 的多轮持续对话与断线自愈），已执行范围、结果与仍未覆盖的边界见 `docs/architecture/local-acp.md` 第 13 节；跨电脑与经 WeLink 网关的对话、登录后自启动和现网 `3111` 的验收在现网切换后进行。
- 「我的电脑」系统显示：Windows 的系统版本号在 Windows 10 与 11 上都是 `10.0.<内部版本号>`，原先一律显示成「Windows 10.0.22631」；现由平台按内部版本号区分（22000 起为 Windows 11，10240 起不足 22000 为 Windows 10）并保留原始版本号，例如「Windows 11（10.0.22631）」。只改平台后端，已安装的 Daemon 0.1.0 无需升级，电脑重新连上即按新格式显示。
- 「新增助手」创建修复：Daemon 改造把「选择 Agent」并进了「我的电脑」模式，新增助手时选不到 Agent，「创建助手」按钮一直不可点。现恢复为新增模式自动检测所选电脑并列出已检测到的 Agent（ZCode / CodeAgent 3.x / DeepSeek），点选后填写名称与工作目录即可创建；「我的电脑 → 用 X 新增助手」入口保留；电脑上没有任何可用 Agent 时提示改走「我的电脑」安装或查看说明。只改前端，后端进程无需重启，刷新页面生效。同时更正 `docs/architecture/local-acp.md` 中工作目录的口径（必填、不预填默认值）。
- 助手工作目录浏览（Daemon `0.2.0`，2026-12-19 已部署）：新增助手与「配置」两处的「工作目录」旁加了「浏览」按钮，由目标电脑上的 Daemon 实时列目录，内嵌展开懒加载树，点文件夹即回填并展开下一级；手输照常可用，保存校验与「不预填默认值」不变，网络共享 UNC 仍需手输。Daemon 新增只读 RPC `listDirs`（`path` 为 `null` 列盘符并附当前用户目录 `home`，否则列下一级文件夹、按名称不区分大小写排序后分页，每页 200 条，`total` / `nextOffset` 支撑续页）：只列文件夹名与完整路径，不涉及文件、不读内容；路径只接受规范化的带盘符绝对路径，拒绝 UNC、相对路径、`.` / `..`、空段、段内冒号、设备命名空间、控制字符与非法字符、段末空格或点与 Windows 保留设备名；`$` 开头目录、符号链接与目录联接、解析会变形的名称不列；原始条目超过 50 000 回 `daemon_too_large`，结果 JSON 超过 1 MiB 裁条目并回退 `nextOffset`，Daemon 处理 10 秒、平台 RPC 15 秒超时，盘符并行探测且单个盘符 3 秒不返回按不存在处理，Daemon 日志只记条数与耗时。RPC 分发改为协议登记的封闭方法表（映射类型约束处理函数，平台下发的只有方法名与参数，未登记方法一律回 `daemon_not_supported`），平台仍不提供任意远程命令通道。平台接口 `POST /api/admin/acp/directories`（`{ hostId, path, offset? }`，严格校验、不接受 `limit`）：需登录、目标电脑限本人（管理员可全部）、同一台电脑只允许一个在途请求、全局最多 8 个、每台电脑每分钟 240 次；平台不信任 Daemon 返回，条目路径必须恰好是「请求路径 + 名称」，畸形按读取失败（502）处理，原始错误文本不外传；审计动作 `acp-directory-list`（分类本机执行，成功与失败都记，范围只有路径与状态码）。旧 Daemon 收到 `listDirs` 回 `daemon_not_supported`，平台提示先升级 Daemon，升级前手输仍可用，平台回滚也无须回退 Daemon；协议版本仍为 `1`。前端逐级懒加载，「加载更多」被滚到或被一步越过都自动续页并保留按钮（入口后面还有同级目录时，拖动滚动条 / 按 End 会直接停在入口下方，原先只有“进入浏览区”才触发，停在过去就不续页，使用者会以为文件夹只有前 200 项），入口还在浏览区下方时不预加载，越过后续出的新入口仍在上方时接着续页直到该目录列完或已加载到 1000 条，到 1000 条后「加载更多」只响应点击并带说明（上万个子目录的文件夹被越过后若一路续完，列表越长每追加一页重绘越慢，页面会明显发卡），缓存只在弹窗打开期间保留，同一台电脑的请求串行、429 按 500ms / 1s / 2s 退避最多重试三次，电脑正在做环境检测或安装时「浏览」按钮先禁用并说明原因，电脑离线时按钮禁用并提示；目录浏览与环境检测、安装共用 Daemon 的同一个在途请求通道，一方在途时另一方回 429（检测与安装回 `acp_env_busy`，不再误报成检测或安装失败）。新增 `apps/smbot-daemon/tests/dirs.test.ts`、`methods.test.ts` 与 `apps/smbot/tests/acp-directories.test.ts`、`acp-directories-admin.test.ts`、前端 `acpDirectoryBrowser.test.ts` 等测试；同步 `docs/architecture/local-acp.md`（新增 7.7 节）、runbook、configuration、使用指南、OWNERSHIP 与 README。已在同一台 Windows 11 电脑上完成隔离演练（临时目录里配对的真实 Daemon `0.2.0` 与旧版 `0.1.0` 安装包经 TLS 接入隔离预览实例，接口与浏览器实测），已执行范围、结果与未覆盖项见 `docs/architecture/local-acp.md` 第 13 节（含无头浏览器真实渲染下的自动续页验证）。2026-12-19 已部署到正式后台并在现网 `3111` 完成真机验收（含本机 Daemon `0.1.0` → `0.2.0` 在线升级、真实目录逐级选择、创建 / 配置 / 测试连接与删除），续页缺口的修复随后只换前端上线；结果见同节第 8 条。
- 查看 Agent 运行时配置（Daemon `0.3.0`，待构建部署）：「我的电脑」的「Agent 运行环境」列表里，每个已检测到的 Agent 行在「新增助手」右侧加了「查看配置」，点开只读弹窗展示该运行时在这台电脑上的**用户级** MCP 与 Skill。此前平台 `session/new` 恒传 `mcpServers: []`，以为助手零 MCP；实测 ZCode 的 ACP 桥在空数组时故意不回传该参数、由后端回退加载本机 `~/.zcode/cli/config.json`，CodeAgent 3.x 同样保留本机 `~/.cac.json`（尊重 `enabled`），只有 DeepSeek Harness 是真的零 MCP——平台对这个既成能力既看不见也管不了。Daemon 新增只读 RPC `agentConfig`：参数只有 `preset`，**不接受路径**，候选文件由 Daemon 按预设硬编码，平台因此无法借此读取目标机任意文件。ZCode 读 `~/.zcode/cli/config.json` 的 `mcp.servers`、Skill 扫 `~/.zcode/skills`；CodeAgent 3.x 读 `~/.cac.json` 的 `mcpServers`、Skill 扫 `~/.cac/skills`（`~/.config/opencode` 是旧分支，一律不读）；DeepSeek 明确回报「这个运行时不加载本机 MCP」而不是「未配置」，Skill 扫 `~/.dsh/skills`；配置根优先取 Agent 自己认的环境变量（`ZCODE_HOME` / `CODEAGENT3_CONFIG_DIR` / `DSH_HOME`），指向非法路径时如实回报「没找到」，不猜默认位置去读。只提取固定的键，整份文件不外传：MCP 条目只回名字、传输类型、命令名或 URL 主机部分与「是否带凭据字段」，凭据值、命令参数与完整路径一律不返回；审计只记主机、预设与结果。防护与 `listDirs` 同一套（符号链接与目录联接不跟、路径同一判定、单文件 8 MiB、结果 512 KiB、全部异步读、Daemon 15 秒 / 平台 25 秒超时）；配置文件不是合法 JSON 按读取失败处理，不当成「没有配置」。平台接口 `POST /api/admin/acp/environments/config`（`{ revision, hostId, preset }`，严格校验）：需登录、目标电脑限本人（管理员可全部）、同主机单在途、全局最多 4 个、每分钟 60 次；平台不信任 Daemon 返回，`preset` 必须回显一致、声明不读本机 MCP 的运行时不得带出任何条目；旧 Daemon 回 `daemon_not_supported` → 409 `daemon_upgrade_required`，不会误报成「没有配置」。只展示用户级：运行环境行没有工作目录，项目级配置随助手 `cwd` 而定，不在这里显示，弹窗里写明这一点。**本期只读**，不提供远程写入或修改 MCP / Skill 配置。新增 daemon / 平台 / 前端三层测试，同步 `docs/architecture/local-acp.md`（新增 7.8 节，修订 8.2 与 8.7 的边界表述）。尚未构建安装包，也未部署到现网 `3111`。
- 数字员工聊天区（2026-12-19 已部署）：「数字员工」页改为聊天工作区，左侧是当前成员可用的助手与历史会话，右侧是对话区；同一助手可以建多个会话，会话与消息持续保存。用户消息靠右，助手回复靠左并按 Markdown 排版（标题、列表、表格、代码块、引用、链接），回复逐步出现，等待时显示已等待时长，可以随时停止并保留已生成的内容；输入区随内容增高，运行中可以继续写下一句；助手提问以卡片形式出现在消息流末尾，支持单选、多选、自由填写与「自定义回答」，问答记录留在聊天记录里；五分钟未回答则结束本轮并提示。只显示最终回复，不展示助手的思考与工具过程；助手请求授权时按安全设置自动拒绝并在聊天里说明。

## 1.0.0-rc.3 — 2026-11-28

第三个稳定候选：稳定版发布前整理批次（不改线上行为、不改架构、不扩权限、不拆 CodeAgent 回退）。

- 文档与文案清理（8a0ec2a）：README 与 docs 对齐「默认 Pi 后端；CodeAgent 仅显式 `SMBOT_AGENT_BACKEND=codeagent` 回退；sdk/print 均映射到 Pi；权限门失败返回 NullAgent」口径；/help 协作模式文案不再点名后端（同步 help 黄金夹具）；group-answer Skill 与使用指南改为「分析业务源码（WeITSM 工作区）」；`.gitignore` 补 `data/group_buffers.json`。
- schema 与报错文案（282bc56）：`config.schema.json` 的 `codeagent` 从启动必填改为可选（字段定义保留，仅显式回退链使用）；用户可见报错文案去 CodeAgent 化（「（codeagent 无有效输出）」→「（智能后端无有效输出）」等，TS/Python 双侧 6 处同步）；旧 Python 架构文档归档至 `docs/archive/`（不删，加历史标注）并重写 `docs/README.md` 索引；`.gitignore` 去重与 `.cac/skills` 白名单规则、runbook 对 data 运行时文件口径修正。
- FAQ 口径修正（4d3cde6）：`data/FAQ.md` 六条按旧实现写的答案更新为现行口径（默认智能后端 Pi、回复截断配置化、权限门等价行为等）。

## 1.0.0-rc.2 — 2026-11-28

第二个稳定版本（先真机验证，再决定是否发布）。

- Pi 接替 CodeAgent 成为默认 Agent 后端：未配置 / auto / sdk / print / pi 都走 Pi；CodeAgent 仅在显式 `SMBOT_AGENT_BACKEND=codeagent` 时启用。权限门失败、模型未配置、运行时异常一律拒绝该次请求，不回落 CodeAgent。
- 真实 Pi SDK：`@earendil-works/pi-coding-agent` 0.80.10 + 钉死的 `pi-permission-system` 0.8.0，仅加载受控目录里的权限扩展；工具只开放只读（read/grep/find/ls）；ask 无界面一律 deny，禁 yolo。
- 后台新增「模型配置」页与 `/api/admin/models`（需登录，密钥只写不回显、测试连接直连不走代理），保存即生成 Pi 受控目录的 models.json / settings.json；预置内网 provider（12 个模型，K=1024）。
- 修复 Node 22.20 在含中文的 Windows 路径上 `fs.cpSync` 崩溃；MR 时间范围用例不再依赖运行时刻。
- 文档：`docs/architecture/pi-backend.md`、`docs/architecture/pi-model-config.md`、`docs/releases/1.0.0-rc.2.md`。
- 修正闲聊自介：平台注入服务经理Bot 人设（优先于工作区上下文），chitchat/qa 提示词同步；不再把自己说成 WeITSM 助手。
- 私聊记忆修复：① 私聊同一人的闲聊与答疑合并为一个会话（群聊不变）；② 私聊 prompt 与路由上下文带本人最近 N 轮对话（来源 records，按 `dm_<人>` 过滤，限轮数/长度/24h，绝不跨人），路由能识别「我刚才说了什么」这类追问；③ Pi 会话映射必须经 `sessionExists` 确认，重启后首条消息不再失败；④ 路由用的一次性（once）会话不再写 SQLite、用完即释放，启动时清掉历史遗留的 once 行。
- FAQ 只读：pi-permission-system 仅额外放开 FAQ 这一个文件的只读（`external_directory:<精确路径>`），其余第一期 deny（bash/edit/write/MCP/Skill、其它外部目录、data/ 下其它文件、*.token）全部保持；有真实扩展的端到端用例证明 FAQ 可读、data/tasks.json 等仍被拒。
- 修复两处会让工具读取失败的底层问题：答疑提示词里的 FAQ 路径被 `path.join(baseDir, 绝对路径)` 拼成无效路径；Pi 各会话共用一个 ResourceLoader，扩展 ctx 绑定在最后创建的会话上，先建的会话再调工具会报 "extension ctx is stale"（现改为每会话独立加载并校验扩展）。
- 答疑失败的降级与出站兜底：qa 提示词增加读取失败时的话术并禁止复述 FAQ 路径；LLM 自由文本回复（qa/chitchat/codehub/onebox/wiki）出站前过滤内部绝对路径与权限/策略拒绝字样（只拦盘符路径与已知内部根目录，不泛化拦 `/api/v1/...` 之类）。
- 修复上一提交遗留的 `tests/test_golden_prompts.py` 语法错误（字面 `\n`），并同步 qa/chitchat/router 黄金提示词；该文件另有 6 个与本次无关的历史失败（schedule/watcher parse、MR FAQ、红线、oncall 版式），未处理。

## 1.0.0-rc.1 — 2026-11-27

稳定候选（先自测，再切换现网并发布）。

- 正式运行形态定为 TypeScript 单进程（`apps/smbot` + `apps/web`）：消息处理、管理 API、管理后台合一。
- Python 版完整保留，仅作回退，不删除。
- 已迁移并对拍：会话隔离、访问控制、意图路由、FAQ 审核、定时/监听、自动修复、日志分析、协作、MR 检视与进度汇总、保护链（默认不写 CodeHub）、续跑收集与补检命令、模块扫描、附件下载降级、完整性检查。
- 开发期默认 4181/4182/3111，数据隔离在 `data/smbot-dev/`，不连网关；`smbot_send.py` 拒绝 4081。
- 增加 `SMBOT_ALLOW_PROD_PORTS=1` 作为现网切换安全开关（默认仍拒绝占用 4081/4082 和连接 4080；永远不能监听 4080）。
- 文档改为 TypeScript 优先，并补充运行手册与发布准备说明。

# ServiceManagerBot（服务经理智能团队）

作者：胡溢洋 / h00914276  
基线版本：**1.0.0-rc.4**（2026-12-19）· GitHub 私有仓 `Carlehyy/ServiceManagerBot` · UNLICENSED（内部项目，不公开）

面向服务经理团队的企业智能协作平台，包含 WeLink 机器人与 Web 工作区。成员在 WeLink 里提问，问题交给**成员自己电脑上的 AI 助手**（ZCode、CodeAgent 3.x、DeepSeek、Codex）处理；平台负责账号、权限、电脑配对和会话记录。

数字员工配合 Daemon 0.28.0，本人使用自己的 ZCode、Codex、DeepSeek Harness 和 CodeAgent 3.x 时，工具权限由目标机账号和 Agent 决定，原生授权请求可在会话中回答。Codex、ZCode 和 DeepSeek Harness 默认分开保存后台会话，在 Mac 上共用执行名额，满载时排队。平台短暂重启后可以接收已开始的回复。在 Mac 上，后台进程自动沿用代理，正式提问优先于模型探测。平台在电脑空闲时同步模型目录和思考深度。已同步的选项可直接浏览，多来源时先选服务商。首次读取或选项过期时可能需要等待。本人使用 Codex 时直接使用原生终端，详见[后台运行设置](docs/guides/configuration.md#mac-后台读取模型)。Daemon 根据电脑负载限制新任务，机主可按应用选择是否开启[桌面联动](docs/guides/configuration.md#mac-桌面会话同步)。

- **平台主页**：在 Web 登录页右上角点「平台主页」，或直接访问 `/home`，无需登录即可浏览超级助理的模拟对话、放大观看四项核心功能的操作录屏、体验事件中枢的模拟告警处理。「未来协作」使用模拟项目演示。试用成员可在「超级助理 → 工作事项」使用[工作简报](docs/guides/personal-assistant-preview.md#工作简报)。点「进入平台」回到原入口。
- **个人头像**：从左下角账户菜单打开「用户信息」，可选 6 款卡通头像、上传图片或恢复显示名首字。保存后，社区帖子和评论、项目成员、应用共享人及管理端成员信息都会显示该账号的当前头像。
- **用户管理**：管理员可以按工号、姓名或邮箱筛选平台账号，窄屏下每个账号的状态和操作集中显示。
- 超级助理可从日常要求、本人定稿的顺序修改和项目回执学习。[项目结果学习](docs/guides/assistant-project-outcomes.md)覆盖排障、优先级取舍、交付排期和上线判断。前三类可按本人项目的逾期和重开记录，对照评估预览提示并自动试用、替换或撤回建议。[二十周模拟](docs/guides/assistant-weeks.md)覆盖偏好变化与自动复核。[真实模型验证记录](docs/guides/assistant-long-run.md)涵盖百轮会话和双账号首稿对照。见[自主反思体验指南](docs/guides/assistant-reflection.md)，含单会话演示、效果归因、自动停用和重新试用。
- **用户画像**从普通成员左下角账户菜单的「灵动岛屿」下方进入。选取本人在数字员工、超级助理中的近期发言，手动生成带原文依据的四项画像和跨会话发现。详见[使用与验证](docs/guides/personal-assistant-preview.md#用户画像)。
- **手机访问**：普通成员点左下角账户菜单 → 用户画像下方的「远程控制」，扫码后输入账号和密码。可继续数字员工的当前对话。手机底栏直达数字员工、项目、笔记，点「更多」打开完整导航。使用手机流量需[配置公网 HTTPS 入口](docs/guides/configuration.md#手机访问)。
- **超级助理开发预览**见[本地预览指南](docs/guides/personal-assistant-preview.md)。隔离开发模式下，普通成员可从左下角头像上方的助理卡片查看猫咪心情和近 28 天的对话热力图，可在设置中指定主模型限流时自动接手的备用模型。双击小猫或点击名称打开可移动和调整比例的悬浮窗，在设置中为自己的助理取名，从主会话续聊或另开话题。历史对话随滚动加载，可按标题或消息原文搜索并跳到匹配处。长对话自动整理早期进展，原文可回查。成员可按场景管理记忆、续办跟进事项，并从明确采用的稿件中学习个人写作技能。在设置中查看[学习效果](docs/guides/assistant-evals.md)，被否决的自动技能会暂停，获得新依据后可自行改版。成员可单独开启 [Hindsight](docs/guides/configuration.md#hindsight) 对照或调整本人记忆的排序，范围外的提问跳过检索。成员还能管理文件，查看上下文用量，并委派本人可用的自有或共享助手。内置[项目管理 MCP](docs/guides/personal-assistant-preview.md#项目管理) 支持查排期和逾期任务、创建项目、分派任务与跨项目批量更新进度。新增工具可复用[超级助理扩展接口](docs/guides/assistant-extensions.md)。
- 普通成员打开「外部集成」可从首张卡片上传仅本人可用的插件，管理版本并下载本人上传的 ZIP，或进入[插件市场](docs/guides/personal-plugins.md#浏览与管理)搜索、下载和安装[十一款 Octop 工具](docs/guides/personal-plugins.md#添加-octop-工具)，管理[个人插件](docs/guides/personal-plugins.md)、[HTTP 工具](docs/guides/personal-http-plugins.md)和 [GitHub 私库调试与调用记录](docs/guides/personal-plugin-activity.md)。管理员在「团队配置 → 插件市场」发布版本和管理上下架。
- **后台外观**：首次访问默认浅色活力橙。右上角「切换主题」可分别选择明暗模式和配色皮肤，偏好保存在当前浏览器。
- **运行形态**：TypeScript 单进程，一个 Node 进程负责消息处理、管理 API 和管理后台（`apps/smbot` + `apps/web`）。
- **答疑后端**：WeLink 角色答疑使用 ACP。后台「数字员工」另支持通过 Daemon 0.5.0 连接目标电脑上的 OpenBot v2，同步已有 Bot 并按需启用，详见[使用指南](docs/guides/服务经理智能团队使用指南.md)。助手运行在目标机的用户级 Daemon（`apps/smbot-daemon`）上，Daemon 主动出站连接平台；平台不登录任何主机，目标机不需要开放入站端口。
- **灵动岛**：点击左下角头像或三点 → 意见反馈下方的「灵动岛」。在能访问平台的电脑上安装数字员工桌面客户端，使用平台成员账号续聊，无需在聊天电脑上配对。同一账号可多端在线，消息、任务状态和已读位置同步，各端独立选择会话。安装包单独[构建与发布](docs/guides/runbook.md#灵动岛桌面客户端)。
- **目标机**：支持 Windows 10 / 11、macOS 和 Linux。Mac 版 Daemon 0.17.0 起可自动识别标准目录中的 ZCode 和 DeepSeek Harness 桌面端，无需单独安装这两个 ACP 适配器。后两者使用 Node.js 22+ 运行 Daemon，见[使用指南](docs/guides/服务经理智能团队使用指南.md)。
- **回退**：Python 版（`earobot.py` / `eabot/`）完整保留，只作回退，不要删除。

## 它能做什么

| 能力 | 说明 |
|---|---|
| 私聊答疑 | 已准入的提问交给该角色绑定的 ACP 助手；未开通或未绑定只回固定提示 |
| 业务工具 | `/codehub` 查 MR / CR / 流水线，`/onebox` 操作云空间文件，`/wiki` 读 WIKI，`/日志分析`，`/teamwork` 协作模式 |
| 即时推送 | `/推送 <工号> <内容>` 预览后 `/确认推送`，按角色 `push` 授权裁定 |
| [事件中枢](docs/guides/smart-routing.md) | 按通道接收与预演，按规则指定助手、仅归档或交给超级助理。先登记项目任务，再调用助手。总览处理待决定事项和跨项目冲突，执行记录与项目任务互查，任务内可比对并采纳成果版本 |
| 管理后台 | 团队账号、电脑与助手配对、个人消息通道、事件中枢、数字员工对话、意见反馈、消息推送、会话记录、个人模型配置、外部集成 |
| Agent 通道 | 角色派发 MCP `send_message`；推送专用 MCP `/mcp/message-push` |
| 开放社区 | 在「优秀实践」按场景找案例、下载配套资料、分别收藏案例和附件、点赞或评论。成员可以撰写图文案例，保存草稿并发布给同事 |
| 知识治理 | 成员可按五种类型建库，创建者可在「更多操作」编辑或删除知识库，30 天内可从回收站恢复，协作者可从「更多操作」退出共享，在统一列表按权限、类型、星标与关键词筛选，星标、目录搜索词和排序随账号保存，可共享与协作编辑，支持逐层浏览、跨子目录筛选、文件夹上传、网页导入、在线文章、批量打标、文件夹改名、全文检索、Wiki 编辑与版本恢复、关系图谱和画廊跨批预览。管理员检查上游与模型登记、查看统计和管理平台共享库。文档可检索后显示「已可用」，Wiki 进度单独显示。双工作区部署需[分别配置个人库和平台共享库的摘要模型](docs/guides/configuration.md)。[真实 WeKnora 四页签联调记录](docs/releases/knowledge-weknora-2026-12-26.md)，Windows 真机与现网待验证，见 [知识治理指南](docs/guides/knowledge.md) |

定时任务、消息监听、旧 FAQ 工作台、自动修复、Pi / http / codeagent 后端、SSH 远程主机均已下线：命令只回固定文案，存量数据保留供回退。

## 架构

```text
WeLinkBot.exe               第三方网关，WebSocket :4080（不改）
        ↕                    仅在现网切换后连接
Node  dist/smbot/index.js   TypeScript 单进程
   ├─ 消息编排               入站治理（fail closed）、会话隔离、意图路由
   ├─ Agent                  ACP 助手路由；角色显式绑定，未绑定不回落
   ├─ Daemon 接入            独立监听（443 / TLS）、配对码与节点令牌、安装包下载与在线升级
   ├─ 业务                   CodeHub / OneBox / WIKI 查询、日志分析、协作、即时推送
   ├─ 知识治理               候选：服务端经 HTTPS 调用 WeKnora，浏览器不直连
   ├─ 管理 API               与后台页面同进程；另有角色派发与消息推送两个 MCP 入口
   └─ 后台 UI                apps/web 的构建产物
        ↕                    Daemon 主动出站（wss）
目标机  smbot-daemon.exe  →  ZCode / CodeAgent 3.x / DeepSeek / Codex
```

未保存 `access_policy` 时全员静默；已准入但角色未绑定助手，只回固定提示。群聊在协议验证器落地前整体静默是预期。

## 两套环境，一份代码

| | 开发机 | 现网主机 | 目标机 |
|---|---|---|---|
| 系统 | macOS 或 Windows | Windows 10 / 11（内网） | Windows 10 / 11、macOS、Linux |
| 用途 | 改代码、离线自测 | 正式实例，连 WeLink 网关 | Daemon 与 Agent |
| 端口 | `4181` / `4182` / `3111` | `4081` / `4082` / `3111`，网关 `4080` | 只出站 |
| 数据 | `data/smbot-dev/` | `data/`、`eabot_config/` | `%LOCALAPPDATA%\ServiceManagerBot\daemon\` |
| 发送 | 只进发件箱 | 经网关发往 WeLink | — |

- 开发机**不直接触达现网**：在开发机上做自测与文档，现网切换按运行手册在现网主机上进行。
- 正式后台入口是 `http://127.0.0.1:3111`。现网绑定 `0.0.0.0`，内网其它设备用 `http://<本机内网 IP>:3111/` 访问。
- macOS 没有 DPAPI，开发实例上的密钥是明文落盘：只做自测，不填真实凭据，不当现网。

## 云端 Docker 部署

私有 GitHub 仓库的 `main` 可通过 Actions 发布到独立的 Linux Docker 实例。云端运行后台和 DeepSeek Harness Daemon，后台支持 SSH 隧道访问和可选的独立公网端口。见[云端部署手册](docs/guides/cloud-docker.md)和[首屏加载排查](docs/guides/cloud-docker.md#首屏加载排查)。

## 快速开始（开发与自测）

需要 Node 22+。在仓库根目录执行：

```sh
npm ci
npm run typecheck
npm test
npm run build
npx tsx apps/smbot/tests/fixtures/acp-preview.ts   # 合成数据的隔离预览实例
npx tsx apps/smbot/tests/fixtures/knowledge-preview.ts   # 知识治理的隔离预览（先 build，合成上游）
```

预览夹具用临时目录和空闲回环端口启动后台，不连接真实电脑。按终端提示用合成账号登录，自测后按 Ctrl+C 关闭。完整步骤与各开关见 `docs/guides/runbook.md`。

| 用途 | 开发默认 | 现网 | 环境变量 |
|---|---|---|---|
| 回调 `/send` | http://127.0.0.1:4181/send | 4081 | `SMBOT_CALLBACK_PORT` |
| 管理 API | http://127.0.0.1:4182/api/admin/health | 4082 | `SMBOT_ADMIN_PORT` |
| 后台 UI | http://127.0.0.1:3111/ | 3111 | `SMBOT_UI_PORT` |
| Daemon 接入 | 不启动 | 443 / TLS | `SMBOT_DAEMON_LISTEN_HOST` 等 |

开发期默认**不**连接 WeLink 网关，发送只进 `data/smbot-dev/smbot-outbox.jsonl`。`4080` 永远不能监听；`4081` / `4082` 只有设置 `SMBOT_ALLOW_PROD_PORTS=1` 才允许占用。浏览器用账号和密码登录，`admin` 是保留的管理员账号。

Web 登录页展示企业智能协作平台的通用能力，表单上方显示当前团队名称。登录后，侧栏左上角的「合光」标志旁显示同一团队名称。管理员可在「团队配置 → 登录页面」预览并保存名称。打开需要另一种角色的链接时，工作台会提示所需账号，点击「切换账号」可在重新登录后访问原链接。

### 命令在哪些系统上能跑

| 命令 | macOS | Windows |
|---|---|---|
| `npm ci`、`npm run typecheck`、`npm run build`、预览夹具 | 通过 | 通过 |
| `npm test` | 13 个文件已知失败 | 基线口径 |
| `npm run build:daemon`（Daemon 安装包） | 失败 | 通过 |
| `scripts/*-smoke.*`、`*.ps1`、Python 版 `tests/` | 不支持 | 仅现网主机或已授权的隔离环境 |

- macOS 上的测试失败都是 Windows 专用语义（盘符路径、进程树终止、命名管道等），逐文件归因见 `docs/releases/1.0.0-rc.4.md`。
- `build:daemon` 把宿主机的 Node 二进制拷成「EXE」，只能在 Windows 上构建。
- 本次基线只在 macOS 上复跑过，Windows 一列是既有口径。

## 目录

```text
ServiceManagerBot/
├── AGENTS.md                   # 编码代理的工作区指令（入口）
├── README.md  DESIGN.md  CHANGELOG.md
├── apps/
│   ├── smbot/                  # TypeScript 服务端（正式运行形态）
│   │   ├── src/                # gateway/ acl/ session/ chat/ agent/ features/ admin/ knowledge/ bot/
│   │   └── tests/              # 离线用例；fixtures/ 下是合成预览（acp-preview、knowledge-preview）
│   ├── smbot-daemon/           # 目标机 Daemon（Windows EXE、macOS / Linux Node.js 包）
│   └── web/                    # 管理后台（React + Vite + ReUI）
├── eabot_config/               # 配置与密钥（活配置、令牌不入库）
├── prompts/  templates/        # 与 Python 版共用的提示词和回复模板
├── earobot.py  eabot/  tests/  # Python 版（回退，勿删）及其单元测试
├── scripts/                    # 工具与真机验收脚本
├── docs/                       # 文档，索引见 docs/README.md
├── data/                       # 现网数据与知识库；开发写入 data/smbot-dev/
├── .agents/skills/reui/        # ReUI 设计规范与 Agent Skill
└── ecosystem.*.config.*        # PM2 配置（TS 版开发口、Python 回退版）
```

## 配置与后台

- 配置目录是 `eabot_config/`，**不要改名为 `config/`**，它会和 WeLinkBot 自己的配置目录冲突。部署模板 `smbot.config.example.json` 复制为 `config.json`，活配置与密钥不入库。字段与环境变量见 `docs/guides/configuration.md`。
- 数字员工在回复下方和「工作空间 → 交付文件」提供成果预览与下载。四种 ACP 助手都支持跨目录交付，工作目录内本轮确认的文档自动保存云端副本。目录外原件和历史路径由本人手动保存。详见[使用指南](docs/guides/服务经理智能团队使用指南.md)。
- 本人已启用的 ACP 助手在数字员工右栏显示「工作空间」，支持文件树、Git 标记、文件预览与文件夹 ZIP 下载。配置自托管 ONLYOFFICE Docs 并升级至 Daemon 0.4.4 后，可在会话工作目录内编辑 DOCX、XLSX、PPTX，版本冲突时另存副本。只读 Office 预览依赖平台本地 LibreOffice，安装位置见[配置指南](docs/guides/configuration.md#数字员工文件预览)。Git 标记和目录消失后自动回退需要 Daemon 0.4.3 或更新版本。
- 数字员工名册只显示已启用的助手。数字员工支持个人助手分组、首问自动命名、跨助手及会话内搜索、引用消息和从指定消息创建分支。分支沿用原工作目录，文件仍共享。可导出 Markdown、PDF 和 JSON。可从引用跳回原消息，在会话分支树定位分叉点。桌面端可拖动聊天区两侧的分隔线，分别调整助手列表和会话栏宽度。使用 Daemon 0.14.0 且 Agent 上报工具事件时，所有者还能展开执行步骤和文件差异。
- 数字员工按会话保存待发消息，支持排队、插到队首和立即插入，支持动态头像、未读优先摘要、Markdown 回复与附件预览。本人 ACP 会话默认使用助手工作目录，输入区的文件夹按钮可在指定目录新建会话。模型菜单显示可识别的服务商、当前模型和档位，支持手动刷新。悬停或点击发送按钮旁的圆环可查看上下文用量，未上报时显示原因。Daemon 0.13.0 配合支持的 Agent 可设置思考深度、压缩上下文、查看上报用量。ZCode、DeepSeek Harness 的会话模型和思考深度切换需要 Daemon 0.18.0 或更高版本，发送前核对选择，DeepSeek 独立保存每个进程的默认值。
- Daemon 0.22.0 默认让 Codex、ZCode 和 DeepSeek Harness 在独立后台运行。Mac 上的 ZCode 可按需加载 Excel、PPT、Word 和 PDF 文件处理技能。ZCode 自动回收闲置会话的内置插件缓存，保留各自的历史和插件数据。「我的电脑 → 环境检测」显示运行入口与联动设置。新增本人助手建议使用专用工作目录。升级前的原生会话保留历史，默认暂停续聊。机主可单独启用 [Mac 桌面会话同步](docs/guides/configuration.md#mac-桌面会话同步)。
- 「配置 → 助手管理 → 我的通道」为微信、飞书、钉钉、MQTT、Webhook 和 Discord 分别绑定本人助手，支持通道级模型选择。「已配置」优先展示异常通道，「待关注」可单独筛出连接或处理异常。卡片提供配置、重新授权、检查绑定或查看电脑的入口。详见[消息通道指南](docs/guides/message-channels.md)。
- 「开放社区 → 热点话题」展示团队精选、热榜和最新动态。成员可按主题和来源阅读事件、翻看配图、预览 Mermaid 长图的开头并点开全图、播放音视频和查看团队价值，点标题阅读补采的图文、表格与代码。管理员在「团队配置 → 热点话题」从预置信源库批量添加订阅或自定义信源，在「采集设置」配置平台模型和关注范围，试跑后启用采集。热榜优先展示多源事件，再按评分与时效补入单篇推荐。公网订阅按可用性安排采集，持续故障自动降频，恢复后继续更新，图片服务器出现故障时优先读缓存或切换配图，后台会单独探测恢复，不影响订阅采集。平台会清理公开原文中的推广，识别转载和二维码封面，并自动处理模型输出截断、数字校验与英文摘要翻译。详见[热点配置](docs/guides/configuration.md#团队热点话题)。
- 「配置 → 模型配置」管理本人的对话、向量、生成、语音、决策模型与搜索引擎。对话模型可逐个设置上下文窗口、最大输出和思考深度，超级助理按主用与备用模型各自的设置调用。详见[个人模型配置](docs/guides/configuration.md#个人模型配置)。
- 「我的电脑」和「我的通道」可按资源查看近 7、30、90 天的在线率、消息量、回复成功率与平均处理耗时。历史从启用采集后开始积累。通道卡片置于趋势上方，点卡片上的近七天受理量即可查看该来源的趋势。
- 助手管理默认打开「我的助手」。列表显示名称、描述、执行引擎、启用开关、模型列表、本人对话数量及行内操作。待答数量在助手名称旁。筛选在左侧，新增助手在右侧。点模型数量可在右侧抽屉查看按供应商分组的模型。新建和配置支持选填助手描述，换电脑后根据目标机重新推荐工作目录。列表下方可看本人在数字员工近 7、30 天或自选日期的对话统计。切换页签保留各自的清单状态，刷新保留当前页签。新增或配置时可在工作目录输入框按 Enter 定位目录，再点按钮提交。「我的通道」按异常原因提供恢复入口，通道卡片可配置、测试和确认停用。「我的电脑」优先列出连接异常且影响助手的设备，支持行内环境检测与改名。默认设置、重新配对等入口在「更多操作」中。悬浮关联助手数可查看名单、状态和电脑最近通信，点按可查看详情。页面可见且空闲时每 15 秒刷新。
- 数字员工的会话记录隐藏滚动条，时间下方只显示出错、进行中或未读。未读会话带流光边框，打开并看到回复后恢复普通边框。右键点击助手或会话行（键盘使用 Shift+F10）可打开操作菜单。右键自己的 ACP 助手选「编辑助手」直接打开右栏「助手配置」，可修改头像、名称、默认模型、默认工作目录和运行环境，按助手能力查看 Skills 和 MCP 服务。助手管理的配置弹窗继续保留。
- 后台分两个工作区。**管理员**在 `/admin/users` 管平台账号、在 `/admin/feedback` 处理用户反馈、在 `/admin/knowledge` 管理共享知识库，在 `/admin/team/practices` 配置优秀实践每周话题，在 `/admin/team/materials` 精选和置顶案例附件，在 `/admin/team/login` 设置团队名称，在 `/admin/team/map` 下载模板、导出当前地图或上传 CSV 预览并发布。**平台用户**有运营看板、数字员工、项目管理、[个人笔记](docs/guides/服务经理智能团队使用指南.md#8-个人笔记)、开放社区、知识治理、轻量应用、事件中枢、助手管理、模型配置、外部集成 11 个页面。个人笔记只对本人可见，内置 5 个文档模板和 9 个白板模板，支持搜索、自动保存、修改标题和简介、归档与恢复，删除需二次确认。运营看板在侧栏标注「待建设」，使用 Signal 首页的本地示例数据。连接、同步和广告活动编辑仅在当前页面生效，导出仅模拟加入队列。点顶栏「作战地图」可查团队发布的条目、介绍和链接，关闭后留在原页面。[项目管理](docs/guides/服务经理智能团队使用指南.md#7-项目管理)支持从任务清单分工、拆分子任务、标记里程碑、记录进展和受阻、共享版本化资料并结项。总览统一显示我创建和参与的项目，点击整块指标即可筛选，按截止日查看交付任务。「项目任务」可切换我的任务、全部任务和单个项目，展开子任务或查看甘特图。个人清单与时间轴共用筛选，项目日历可补齐待排期任务的日期。点击月历中的「另有 X 项」可查看当天全部日程。月历和当天清单都优先显示未完成任务，已完成任务排在最后并以灰色显示。数据保存在服务端。页面与字段的归属见 `apps/web/src/pages/admin/OWNERSHIP.md`。
- 普通用户可在[项目管理 → 团队成员](docs/guides/服务经理智能团队使用指南.md#团队成员)按姓名或工号找到同事，私聊时可发文字、图片和文件，图片可直接查看。无需共同项目，私聊不改变项目权限。侧栏和页签同步显示未读数。
- 「轻量应用」默认打开「我的应用」。先新建应用，填写基本信息即可保存。点「进入应用」直接使用，点右侧的「…」可编辑信息、开发应用、管理共享或删除应用。新建和编辑时可为默认图标或预设图标设置颜色，也可上传图片。确认删除后无法恢复。升级前已删除的应用按原期限保留 30 天。选择「… → 开发应用」即可上传自包含 HTML 或标准 ZIP 发布包。开发模板可选，无需配置字段或传入业务参数。历史表单可编辑字段，表单与 AI Hot 均可另建独立网页版，保留原应用和数据。应用市场展示团队共享的应用。网页在浏览器沙箱运行，已有表单、清单和 AI Hot 继续可用。详见[成员使用指南](docs/guides/服务经理智能团队使用指南.md)。
- 后台业务 API 不按 `admin` / `user` 逐接口授权，平台用户共享大部分管理能力。只向获准承担这些能力的人发放平台账号。知识治理是例外：它的接口按角色和资源归属逐次授权，拒绝全局 Bearer，私人库对管理员不可见，见 `docs/guides/knowledge.md`。
- 前端组件只来自 ReUI（`apps/web/src/components/ui/` 与 `components/reui/`），缺组件用 `npm run reui -- add <名称>` 安装。设计规范是根目录 `DESIGN.md`，`apps/web/src/ui-conventions.test.ts` 是约定守卫。

## 文档

| 文档 | 内容 |
|---|---|
| `AGENTS.md` | 编码代理的工作区指令：硬性规则、工作流程、命令、读取地图 |
| `DESIGN.md` | 管理后台设计规范 |
| `docs/README.md` | 全部文档的索引，标注现行 / 历史 / 归档 |
| `docs/guides/runbook.md` | 运行手册：自测、Daemon 接入、迁移、现网切换、回滚 |
| `docs/architecture/local-acp.md` | ACP 助手与 Daemon：配对、鉴权、证书、角色绑定 |
| `docs/guides/configuration.md` | 配置项与环境变量 |
| `docs/guides/knowledge.md` | 知识治理：成员与管理员旅程、私人库与权限边界、WeKnora 工作区密钥、HTTP 与 HTTPS 入口、投产门槛（候选实现） |
| `docs/guides/服务经理智能团队使用指南.md` | 面向成员的使用指南与聊天命令 |
| `CHANGELOG.md`、`docs/releases/` | 按日期的变更与决策记录；各版本的自测与发布记录 |

## 安全

- `eabot_config/` 下的活配置、令牌、密钥、节点登记、接入证书、团队账号文件一律不入库、不截图、不外发。代码、脚本和归档材料里不写真实凭据，提交前核对暂存改动。
- 仓库保持私有。仓库里有内网地址、工号样例和内部产品名，公开之前先做脱敏审计。
- 现网切换、迁移与回滚只按 `docs/guides/runbook.md` 执行，先约定维护窗口。

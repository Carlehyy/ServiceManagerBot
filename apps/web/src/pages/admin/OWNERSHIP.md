# 管理后台页面与字段归属

平台分为平台工作区和管理员工作区，共用工号登录。平台侧沿用现有业务导航；管理员侧单独维护平台登录账号、用户反馈、平台运行、共享知识库、插件市场与团队配置。

Web 登录页右上角的「平台主页」指向 `/home`，由 `main.tsx` 独立加载 `pages/Home.tsx`。`pages/HomeLight.tsx` 展示合光矢量动画。`pages/HomeAgent.tsx` 的个人助理示例、未来协作简报和 `pages/HomeDemo.tsx` 的告警处理只用页内模拟数据，不读写工作区。功能卡片录屏使用隔离实例的模拟项目数据。主页不在两个工作区的导航里，进入具体功能仍由原工作区检查登录和角色。

| 工作区 / 分组 | 页面 | 路径 | 当前形态 | 目录 |
|---|---|---|---|---|
| 管理员 | 用户管理 | `/admin/users` | `admin` 专用：查看平台账号、添加员工（一律普通成员，没有角色选项）、重置员工密码；列表不含保留账号 `admin` 本身，也不承载助手共享 | `platform-users/` |
| 管理员 | 用户反馈 | `/admin/feedback` | `admin` 专用：全量用户反馈收件箱，按处理状态与分类筛选、服务端分页（每页 20 条），详情弹窗查看提交人、完整描述与截图并标记已处理 / 待处理；侧栏入口显示待处理计数（>99 显示 99+） | `feedback/` |
| 运行管理 | 平台运行 | `/admin/operations` | 保留管理员会话专用。默认运营建议，显示自动分析进度、纳入时段、明确测试和来源待核数量，支持按 AI 综合分析、共性和来源筛选。展开根因与证据，可核对独立发现与同环境对照，在采纳前复制 Codex 方案并拆出异因案例。采纳后在改进跟踪中复制调查或修复任务书、登记隔离复现或回归、验证版本效果。保留暂缓、不适用和手动观察。侧栏显示未读重要变化。保留改进事项、使用与需求、运行健康。`?issue=` 打开事项，原始案例可返回。分析设置复用云端生成服务和热点话题平台模型，支持选择分类分析或脱敏语义、按案例试分析和重评所选时段的可用历史案例。使用与需求展示评估样本、误报、漏报、前后对照与需求线索，支持按评估结果筛选。原始案例可标注评估预期、评价本轮原因依据、建议和验证方法，对照上次判断、模型判断、规则核验与本轮调用记录。分析设置可单独重评评估样本。复核、改动与验证记录独立于反馈处理 | `operations/` |
| 管理员 | 知识治理 | `/admin/knowledge` | 服务、模型登记与汇总，平台共享库授权 | `knowledge/` |
| 团队配置 | 登录页面 | `/admin/team/login` | 设置团队名称并预览登录页显示效果 | `team/TeamLoginPage.tsx` |
| 团队配置 | 实用资料 | `/admin/team/materials` | 查询已发布案例的附件，按版本设置或取消精选与置顶 | `community/best-practices/MaterialsPage.tsx` |
| 团队配置 | 热点话题 | `/admin/team/hot-topics` | 管理预置信源库选项、自定义信源、采集设置与团队价值，试抓、试跑、采集、补采原文、调整报道与回退。管理接口仅管理员会话，配置和内容分开校验版本 | `community/hot-topics/NewsAdmin.tsx` |
| 团队配置 | 实践话题 | `/admin/team/practices` | 管理优秀实践的本周话题和后续轮换顺序，保存时检查版本 | `community/PracticeTopicsPage.tsx` |
| 团队配置 | 作战地图 | `/admin/team/map` | 顶部下载模板、上传文件、导出当前地图与搜索，下方直接查看已发布地图 | `team/TeamMapPage.tsx` |
| 团队配置 | 插件市场 | `/admin/team/plugins` | 仅管理员可发布市场插件和新版本、查看版本历史、下载含已下架在内的市场版本、上架与下架。无成员安装或凭据入口 | `integrations/AdminPluginsPage.tsx` |
| 服务 | 运营看板 | `/map` | 平台用户的默认首页，侧栏标注「待建设」。顶部直接展示全部环境的指标卡。同步、数据集预览、广告活动管理和导出均为本地模拟。导出只提示加入队列。刷新或离开页面后恢复示例数据 | `dashboard/`、`apps/web/signal/` |
| 顶栏 | 作战地图 | `/map#条目` | 在当前平台页面上打开弹窗。看板保留可分享的地图锚点，其他页面保留原有地址。旧书签和平台搜索可直接打开对应内容。整列限宽 1180px 并居中；版式参照变更知识地图，一行一个分区，左侧竖排类别条、右侧淡底模块里平铺条目：岗位使命（`#overview`，模块 `#role-mission`、`#role-duty`、`#role-boundary`、`#role-partner`）、工作地图（`#work`，大类 `#work-cN`、小类 `#work-sNN`）、领域地图（`#domain`）、成长路径（`#growth`）；页头搜索使用浮层，输入后按分区列出结果，点选后滚动并高亮对应条目；条目点开居中详情，资料入口与出处都收在详情里；未配置时使用上述内置地图，发布后按团队的分区、模块和条目展示，不配侧栏二级菜单 | `map/` |
| 服务 | 数字员工 | `/digital-employee` | 正式聊天页，不配侧栏二级菜单；左栏名册按助手组织（自己的与他人共享的已启用助手），每位助手名下可有多个会话，可新建、重命名、删除；中栏为持久消息、发送框与多问题 ASK 表单，右栏展示带未归档数量的会话记录、会话工作空间文件树和仅本人可见的助手配置表单（窄屏使用抽屉，目录访问沿用助手权限）；支持增量事件轮询、回答 ASK、停止任务、回复中排队发送、草稿与地址栏 `?c=<会话 id>` 同步；失败或被停止的最后一条回复可一键重试，单条回复与整段对话可复制（`copyText` 回退，整段导出 Markdown），其它会话结束或待答时弹出带「查看」的提醒，空名册显示三步「开始使用」清单 | `digital-employee/` |
| 服务 | 日程管理 | `/todo` | 顶部标签切换项目总览（`#overview`）、项目任务（`#projects`）、项目日历（`#calendar`）和团队沟通（`#members`）。四个页签共用工作区的宽度与边距，外层保持可滚动并隐藏滚动条。项目总览的四个指标切换任务进展，任务折线和近七天交付清单使用全部可见范围。团队沟通提供站内私聊，支持文字、图片、文件及双方可见的任务引用。私聊接口见 `admin/team-chat.ts`，消息和附件保存在 `smbot_team_chat.db`。项目清单切换我的任务（`#mine`）、全部任务（`#projects/all`）和单个项目（`#projects/项目ID`），按账号记住上次选择。单项目的甘特图、动态、资料分别追加 `/timeline`、`/history`、`/files`，任务详情再追加 `/任务ID`。原 `#标签/项目ID/任务ID` 深链仍可用。`coordination.ts` 负责视图地址、里程碑排期冲突、动态分组和资料查找，`drafts.tsx` 按账号和项目任务暂存当前标签页的进展。项目创建人管理生命周期、分工、拆分、一级任务里程碑和排期，可记录项目与父任务进展、维护父任务资料、恢复或取消空父任务。进度在 `admin/project-contract.ts` 逐层等权汇总，「已完成」仍可编辑，结项后只读。有效执行项负责人可看整个项目，仅推进本人任务及采纳交付物。项目动态和资料按项目归属，操作记录仅创建人可查。服务端接口见 `admin/projects.ts`，数据存入 `smbot_projects.db` | `projects/` |
| 服务 | 个人笔记 | `/notes` | 普通成员仅可查阅和编辑本人笔记。目录可切换列表与卡片，按账号在浏览器记住显示方式。目录按修改时间排序，可搜索标题、简介与内容，按类型筛选。卡片「更多操作」可修改标题和简介、归档或确认删除。归档库 `#archive` 支持查阅和恢复，归档期间正文只读。`#templates` 在目录上打开 14 个模板的分类卡片弹窗，`#new/<模板名>` 新建，保存后切换至 `#note/<笔记 ID>`。打开或新建笔记后，详情使用侧栏右侧的完整工作区，白板在关闭面板后填满可用宽度。文档使用 Tiptap，选区浮动栏可设置对齐、高亮和链接，段首 `/` 或左侧加号可插入标题、待办、表格和动态目录等内容块，六点手柄支持块操作及拖放排序，白板按需加载 Excalidraw。服务端 `admin/notes.ts` 提供 `/api/notes` 目录与 `/api/notes/:id` 详情，保存正文、修改信息与归档状态、删除均校验 revision，按会话账号隔离，写入 `smbot_notes.db`。详情单次读取以 8 秒为限，短暂网络或网关故障自动重试一次。超时或加载失败时显示重试和排查编号，`POST /api/notes/diagnostics` 仅接收同源普通成员的脱敏诊断信息 | `notes/` |
| 共享 | 开放社区 | `/community` | 一页；不配侧栏二级菜单，页内用标签页切换热点话题（`#hot-topics`）与优秀实践（`#best-practices`），标签与地址栏锚点联动、可后退。热点话题支持精选、热榜、最新，在标签同行提供关键词检索和来源筛选，列表支持翻图和音视频，列表和详情显示团队价值，详情（`#hot-topics/event/<id>`）按来源展示富文本、图片、音视频和原文。普通成员只读。优秀实践是团队成员互相分享做法的帖子区：提供双列图文与列表，按推荐、最新、热门浏览，可搜索案例、作者和附件，支持下载、点赞、收藏和评论；写帖子是富文本编辑器（标题、小标题、列表、引用、代码块、链接，可插入图片、音频、视频，支持粘贴与拖入），内容自动保存为只有作者可见的工作副本，点「发布」后所有同事可读，发布后再改的留在工作副本、点「发布修改」才更新读者看到的版本，作者可下线、重新发布或删除；标签下再分地址（`#best-practices` 列表、`/mine` 我的创作、`/saved` 收藏的案例、`/saved/materials` 收藏的资料、`/materials` 实用资料、`/new` 分享案例、`/weekly` 参与话题、`/post/<id>` 阅读、`/post/<id>/edit` 编辑），实现在 `community/best-practices/`；意见反馈已移到账户菜单里的弹窗（`components/FeedbackDialog.tsx`），旧 `#feedback` 深链回退默认标签 | `community/` |
| 共享 | 知识治理 | `/knowledge` | 知识库目录、个人建库与共享、文档管理、Wiki 协作、图谱、画廊与检索 | `knowledge/` |
| 共享 | 轻量应用 | `/apps` | 「我的应用」仅展示本人创建的应用并管理网页版本，「应用市场」展示所有成员已共享的应用。普通成员先创建私人空应用，再上传网页、预览和发布。已有表单、清单和 AI Hot 保留访问和维护入口；表单应用由成员配置字段，已共享后成员提交并查看团队记录，私人应用仅创建者可见可用；AI Hot 应用在详情页直接展示 AI Hot 最近 7 天的热点（复用 `GET /api/admin/community/hot-topics` 官方开放接口与 `HotTopicsPanel`，点击条目在新标签页打开 AI Hot 详情），不配置字段、不读写记录，运行类型创建后不可更改，作者可调整用途分类；详情地址为 `/apps?app=<应用 ID>`，刷新、浏览器后退与侧栏返回都保持目录/详情一致；关闭共享后，创建者仍可私人使用，曾提交记录的成员可查看和管理自己的历史记录但不能新增记录 | `shared-apps/` |
| 配置 | 事件中枢 | `/smart-routing` | 执行记录在每轮开始办理下展示模型尝试。分析未完成时从协助提醒或受阻事项查看原文、重新分析或补充意见。事件总览展示需介入、跟进中和收件摘要，可直接筛选待决策或受阻事项。按需打开「处理统计」查看指标、近 7 天、48 小时或 24 小时的处理动态。近期事项可直达进展，跟进列表支持状态筛选及跨页搜索。本人待办从列表进入处理，可采用方案或补充要求让助手续办，在「进展」中查看事项历程、复查时间、处理依据或关闭事项。「路由规则 → 编辑策略」与侧栏工作事项共用设置，由本人选择、启用超级助理，编辑处理原则与授权委派名单，接手未命中直接规则的消息，协助跟进受阻事项。手动规则和助理设置各自独立保存，带 revision。聊天「管理事件」和规则页「生成处理方案」共用核对、试跑与联合保存，保留手动授权。平台级决策和成果提醒优先在可见的超级助理对话中显示，其次在数字员工输入区上方显示。团队沟通不承载工作提醒。其余页面在桌面右下角或移动导航上方显示卡片。点数量查看队列，最小化、延后、收起与本人决定分开处理。本人可在「提醒设置」开启跨页自动弹出新决策，同账号的前台窗口协调展示，成功展示后其余事项留在队列。讨论绑定当前卡片，确认后才续办。规则页可描述需求，核对后加入规则草稿或助理原则。旧语义规则只读，加入原则不自动授权。策略编辑器提供场景模板、AI 优化和模拟测试。预览先匹配规则草稿，未命中时可按助理草稿模拟，不写入事项或执行记录。事件通道支持改名、暂停、查看本人密钥、主动轮换、投递测试样本和按样本建规则。规则可接收全通道或选择已收事件，自定义筛选才展开精确条件。规则编辑可存草稿，预演显示首条命中依据与预计任务去向。执行记录默认按消息追溯接收、重复、匹配、任务登记、实际输入、决策与回写，另可按运行查看。侧栏显示待办数，只调用本人启用的助手，不改变 WeLink 收发。见 `docs/guides/smart-routing.md` | `smart-routing/` |
| 配置 | 助手管理 | `/assistants` | 「我的助手」显示名称、描述、执行引擎、启用状态、模型列表、本人会话数和行内操作，待答显示在名称旁。模型数量取已同步目录，模型抽屉按需复用数字员工模型目录及其权限，详情可管理共享，统计位于列表下方。「我的电脑」优先展示影响已启用助手的电脑，行内提供排查连接、环境检测、改名和更多操作；关联助手数支持悬浮预览，详情有最近通信、版本和七日在线率。「我的通道」先展示已配置通道的连接和处理异常，按故障类型直达恢复位置。三个页签使用不同颜色的图标，同行最右为当前页的添加入口。通道筛选「已添加通道」和「异常通道」同行靠右，添加来源使用抽屉。卡片可配置、测试，停用先确认，保留近七天趋势。共享开关仅助手所有者本人的普通成员账号可操作。`/assistants#computers`、`/assistants#channels`、`/assistants#new` 分别打开电脑、通道页签和「添加助手」弹窗。页签返回保留清单状态，刷新保留当前页签 | `users/`、`channels/` |
| 配置 | 模型配置 | `/models` | 成员个人配置，`?tab=` 支持 chat、embedding、generation、voice、decision、search。预设与自定义服务、模型池和首选项由 `/api/models` 保存，`/api/models/probe` 仅供手动连接测试与获取模型列表。与助手上报的模型列表相互独立。 | `models/` |
| 配置 | 外部集成 | `/integrations` | 直接显示「我的插件」，市场、清单、详情沿用同一款插件的图标，按用途筛选或搜索，管理弹窗显示来源和版本，工具栏可上传个人插件及添加版本。从「插件市场」按分类、关键词、本人安装状态查找、下载并安装已上架插件。个人插件只有本人能下载。可手动切换版本、配置、启停或卸载本人的 Skill、MCP、声明式 HTTP 工具与组合包，按清单生成个人配置及调试表单，查询和清空个人调用记录，已安装小鲁班的成员从插件详情管理原有连接和 MCP 密钥，无分享入口。仅平台工作区可达（管理员访问时回到 `/admin/users`） | `integrations/` |
| 不在侧栏 | 会话记录 | `/sessions` | 页面不变，经 Ctrl+K「更多页面」可达 | `sessions/` |
| 不在侧栏 | 消息推送 | `/push` | 页面不变，经 Ctrl+K「更多页面」可达 | `push/` |

导航结构定义在 `lib/nav.ts`（分组、页内分区与图标），路由表与重定向在 `lib/router.ts`，侧栏渲染在 `components/app-sidebar.tsx`。页面与侧栏分包的懒加载和预取统一在 `lib/route-chunks.tsx`：`Login.tsx` 在开始输入时预取当前地址对应的页面和侧栏，扫码入口、灵动岛、省流量模式和 2G 连接跳过。已有会话时直接按授权路由加载。侧栏悬停或聚焦仍可预取目标页。预取失败不触发整页刷新（`main.tsx`）。看板先展示指标与图表，下方广告表格独立加载，连接弹层首次打开时加载。数字员工、日程管理与开放社区均不配侧栏二级菜单，点击后直接进入页面；数字员工旧 `#schedule` / `#materials` 锚点不再对应任何导航或占位分区。开放社区页内标签由 `community/CommunityPage.tsx` 渲染，标签与地址栏锚点的同步在 `hooks/use-hash-tabs.ts`：切换标签改写锚点并新增一条浏览历史，可后退，刷新与深链保持当前标签；同页再点侧栏入口时由壳层派发锚点事件（`lib/router.ts` 的 `needsAnchorNotify`）通知页面回到默认标签，运行期出现未登记的锚点（如「跳到主要内容」）不改变当前标签。页内不设页头（页面名在顶栏面包屑，只留读屏用的隐藏标题），标签图标按模块用主题里的语义色区分（热点话题 `warning`、优秀实践 `success`，按界面约定写成深浅色成对，页面里不写调色板色号）；切换标签时新面板原位淡入（200ms），首次进入不播；系统减少动效时缩短至 150ms（这块面板特意不被全局的减少动效规则压成即时）。深链刷新由 `apps/smbot/src/http/server.ts` 的 SPA 回退处理。

### 团队沟通（成员 `/todo#members`）

- `projects/team-chat/` 负责最近会话、项目成员、全部成员及私聊，空项目也可进入。`#members/账号` 定位当前联系人，`lib/team-chat-drafts.ts` 按当前账号与对方保留本标签页的草稿。桌面左右两栏等高并独立滚动，窄屏在会话列表和聊天间切换。`ProjectsPage` 向 `App` 同步当前页签，`decisionSlot.ts` 在团队沟通中仅允许已打开的超级助理承载工作提醒。发送成功使用服务端消息编号增量补取记录，保留已加载的聊天内容。搜索、文件与资料沿用侧边抽屉。平台所有启用的普通成员可互搜，没有独立的团队名单或项目授权。
- `lib/page-departure.ts` 在工作区挂载前跟踪整页离开，覆盖延迟加载。联系人和消息查询只在返回后继续仍有效的请求，已读回执重新检查可见范围，不重放发送操作。
- `lib/team-chat.ts` 在成员工作区定时更新网页在线状态及未读总数，进入聊天区后改取最近会话和当前联系人。后台标签页只保留低频总数心跳，整页跳转开始即中止请求和计时，取消离开时恢复，页面恢复、重回前台或网络恢复时刷新。侧栏「日程管理」、手机底栏「日程」及「团队沟通」共用未读数。打开会话先定位第一条未读。私聊的 `thread-sync.ts` 负责重试正文读取、暂停后台请求和检查回执时机。只有页面可见且窗口聚焦时才回写可见消息编号。按账号切换时清空旧状态。
- `admin/team-chat.ts` 的 `/api/team-chat/*` 以当前会话为准，按双方账号 ID 从 `smbot_team_chat.db` 读取消息。首次发信后双方才有最近会话。普通网页心跳和在线状态仅存在内存，私聊不触发数字员工或 WeLink。`team-chat-history.ts` 限定双方查找和引用消息。任务引用只存任务编号，发送和读取都验证双方项目可见性。保存附件必须明确指定位置，复用项目资料的写权限和请求去重。

### 轻量应用（成员 `/apps`）

- `shared-apps/SharedAppsPage.tsx` 与 `SharedAppCard.tsx` 负责「我的应用」和「应用市场」两个页签、搜索、分类筛选、卡片、历史记录入口和稳定链接。用途分类共用服务端纯模块 `shared-app-categories.ts`，`AppCategorySelect.tsx` 提供新建和基本信息中的分类选择。仅上传网页的运行态让 `App.tsx` 和 `workspace-header.tsx` 切换到通栏工作区。私人草稿预览用额外的 `draft` 参数，复制链接只保留 `app`。
- `AppBasicsForm.tsx` 负责新建网页，以及网页、旧表单和 AI Hot 共用的基本信息编辑。「我的应用」卡片底部的「…」菜单仅向作者提供编辑、开发、共享、复制链接和删除操作。`AppIconPicker.tsx` 负责选择预设、图标颜色和处理上传图片，`AppIcon.tsx` 统一卡片与预览。预设和上传的图标优先于应用包自带图标。`AppTrashDialog.tsx` 负责永久删除确认和升级前未到期旧应用的恢复。`SharedAppBuilderDialog.tsx` 只负责旧表单详情中的字段编辑。`WebAppDialogs.tsx` 负责开发弹窗、模板下载、上传与版本管理。`webAppZip.ts` 生成可再次上传的发布包。开发模板在 `templates/`，两种源码包都带 `AI.md`。`WebAppRunner.tsx` 负责加载、撤权和更新提示，`WebAppFrame.tsx` 是唯一网页隔离容器。内置应用沿用原表单和 AI Hot 详情。
- `sharedAppsApi.ts` 对接 `/api/admin/shared-apps`。服务端 `admin/shared-apps.ts` 校验成员和归属，`shared-web-package.ts` 校验 HTML 与 ZIP，`shared-web-versions.ts` 在 `shared-apps-store.ts` 的事务中保存和切换版本。目录不返回网页正文，草稿与历史仅作者可管理。

### 数字员工页文件（`digital-employee/`）

| 文件 | 职责 |
|---|---|
| `DigitalEmployeePage.tsx` | 页面壳：组合下面三个 hook，桌面三栏与窄屏单栏切换，右侧标签按当前助手统计未归档会话，仅本人启用的 ACP 助手显示工作空间，复用 EmployeeFiles 目录树，重命名 / 删除对话框的开关与提交 |
| `EmployeeRail.tsx` | 桌面助手列表与会话栏的宽度约束、拖动与键盘调整、按侧保存和恢复默认值 |
| `useEmployeeCatalog.ts` | 读取平台模型目录，手动刷新、补齐未知档位和取消等待，提供运行时技能与压缩能力 |
| `EmployeeTools.tsx`、`employeeModelMenu.ts` | 服务商分组、模型和思考深度选择、附件与压缩入口 |
| `ContextRing.tsx` | 发送按钮旁的上下文用量、悬停与点击详情、压缩操作 |
| `EmployeeAvatar.tsx`、`EmployeeMenu.tsx` | 动态头像与上传、助手增改、个人偏好、移动到分组和行菜单 |
| `EmployeeSearch.tsx`、`useMessageWindow.ts` | 全局和会话内搜索、结果翻页、历史窗口定位与高亮 |
| `EmployeeBranches.tsx` | 构建当前会话的分支树，切换分支或跳回分叉点 |
| `employeeExport.ts`、`employeePdf*.ts` | 获取会话快照，生成 Markdown、PDF、Word、Excel 或 JSON 下载。两端的报告与会话导出共用 PDF 分页、字体、图表、流程图、公式和表格排版 |
| `components/ai-content/AIContent.tsx`、`MessageFile.tsx` | 共用回复正文，附件预览和下载仍由数字员工管理 |
| `../daemonProgress.ts` | 数字员工会话和「我的电脑」共用的 Daemon 升级阶段与传输百分比。预览遇到升级切换时由 `workspaceRead.ts` 等待并重试只读请求。 |
| `Deliveries.tsx` | 本人会话回复下的交付文件卡片，读取云端状态、触发保存、定位到工作空间。宽屏右栏查看已存云端的同路径交付版本，目录编辑保留在数字员工模块。 |
| `QuestionRail.tsx` | 按提问轮次显示刻度、预览和滚动定位 |
| `EmployeeSettings.tsx`、`useEmployeeSettings.ts` | 本人助手的配置侧栏与抽屉、默认模型和思考深度、运行环境下方的归档入口，处理配置草稿、放弃确认、带版本的工作区或身份提交与头像更新 |
| `EmployeeConfig.tsx` | 只读展示目标电脑上的 Skills 和 MCP 服务，按预设能力显示，合并 DeepSeek 运行时技能 |
| `useEmployeeWorkspace.ts` | 名册、会话列表、当前选中、已读位置、首次加载与低频刷新；地址栏 `?c=<会话 id>` 同步（挂载时读一次，首次加载完成前不改地址栏），再次点侧栏入口回到名册首页 |
| `useReplyScroll.ts` | 正文增长时跟随底部、用户上翻时暂停、实时窗口裁剪时保持位置 |
| `useMessageWindow.ts` | 聊天区双向分页、可见消息定位、窗口裁剪与返回实时页 |
| `useEmployeeStream.ts` | 消息快照、增量事件轮询（只在 `running` / `waiting_input` 时）、发送、排队发送、ASK 回答、停止、重命名与删除、复制整段对话；切换会话丢弃过期请求；其它活动会话存在时前台每 5 秒刷新列表并产出跨会话提醒。只依赖 `useEmployeeWorkspace`，不反向依赖 |
| `useEmployeeDrafts.ts` | 输入草稿与旧版待发内容按用户名存 `sessionStorage`，新队列通过消息快照与事件接口从服务端恢复 |
| `employeeRoster.ts` | 名册纯函数：启用状态筛选、排序（置顶助手 → 待我回答 → 有未读 → 最近活动）、搜索、能不能对话的判定与只读文案 |
| `employeeInbox.ts` | 已读位置、未读判定、摘要文本与时间分组的纯函数 |
| `employeeSetup.ts` | 空名册「开始使用」清单纯函数：只由工作区视图推导三步状态与直达动作，不触发环境检测或任何目标机 RPC |
| `EmployeeContacts.tsx` | 名册和历史分栏：搜索、助手行、右侧当前助手的独立会话列表（隐藏滚动条，摘要旁显示状态）；助手全部停用时显示「去助手管理」，没有任何助手时显示「开始使用」清单（链接 `/assistants#computers`、`/assistants#new`），取不到工作区视图时回退原空态。文件名沿用约定守卫白名单，不改名 |
| `DigitalEmployeeView.tsx` | 对话区：会话头（状态、模型和新建会话）、聊天区右键或长按菜单（灵动岛沿用顶栏菜单）、消息流、引用、从消息创建分支、最后一条失败 / 停止回复下的重试、单条复制（`copyText`）、只读横幅、排队卡、发送框及各数据区三态 |
| `MobileConversation.tsx` | 手机网页的长提问折叠与定位展开、顶栏会话菜单、桌面记录冲突和同步设置。消息原文、发送限制和同步操作仍由 `DigitalEmployeeView.tsx` 提供 |
| `ConversationDialogs.tsx` | 重命名会话的 `Dialog` 与删除会话的 `AlertDialog` |
| `AskForm.tsx` | 多问题 ASK：文本、单行字符串、数字、布尔、单选与多选；必填和有限数值校验，统一提交 `answers: string[][]` |
| `digitalEmployeeApi.ts` | 全部接口路径、请求体与响应类型；路径 ID 编码和中文错误归一 |
| `digitalEmployeeFlow.ts` | 消息幂等去重、会话排序与合并、状态映射、ASK 答案与多选顺序、时间格式化、接续提示识别、标题校验、重试原文推导、跨会话提醒去重、对话 Markdown 生成等纯函数 |
| `digitalEmployeeController.ts` | 不依赖 React 的页面逻辑：已读位置与草稿的读写、地址栏参数、消息快照的对账与合并；hook 只做状态与副作用 |

搜索用 `POST /search`，历史定位用 `GET /conversations/:id/messages?around=<消息 id>`，分支用 `POST /conversations/:id/branch`。

接口统一位于 `/api/admin/digital-employee`：`GET /agents` 返回当前成员可见的助手（自己的与他人共享的，带启用状态与电脑在 / 不在）；`GET/POST /conversations` 读取与创建会话，`PATCH` / `DELETE /conversations/:id` 重命名与删除；`GET/POST /conversations/:id/messages` 读取持久消息与发送文本；`GET /conversations/:id/events?after=<id>` 返回增量消息、ASK、状态和错误；`POST /conversations/:id/asks/:askId/answer` 提交结构化答案；`POST /conversations/:id/cancel` 停止当前任务。消息发送携带 `clientMessageId` 做幂等去重。ASK 问题含 `type`、`options`、`multiSelect`，单选/文本/数字/布尔每题最多一个字符串答案，多选按选项定义顺序返回多个值，未回答的选答题为空数组。重试和复制不需要新接口：重试复用消息发送接口，复制前端用带回退的 `copyText` 和现有消息 / 提问数据完成。

旧版 AI Hot 时间轴的数据区域自己负责三态：首次加载按真实版式铺 5 张时间轴骨架卡（左侧日期轴、右侧卡片）；出错时就地提示并可重试（固定短标题加原因说明，首载失败时数据区只有这一条提示；重试期间提示保持挂载、按钮禁用带加载指示，焦点不丢）；翻页时保留旧时间轴与分页，旧内容变淡，分页高亮跟随请求中的页（失败后也停在该页，重试即重发该页），翻页成功后回到时间轴顶部并把焦点交给第一个日期标题（失败时回到顶部并聚焦错误提示），改每页条数回到第 1 页。空页保留分页与返回路径，文案区分整站无内容与本页无内容。数据到达时整块淡入一次（200ms，只动透明度；系统减少动效时 150ms），首次到达不重复淡入（交给标签面板的揭示动效），不逐项飞入。数据区常驻一条读屏状态文案，按状态播报「正在加载」「已加载第 N 页，本页 M 条」「暂无热点话题 / 第 N 页暂无内容」，显示的是缓存数据时一并说明；错误由 Alert 自己播报，状态文案不重复。页脚在总数已确认时显示「第 N / M 页，共 T 条」，未确认时只显示「第 N 页，更早的内容翻页时加载」，且分页只开放到「当前页 + 1」这一前沿（末页按钮即再翻一页），不暴露估算出来的深页；显示的是上次取到的数据时另起一行说明。

团队热点从 `GET /api/community/hot-topics` 读取已发布列表，按事件 ID 查看详情，媒体经过同一权限校验并支持 Range。服务端 `topics/` 由两个监听入口共享。管理员使用 `/api/admin/team/hot-topics`。

历史轻量应用和显式回退使用原有链路：前端 → `GET /api/admin/community/hot-topics` → AI Hot 官方开放接口 `GET /api/v1/items`（`mode=all`、最近 7 天、时间线顺序、每页 100 条、游标翻页），实现在 `apps/smbot/src/admin/hot-topics.ts`。对方禁止程序读取网页（也禁止伪造身份规避），所以不解析它的页面；请求只发给官方接口主机、不跟随重定向，请求头只有 `accept` 与条件请求用的 `If-None-Match`。后端在内存里按游标顺序缓存上游各页（不落盘），需要多少条就沿游标取到够为止：按累计的有效条目数判断深度，中途失败保留已取到的页、下次接着取。缓存 5 分钟内直接复用；过期后先带 `If-None-Match` 确认第一页，内容没变（304）则整条缓存继续有效，有变化才另起新链沿新游标取到所需深度（被替换的旧链留给深页兜底，直到新链不比它浅）；对方要求每次重新确认（`no-cache` 或 `s-maxage=0`）时不留新鲜期。所有调用排队串行，合并并发取数；设滚动一小时的上游请求上限（默认 60 次），收到 429 / 503 按 `Retry-After` 冷却，其它上游报错后冷却 10 秒。取不到新数据时回退上一份数据并标记 `stale`，没有缓存才返回 503。缓存过期后翻到很深的页要沿新游标重走（最多 20 次请求，仍受小时预算约束），最多提供 2000 条。未翻到数据末尾时 `totalExact` 为 `false`，`total` 只是上限估计。条目里的 `attribution` 与 `originalUrl` 随接口透传但界面不显示（对方条款对组织内部使用不强制界面署名，只要求保留机器可读的来源信息）。

### 开放社区页文件（`community/`）

| 文件 | 职责 |
|---|---|
| `community/CommunityPage.tsx` | 页内标签、地址栏锚点联动、切换标签的揭示动效；热点话题标签与 `TeamNews` 的排序、更新时间、关键词和来源同排，优秀实践标签与列表导航、案例操作或编辑操作共用一行，下面挂 `BestPracticesPanel` |
| `community/hot-topics/TeamNews.tsx` | 成员列表、筛选、详情与受控媒体 |
| `community/hot-topics/Flowchart.tsx`、`components/diagram/` | Mermaid 流程图预览、放大与本地绘制 |
| `community/hot-topics/NewsAdmin.tsx`、`NewsSettings.tsx`、`NewsControls.tsx` | 管理端、设置表单与通用查询控件 |
| `community/hot-topics/HotTopicsPanel.tsx` | 旧版 AI Hot 数据区域的容器：请求、翻页与每页条数状态、三态切换、过期请求丢弃、翻页后回到顶部并移交焦点、读屏状态文案 |
| `community/hot-topics/HotTopicsList.tsx` | 列表与分页的展示组件（无状态）：按日期分组后的整体版式、单条动态卡片与整卡外链、空页与分页 |
| `community/hot-topics/HotTopicsTimeline.tsx` | 时间轴布局：左侧日期轴、右侧按浏览器本地日期分组的卡片流 |
| `community/hot-topics/HotTopicsStates.tsx` | 首载的 5 张时间轴骨架卡、错误提示与重试、空态 |
| `community/hot-topics/hotTopicsApi.ts`、`hotTopicsFormat.ts` | 接口类型与请求函数；时间、评分、徽章、页脚说明与读屏播报文案的纯函数 |
| `community/hot-topics/hotTopicsMotion.ts` | 数据到达时的淡入类串 |

优秀实践（`community/best-practices/`）是普通用户写帖子、发帖子、读帖子的完整链路。地址在标签下再分子路径（`bestPracticesRoute.ts` 解析）：`#best-practices` 全部帖子、`/mine` 我的创作、`/saved` 收藏的案例、`/saved/materials` 收藏的资料、`/materials` 实用资料、`/new` 分享案例、`/weekly` 参与话题、`/post/<id>` 阅读、`/post/<id>/edit` 编辑；新建的帖子保存后用 `history.replaceState` 换成编辑地址，不新增浏览历史。作者编辑的始终是工作副本（草稿），读者只读到上一次发布的版本；草稿与已发布版本不一致时，作者在阅读页看到的是发布版本并有一条说明。保存的时序统一在 `postSaveFlow.ts`：1.5 秒防抖、单飞、同一篇帖子在别处被改过（409）时停下自动保存并由作者决定是否重新加载。

| 文件 | 职责 |
|---|---|
| `best-practices/BestPracticesPanel.tsx` | 按地址切换首页、创作、收藏、撰写、话题投稿、阅读和编辑，切换列表时回到顶部，返回原列表时由 `useListScroll.ts` 在数据到达后复位 |
| `best-practices/bestPracticesRoute.ts` | 地址解析与生成（纯函数） |
| `best-practices/PostListPanel.tsx` | 案例流（推荐、最新、热门 / 我的创作 / 我的收藏）、话题、作者与资料栏，排序、搜索、场景与排列集中在列表工具栏，搜索防抖与过期请求丢弃、分页、每页条数、创作状态筛选与行内操作请求 |
| `best-practices/MaterialsPage.tsx` | 首页三份推荐、资料目录与管理列表。普通成员查看来源、独立收藏和下载，管理员管理精选与置顶。 |
| `best-practices/PracticeSaves.tsx` | 收藏分类、计数与附件收藏操作，按案例和附件标识调用 `/api/community/material-saves` |
| `best-practices/PersonalPractice.tsx` | 我的创作和我的收藏共用的紧凑图文行，按发布状态显示操作、下线与删除确认、收藏附件和阅读入口 |
| `best-practices/CaseArticle.tsx` | 阅读和预览共用的案例标题、摘要、封面、正文与配套附件 |
| `best-practices/PostDetail.tsx` | 阅读页：相关阅读、阅读进度、评论与回复、本人评论删除、返回来源列表、首载骨架、不存在或无权查看的空态、作者可见的状态说明与操作入口、复制链接 |
| `best-practices/PracticeElements.tsx`、`practice.css` | 案例封面、场景选择、作者、点赞收藏、附件下载与交互动效 |
| `best-practices/PracticeUploads.tsx` | 封面与附件选择、上传进度、重试和移除 |
| `best-practices/PostBody.tsx` | 正文的只读渲染（纯函数）：按结构逐节点渲染，站外图片与可执行地址不渲染，正文文字不当 HTML |
| `best-practices/PostEditorPage.tsx` | 写帖子与编辑页：加载、自动保存、发布、更多操作内的下线与删除确认、版本冲突处理、离开页面前的提醒 |
| `best-practices/PostEditor.tsx` | 富文本编辑器（Tiptap）：工具栏、链接弹层、文件的粘贴与拖放入口、上传任务的启停与失败处理 |
| `best-practices/postEditorNodes.ts` | 编辑器扩展与节点视图：图片、音频、视频、上传占位块、标题（默认二级） |
| `best-practices/postEditorUpload.ts` | 占位块的位置计算、上传任务的登记与对账、点击后的重试或移除（只依赖编辑器结构，不碰 DOM） |
| `best-practices/postDoc.ts`、`postSaveFlow.ts`、`postUpload.ts`、`postsApi.ts`、`postFormat.ts` | 正文的紧凑格式与发布前检查、保存时序、媒体种类判定与上传、接口请求、状态文案（均为纯逻辑） |
| `best-practices/postContentStyle.ts` | 正文排版：阅读页与编辑器共用一份（`DESIGN.md`「排版」里的长文阅读区例外），以及媒体块与上传占位的样式 |
| `best-practices/PostConfirmDialog.tsx` | 下线与删除的确认弹窗：说明后果，失败时弹窗留着并显示原因 |

服务端实现在 `apps/smbot/src/admin/community.ts`（接口：`/api/community/posts` 与 `/api/community/media`，只有作者能读写自己的草稿，读者只能读已发布的版本）、`community-store.ts`（SQLite 升级、草稿与发布版、互动、文件配额与清理）、`community-extras.ts`（案例资料和附件校验）和 `post-doc.ts`（正文的结构校验，与前端 `postDoc.ts` 同一口径，由 `postDocContract.test.ts` 用真实编辑器结构做契约测试）。

| 旧地址 | 当前去向 |
|---|---|
| `/` | `admin` 进入 `/admin/users`，平台用户进入 `/map` |
| `/admin`、`/admin/users` | `admin` 进入 `/admin/users`，平台用户返回 `/map` |
| `/map` 等平台页面地址 | `admin` 回到 `/admin/users`；平台用户照常进入 |
| `/overview`、`/schedule`、`/system` 及未知业务路径 | `/map`（`admin` 回到 `/admin/users`） |
| `/roles`、`/users` | `/assistants#channels`（`admin` 回到 `/admin/users`） |
| `/community#feedback` | `/community` 默认标签（热点话题）；意见反馈已移至账户菜单弹窗 |

## 知识治理（成员 `/knowledge` 与管理员 `/admin/knowledge`）

两个页面共用 `knowledge/` 目录，接口与状态互不相通。产品口径、权限与隐私边界、部署与回退见 `docs/guides/knowledge.md`，环境变量见 `docs/guides/configuration.md`。真实 WeKnora 隔离联调覆盖四个页签，Windows 真机和正式入口待验证。

### 知识治理页文件（`knowledge/`）

| 文件 | 职责 |
|---|---|
| `knowledge/KnowledgePage.tsx` | 成员页状态、切库隔离、上传与检索 |
| `knowledge/Catalog.tsx`、`catalogFlow.ts`、`catalogSession.ts`、`KnowledgeControls.tsx` | 知识库列表和卡片、右侧回收站抽屉、类型与权限筛选、建库、创建者编辑库信息、共享、删除与回收站恢复，协作者退出共享，按账号保存星标、搜索词和排序 |
| `knowledge/Reader.tsx`、`DocumentList.tsx` | 切库、文档、Wiki、图谱和画廊页签、阅读编辑、文档表格与窄屏列表 |
| `knowledge/DocumentQuality.tsx`、`ProcessingTimeline.tsx` | 元数据和摘要修订、取消解析、处理记录和阶段诊断 |
| `knowledge/DocumentSheet.tsx`、`DocumentContent.tsx`、`Rebuild.tsx` | 文档详情抽屉、原版预览（复用 FilePreview）、图文阅读、分块、失败诊断与重建确认 |
| `knowledge/Documents.tsx`、`ImportDialog.tsx`、`BatchActions.tsx`、`detailFlow.ts` | 文件树、筛选、导入队列、批量管理 |
| `knowledge/Directory.tsx`、`FileTags.tsx` | ReUI 文件树、目录改名、标签管理与批量打标 |
| `knowledge/WikiReader.tsx`、`WikiManager.tsx`、`WikiGraph.tsx`、`graphFlow.ts` | Wiki 目录、正文编辑、版本恢复、页面关系图谱与来源回查 |
| `knowledge/Gallery.tsx` | 画廊筛选、连续加载、跨批预览、来源回查与临时图片地址回收 |
| `knowledge/Overview.tsx` | 管理员工作区与模型诊断、数据统计 |
| `knowledge/MemberViews.tsx` | 成员页的展示部件（无状态）：知识库表、选中库的框架、检索面板、资料面板；各数据区自带骨架、可重试的错误与空态 |
| `knowledge/MemberDialogs.tsx` | 成员页的弹窗：上传到共享库前的可见范围确认、删除的危险确认 |
| `knowledge/memberApi.ts` | `/api/knowledge` 的接口封装与响应归一；只认同源登录会话，请求一律 `no-store`，服务端随错误返回的说明不进界面 |
| `knowledge/memberFlow.ts` | 成员页纯逻辑：文件与检索词校验，状态与文案映射，错误文案，请求代次 |
| `knowledge/memberFiles.ts` | 调起系统文件选择框、把取回的原文交给浏览器保存 |
| `knowledge/AdminKnowledgePage.tsx` | 管理员页：共享库列表与状态徽章、新建与授权的入口、三态 |
| `knowledge/AdminKnowledgeDialogs.tsx` | 管理员页的弹窗：新建共享库、成员授权（含可搜索的添加成员选择器） |
| `knowledge/adminKnowledgeApi.ts` | `/api/admin/knowledge/libraries` 的接口封装、列表归一与错误分类；返回不合契约时整份列表不显示 |
| `knowledge/adminKnowledgeFlow.ts` | 管理员页的 reducer 与纯函数：授权草稿、版本号、冲突与待核对的锁定 |

数据链路只有一条：前端 → `/api/knowledge/*`（成员）或 `/api/admin/knowledge/libraries*`（管理员）→ `apps/smbot/src/knowledge/` → WeKnora。服务端的 `upstream.ts` 是上游客户端，`store.ts` 是本地登记，`service.ts` 负责授权与状态，`routes.ts` 是路由；经 `http/server.ts` 装配，只挂在提供后台页面的那个监听上，不挂在管理 API 与回调监听上，浏览器不直连上游。

成员接口包含建库、共享、资料、文章、移动、目录改名、标签、检索、Wiki、图谱与画廊。管理员使用 `/api/admin/knowledge/overview` 和 `/api/admin/knowledge/libraries`。路径与请求格式见 `apps/smbot/src/knowledge/routes.ts`。

- **授权是逐接口的**：所有知识接口只认浏览器登录会话，带 `Authorization` 头一律 `session_required`；成员接口要角色 `user`，管理接口要 `admin`。这是账号管理之外另一套按角色与资源归属逐次校验的接口，其余后台业务 API 的口径不变。
- **安全入口**：支持 HTTP 与 HTTPS，可用 `SMBOT_WEKNORA_UI_ORIGIN` 固定入口，校验同源、登录和角色。知识治理不新增监听或端口。
- **登记**：写 `data/smbot_knowledge.json`（isolated 在 `data/smbot-dev/`），原子写，存储库映射、类型与授权；损坏时知识治理整体 fail-closed（503），其余功能照常。共享库的新建与授权变更写 `logs/admin-audit.jsonl`，私人库的任何操作不进审计。
- **界面口径**：成员目录用 Card，文档列表用 Data Grid，管理员页沿用 Frame。弹窗用既有 Dialog、AlertDialog，不新增入场动效；资料与结果分别显示空态、骨架、可重试错误。管理员界面上的「可读 / 可管理」对应成员的「仅查看 / 可编辑」。

## 团队配置（管理员）

- 登录页面与作战地图共用 `team/TeamPage.tsx` 的居中布局、读取和保存逻辑。旧链接 `/admin/team` 和 `/admin/team#login` 转到登录页面，`/admin/team#map` 转到作战地图。地图内容仅通过 CSV 文件更新，`team/mapCsv.ts` 负责导出、读取和校验。操作栏下方直接展示已发布地图，待发布文件使用独立弹窗预览。两份地图的 DOM 标识隔离，避免搜索与焦点串到另一份地图。`map/configured.ts` 为预览、成员地图与搜索生成同一版式。内置条目的详细资料按固定标识引用，可关闭。
- `lib/team-name.ts` 接管入口 HTML 预先发出的公开名称请求，重新聚焦时重新读取 `GET /api/auth/team-name`。地图 `GET /api/team/map` 要求登录并完成首次改密。`GET/PATCH /api/admin/team` 只允许管理员浏览器会话，每次带 revision 保存名称或发布地图。校验和存储见 `apps/smbot/src/admin/team-contract.ts` 与 `team.ts`。
- 团队名称预览标记未保存状态，通过站内导航离开草稿会要求确认。地图发布确认同时展示当前与候选范围，按条目标识统计新增和移除。实践话题编辑区预览保存后立即生效和下一次轮换的话题。

## 工作区壳层与账户

壳层沿用 `apps/web/src/components/ui/sidebar.tsx`（ReUI 风格下的 shadcn Sidebar）提供的 inset 工作区，`components/workspace-shell.tsx` 管理侧栏宽度和开合状态。登录后，`components/app-sidebar.tsx` 与当前页面并行加载。账户入口在侧栏左下角（头像与显示名单行居中，右端为横向三点。桌面菜单向右展开并对齐底边，移动侧栏内向上展开），搜索在侧栏工作区名称下方，启用时超级助理卡片常驻账户上方，平台顶栏右侧依次为作战地图和「切换主题」。管理员顶栏仅提供「切换主题」。账号角色决定可进入的工作区。访问需要另一角色的链接时，返回当前账号的默认页，并提示需要的账号类型（规则见 `lib/router.ts`）。用户选择「切换账号」后，退出当前会话并保留原链接，重新登录时再次校验角色。管理员工作区不显示面向平台页面的搜索。现有控件与业务封装优先复用，不另建第二套壳层。管理员工作区判断以 `lib/nav.ts` 的 `ADMIN_WORKSPACE_PATHS` / `isAdminWorkspaceRoute` 为单一来源，`App.tsx`、`app-sidebar.tsx`、`workspace-header.tsx` 三处共用；侧栏「反馈管理 / 用户反馈」入口显示待处理计数徽章。

账户菜单顶部显示头像、显示名与角色徽章，下一行显示登录账号。菜单包含用户信息、修改密码、意见反馈、灵动岛与退出登录。`components/profile-dialog.tsx` 通过 `PUT /api/auth/profile` 只更新登录者本人的头像或显示名。登录名保持不变，显示名默认取管理员录入的姓名，没有姓名时取登录账号。`components/account-avatar.tsx` 统一渲染侧栏、菜单、弹窗预览、社区作者与评论者、项目成员、应用共享人和管理端成员信息。业务接口按账号 ID 关联当前头像，返回的 avatarRef 为本人标记、预设名或上传图片版本。本人标记从 App 的 CurrentAvatar 读取，其他成员的图片经登录会话从 /api/member-avatars/:revision 读取。头像默认用显示名首字，可选择 6 款卡通头像或上传图片。浏览器将图片居中裁剪为 112 × 112 的 PNG，后台校验后保存在运行数据目录的 `profile-avatars/` 下。账号只记录头像类型和版本，修改和恢复默认都校验 `revision`，首次设置传 `null`。意见反馈对管理员与平台用户都可见，打开的是 `components/FeedbackDialog.tsx`（写反馈 / 我的反馈 / 截图预览三个视图，规则在 `lib/feedback.ts`，接口在 `lib/feedbackApi.ts`）；弹窗由 `App.tsx` 持有开关，关闭后焦点交还账户入口。

### 手机访问

普通成员从账户菜单「用户画像」下方的「远程控制」打开 `components/remote-access-dialog.tsx`。`lib/mobile-access.ts` 仅将当前数字员工会话编号放入扫码地址片段。`App.tsx` 在 `/mobile-login` 直接显示账号密码登录页，成功后按角色替换地址，仍由数字员工校验会话归属。`components/mobile-navigation.tsx` 在成员窄屏底部提供「数字员工」「项目」「笔记」「更多」，前三项复用工作区跳转和离开前检查，更多打开原导航抽屉。管理员导航保持不变。

### 超级助理

普通成员从左下角账户菜单「远程控制」下方的「超级助理」或聊天窗的「超级助理设置」（浮窗在「更多操作」，宽屏全屏在左下角）进入 `/personal-assistant`。与用户画像一样，该页不列入侧栏或全局搜索。助手管理和事件中枢的处理设置独立。`assistant/AssistantSettingsPage.tsx` 负责个人偏好及学习管理，由 `assistant/SettingsNavigation.tsx` 定义分区与地址锚点。常规设置、团队私聊、长期记忆、个人技能共用草稿和保存操作。`assistant/GeneralSettings.tsx` 展示名称预览、主备模型和临时只读。`assistant/useSettingsSpace.ts` 负责加载与返回后的版本检查，`assistant/settings.ts` 计算变更分区及保存指令。自主反思、已学技能单独提交，学习效果只读。复用 `/api/personal-assistant` 和原有版本校验。`components/assistant-session.tsx` 按登录账号在设置页与聊天窗之间同步临时只读、保存结果和来源对话跳转。

`components/computer-actions.tsx` 管理输入框「我的电脑」、手动操作、对话操作卡和逐机权限。操作卡显示环境检查和服务端判定的失败原因，只有成功或服务端明确可修正的结果才触发续办。选择目标后由对话工作区写入草稿，发送后按各台配对的授权执行。新配对在 `users/AcpPairingDialog.tsx` 明示授权，既有电脑可从操作卡一次授权。`users/AcpSetupDialog.tsx` 在本人电脑菜单提供同一权限入口。配对与撤销仍归助手管理，超级助理使用成员会话查询、提交和核对操作。

`components/results/` 负责会话内成果列表、图表和表格提取、文本与数据对比。超级助理由 `components/assistant-chat/AssistantResults.tsx` 关联当前会话的消息与工作文件，数字员工由 `digital-employee/EmployeeResults.tsx` 关联消息与交付记录。两端各自提供版本 ID、原消息定位、追问和受保护的预览地址。列表仅按需读取会话，关闭后释放，不维护全局副本。

`components/file-preview/ReportReader.tsx` 提供两端 Markdown 成果的目录、搜索和阅读位置。`ReportSources.tsx` 展示所选版本的输入与原件，超级助理通过 `personal-assistant/report-source.ts` 查历史和工作文件，数字员工通过 `Deliveries.tsx` 按交付消息定位。

`components/assistant-artifacts.tsx` 按回复中的文件 ID 显示个人成果和历史版本。`personal-assistant/artifacts.ts` 负责本人版本、归属和请求关联。`components/file-preview/` 提供两个聊天入口共用的卡片、文档预览、只读加载与 PDF 渲染。各业务模块负责生成经授权的预览和下载地址。

`components/assistant-chat/AssistantWorkspace.tsx` 管理「＋ → 工作文件」和全屏文件栏。服务端开启个人目录后，`FolderPanel.tsx` 在原附件旁提供个人目录、历史版本和回收站，`FolderDialog.tsx` 负责新建、上传、整理、编辑、移入回收站与还原。旧加密文件只在成员明确另存时生成独立副本。`folder.ts` 向 `/api/personal-assistant/folders` 提交相对路径和版本，聊天可选一个文件或目录，文档复用 `DocumentIntake.tsx` 选页。`AssistantTurn.tsx` 显示执行过程和单次变更确认，`FolderOutputs.tsx` 按版本预览、下载和定位成果。开启临时只读时设置页一并取消个人目录待确认计划。

`components/personal-assistant.tsx` 展示团队私聊的纯文本确认预览，通过助理状态接收本人未读摘要并跳转原会话。`personal-assistant/team-chat.ts` 负责按本人点名查私聊及准备发送，`chat-digests.ts` 按收件人设置和新消息编号分批概括，摘要不写入助理对话。另行开启「自动拟回复」后，同一次模型调用可参考该会话近期文字。`personal-assistant/chat-style.ts` 按会话筛选本人输入和已发送的改稿，统计个人表达习惯。`components/assistant-chat-replies.tsx` 展示摘要与可编辑草稿，核对原发件人后确认或丢弃。新消息使双方的旧稿失效，已读只清理摘要。

`components/office/` 负责本地导出。`documents.ts` 从当前报告或数字员工可导出会话提取内容，`word.ts` 与 `workbook.ts` 生成可编辑文档和原生类型工作表。`images.ts` 复用 `employeePdfChart.ts` 的绘图布局和 `employeePrintColors.ts` 的打印配色。流程图仅接收本地绘制结果，分析图复用 `plotExport.ts` 的 SVG。

`components/ai-content/TableView.tsx` 的 `TableDialog` 负责两端聊天、报告、图表数据和分隔文本预览的分析入口。`ExpandedTable`、`TableControls` 和 `AnalysisChart` 共用 `tableAnalysis.ts` 计算结果。分析状态仅在当前窗口内有效，不写回消息和报告。`plotExport.ts` 共用图形导出。

`components/ai-content/DataChart.tsx` 在两种聊天中展示数值图表。`assistant-sources.tsx` 接收服务端按会话和请求核对的项目、任务及简报引用。项目链接仍进入日程管理，事项决策沿用 `Timeline`，事件成果版本进入原任务。个人报告通过 `file-preview/FilePreview.tsx` 导出选定版次和来源摘要。`employeePdf.ts` 按需加载，数值图和附录共用校验后的数据，流程图沿用聊天的隔离渲染器。

`components/assistant-briefs.tsx` 归属「工作事项 → 工作简报」。「事件总览」工具栏通过 `components/assistant-briefs-drawer.tsx` 在右侧抽屉打开同一个按日期查看晨报和晚报的视图。可保存当期记录，设置工作日自动生成和是否纳入本人项目任务。事项详情和待办弹窗共用 `smart-routing/DecisionReview.tsx` 的决策表单。历史简报打开当前待办，项目任务仍在日程管理修改。

`components/assistant-items.tsx` 展示本人的待决策、处理设置和跟进结果，通过 `AttentionPanel` 显示待办卡片，与事件中枢共用 `DecisionReview`、`AssistantPanel` 和 `Timeline`。事件总览由 `Workbench` 优先展示最多三条待决策摘要，与 `RoutingItems` 操作列共用最新决策读取和提交入口。助理里的 `StrategyPlan` 与事件通道页共用 `WebhookPanel`，手动建规则无需先生成方案。两个入口共享已保存的经办人和委派名单，保留本地未提交草稿。试用成员可改用个人助理或改回原助手。事项内的 `smart-routing/ProjectLink.tsx` 提供任务选择和确认，正式办理先自动登记或复用任务。日程管理按地址中的项目、任务编号打开详情并保存进展。任务详情可反查本人的关联消息。并行窗口的待办变化提示和跨项目选择由 `DecisionReview` 负责。`smart-routing/navigation.ts` 按账号保留当前浏览历史条目的筛选与页码，`EventsPanel` 负责消息历程、逐次模型分析档位与耗时、任务反查和分诊归档。处理统计由 `Workbench` 按初始分析等级显示近 24 小时的个人分析轮次。`smart-routing/EventLinks.tsx` 展示对话下的本人事项入口。`App` 为手机与最小化提醒保留底部空间，超级助理或数字员工对话可见时优先放在输入框上方。`NoticeDeck` 负责多条切换，`NoticeSettings` 按账号保存提醒方式，`DecisionNotices` 只在前台领取自动弹出机会。决策与成果共用提醒区域，各自打开 `DecisionDialog` 与 `DeliveryDialog`。`projects/EventResults.tsx` 负责私人成果版本比对、正文和依据预览及采纳到任务资料。

`components/personal-assistant.tsx` 为普通成员维护状态、入口与非模态窗口。按需加载的 `components/assistant-chat/AssistantWorkspace.tsx` 负责工作区、对话请求、草稿和恢复。`AssistantNavigation` 在浮窗和窄屏提供「更多操作」，宽屏全屏使用左侧导航。`AssistantWelcome`、`AssistantComposer`、`AssistantContext` 和 `AssistantTurn` 分别处理建议、输入、容量及回复和操作。`AssistantProcess` 展示步骤和文件后续选择，`AssistantFiles` 管理附件展示，`DocumentIntake` 负责在浏览器内选页和提取文字。只有该目录可引用 `components/uistacks/`，业务权限和接口仍由平台控制。

历史列表由 `assistant-conversation.tsx` 展示，`use-conversation-history.ts` 负责分页、搜索、取消过期请求与重试。同目录的 `assistant-learning.tsx` 在历史中展示跟进事项，在回复下收集采用反馈，在设置中展示本人的学习效果、当前版本验证进度和自动调整原因，支持查看经验来源、近期使用效果和停用原因，重新试用自动停用的经验、开关自主反思、暂停或删除经验、管理已学技能与停止重学。助理名称随成员个人空间保存，通过状态接口同步到侧栏和悬浮窗。侧栏底部的 `assistant-launcher.tsx` 展示用户设置的名称、心情、近 28 天完成轮次和 `assistant-cat.tsx` 插画，`lib/assistantCat.ts` 按家猫的节奏安排小猫的休息与活动，并把助理状态换成猫的动作。单击摸猫，双击或点击标题打开对话，触屏轻点即可打开。状态与弹窗独立于移动端导航抽屉，切页与收起导航保留草稿。`lib/assistantDrafts.ts` 在当前标签页按账号和会话保存未发送文字，独立处理新对话，重新打开时按请求编号核对发送结果。`assistant-window.tsx` 管理窗口手势与浏览器偏好，`lib/assistantWindow.ts` 负责比例和可视范围。标题栏双击切换全屏，浮窗四边和四角都能调整大小。`assistant-conversation.tsx` 负责会话搜索、主会话置顶、右键删除确认和正文展示。会话操作与数字员工共用 `components/row-menu.tsx` 的右键、长按和键盘交互。助理回复按需加载两端共用的 `components/ai-content/AIContent.tsx`，加载期间先显示纯文本。该目录管理中文排版、富文本清洗、代码、表格、公式与图表操作。`components/diagram/` 负责在本地 Worker 中绘图，社区仍只解析流程图。工作事项面板在打开时加载。临时只读在设置页开启，关闭聊天窗口时重置。`lib/assistantRoom.ts` 按账号在浏览器保存上次查看的会话编号，重新打开时根据本人会话列表恢复选择。`lib/assistantTurn.ts` 按请求编号定位停止后的对话，追问沿用该对话和刷新后的空间版本。打开时从侧栏猫咪位置展开至保存的窗口位置，支持减少动态效果。个人设置可选备用模型，切换后在回复下方显示实际接手的模型。限流演练只对带演练记录的回复标明模拟状态和下一轮实际路由。登录、模型和工作空间权限沿用原接口，见[超级助理预览](../../../../../docs/guides/personal-assistant-preview.md)。

### 灵动岛

`lib/island.ts` 维护同账号 WebSocket 订阅和重连。变更提示只唤醒 `useEmployeeStream` 串行读取会话列表和事件。已读位置由 `useEmployeeWorkspace` 按实际可见回复上报，服务端只向前推进。窗口、选中会话和输入草稿保留在本端。

灵动岛的调色板只切换外观，齿轮菜单提供检查更新、关于和退出登录。桌面托盘和齿轮菜单共用 IslandUpdateDialog，关于窗口与更新操作分开。桌面主进程负责检查、校验、安装与重启，网页仅展示状态和发送操作。助手思考时禁用立即重启。

账户菜单的「意见反馈」与「退出登录」之间是「灵动岛屿」，两种角色都能打开 `components/IslandDialog.tsx` 复制安装命令。桌面程序在 `apps/island/`，只有平台成员可使用数字员工。桌面壳 `IslandDesk.tsx` 管理拖动定位、贴边样式、缩放手势、双击收放、助手状态轮播、托盘隐藏入口和独立皮肤，复用 `DigitalEmployeePage`，不另存助手或对话。事件读取由 `lib/island.ts` 优先使用 WebSocket，服务端 `http/island.ts` 每帧复用数字员工事件路由授权。

### 用户画像

普通成员从「灵动岛屿」下方打开隐藏路由 `/user-portrait`。页面 `portrait/PortraitPage.tsx` 通过 `/api/user-portrait` 管理本人模型选择、自动分析开关、手动分析、原文核对和按版本已读。成员入口由 `lib/portrait-status.ts` 在窗口可见时读取 `/api/user-portrait/status` 提醒新发现，不向会话回写结果。侧栏和全局搜索都不列出该页。

### 意见反馈

意见反馈是平台的站内反馈通道，用户侧弹窗与管理员收件箱共用同一数据源。平台用户与管理员从账户菜单「意见反馈」打开 `components/FeedbackDialog.tsx`：写反馈视图选择分类（问题 / 建议 / 其他，默认问题）、填写描述（必填，≤2000 字，仅保留换行）、以粘贴或拖拽方式添加最多 6 张截图（单张 ≤5MB，仅 PNG/JPEG/WebP/GIF，前端按类型/大小校验，后端按文件头再校验）；「我的反馈」视图分页展示本人反馈（每页 20 条），显示分类与处理状态徽章，截图可放大预览，本人反馈可经二次确认删除（连同截图清理）；写反馈视图的草稿截图缩略图同样可点击放大预览（草稿预览，徽章标「草稿」），预览视图展示大图并按来源返回历史或写反馈、焦点交还来源缩略图。管理员「用户反馈」（`feedback/FeedbackAdminPage.tsx`）是全量收件箱：按状态/分类筛选、服务端分页，详情弹窗查看提交人、描述与截图并标记待处理/已处理（状态变更写审计），变更后派发 `smbot:feedback-changed` 刷新侧栏计数。

数据链路分用户侧与管理侧，实现在 `apps/smbot/src/admin/feedback.ts`（存储在 `feedback-store.ts`）：用户侧 `POST /api/feedback`（base64 JSON 上传，路由级 bodyLimit 48MiB，限频每用户 10 条/小时）、`GET /api/feedback/mine`、`DELETE /api/feedback/:id`、`GET /api/feedback/:id/images/:index`；管理侧 `GET /api/admin/feedback`、`PATCH /api/admin/feedback/:id/status`、`GET /api/admin/feedback/pending-count`。用户侧只认登录会话（Bearer 一律 403）并按归属隔离（他人反馈与截图同形 404）；管理侧在处理器内强制管理员；截图经带鉴权的 API 返回，不公开静态服务。反馈记录写 `data/smbot_feedback.json`（isolated 模式在 `data/smbot-dev/`，原子写、损坏 fail-closed 503、上限 8MiB），截图写 `data/feedback-images/<feedbackId>/<uuid>.<ext>`（isolated 模式在 `data/smbot-dev/` 下），均为 gitignored 运行态，随 `data/` 整体备份与回滚。上传走 base64 JSON：单个满额提交（6 张各 5MB）的请求峰值约 190MiB，服务端以并发护栏（同时最多 2 个提交，名额租约 120 秒）约束，PM2 `max_memory_restart: 500M` 下需知悉该开销。进程在写图与写记录之间崩溃可能残留无主图片目录，可人工清理 `data/feedback-images/`。侧栏待处理计数由 `App.tsx` 在挂载/路由变化时拉取并 60s 轮询、监听 `smbot:feedback-changed`，仅管理员显示（>99 显示 99+，0 不显示）。

### 意见反馈文件

| 文件 | 职责 |
|---|---|
| `components/FeedbackDialog.tsx` | 反馈弹窗：写反馈 / 我的反馈 / 截图预览三视图；粘贴/拖拽收图、截图清单与移除、提交与删除确认；由 `App.tsx` 懒加载、首开挂载 |
| `lib/feedback.ts` | 反馈纯逻辑：张数/大小/类型上限、码点计数与描述校验、base64 转换、分类/状态文案与徽章映射、分页收敛 |
| `lib/feedbackApi.ts` | 反馈 7 个端点封装与截图 URL 构造、错误文案归一 |
| `feedback/FeedbackAdminPage.tsx` | 管理员全量收件箱：筛选、服务端分页表格、详情弹窗与状态标记 |
| `components/account-menu.tsx` | 「修改密码」下方「意见反馈」入口（双角色可见），关闭后焦点交还账户入口 |

## 平台登录账号

- `/admin/users` 和 `/assistants#channels` 管理不同对象。前者由保留工号 `admin` 管理平台登录资格；后者管理成员个人消息通道。开户注册不会改变 WeLink 入站权限或创建 `adminBindings`。
- 管理员手填工号、姓名和邮箱；平台生成初始或重置密码，只在本次操作结果中显示，由管理员私下交付员工。新建或重置后的账号须先改密。重置撤销该账号已有的 Web 登录会话；管理员自身仍从账户菜单改密。
- 管理员只有系统保留的 `admin` 一个：「添加用户」没有角色选项，一律创建普通成员，创建接口对显式的 `admin` 角色返回 400 `reserved_role`。用户管理的列表不列出 `admin` 本身（它不可重置、不可停用，密码经账户菜单自助修改），表格没有「角色」列；旧数据里已是 `admin` 角色的其他账号照常列出并标「管理员」，不自动降级。助手共享是所有者本人在「助手管理」的开关，管理员不参与，用户管理页不放共享入口。
- 插件市场管理接口以及平台账号名册、创建与重置接口要求保留账号 `admin` 的浏览器会话。完成首次改密的平台账号仍可调用既有管理接口，包括策略与人员名单、非密钥配置、助手/电脑配对与环境检测、提示词/模板、推送、会话/日志/审计及本应用 PM2 操作；这些能力不按平台账号角色隔离。只应向获准使用共享后台与运维能力的人员发放账号。管理员工作区有八个页面，分别为「团队配置 / 插件市场」（`/admin/team/plugins`）、「账号管理 / 用户管理」、「反馈管理 / 用户反馈」（`/admin/feedback`）、「知识管理 / 知识治理」（`/admin/knowledge`）、「团队配置 / 登录页面」（`/admin/team/login`）、「团队配置 / 实践话题」（`/admin/team/practices`）、「团队配置 / 实用资料」（`/admin/team/materials`）与「团队配置 / 作战地图」（`/admin/team/map`）；平台页面地址（含 `/map` 与旧地址）对 `admin` 一律回到 `/admin/users`，平台页面由平台用户账号使用。团队配置与知识治理的接口是上述共享口径的例外：它按角色与资源归属逐次授权，见上文「知识治理」。

## 权限配置与旧书签

助手管理的「我的通道」独立加载六种通道，不加载权限策略或员工目录。点已绑定的助手名时才按需读取其工作区并打开详情，关闭后保留通道筛选。来源列表与配置抽屉共用 `channels/ChannelLogo.tsx`，品牌标志及授权见 `apps/web/public/channel-logos/`。`channels/ChannelsPanel.tsx` 展示按异常排序的已配置通道、最近处理结果和对应的排障入口。卡片底部的近七天受理量定位到对应通道的 7 天消息量趋势。`channels/channelOverview.ts` 区分当前连接与上次处理结果，`users/ComputerInsights.tsx` 按连接状态、助手启用状态与升级进度计算设备筛选结果。`ChannelSheet.tsx` 维护接入参数、测试、助手绑定、模型覆盖与移除。测试结果随表单参数变更清除。`users/DraftExit.tsx` 为助手、OpenBot 和通道表单提供退出确认，草稿仅在弹窗内持有。`WechatLogin.tsx` 负责扫码和验证码，`DiscordScope.tsx` 维护频道范围与私聊授权。管理面 `/api/admin/channels` 仅限普通成员本人会话，外部 Webhook 在 `/api/channel-hooks/:id` 单独鉴权。服务端见 `apps/smbot/src/channels/`，协议见 `docs/guides/message-channels.md`。

WeLink 入站权限保留在服务端。后台账号绑定（`adminBindings`）由机主经 `PUT /api/admin/access-policy` 维护，角色派发 MCP 令牌经管理接口 `/api/admin/mcp-tokens` 签发与撤销，界面不再提供这两张卡片。旧群名单键（群白 / 黑名单、群内成员名单）已退役：通用配置接口写入返回 400，磁盘旧值只读兼容。

角色策略仍在运行时生效，但角色成员、助手绑定、行为提示与主动推送配置的界面已下线。在角色功能被正式删除前，角色分配与助手绑定由机主直接调 `PUT /api/admin/access-policy` 或修改配置完成，不再与人员名单共用界面草稿。

助手管理负责登记有账号归属的电脑与助手：普通成员只管理、连接测试和使用自己的资源，管理员可管理全量。电脑只通过用户级 Daemon 接入，目标机不需要 OpenSSH Server：用户在「我的电脑」里输入名称，平台按已构建的安装包提供命令，Windows 用 PowerShell，macOS 和 Linux 用终端，执行后 Daemon 主动连接平台并出现在列表中。每台电脑显示在线 / 离线 / 已撤销三种状态，离线时保留默认标记与助手绑定；撤销后需重新配对，升级入口只在平台有更新包且 Windows 电脑在线时出现。编辑电脑名称复用带版本校验的工作区保存，名称和默认标记只影响管理页展示和预选。每位成员最多一台默认电脑，仅作为新建助手时的预选项。手动创建的 ACP 助手支持 ZCode、CodeAgent 3.x、DeepSeek、Codex 四种预设，保存后默认停用；在线电脑仅有一个已检测到的 Agent 时自动选中。工作目录必填，支持独立后台时给机主预填专用工作目录，可自行修改。点「浏览」逐级选择，手输后按 Enter 或点「定位」查看该目录，网络共享路径只能手输。新增时更换电脑会重新推荐目录，已有助手改绑时需重新确认目录。名称和选填描述保存在助手登记内。Switch 启用和停用都需确认，启用只表示允许接收请求，不代表在线。独立「测试连接」Dialog 执行 ACP `initialize` / `session/new`。ZCode 和 DeepSeek Harness 在探测会话核对模型和思考深度，回读成功后才显示已回读。测试不发 prompt，也不修改启用状态。Codex 沿用本机登录，不开放本机 Skill 与 MCP 配置查看。助手专用 WeLink 身份登记已停用，旧密文留作历史数据。共享角色只能绑定启用管理员账号名下的助手；旧机主私有登记示例、本机 / WSL 入口与 SSH 密钥、指纹流程已退役。

OpenBot 由「我的电脑」的「环境检测」弹窗接入。目标机 Daemon 访问本机服务，连接后同步账号可见的 Bot，首次同步默认停用。「我的助手」或「我的电脑」打开期间每分钟尝试同步在线电脑，也可手动同步。Bot 在「我的助手」参与搜索和筛选，可测试、启停、隐藏和恢复。已启用的 Bot 仅供本人在数字员工里使用，支持多会话，不提供 ACP 工作空间、附件上传、模型切换、角色绑定或共享。

助手共享开关由 `PUT /api/admin/acp/assistants/:id/share` 单独提交（带 `revision` 乐观锁，单独审计 `acp-assistant-share`）；`GET /api/admin/acp/workspace` 为每个可见助手返回 `canShare`，只有助手所有者本人的登录账号（普通成员）为真，管理员一律为 false。纯 Bearer、管理员（包括其名下的助手）与非所有者都返回 404；`shared` 是工作区 v3 的既有字段，`canShare` 不落盘，整份保存忽略 `shared` 并保留原值。开启后的共享意味着其他成员会在「数字员工」里向这个助手提问，对话在所有者电脑上、用所有者的 Agent 登录态执行；Codex、ZCode 和 DeepSeek Harness 对共享成员使用同等工具权限，个人配置与桌面联动仍仅限本人，非所有者每一轮写审计 `digital-employee-shared-run`。`/assistants#computers` 与 `/assistants#new` 由 `assistantDeepLink.ts` 解析为打开「我的电脑」或「添加助手」弹窗。电脑页签锚点保留，新增弹窗打开后清掉地址栏锚点。

消息推送页（`push/`）独立于角色派发：按员工目录检索收件人、富文本编写与确认发送，并经 `/api/admin/message-push/keys` 管理推送密钥。推送专用 MCP `/mcp/message-push` 的密钥与角色派发 MCP 令牌（`smbmcp_`，经管理接口签发）互不通用，详见 `docs/guides/message-push.md`。

旧名单和通道页签书签（包括 `/users#users-people`、`/users#channels`）统一打开 `/assistants#channels`，保留查询参数。`admin` 仍回到 `/admin/users`。

电脑与通道的历史图表共用 `users/OperationsTrend.tsx`，加权计算与日期补位见 `users/operationsHistory.ts`。电脑历史 `GET /api/admin/acp/host-history` 按当前工作区可见电脑及归属查询。通道历史 `GET /api/admin/channels/history` 只接受普通成员本人会话，按现存通道查询。服务端 `operations-history.ts` 汇总最近 90 天，两个监听共享同一份采集器。

### 助手管理页文件（`users/`）

| 文件 | 职责 |
|---|---|
| `users/AssistantInsights.tsx`、`users/assistantActivity.ts` | 「我的助手」的待答、会话数、日期筛选、列表下方统计和详情抽屉。只读 `GET /api/admin/digital-employee/activity`，按本人会话和当前可见助手汇总，不读取对话正文。电脑状态取自工作区，统计失败不阻断列表操作 |
| `users/OpenBotControls.tsx` | 连接、同步、测试与启停隐藏操作，独立维护 OpenBot 服务的清单版本；凭据只在连接时提交 |
| `users/AcpCwdInput.tsx` | 远程工作目录字段：手输输入框 + 「浏览」按钮 + 内嵌懒加载目录树，新增助手与「配置」两处共用。Enter 与「定位」跳到输入的目录。电脑离线时仍可手输，未选电脑时整项禁用 |
| `users/acpDirectoryBrowser.ts` | 目录浏览纯逻辑：路径工具、状态机、按电脑串行的请求调度（429 退避）与 React hook；接口封装在 `users/acpWorkspace.ts` 的 `listHostDirectories` |
| `users/AcpAgentConfigDialog.tsx` | 「查看配置」只读弹窗：展示某个 Agent 运行时在这台电脑上的用户级 MCP 与 Skill；只展示用户级（项目级随助手工作目录而定），未启用的 MCP 折叠，凭据只标记有无不展示内容；接口封装在 `users/acpWorkspace.ts` 的 `hostAgentConfig` |
| `users/assistantDeepLink.ts` | 助手管理深链映射纯函数：`#channels` → 打开「我的通道」并保留锚点，`#computers` → 打开「我的电脑」，`#new` → 打开「添加助手」；未知锚点不触发动作，弹窗打开后由 `AssistantsPage` 清掉地址栏锚点 |

## 本轮下线的前端页面

后端接口、数据与运行态逻辑原样保留；以下只说明前端入口与现存维护途径。

- **运行总览 `/overview`**：状态卡、架构图、最近会话与最近操作入口一并移除。后台不再提供运行健康状态界面；健康信息可经 `/api/admin/health`、`/api/admin/overview` 等接口或日志查看。
- **系统配置 `/system`**：参数表单、L2 文案编辑、运行与日志（含 PM2 启停）界面移除。相应能力改由配置文件（`eabot_config/`）、管理接口、PM2 命令行维护；`group_ids` 等参数不再有界面编辑入口。
- **角色配置 `/roles`**：角色成员、助手绑定、行为提示、主动推送配置，以及页内「手动派发」「交办动作审计」「当前账号推送权限」三张卡片一并移除。角色策略仍在运行时生效；在角色功能被正式删除前，角色分配与助手绑定由机主直接调 `PUT /api/admin/access-policy` 或修改配置完成。主动给指定人发消息的 Web 入口「手动派发」随之移除，聊天指令 `/推送`、Agent 的 MCP `send_message` 与独立的消息推送页 `/push` 不受影响；后端审计照常记录，只是后台暂无审计查看界面。

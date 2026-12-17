# 管理后台页面与字段归属

平台分为平台工作区和管理员工作区，共用工号登录。平台侧沿用现有业务导航；管理员侧单独维护平台登录账号。

| 工作区 / 分组 | 页面 | 路径 | 当前形态 | 目录 |
|---|---|---|---|---|
| 管理员 | 用户管理 | `/admin/users` | `admin` 专用：查看平台账号、添加员工、重置员工密码 | `platform-users/` |
| 服务 | 作战地图 | `/map` | 单页面，平台用户的默认首页；整列限宽 1180px 并居中；版式参照变更知识地图，一行一个分区，左侧竖排类别条、右侧淡底模块里平铺条目：岗位使命（`#overview`，模块 `#role-mission`、`#role-duty`、`#role-boundary`、`#role-partner`）、工作地图（`#work`，大类 `#work-cN`、小类 `#work-sNN`）、领域地图（`#domain`）、成长路径（`#growth`）；页头搜索使用浮层，输入后按分区列出结果，点选后滚动并高亮对应条目；条目点开居中详情，资料入口与出处都收在详情里；内容开发时预置、随代码维护，不配侧栏二级菜单 | `map/` |
| 服务 | 数字员工 | `/digital-employee` | 一页；页内分区为定时任务（`#schedule`）与资料空间（`#materials`），建设中，本轮仅占位 | `coming-soon/` |
| 服务 | 待办事项 | `/todo` | 一页；页内分区为项目清单（`#projects`）与日历展示（`#calendar`），建设中，本轮仅占位 | `coming-soon/` |
| 共享 | 开放社区 | `/community` | 一页；页内分区为热点话题速览（`#hot-topics`）、优秀实践分享（`#best-practices`）与优化意见反馈（`#feedback`），本轮仅占位 | `coming-soon/` |
| 共享 | 知识治理 | `/knowledge` | 沿用原知识库空态页，URL 不变，显示名由服务经理知识库改为知识治理 | `knowledge/` |
| 配置 | 消息路由 | `/users` | 原用户页改名，路径与功能不变：人员名单管群聊与私聊的消息入站 | `users/` |
| 配置 | 助手管理 | `/assistants` | 原助手页改名，路径与功能不变：登记助手与主机 | `users/` |
| 配置 | 外部集成 | `/integrations` | 空页（建设中） | `coming-soon/` |
| 不在侧栏 | 会话记录 | `/sessions` | 页面不变，经 Ctrl+K「更多页面」可达 | `sessions/` |
| 不在侧栏 | 消息推送 | `/push` | 页面不变，经 Ctrl+K「更多页面」可达 | `push/` |

导航结构定义在 `lib/nav.ts`（分组、页内分区与图标），路由表与重定向在 `lib/router.ts`，侧栏渲染在 `components/app-sidebar.tsx`。侧栏里带子项的父级可折叠，当前页在其中时自动展开；点击子项进入父页并定位到对应分区。深链刷新由 `apps/smbot/src/http/server.ts` 的 SPA 回退处理。

| 旧地址 | 当前去向 |
|---|---|
| `/` | `admin` 进入 `/admin/users`，平台用户进入 `/map` |
| `/admin`、`/admin/users` | `admin` 进入 `/admin/users`，平台用户返回 `/map` |
| `/map` 等平台页面地址 | `admin` 回到 `/admin/users`；平台用户照常进入 |
| `/overview`、`/schedule`、`/system` 及未知业务路径 | `/map`（`admin` 回到 `/admin/users`） |
| `/roles` | `/users`（`admin` 回到 `/admin/users`） |
| `/models` | `/assistants`（`admin` 回到 `/admin/users`） |

## 工作区壳层与账户

壳层沿用 `apps/web/src/components/ui/sidebar.tsx`（ReUI 风格下的 shadcn Sidebar）提供的 inset 工作区，侧栏渲染仍归 `components/app-sidebar.tsx`。头像账户菜单与搜索位于右侧工作区顶栏左侧，主题切换位于侧栏底部。两个工作区之间不设切换入口：`admin` 访问平台页面地址一律回到用户管理（规则见 `lib/router.ts`），平台工作区只属于平台用户；管理员工作区不显示面向平台页面的搜索。现有控件与业务封装优先复用，不另建第二套壳层。

账户菜单包含用户信息、修改密码与退出登录。用户信息支持编辑显示名，保存后由后台持久化（`PUT /api/auth/profile`，只认登录会话、只允许改显示名），登录名保留且继续作为登录标识；显示名默认取管理员录入的姓名，没有姓名时取登录账号。不提供头像上传。

## 平台登录账号

- `/admin/users` 和 `/users` 管理不同对象。前者由保留工号 `admin` 管理平台登录资格；后者按工号管控机器人消息入站。开户注册不会改变消息路由名单或创建 `adminBindings`。
- 管理员手填工号、姓名和邮箱；平台生成初始或重置密码，只在本次操作结果中显示，由管理员私下交付员工。新建或重置后的账号须先改密。重置撤销该账号已有的 Web 登录会话；管理员自身仍从账户菜单改密。
- 只有新增的平台账号名册、创建与重置接口要求保留账号 `admin` 的浏览器会话。完成首次改密的平台账号仍可调用既有管理接口，包括策略与人员名单、非密钥配置、助手/主机与环境安装、提示词/模板、推送、会话/日志/审计及本应用 PM2 操作；这些能力不按平台账号角色隔离。只应向获准使用共享后台与运维能力的人员发放账号。管理员目前只有用户管理一个工作区，左侧只有「用户管理」；平台页面地址（含 `/map` 与旧地址）对 `admin` 一律回到 `/admin/users`，平台页面由平台用户账号使用。

## 权限配置与旧书签

消息路由只负责一张人员名单：白名单 / 黑名单同表，按工号在线解析姓名与部门，支持添加、拉黑、解除拉黑、移除与移回白名单，管控群聊与私聊的消息入站。保存入口在人员名单标题右侧，有未保存改动时才出现（「保存权限策略」与「撤销改动」）。后台账号绑定（`adminBindings`）由机主经 `PUT /api/admin/access-policy` 维护，角色派发 MCP 令牌经管理接口 `/api/admin/mcp-tokens` 签发与撤销，界面不再提供这两张卡片。旧群名单键（群白 / 黑名单、群内成员名单）已退役：通用配置接口写入返回 400，磁盘旧值只读兼容。

角色策略仍在运行时生效，但角色成员、助手绑定、行为提示与主动推送配置的界面已下线。在角色功能被正式删除前，角色分配与助手绑定由机主直接调 `PUT /api/admin/access-policy` 或修改配置完成，不再与人员名单共用界面草稿。

助手管理负责登记有账号归属的 SSH 主机与助手：普通成员只管理、连接测试和使用自己的资源，管理员可管理全量。主机仅支持 Windows / Linux SSH，以 Windows 为主；平台为成员 / 主机生成专用公钥，用户将其安装到目标账号并显式确认首次指纹。助手只支持 ZCode、CodeAgent 3.x、DeepSeek 三种预设，保存后默认停用；工作目录自动取默认，可在配置中调整。Switch 启用和停用都需确认，启用只表示允许接收请求，不代表在线。独立「测试连接」Dialog 只执行 ACP `initialize` / `session/new`，不发 prompt，也不修改启用状态。每个助手可加密登记一组 WeLink AK/SK，但本期不接新的 WeLink 收发。共享角色只能绑定启用管理员账号名下的助手；旧机主私有登记示例和本机 / WSL 入口已退役。

消息推送页（`push/`）独立于角色派发：按员工目录检索收件人、富文本编写与确认发送，并经 `/api/admin/message-push/keys` 管理推送密钥。推送专用 MCP `/mcp/message-push` 的密钥与角色派发 MCP 令牌（`smbmcp_`，经管理接口签发）互不通用，详见 `docs/guides/message-push.md`。

旧 `/users#…` 七个分区锚点一律落在 `/users`（`admin` 则回 `/admin/users`）；其中 `#users-people` 锚点保留，平台用户的人员名单深链验收口径不变：

| 旧地址 | 当前去向 |
|---|---|
| `/users#users-people` | `/users#users-people`（消息路由的人员名单） |
| `/users#users-command-permits`、`/users#users-access-lists`、`/users#users-bindings` | `/users`（原对应分区或卡片已下线） |
| `/users#users-roles`、`/users#users-role-capabilities`、`/users#users-push` | `/users`（角色界面已下线，角色策略由机主经接口或配置维护） |

### 消息路由页文件（`users/` 与共用件）

| 文件 | 职责 |
|---|---|
| `users/PeopleTable.tsx` | 人员名单表：白名单 / 黑名单同表，搜索、按状态筛选、拉黑、解除拉黑、移除、移回白名单 |
| `users/AddPeopleDialog.tsx` | 「添加人员」弹窗：员工目录检索选人（与消息推送同一检索接口，只返回在职人员），搜不到时手输 WeLink 工号 |
| `users/peopleDirectory.ts` | 人员名单纯逻辑（工号语法、名单行、筛选、加人 / 拉黑联动提示；不依赖 React） |
| `users/usePeopleDirectory.ts`、`users/peopleDirectoryResolver.ts` | 按工号分批解析姓名和部门，缓存仅在当前组件中使用，未查到时只显示工号 |
| `push/DirectoryLogin.tsx` | 员工目录登录 hook 与面板（发送页与消息路由页共用） |

## 本轮下线的前端页面

后端接口、数据与运行态逻辑原样保留；以下只说明前端入口与现存维护途径。

- **运行总览 `/overview`**：状态卡、架构图、最近会话与最近操作入口一并移除。后台不再提供运行健康状态界面；健康信息可经 `/api/admin/health`、`/api/admin/overview` 等接口或日志查看。
- **系统配置 `/system`**：参数表单、L2 文案编辑、运行与日志（含 PM2 启停）界面移除。相应能力改由配置文件（`eabot_config/`）、管理接口、PM2 命令行维护；`group_ids` 等参数不再有界面编辑入口。
- **角色配置 `/roles`**：角色成员、助手绑定、行为提示、主动推送配置，以及页内「手动派发」「交办动作审计」「当前账号推送权限」三张卡片一并移除。角色策略仍在运行时生效；在角色功能被正式删除前，角色分配与助手绑定由机主直接调 `PUT /api/admin/access-policy` 或修改配置完成。主动给指定人发消息的 Web 入口「手动派发」随之移除，聊天指令 `/推送`、Agent 的 MCP `send_message` 与独立的消息推送页 `/push` 不受影响；后端审计照常记录，只是后台暂无审计查看界面。

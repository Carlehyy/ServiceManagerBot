# 轻量应用一期设计：把个人网页工具分享给团队

> 内置表单／清单和 AI Hot 继续可用。操作步骤见[成员使用指南](../guides/服务经理智能团队使用指南.md)。

**一期范围**：保留「轻量应用」一个导航入口。第一期就提供标准模板、应用清单和 ZIP 上传，同时让单个 HTML 走快捷上传。两种输入共用一套发布、版本和运行机制。成员从卡片直接使用，无需逐人安装。平台托管网页，作者决定网页内的全部布局与交互。

## 成员点开后看到什么

以「工单时限计算器」为例。小周做了一张网页，输入受理时间、服务等级和暂停时长，页面会计算截止时间并画出时间线。她希望同事也能用，关掉自己的电脑后工具仍然可用。

1. 小周在「知识治理」下方打开「轻量应用 → 我的应用 → 上传网页」，选文件和分类，填写应用名和一句用途。没有现成文件时可先下载示例。上传后只有她能预览，确认计算结果后开启共享。
2. 小林在「应用市场」看到卡片，知道用途和创建者，点「进入应用」。平台保留左侧导航和已有顶栏，面包屑显示「轻量应用 / 工单时限计算器」。**顶栏下方的整个右侧工作区只显示这张可交互网页**，输入框、按钮、时间线和页内导航都由作者提供。目录、说明、平台表单、版本管理和二次打开按钮全部退出工作区。应用内部滚动，外层不再套滚动条。
3. 小林可以把同一条 `/apps?app=<id>` 链接发给同事。刷新重开当前发布版，浏览器后退、点击面包屑或再次点击侧栏可回目录。链接本身不授予权限。手机上侧栏收起，网页使用剩余全部空间。
4. 小周从「我的应用」卡片的「版本管理」上传修正版。她预览期间团队仍用旧版。发布后原链接和卡片不变，下一次打开加载新版。已打开的计算页面提示可刷新，保留本次输入。发现错误可以切回旧版。关闭共享后她仍能自己用。

**单例要拆成三个问题。** 上例只需要一个稳定的应用 ID、一个当前发布版本。十个人同时打开，共用同一份发布文件，各自浏览器运行一份界面，输入互不覆盖。若十个人要维护同一张排班表，就需要共享数据和并发写入控制。若每天只允许生成一次报表，就需要后台任务、幂等键和持久化状态。单个网页窗口或一个常驻进程都无法保证只执行一次。

## Octop 带来的调整

「我的应用」默认打开，仅列出本人创建的应用。「应用市场」用 `/apps#market`，列出所有成员当前共享的版本，作者本人也能核对市场展示。两个列表分别保留搜索和筛选条件，切换时刷新目录。已关闭共享的表单通过「历史记录」单独访问。

参考 [Octop 市场的用途分组](https://docs.octop.cloud/guide/guides/private-market)，区分应用分类和运行类型。分类为工具、生活、资讯、财经、影音、趣味、游戏、运维和其他。首次上传可选分类，随后由作者带 `revision` 修改。分类保存在应用上，发布、回退和替换草稿都不改变它，原有 HTML 和 ZIP 格式保持兼容。没有分类的 AI Hot 归入资讯，其余归入工具。

2026-12-23 核对了 [Octop 插件市场](https://octop.cloud/plugins) 的[公开目录](https://octop.cloud/api/market/plugins)及当时返回的 28 个 ZIP。按目录校验摘要后只读检查清单，未安装或执行插件。28 个条目的 `kind` 都是 `tool`，但有两种不同的界面。数字仅代表这次目录快照。

| 包内声明 | 核对结果 | 与本需求的关系 |
| --- | --- | --- |
| `ui` | 27 个包，含二维码、单位换算。按[插件包规范](https://github.com/TencentCloud/Octop/blob/main/docs/plugin-package.md)注册工具结果渲染器 | 在对话中显示工具返回的内容，不能据此判断有独立页面 |
| `apps` | 1 个包，[专家工作台 0.1.0](https://download.octop.cloud/octop/market/plugins/expert-workbench/0.1.0/expert-workbench-0.1.0.zip)。清单指定 `mode: iframe` 和 `ui/workbench/index.html` | 与目标一致，作者提供整页，平台负责挂载 |

[官方示例工程](https://github.com/TencentCloud/Octop/tree/main/examples/plugins/expert-workbench-app)可以作为开发范本。其 Python 入口只做空注册，页面通过宿主取得主题和业务能力。不能由此推断所有应用都能脱离后端运行。虽然[设计文档](https://github.com/TencentCloud/Octop/blob/main/docs/plugin-apps.md)仍标为设计中，[页面源码](https://github.com/TencentCloud/Octop/blob/main/dashboard/src/pages/PluginAppPage/index.tsx)已包含 iframe 和 ESM 两种加载方式，[路由源码](https://github.com/TencentCloud/Octop/blob/main/src/octop/api/routers/plugins.py)也有应用列表、会话和安装接口。以上能证实示例与实现存在，未验证线上版本或通用应用模板下载器。

| 决策 | 本平台的做法 | 理由 |
| --- | --- | --- |
| 标准交付提前 | 第一版即提供清单、可修改示例、预览和打包流程 | 作者第二次发布时能沿用同一工程，AI 编程工具也能按明确格式生成 |
| 一个包对应一个应用 | 一个网页入口、一张卡片、一条稳定链接。名称、简介、图标、更新说明随版本发布 | 目录用于发现和打开工具，无需理解插件安装或管理多个入口 |
| 复用现有成员权限 | 创建者私人预览后直接分享，团队成员无需安装。保留一个侧栏入口 | Octop 的[内网市场](https://github.com/TencentCloud/Octop/blob/main/docs/private-market.md)解决的是安装包分发，本项目已经有按成员过滤的目录 |
| 仅采用隔离网页模式 | 首期提供主题同步和加载就绪通知。无 SDK 的 HTML 仍可运行。按需增加具名数据能力 | 普通成员可以上传作品，不适合在后台直接加载同一 JS 环境的模块、执行 Python，或让网页代调任意平台接口 |

## 其他产品的借鉴点

| 参考产品 | 已有机制 | 对本项目的取舍 |
| --- | --- | --- |
| [微信小程序官方示例](https://github.com/wechat-miniprogram/miniprogram-demo) 与 [WordPress 插件头](https://developer.wordpress.org/plugins/plugin-basics/header-requirements/) | 微信提供示例工程、配置和开发工具。WordPress 从插件主 PHP 文件读取名称、版本、兼容要求等信息 | 提供可改的范例和稳定的交付约定。团队已有 Web 项目可以继续使用自己的框架，无需移植到专用页面语言或把插件装进 Bot 进程 |
| [itch.io HTML5 上传](https://itch.io/docs/creators/html5) | 单 HTML 或含入口页的 ZIP，上传后在 iframe 运行 | 最直接的上传体验。简单网页可直接交付，复杂项目再扩展多文件包 |
| [Atlassian Forge Custom UI](https://developer.atlassian.com/platform/forge/extend-ui-with-custom-options/) 与 [Bridge](https://developer.atlassian.com/platform/forge/apis-reference/ui-api-bridge/invoke/) | 静态资源托管，入口使用相对路径，通过专门接口调用后端 | 应用自绘 UI。平台能力按实际需要开放，避免向网页传整份登录会话 |
| [Claude Artifacts 分享](https://support.claude.com/en/articles/9547008-share-artifacts) 与 [数据存储](https://support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them) | 默认私人，按受众分享，区分个人和共享数据 | 分享使用权与分享数据分开设计。发布一个计算器不会自动让同事看到我的输入 |
| [Cloudflare Pages 上传](https://developers.cloudflare.com/pages/get-started/direct-upload/) 与 [回滚](https://developers.cloudflare.com/pages/configuration/rollbacks/) | 上传已构建文件，支持预览和切回历史生产部署 | 创作者本地构建。上传候选版、发布、关闭共享是三个独立动作 |
| [Teams Tabs](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/tabs/tabs-overview) | 清单登记托管地址和域名，在客户端嵌入网页 | 已经有稳定服务的应用可考虑这条路径。原服务负责可用性、鉴权和升级，平台不能替它发布或回滚 |
| [Hugging Face Static Spaces](https://huggingface.co/docs/hub/main/spaces-sdks-static) 与 [嵌入条件](https://huggingface.co/docs/hub/main/en/spaces-embed) | 静态页面无需运行计算实例。官方嵌入要求公开或 protected，后者的应用地址仍公开 | 参考运行模型。对只允许成员访问的工具，不能把隐藏源码当作限制应用访问 |

### 可以直接部署现成系统吗

- **有多种后端脚本和数据表需求时，优先试 [Windmill Full-code Apps](https://www.windmill.dev/docs/full_code_apps)。** 它已提供 React / Svelte 工程、脚本调用、数据表和[浏览器隔离](https://www.windmill.dev/docs/full_code_apps/sandbox_isolation)。[自托管](https://www.windmill.dev/docs/advanced/self_host)要管理 PostgreSQL、服务端和执行器。先用一个有代表性的应用验证内网部署、成员身份映射、私有嵌入和撤权，不能直接用公开链接代替成员授权。
- **已有独立容器环境且要原样运行各类服务时，可评估 [Dokploy](https://docs.dokploy.com/docs/core/providers)。** 它接受 ZIP、Git 和镜像，承担应用部署。[安装方案](https://docs.dokploy.com/docs/core/installation)涉及 Linux 和 Docker Swarm。部署成功仍需解决成员访问控制及嵌入。不要把部署权限开放给网页。
- **仅需分享浏览器工具时，建议复用现有后台。** 已有目录、成员登录、共享开关、SQLite 和卡片深链。补上版本管理与隔离展示即可。继续使用标准 HTML 和成熟构建工具，不开发专用语言、在线 IDE、包管理器或进程调度器。以上对比来自文档，尚未在团队环境试装。

## 给创建者的开发约定

建议先按现有应用能交付的文件决定接入方式。最实用的自测是把构建产物放到一台没有源码、没有开发服务的电脑上，在与平台一致的预览沙箱中完成一次核心操作。

| 手上已有的东西 | 交付方式 | 能否关掉作者电脑 |
| --- | --- | --- |
| 可独立运行的 HTML | 快捷上传，平台补齐清单 | 能，平台保存文件，每位访问者的浏览器执行 |
| 能构建为自包含页面的前端工程 | 用模板生成标准 ZIP，附带清单和可选图标 | 能，同一套运行方式 |
| 必须在运行时加载多个独立资源的静态站点 | 后续扩展资源托管，需支持有权限控制的资源分发 | 平台完整托管后能 |
| 已部署的网址，运行依赖原来的数据库或服务 | 登记受信任站点的可嵌入入口 | 取决于原服务是否独立在线 |
| 需要先启动 Python、Node.js 或连接私有系统的源码 | 先分离前后端，或交给独立应用托管服务 | 后端迁走且持续运行后能 |

### 第一期模板

| 模板 | 作者怎么改 | 交付产物 |
| --- | --- | --- |
| 零构建示例「工单时限计算器」 | 下载一个文件，改标题、计算规则和页面，保存后在平台预览 | 一个 UTF-8 HTML，包含样式、脚本和所需图片 |
| Vite + TypeScript 示例「工单分析看板」 | 用合成数据演示筛选、图表和主题同步。可替换为已有 React、Vue 等项目 | 模板打包生成一个可直接上传的 ZIP |

目录提供「开发模板」「内置应用」与「上传网页」。两套模板带有 README 和 AI.md，工程模板还包含清单、受限预览和打包脚本。源码模板与发布包分开，上传时只需选择生成的文件。

```text
工单分析看板.zip
├── app.json       应用清单
├── index.html     自包含的可交互页面
└── icon.png       可选的目录图标
```

### 首版应用清单

```json
{
  "schemaVersion": 1,
  "name": "工单分析看板",
  "description": "按服务等级和处理状态查看工单分布",
  "version": "1.1.0",
  "releaseNotes": "新增按服务等级筛选",
  "icon": "icon.png",
  "entry": "index.html",
  "capabilities": []
}
```

两个上传入口最终生成同一种版本记录。标准包由模板生成清单，单 HTML 由上传表单补齐。协议版本 `schemaVersion`、名称、版本标签和固定入口必填，说明、更新摘要、图标可选。`capabilities` 省略时为空，第一期不接受额外权限。应用 ID、归属、发布顺序和并发修订号由平台管理。版本标签只供展示，应用更新必须从原卡片的「版本管理 → 上传新版本」发起。同名上传不能覆盖别人的应用。

工程模板使用 [vite-plugin-singlefile](https://github.com/richardtallent/vite-plugin-singlefile) 内联脚本与样式。首期 ZIP 专门携带元数据与自包含页面。构建时发现外部脚本、字体或未打入包的动态模块，要指出具体依赖。上传时拒绝未知协议、未知能力、缺入口或多余文件，提示应上传发布包。模板通过 fflate 打包。服务端核对 ZIP 目录和文件头，使用 Node zlib 限制实际解压大小并校验 CRC，不解压到磁盘。拒绝目录越界、链接和重名冲突。参见 [OWASP 文件上传指南](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html)。

**后续兼容普通静态站点。** 遇到确实需要独立资源的应用，再扩展 `assets/` 目录并验证每份资源的授权、版本隔离、模块加载和跨源字体。使用 [Vite 相对路径](https://vite.dev/guide/build.html) `base: "./"`，应用内路由优先用 hash。后端源码和服务凭据始终留在服务端，不随网页包交付。

## 运行、权限与升级

### 浏览器边界

现有后台通过 Cookie 识别成员。应用文件要按其他成员编写的可执行内容处理。首版在预览和发布时共用以下边界。

- 后台外壳按当前成员身份请求已授权版本，接口只返回数据，使用 `no-store` 和 `nosniff`。不把用户 HTML 挂进后台静态目录，不提供可以在后台同源顶层直接执行的网页 URL。预览和正式运行使用同一个专用容器。
- 容器用 [iframe 沙箱](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe) 载入自包含页面，首版仅开放 `allow-scripts`，使用不透明来源。由平台先设置限制性内容安全策略，再装载内容。禁止访问宿主 DOM、打开弹窗、顶层跳转、表单外发和嵌入其他页面。仅允许包内脚本、样式及必要内联资源。不给网页平台 Cookie、账号信息、管理 API 或通用网络代理。不能依赖 [localStorage](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox) 保存数据。
- [connect-src](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/connect-src) 可约束脚本发起的连接，单靠它无法保证网页完全不外发。验证子页自身导航、外部资源加载、会话隔离与异常脚本对宿主可用性的影响。达不到所需隔离时需加强独立来源和网络管控，再决定可处理的数据范围。换端口无法隔离同一主机的 Cookie，见 [RFC 6265 §8.5](https://www.rfc-editor.org/rfc/rfc6265.html#section-8.5)。
- 若接入已有站点，先确认对方 [frame-ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors)、X-Frame-Options、登录和成员访问路径均支持嵌入。隐藏卡片无法撤销原站点的访问权。不能嵌入时明确告知，不绕过对方策略。

### 数据与单例

第一版计算器只保留页面内临时状态，离开后清空。下表是将来需要持久化或后台运行时可选的扩展方向，尚未开放给网页应用。

| 需求 | 数据归属和并发行为 |
| --- | --- |
| 记住我上次选的规则 | 按应用 ID 和登录成员隔离个人设置，作者也不能读取其他成员的设置 |
| 团队共同查看、各自维护自己的记录 | 以应用 ID 划分集合，服务端记录提交人，按行校验归属和修订号。可借鉴现有表单记录规则 |
| 多人编辑同一份排班表 | 共享同一份数据，按记录版本条件写入。并发冲突提示重新加载，防止后写覆盖 |
| 后台持续执行任务 | 独立执行服务按应用部署，按需控制副本数。任务按业务键去重，数据保存在持久存储中。访问网页不启动新服务 |

将来增加存储时，只通过按操作授权的接口读写。宿主核对 [消息发送窗口和来源](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage)，不透明来源的 `null` 值不能证明身份。使用绑定本次加载的专用通道，切换或销毁页面时关闭。服务端每次重新核对成员、应用、当前授权和数据范围，不信任页面自报身份。作者预览不得写入团队正式数据。

### 版本生命周期

| 操作 | 作者看到 | 团队看到 |
| --- | --- | --- |
| 首次上传 | 私人候选版，可预览、替换或放弃 | 不可见，猜到链接也不能取文件 |
| 首次发布并开启共享 | 当前版 v1 | 原链接打开 v1 |
| 上传 v2 | 单独预览 v2，v1 仍为当前版 | 继续打开 v1，无法直接取 v2 |
| 发布 v2 | 版本历史保留 v1 | 新打开用 v2，旧页面不强制重载 |
| 回退到 v1 | 切换当前版本，保留发布记录 | 原链接重新打开 v1 |
| 关闭共享 | 当前版本和历史仍由作者管理 | 后续访问立即拒绝，已打开页面在重新校验时卸载。已传给浏览器的文件无法收回 |

版本内容不可变，草稿和正式版的名称、说明与文件一起切换。共享开关独立于当前版本，回退不会自动重新共享。所有变更须校验所有者与 `revision`，用事务更新当前版本指向和修订号，失败保持旧版。回退网页不回滚业务数据。将来有持久数据时，需先核对数据格式兼容性。

## 存储与验证

- 应用 ID、所有者、共享状态和修订号沿用 [SharedAppsStore](../../apps/smbot/src/admin/shared-apps-store.ts)。SQLite schema 3 新增 `shared_web_versions`，按应用限制为一个当前版本、一个可替换草稿及最近十个历史版本。容量按网页 UTF-8 字节数和图标 data URL 长度累计，作者上限 64 MiB，整库网页内容上限 512 MiB。程序回退需要配套恢复旧库，见[运行手册](../guides/runbook.md)。
- [成员路由](../../apps/smbot/src/admin/platform-users.ts)只开放已登记的路径。无权访问与资源不存在返回相同错误。旧表单记录不授予网页访问权。打开页面后每 15 秒及窗口重新获得焦点时复核权限，失去访问权或无法确认权限会卸载页面。发现版本更新时保留输入，提示手动重新加载。
- [界面守卫](../../apps/web/src/ui-conventions.test.ts)按[设计规范](../../DESIGN.md)只放行 `WebAppFrame.tsx` 的 iframe。外层文档约束子页导航，内层加载作者页面。两个窗口之间只同步主题和接收就绪通知。未向应用开放管理接口、身份或任意请求转发。
- 使用 `ACP_PREVIEW_SHARED_APPS=1` 启动隔离预览，以两名合成成员走下表。AI Hot 的上游响应使用合成数据。

| 场景 | 通过条件 |
| --- | --- |
| A 上传，B 访问 | 私人时 B 无法取到内容。共享后 B 从卡片直接操作网页。A 关机仍可用。两人输入互不影响 |
| 两种模板 | A 分别用单 HTML 和模板 ZIP 发布。B 可直接计算或筛选图表。支持主题同步的示例跟随主题切换。错误 ZIP 提示具体原因，不能覆盖已发布版本 |
| 窗口与导航 | 桌面和 390px、浅色和深色下右侧填满，无双滚动。刷新、后退、侧栏返回、直达链接都正确。键盘可离开应用 |
| A 升级，B 继续用 | 候选版仅 A 可见。发布失败、并发冲突不破坏旧版本。成功后 B 用原链接看到新版和回退版 |
| 访问边界 | 用合成内容验证禁止操作。关闭共享后 B 不能重新获取文件。退出登录、切换账号后不显示上个会话的内容 |
| 老应用回归 | 旧表单记录可读写，关闭共享后仍能管理自己的历史。AI Hot 仍走已有内置视图 |

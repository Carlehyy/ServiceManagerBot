<h1 align="center">
  <a href="https://ai.carleopoc.top/home"><img src="docs/assets/readme/mark.svg" width="54" height="54" valign="middle" alt="合光"></a>
  企业智能协作平台
</h1>

<h3 align="center">每个人都有自己的 AI 助理，每个团队都有自己的数字员工。</h3>

<p align="center">
  超级助理（Personal Agent）记住你的工作习惯，事件中枢接收工单和告警，数字员工分头协作。<br>
  关键决定由你做，助理接着办。把好方法分享到开放社区，让同事也能用上。
</p>

<p align="center">
  <strong><a href="https://ai.carleopoc.top/">进入平台</a> · <a href="https://ai.carleopoc.top/home">探索产品</a> · <a href="https://ai.carleopoc.top/home#products">观看实录</a> · <a href="#快速开始">快速开始</a></strong>
</p>

<p align="center">
  <a href="docs/assets/readme/platform.svg">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/platform.svg#still">
      <img src="docs/assets/readme/platform.svg" width="100%" alt="平台功能关系图。Personal Agent 接收事件、跟进项目、委派数字员工并调用外部工具。你查阅知识库、做决定，在开放社区分享经验。">
    </picture>
  </a>
</p>

**蓝线表示任务流转。** 事件中枢收到告警后，先关联项目任务，再按规则直接分派或交给超级助理判断。你也可以在对话里让助理查排期、调用工具，或委派数字员工整理复测记录。

**紫线表示你参与的环节。** 你可以查阅知识库里的验收标准，和客户确认签收范围，再把可复用的清单分享到开放社区。

## 你的超级助理 · Personal Agent

> 滨江园区今天要验收，先说结论。我和陈夏还有什么要跟进？

[![在滨江园区项目的甘特图上打开超级助理，核对今天的复测和验收安排](docs/assets/readme/workspace.webp)](docs/assets/readme/workspace.webp)

<p align="center"><sub>工作区实拍 · 示例数据和对话均为模拟 · 点击查看原图</sub></p>

在图中的例子里，3 处门禁和 10 路视频通过了复测，东门还有 2 路视频延迟。助理建议分批验收，列出了上午要核对的记录和下午要与客户确认的问题。**是否分批，由你和客户决定。**

| 你可以这样说 | 超级助理可以做什么 |
| --- | --- |
| “记住，内部周报先写结论，客户报告先说影响。” | [按场景保存偏好](docs/guides/personal-assistant-preview.md#主会话记忆和个人技能)，换个话题也能沿用。 |
| “接着上次的验收安排，看看还有哪些任务快到期了。” | [接续跟进事项](docs/guides/personal-assistant-preview.md#跨对话跟进)，查询项目任务、负责人和截止日期。 |
| “把复测记录交给网络助手，按点位整理清单。” | [委派给已授权的助手](docs/guides/personal-assistant-preview.md#委派与上下文)，把执行结果带回对话。 |
| “以后写周报，参考我刚定稿的这版。” | 从明确采用的稿件中[学习个人写作方法](docs/guides/assistant-evals.md)，你可以查看效果、纠正或停用。 |

**换个会话，还记得你的写法吗？** 在一次[真实模型对照实验](docs/guides/assistant-long-run.md#同题对照)中，两款模型各写了 4 份新周报。接受过两次“先给结论”纠正的账号，**7/8** 份首稿用明确的结论开头，对照账号为 **0/8**。这组结果来自合成任务，衡量的是固定格式下的偏好延续。

超级助理目前[按成员开放试用](docs/guides/configuration.md#超级助理按成员试用)。已开通的成员可点击工作区左下角的助理名称，或双击小猫打开对话。

## 事件中枢 · 从接收告警到回写结果

有些工作从你的一句话开始，有些从一条告警开始。把监控、工单或审批系统通过 Webhook 接入事件中枢，开启自动处理，**即使你没有打开对话，助手也能开始跟进。**

<p align="center">
  <a href="docs/assets/readme/event-hub.svg">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/event-hub.svg#still">
      <img src="docs/assets/readme/event-hub.svg" width="100%" alt="事件中枢接收工单、告警或审批请求，匹配规则并关联项目任务，分派给数字员工或超级助理。助手可以直接反馈结果，也可以等你选定方案后继续办理。结果回写项目任务，预约复查的事项到期再次跟进。">
    </picture>
  </a>
</p>

**上方绿线**表示助手反馈结果，或预约复查、到期再跟进。**下方紫线**表示助手带着方案来请示，等你答复后，接着处理原来的事。

以滨江园区下午 3 点的验收为例，你提前告诉助理，**涉及客户承诺，先让我决定。**

1. **事件接入。** 监控系统发来告警，东门两路视频仍有延迟。
2. **匹配规则，关联任务。** 事件中枢找到对应的复测任务。后续记录满足合并条件时，归到同一事项。重复投递不会多派一次。
3. **分派执行。** 常规复测记录可以直接交给数字员工整理。这次告警涉及验收安排，按规则交给超级助理评估影响。
4. **你来决定。** 助理列出已通过的点位和暂缓验收的影响。你可以选择“拟定分批方案”“等待完整复测”，也可以自己写下决定。
5. **按决定续办。** 你选择“拟定分批方案”，确认只起草内部材料。助理接着准备草稿，不会替你向客户承诺交付日期。
6. **结果反馈。** 处理结果回写项目任务。若你选择等待复测，助理可以预约复查。新记录提前到达时，助理会提前跟进。

[![事件中枢完整工作区。左侧列出复测依据和暂缓影响，右侧比较两种方案，选中后显示本次批准范围。](docs/assets/readme/decision.webp)](docs/assets/readme/decision.webp)

在「事件总览」或「超级助理 → 工作事项」都能答复同一件事、查看续办结果。**事件显示“本轮已处理”，项目是否交付仍以任务进度和验收凭证为准。**

[体验模拟告警](https://ai.carleopoc.top/home#examples) · [接入事件中枢](docs/guides/smart-routing.md) · [查看受阻后如何协调](docs/guides/smart-routing.md#工作受阻后谁来跟进)

## 智能工作空间

<table>
<tr>
<td width="40%" valign="middle">

### 数字员工

把复测记录交给网络助手，按点位整理清单，再在同一段对话中起草客户通知。

[使用数字员工](docs/guides/服务经理智能团队使用指南.md#5-在数字员工里和助手对话)

</td>
<td width="60%"><a href="docs/assets/readme/employee.webp"><img src="docs/assets/readme/employee.webp" width="100%" alt="数字员工完整工作区，网络助手从验收表格继续起草客户通知"></a></td>
</tr>
<tr>
<td valign="middle">

### 项目管理

从甘特图看交付日期，切回任务清单核对负责人和进度，单独跟进东门视频复测。

[管理项目与任务](docs/guides/服务经理智能团队使用指南.md#7-项目管理)

</td>
<td><a href="docs/assets/readme/projects.webp"><img src="docs/assets/readme/projects.webp" width="100%" alt="项目管理完整工作区，在同一项目的甘特图与九项任务清单之间切换"></a></td>
</tr>
<tr>
<td valign="middle">

### 个人笔记

在会议纪要里记下待确认的事项，或用白板梳理思路。个人笔记仅自己可见。

[使用文档和白板](docs/guides/服务经理智能团队使用指南.md#8-个人笔记)

</td>
<td><a href="docs/assets/readme/notes.webp"><img src="docs/assets/readme/notes.webp" width="100%" alt="个人笔记完整工作区，验收碰头会的讨论要点、决定与两项后续行动"></a></td>
</tr>
<tr>
<td valign="middle">

### 外部集成

从市场安装插件，或接入自己的业务系统。在助理对话中调用工具，随时回查记录。

[浏览插件](docs/guides/personal-plugins.md) · [接入 HTTP 工具](docs/guides/personal-http-plugins.md)

</td>
<td><a href="docs/assets/readme/market.webp"><img src="docs/assets/readme/market.webp" width="100%" alt="成员打开插件市场，按分类筛选和安装工具"></a></td>
</tr>
</table>

- **[知识治理](docs/guides/knowledge.md)**　从个人或共享知识库检索回退条件，打开命中的原文核对细节。
- **[轻量应用](docs/guides/服务经理智能团队使用指南.md#-轻量应用后台轻量应用)**　把工单时限计算器这样的常用工具发布成网页应用，分享给同事。

## 开放社区

**一个人的好方法，可以成为团队下一次工作的起点。**

林舟把分批验收的做法写成案例，附上清单。陈夏下载后，在评论里补充了复测时间和对比截图的建议。下一位遇到类似问题的同事，搜索“分批验收”就能找到这份实践。

[![开放社区的优秀实践，展示分批验收案例、工单时限计算器、团队作者和可下载的清单](docs/assets/readme/community.webp)](docs/assets/readme/community.webp)

在 **热点话题** 里阅读团队精选、热榜和最新动态。在 **优秀实践** 里发图文、附资料、评论交流，也可以分别收藏案例和附件。由你选择发布什么，个人对话和笔记不会随帖子自动公开。

[浏览优秀实践](https://ai.carleopoc.top/community#best-practices) · [分享第一篇案例](docs/guides/服务经理智能团队使用指南.md#6-在优秀实践分享你的做法) · [配置团队信源](docs/guides/configuration.md#团队热点话题)

## 随时随地协作

| 在哪里工作 | 怎么接着做 |
| --- | --- |
| [浏览器](https://ai.carleopoc.top/) | 进入完整工作区，在处理项目、笔记或资料时唤起超级助理。 |
| [手机](docs/guides/服务经理智能团队使用指南.md#手机接续对话) | 在账户菜单打开「远程控制」，用手机扫码登录，接续数字员工对话、查看项目和笔记。 |
| [桌面灵动岛](docs/guides/服务经理智能团队使用指南.md#桌面灵动岛) | 使用同一成员账号登录桌面客户端，同步数字员工消息、任务状态和已读位置。 |
| [消息通道](docs/guides/message-channels.md) | 在微信、飞书、钉钉或 Discord 与助手对话，也可以用 MQTT 和 Webhook 接收设备与业务事件。 |

## 助手与扩展生态

**ZCode　·　Codex　·　DeepSeek Harness　·　CodeAgent 3.x　·　OpenBot v2**

[连接自己的电脑](docs/architecture/local-acp.md#从创建团队账号到开始对话)，让数字员工使用运行在 Windows、macOS 或 Linux 上的助手。前四种助手通过 ACP 接入，OpenBot v2 使用[独立的接入方式](docs/architecture/local-acp.md#数字员工专用的-openbot-目录)。

用 [Skill](docs/guides/assistant-extensions.md) 保存常用流程，用 [MCP](docs/guides/personal-plugins.md#接入外部-mcp-服务) 接入工具，或为自己的业务系统[开发插件](docs/guides/personal-plugins.md#开发一个-v1-插件包)。

## 企业管理

平台有两类用户。普通用户在个人工作区完成任务，管理员维护团队共同使用的资源。

| 普通用户 | 管理员 |
| --- | --- |
| 配置个人模型、助手与消息通道 | 管理平台账号、团队名称和用户反馈 |
| 建立个人知识库，邀请同事协作 | 维护平台共享知识库和成员授权 |
| 发布实践、交流做法、收藏资料 | 配置热点信源和每周话题，精选实用资料 |
| 从插件市场安装工具，管理个人插件 | 发布插件版本，管理市场上下架 |

<details>
<summary>查看管理员工作区 · 插件市场</summary>

[![管理员工作区完整截图，展示已上架的 11 款工具和插件版本管理入口](docs/assets/readme/plugins.webp)](docs/assets/readme/plugins.webp)

[管理员维护插件市场](docs/guides/personal-plugins.md#管理员维护插件市场) · [共享知识库授权](docs/guides/knowledge.md#42-成员授权)

</details>

## 快速开始

**初次体验**　无需登录即可[看超级助理的模拟对话](https://ai.carleopoc.top/home#personal)，或[观看四段功能实录](https://ai.carleopoc.top/home#products)。

**普通用户**　用团队账号[登录平台](https://ai.carleopoc.top/)，在「模型配置」添加[个人对话模型](docs/guides/configuration.md#个人模型配置)。已开通超级助理后，试着问“我负责的项目里，这周有哪些任务到期？”也可以进入「数字员工」选择已共享给你的助手。

**管理员**　从「用户管理」创建成员账号，在「团队配置」设置名称、社区内容与插件市场。部署与试用范围见[配置指南](docs/guides/configuration.md)。

**开发者**　在 macOS 或 Windows 上准备 Node.js 22+，从仓库根目录启动隔离预览。

```sh
npm ci
npm run build
npm run preview:assistant
```

打开终端打印的本地地址，用提示中的普通成员账号登录。打开超级助理，输入“委派助手整理会议记录”。预览使用临时目录、空闲回环端口和模拟助手，按 Ctrl+C 关闭。

要试用文件计算，请按[预览指南](docs/guides/personal-assistant-preview.md#准备与启动)单独安装 Node.js 24 运行环境与依赖。要单独预览知识治理，构建后运行 `npx tsx apps/smbot/tests/fixtures/knowledge-preview.ts`。

## 未来协作

**产品愿景，以下场景仍在规划中。**

- **个人助理协调一天的工作**　早上汇总风险，白天协调专业助手，在需要改变交付承诺时请你决定，晚上依据执行结果整理下一步。[体验模拟项目](https://ai.carleopoc.top/home#future)
- **企业内部的 AI 能力共享社区**　希望成员在读完一篇实践后，还能找到作者分享的助手、技能、插件或应用，带回自己的工作空间试用，再把改进反馈给作者。

## 文档与开发

[文档索引](docs/README.md) · [成员指南](docs/guides/服务经理智能团队使用指南.md) · [云端 Docker 部署](docs/guides/cloud-docker.md) · [运行与回滚](docs/guides/runbook.md) · [更新记录](CHANGELOG.md)

<details>
<summary>系统架构、源码入口与本地检查</summary>

```mermaid
flowchart TB
  web["Web 工作区"] --> server["TypeScript 单进程 · API 与消息处理"]
  channels["工单、监控、审批"] -->|Webhook| hub["事件中枢"]
  hub -->|任务登记与关联| tasks["项目管理"]
  hub -->|按策略判断| personal
  hub -->|规则直派| agents
  server -->|查看进展与提交决定| hub
  server --> personal["超级助理 · 个人记忆与工具"]
  personal -->|授权委派| agents["数字员工"]
  server -->|直接对话| agents
  server -->|知识治理| wiki["WeKnora"]
  daemon["用户电脑上的 Daemon"] -->|主动连接平台| server
  agents -.经已有连接派发任务.-> daemon
  daemon --> local["ACP 助手或 OpenBot v2"]
```

- [服务端](apps/smbot/src/) · [Web 工作区](apps/web/src/) · [页面归属](apps/web/src/pages/admin/OWNERSHIP.md) · [设计规范](DESIGN.md)
- [Daemon](apps/smbot-daemon/src/) · [配对与权限](docs/architecture/local-acp.md) · [超级助理扩展](docs/guides/assistant-extensions.md)
- Windows、macOS 和 Linux 从 Daemon 0.29.0 起优先通过 WebSocket 升级，传输慢时自动切换到 HTTPS。已配对电脑在 WebSocket 持续不可用时也能独立检查和安装更新。详见[运行手册](docs/guides/runbook.md)。
- 本地检查依次运行 `npm run typecheck`、`npm test`、`npm run build`。参见 [macOS 已知差异](docs/releases/1.0.0-rc.4.md)。Windows 安装包仅在 Windows 上运行 `npm run build:daemon` 构建。
- 开发使用隔离数据和发件箱，不连接真实网关。配置与凭据由部署环境提供。Python 版仅作回退，保留原目录。详见[工作区约定](AGENTS.md)。

</details>

仓库标识 `ServiceManagerBot` · [许可声明](package.json) `UNLICENSED`

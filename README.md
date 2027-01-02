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

## 你的超级助理 · Personal Agent

使用自己 Mac 上的 Codex 数字员工时，可开启[双向实时协同](docs/guides/平台使用指南.md#5-在数字员工里和助手对话)，在网页和同一线程的终端之间接续任务。生成中按 Enter 补充，或从「发送方式」排到下一轮。

**换个话题，工作也能接着做。** 超级助理记住你的偏好，跨会话跟进未完成的事项。你可以把任务交给已授权的数字员工，直接在对话里查看结果。

超级助理会跟随新回复。上滑回看可保持位置，点击「有新回复」回到底部。输入框旁的「＋」打开工作文件，可上传图片、PDF 和 Office 文档。图片随问题发送，文档可选页读取文字和图像，支持连续看图追问。详见[附件与执行过程](docs/guides/personal-assistant-preview.md#附件与执行过程)。

每位普通成员在「工作文件 → 个人目录」中管理自己的文件、历史版本和回收站。写入意外中断后，下次访问会核对并恢复已提交的内容。维护者可查看[异常恢复和并发验证](docs/guides/runbook.md#个人目录异常恢复与并发验证)及[离线备份和还原](docs/guides/assistant-workspace-backup.md)。

从左下角账户菜单选择「远程控制」下方的「超级助理」，在「常规设置」预览助理名称、选择主备模型，或开启仅本次窗口生效的临时只读。左侧圆点标出有修改的分区，点击「保存全部修改」一起生效。窄屏时功能栏显示在上方。浮窗的「更多操作 → 超级助理设置」和宽屏全屏左下角的「超级助理设置」也会打开[同一设置页](docs/guides/personal-assistant-preview.md#复现)。

在「助手管理 → 我的电脑」添加电脑，点「授权并生成安装命令」，在本人电脑完成配对。已接入的老电脑只需在第一次任务中点一次「授权并执行」。之后可直接告诉超级助理要做什么，也可以从输入框旁的「我的电脑」选择一台或多台设备后回到对话。无需登记数字员工或预设操作。

可以直接说“在「办公电脑」上，把交付资料里每个项目最新一份已验收报告打成压缩包发给我”。助理会按实际操作结果继续处理，取回文件后可在操作卡下载。在一台已授权电脑上办文件任务或检查磁盘空间，助理可以检查可用工具，遇到启动失败或参数不兼容时自动修正，最多两次。完全控制开启后，助理按本次任务生成的命令也会自动执行，权限限于目标机运行 Daemon 的系统账号。可在「超级助理权限」关闭完全控制。详见[多电脑协同](docs/guides/personal-assistant-preview.md#多电脑协同)。

超级助理和数字员工都可以打开[会话成果](docs/guides/personal-assistant-preview.md#会话成果与版本对比)，按名称和类型找回当前对话中的报告、文件、图表与表格。预览有多个版本的报告时，可自选两版，按章节看改动，核对表格和图表里的数据差额。

在超级助理或数字员工中输入「画柱状图：一月 12，二月 19，三月 15」，可以在图表中核对数值、切换表格并下载。要比较多组数据，可发送「画分组柱状图：一月 计划 12件 实际 10件；二月 计划 18件 实际 19件」，点图例可单独查看计划或实际。点「放大表格」或图表下的「数据表 → 分析数据」，可按字段筛选、汇总、生成对比图并下载结果，详见[表格分析](docs/guides/personal-assistant-preview.md#表格分析)。超级助理还能从本人可见的项目记录打开任务，生成个人报告，按版本追问并导出 Markdown 或 PDF。两端都可将报告导出为可编辑的 Word 文档或可计算的 Excel 工作簿，图表和流程图可单独保存为 PNG。详见[Office 与图片导出](docs/guides/personal-assistant-preview.md#office-与图片导出)。两端的报告 PDF 和数字员工的会话 PDF 均保留图表、流程图和公式，图表对应的完整数值可在数据附录中复核。见[图表、业务来源与报告](docs/guides/personal-assistant-preview.md#图表业务来源与报告)。

[![在项目甘特图旁打开超级助理，查看任务进展和待办](docs/assets/readme/workspace.webp)](docs/assets/readme/workspace.webp)

<p align="center"><sub>工作区实拍 · 示例数据和对话均为模拟 · 点击查看原图</sub></p>

在[两款模型的对照实验](docs/guides/assistant-long-run.md#同题对照)中，经过两次偏好纠正后，**8 份新周报中有 7 份**按要求先写结论，对照组为 **0 份**。实验使用合成任务。

超级助理和数字员工都支持[阅读和导出回复](docs/guides/personal-assistant-preview.md#阅读和导出回复)。可以在对话里查看公式、放大流程图、复制代码，或把表格粘贴到 Excel。

想保留可下载的文档，可以让超级助理「生成一份周报.md 文件」，再在同一对话中要求修订。点回复下方的[成果卡片](docs/guides/personal-assistant-preview.md#文件成果和历史版本)预览、切换版本或下载。两端的 Markdown 成果都能[按目录阅读、搜索正文和核对本版来源](docs/guides/personal-assistant-preview.md#阅读报告与核对来源)。数字员工交付的图片、表格和 PDF 也可以直接打开。

所有现有和新增普通成员都默认拥有[独立工作空间](docs/guides/configuration.md#超级助理个人目录)。首次使用个人目录时自动分配存储，成员无需安装软件或申请开通。Windows 维护者可以[一键核对所有成员的目录绑定并抽检读写隔离](docs/guides/runbook.md#一键验证工作空间隔离)，无需成员提供密码或参与测试。

在「超级助理 → 工作文件 → 个人目录」上传表格、选择文件夹，对助理说「把工单目录里本月的 CSV 按部门汇总金额，生成月报.csv」。每个普通成员有独立目录，可跨会话下载成果、查看历史版本和还原误删文件。详见[使用与验收](docs/guides/personal-assistant-preview.md#个人目录)。

[了解记忆与技能](docs/guides/personal-assistant-preview.md#主会话记忆和个人技能) · [跨会话跟进](docs/guides/personal-assistant-preview.md#跨对话跟进) · [委派任务](docs/guides/personal-assistant-preview.md#委派与上下文) · [工作空间配置](docs/guides/configuration.md#超级助理访问范围)

在账户菜单打开[用户画像](docs/guides/personal-assistant-preview.md#用户画像)，可手动分析近期发言，也可选择自己的模型开启自动分析。数字员工和超级助理的不同会话里出现新的工作习惯时，入口会提醒你查看原文依据。

## 事件中枢 · 从接收告警到回写结果

**不用守着对话窗口，任务也能持续推进。** 事件中枢通过 Webhook 接收工单、告警和审批请求，可在事件中枢独立接入通道、设置规则，也可在超级助理里完成配置。规则按顺序匹配，剩余消息可交给超级助理分诊。首次请示和无需跟进的消息保留记录，正式办理前登记或复用项目任务。你可以在事件总览查看待决策事项，直接在聊天或站内提醒处理请示、查看私人成果并要求修改。超级助理和数字员工的提醒显示在输入框上方，可单独滚动。多条提醒合在一张卡里，点数量可展开列表。手机上卡片在导航上方，正文可单独滚动，输入时自动缩小。在「事件中枢 → 提醒设置」开启自动弹窗后，同一账号在多台设备上只由一个可用的前台窗口弹出本批新决策。电脑助手按本机模型办理，可与超级助理同时分析彼此独立的事项。同一线索或任务仍依次办理，执行记录可查每轮排队、等待电脑释放连接和办理的用时。复杂事件即使仅供内部取舍，也按复杂档分析。主备模型保留手动设置，沿用相同的决策核验。核验失败时可查看原文、重新分析或补充意见。

<p align="center">
  <a href="docs/assets/readme/event-hub.svg">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/event-hub.svg#still">
      <img src="docs/assets/readme/event-hub.svg" width="100%" alt="事件中枢接收工单、告警或审批请求，匹配规则并关联项目任务，分派给数字员工或超级助理。助手可以直接反馈结果，也可以等你选定方案后继续办理。结果回写项目任务，预约复查的事项到期再次跟进。">
    </picture>
  </a>
</p>

助手可以直接回写结果，也可以预约复查。需要你决定时，助手会列出依据和可选方案。你确认后，助手按授权范围继续办理，进展和结果都保留在原事项里。

[![事件中枢完整工作区。左侧列出复测依据和暂缓影响，右侧比较两种方案，选中后显示本次批准范围。](docs/assets/readme/decision.webp)](docs/assets/readme/decision.webp)

在超级助理里描述分派要求，核对规则、试跑样例后一次保存。需要你决定时，卡片出现在正在使用的超级助理对话中，其他页面在右下角提醒。可先讨论或稍后再看，确认后沿用原任务续办。

在执行记录里可逐次核对主备模型、输出上限、用量和切换原因。连续截断后可从「分析未完成」提醒查看原文或重新分析，原事项和已确认的处理范围不变。

个人超级助理按事项复杂度选择推理档位，保留你明确设置的模型与输出上限。在「执行记录」查看每次调用、补试及耗时，在「事件总览 → 处理统计」比较近 24 小时的分析表现。

[体验模拟告警](https://ai.carleopoc.top/home#examples) · [接入事件中枢](docs/guides/smart-routing.md) · [查看受阻后如何协调](docs/guides/smart-routing.md#工作受阻后谁来跟进)

## 智能工作空间

<table>
<tr>
<td width="40%" valign="middle">

### 数字员工

平台与 Daemon 0.36.0 配合使用时，直接在数字员工里交给 Codex、ZCode 或 DeepSeek Harness 的任务可以跨天运行。排队和启动最多用 10 分钟，开始执行后每次新进展都会重新计时，连续 1 小时没有进展时检查执行状态。平台和 Daemon 0.37.0 起支持静默命令核对，确认命令仍在执行时提醒并继续等待，无法确认时按空闲中断。可以随时点「中断生成」。双方支持 0.37.1 任务控制时，页面会等待目标电脑确认。断线后平台继续核对，无法确认停止时暂停后续消息，请在目标电脑核实后新建会话。中断前写入的文件或已发布的应用可能已经生效，请先核对结果。

Daemon 0.42.1 支持显示更长的 Codex 追问。若原会话因追问回执暂停发送，保持 Mac 上的 Codex 在线，重新打开数字员工会话。核对通过后可以继续发送，无需开启「同步桌面消息」。之前明确标为「未发送」的消息需要手动重试。

Mac Daemon 自动同步本人 DeepSeek Harness 和 ZCode 数字员工符合条件的原生会话。0.47.0 起，接入的 ZCode 独立终端也能双向发言、补充和中断。网页可选排队到下一轮。未接入的终端保留消息同步和释放后交接。详见[Mac 桌面会话同步](docs/guides/configuration.md#mac-桌面会话同步)。

Daemon 0.40.0 在电脑详情的「运行数据」显示实时并发上限、资源压力和执行健康。独立后台任务卡死时自动隔离和回收，连续故障按助手单独冷却。任务已提交但结果不明时只核对原会话。详见[执行健康与故障隔离](docs/architecture/daemon-connectors.md#执行健康与故障隔离0400)。

Daemon 0.39.0 支持重新接管 Codex、ZCode 和 DeepSeek Harness 的独立后台任务。连接进程重启时，执行进程可以继续工作。重连后平台可继续接收原答复、停止任务和接续排队消息。执行进程也已退出时，只对已提交任务核对原结果。若显示结果无法确认，请先检查目标电脑上的文件和原生会话，避免重复执行。[恢复范围和限制](docs/architecture/daemon-connectors.md#执行中任务接管0390)。

在「助手管理 → 我的电脑」点击助手数量打开电脑详情。可查看运行数据、最近指令及接收耗时。平台与 Daemon 0.36.1 支持在安装期间「立即采样」。断线或重启后，平台自动核对同一配对下的指令状态，不会自动重发原操作。若显示「结果未知」，请先到目标电脑核实。详见[遥测与指令回执](docs/architecture/daemon-connectors.md#遥测与指令回执)。

从 Daemon 0.45.0 起，Mac 上的本人 Codex 数字员工会自动发现已有的本机共享服务。新会话首轮成功后自动同步，旧原生会话先在本机核对历史。未上传的旧问答须由本人手动开启同步，已停止同步的会话不会自动重开。无需修改 Codex 配置或启动命令。详见[终端协同](docs/guides/configuration.md#mac-桌面会话同步)。

Daemon 0.34.0 在数字员工输入区提示本人桌面会话的占用、断连和记录冲突，保留草稿，暂停未确认的重复提交。连接优先使用 WebSocket，升级受阻时尝试同源 HTTPS 长轮询。启用 Mac 桌面联动后，环境检测会区分电脑在线和桌面已连接。桌面未连接时请先手动打开相应客户端。遇到会话冲突请先核对本地执行结果，必要时从上一次可信回复创建分支。

按任务选择合适的助手，在同一段对话里持续协作。本人修改 Codex、ZCode 或 DeepSeek Harness 助手的默认模型和思考深度后，只有新建的会话继承这些选择。Mac 版 Daemon 0.32.0 可核实 Codex 原写入端并自动接续本人已绑定的数字员工会话。从 0.32.1 起，在数字员工页面发送新消息时，还能通过支持归档恢复的 Codex ACP 适配器恢复本地已归档的原线程。会话检查和消息同步在后台进行，遇到需要处理的问题才提示。执行时显示耗时，完成后一次展示最终答复和交付文件。给 Codex、ZCode 或 DeepSeek Harness 的消息以 `/plan` 加空格开头时，本轮只要求制定方案。

手机打开数字员工会话后，顶部可查看「会话成果」「会话记录」，点「…」新建会话、搜索或打开导航。最新提问最多预览五行，之前的提问最多预览三行。点提问下方的箭头展开或收起全文，复制会保留完整内容。点消息旁的「…」查看可用操作。工作提醒在输入框上方显示一行，点开即可处理。上翻后点「最新」回到对话末尾。手机上可直接点回复下方的图片或「查看图片」放大查看，下载图标可保存原图。

支持附件的数字员工会话可点闪电图标，把常用指令插入草稿再编辑发送。回看旧消息或手机屏幕较矮时，空闲输入栏收成一行。点输入框即可展开工具栏。手机上的模型按钮只显示型号，点开后可以查看和调整思考深度。快捷内容随个人账号保存。

[使用数字员工](docs/guides/平台使用指南.md#5-在数字员工里和助手对话)

</td>
<td width="60%"><a href="docs/assets/readme/employee.webp"><img src="docs/assets/readme/employee.webp" width="100%" alt="数字员工完整工作区，网络助手从验收表格继续起草客户通知"></a></td>
</tr>
<tr>
<td valign="middle">

### 日程管理

用甘特图统筹排期，在任务清单中跟进负责人、截止日期和进度。一级任务可标为里程碑。进度按层级等权汇总，全部完成后仍可编辑，手动结项后锁定。

在「团队沟通」中按项目找人、私聊、查找消息和文件。手机切回前台或浏览器恢复页面时，未读数和会话自动刷新。弱网中断后会自动补取消息。多窗口同时打开时，只有当前聚焦窗口中可见的消息才会标为已读。也可以让[超级助理](docs/guides/personal-assistant-preview.md#团队私聊)查找你和同事的聊天记录、确认后向多人分别发送私聊，或开启新私聊自动摘要和自动拟回复。助理结合近期聊天和你对这位同事的表达习惯准备草稿，遇到临时故障会自动重试。仍未生成时可查看具体原因并点击「重新拟回复」，确认后才会发送。任务详情可直接联系负责人。任务卡片仅在双方都有查看权限时可用，消息转任务和附件存入项目均需本人确认。

[管理项目与任务](docs/guides/平台使用指南.md#7-日程管理)

</td>
<td><a href="docs/assets/readme/projects.webp"><img src="docs/assets/readme/projects.webp" width="100%" alt="日程管理完整工作区，在同一项目的甘特图与九项任务清单之间切换"></a></td>
</tr>
<tr>
<td valign="middle">

### 个人笔记

用文档记录工作，用白板梳理思路。个人笔记仅自己可见。

[使用文档和白板](docs/guides/平台使用指南.md#8-个人笔记)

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

- **[知识治理](docs/guides/knowledge.md)**　检索个人或共享知识库，回到原文核对依据。
- **[轻量应用](docs/guides/平台使用指南.md#-轻量应用后台轻量应用)**　把常用工具发布成网页应用，分享给同事。

## 开放社区

**把个人经验变成团队能复用的资料。** 在「优秀实践」分享方法和附件，与同事讨论、收藏和复用。在「热点话题」查看团队精选和最新动态。

[![开放社区的优秀实践，展示分批验收案例、工单时限计算器、团队作者和可下载的清单](docs/assets/readme/community.webp)](docs/assets/readme/community.webp)

[浏览优秀实践](https://ai.carleopoc.top/community#best-practices) · [分享第一篇案例](docs/guides/平台使用指南.md#6-在优秀实践分享你的做法) · [配置团队信源](docs/guides/configuration.md#团队热点话题)

## 随时随地协作

| 在哪里工作 | 怎么接着做 |
| --- | --- |
| [浏览器](https://ai.carleopoc.top/) | 进入完整工作区，在处理项目、笔记或资料时唤起超级助理。 |
| [手机](docs/guides/平台使用指南.md#手机接续对话) | 在账户菜单打开「远程控制」，用手机扫码登录，接续数字员工对话、查看项目和笔记。 |
| [桌面灵动岛](docs/guides/平台使用指南.md#桌面灵动岛) | 使用同一成员账号登录桌面客户端，同步数字员工消息、任务状态和已读位置。 |
| [消息通道](docs/guides/message-channels.md) | 在微信、飞书、钉钉或 Discord 与助手对话，也可以用 MQTT 和 Webhook 接收设备与业务事件。 |

## 快速开始

**初次体验**　无需登录即可[看超级助理的模拟对话](https://ai.carleopoc.top/home#personal)，或[观看四段功能实录](https://ai.carleopoc.top/home#products)。

**普通用户**　用团队账号[登录平台](https://ai.carleopoc.top/)，在「模型配置」添加[个人对话模型](docs/guides/configuration.md#个人模型配置)。已开通的成员可从工作区左下角打开超级助理，也可以在「数字员工」选择已授权的助手。在「超级助理设置」选定备用模型后，主模型断连或流式回复不完整时，备用模型会接手当前步骤，下一轮仍优先使用主模型。

**管理员**　从「用户管理」创建成员账号，在「团队配置」设置名称、社区内容与插件市场。部署与试用范围见[配置指南](docs/guides/configuration.md)。

**开发者**　在 macOS 或 Windows 上准备 Node.js 22+，从仓库根目录启动隔离预览。

```sh
npm ci
npm run build
npm run preview:assistant
```

打开终端打印的本地地址，用提示中的普通成员账号登录。预览使用临时目录、空闲回环端口和模拟助手，按 Ctrl+C 关闭。

要试用文件计算，请按[预览指南](docs/guides/personal-assistant-preview.md#准备与启动)单独安装 Node.js 24 运行环境与依赖。要单独预览知识治理，构建后运行 `npx tsx apps/smbot/tests/fixtures/knowledge-preview.ts`。

## 平台运行

管理员在「运行管理 → [平台运行](docs/guides/operations.md)」默认看到后台自动整理的运营建议。平台从超级助理、数字员工和事件中枢寻找质量问题、未满足需求、重复劳动、复用机会和性能异常。按场景和失败阶段归组，明确测试与来源待核记录分开统计。近 28 天综合分析排除这两类记录，核对独立发现、同环境对照和反例。开启跨案例分析后，平台会预留专用额度，跨场景比较同类执行异常，提示等待原因和扫描停滞。单案连续失败会自动延长重试间隔，恢复时只分析已有证据。综合分析输出未通过校验时，平台会自动改用简短的判断和引用重试。展开可查看根因、对照和反例，直接预览或复制 Codex 调查方案。采纳后可按证据生成修复任务书。云端自动关联修复版本与已通过的专项回归，跨主题观察同类新任务，满足回归和线上效果条件后由管理员确认。严重问题、显著增长和复发通过管理员侧栏和站内提示提醒。

在「分析设置」选择已有的云端生成模型或热点话题模型即可试分析、发现问题和跟踪改动效果，无需增加环境变量。公网模型默认接收固定分类和状态。管理员可选择「脱敏语义」分析问答和必要上下文、重评历史案例并对照上次判断。可查看版次、耗时和文件交付的本地核验依据及每轮模型调用结果。「使用与需求」提供分析质量评估，支持给案例标注预期和必查线索，重评后查看误报、漏报、已修正和新增偏差。可逐项复核原因依据、建议可行性和验证方法，查看必查线索完整率。

## 文档与开发

[文档索引](docs/README.md) · [成员指南](docs/guides/平台使用指南.md) · [云端 Docker 部署](docs/guides/cloud-docker.md) · [运行与回滚](docs/guides/runbook.md) · [更新记录](CHANGELOG.md)

<details>
<summary>系统架构、源码入口与本地检查</summary>

```mermaid
flowchart TB
  web["Web 工作区"] --> server["TypeScript 单进程 · API 与消息处理"]
  channels["工单、监控、审批"] -->|Webhook| hub["事件中枢"]
  hub -->|任务登记与关联| tasks["日程管理"]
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
- [Daemon](apps/smbot-daemon/src/) · [连接与会话一致性](docs/architecture/daemon-connectors.md) · [配对与权限](docs/architecture/local-acp.md) · [超级助理扩展](docs/guides/assistant-extensions.md)
- Windows、macOS 和 Linux 从 Daemon 0.29.0 起优先通过 WebSocket 升级，传输慢时自动切换到 HTTPS。已配对电脑在 WebSocket 持续不可用时也能独立检查和安装更新。详见[运行手册](docs/guides/runbook.md)。
- 本地检查依次运行 `npm run typecheck`、`npm test`、`npm run build`。参见 [macOS 已知差异](docs/releases/1.0.0-rc.4.md)。Windows 安装包仅在 Windows 上运行 `npm run build:daemon` 构建。
- 开发使用隔离数据和发件箱，不连接真实网关。配置与凭据由部署环境提供。Python 版仅作回退，保留原目录。详见[工作区约定](AGENTS.md)。

</details>

[许可声明](package.json) `UNLICENSED`

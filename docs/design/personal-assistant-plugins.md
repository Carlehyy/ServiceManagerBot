# 超级助理的个人插件与 Octop 调研

2026-12-24 · 前期调研，以下为调研时的状态。当前实现见[个人插件指南](../guides/personal-plugins.md)。对照 [Octop 1.0.3b14](https://github.com/TencentCloud/Octop/tree/5f4f620c9ea055bedce7d7681337fe4992e4fb82) 与本仓库 `43fcae7`。

建议普通成员在「外部集成」添加自己的插件，配置完成后自行打开「允许超级助理使用」。同一成员的不同对话沿用本人的选择。其他成员、管理员工作区、受委派的数字员工均不能列出、配置或调用这份插件。首期无需建设公共市场。

## 上传后到底能不能用

先看三个例子。前两个来自 Octop 市场，第三个是本平台拟接入的业务。

| 插件 | 安装环境需要什么 | 用户预先配置什么 | 每次对话提供什么 |
|---|---|---|---|
| 单位换算 0.1.0 | Octop 运行环境，没声明额外依赖 | 无 | 数值、原单位、目标单位 |
| 天气 0.2.2 | 安装 `httpx`，可访问 Open-Meteo 地理编码和预报接口 | 无需个人 API Key | 城市、天数 |
| 小鲁班发送消息 | 部署方配置可用的上游服务 | 本人的发送 Token，另行允许超级助理使用 | 收件人、正文，预览后由本人确认发送 |

所以，安装成功只说明宿主接受了包。无配置的工具在启用且运行条件满足时就能用。需要账号授权的服务必须先连接。即使不需要密钥，内网也可能无法访问公网天气服务。启用只让模型有机会选择工具，并不保证每轮调用。

调研当天从[官方市场](https://octop.cloud/plugins)的[目录接口](https://octop.cloud/api/market/plugins)取得 28 个条目，均标为 `tool`。逐包核对 SHA-256 与目录一致，16 个声明了 Python 依赖。静态检索包内 Python 文件，均未发现 `config_fields` 或 `get_tool_config`。这个结果只描述当日样本。目录类型也不能替代实际工具发现，例如[专家工作台示例](https://github.com/TencentCloud/Octop/blob/5f4f620c9ea055bedce7d7681337fe4992e4fb82/examples/plugins/expert-workbench-app/main.py)只提供页面，入口没有注册可调用工具。

## Octop 如何安装、启用和调用

1. **发现与分发。** 市场提供名称、版本、下载地址等元数据。选择安装后由 Octop 服务端取回 ZIP。也可用本地 ZIP、下载直链，或通过 CLI 安装开发目录。上传到自己的实例不会自动上架官方市场。内网可以单独提供目录和下载地址。见[市场协议](https://github.com/TencentCloud/Octop/blob/5f4f620c9ea055bedce7d7681337fe4992e4fb82/docs/private-market.md)和[安装接口](https://github.com/TencentCloud/Octop/blob/5f4f620c9ea055bedce7d7681337fe4992e4fb82/src/octop/api/routers/plugins.py#L250-L389)。
2. **安装与加载。** 安装操作受平台权限控制。服务端校验包结构、清单及期望的 ID、版本，在暂存目录安装依赖，换入实例插件目录后加载 Python 入口并注册。失败时尝试恢复旧版本。即使插件原本已停用，安装路径也会先加载再按开关卸载。因此把这套上传入口开放给普通成员会让成员代码在共享宿主运行。见[安装实现](https://github.com/TencentCloud/Octop/blob/5f4f620c9ea055bedce7d7681337fe4992e4fb82/src/octop/infra/agents/plugins/manager.py#L1118-L1216)。
3. **选择范围。** 实例维护全局开关和可见范围，Agent 另存插件开关、工具开关和工具配置。示例说明提到手工启用，但当前[默认值代码](https://github.com/TencentCloud/Octop/blob/5f4f620c9ea055bedce7d7681337fe4992e4fb82/src/octop/infra/agents/plugins/plugin_tool_defaults.py)会为全局已启用、Agent 未关闭的普通插件补齐默认开启的工具。部分[内置基础设施插件](https://github.com/TencentCloud/Octop/blob/5f4f620c9ea055bedce7d7681337fe4992e4fb82/src/octop/infra/agents/plugins/manager.py#L551-L558)默认关。Agent 的单独配置并不提供安装包级的个人隔离。
4. **原生 Agent 调用。** 以“上海未来三天天气”为例，宿主把可用工具的名称、描述和参数结构交给模型。模型可选择 `get_weather` 并给出城市和天数。宿主调用 Python 函数，将结果交回模型，还可用随包界面渲染卡片。工具设置通过请求上下文注入。见[工具装配](https://github.com/TencentCloud/Octop/blob/5f4f620c9ea055bedce7d7681337fe4992e4fb82/src/octop/infra/agents/manager.py#L5657-L5790)和[配置注入](https://github.com/TencentCloud/Octop/blob/5f4f620c9ea055bedce7d7681337fe4992e4fb82/src/octop/infra/agents/manager.py#L5407-L5423)。
5. **其他接入方式。** 对接外部 ACP Agent 时，Octop 可以把可用工具通过[本机 MCP 桥](https://github.com/TencentCloud/Octop/blob/5f4f620c9ea055bedce7d7681337fe4992e4fb82/src/octop/infra/agents/acp/plugins_mcp.py)提供给它。Skill 插件则把技能目录[同步到 Agent 工作区](https://github.com/TencentCloud/Octop/blob/5f4f620c9ea055bedce7d7681337fe4992e4fb82/src/octop/infra/agents/plugins/manager.py#L1378-L1416)，已有同名技能不会被覆盖。

## 开发者需要写什么

Octop 的[打包规范](https://github.com/TencentCloud/Octop/blob/5f4f620c9ea055bedce7d7681337fe4992e4fb82/docs/plugin-package.md)要求每个 ZIP 只有一个插件根目录。清单 `plugin.yaml` 必填 `id` 和 `version`，通常写上名称、描述、类型和入口。Python 入口默认 `main.py`，须导出 `setup(ctx)`。可声明依赖和附带已构建的界面。四类插件分别注册工具、技能目录、模型调用中间件或消息通道。

开发工具可从[官方示例](https://github.com/TencentCloud/Octop/blob/5f4f620c9ea055bedce7d7681337fe4992e4fb82/plugins/demo-toolkit/main.py)入手。函数形参定义模型可填写的业务参数，`ctx.tool` 注册函数和描述。`config_fields` 声明由用户预先填写的设置，[控制台](https://github.com/TencentCloud/Octop/blob/5f4f620c9ea055bedce7d7681337fe4992e4fb82/dashboard/src/pages/Agent/Personalization/components/AgentPluginsPanel.tsx#L69-L104)据此生成表单，函数用 `get_tool_config` 读取当前 Agent 的设置。例子中的回显前缀可选，消息文本每次传入。只教工作方法则参考[技能示例](https://github.com/TencentCloud/Octop/tree/5f4f620c9ea055bedce7d7681337fe4992e4fb82/plugins/demo-greeting-skill)，用 `ctx.skills` 注册包含 `SKILL.md` 的目录。

## 本平台建议

### 插件、MCP 和 Skill 如何组合

| 用户想做什么 | 开发者提供什么 | 超级助理如何使用 |
|---|---|---|
| 按指定格式写周报 | 纯文本 Skill | 按本人开关加入工作方法，无新增数据权限 |
| 查询本人有权访问的工单 | 独立 MCP 服务和平台登记的工具策略 | 父进程用本人连接发现工具，只开放已授权查询 |
| 按周报格式汇总工单 | 以上两者，Skill 声明依赖的查询工具 | 工具可用才加载这条说明，模型取数后再组织内容 |
| 通过已有小鲁班连接发消息 | 平台内置 Provider，复用发送服务 | 生成预览，本人确认后按本人连接发送 |

**个人插件包建议只装声明和说明文件。** 清单记录名称、版本、平台已支持的连接类型、申请的工具及可选 Skill。用户上传后解析并预览，不运行包内 Python、JS、安装脚本或自带前端。上传 Skill 不会凭空获得数据接口。新增外部系统需要先由开发者部署 MCP 服务并登记接入规则，或由平台实现对应 Provider。现有 Octop ZIP 无法直接导入执行。若将来要支持原样运行第三方代码，需要另行设计按人隔离的执行环境。

### 「外部集成」中的用户路径

1. 成员打开「我的插件」，选择添加已支持的连接或导入个人声明包。只保存到本人名下，默认关闭。导入时显示能力、读写范围和缺失配置。
2. 能复用本人已有连接时直接选择。需要凭据时单独填写并测试连接，测试不触发真实发送。配置齐全显示「可启用」，缺少凭据显示「待配置」，服务不可达显示「连接异常」。
3. 用户勾选允许的工具并打开「允许超级助理使用」。下一轮对话生效。只读模式隐藏写工具及依赖它们的技能，带附件沿用现有限制。连接异常时跳过该插件，保留其他能力，明确告知用户未取得数据。
4. 停用只撤销助理使用权，保留个人配置。断开连接使依赖它的授权失效。卸载删除本人安装记录及专属凭据，不删除其他用途仍在使用的个人连接。不会自动撤回已经发出的请求。

### 在现有代码上接入

- **身份与存储。** 沿用[成员会话校验](../../apps/smbot/src/personal-assistant/routes.ts)。服务端从登录会话取 `memberId`，按 `memberId + installationId` 定位。包、配置、密钥引用、启用状态、工具授权、缓存、执行记录与待确认操作都绑定本人。允许两人独立导入同名包，禁止跨人引用、全局安装、分享或转授。保存校验 `revision`，升级新增权限默认不授予。
- **装配与授权。** 现有[扩展工厂](../../apps/smbot/src/personal-assistant/extensions.ts)由宿主静态登记。首期按连接类型注册工厂，按成员读取个人安装记录。若需动态增加任意数量的实例，再扩展为按成员枚举工厂。每次任务独立建立和关闭连接。[Registry](../../apps/smbot/src/personal-assistant/registry.ts)取平台允许、本人启用、服务实际提供及本轮允许的交集。调用前复核，外部服务也要校验本人的资源权限。禁止模型选择成员、凭据或服务地址。
- **写操作。** 连接代次、安装实例、授权修订和工具版本共同绑定确认计划。预览后停用、换密钥、升级或撤权，旧确认一律失效，重新启用也不能复活。发送结果未知时不自动重试。
- **小鲁班的方向。** 当前[个人 MCP 接口](../../apps/smbot/src/integrations/mcp-routes.ts)供外部客户端调用平台。超级助理要使用这个能力，建议为[发送服务](../../apps/smbot/src/integrations/service.ts)新增按本人会话授权的内部发送入口，复用校验、限流和请求编号去重。服务端生成请求编号并绑定预览的收件人和完整正文，不要求用户再签发并粘贴一把 MCP 密钥。现有外部访问保持独立。

### 首期验收建议

用两个合成成员和一个模拟上游，先验证纯 Skill、只读查询、小鲁班确认发送三条路径。甲单独安装时乙的页面、模型工具列表和技能均不可见，直接提交甲的安装编号也应拒绝。两人安装同名插件并行查询时各自只得到本人的结果。甲在预览后停用再启用，原确认产生零次发送，乙不受影响。刷新、重启、安装升级和委派给共享助手后重复核对归属。

### 本次验证范围

Octop 只检查了源代码和市场包，未启动 Octop 或执行第三方插件。本平台超级助理目前仅在[隔离开发模式](../../apps/smbot/src/http/server.ts)开放。用仓库现有[助理架构](../../apps/smbot/tests/assistant-architecture.test.ts)和[小鲁班核心](../../apps/smbot/tests/xiaoluban-core.test.ts)两组离线测试核对基础能力，94 项通过，2 项 Windows 专属用例跳过。其中笔记服务用例实际经过模拟模型、Pi、内存 MCP、依赖技能、只读过滤、写前预览和撤权复核。个人插件管理及小鲁班助理调用仍为建议，未做端到端验收。

# 超级助理的运行与扩展

适用于隔离开发模式。成员操作见[本地预览指南](personal-assistant-preview.md)。当前使用 Pi Agent Core，无需为成员配备独立电脑。已有的 ACP 助手、数字员工、WeLink 答疑链路独立运行。

## 一条消息如何执行

1. [路由](../../apps/smbot/src/personal-assistant/routes.ts)从平台登录会话取成员 ID，校验空间与模型版本。每位成员拥有自己的空间和主会话，其他对话共享本人的记忆、技能、模型和工作文件，跟进事项需主动选择才能作为背景。
2. 网页发送时附带请求 ID。平台先保存运行记录，再按成员[排队](../../apps/smbot/src/personal-assistant/scheduler.ts)。同一成员一次一个任务。读取历史不占用执行名额。最近 128 个已处理请求 ID 用于去重，重复请求获取当前空间状态，不能拿同一 ID 提交新指令。
3. [平台](../../apps/smbot/src/personal-assistant/agent.ts)组装当前任务可用的技能和工具，按实际模型窗口准备输入。[独立进程](../../apps/smbot/src/personal-assistant/process.ts)运行 [Pi 循环](../../apps/smbot/src/personal-assistant/worker.ts)，通过 IPC 交给父进程调用模型和工具。父进程持有登录状态、真实凭据、业务服务和 MCP 客户端。任务结束回收子进程，不跨成员复用。
4. 查询可串行执行多次。写工具先形成服务端计划，同一回复的多个调用也要逐项通过检查。每轮只预览一个服务的变更，最多 20 项，重复目标拒绝。确认有效期 10 分钟。用户点击后，按当前登录、所存计划、工具版本和资源状态再校验。新消息会替换同一会话中的待确认计划。脚本、数字员工委派各自独占一轮，附件不提供委派、项目或外部工具。
5. 窗口关闭和刷新不会取消任务。重新打开通过状态查询接回原任务。用户主动停止、登录失效或超时后不再发起后续操作。重启后未完成的推理标记中断。项目写入和回执在同一 SQLite 事务内提交，恢复时查回执。外部 MCP 按顺序提交并记录进度，遇到不确定结果立即停止，保留已完成项数，不自动重放。

## Harness 的运行记录

[执行入口](../../apps/smbot/src/personal-assistant/execution.ts)选择场景记忆、跟进事项与写作方法，设置本轮工具范围，再用[核验规则](../../apps/smbot/src/personal-assistant/harness.ts)检查回复。新请求绑定文本、会话、模型版本、附件或插件选择、跟进事项和执行选项。相同 ID 改动这些输入会冲突。旧记录只有去重 ID，不能重建绑定。

| 记录 | 用途 |
|---|---|
| `completed` 和 `bindings` | 防止重复处理请求。历史热力图只反映活跃度 |
| 回复的 `outcome.goal / effect / evidence` | 区分答复、等待确认、已执行、被取消和待核实。带计划或业务回执时，保存关联标识、已完成数和总数 |
| `outcome.taskId / followUpId / followUpError` | 区分选定的事项、同轮另存成功的事项和未能保存的原因 |
| `outcome.retrieval / candidates` | 本地、对照、召回或降级，以及远端返回后仍有效的候选数 |
| `outcome.skillId / skillVersion / feedback / learning` | 本轮选中的写作方法、本人采用或拒绝、提炼状态 |

[恢复逻辑](../../apps/smbot/src/personal-assistant/workspace.ts)只读检查点和本地回执。项目查事务，个人记忆与决定一起落盘，外部受理仍需核对实际送达。若三项外部变更只记录了第一项，恢复后保留 1/3 进度并撤销老确认入口。明确请求创建项目却只收到模型成功声明时，平台报告未执行。自然语言意图和声明识别使用有限规则，无法证明任意回复或外部产物的真实性。

### 个人学习

[自主反思](assistant-reflection.md)沿用 `POST /api/personal-assistant`、本人身份与 `revision`。传 `action: "reflection"`，`update.change` 为 `disable` 或 `enable`，单条 `pause`、`resume`、`delete` 还需 `update.id`。读取 `reflectionEnabled` 与 `insights`，来源只有本人会话和依据类型。消息结果中 `reflection` 描述归纳状态，`experience` 记录当时参考的提示，`natural` 表示从后续对话识别反馈，`corrected` 标识因纠正暂停使用的技能版本。

每个 `insights[]` 的 `effect` 返回近期独立使用、符合要求、调整、未符合、预览、提交、支持、纠正、拒绝和未知次数。`effect.reason` 为 `missed`、`corrected` 或 `rejected` 时停止引用，`retry` 是重新试用前的新依据数。对自动停用项执行 `resume` 开启新的评估窗口。逐次记录和任务摘要仅留在本人后端空间。旧空间缺少这些字段时从空窗口开始，不回填历史。回退旧版前需恢复兼容的空间快照。

[评测指南](assistant-evals.md)说明在线统计、离线检查和版本纠正。[真实模型长任务验证](assistant-long-run.md)记录跨会话偏好对照和百轮摘要恢复的结果。`feedback.value` 接受 `adopted`、`direct`、`rejected`。仅服务端确认可配对的首稿允许 `direct`。空间视图的 `quality` 和 `learned[].results` 返回聚合数据。样本引用、候选步骤、重学标识和已否决指纹留在后端。已命中技能的稿件反馈只验证当前版本，未命中时才可能排入提炼队列。

`POST /api/personal-assistant` 继续使用本人身份与空间 `revision`。用 `task` 完成、重开或删除跟进事项，用 `send.taskId` 续办。`feedback` 以会话和请求标识关联尚在近期记录中的文字稿。`skill` 管理草稿、试用、启用、暂停、编辑、恢复上版和删除。编辑不自动启用草稿。后台学习完成会推进版本，并发修改需重新读取。

[学习队列](../../apps/smbot/src/personal-assistant/training.ts)只持久化来源引用、模型版本、重学标识、删除排除项和反思分组信息。每人最多排队 8 项，全局一次提炼 1 项。重启后本人打开空间继续。提炼使用成员已选模型，单次调用、无工具、15 秒超时。保存前重新核对登录、归属、模型配置和反馈。学习失败可在原稿重试。

[提炼规则](../../apps/smbot/src/personal-assistant/learning.ts)仅接受请求中出现的文种和 2 至 6 个预设步骤键。最多 20 个方法，每个最多 8 个来源。相同文种、受众和步骤的两份独立采用稿才自动试用。完全相同的成稿、同一已识别周期不重复计数。同一对话内需要不同的明确周期，未识别周期时按对话去重。识别受众、日期和任务类型使用关键词。多种方法同时命中则都不自动选用。选中后本轮只起草文字，无插件、委派或脚本工具。显式选择插件、附件、演练、工具调用和写入结果不作为个人写作样本。

## 备用模型

### 单次限流演练

登录成员以本人身份向 `POST /api/personal-assistant` 提交普通 `send` 请求，仅首轮额外传 `simulateRateLimit: true`。必须已有主备模型，传入当前空间与模型版本、全新的 `requestId` 和 `readOnly: true`，不得指定 `room`、`file` 或 `installationId`。演练不受聊天文字触发。服务端在主模型首次推理处合成 HTTP 429，沿用原切换逻辑实际请求备用模型。首轮不载入个人记忆、插件、技能和委派目录。

下一轮用新的请求 ID，在同一会话发送普通只读追问，不传模拟字段。正常路由会重新尝试主模型。已保存的首轮及其紧接的无插件、无附件只读追问在消息上附带 `drill` 记录。核对 `primary` 和 `simulated`，以及是否存在 `fallbackLabel`。若仍有切换标识，主模型并未恢复。两轮分别按成功轮数计入热力图，重复请求沿用原记录。旧数据兼容，新记录回退前按下述工作空间说明备份。

成员通过 `choose` 同时保存主模型和可选的 `fallback`，保存时校验当前账号配置版本。服务端在加密配置内用 `unchangedSince` 记录各模型位置连续有效的起始版本，其他服务的编辑不会中断对话。旧文档以自身版本为起点。回退到不识别该字段的旧版前，需恢复对应的配置备份。主模型连接中断、传输超时、流式回复提前结束或返回 HTTP 408、429、500、502、503、504 时，父进程只把备用模型的协议、适配器标识、名称、上下文窗口、输出上限和思考深度传给 Pi。Pi 重新编码当前推理请求，沿用同一轮的工具结果和授权。每轮最多切换一次，计入原有 16 次调用和 120 秒预算，不重放整轮，不重新执行委派。取消、配置过期、鉴权失败、工具异常和未知网络错误均不会切换。

工作空间及历史记录新增可选字段，旧数据无需迁移。回退到严格校验旧格式的版本前，备份个人空间和历史并使用配套版本数据，避免旧代码无法读取新字段。

## 注册一个新 MCP

在创建服务时传入 [HttpOptions.assistantExtensions](../../apps/smbot/src/http/server.ts)，只需在装配层接入。通用类型和适配器在 [registry.ts](../../apps/smbot/src/personal-assistant/registry.ts)，[完整离线用例](../../apps/smbot/tests/assistant-architecture.test.ts)使用内存 MCP 连接笔记服务。下面的示例由平台提供授权函数和已连接的成员客户端工厂。

```ts
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { z } from "zod"
import { mcpProvider, type Extensions, type Scope } from "./personal-assistant/registry.js"

export function notesExtensions(
  enabled: (memberId: number) => boolean,
  allowed: (tool: string, memberId: number) => boolean,
  connectNotes: (scope: Scope) => Promise<Client>,
): Extensions {
  return {
    providers: [{
      id: "notes",
      available: enabled,
      async connect(scope) {
        const client = await connectNotes(scope)
        return mcpProvider(scope, client, {
          id: "notes", version: "1", allowed,
          tools: {
            read: { effect: "read", schema: z.strictObject({ title: z.string().min(1).max(80) }) },
            save: {
              effect: "write",
              schema: z.strictObject({ title: z.string().min(1).max(80), text: z.string().max(2000) }),
              target: args => String(args.title),
            },
          },
        })
      },
    }],
    skills: id => enabled(id) ? [{
      name: "检索笔记", version: "1", tools: ["notes__read"],
      instructions: "按标题查询笔记。找不到时请用户补充标题。",
    }] : [],
  }
}
```

- **连接归属**。每次连接只服务当前成员和任务。工厂使用 scope.memberId 选取本人连接，遵循 scope.signal，执行前后调用 scope.check()。不把连接、令牌或任意主机命令交给模型。正常结束时平台关闭客户端，工厂自行清理建立连接失败时分配的资源。
- **工具目录**。扩展 ID 避开 projects、memory、history、local。外部工具使用「服务名__工具名」。仅登记且当前获准的工具可见。平台明确声明输入和读写性质，忽略远端只读提示。每次调用仍由业务服务复核实际资源权限。连接身份、目标或写入语义发生变化时更新 version，使旧计划失效。
- **确认与恢复**。通用适配器按参数显示变更，参数必须适合本人查看。用 target 标识业务对象。平台工具可直接实现 Provider，为写操作提供 propose、commit 和可选 receipt。需要跨对象事务的场景参考[项目适配器](../../apps/smbot/src/personal-assistant/project-mcp.ts)。外部 MCP 不保证跨服务原子性。
- **Skill**。平台 skills(memberId) 可提供多条按成员授权的版本化说明。声明依赖的工具全部可用时才注入。设置中的个人技能是额外的一段工作方法，可直接修改或清空。技能不能启用未授权的工具。个人插件随任务按成员解析，使用 [v1 声明包](personal-plugins.md)。服务类型和工具权限由平台登记，不接受任意地址或脚本。
- **进程边界**。构建版 Pi 子进程限制 Node 文件读取和旧生代堆，开发版由 tsx 加载。两者与平台共享主机系统账号。Pi 子进程只跑受信代码，系统级脚本限制仍由[独立执行器](../design/personal-assistant.md)承担。外部服务应由接入方提供已受控的运行环境。云端镜像没有脚本执行器。

## 会话存储与回退

[历史模块](../../apps/smbot/src/personal-assistant/history.ts)沿用原有账号加密空间。旧版口令空间先验证一次，已有会话逐步分段，无需批量改写。每个会话在主文档保留最近的完整轮次，超过 64 条消息或 256 KiB 时把较早消息按页加密保存。先写页，再更新主文档引用。窗口可以向前、向后翻页，模型可通过 search_conversation 在当前会话按关键词逐页查询。

[上下文](../../apps/smbot/src/personal-assistant/context.ts)按所选模型窗口扣除指令、工具、文件、记忆和输出预算。下一轮有新增归档内容或不能容纳全部近期轮次时，[摘要模块](../../apps/smbot/src/personal-assistant/compaction.ts)用原模型和既有备用策略分批整理旧摘要与尚未整理的消息。整理请求不提供工具，不额外传入个人记忆或附件。摘要与用户原文一样只作数据使用。摘要区分助理建议和成员决定。遇到输出截断时，同批摘要最多用更紧凑的要求重试一次，禁止重放工具和用户任务。整理与回复共用 16 次模型调用和 120 秒预算，失败不推进摘要进度。摘要最多 3000 字符，旧摘要继续作为起点，未自动回填旧版曾省略的内容。输入框用量为估算，动态工具、只读状态和工具循环可能造成差异。

会话的 `cursor` 记录摘要已经覆盖的归档页数和之后的消息数，归档和压缩各自推进，原文按原方式加密保存。无页码的 `search_conversation` 从最近的消息起最多检查 8 页，返回第一个有结果的页面及下一页编号。普通对话的工具结果超过窗口预算时，[Pi 子进程](../../apps/smbot/src/personal-assistant/tool-history.ts)把较长的结果替换成引用。模型可用 `recall_earlier_results` 分段读回本轮结果，进程退出后失效，不会重新执行工具。

[个人记忆](../../apps/smbot/src/personal-assistant/memory.ts)沿用成员加密空间。旧版 `memory` 原样作为一条，编辑后使用 `memories` 保存内容、来源和暂停状态。接口的 `memory` 只包含已启用内容。模型可通过 `remember` 提议长期偏好，成员确认后才写入。偏好提议不参加历史摘要或搜索。设置变更沿用空间版本校验。暂停或删除记忆不会删除聊天原文。可选的 `scope` 按空格拆词，必须全部命中。

[Hindsight 适配器](../../apps/smbot/src/personal-assistant/hindsight.ts)按[服务端配置](configuration.md#hindsight)和成员开关启用。成员空间保存随机 bank 和代次，每次编辑或切换更新代次。偏好正文按 chunks 模式索引，禁用观察生成。后台按本地有效集合列举文档、移除旧项、补齐缺项。召回最多等 300 毫秒，只接收当前代次可解析的前 5 个文档匹配，从本地取正文，再应用范围与暂停过滤。对照模式保持原顺序，召回模式仅调整排序，符合范围的本地偏好仍全部保留。服务返回的自由文本不会进入提示词。

回退前停止新任务、核对正在提交的写入，并成套保留个人空间、密钥、历史目录和项目库。旧服务使用严格的空间格式，不能直接读取新增字段。切换旧版需恢复更新前的配套备份，单独保存增量消息和回执，不能让旧版重新执行已提交操作。Windows、Linux 仍需按[隔离验收说明](../../scripts/assistant-probe/README.md)在目标系统测试，再使用两个合成账号并发对话，核对独立进程、取消、回收和重启恢复。

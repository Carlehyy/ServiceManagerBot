# 超级助理的运行与扩展

适用于隔离开发模式。成员操作见[本地预览指南](personal-assistant-preview.md)。当前使用 Pi Agent Core，无需为成员配备独立电脑。已有的 ACP 助手、数字员工、WeLink 答疑链路独立运行。

## 一条消息如何执行

1. [路由](../../apps/smbot/src/personal-assistant/routes.ts)从平台登录会话取成员 ID，校验空间与模型版本。每位成员拥有自己的空间和主会话，其他对话仅共享本人的记忆、技能、模型和工作文件。
2. 网页发送时附带请求 ID。平台先保存运行记录，再按成员[排队](../../apps/smbot/src/personal-assistant/scheduler.ts)。同一成员一次一个任务。读取历史不占用执行名额。最近 128 个已处理请求 ID 用于去重，重复请求获取当前空间状态，不能拿同一 ID 提交新指令。
3. [平台](../../apps/smbot/src/personal-assistant/agent.ts)组装当前任务可用的技能和工具，按实际模型窗口准备输入。[独立进程](../../apps/smbot/src/personal-assistant/process.ts)运行 [Pi 循环](../../apps/smbot/src/personal-assistant/worker.ts)，通过 IPC 交给父进程调用模型和工具。父进程持有登录状态、真实凭据、业务服务和 MCP 客户端。任务结束回收子进程，不跨成员复用。
4. 查询可串行执行多次。写工具先形成服务端计划，同一回复的多个调用也要逐项通过检查。每轮只预览一个服务的变更，最多 20 项，重复目标拒绝。确认有效期 10 分钟。用户点击后，按当前登录、所存计划、工具版本和资源状态再校验。新消息会替换同一会话中的待确认计划。脚本、数字员工委派各自独占一轮，附件不提供委派、项目或外部工具。
5. 窗口关闭和刷新不会取消任务。重新打开通过状态查询接回原任务。用户主动停止、登录失效或超时后不再发起后续操作。重启后未完成的推理标记中断。项目写入和回执在同一 SQLite 事务内提交，恢复时查回执。外部 MCP 按顺序提交并记录进度，遇到不确定结果立即停止，保留已完成项数，不自动重放。

## 备用模型

### 单次限流演练

登录成员以本人身份向 `POST /api/personal-assistant` 提交普通 `send` 请求，仅首轮额外传 `simulateRateLimit: true`。必须已有主备模型，传入当前空间与模型版本、全新的 `requestId` 和 `readOnly: true`，不得指定 `room`、`file` 或 `installationId`。演练不受聊天文字触发。服务端在主模型首次推理处合成 HTTP 429，沿用原切换逻辑实际请求备用模型。首轮不载入个人记忆、插件、技能和委派目录。

下一轮用新的请求 ID，在同一会话发送普通只读追问，不传模拟字段。正常路由会重新尝试主模型。已保存的首轮及其紧接的无插件、无附件只读追问在消息上附带 `drill` 记录。核对 `primary` 和 `simulated`，以及是否存在 `fallbackLabel`。若仍有切换标识，主模型并未恢复。两轮分别按成功轮数计入热力图，重复请求沿用原记录。旧数据兼容，新记录回退前按下述工作空间说明备份。

成员通过 `choose` 同时保存主模型和可选的 `fallback`，受同一份账号模型配置版本约束。主模型返回 HTTP 408、429、500、502、503 或 504 时，父进程只把备用模型的协议、名称、上下文窗口、输出上限和思考深度传给 Pi。Pi 重新编码当前推理请求，沿用同一轮的工具结果和授权。切换计入原有 16 次调用和 120 秒预算，不重放整轮，不重新执行委派。取消、配置过期、鉴权失败、工具异常和未知网络错误均不会切换。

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

[上下文](../../apps/smbot/src/personal-assistant/context.ts)为输出和工具留出预算，用首尾摘录生成有界摘要，不保证保留每个历史细节。需要长期保留的偏好可在设置中保存，也可由 remember 提议、本人确认。偏好提议不参加历史摘要或搜索。删除记忆不会删除原始聊天记录。输入框用量为估算，动态 MCP 目录、只读状态和工具循环可能造成差异。

回退前停止新任务、核对正在提交的写入，并成套保留个人空间、密钥、历史目录和项目库。旧服务使用严格的空间格式，不能直接读取新增字段。切换旧版需恢复更新前的配套备份，单独保存增量消息和回执，不能让旧版重新执行已提交操作。Windows、Linux 仍需按[隔离验收说明](../../scripts/assistant-probe/README.md)在目标系统测试，再使用两个合成账号并发对话，核对独立进程、取消、回收和重启恢复。

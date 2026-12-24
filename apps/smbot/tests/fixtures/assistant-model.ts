import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { ModelStorage } from "../../src/model-config/storage.js"
import { runtimeDataPath } from "../../src/paths.js"

export function seedAssistantModel(baseDir: string, id: number) {
  new ModelStorage(runtimeDataPath(baseDir, "modelConfig", "isolated")).write(id, {
    version: 1,
    revision: 1,
    providers: [
      {
        name: "离线演示",
        id: randomUUID(),
        endpoint: "https://offline.invalid/v1",
        protocol: "openai",
        enabled: true,
        kind: "chat",
        apiKey: "",
        engineId: "",
        models: [
          { slot: "chat", name: "离线演示", preferred: true },
          { slot: "chat", name: "离线备用", preferred: false },
        ],
      },
    ],
  })
}

// A deterministic provider fixture only. Reads must travel back through Pi before
// the next tool call can use any resource ID or revision.
function projectStep(
  text: string,
  context: string,
  toolText?: string,
): string | { name: string; args: object } | undefined {
  if (toolText?.startsWith("已加入预览")) return "已准备好变更。"
  if (text.startsWith("记住：")) return { name: "remember", args: { preference: text.slice(3) } }
  if (toolText?.startsWith("{")) {
    const receipt = JSON.parse(toolText)
    if (receipt.ok !== undefined) return receipt.text ?? receipt.error
  }
  const create = text.match(/^创建(空?)项目[：:]\s*(.+)$/)
  const plan = (title: string, i: number) => ({ title, start: "2028-03-0" + (1 + i), due: "2028-03-0" + (2 + i) })
  if (create?.[1]) return { name: "create_project", args: { name: create[2] } }
  if (create)
    return {
      name: "create_project",
      args: {
        name: create[2],
        tasks: ["整理名单", "逐一回访", "汇总反馈"].map(plan),
      },
    }
  if (text === "给刚才的项目补充任务：复核、归档") {
    const history = JSON.parse(context.split("\n")[1]!).history
    const q = history.at(-1)?.text.match(/创建项目「([^」]+)」/)?.[1]
    if (!q) return "请提供项目名称"
    if (!toolText) return { name: "list_projects", args: { q, owned: true } }
    const { items, total } = JSON.parse(toolText)
    if (total !== 1) return "请确认项目名称"
    return {
      name: "create_tasks",
      args: { projectId: items[0].projectId, projectRevision: items[0].revision, tasks: ["复核", "归档"].map(plan) },
    }
  }
  const task = text.match(/^在「(.+)」新建任务「(.+)」，截止(\d{4}-\d{2}-\d{2})(?:，分派给(\w+))?$/)
  const update = text.match(/^把「(.+)」进度更新为(\d+)%$/)
  const list = text.startsWith("列出我负责的逾期任务")
  if (!task && !update && !list) return
  if (!toolText) {
    if (task) return { name: "list_projects", args: { q: task[1], owned: true } }
    return { name: "list_tasks", args: list ? { mine: true, status: "overdue" } : { mine: true, q: update![1] } }
  }
  const { items, total } = JSON.parse(toolText)
  if (list) return "我负责的逾期任务共 " + total + " 项。" + items.map((t: { title: string }) => t.title).join("、")
  if (total !== 1) return "没有找到唯一匹配的项目或任务。"
  const row = items[0]
  if (task)
    return {
      name: "create_task",
      args: {
        projectId: row.projectId,
        projectRevision: row.revision,
        title: task[2],
        start: task[3],
        due: task[3],
        assignee: task[4],
      },
    }
  return {
    name: "update_task_progress",
    args: { taskId: row.taskId, revision: row.revision, progress: Number(update![2]) },
  }
}

// A second provider scenario exercises dependent writes, a tool batch in one
// model message, and re-reading the stored result before a natural stop.
function followProject(receipts: { content: string }[]) {
  const rows = receipts.map((r) => JSON.parse(r.content))
  if (rows.some((r) => r.ok === false)) return "项目操作未完成"
  if (!rows.length) return { name: "create_project", args: { name: "联动验收" } }
  const { projectId, revision: projectRevision } = rows[0]
  const task = (title: string) => ({
    name: "create_task",
    args: {
      projectId,
      projectRevision,
      title,
      start: "2028-03-01",
      due: "2028-03-02",
    },
  })
  const last = rows.at(-1)
  switch (rows.length) {
    case 1:
      return [task("收集需求"), task("复核需求")]
    case 3:
      return { name: "get_task", args: { taskId: rows[1].taskId } }
    case 4:
      return { name: "update_task_progress", args: { taskId: last.taskId, revision: last.revision, progress: 60 } }
    case 5:
      return task("归档成果")
    case 6:
      return { name: "list_tasks", args: { projectId } }
    case 7:
      return { name: "get_project", args: { projectId } }
    default:
      return "已核对「" + last.name + "」的 " + last.total + " 项任务，平均进度 " + last.averageProgress + "%。"
  }
}

// Exercise Pi's actual OpenAI adapter, tool call loop and sandbox without a network.
export const assistantPreviewFetch: typeof fetch = async (_url, init) => {
  const { model, messages, tools } = JSON.parse(String(init?.body))
  const last = messages.at(-1)
  const result = last.role === "tool"
  const useTool = !result && JSON.stringify(messages.slice(0, -1)).replaceAll('\\"', '"').includes('"file":{')
  const delegate = tools?.find((t: { function: { name: string } }) => t.function.name === "message_bot")
  const request = JSON.stringify(last.content)
  const roster: { target: string; name: string; shared: boolean }[] = delegate
    ? JSON.parse(delegate.function.description.split("Directory: ")[1])
    : []
  const chosen =
    roster.find((d) => request.includes(d.name)) ??
    roster.find((d) => !d.shared) ??
    roster.find((d) => d.name.includes("成员助手")) ??
    roster[0]
  const handoff = !result && chosen && /委派|派给|交给/.test(request)
  const code =
    'const sum = file.text.trim().split(/[,\\s]+/).reduce((s,n)=>s+Number(n),0); return {text:String(sum),file:{name:"合计.txt",text:String(sum)}}'
  const content = messages.findLast((m: { role: string }) => m.role === "user").content
  const text = typeof content === "string" ? content : content[0].text
  if (text === "模拟慢回复") await delay(5000, undefined, { signal: init?.signal ?? undefined })
  if (text === "模拟限流" && model === "离线演示") return new Response(null, { status: 429 })
  const batch = text.match(/^把我负责的逾期任务进度更新为(\d+)%$/)
  const rows =
    batch && result && last.content.startsWith("{") && !JSON.parse(last.content).preview
      ? JSON.parse(last.content)
      : undefined
  const plugin = () => {
    const context = messages.find((m: {role:string})=>m.role==="user").content
    if (text==="查看插件技能") return String(context).split("技能说明：")[1] ?? "未加载插件技能"
    const marketExamples: Record<string, [string, Record<string, unknown>]> = {
      '把 10 英里换算成公里': ['convert_unit', { value: 10, from_unit: 'mi', to_unit: 'km' }],
      '给我今天的每日英语': ['daily_english', {}],
    }
    if (Object.hasOwn(marketExamples, text)) {
      if (result) return last.content
      const [name,args] = marketExamples[text]!
      const tool = tools?.find((t: {function:{name:string}}) => t.function.name.endsWith('__'+name))
      return tool ? { name:tool.function.name, args } : '本轮未提供此插件工具'
    }
    const qr = text.match(/^生成二维码：(.+)$/)
    if (qr) {
      if (result) return last.content
      const tool = tools?.find((t: {function:{name:string}}) => t.function.name.endsWith("__make_qrcode"))
      return tool ? { name:tool.function.name, args:{content:qr[1]} } : "本轮未提供此插件工具"
    }
    if(/GitHub|Issue|拉取请求|私库|PR/i.test(text)){
      if(result)return last.content.startsWith("已加入预览")?"请确认":"查询结果："+last.content
      const number=Number(text.match(/\d+/)?.[0]??1)
      const title=text.match(/标题是「([^」]+)」/)?.[1]
      const body=text.match(/(?:原文|正文)是「([^」]+)」/)?.[1]
      const suffix=title?"create_issue":body?"add_issue_comment":/PR|拉取请求/.test(text)?"list_pull_requests":/列出.*Issue/.test(text)?"list_issues":/私库/.test(text)?"list_repositories":"get_issue"
      const tool=tools?.find((t:{function:{name:string}})=>t.function.name.endsWith("__"+suffix))
      if(!tool)return "本轮未提供此插件工具"
      return {name:tool.function.name,args:title?{title,body}:body?{number,body}:suffix==="get_issue"?{number}:{}}
    }
    const action=text.match(/^(保存笔记|读取笔记|小鲁班发送)：([^：]+)(?:：(.+))?$/)
    if(!action)return
    if(result)return last.content.startsWith("已加入预览") ? "请确认" : "笔记查询结果：" + last.content
    const [,kind,title,body]=action
    const suffix=kind==="保存笔记"?"save":kind==="读取笔记"?"read":"send_welink_message"
    const tool=tools?.find((t:{function:{name:string}})=>t.function.name.endsWith("__"+suffix))
    if(!tool)return "本轮未提供此插件工具"
    return {name:tool.function.name,args:kind==="小鲁班发送"?{text:title}:{title,text:body}}
  }
  const step = text === "展示 Markdown 示例" ? [
    "## 本周进展", "", "**已完成** 2 个事项。", "",
    "- 复核交付", "- 归档记录", "",
    "| 项目 | 进度 |", "| --- | --- |", "| 验收 | 100% |", "",
    "```js", 'const summary = "This deliberately long example should scroll inside the code block on a narrow screen."', "```",
  ].join("\n") : plugin() ?? (
    text === "创建联动验收项目，添加任务、更新进度并复核"
      ? followProject(messages.filter((m: { role: string }) => m.role === "tool"))
      : batch && !result
        ? { name: "list_tasks", args: { mine: true, status: "overdue" } }
        : batch && rows && !rows.total
          ? "没有逾期任务。"
          : batch && rows && rows.total !== rows.items.length
            ? "请缩小查询范围。"
            : projectStep(
                text,
                messages.find((m: { role: string }) => m.role === "user").content,
                result ? last.content : undefined,
              )
  )
  const delta =
    typeof step === "string"
      ? { role: "assistant", content: step }
      : rows?.items.length
        ? {
            role: "assistant",
            tool_calls: rows.items.map((t: { taskId: string; revision: number }, index: number) => ({
              index,
              id: "offline_" + index,
              type: "function",
              function: {
                name: "update_task_progress",
                arguments: JSON.stringify({
                  taskId: t.taskId,
                  revision: t.revision,
                  progress: Number(batch[1]),
                }),
              },
            })),
          }
        : step
          ? {
              role: "assistant",
              tool_calls: (Array.isArray(step) ? step : [step]).map((tool, index) => ({
                index,
                id: "offline_" + messages.length + "_" + index,
                type: "function",
                function: { name: tool.name, arguments: JSON.stringify(tool.args) },
              })),
            }
          : handoff
            ? {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "offline_delegate",
                    type: "function",
                    function: { name: "message_bot", arguments: JSON.stringify({ target: chosen.target }) },
                  },
                ],
              }
            : useTool
              ? {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "offline_sum",
                      type: "function",
                      function: { name: "run_javascript", arguments: JSON.stringify({ code }) },
                    },
                  ],
                }
              : {
                  role: "assistant",
                  content: result
                    ? "合计为 " + JSON.parse(last.content).text + "，已生成合计.txt。"
                    : "离线演示已收到消息。选择数字文件后可以求和。",
                }
  const data = JSON.stringify({
    id: "preview",
    object: "chat.completion.chunk",
    model: "offline",
    choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
  })
  return new Response("data: " + data + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
}

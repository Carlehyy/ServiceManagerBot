import { randomUUID } from "node:crypto"
import { ModelStorage } from "../../src/model-config/storage.js"
import { runtimeDataPath } from "../../src/paths.js"

export function seedAssistantModel(baseDir: string, id: number) {
  new ModelStorage(runtimeDataPath(baseDir, "modelConfig", "isolated")).write(id, {
    version: 1, revision: 1, providers: [{
      name: "离线演示", id: randomUUID(), endpoint: "https://offline.invalid/v1", protocol: "openai",
      enabled: true, kind: "chat", apiKey: "", engineId: "",
      models: [{ slot: "chat", name: "离线演示", preferred: true }],
    }],
  })
}

// A deterministic provider fixture only. Reads must travel back through Pi before
// the next tool call can use any resource ID or revision.
function projectStep(text: string, toolText?: string): string | { name: string; args: object } | undefined {
  const create = text.match(/^创建项目[：:]\s*(.+)$/)
  if (create) return { name: "create_project", args: { name: create[1] } }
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
  if (task) return { name: "create_task", args: {
    projectId: row.projectId, projectRevision: row.revision, title: task[2], start: task[3], due: task[3], assignee: task[4],
  } }
  return { name: "update_task_progress", args: { taskId: row.taskId, revision: row.revision, progress: Number(update![2]) } }
}

// Exercise Pi's actual OpenAI adapter, tool call loop and sandbox without a network.
export const assistantPreviewFetch: typeof fetch = async (_url, init) => {
  const { messages, tools } = JSON.parse(String(init?.body))
  const last = messages.at(-1)
  const result = last.role === "tool"
  const useTool = !result && messages[0].content.includes('"file":{')
  const delegate = tools?.find((t: { function: { name: string } }) => t.function.name === "message_bot")
  const request = JSON.stringify(last.content)
  const roster: { target: string; name: string; shared: boolean }[] = delegate
    ? JSON.parse(delegate.function.description.split("Directory: ")[1]) : []
  const chosen = roster.find(d => request.includes(d.name)) ?? roster.find(d => !d.shared)
    ?? roster.find(d => d.name.includes("成员助手")) ?? roster[0]
  const handoff = !result && chosen && /委派|派给|交给/.test(request)
  const code = 'const sum = file.text.trim().split(/[,\\s]+/).reduce((s,n)=>s+Number(n),0); return {text:String(sum),file:{name:"合计.txt",text:String(sum)}}'
  const content = messages.find((m: { role: string }) => m.role === "user").content
  const step = projectStep(typeof content === "string" ? content : content[0].text, result ? last.content : undefined)
  const delta = typeof step === "string" ? { role: "assistant", content: step } : step ? {
    role: "assistant", tool_calls: [{ index: 0, id: "offline_" + step.name, type: "function",
      function: { name: step.name, arguments: JSON.stringify(step.args) } }],
  } : handoff ? {
    role: "assistant", tool_calls: [{ index: 0, id: "offline_delegate", type: "function",
      function: { name: "message_bot", arguments: JSON.stringify({ target: chosen.target }) } }],
  } : useTool ? {
    role: "assistant", tool_calls: [{ index: 0, id: "offline_sum", type: "function",
      function: { name: "run_javascript", arguments: JSON.stringify({ code }) } }],
  } : { role: "assistant", content: result ? "合计为 " + JSON.parse(last.content).text + "，已生成合计.txt。" : "离线演示已收到消息。选择数字文件后可以求和。" }
  const data = JSON.stringify({ id: "preview", object: "chat.completion.chunk", model: "offline",
    choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] })
  return new Response("data: " + data + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
}

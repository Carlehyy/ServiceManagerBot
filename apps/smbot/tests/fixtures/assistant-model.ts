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
  const delta = handoff ? {
    role: "assistant", tool_calls: [{ index: 0, id: "offline_delegate", type: "function",
      function: { name: "message_bot", arguments: JSON.stringify({ target: chosen.target }) } }],
  } : useTool ? {
    role: "assistant", tool_calls: [{ index: 0, id: "offline_sum", type: "function",
      function: { name: "run_javascript", arguments: JSON.stringify({ code }) } }],
  } : { role: "assistant", content: result ? "合计为 " + JSON.parse(last.content).text + "，已生成合计.txt。" : "离线演示已收到消息。选择数字文件后可以求和。" }
  const data = JSON.stringify({ id: "preview", object: "chat.completion.chunk", model: "offline",
    choices: [{ index: 0, delta, finish_reason: handoff || useTool ? "tool_calls" : "stop" }] })
  return new Response("data: " + data + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
}

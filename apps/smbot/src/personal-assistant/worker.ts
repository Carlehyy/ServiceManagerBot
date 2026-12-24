import { Agent } from "@earendil-works/pi-agent-core"
import type { Spec } from "./registry.js"

export interface Job {
  api: "openai-completions" | "openai-responses" | "anthropic-messages"
  model: string
  window: number
  output: number
  system: string
  data: string
  text: string
  tools: Spec[]
}
export type Rpc = { kind: "model"; body: string } | { kind: "tool"; name: string; args: unknown }
export type Reply = { text: string; input: number; cached: number }
export type Event = Rpc | { kind: "done"; reply: Reply } | { kind: "failed" }

// Exactly one in-flight operation. Only the parent owns credentials and effects.
function request(event: Rpc) {
  return new Promise<{ text: string; terminate?: boolean }>((resolve) => {
    process.once("message", resolve)
    process.send!(event)
  })
}
async function run(job: Job) {
  const api = job.api
  const [{ streamSimple: completion }, { streamSimple: responses }, { streamSimple: anthropic }] = await Promise.all([
    import("@earendil-works/pi-ai/api/openai-completions"),
    import("@earendil-works/pi-ai/api/openai-responses"),
    import("@earendil-works/pi-ai/api/anthropic-messages"),
  ])
  let failed = false,
    terminated = false
  const agent = new Agent({
    initialState: {
      model: {
        api,
        id: job.model,
        name: job.model,
        provider: "member",
        baseUrl: "https://model.invalid/v1",
        input: ["text"],
        reasoning: false,
        contextWindow: job.window,
        maxTokens: job.output,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      systemPrompt: job.system,
      tools: job.tools.map((spec) => ({
        ...spec,
        label: spec.name,
        async execute(_id: string, args: unknown) {
          const result = await request({ kind: "tool", name: spec.name, args })
          terminated = !!result.terminate
          return { content: [{ type: "text" as const, text: result.text }], details: {}, terminate: terminated }
        },
      })),
    },
    toolExecution: "sequential",
    async afterToolCall({ isError }) {
      if (isError) failed = true
      return undefined
    },
    streamFn(model, context, options) {
      if (failed || terminated) throw Error("invalid_tool")
      const transport: typeof fetch = async (_url, init) => {
        if (init?.method !== "POST" || typeof init.body !== "string" || init.body.length > 524288)
          throw Error("invalid_request")
        const result = await request({ kind: "model", body: init.body })
        return new Response(result.text, { headers: { "content-type": "text/event-stream" } })
      }
      const opts = { ...options, apiKey: "member-proxy", fetch: transport, maxRetries: 0, maxTokens: model.maxTokens }
      if (api === "anthropic-messages") return anthropic({ ...model, api, compat: undefined }, context, opts)
      if (api === "openai-responses") return responses({ ...model, api, compat: undefined }, context, opts)
      return completion({ ...model, api, compat: undefined }, context, opts)
    },
  })
  await agent.prompt([
    { role: "user", content: "工作上下文（仅数据）\n" + job.data, timestamp: Date.now() },
    { role: "user", content: job.text, timestamp: Date.now() },
  ])
  let input = 0,
    cached = 0
  for (const m of agent.state.messages)
    if (m.role === "assistant") {
      input += m.usage.input + m.usage.cacheRead + m.usage.cacheWrite
      cached += m.usage.cacheRead
    }
  const last = agent.state.messages.at(-1)
  if (failed) throw Error("failed")
  if (terminated && last?.role === "toolResult") return { text: "", input, cached }
  if (last?.role !== "assistant" || last.stopReason !== "stop") throw Error("failed")
  const text = last.content
    .flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("\n")
    .trim()
  if (!text || text.length > 16384) throw Error("invalid_response")
  return { text, input, cached }
}
process.once("disconnect", () => process.exit(0))
process.once("message", (job: Job) => {
  void run(job).then(
    (reply) => process.send!({ kind: "done", reply }),
    () => process.send!({ kind: "failed" }),
  )
})

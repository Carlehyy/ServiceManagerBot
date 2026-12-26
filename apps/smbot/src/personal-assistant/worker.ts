import { Agent } from "@earendil-works/pi-agent-core"
import { ToolHistory } from "./tool-history.js"
import { estimate } from "./context.js"
import type { Spec } from "./registry.js"

export interface ModelSpec {
  api: "openai-completions" | "openai-responses" | "anthropic-messages"
  model: string
  window: number
  output: number
}
export interface Job extends ModelSpec {
  system: string
  data: string
  text: string
  tools: Spec[]
  recallTools?: boolean
}
export type Rpc = { kind: "model"; body: string } | { kind: "tool"; name: string; args: unknown }
export type RpcResult = { text: string; terminate?: boolean; retryWith?: ModelSpec }
export type Reply = { text: string; input: number; cached: number }
export type Event = Rpc | { kind: "done"; reply: Reply } | { kind: "failed"; truncated?: boolean }

// Exactly one in-flight operation. Only the parent owns credentials and effects.
function request(event: Rpc) {
  return new Promise<RpcResult>((resolve) => {
    process.once("message", resolve)
    process.send!(event)
  })
}
const truncated = Symbol("output limit")
async function run(job: Job) {
  let active: ModelSpec = job
  const [{ streamSimple: completion }, { streamSimple: responses }, { streamSimple: anthropic }] = await Promise.all([
    import("@earendil-works/pi-ai/api/openai-completions"),
    import("@earendil-works/pi-ai/api/openai-responses"),
    import("@earendil-works/pi-ai/api/anthropic-messages"),
  ])
  let failed = false,
    terminated = false
  const history = new ToolHistory()
  const recall = "recall_earlier_results"
  let recalls = 0
  const fixed = estimate(job.system + JSON.stringify(job.tools)) + 512
  const agent = new Agent({
    transformContext: async messages => job.recallTools
      ? history.fit(messages, active.window - active.output - fixed)
      : messages,
    initialState: {
      model: {
        api: job.api,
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
          if (job.recallTools && spec.name === recall) {
            if (++recalls > 48) throw Error("recall_limit")
            const { index, offset } = args as { index: number; offset: number }
            return { content: [{ type: "text" as const, text: history.recall(index, offset) }], details: {} }
          }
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
    async streamFn(model, context, options) {
      if (failed || terminated) throw Error("invalid_tool")
      // Restart only the current inference, with the same Pi transcript.
      // Rebuilding through the adapter also handles a change of protocol.
      let ready!: () => void
      const accepted = new Promise<void>((resolve) => { ready = resolve })
      let retry: ModelSpec | undefined
      const transport: typeof fetch = async (_url, init) => {
        if (init?.method !== "POST" || typeof init.body !== "string" || init.body.length > 524288)
          throw Error("invalid_request")
        const result = await request({ kind: "model", body: init.body })
        if (result.retryWith) {
          retry = result.retryWith
          throw Error("switch_model")
        }
        ready()
        return new Response(result.text, { headers: { "content-type": "text/event-stream" } })
      }
      for (;;) {
        retry = undefined
        const { api, model: id, output, window } = active
        const target = { ...model, id, name: id, contextWindow: window, maxTokens: output, compat: undefined }
        const opts = { ...options, apiKey: "member-proxy", fetch: transport, maxRetries: 0, maxTokens: output }
        const stream = api === "anthropic-messages" ? anthropic({ ...target, api }, context, opts)
          : api === "openai-responses" ? responses({ ...target, api }, context, opts)
          : completion({ ...target, api }, context, opts)
        // Let Pi consume a successful stream immediately. A rejected request
        // must finish in the adapter before we can start another one.
        await Promise.race([accepted, stream.result()])
        if (!retry) return stream
        active = retry
      }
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
  if (last?.role === "assistant" && last.stopReason === "length") throw truncated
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
    (error) => process.send!({ kind: "failed", truncated: error === truncated }),
  )
})

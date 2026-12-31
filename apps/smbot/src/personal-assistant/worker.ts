import type { AssistantMessage } from "@earendil-works/pi-ai"
import { Agent } from "@earendil-works/pi-agent-core"
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models"
import type { chatAdapter, chatParameters } from "../model-config/parameters.js"
import { ToolHistory } from "./tool-history.js"
import { estimate } from "./estimate.js"
import type { Spec } from "./registry.js"

const adaptiveModels = new Set<string>(
  Object.values(ANTHROPIC_MODELS).filter(m => m.compat?.forceAdaptiveThinking).map(m => m.id),
)

export interface ModelSpec extends ReturnType<typeof chatParameters> {
  api: "openai-completions" | "openai-responses" | "anthropic-messages"
  model: string
  adapter?: ReturnType<typeof chatAdapter>
}
export interface Job extends ModelSpec {
  system: string
  data: string
  visualLabels?: string[]
  text: string
  tools: Spec[]
  recallTools?: boolean
  // Structured summaries and learning jobs must never accept a partial result.
  allowPartialText?: boolean
}
export type Rpc = { kind: "incomplete" } | { kind: "model"; body: string } | { kind: "tool"; name: string; args: unknown }
export type RpcResult = { text: string; terminate?: boolean; retryWith?: ModelSpec; checkCompletion?: boolean }
export type Reply = { text: string; input: number; cached: number }
export type Event = Rpc | { kind: "done"; reply: Reply } | { kind: "failed"; truncated?: boolean; incomplete?: boolean }

// Exactly one in-flight operation. Only the parent owns credentials and effects.
function request(event: Rpc) {
  return new Promise<RpcResult>((resolve) => {
    process.once("message", resolve)
    process.send!(event)
  })
}
const truncated = Symbol("output limit")
const incomplete = Symbol("incomplete reply")
function interrupted(m: AssistantMessage) {
  if (m.stopReason === "stop")
    return !m.content.some(c => c.type === "toolCall" || (c.type === "text" && c.text.trim()))
  return m.stopReason === "error" && (m.rawStopReason === "network_error" ||
    (!m.rawStopReason && /Stream ended without finish_reason|stream ended (?:before (?:message_stop|a terminal response event)|without a stop reason)/.test(m.errorMessage ?? "")))
}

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
        input: job.visualLabels?.length ? ["text", "image"] : ["text"],
        reasoning: job.reasoning !== "auto",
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
      let verify = false
      let retry: ModelSpec | undefined
      const transport: typeof fetch = async (_url, init) => {
        if (init?.method !== "POST" || typeof init.body !== "string" || init.body.length > 524288)
          throw Error("invalid_request")
        const result = await request({ kind: "model", body: init.body })
        if (result.retryWith) {
          retry = result.retryWith
          throw Error("switch_model")
        }
        verify = !!result.checkCompletion
        ready()
        return new Response(result.text, { headers: { "content-type": "text/event-stream" } })
      }
      for (;;) {
        const accepted = new Promise<void>((resolve) => { ready = resolve })
        retry = undefined
        verify = false
        const { api, model: id, output, window, reasoning } = active
        // Rebuild on every attempt. Auto leaves the provider default untouched,
        // whereas off requests an explicit disable even after switching models.
        const target = {
          ...model, id, name: id, contextWindow: window, maxTokens: output, compat: undefined,
          reasoning: reasoning !== "auto", thinkingLevelMap: { off: "none" },
        }
        const opts = {
          ...options, apiKey: "member-proxy", fetch: transport, maxRetries: 0, maxTokens: output,
          reasoning: reasoning === "auto" || reasoning === "off" ? undefined : reasoning,
        }
        const stream = api === "anthropic-messages"
          ? anthropic({ ...target, api, compat: { forceAdaptiveThinking: adaptiveModels.has(id) } }, context, opts)
          : api === "openai-responses"
            ? responses({ ...target, api }, context, opts)
            : completion({
                ...target, api, provider: active.adapter ?? "member",
                // The worker never receives the real endpoint, so Pi cannot infer this adapter from its URL.
                compat: active.adapter === "zai" ? {
                  maxTokensField: "max_tokens", thinkingFormat: "zai", supportsReasoningEffort: true, supportsStore: false,
                } : undefined,
              }, context, opts)
        // Keep partial messages and tool calls out of Pi's transcript. Wait
        // for the adapter only when a retry may replace this inference.
        await Promise.race([accepted, stream.result()])
        if (!retry && verify && interrupted(await stream.result()))
          retry = (await request({ kind: "incomplete" })).retryWith
        if (!retry) return stream
        active = retry
      }
    },
  })
  const content = job.visualLabels?.length ? [
    { type: "text" as const, text: job.text },
    ...job.visualLabels.flatMap((label, index) => [
      { type: "text" as const, text: "附件 " + (index + 1) + " · " + label },
      { type: "image" as const, mimeType: "image/jpeg", data: "visual-" + index },
    ]),
  ] : job.text
  await agent.prompt([
    { role: "user", content: "工作上下文（仅数据）\n" + job.data, timestamp: Date.now() },
    { role: "user", content, timestamp: Date.now() },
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
  if (last?.role !== "assistant") throw Error("failed")
  if (last.stopReason === "length" && !job.allowPartialText) throw truncated
  if (interrupted(last)) throw incomplete
  const limited = last.stopReason === "length" && !last.content.some(c => c.type === "toolCall")
  if (last.stopReason !== "stop" && !limited) throw Error("failed")
  const text = last.content
    .flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("\n")
    .trim()
  if (limited) return { text: text + "\n（已达到模型输出上限，请提高最大输出或缩短问题）", input, cached }
  if (!text) throw incomplete
  return { text, input, cached }
}
process.once("disconnect", () => process.exit(0))
process.once("message", (job: Job) => {
  void run(job).then(
    (reply) => process.send!({ kind: "done", reply }),
    (error) => process.send!({ kind: "failed", truncated: error === truncated, incomplete: error === incomplete }),
  )
})

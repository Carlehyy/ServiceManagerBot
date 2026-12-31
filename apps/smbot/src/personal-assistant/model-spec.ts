import { budgetError, chatAdapter, chatParameters, thinkingError } from "../model-config/parameters.js"
import type { Model } from "../model-config/contract.js"
import type { ModelSpec } from "./worker.js"
import { TurnError } from "./registry.js"

export function validateThinkingBudget(spec: ModelSpec, body: { thinking?: { type: string; budget_tokens: number }; max_tokens: number }) {
  if (spec.api === "anthropic-messages" && body.thinking?.type === "enabled" &&
      (body.thinking.budget_tokens < 1024 || body.thinking.budget_tokens >= body.max_tokens))
    throw new TurnError("思考预算不足，请提高最大输出和上下文窗口，或将思考深度改为自动。")
}

export function modelSpec({ p, m }: { p: { endpoint: string; protocol: string }; m: Model }): ModelSpec {
  const error = budgetError(m) ?? thinkingError(p, m)
  if (error) throw new TurnError(error)
  return {
    model: m.name,
    adapter: chatAdapter(p, m.apiMode),
    api:
      p.protocol === "anthropic"
        ? "anthropic-messages"
        : m.apiMode === "responses"
          ? "openai-responses"
          : "openai-completions",
    ...chatParameters(m),
  }
}

import type { Model } from "./contract.js"

export const DEFAULT_CONTEXT = 32768
export const DEFAULT_OUTPUT = 4096

export function chatParameters(m: Model) {
  return {
    window: m.contextWindow ?? DEFAULT_CONTEXT,
    output: m.maxTokens ?? DEFAULT_OUTPUT,
    reasoning: m.reasoning ?? "auto",
  }
}

// Validate edits separately so older saved configurations remain readable.
export function budgetError(m: Model) {
  const { window, output } = chatParameters(m)
  if (m.slot !== "chat") return
  if (output >= window) return "最大输出须小于上下文窗口，请为输入留出空间"
  if (m.apiMode === "responses" && output < 16) return "Responses 的最大输出至少为 16 Token"
}

// Explicit overrides take precedence over defaults for known visual models.
export function supportsImages(model: Pick<Model, "name" | "images">) {
  return model.images ?? /^(?:glm-5\.(?:4|3-flash)|MiniMax-M4)$/i.test(model.name)
}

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

type Target = { protocol: string; endpoint: string }

export function chatAdapter(target: Target, mode: Model["apiMode"]) {
  if (target.protocol !== "openai" || mode === "responses") return
  let host: string
  try { host = new URL(target.endpoint).hostname } catch { return }
  if (host === "open.bigmodel.cn" || host === "api.z.ai") return "zai"
  if (host === "api.deepseek.com") return "deepseek"
  if (host === "api.moonshot.cn" || host === "api.moonshot.ai") return "moonshotai"
}

export function thinkingError(target: Target, m: Pick<Model, "apiMode" | "name" | "reasoning">) {
  if (chatAdapter(target, m.apiMode) === "zai" && /^glm-5\.(?:3(?:-flash)?|4)$/i.test(m.name.trim()) &&
      (m.reasoning === "off" || m.reasoning === "medium"))
    return "该智谱模型仅支持自动、低或高，请调整思考深度。"
}

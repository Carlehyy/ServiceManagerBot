import { estimate } from "./estimate.js"
import { DEFAULT_CONTEXT, DEFAULT_OUTPUT } from "../model-config/parameters.js"

export type Message = { preference?: boolean; role: string; text: string; executor?: { name: string; shared: boolean } }
type FileData = { name: string; text: string }
type Base = { system: number; tools: number; mcp?: number; skills?: number }

export { estimate }

export const MAX_VISUALS = 8
export const VISUAL_BUDGET = 2048
export type VisualSource = { id: string; page?: number }
export type VisionReceipt = { model: string; revision: number; sources: VisualSource[] }

// Assemble the exact excerpt payload used by both the context meter and the model.
export function documentContext(files: { name: string; visual?: boolean; pages?: { page: number; text: string; visual?: boolean }[] }[]) {
  return {
    name: "本轮附件.txt",
    text: files.map(m => m.name + (m.pages
      ? "\n" + m.pages.map(p => "第 " + p.page + " 页" + (p.visual ? "（附图）" : "") + "\n" + p.text).join("\n")
      : m.visual ? "（附图）" : "（仅预览，未读取内容）")).join("\n\n"),
  }
}

// Never pass proposal text, tool metadata, or request IDs to the summarizer.
export function transcript(history: Message[]) {
  return history.filter(m => !m.preference).map(({ role, text, executor }) => ({ role, text, executor }))
}

export function contextFor(
  base: Base,
  memory: string,
  history: Message[],
  draft: string,
  file?: FileData,
  window = DEFAULT_CONTEXT,
  summary = "",
  output = DEFAULT_OUTPUT,
  visualCount = 0,
) {
  const system = base.system + estimate(JSON.stringify({ memory }))
  const other = (file ? estimate(JSON.stringify({ file })) : 0) + visualCount * VISUAL_BUDGET
  const fixed = system + base.tools + (base.mcp ?? 0) + (base.skills ?? 0) + other + estimate(draft.trim())
  const available = window - fixed - output - 512
  // Leave room for the rolling summary and tool results. When we cross
  // the threshold, free a batch so the next turn needn't summarize again.
  const limit = available - Math.max(estimate(summary), Math.min(3000, Math.max(0, available / 4)))
  let start = history.length, used = 0
  const costs: number[] = []
  while (start >= 2) {
    const pair = transcript(history.slice(start - 2, start))
    const cost = pair.length ? estimate(JSON.stringify(pair)) : 0
    if (used + cost > limit) break
    used += cost
    costs.push(cost)
    start -= 2
  }
  while (start && costs.length > 1 && used > limit * 0.7) {
    used -= costs.pop()!
    start += 2
  }
  const recent = transcript(history.slice(start))
  const parts = {
    消息: used + estimate(draft.trim()) + estimate(summary),
    系统工具: base.tools,
    "MCP 工具": base.mcp ?? 0,
    技能: base.skills ?? 0,
    系统提示词: system,
    其他: other,
  }
  return { parts, start, overflow: available < estimate(summary), data: JSON.stringify({ memory, summary, history: recent, file }) }
}
export function breakdown(...args: Parameters<typeof contextFor>) {
  return contextFor(...args).parts
}

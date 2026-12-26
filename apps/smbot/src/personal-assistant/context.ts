import { DEFAULT_CONTEXT, DEFAULT_OUTPUT } from "../model-config/parameters.js"

export type Message = { preference?: boolean; role: string; text: string; executor?: { name: string; shared: boolean } }
type FileData = { name: string; text: string }
type Base = { system: number; tools: number; mcp?: number; skills?: number }

export function estimate(value: string) {
  return Math.ceil((value.length + 3 * (value.match(/[^\x00-\x7f]/g)?.length ?? 0)) / 4)
}

// Keep complete turns and compact earlier exchanges into bounded excerpts. Never
// copy the private preference field into the conversation's persistent digest.
export function summarize(previous: string, history: Message[]) {
  const entries = history
    .filter((m) => !m.preference)
    .map(({ role, text }) => (role === "user" ? "问 " : "答 ") + text.replace(/\s+/g, " ").slice(0, 120))
  const combined = [previous, ...entries].filter(Boolean).join("\n")
  return combined.length <= 3000 ? combined : combined.slice(0, 1000) + "\n…\n" + combined.slice(-1900)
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
) {
  history = history.filter((m) => !m.preference)
  const system = base.system + estimate(JSON.stringify({ memory }))
  const other = file ? estimate(JSON.stringify({ file })) : 0
  const fixed = system + base.tools + (base.mcp ?? 0) + (base.skills ?? 0) + other + estimate(draft.trim())
  const available = window - fixed - output - 512
  let start = history.length,
    used = 0
  while (start >= 2) {
    const pair = history.slice(start - 2, start).map(({ role, text, executor }) => ({ role, text, executor }))
    const cost = estimate(JSON.stringify(pair))
    if (used + cost > available - Math.min(3000, Math.max(0, available / 4))) break
    used += cost
    start -= 2
  }
  const digest = summarize(summary, history.slice(0, start)).slice(0, Math.max(0, available - used))
  const recent = history.slice(start).map(({ role, text, executor }) => ({ role, text, executor }))
  const parts = {
    消息: used + estimate(draft.trim()) + estimate(digest),
    系统工具: base.tools,
    "MCP 工具": base.mcp ?? 0,
    技能: base.skills ?? 0,
    系统提示词: system,
    其他: other,
  }
  return { parts, overflow: available < 0, data: JSON.stringify({ memory, summary: digest, history: recent, file }) }
}
export function breakdown(...args: Parameters<typeof contextFor>) {
  return contextFor(...args).parts
}

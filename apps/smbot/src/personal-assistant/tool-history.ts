import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { estimate } from "./estimate.js"

// One Pi worker owns one turn. References are positions in this worker's
// transcript, never paths or model-supplied call IDs. No tool is re-executed.
export class ToolHistory {
  private readonly saved = new Map<number, string>()

  fit(messages: AgentMessage[], budget: number) {
    const result = messages.slice()
    let used = estimate(JSON.stringify(result))
    for (let i = 0; i < result.length && used > budget; i++) {
      const m = result[i]!
      if (m.role !== "toolResult" || m.toolName === "recall_earlier_results" || m.isError || m.content.length !== 1) continue
      const block = m.content[0]!
      if (block.type !== "text" || block.text.length <= 512) continue
      const text = block.text
      this.saved.set(i, text)
      const note = JSON.stringify({ tool: m.toolName, length: text.length, recall_earlier_results: { index: i, offset: 0 } })
      result[i] = { ...m, content: [{ type: "text", text: note }] }
      used -= estimate(text) - estimate(note)
    }
    return result
  }

  recall(index: number, offset: number) {
    const text = this.saved.get(index)
    if (!text || !Number.isSafeInteger(offset) || offset < 0 || offset >= text.length) throw Error("invalid_reference")
    const end = offset + 1024
    return JSON.stringify({ text: text.slice(offset, end), nextOffset: end < text.length ? end : null })
  }
}

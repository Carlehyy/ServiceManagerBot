// Pure functions shared by the preview and the Pi request builder. Estimates are for
// the next turn, not accumulated billing tokens (including tool loops) from old turns.
type Message = { role: string; text: string; executor?: { name: string; shared: boolean } }
type FileData = { name: string; text: string }

export function promptData(memory: string, history: Message[], file?: FileData) {
  return JSON.stringify({
    memory, history: history.slice(-12).map(({ role, text, executor }) => ({ role, text, executor })), file,
  })
}

export function estimate(value: string) {
  // Approximate four ASCII characters or one CJK character per token.
  return Math.ceil((value.length + 3 * (value.match(/[^\x00-\x7f]/g)?.length ?? 0)) / 4)
}

export function breakdown(base: { system: number; tools: number; mcp?: number }, memory: string, history: Message[], draft: string, file?: FileData) {
  const system = base.system + estimate(promptData(memory, []))
  const messages = estimate(promptData(memory, history)) - estimate(promptData(memory, [])) + estimate(draft.trim())
  const other = estimate(promptData(memory, history, file)) - estimate(promptData(memory, history))
  return { 消息: messages, 系统工具: base.tools, 'MCP 工具': base.mcp ?? 0, 技能: 0, 系统提示词: system, 其他: other }
}

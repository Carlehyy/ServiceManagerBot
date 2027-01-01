// Codex v1 async questions discard the synthetic choice and empty notes.
// A partial response is valid if at least one question survives that filter.
export const OTHER_ANSWER = "None of the above"
export function hasCodexAnswer(content: Record<string, unknown>): boolean {
  return Object.entries(content).some(([name, value]) => {
    if (typeof value !== "string") return false
    if (name.endsWith("_note")) return !!value.trim()
    return value !== OTHER_ANSWER && !!value.replace(/^user_note: /, "").trim()
  })
}

export const emptyCodexAnswer = "请至少选择一项或填写一个回答"

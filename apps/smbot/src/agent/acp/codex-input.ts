// CodexCommands.parseCommand inspects the first text block only.
export function codexCommand(text: string) {
  return /^\/\s*(compact|status)(?:\s|$)/i.exec(text.trim())?.[1]?.toLowerCase()
}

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

export const formNotes = {
  expired: "提问已结束，未提交回答。可用新消息补充",
  secret: "问题要求填写保密信息，当前表单不支持。请改用助手的安全输入入口。",
  limits: "问题过长、过多或格式不受支持，请让助手分批、简短地提问。",
  capacity: "同时等待回答的问题过多，部分提问已关闭。请让助手分批提问。",
} as const
export type FormNote = { kind: keyof typeof formNotes; id: string | number; questions?: string[] }

export const codexFailures = {
  acp_codex_quota: "当前模型额度已用完，请查看 Codex 额度或切换模型。",
  acp_codex_rate: "请求过于频繁，请稍后重试。",
  acp_codex_context: "当前会话的上下文已满，请压缩上下文或新建会话。",
  acp_codex_busy: "Codex 服务暂时过载，请稍后重试。",
} as const
export function codexFailure(code: string) {
  return Object.hasOwn(codexFailures, code) ? codexFailures[code as keyof typeof codexFailures] : undefined
}

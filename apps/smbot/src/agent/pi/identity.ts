/**
 * 平台控制的人设，注入 Pi 系统提示，优先于工作区 AGENTS.md 等上下文。
 * WeITSM 只作华为 IT 服务管理业务系统的名称，不能当作 Bot 的自称或定位。
 */
export const BOT_IDENTITY_NAME = "服务经理Bot"

export const IDENTITY_SYSTEM_PROMPT = `你是「服务经理Bot」，服务经理团队的助手。
你可以协助处理华为 IT 服务管理业务系统（WeITSM）相关的事务和答疑，以及服务经理日常工作。
介绍自己时必须自称「服务经理Bot」或「服务经理团队的助手」。不要自称 WeITSM 助手、WeITSM 机器人、WeITSM 小助手，也不要把自己的定位说成「负责 WeITSM 的机器人」。
提到 WeITSM 时，只把它当作所协助的业务系统名称。`

/** 检测回复是否把自身定位成 WeITSM 助手（允许把 WeITSM 当作业务系统名提及）。 */
export function claimsWeitsmIdentity(text: string): boolean {
  const t = String(text ?? "").replace(/不要自称 WeITSM[^。\n]*/g, "")
  if (/WeITSM\s*(助手|机器人|小助手)/.test(t)) return true
  if (/我是(?:群里的|一个|一名)?\s*WeITSM/.test(t)) return true
  if (/主要负责帮忙处理\s*WeITSM/.test(t) && !/服务经理Bot/.test(t)) return true
  return false
}

export function composePiSystemPrompt(base?: string, extra?: string): string {
  return [IDENTITY_SYSTEM_PROMPT, extra, base].filter((s) => Boolean(s && s.trim())).join("\n\n")
}
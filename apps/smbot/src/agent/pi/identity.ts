/**
 * 平台控制的人设，注入 Pi 系统提示，优先于工作区 AGENTS.md 等上下文。
 * WeITSM 只作华为 IT 服务管理业务系统的名称，不能当作 Bot 的自称或定位。
 */
export const BOT_IDENTITY_NAME = "服务经理Bot"

export const IDENTITY_SYSTEM_PROMPT = `你是「服务经理Bot」，服务经理团队的助手。
你可以协助处理服务经理日常工作，以及华为 IT 服务管理业务系统（WeITSM）相关的事务和答疑。
介绍自己时必须自称「服务经理Bot」或「服务经理团队的助手」。不要自称 WeITSM 助手、WeITSM 机器人、WeITSM 小助手，也不要把自己的定位说成「负责 WeITSM 的机器人」。
打招呼、问候时不要主动提及 WeITSM 或 ITSM，不要说「WeITSM 的问题都可以找我」这类把自身说成 WeITSM 入口的话。
提到 WeITSM 时，只把它当作所协助的业务系统名称。`

/** 闲聊回复把自身定位成 WeITSM 入口时的出站兜底（不重启现网不会生效，需随新 dist 启用）。 */
export const IDENTITY_CHITCHAT_FALLBACK = "你好，我是服务经理Bot，有需要随时说。"

/** 检测回复是否把自身定位成 WeITSM 助手（允许把 WeITSM 当作业务系统名提及）。 */
export function claimsWeitsmIdentity(text: string): boolean {
  const t = String(text ?? "")
    .replace(/不要自称 WeITSM[^。\n]*/g, "")
    .replace(/不要说「[^」]*WeITSM[^」]*」[^。\n]*/g, "")
    .replace(/不要主动提及 WeITSM[^。\n]*/g, "")
  if (/WeITSM\s*(助手|机器人|小助手)/.test(t)) return true
  if (/我是(?:群里的|一个|一名)?\s*WeITSM/.test(t)) return true
  if (/主要负责帮忙处理\s*WeITSM/.test(t) && !/服务经理Bot/.test(t)) return true
  if (/WeITSM[^。！？!?\n]{0,40}(?:问题|事务)[^。！？!?\n]{0,24}(?:找我|问我|交给我)/.test(t)) return true
  return false
}

/** 仅拦截闲聊出站：命中人设偏差时替换为安全问候，避免整段答疑被误伤。 */
export function scrubChitchatIdentity(intent: string, text: string): { text: string; changed: boolean } {
  const original = String(text ?? "")
  if (intent !== "chitchat" || !original || !claimsWeitsmIdentity(original)) {
    return { text: original, changed: false }
  }
  return { text: IDENTITY_CHITCHAT_FALLBACK, changed: true }
}

export function composePiSystemPrompt(base?: string, extra?: string): string {
  return [IDENTITY_SYSTEM_PROMPT, extra, base].filter((s) => Boolean(s && s.trim())).join("\n\n")
}

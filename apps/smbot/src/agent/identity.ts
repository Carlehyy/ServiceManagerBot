/**
 * 平台人设的出站兜底（自 agent/pi/identity.ts 迁入的通用部分，与具体 Agent 后端无关）。
 * WeITSM 只作华为 IT 服务管理业务系统的名称，不能当作 Bot 的自称或定位。
 */
import { ASSISTANT_NAME } from "../branding.js"

export const BOT_IDENTITY_NAME = ASSISTANT_NAME

/** 闲聊回复把自身定位成 WeITSM 入口时的出站兜底。 */
export const IDENTITY_CHITCHAT_FALLBACK = `你好，我是${BOT_IDENTITY_NAME}，有需要随时说。`

/** 检测回复是否把自身定位成 WeITSM 助手（允许把 WeITSM 当作业务系统名提及）。 */
export function claimsWeitsmIdentity(text: string): boolean {
  const t = String(text ?? "")
    .replace(/不要自称 WeITSM[^。\n]*/g, "")
    .replace(/不要说「[^」]*WeITSM[^」]*」[^。\n]*/g, "")
    .replace(/不要主动提及 WeITSM[^。\n]*/g, "")
  if (/WeITSM\s*(助手|机器人|小助手)/.test(t)) return true
  if (/我是(?:群里的|一个|一名)?\s*WeITSM/.test(t)) return true
  if (/主要负责帮忙处理\s*WeITSM/.test(t) && !t.includes(BOT_IDENTITY_NAME)) return true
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

/** 业务 handler 共享依赖（装配点注入，handler 不直接读全局）。 */
import type { AgentService } from "../agent/service.js"
import type { AgentSessionStore } from "../agent/session-store.js"
import type { Messenger } from "../chat/sender.js"
import type { SessionRouter } from "../session/router.js"
import type { JsonTemplates, PromptStore } from "../templates/store.js"
import { groupIdFromKey, isGroupKey, normalizeId } from "../session/keys.js"

export interface BotDeps {
  baseDir: string
  live: <T = unknown>(key: string, def: T) => T
  prompts: PromptStore
  templates: JsonTemplates
  agent: AgentService
  store: AgentSessionStore
  router: SessionRouter
  messenger: Messenger
  /** 提示词里给 agent 用的发消息脚本（开发期指向备用回调端口）。 */
  sendMsgPath: string
  now?: () => number
}

export interface HandlerInput {
  question: string
  context: string
  imagePath: string
  chatKey: string
  sender: string
}

export interface HandlerResult {
  answer: string
  fromKb: boolean
  writeKb: boolean
}

export const kbReply = (answer: string): HandlerResult => ({ answer, fromKb: true, writeKb: false })

export function botName(d: BotDeps): string {
  return String(d.live("bot_display_name", "服务经理Bot") || "服务经理Bot")
}

export function adminAcct(d: BotDeps): string {
  return String(d.live("admin_acct", "") || "")
}

export function isAdmin(d: BotDeps, sender: string): boolean {
  const a = adminAcct(d)
  return Boolean(a) && normalizeId(sender) === normalizeId(a)
}

export function maxReplyLen(d: BotDeps): number {
  return Number(d.live("max_reply_len", 6000)) || 6000
}

export function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + "…" : text
}

export function answerTimeout(d: BotDeps): number {
  return Number(d.live("answer_timeout_sec", 600)) || 600
}

export function internalGroupIds(d: BotDeps): string[] {
  return (d.live<unknown[]>("internal_group_ids", []) ?? []).map((x) => normalizeId(x))
}

/** 信息红线：内部白名单群豁免，其余（含私聊/无人值守）完整红线。 */
export function infoRedline(d: BotDeps, chatKey: string): string {
  try {
    if (isGroupKey(chatKey) && internalGroupIds(d).includes(groupIdFromKey(chatKey))) {
      return d.prompts.shared("info-redline-internal")
    }
    return d.prompts.shared("info-redline")
  } catch {
    return ""
  }
}

/** 投递目标：群会话 → 本群；私聊 → 发起人。 */
export function receiverFor(chatKey: string, sender: string): { type: "group" | "private"; id: string } {
  return isGroupKey(chatKey) ? { type: "group", id: groupIdFromKey(chatKey) } : { type: "private", id: sender }
}

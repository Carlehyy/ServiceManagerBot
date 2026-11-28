/** 业务 handler 共享依赖（装配点注入，handler 不直接读全局）。 */
import type { AgentService } from "../agent/service.js"
import type { AgentSessionStore } from "../agent/session-store.js"
import type { Messenger } from "../chat/sender.js"
import type { SessionRouter } from "../session/router.js"
import type { JsonTemplates, PromptStore } from "../templates/store.js"
import { groupIdFromKey, isGroupKey, normalizeId } from "../session/keys.js"
import { effectiveRoleLists, resolveRole, type Role } from "../acl/roles.js"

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

/** 角色配置快照：两份名单缺省时从旧分散白名单 fail-safe 派生（acl/roles.ts 单一来源）。 */
function roleConfigOf(d: BotDeps): Record<string, unknown> {
  return {
    admins: d.live("admins", undefined),
    admin_acct: d.live("admin_acct", ""),
    team_members: d.live("team_members", undefined),
    dm_whitelist: d.live("dm_whitelist", []),
    group_member_whitelist: d.live("group_member_whitelist", {}),
    schedule_allowed: d.live("schedule_allowed", []),
    watcher_allowed: d.live("watcher_allowed", []),
    mr_progress_allowed: d.live("mr_progress_allowed", []),
    mr_review_trigger_accounts: d.live("mr_review_trigger_accounts", []),
  }
}

/** 入口/处理器共用的角色认定：发送人工号 → 唯一角色（admin|team|guest），与场所无关。 */
export function roleOf(d: BotDeps, sender: string): Role {
  return resolveRole(sender, effectiveRoleLists(roleConfigOf(d)))
}

/** 管理员=角色为 admin（两份名单名单查询，admin_acct 在新键缺省时派生进名单）。 */
export function isAdmin(d: BotDeps, sender: string): boolean {
  return roleOf(d, sender) === "admin"
}

/**
 * 提示词层的外发指引（send_msg.py 主动补发）：仅管理员交办场景保留；
 * 游客/团队默认不教外发（说明书 §2.4/§7）。机械层（bash 全 deny、PROTECTED_FILES 对
 * send_msg.py 的 reject）不动，由下游策略任务兜底。
 */
export function outboundHint(d: BotDeps, sender: string): string {
  if (roleOf(d, sender) !== "admin") return ""
  const example = adminAcct(d) || "h00914276"
  return `如需给指定同事发 WeLink 消息（仅管理员交办场景，收件人须明确可审计），直接用封装脚本，不要自己拼 curl/JSON：\n` +
    `  python ${d.sendMsgPath} <完整账号> <消息内容>\n` +
    `例如：python ${d.sendMsgPath} ${example} 请检视 MR123\n` +
    `账号必须是完整 WeLink 账号（姓名拼音首字母+工号，如 ${example}），不能只传纯工号；群账号是纯数字长 ID，可直接作为 account。\n` +
    `⚠️ 脚本仅用于给第三方同事发通知，不要用来回复提问者本人；对提问者的回答通过正常输出返回即可。\n`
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

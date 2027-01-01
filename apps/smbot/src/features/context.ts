import { codexFailure } from "../agent/acp/codex-input.js"
/** 业务 handler 共享依赖（装配点注入，handler 不直接读全局）。 */
import { displayAssistantName } from "../branding.js"
import type { AgentService } from "../agent/service.js"
import type { AgentSource } from "../agent/clients.js"
import type { AgentResult } from "../agent/result.js"
import type { AgentSessionStore } from "../agent/session-store.js"
import type { Messenger } from "../chat/sender.js"
import type { SessionRouter } from "../session/router.js"
import type { JsonTemplates, PromptStore } from "../templates/store.js"
import { groupIdFromKey, isGroupKey, normalizeId } from "../session/keys.js"
import { accessRoleFor } from "../acl/access-policy.js"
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
  /** 发消息脚本路径（装配层仍注入；提示词已不再引用——脚本外发指南已移除，仅保留字段兼容装配）。 */
  sendMsgPath: string
  now?: () => number
}

export interface HandlerInput {
  question: string
  context: string
  imagePath: string
  chatKey: string
  sender: string
  agentSource?: AgentSource
  acp?: boolean
}

export interface HandlerResult {
  answer: string
  fromKb: boolean
  agentFailed?: boolean
}

export const kbReply = (answer: string): HandlerResult => ({ answer, fromKb: true })

export function acpFailureReply(code: string): HandlerResult {
  let message = codexFailure(code) ?? "未能完成本轮请求，请稍后重试。"
  switch (code) {
    case "timeout": case "queue_timeout": case "acp_timeout":
      message = "处理超时，请稍后重试。"
      break
    case "acp_agent_not_registered": case "acp_registry_invalid": case "acp_role_not_supported":
      message = "绑定或登记已失效，请联系管理员。"
      break
    case "acp_agent_offline":
      message = "已下线，请联系管理员重新上线。"
      break
    case "acp_agent_personal":
      message = "归属或权限已变更，请联系管理员重新配置。"
      break
    case "acp_model_unavailable":
      message = "不支持当前配置的模型，请联系管理员。"
      break
    case "acp_auth_required":
      message = "需要登录授权，请联系管理员。"
      break
    case "acp_host_offline":
      message = "所在的电脑未连接，请确认那台电脑上的 Daemon 正在运行。"
      break
    case "acp_host_revoked":
      message = "所在的电脑连接已撤销，请联系管理员重新配对。"
      break
    case "acp_host_busy":
      message = "所在的电脑正忙，请稍后重试。"
      break
    case "agent_disabled": case "agent_backend_not_allowed": case "acp_spawn_failed": case "acp_transport_offline":
      message = "暂时不可用，请联系管理员。"
      break
  }
  return { answer: `当前角色绑定的 ACP Agent ${message}`, fromKb: false, agentFailed: true }
}

export function acpFailure(h: HandlerInput, result: AgentResult): HandlerResult | undefined {
  if (!result.ok && (h.acp || result.meta.backend === "acp")) return acpFailureReply(result.error)
}

export function botName(d: BotDeps): string {
  return displayAssistantName(d.live("bot_display_name", ""))
}

export function adminAcct(d: BotDeps): string {
  return String(d.live("admin_acct", "") || "")
}

/** 旧角色名单快照：两份名单缺省时从旧分散白名单 fail-safe 派生（acl/roles.ts 单一来源）。 */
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

/**
 * 入口/处理器共用的角色认定：发送人工号 → 唯一角色（admin|team|guest），与场所无关。
 * 新策略接线（permission-governance）后按 access_policy 认定（messenger.policyState + accessRoleFor）：
 * admin 角色映射 admin、guest 映射 guest、其余自定义角色一律映射 team（具体能力以 capabilities 为准）；
 * 未接线保持旧两份名单派生（acl/roles.ts）——意图 handler 不再按旧名单判管理员。
 */
export function roleOf(d: BotDeps, sender: string): Role {
  const ps = d.messenger.policyState()
  if (ps.wired) {
    const access = ps.policy ? accessRoleFor(ps.policy, sender) : null
    return !access ? "guest" : access.id === "admin" ? "admin" : access.id === "guest" ? "guest" : "team"
  }
  return resolveRole(sender, effectiveRoleLists(roleConfigOf(d)))
}

/** 管理员=角色为 admin（两份名单名单查询，admin_acct 在新键缺省时派生进名单）。 */
export function isAdmin(d: BotDeps, sender: string): boolean {
  return roleOf(d, sender) === "admin"
}

/**
 * 提示词层的脚本外发指南已移除（v1 访问策略治理）：Pi 会话没有任何本机执行工具，
 * send_msg.py 一类「教 agent 用脚本对外发消息」的指引是外发面，一律不再注入提示词；
 * 机械层防线（bash 全 deny、PROTECTED_FILES 对 send_msg.py 的 reject）原样保留。
 * 函数与调用点保留仅为模板 `{outbound_hint}` 占位兼容：所有角色一律返回空串。
 */
export function outboundHint(_d: BotDeps, _sender: string): string {
  return ""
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

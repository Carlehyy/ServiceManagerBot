/**
 * 对外派发的共用核心（治理模式）：后台「手动派发」与 MCP `send_message` 走同一条授权链——
 * 后台账号 → 绑定工号 → 该工号角色的即时派发开关与推送范围 → 收件人必须是生效白名单人员。
 * 每次尝试（含被拒）都记审计；被拒原因以机器可读的 reason 返回，界面据此说明「为什么发不了」。
 * 审计只记操作人、收件人与内容字数，绝不记录正文。
 */
import { accessRoleFor, activePerson, authorizePush, boundWeLinkAccount, type AccessPolicy } from "../acl/access-policy.js"
import type { PushRecheck, PushResult } from "../chat/sender.js"
import { normalizePersonId } from "../validators.js"
import { recordAdminAudit } from "./audit.js"

/** 单条派发内容的字数上限。 */
export const DISPATCH_TEXT_MAX = 6000

export type DispatchDenyReason =
  | "confirm_missing"
  | "invalid_recipient"
  | "empty_text"
  | "text_too_long"
  | "actor_not_allowed"
  | "push_not_allowed"
  | "recipient_not_allowed"
  | "recipient_out_of_scope"
  | "channel_unavailable"
  | "policy_not_configured"
  | "source_revoked"
  | "send_failed"

export type DispatchOutcome =
  | { ok: true; recipient: string; roleId: string | null }
  | { ok: false; status: 400 | 403 | 502; reason: DispatchDenyReason; message: string }

export interface DispatchDeps {
  baseDir: string
  accessPolicy: () => AccessPolicy | null
  pushDispatch?: (text: string, recipient: string, actor: string, recheck: PushRecheck) => Promise<PushResult>
}

export interface DispatchInput {
  recipient: string
  text: string
  confirm: boolean
  /** 审计里的操作人：登录名；MCP 记「登录名 · 令牌名」。 */
  operator: string
  /** 发起派发的后台账号；缺省（如仅凭管理令牌）视为未绑定。 */
  operatorId?: number
  /** 审计动作码：后台手动派发 dispatch，MCP mcp-dispatch。 */
  action: "dispatch" | "mcp-dispatch"
  /** 来源复核：每个分片发送前调用，返回 false 即中止后续分片（如登录会话或令牌已失效）。 */
  sourceValid?: () => boolean
}

const DENY_REASONS = new Set<string>([
  "actor_not_allowed", "push_not_allowed", "recipient_not_allowed", "recipient_out_of_scope",
  "policy_not_configured", "source_revoked", "send_failed",
])

const BARE_EMPLOYEE_NUMBER = /^(\d{8})$/

const INVALID_RECIPIENT = "收件人必须是人员白名单中的有效工号"

/** 发送层给出的原因原样透出；不在已知集合里的一律按发送失败处理。 */
function denyReason(value: string | undefined): DispatchDenyReason {
  return value && DENY_REASONS.has(value) ? (value as DispatchDenyReason) : "send_failed"
}

/**
 * 收件人归一：完整工号（如 h00914276）直接采用；裸 8 位工号（如 00914276）只在生效白名单内
 * 唯一后缀匹配时补全——账号首字母是姓氏拼音首字母，无法从数字推出，匹配不到或匹配到多人都拒绝。
 * 归一只回答「写给谁」，能否发给这个人仍由 authorizePush 判定。
 */
export function resolveDispatchRecipient(
  policy: AccessPolicy | null,
  raw: unknown,
): { recipient: string } | { reason: "invalid_recipient"; message: string } {
  const value = typeof raw === "string" ? raw.trim() : ""
  const direct = normalizePersonId(value)
  if (direct) return { recipient: direct }
  const bare = BARE_EMPLOYEE_NUMBER.exec(value)
  if (bare && policy) {
    const hits = Object.keys(policy.people).filter((id) => !policy.blocked.includes(id) && id.endsWith(bare[1]!))
    if (hits.length === 1) return { recipient: hits[0]! }
  }
  return { reason: "invalid_recipient", message: bare ? `${INVALID_RECIPIENT}（裸工号 ${value} 无法唯一对应白名单人员，请用完整工号，如 h00914276）` : INVALID_RECIPIENT }
}

export type PushAccessReason = "unbound" | "unassigned" | "push_off" | "reply_only"

export interface PushAccessView {
  /** 发起派发时使用的工号；后台账号未绑定有效工号时为 null。 */
  actor: string | null
  roleId: string | null
  roleName: string | null
  canSend: boolean
  /** 可发送时的收件人（本人在前）；不可发送时为空数组。 */
  recipients: string[]
  /** 不可发送的原因；可发送时为 null。 */
  reason: PushAccessReason | null
}

/** 后台账号经绑定工号取得的即时派发授权视图（只读推导；实际授权仍以 authorizePush 为准）。 */
export function describePushAccess(policy: AccessPolicy | null | undefined, userId: number | undefined): PushAccessView {
  const bound = userId !== undefined && policy && Object.hasOwn(policy.adminBindings, String(userId))
    ? policy.adminBindings[String(userId)]
    : null
  const actor = boundWeLinkAccount(policy, userId)
  const access = actor ? accessRoleFor(policy, actor) : null
  const empty = { actor, roleId: null, roleName: null, canSend: false, recipients: [] as string[] }
  if (!bound) return { ...empty, reason: "unbound" }
  if (!actor || !access) return { ...empty, reason: "unassigned" }
  const { push } = access.role
  if (!push.immediate) return { ...empty, roleId: access.id, roleName: access.role.name, reason: "push_off" }
  if (push.scope === "reply_only") return { ...empty, roleId: access.id, roleName: access.role.name, reason: "reply_only" }
  const extra = push.scope === "selected" ? push.recipients.filter((id) => activePerson(policy, id)) : []
  return {
    actor,
    roleId: access.id,
    roleName: access.role.name,
    canSend: true,
    recipients: [...new Set([actor, ...extra])],
    reason: null,
  }
}

/**
 * 治理模式下的一次对外派发：校验 → 绑定工号 → 推送范围 → 逐分片复核来源 → 审计。
 * 任一环节不通过都返回明确的 reason，且零帧（不会进入发送层）。
 */
export async function governedDispatch(deps: DispatchDeps, input: DispatchInput): Promise<DispatchOutcome> {
  const recipient = typeof input.recipient === "string" ? input.recipient.trim() : ""
  const text = typeof input.text === "string" ? input.text.trim() : ""
  const base = { baseDir: deps.baseDir, operator: input.operator, category: "对外派发" as const, action: input.action }
  const target = recipient || "-"
  const deny = (status: 400 | 403 | 502, reason: DispatchDenyReason, message: string, scope: string): DispatchOutcome => {
    recordAdminAudit({ ...base, target, scope, allowed: false })
    return { ok: false, status, reason, message }
  }

  if (input.confirm !== true) {
    return deny(400, "confirm_missing", "对外派发必须显式确认（confirm=true），并明确收件人与内容范围", "缺少显式确认（confirm=true），拒绝派发")
  }
  const policyOf = deps.accessPolicy
  const resolved = resolveDispatchRecipient(policyOf(), recipient)
  if ("reason" in resolved) return deny(400, resolved.reason, resolved.message, "收件人账号格式无效，拒绝派发")
  if (!text) return deny(400, "empty_text", "需要 text（派发内容）", "内容为空，拒绝派发")
  if (text.length > DISPATCH_TEXT_MAX) {
    return deny(400, "text_too_long", `内容过长（${text.length} 字，上限 ${DISPATCH_TEXT_MAX}）`, `内容 ${text.length} 字超过上限，拒绝派发`)
  }

  const operatorId = input.operatorId
  const actor = boundWeLinkAccount(policyOf(), operatorId)
  if (!actor) return deny(403, "actor_not_allowed", "后台账号未绑定有效的 WeLink 工号", "后台账号未绑定有效的 WeLink 工号")
  const decision = authorizePush(policyOf(), actor, "immediate", resolved.recipient)
  if (!decision.ok) return deny(403, denyReason(decision.reason), "收件人不在当前角色的即时推送范围", decision.reason)
  if (!deps.pushDispatch) return deny(403, "channel_unavailable", "收件人不在当前角色的即时推送范围", "派发通道未启用")

  // 逐分片来源复核：会话/令牌失效，或绑定工号在等待期内被解绑、改绑，都中止后续分片。
  const recheck: PushRecheck = () => (input.sourceValid?.() ?? true) && boundWeLinkAccount(policyOf(), operatorId) === actor
  let result: PushResult
  try {
    result = await deps.pushDispatch(text, decision.recipient, actor, recheck)
  } catch {
    return deny(502, "send_failed", "未能派发消息", "send_failed")
  }
  if (!result.ok) {
    const reason = result.outcomes[0]?.reason
    return deny(reason === "send_failed" ? 502 : 403, denyReason(reason), "未能派发消息", reason ?? "send_failed")
  }
  recordAdminAudit({ ...base, target: decision.recipient, scope: `发起工号 ${actor}；内容 ${text.length} 字`, allowed: true })
  return { ok: true, recipient: decision.recipient, roleId: accessRoleFor(policyOf(), decision.recipient)?.id ?? null }
}

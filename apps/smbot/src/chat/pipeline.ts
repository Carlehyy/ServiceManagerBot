/** 入站主路径：ACL、只读缓冲、@、会话重置。与现网 wsbot.handle_message 前半段对拍。
 *
 * 双轨说明（入站治理）：
 * - decideInbound：legacy 纯函数（accessPolicy 未注入时的旧语义），仅供显式 legacy opt-out
 *   的旧单测对拍保留，行为冻结不再演进；
 * - classifyInbound：新严格入站判定（真实装配恒注入 accessPolicy: AccessPolicy | null 时启用），
 *   先核实来源和触发，再判断人员名单；黑名单静默，名单外只回固定提示。
 */

import {
  ALLOW, DENY_NO_PERM, DENY_NO_PERM_TEXT, DENY_SILENT,
  evaluateInbound, personBlacklisted, type AclDecision,
} from "../acl/index.js"
import {
  accessRoleFor, isBlockedPerson, type AccessPolicy, type AccessRole,
} from "../acl/access-policy.js"
import { normalizeGroupId, normalizePersonId } from "../validators.js"
import { resolveRole, type Role } from "../acl/roles.js"
import { isResetCommand, isCancelCommand, resetAck, type SessionIdleTracker } from "../session/idle.js"
import { isPrivateChat, writableConvKey, normalizeId } from "../session/keys.js"
import { replyMode, type ReplyMode } from "./reply.js"
import { hasVerifiedMention, looksLikeAtAll, isMentioned, stripBotMention, type ParsedInbound } from "./messaging.js"

export interface AclLists {
  adminAcct?: string
  dmWhitelist?: Iterable<unknown> | null
  dmBlacklist?: Iterable<unknown> | null
  groupWhitelist?: Iterable<unknown> | null
  groupBlacklist?: Iterable<unknown> | null
  groupIdsLegacy?: Iterable<unknown> | null
  memberWhitelistMap?: Record<string, unknown> | null
  memberBlacklistMap?: Record<string, unknown> | null
  /** 两份角色名单（一人一角色，说明书 §2.1；由装配层按 config 解析后注入）。 */
  admins?: Iterable<unknown> | null
  teamMembers?: Iterable<unknown> | null
}

export interface PipelineContext {
  botDisplayName: string
  mentionNames: string[]
  selfSender?: string
  publicSenderMaxRounds?: number
  acl: AclLists
  /**
   * 入站治理策略（真实装配恒注入 policy 或 null；undefined 仅测试助手显式 legacy opt-out
   * 时的旧语义兼容）。null=未启用/损坏：真实运行一律静默（连固定提示也不回）。
   */
  accessPolicy?: AccessPolicy | null
}

export type BufferEvent = {
  groupId: string
  userId: string
  displayName: string
  text: string
}

export type InboundResult =
  | { action: "skip_self"; convKey: string; buffer?: BufferEvent }
  | { action: "silent"; convKey: string; reason: string }
  | { action: "buffer_only"; convKey: string; buffer: BufferEvent; reason: "not_mentioned" }
  | { action: "deny_no_perm"; convKey: string; reply: string; mode: ReplyMode; receiverId: string; buffer?: BufferEvent }
  | { action: "loop_guard"; convKey: string; buffer?: BufferEvent }
  | { action: "duplicate"; convKey: string; buffer?: BufferEvent }
  | { action: "cancel"; convKey: string; arg: string; mode: ReplyMode; receiverId: string; buffer?: BufferEvent }
  | { action: "reset"; convKey: string; reply: string; mode: ReplyMode; receiverId: string; buffer?: BufferEvent }
  | {
      action: "handle"
      convKey: string
      isPrivate: boolean
      question: string
      mode: ReplyMode
      receiverId: string
      mentioned: boolean
      decision: AclDecision
      /** 入口认定的发送人角色（一人一角色；游客=仅 FAQ 管道）。 */
      role: Role
      buffer?: BufferEvent
    }

export function aclOf(ctx: PipelineContext, sender: string, groupId: string): AclDecision {
  return evaluateInbound({
    isPrivate: isPrivateChat(groupId),
    sender,
    groupId,
    // 入口管理员旁路按生效角色名单判定（t10/F3）；admins 未注入时 evaluateInbound 回落 admin_acct
    admins: ctx.acl.admins,
    adminAcct: ctx.acl.adminAcct,
    dmWhitelist: ctx.acl.dmWhitelist,
    dmBlacklist: ctx.acl.dmBlacklist,
    groupWhitelist: ctx.acl.groupWhitelist,
    groupBlacklist: ctx.acl.groupBlacklist,
    groupIdsLegacy: ctx.acl.groupIdsLegacy,
    memberWhitelistMap: ctx.acl.memberWhitelistMap,
    memberBlacklistMap: ctx.acl.memberBlacklistMap,
  })
}

/** 入口角色认定：发送人工号 → 唯一角色（admin|team|guest），群聊/私聊不改变角色。 */
export function roleIn(ctx: PipelineContext, sender: string): Role {
  return resolveRole(sender, { admins: ctx.acl.admins, teamMembers: ctx.acl.teamMembers })
}

export function decideInbound(parsed: ParsedInbound, ctx: PipelineContext, opts?: {
  publicRounds?: number
  isDuplicate?: boolean
}): InboundResult {
  const sender = parsed.sender
  const groupId = parsed.groupId
  const text = parsed.text
  const isPrivate = isPrivateChat(groupId)
  const displayName = parsed.senderName || sender
  const convKey = writableConvKey(groupId, sender)
  const mentioned = !isPrivate && isMentioned(text, ctx.mentionNames)
  const decision = aclOf(ctx, sender, groupId)
  const mode = replyMode(isPrivate)
  const receiverId = isPrivate ? sender : groupId

  const allowedBuffer: BufferEvent | undefined =
    !isPrivate && decision !== DENY_SILENT
      ? { groupId, userId: sender, displayName, text }
      : undefined

  const selfSender = (ctx.selfSender || "").toLowerCase()
  const isSelf = Boolean(selfSender && sender.toLowerCase() === selfSender)
  const b = ctx.botDisplayName
  const isSelfPrefix = text.startsWith(`🤖【${b}`) || text.startsWith(`【${b}】`)
  if (isSelf || isSelfPrefix) {
    return { action: "skip_self", convKey, buffer: allowedBuffer }
  }

  if (!isPrivate && !mentioned) {
    if (decision === DENY_SILENT) {
      return { action: "silent", convKey, reason: "unregistered_or_blocked_group" }
    }
    return {
      action: "buffer_only",
      convKey,
      buffer: allowedBuffer ?? { groupId, userId: sender, displayName, text },
      reason: "not_mentioned",
    }
  }

  if (decision === DENY_SILENT) {
    return { action: "silent", convKey, reason: "unregistered_or_blocked_group" }
  }
  // 旧白名单语义（名单内=放行）不再授予能力：黑名单命中才是真拒绝（连 FAQ 也不响应）；
  // 其余名单外的人按游客放行进入游客管道（仅 FAQ 问答），能力由第二层角色门禁收紧。
  if (decision === DENY_NO_PERM && personBlacklisted({
    isPrivate, sender, groupId,
    dmBlacklist: ctx.acl.dmBlacklist, memberBlacklistMap: ctx.acl.memberBlacklistMap,
  })) {
    return { action: "deny_no_perm", convKey, reply: DENY_NO_PERM_TEXT, mode, receiverId, buffer: allowedBuffer }
  }
  const role = roleIn(ctx, sender)

  const maxRounds = ctx.publicSenderMaxRounds ?? 5
  const isPublicSender = sender.toLowerCase().startsWith("p_") && sender.toLowerCase() !== selfSender
  if (isPublicSender && (opts?.publicRounds ?? 0) + 1 > maxRounds) {
    return { action: "loop_guard", convKey, buffer: allowedBuffer }
  }
  if (opts?.isDuplicate) {
    return { action: "duplicate", convKey, buffer: allowedBuffer }
  }

  const q0 = stripBotMention(text, ctx.mentionNames).trim()
  if (isCancelCommand(q0)) {
    const arg = q0.split(/\s+/, 2)[1] ?? ""
    return { action: "cancel", convKey, arg, mode, receiverId, buffer: allowedBuffer }
  }
  if (isResetCommand(q0)) {
    return { action: "reset", convKey, reply: resetAck(ctx.botDisplayName), mode, receiverId, buffer: allowedBuffer }
  }

  return {
    action: "handle",
    convKey,
    isPrivate,
    question: q0,
    mode,
    receiverId,
    mentioned,
    decision: ALLOW,
    role,
    buffer: allowedBuffer,
  }
}

export function shouldWriteWritableTranscript(result: InboundResult): boolean {
  return result.action === "handle"
}

// ── 严格入站判定（入站治理）──────────────────────────────────────────────

/** 严格模式下静默的原因（黑名单/未@/@全体/不可信来源/缺 msgId/群门禁/策略关）。 */
export type SilentReason =
  | "blocked" // 黑名单（策略黑名单或旧通道黑名单）：静默，不回任何固定文案，不写业务数据/emoji/上下文
  | "untrusted_sender" // 发送人不是可信工号（normalizePersonId 不通过）
  | "group_denied" // 群未在白名单 / 命中群黑名单 / 本群人员名单拒绝（第一道闸原样保留）
  | "not_mentioned" // 群消息无可证 @（含未注入协议验证器：无可证协议即 fail closed）
  | "at_all_or_mixed" // 命中 @全体（含与 @机器人混合）：不是定向 @
  | "missing_group_msg_id" // 群消息缺 msgId（无法引用回复）
  | "policy_disabled" // accessPolicy===null（未启用/损坏）：真实运行一律静默，不回固定提示

/** 空策略关（有效但无此人角色的策略）：对合法 DM / 已验证群回固定提示（不写业务数据）。 */
export const POLICY_CLOSED_TEXT = "🤖【{{bot_display_name}}】你的工号尚未纳入服务白名单，暂不开放对话服务。如需开通请联系管理员。"

export function policyClosedText(botDisplayName: string): string {
  return POLICY_CLOSED_TEXT.replace("{{bot_display_name}}", botDisplayName)
}

export interface ClassifiedInbound {
  kind: "skip_self" | "silent" | "policy_closed" | "allow"
  convKey: string
  /** kind=silent 的原因。 */
  reason?: SilentReason
  /** 是否允许进入合并处理批（allow / policy_closed 才有；普通群消息绝不借合并混入）。 */
  batchable: boolean
  /** 可写入群只读上下文缓冲的事件（门禁已过且可信、未拉黑；黑名单/不可信/未过群门禁恒无）。 */
  buffer?: BufferEvent
  isPrivate?: boolean
  receiverId?: string
  /** 群消息是否带有可证 @ 证据（DM 恒 true——私聊本身即定向）。 */
  mentioned?: boolean
  /** 去掉 @ 名后的处理文本。 */
  question?: string
  /** kind=allow 时的角色授权（id=角色 ID，role=角色对象）。 */
  access?: { id: string; role: AccessRole }
}

/**
 * 严格模式频道门禁：沿用 evaluateInbound 的群白/黑名单 + 群内人员名单（原样保留第一道闸），
 * 但不带 legacy 管理员旁路（策略角色的授权由 AccessPolicy 判定，不豁免群门禁）。
 */
export function channelGateOf(ctx: PipelineContext, sender: string, groupId: string): AclDecision {
  return evaluateInbound({
    isPrivate: isPrivateChat(groupId),
    sender,
    groupId,
    admins: [],
    adminAcct: "",
    dmWhitelist: ctx.acl.dmWhitelist,
    dmBlacklist: ctx.acl.dmBlacklist,
    groupWhitelist: ctx.acl.groupWhitelist,
    groupBlacklist: ctx.acl.groupBlacklist,
    groupIdsLegacy: ctx.acl.groupIdsLegacy,
    memberWhitelistMap: ctx.acl.memberWhitelistMap,
    memberBlacklistMap: ctx.acl.memberBlacklistMap,
  })
}

/**
 * 严格入站判定（receive 前与处理/回信前共用，保证两处同一口径复核）。
 * 先核实来源和触发（私聊或开放群的可证定向 @ 及引用锚点），再判断人员黑白名单。
 */
export function classifyInbound(parsed: ParsedInbound, ctx: PipelineContext): ClassifiedInbound {
  const sender = parsed.sender
  const groupId = String(parsed.groupId || "")
  const text = parsed.text
  const isPrivate = isPrivateChat(groupId)
  const convKey = writableConvKey(groupId, sender)
  const silent = (reason: SilentReason): ClassifiedInbound => ({
    kind: "silent", convKey, batchable: false, reason,
  })

  const selfSender = (ctx.selfSender || "").toLowerCase()
  const isSelf = Boolean(selfSender) && sender.toLowerCase() === selfSender
  const b = ctx.botDisplayName
  const isSelfPrefix = text.startsWith(`🤖【${b}`) || text.startsWith(`【${b}】`)
  if (isSelf || isSelfPrefix) return { kind: "skip_self", convKey, batchable: false }

  const person = normalizePersonId(sender)
  if (!person) return silent("untrusted_sender")

  if (!isPrivate) {
    if (!normalizeGroupId(groupId)) return silent("group_denied")
    // 文本不能证明点名；协议或文本显示全体/混合点名时保守拒绝。
    if (parsed.mention?.note === "at_all" || looksLikeAtAll(text)) return silent("at_all_or_mixed")
    if (!hasVerifiedMention(parsed)) return silent("not_mentioned")
    if (!parsed.msgId.trim()) return silent("missing_group_msg_id")

    const gate = channelGateOf(ctx, sender, groupId)
    if (gate === DENY_SILENT) return silent("group_denied")
    if (gate !== ALLOW) {
      const blocked = personBlacklisted({ isPrivate: false, sender, groupId, memberBlacklistMap: ctx.acl.memberBlacklistMap })
      return silent(blocked ? "blocked" : "group_denied")
    }
  }

  // 旧私聊名单只作迁移预览；新版全局黑名单优先于人员白名单。
  const policy = ctx.accessPolicy ?? null
  if (!policy) return silent("policy_disabled")
  if (isBlockedPerson(policy, person)) return silent("blocked")

  const access = accessRoleFor(policy, person)
  const question = isPrivate ? text.trim() : stripBotMention(text, ctx.mentionNames).trim()
  const receiverId = isPrivate ? sender : groupId
  if (!access) {
    return { kind: "policy_closed", convKey, batchable: true, isPrivate, receiverId, mentioned: true, question }
  }

  const buffer = isPrivate ? undefined : { groupId, userId: sender, displayName: parsed.senderName || sender, text }
  return { kind: "allow", convKey, batchable: true, buffer, isPrivate, receiverId, mentioned: true, question, access }
}

/** 严格模式下业务可写（questions/chat 落盘、emoji、Pi）仅发生在 allow。 */
export function shouldWriteBusinessData(cls: ClassifiedInbound): boolean {
  return cls.kind === "allow"
}

export { isPrivateChat, writableConvKey, normalizeId, type SessionIdleTracker }

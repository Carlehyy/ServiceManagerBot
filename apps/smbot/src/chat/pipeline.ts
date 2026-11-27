/** 入站主路径：ACL、只读缓冲、@、会话重置。与现网 wsbot.handle_message 前半段对拍。 */

import {
  ALLOW, DENY_NO_PERM, DENY_NO_PERM_TEXT, DENY_SILENT,
  evaluateInbound, type AclDecision,
} from "../acl/index.js"
import { isResetCommand, isCancelCommand, resetAck, type SessionIdleTracker } from "../session/idle.js"
import { isPrivateChat, writableConvKey, normalizeId } from "../session/keys.js"
import { replyMode, type ReplyMode } from "./reply.js"
import { isMentioned, stripBotMention, type ParsedInbound } from "./messaging.js"

export interface AclLists {
  adminAcct?: string
  dmWhitelist?: Iterable<unknown> | null
  dmBlacklist?: Iterable<unknown> | null
  groupWhitelist?: Iterable<unknown> | null
  groupBlacklist?: Iterable<unknown> | null
  groupIdsLegacy?: Iterable<unknown> | null
  memberWhitelistMap?: Record<string, unknown> | null
  memberBlacklistMap?: Record<string, unknown> | null
}

export interface PipelineContext {
  botDisplayName: string
  mentionNames: string[]
  selfSender?: string
  publicSenderMaxRounds?: number
  acl: AclLists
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
      buffer?: BufferEvent
    }

export function aclOf(ctx: PipelineContext, sender: string, groupId: string): AclDecision {
  return evaluateInbound({
    isPrivate: isPrivateChat(groupId),
    sender,
    groupId,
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
  if (decision === DENY_NO_PERM) {
    return { action: "deny_no_perm", convKey, reply: DENY_NO_PERM_TEXT, mode, receiverId, buffer: allowedBuffer }
  }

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
    buffer: allowedBuffer,
  }
}

export function shouldWriteWritableTranscript(result: InboundResult): boolean {
  return result.action === "handle"
}

export { isPrivateChat, writableConvKey, normalizeId, type SessionIdleTracker }

/**
 * 发送层（对拍 wsbot.send_* 与 sender.BotSender/GatewaySender）：
 * Messenger 负责分片/引用/表情；底层 Transport 可替换：
 * - GatewayTransport：经 WeLinkBot 网关（仅切换后启用）
 * - OutboxTransport：开发期测试替身，只写内存与 logs/smbot-outbox.jsonl，不会进任何群
 *
 * 新策略接线（permission-governance）：
 * - opts.accessPolicy 提供时（生产装配必传）：裸 sendTo/sendText 一律拒（默认拒，零帧），
 *   聊天与调度主动消息走 push()，由发送端逐片检查角色策略；独立消息推送使用自己的逐片守卫；
 * - 固定提示（入口拒绝/引导文案）用 reply()：与 userReply 同通道，但不进 onSent 轨迹、不写群缓冲；
 * - 未提供 accessPolicy 时保持既有行为（仅旧独立单测）。
 */
import { appendFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import type { GatewayClient } from "../gateway/client.js"
import { emojiReplyAction, quoteReplyAction, sendTextAction, type ActionFrame } from "../gateway/protocol.js"
import { authorizePush, type AccessPolicy, type PushKind } from "../acl/access-policy.js"
import { log } from "../logger.js"
import { normalizePersonId } from "../validators.js"
import { splitMessage } from "./messaging.js"
import { replyMode, REPLY_QUOTE } from "./reply.js"

export interface Transport {
  readonly name: string
  send(frame: ActionFrame): Promise<boolean>
}

export class GatewayTransport implements Transport {
  readonly name = "gateway"
  constructor(private readonly gw: GatewayClient) {}
  async send(frame: ActionFrame): Promise<boolean> {
    try {
      await this.gw.sendAction(frame)
      return true
    } catch (e) {
      log("发送", `网关发送失败 action=${frame.action}: ${String(e)}`)
      return false
    }
  }
}

export class OutboxTransport implements Transport {
  readonly name = "outbox"
  readonly frames: Array<ActionFrame & { ts: string }> = []
  constructor(private readonly file: string | null = null) {
    if (file) mkdirSync(path.dirname(file), { recursive: true })
  }
  async send(frame: ActionFrame): Promise<boolean> {
    const rec = { ...frame, ts: new Date().toISOString() }
    this.frames.push(rec)
    if (this.file) appendFileSync(this.file, JSON.stringify(rec) + "\n", "utf8")
    return true
  }
  texts(): string[] {
    return this.frames.map((f) => String(f.params.text ?? f.params.replyContent ?? f.params.emojiId ?? ""))
  }
}

export interface Receiver {
  type?: string
  id: string
}

/** 出站通道（用于轨迹区分分片/引用/私聊回复/表情回执）。 */
export type OnSentVia = "sendText" | "quoteReply" | "userReply" | "push" | "emoji"

/** 每条实际出站的通知：回合内由轨迹记录器归入 outbound.replies，回合外生成 push 行。 */
export interface SentNotice {
  target: string
  text: string
  via: OnSentVia
  isPrivate?: boolean
  ok: boolean
}

/** push() 的单个收件人结果。 */
export interface PushOutcome {
  /** 实际投递目标（authorizePush 归一后的生效工号）。 */
  recipient: string
  ok: boolean
  /** ok=false 时的原因：policy_not_configured / actor_not_allowed / push_not_allowed /
   *  recipient_not_allowed / recipient_out_of_scope / source_revoked / send_failed。 */
  reason?: string
}

/** push() 的整体结果：ok=所有收件人都投递成功。 */
export interface PushResult {
  ok: boolean
  outcomes: PushOutcome[]
}

/**
 * push() 收件入参：**只接受工号字符串或字符串数组**。
 * 群号/Receiver 对象（含显式 group Receiver，即便其 id 形似白名单工号）一律拒——群不是可投递目标。
 */
export type PushTarget = string | string[]

/** 逐片来源复核：每个分片发送前回调，返回 false 视为来源已失效（如后台账号解绑、任务已删/撤权），中止后续分片。 */
export type PushRecheck = () => boolean

export type DirectedPushStop = "source_revoked" | "recipient_out_of_scope" | "directory_unavailable" | "recipient_unavailable" | "recipient_changed"

export interface DirectedPushResult {
  sentChunks: number
  totalChunks: number
  code?: DirectedPushStop | "send_failed"
}

export interface MessengerOptions {
  chunkChars?: number
  chunkGapMs?: number
  onGroupReply?: (groupId: string, text: string) => void
  /** 出站旁路（只观察，不影响发送结果；抛错被吞掉）。 */
  onSent?: (notice: SentNotice) => void
  /**
   * 新策略接线（生产装配必传）：开启后裸 sendTo/sendText 默认拒，聊天与调度主动消息走 push()。
   * 未提供仅用于旧独立单测的既有方法行为。
   */
  accessPolicy?: () => AccessPolicy | null
}

export class Messenger {
  constructor(
    readonly transport: Transport,
    private readonly opts: MessengerOptions = {},
  ) {}

  /**
   * 策略接线状态：wired=opts.accessPolicy 已提供（生产装配恒为 true）；
   * policy=当前策略快照（未配置 access_policy 时为 null）。绝不抛错。
   */
  policyState(): { wired: boolean; policy: AccessPolicy | null } {
    const getter = this.opts.accessPolicy
    if (!getter) return { wired: false, policy: null }
    try {
      return { wired: true, policy: getter() ?? null }
    } catch (e) {
      log("发送", `accessPolicy 读取失败，按未配置处理: ${String(e)}`)
      return { wired: true, policy: null }
    }
  }

  /** 发群/个人：超长按行分片，多片加 (i/n) 前缀。新策略接线下禁止主动消息（默认拒，零帧）。 */
  async sendText(text: string, target: string): Promise<boolean> {
    if (this.policyState().wired) {
      log("发送", "主动发送被默认拒绝：新策略接线下裸 sendTo/sendText 仅保留回复通道，主动消息请走 push()（经 authorizePush 校验）")
      return false
    }
    return this.deliverText(text, target, "sendText")
  }

  async sendTo(text: string, receiver: Receiver): Promise<boolean> {
    return this.sendText(text, receiver?.id ?? "")
  }

  /**
   * 受控主动投递：对每个收件人（含其每个分片）先经 authorizePush(policy, actor, kind, 收件人) 校验，
   * 被拒收件人零帧（绝不进 transport）；可选 recheck 在每个分片发送前复核来源（后台绑定/任务活跃），
   * 未通过以 source_revoked 中止后续分片（不会笼统记 send_failed）；
   * 未接线（旧独立单测）时 push 不是合法通道，整体拒绝。
   * 收件入参只认工号字符串：群号/Receiver 对象一律 group_target_rejected/invalid_target（零帧）。
   */
  async push(text: string, recipient: PushTarget, actor: string, kind: PushKind, recheck?: PushRecheck): Promise<PushResult> {
    const { targets, invalid } = pushTargets(recipient)
    const outcomes: PushOutcome[] = invalid.map((x) => ({ recipient: x.recipient, ok: false, reason: x.reason }))
    if (invalid.length) {
      log("发送", `主动投递目标被拒（非工号字符串）：${invalid.map((x) => `${x.recipient}(${x.reason})`).join("、")}`)
    }
    if (!this.policyState().wired) {
      log("发送", "push 被拒：未接入权限策略（旧独立单测不走受控投递通道）")
      outcomes.push(...targets.map((t) => ({ recipient: t, ok: false, reason: "policy_not_wired" })))
      return { ok: false, outcomes }
    }
    for (const target of targets) {
      const decision = this.currentPushDecision(actor, kind, target)
      if (!decision.ok) {
        log("发送", `主动投递被拒（策略校验）：kind=${kind} 收件人=${target} 原因=${decision.reason}`)
        outcomes.push({ recipient: target, ok: false, reason: decision.reason })
        continue
      }
      const delivered = await this.deliverPush(text, decision.recipient, actor, kind, recheck)
      outcomes.push(delivered.ok
        ? { recipient: decision.recipient, ok: true }
        : { recipient: decision.recipient, ok: false, reason: delivered.reason ?? "send_failed" })
    }
    return { ok: outcomes.length > 0 && outcomes.every((o) => o.ok), outcomes }
  }

  /** 预览和投递共用实际分片及编号。 */
  directedPushParts(text: string): string[] {
    const chunks = splitMessage(text, Math.max(2, this.opts.chunkChars ?? 1200), true)
    return chunks.length > 1 ? chunks.map((part, i) => `(${i + 1}/${chunks.length})\n${part}`) : chunks
  }

  /** Web/MCP 单人派发：每片必须复核来源与收件人（复核可异步，在线目录每次重查），不将正文写入出站轨迹。 */
  async sendDirectedPush(text: string, recipient: string, recheck: () => DirectedPushStop | null | Promise<DirectedPushStop | null>): Promise<DirectedPushResult> {
    const parts = this.directedPushParts(text)
    const totalChunks = parts.length
    let sentChunks = 0
    const target = normalizePersonId(recipient)
    if (!text || !target || target !== recipient) return { sentChunks, totalChunks, code: "recipient_unavailable" }
    for (const part of parts) {
      let code: DirectedPushStop | null
      try { code = await recheck() } catch { code = "source_revoked" }
      if (code !== null) return { sentChunks, totalChunks, code: code ?? "source_revoked" }
      try {
        if (!await this.transport.send(sendTextAction(recipient, part))) return { sentChunks, totalChunks, code: "send_failed" }
      } catch {
        return { sentChunks, totalChunks, code: "send_failed" }
      }
      sentChunks++
      const gap = this.opts.chunkGapMs ?? 400
      if (sentChunks < totalChunks && gap > 0) await new Promise((resolve) => setTimeout(resolve, gap))
    }
    return { sentChunks, totalChunks }
  }

  async quoteReply(receiverId: string, msgId: string, text: string): Promise<boolean> {
    return this.deliverQuote(receiverId, msgId, text, "quoteReply")
  }

  /** 群聊引用原消息；私聊直接回复。群回复仅在真正发出后写入只读群上下文。 */
  async userReply(isPrivate: boolean, receiverId: string, msgId: string, text: string): Promise<boolean> {
    const ok = replyMode(isPrivate) === REPLY_QUOTE
      ? await this.deliverQuote(receiverId, msgId, text, "userReply", isPrivate)
      : await this.deliverText(text, receiverId, "userReply", isPrivate)
    if (!isPrivate && receiverId && ok) this.opts.onGroupReply?.(receiverId, text)
    return ok
  }

  /**
   * 固定提示回复（入口拒绝/引导文案）：与 userReply 同通道（群引用/私聊直发），
   * 但不进 onSent 轨迹、不写群缓冲——固定提示不作为对话内容留痕。
   * 可选 guard：每个分片发送前的同步放行复核（分片等待期内撤权即中止后续分片）。
   */
  async reply(isPrivate: boolean, receiverId: string, msgId: string, text: string, guard?: () => boolean): Promise<boolean> {
    const ok = replyMode(isPrivate) === REPLY_QUOTE
      ? await this.deliverQuote(receiverId, msgId, text, "userReply", isPrivate, { silent: true, guard })
      : await this.deliverText(text, receiverId, "userReply", isPrivate, { silent: true, guard })
    return ok
  }

  async emoji(receiverId: string, msgId: string, emojiId = "⁠[收到]"): Promise<boolean> {
    if (!msgId) return false
    const ok = await this.transport.send(emojiReplyAction(receiverId, msgId, emojiId))
    this.emitSent({ target: receiverId, text: emojiId, via: "emoji", ok })
    return ok
  }

  /** 分片发送的公共实现（引用的空 msgId 回退也走这里）。guard 在每个分片前同步复核。 */
  private async deliverText(text: string, target: string, via: OnSentVia, isPrivate?: boolean, sOpts?: { silent?: boolean; guard?: () => boolean }): Promise<boolean> {
    if (!target) return false
    const chunks = splitMessage(text, this.opts.chunkChars ?? 1200)
    let ok = true
    for (let i = 0; i < chunks.length; i++) {
      if (sOpts?.guard && !this.safeRecheck(sOpts.guard)) {
        log("发送", `回复分片被守卫中止（已发 ${i}/${chunks.length} 片），后续分片不再发送`)
        return false
      }
      const part = chunks.length > 1 ? `(${i + 1}/${chunks.length})\n${chunks[i]}` : chunks[i]!
      ok = (await this.transport.send(sendTextAction(target, part))) && ok
      if (i < chunks.length - 1 && (this.opts.chunkGapMs ?? 400) > 0) await new Promise((r) => setTimeout(r, this.opts.chunkGapMs ?? 400))
    }
    if (!sOpts?.silent) this.emitSent({ target, text, via, isPrivate, ok })
    return ok
  }

  /**
   * 引用回复：缺群锚点（msgId）时——治理模式下直接拒（引用回复不可降级为明文主动消息），
   * 仅旧独立单测保留明文回退。guard 在发送帧前同步复核。
   */
  private async deliverQuote(receiverId: string, msgId: string, text: string, via: OnSentVia, isPrivate?: boolean, sOpts?: { silent?: boolean; guard?: () => boolean }): Promise<boolean> {
    if (!msgId) {
      if (this.policyState().wired) {
        log("发送", "引用回复缺少群锚点（msgId），治理模式下不再降级为明文发送，已拒绝")
        return false
      }
      return this.deliverText(text, receiverId, via, isPrivate, sOpts)
    }
    if (sOpts?.guard && !this.safeRecheck(sOpts.guard)) {
      log("发送", "引用回复被守卫中止，未发送")
      return false
    }
    const ok = await this.transport.send(quoteReplyAction(receiverId, msgId, text))
    if (!sOpts?.silent) this.emitSent({ target: receiverId, text, via, isPrivate, ok })
    return ok
  }

  /**
   * push 的分片投递：每个分片发送前都按当前最新策略重新校验，并经可选 recheck 复核来源；
   * 任一不通过都以明确原因中止后续分片（热撤销/解绑在下一分片生效），绝不笼统记 send_failed。
   */
  private async deliverPush(text: string, recipient: string, actor: string, kind: PushKind, recheck?: PushRecheck): Promise<{ ok: boolean; reason?: string }> {
    const chunks = splitMessage(text, this.opts.chunkChars ?? 1200)
    let ok = true
    for (let i = 0; i < chunks.length; i++) {
      const decision = this.currentPushDecision(actor, kind, recipient)
      if (!decision.ok) {
        log("发送", `主动投递分片被拒：kind=${kind} 收件人=${recipient} 原因=${decision.reason}（已发 ${i}/${chunks.length} 片）`)
        return { ok: false, reason: decision.reason }
      }
      if (recheck && !this.safeRecheck(recheck)) {
        log("发送", `主动投递中止：来源复核未通过（已发 ${i}/${chunks.length} 片），后续分片不再发送`)
        return { ok: false, reason: "source_revoked" }
      }
      const part = chunks.length > 1 ? `(${i + 1}/${chunks.length})\n${chunks[i]}` : chunks[i]!
      ok = (await this.transport.send(sendTextAction(decision.recipient, part))) && ok
      if (!ok) return { ok: false, reason: "send_failed" }
      if (i < chunks.length - 1 && (this.opts.chunkGapMs ?? 400) > 0) await new Promise((r) => setTimeout(r, this.opts.chunkGapMs ?? 400))
    }
    this.emitSent({ target: recipient, text, via: "push", isPrivate: true, ok })
    return { ok: true }
  }

  /** recheck 复核回调：抛错按未通过处理（fail-closed）。 */
  private safeRecheck(recheck: PushRecheck): boolean {
    try {
      return recheck() === true
    } catch (e) {
      log("发送", `来源复核回调异常，按未通过处理: ${String(e)}`)
      return false
    }
  }

  /** 单次 authorizePush 决策；策略未配置（access_policy 缺失/读取失败）一律 fail-closed。 */
  private currentPushDecision(actor: string, kind: PushKind, recipient: string): { ok: true; recipient: string } | { ok: false; reason: string } {
    const { policy } = this.policyState()
    if (!policy) return { ok: false, reason: "policy_not_configured" }
    return authorizePush(policy, actor, kind, recipient)
  }

  private emitSent(notice: SentNotice): void {
    const fn = this.opts.onSent
    if (!fn) return
    try {
      fn(notice)
    } catch (e) {
      // 旁路观察（轨迹）失败绝不影响发送
      log("发送", `onSent 回调失败: ${String(e)}`)
    }
  }
}

/** 非字符串目标（含群 Receiver）的拒绝描述。 */
function describeInvalidTarget(item: unknown): { recipient: string; reason: string } {
  const isGroup = Boolean(item && typeof item === "object" && (item as Receiver).type === "group")
  const recipient = item && typeof item === "object" && typeof (item as Receiver).id === "string"
    ? (item as Receiver).id
    : (() => { try { return JSON.stringify(item) ?? String(item) } catch { return String(item) } })()
  return { recipient, reason: isGroup ? "group_target_rejected" : "invalid_target" }
}

/**
 * 收件入参归一：**仅接受工号字符串**——去空白、去重保序。
 * 非字符串目标（群号数字、显式 group Receiver 等，即便 id 形似白名单工号）一律进 invalid：
 * 群不是 push 的可投递目标（零帧），显式 group Receiver 记 group_target_rejected。
 */
export function pushTargets(recipient: PushTarget | unknown): { targets: string[]; invalid: Array<{ recipient: string; reason: string }> } {
  const list = Array.isArray(recipient) ? recipient : [recipient]
  const targets: string[] = []
  const invalid: Array<{ recipient: string; reason: string }> = []
  for (const item of list) {
    if (typeof item === "string") {
      const id = item.trim()
      if (id && !targets.includes(id)) targets.push(id)
      continue
    }
    if (item === undefined || item === null || item === "") continue
    invalid.push(describeInvalidTarget(item))
  }
  return { targets, invalid }
}

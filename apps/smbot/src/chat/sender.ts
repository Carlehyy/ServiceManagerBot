/**
 * 发送层（对拍 wsbot.send_* 与 sender.BotSender/GatewaySender）：
 * Messenger 负责分片/引用/表情；底层 Transport 可替换：
 * - GatewayTransport：经 WeLinkBot 网关（仅切换后启用）
 * - OutboxTransport：开发期测试替身，只写内存与 logs/smbot-outbox.jsonl，不会进任何群
 */
import { appendFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import type { GatewayClient } from "../gateway/client.js"
import { emojiReplyAction, quoteReplyAction, sendTextAction, type ActionFrame } from "../gateway/protocol.js"
import { log } from "../logger.js"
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
export type OnSentVia = "sendText" | "quoteReply" | "userReply" | "emoji"

/** 每条实际出站的通知：回合内由轨迹记录器归入 outbound.replies，回合外生成 push 行。 */
export interface SentNotice {
  target: string
  text: string
  via: OnSentVia
  isPrivate?: boolean
  ok: boolean
}

export class Messenger {
  constructor(
    readonly transport: Transport,
    private readonly opts: {
      chunkChars?: number
      chunkGapMs?: number
      onGroupReply?: (groupId: string, text: string) => void
      /** 出站旁路（只观察，不影响发送结果；抛错被吞掉）。 */
      onSent?: (notice: SentNotice) => void
    } = {},
  ) {}

  /** 发群/个人：超长按行分片，多片加 (i/n) 前缀。 */
  async sendText(text: string, target: string): Promise<boolean> {
    return this.deliverText(text, target, "sendText")
  }

  async sendTo(text: string, receiver: Receiver): Promise<boolean> {
    return this.sendText(text, receiver?.id ?? "")
  }

  async quoteReply(receiverId: string, msgId: string, text: string): Promise<boolean> {
    return this.deliverQuote(receiverId, msgId, text, "quoteReply")
  }

  /** 群聊引用原消息；私聊直接回复。群回复同时写入只读群上下文。 */
  async userReply(isPrivate: boolean, receiverId: string, msgId: string, text: string): Promise<boolean> {
    const ok = replyMode(isPrivate) === REPLY_QUOTE
      ? await this.deliverQuote(receiverId, msgId, text, "userReply", isPrivate)
      : await this.deliverText(text, receiverId, "userReply", isPrivate)
    if (!isPrivate && receiverId) this.opts.onGroupReply?.(receiverId, text)
    return ok
  }

  async emoji(receiverId: string, msgId: string, emojiId = "\u2060[收到]"): Promise<boolean> {
    if (!msgId) return false
    const ok = await this.transport.send(emojiReplyAction(receiverId, msgId, emojiId))
    this.emitSent({ target: receiverId, text: emojiId, via: "emoji", ok })
    return ok
  }

  /** 分片发送的公共实现（引用的空 msgId 回退也走这里）。 */
  private async deliverText(text: string, target: string, via: OnSentVia, isPrivate?: boolean): Promise<boolean> {
    if (!target) return false
    const chunks = splitMessage(text, this.opts.chunkChars ?? 1200)
    let ok = true
    for (let i = 0; i < chunks.length; i++) {
      const part = chunks.length > 1 ? `(${i + 1}/${chunks.length})\n${chunks[i]}` : chunks[i]!
      ok = (await this.transport.send(sendTextAction(target, part))) && ok
      if (i < chunks.length - 1 && (this.opts.chunkGapMs ?? 400) > 0) await new Promise((r) => setTimeout(r, this.opts.chunkGapMs ?? 400))
    }
    this.emitSent({ target, text, via, isPrivate, ok })
    return ok
  }

  private async deliverQuote(receiverId: string, msgId: string, text: string, via: OnSentVia, isPrivate?: boolean): Promise<boolean> {
    if (!msgId) return this.deliverText(text, receiverId, via, isPrivate)
    const ok = await this.transport.send(quoteReplyAction(receiverId, msgId, text))
    this.emitSent({ target: receiverId, text, via, isPrivate, ok })
    return ok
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

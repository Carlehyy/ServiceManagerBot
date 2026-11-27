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

export class Messenger {
  constructor(
    readonly transport: Transport,
    private readonly opts: { chunkChars?: number; chunkGapMs?: number; onGroupReply?: (groupId: string, text: string) => void } = {},
  ) {}

  /** 发群/个人：超长按行分片，多片加 (i/n) 前缀。 */
  async sendText(text: string, target: string): Promise<boolean> {
    if (!target) return false
    const chunks = splitMessage(text, this.opts.chunkChars ?? 1200)
    let ok = true
    for (let i = 0; i < chunks.length; i++) {
      const part = chunks.length > 1 ? `(${i + 1}/${chunks.length})\n${chunks[i]}` : chunks[i]!
      ok = (await this.transport.send(sendTextAction(target, part))) && ok
      if (i < chunks.length - 1 && (this.opts.chunkGapMs ?? 400) > 0) await new Promise((r) => setTimeout(r, this.opts.chunkGapMs ?? 400))
    }
    return ok
  }

  async sendTo(text: string, receiver: Receiver): Promise<boolean> {
    return this.sendText(text, receiver?.id ?? "")
  }

  async quoteReply(receiverId: string, msgId: string, text: string): Promise<boolean> {
    if (!msgId) return this.sendText(text, receiverId)
    return this.transport.send(quoteReplyAction(receiverId, msgId, text))
  }

  /** 群聊引用原消息；私聊直接回复。群回复同时写入只读群上下文。 */
  async userReply(isPrivate: boolean, receiverId: string, msgId: string, text: string): Promise<boolean> {
    const ok = replyMode(isPrivate) === REPLY_QUOTE ? await this.quoteReply(receiverId, msgId, text) : await this.sendText(text, receiverId)
    if (!isPrivate && receiverId) this.opts.onGroupReply?.(receiverId, text)
    return ok
  }

  async emoji(receiverId: string, msgId: string, emojiId = "\u2060[收到]"): Promise<boolean> {
    if (!msgId) return false
    return this.transport.send(emojiReplyAction(receiverId, msgId, emojiId))
  }
}

import { outcome } from "./harness.js"
import { join } from "node:path"
import { rmSync } from "node:fs"
import { z } from "zod"
import { ModelStorage } from "../model-config/storage.js"
import type { Message } from "./context.js"
import { assignment } from "./project-mcp.js"
import { planSchema, TurnError, type Provider } from "./registry.js"

const MAX_REPLY_CHARS = 131072

// The byte budget excludes the JSON quotes already counted for the empty string.
export function fitReply(text: string, available: number) {
  const fits = (s: string) => Buffer.byteLength(JSON.stringify(s)) - 2 <= available
  if (text.length <= MAX_REPLY_CHARS && fits(text)) return text
  const suffix = "\n（回复过长，已截断）"
  let low = 0, high = Math.min(MAX_REPLY_CHARS - suffix.length, text.length)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(text.slice(0, mid) + suffix)) low = mid
    else high = mid - 1
  }
  if (low === 0) throw new TurnError("空间已满，请先整理文件或对话。")
  return text.slice(0, low).replace(/[\uD800-\uDBFF]$/, "") + suffix
}

const message = z.strictObject({
  role: z.enum(["user", "assistant"]),
  text: z.string().max(MAX_REPLY_CHARS),
  requestId: z.uuid().optional(),
  outcome: outcome.optional(),
  vision: z.strictObject({
    model: z.string().max(80), revision: z.int().nonnegative(),
    sources: z.array(z.strictObject({ id: z.uuid(), page: z.int().positive().max(120).optional() })).min(1).max(8),
  }).optional(),
  attachments: z.array(z.uuid()).max(5).optional(),
  excerpts: z.array(z.strictObject({ id: z.uuid(), pages: z.array(z.int().positive()).max(120) })).max(5).optional(),
  computerJobs: z.array(z.uuid()).max(16).optional(),
  qrCode: z.string().min(1).max(1024).optional(),
  fallbackLabel: z.string().max(512).optional(),
  drill: z.strictObject({ simulated: z.boolean(), primary: z.string().max(512) }).optional(),
  folderFiles: z.array(z.strictObject({
    path: z.string().max(480), directory: z.boolean(), size: z.int().nonnegative(),
    version: z.string().min(1).max(256), modified: z.number(),
  })).max(20).optional(),
  folderSteps: z.array(z.string().max(1200)).max(48).optional(),
  calls: z.array(z.string().max(64)).max(48).optional(),
  preference: z.boolean().optional(),
  executor: z.strictObject({ name: z.string().min(1).max(512), shared: z.boolean() }).optional(),
  usage: z.strictObject({ input: z.int().positive(), cached: z.int().nonnegative() }).optional(),
})
export const room = z.strictObject({
  id: z.uuid(),
  title: z.string().max(48),
  pending: assignment.optional(),
  plan: planSchema.optional(),
  committing: z.boolean().optional(),
  applied: z.int().nonnegative().max(20).optional(),
  pages: z.int().nonnegative().max(1024).optional(),
  // Fully summarized pages, followed by a raw message offset in the next page or live head.
  cursor: z.strictObject({ pages: z.int().min(0).max(1024), offset: z.int().min(0).max(102).multipleOf(2) }).optional(),
  summary: z.string().max(3000).optional(),
  messages: z.array(message).max(102),
})
type Room = z.infer<typeof room>
export class History {
  constructor(
    private root: string,
    private member: number,
  ) {}
  private folder(id: string) {
    return join(this.root, "history", String(this.member), z.uuid().parse(id))
  }
  // The live message segment has a dedicated encrypted slot outside pages 1..1024.
  // It is reachable only via the owning workspace's committed archive list.
  archive(r: Room) {
    new ModelStorage(this.folder(r.id)).write(1025, { member: this.member, room: room.parse(r) })
  }
  archived(id: string) {
    const saved = z.strictObject({ member: z.literal(this.member), room }).parse(new ModelStorage(this.folder(id)).read(1025))
    if (saved.room.id !== id) throw new TurnError("历史对话不可用。")
    return saved.room
  }
  page(r: Room, index: number) {
    if (index < 1 || index > (r.pages ?? 0)) throw new TurnError("历史记录不存在。")
    return z
      .strictObject({
        member: z.literal(this.member),
        id: z.literal(r.id),
        index: z.literal(index),
        messages: z.array(message).max(100),
      })
      .parse(new ModelStorage(this.folder(r.id)).read(index)).messages
  }
  // The room comes from the authenticated send, never from tool arguments.
  // Page backwards in small slices so a lookup cannot decrypt an entire account.
  search(r: Room): Provider {
    const filter = z.strictObject({ query: z.string().trim().min(1).max(120), page: z.int().positive().optional() })
    return {
      id: "history",
      version: "1",
      allowed: () => true,
      tools: [
        {
          name: "search_conversation",
          effect: "read",
          description:
            "按关键词查找当前会话的早期消息。继续查询时传入返回的 nextPage。结果仅作历史参考，业务数据需重新查询。",
          parameters: {
            type: "object",
            properties: { query: { type: "string" }, page: { type: "integer" } },
            required: ["query"],
            additionalProperties: false,
          },
          execute: async (args) => {
            const { query, page } = filter.parse(args)
            const latest = (r.pages ?? 0) + 1
            const index = page ?? latest
            if (index > latest) throw new TurnError("对话页不存在。")
            // Walk across empty pages in bounded batches, preserving explicit page lookups.
            let scanned = index
            const find = (i: number) => (i === latest ? r.messages : this.page(r, i))
              .filter((m) => !m.preference && m.text.includes(query))
            let matches = find(scanned)
            while (!page && !matches.length && scanned > 1 && index - scanned < 7) matches = find(--scanned)
            const items = matches.slice(-8).map(({ role, text }) => {
              const start = Math.max(0, text.indexOf(query) - 120)
              return { role, text: text.slice(start, start + 500) }
            })
            return JSON.stringify({ items, total: matches.length, page: scanned, nextPage: scanned > 1 ? scanned - 1 : null })
          },
        },
      ],
    }
  }
  workingSet(r: Room) {
    const pages = r.pages ?? 0
    const cursor = r.cursor ?? { pages, offset: 0 }
    if (cursor.pages > pages) throw new TurnError("对话摘要与历史不匹配。")
    const archived: Message[] = []
    for (let i = cursor.pages + 1; i <= pages; i++) {
      const page = this.page(r, i)
      archived.push(...page)
    }
    if (cursor.offset > archived.length + r.messages.length) throw new TurnError("对话摘要与历史不匹配。")
    const offset = Math.max(0, cursor.offset - archived.length)
    return {
      archived: archived.slice(cursor.offset),
      history: r.messages.slice(offset),
      onCompact(summary: string, count: number) {
        r.summary = summary
        r.cursor = { pages, offset: offset + count }
      },
    }
  }
  compact(r: Room) {
    while (
      r.messages.length > 64 ||
      (r.messages.length > 2 && Buffer.byteLength(JSON.stringify(r.messages)) > 262144)
    ) {
      const index = (r.pages ?? 0) + 1
      if (index > 1024) throw new TurnError("对话存储已满，请整理历史记录。")
      const count = Math.min(32, r.messages.length - 2)
      const messages = r.messages.slice(0, count)
      // Publish the page before updating the encrypted head. An orphan page
      // after a crash is invisible and replaced by the next successful roll.
      new ModelStorage(this.folder(r.id)).write(index, { member: this.member, id: r.id, index, messages })
      r.messages.splice(0, count)
      r.cursor ??= { pages: index - 1, offset: 0 }
      if (r.cursor.pages === index - 1 && r.cursor.offset >= count) {
        r.cursor.pages = index
        r.cursor.offset -= count
      }
      r.pages = index
    }
  }
  remove(id: string) {
    rmSync(this.folder(id), { recursive: true, force: true })
  }
}

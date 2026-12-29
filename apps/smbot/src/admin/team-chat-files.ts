import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { detectImageMime } from "./feedback-store.js"
import { chatFileBytes, chatFileCount, type ChatAttachment } from "./team-chat-contract.js"

const file = z.strictObject({
  name: z.string().trim().min(1).max(180).regex(/^[^/\\\p{Cc}\p{Cs}]+$/u).refine(name => name !== "." && name !== ".."),
  data: z.string().min(1).max(4 * Math.ceil(chatFileBytes / 3)),
})

// 先校验数量、文件名和输入格式，再解码，避免对畸形或超量数组分配文件缓冲。
export const uploads = z.array(z.unknown()).max(chatFileCount).pipe(z.array(file)).transform((files, ctx) => {
  let total = 0
  const result = []
  for (const { name, data } of files) {
    const bytes = Buffer.from(data, "base64")
    total += bytes.length
    if (!bytes.length || total > chatFileBytes || bytes.toString("base64") !== data) {
      ctx.addIssue({ code: "custom", message: "附件数据无效或超出限制" })
      return z.NEVER
    }
    result.push({ name, bytes, image: !!detectImageMime(bytes) })
  }
  return result
})

export function listAttachments(db: DatabaseSync, ids: number[]) {
  const files = new Map<number, ChatAttachment[]>()
  if (!ids.length) return files
  const rows = db.prepare(`
    SELECT message,id,name,image,length(content) bytes FROM attachments
    WHERE message IN (SELECT value FROM json_each(?)) ORDER BY message,position
  `).all(JSON.stringify(ids))
  for (const row of rows) {
    const key = Number(row.message)
    const group = files.get(key) ?? []
    group.push({ id: String(row.id), name: String(row.name), bytes: Number(row.bytes), image: !!row.image })
    files.set(key, group)
  }
  return files
}

export class ReplayConflict extends Error {}

// 新消息、双方最近会话和原件一起提交。网络重试也必须核对文件名、顺序和文件内容。
type Outgoing = { clientId: string; text: string; task?: string; reply?: number; requireDraft?: boolean; files?: z.infer<typeof uploads> }

export function saveMessage(db: DatabaseSync, me: number, other: number, time: number, body: Outgoing) {
  return saveMessages(db, me, time, [{ ...body, other }])[0]!
}

// 多人私聊也在同一个事务内完成。任一收件人冲突时，整批回滚。
export function saveMessages(db: DatabaseSync, me: number, time: number, batch: (Outgoing & { other: number })[]) {
  db.exec("BEGIN IMMEDIATE")
  try {
    const saved = batch.map(({ other, ...body }) => insertMessage(db, me, other, time, body))
    db.exec("COMMIT")
    return saved
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

function insertMessage(db: DatabaseSync, me: number, other: number, time: number,
  { clientId, text, files = [], task, reply, requireDraft }: Outgoing) {
  // Both forms identify the same confirmation on retries, including after the draft is gone.
  const saved = requireDraft
    ? db.prepare("SELECT id,recipient,text FROM messages WHERE sender=? AND client_id IN (?,?)")
      .get(me, clientId, clientId + "/edited")
    : db.prepare("SELECT id,recipient,text FROM messages WHERE sender=? AND client_id=?").get(me, clientId)
  let id: number
  if (saved) {
    if (saved.recipient !== other || saved.text !== text) throw new ReplayConflict()
    id = Number(saved.id)
    const link = db.prepare("SELECT task,reply FROM message_links WHERE message=?").get(id)
    if ((link?.task ?? undefined) !== task || (link?.reply ?? undefined) !== reply) throw new ReplayConflict()
    const originals = db.prepare("SELECT name,content FROM attachments WHERE message=? ORDER BY position").all(id)
    if (originals.length !== files.length || originals.some((row, i) =>
      row.name !== files[i]!.name || !(row.content instanceof Uint8Array) || !files[i]!.bytes.equals(row.content)))
      throw new ReplayConflict()
  } else {
    // Check under the same write lock as the insert and the draft expiry trigger.
    if (requireDraft) {
      const pending = reply && db.prepare("SELECT draft FROM chat_replies WHERE recipient=? AND sender=? AND last=?")
        .get(me, other, reply)
      if (!pending) throw new ReplayConflict()
      if (text !== pending.draft) clientId += "/edited"
    }
    id = Number(db.prepare("INSERT INTO messages(sender,recipient,client_id,text,time) VALUES(?,?,?,?,?)")
      .run(me, other, clientId, text, time).lastInsertRowid)
    if (task || reply) db.prepare("INSERT INTO message_links(message,task,reply) VALUES(?,?,?)")
      .run(id, task ?? null, reply ?? null)
    if (files.length) {
      const add = db.prepare("INSERT INTO attachments(id,message,position,name,image,content) VALUES(?,?,?,?,?,?)")
      files.forEach((f, i) => add.run(randomUUID(), id, i, f.name, Number(f.image), f.bytes))
    }
  }
  return { id }
}

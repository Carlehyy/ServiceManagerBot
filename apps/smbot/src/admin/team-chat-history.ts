import type { DatabaseSync } from "node:sqlite"
import type { MessagePage } from "./team-chat-contract.js"
import { listAttachments } from "./team-chat-files.js"

export class MissingMember extends Error {}

const pair = "min(sender,recipient)=? AND max(sender,recipient)=?"
const pageSize = 50
type Query = { before?: number; after?: number; around?: number; q?: string; files?: boolean }

export function requireMessage(db: DatabaseSync, me: number, other: number, id: number) {
  if (!db.prepare("SELECT 1 FROM messages WHERE id=? AND " + pair)
    .get(id, Math.min(me, other), Math.max(me, other))) throw new MissingMember()
}

export function messages(db: DatabaseSync, me: number, other: number, query: Query,
  accessible: (ids: string[]) => Set<string>): MessagePage {
  const keys = [Math.min(me, other), Math.max(me, other)]
  const forward = !!query.after
  // Open around a search result, a quoted message or the first unread, with prior context.
  let before = query.before ?? Number.MAX_SAFE_INTEGER
  if (query.around) {
    requireMessage(db, me, other, query.around)
    const end = db.prepare(`SELECT id FROM messages WHERE ${pair} AND id>=? ORDER BY id LIMIT 1 OFFSET 50`)
      .get(...keys, query.around)
    if (end) before = Number(end.id)
  }
  const criteria = ["", []] as [string, string[]]
  if (query.q !== undefined) {
    const files = "EXISTS (SELECT 1 FROM attachments a WHERE a.message=m.id AND instr(lower(a.name), lower(?))>0)"
    criteria[0] = query.files ? " AND " + files : " AND (instr(lower(m.text),lower(?))>0 OR " + files + ")"
    criteria[1] = query.files ? [query.q] : [query.q, query.q]
  }
  const rows = db.prepare(`
    SELECT id,sender,text,time,unread FROM messages m
    WHERE ${pair} AND id ${forward ? ">" : "<"} ? ${criteria[0]}
    ORDER BY id ${forward ? "ASC" : "DESC"} LIMIT ?
  `).all(...keys, query.after ?? before, ...criteria[1], pageSize + 1)
  const page = rows.slice(0, pageSize)
  if (!forward && query.q === undefined) page.reverse()
  const ids = page.map(row => Number(row.id))
  const files = listAttachments(db, ids)
  const links = db.prepare(`SELECT message,task,r.id AS reply,r.sender,
    CASE WHEN r.text<>'' THEN substr(r.text,1,120)
      ELSE coalesce((SELECT name FROM attachments WHERE message=r.id AND position=0),'[任务]') END AS excerpt
    FROM message_links l LEFT JOIN messages r ON r.id=l.reply AND ${pair}
    WHERE l.message IN (SELECT value FROM json_each(?))`).all(...keys, JSON.stringify(ids))
  const byId = new Map(links.map(link => [Number(link.message), link]))
  const tasks = links.flatMap(link => link.task ? [String(link.task)] : [])
  const allowed = tasks.length ? accessible(tasks) : new Set<string>()
  return {
    messages: page.map(row => {
      const id = Number(row.id)
      const link = byId.get(id)
      return {
        id, files: files.get(id), mine: row.sender === me, text: String(row.text), time: Number(row.time),
        ...(row.sender !== me && row.unread ? { unread: true } : {}),
        ...(link?.task ? { task: allowed.has(String(link.task)) ? String(link.task) : null } : {}),
        ...(link?.reply ? { reply: { id: Number(link.reply), mine: link.sender === me, text: String(link.excerpt) } } : {}),
      }
    }),
    more: rows.length > pageSize,
  }
}

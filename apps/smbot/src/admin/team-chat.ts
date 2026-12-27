import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { DEFAULT_USER, isSameOriginRequest, type AuthService, type PlatformAccount } from "./auth.js"
import { listAttachments, ReplayConflict, saveMessage, uploads } from "./team-chat-files.js"
import { detectImageMime } from "./feedback-store.js"
import { chatRoot, messageLimit, type Contact, type Inbox, type MessagePage } from "./team-chat-contract.js"

type Directory = Pick<AuthService, "listPlatformAccounts">
// 两个 HTTP 入口共用同一账号服务。在线只代表最近收到网页心跳，重启后重新判断。
const presence = new WeakMap<Directory, Map<number, number>>()
const pageSize = 50
const viewer = z.string().min(1).max(128)
const peer = viewer
const cursor = z.int().positive()
const inbox = z.strictObject({ viewer, details: z.boolean(), peer: peer.optional() })
const search = z.strictObject({ viewer, q: z.string().max(80).trim().min(1) })
const history = z.strictObject({ viewer, peer, before: cursor.optional(), after: cursor.optional() })
  .refine(v => !(v.before && v.after))
const send = z.strictObject({
  viewer, peer, clientId: z.uuid(), files: uploads.optional(),
  text: z.string().max(messageLimit).trim().refine(v => !/\p{Cc}/u.test(v.replace(/[\r\n\t]/g, ""))),
}).refine(body => !!body.text || !!body.files?.length)
const read = z.strictObject({ viewer, peer, through: cursor })

function open(file: string) {
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    // 只有插入新消息才更新双方的列表。重试命中唯一键时不改变排序和已读状态。
    db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS messages(
        id INTEGER PRIMARY KEY, sender INTEGER NOT NULL, recipient INTEGER NOT NULL,
        client_id TEXT NOT NULL, text TEXT NOT NULL, time INTEGER NOT NULL,
        unread INTEGER NOT NULL DEFAULT 1,
        UNIQUE(sender, client_id), CHECK(sender <> recipient)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS attachments(
        id TEXT PRIMARY KEY, message INTEGER NOT NULL REFERENCES messages(id),
        position INTEGER NOT NULL, name TEXT NOT NULL, image INTEGER NOT NULL,
        content BLOB NOT NULL, UNIQUE(message,position)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS thread ON messages(min(sender,recipient), max(sender,recipient), id);
      CREATE INDEX IF NOT EXISTS unread ON messages(recipient,sender,id) WHERE unread=1;
      CREATE TABLE IF NOT EXISTS recent(
        viewer INTEGER NOT NULL, peer INTEGER NOT NULL, latest INTEGER NOT NULL REFERENCES messages(id),
        PRIMARY KEY(viewer, peer)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS update_recent AFTER INSERT ON messages BEGIN
        INSERT INTO recent VALUES (new.sender,new.recipient,new.id),(new.recipient,new.sender,new.id)
        ON CONFLICT(viewer,peer) DO UPDATE SET latest=excluded.latest;
      END;
    `)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function messages(db: DatabaseSync, me: number, other: number, query: z.infer<typeof history>): MessagePage {
  // 首屏和向上翻页取最近一页；断线后按升序补齐中间每一页。
  const forward = !!query.after
  const rows = db.prepare(`
    SELECT id,sender,text,time FROM messages
    WHERE min(sender,recipient)=? AND max(sender,recipient)=? AND id ${forward ? ">" : "<"} ?
    ORDER BY id ${forward ? "ASC" : "DESC"} LIMIT ?
  `).all(Math.min(me, other), Math.max(me, other), query.after ?? query.before ?? Number.MAX_SAFE_INTEGER, pageSize + 1)
  const page = rows.slice(0, pageSize)
  if (!forward) page.reverse()
  const files = listAttachments(db, page.map(row => Number(row.id)))
  return {
    messages: page.map(row => ({
      id: Number(row.id), files: files.get(Number(row.id)), mine: row.sender === me, text: String(row.text), time: Number(row.time),
    })),
    more: rows.length > pageSize,
  }
}

export function registerTeamChatRoutes(app: FastifyInstance, auth: Directory, file: string, now = Date.now) {
  const seen = presence.get(auth) ?? new Map<number, number>()
  presence.set(auth, seen)
  let database: DatabaseSync | undefined
  const store = () => database ??= open(file)
  app.addHook("onClose", async () => database?.close())

  interface Context {
    me: number
    members: Map<number, PlatformAccount>
    contact: (row: PlatformAccount) => Contact
    find: (username: string) => PlatformAccount | undefined
    peerId: (username: string) => number
  }

  function route<T extends { viewer: string }>(
    path: string, schema: z.ZodType<T>,
    action: (body: T, context: Context) => unknown,
  ) {
    app.post(chatRoot + path, { bodyLimit: path === "/send" ? 12 * 1024 * 1024 : 32 * 1024 }, async (req, reply) => {
      reply.header("cache-control", "no-store")
      const user = req.authUser
      if (!user || user.role !== "user" || user.mustChangePassword || !isSameOriginRequest(req))
        return reply.code(403).send({ error: "请使用普通成员账号登录" })
      const parsed = schema.safeParse(req.body)
      if (!parsed.success) return reply.code(400).send({ error: "请检查输入内容" })
      const body = parsed.data
      try {
        const accounts = auth.listPlatformAccounts(user.id)
          .filter(a => a.enabled && a.role === "user" && a.username !== DEFAULT_USER)
        const members = new Map(accounts.map(a => [a.id, a]))
        const me = members.get(user.id)
        // 另一标签页换号后，旧页面不能以新身份收发消息。
        if (!me || me.mustChangePassword || me.username !== user.username || body.viewer !== user.username)
          return reply.code(403).send({ error: "账号已变更，请刷新页面" })
        members.delete(user.id)
        const find = (username: string) => {
          const matches = accounts.filter(a => a.username === username)
          return matches.length === 1 && matches[0]!.id !== me.id ? matches[0] : undefined
        }
        const peerId = (username: string) => {
          const other = find(username)
          if (!other) throw new MissingMember()
          return other.id
        }
        const time = now()
        const contact = (a: PlatformAccount): Contact => ({
          username: a.username, name: a.name?.trim() || a.username, avatarRef: a.avatarRef,
          online: !a.mustChangePassword && (seen.get(a.id) ?? -Infinity) > time - 60_000,
        })
        return action(body, { me: me.id, members, contact, find, peerId })
      } catch (error) {
        if (error instanceof MissingMember) return reply.code(404).send({ error: "该成员已不可用" })
        if (error instanceof ReplayConflict) return reply.code(409).send({ error: "该消息已提交，请刷新页面" })
        return reply.code(503).send({ error: "私聊暂时不可用，请稍后重试" })
      }
    })
  }

  route("/search", search, ({ q }, { members, contact }) => {
    const term = q.toLowerCase()
    const matches = [...members.values()].filter(a =>
      a.username.toLowerCase().includes(term) || a.name?.toLowerCase().includes(term))
    matches.sort((a, b) => Number(b.username.toLowerCase() === term) - Number(a.username.toLowerCase() === term))
    return { members: matches.slice(0, 30).map(contact), more: matches.length > 30 }
  })

  route("/inbox", inbox, ({ details, peer }, { me, members, contact, find }): Inbox => {
    seen.set(me, now())
    const db = store()
    const counts = new Map<number, number>()
    for (const row of db.prepare("SELECT sender, count(*) n FROM messages WHERE recipient=? AND unread=1 GROUP BY sender").all(me)) {
      if (members.has(Number(row.sender))) counts.set(Number(row.sender), Number(row.n))
    }
    const unread = [...counts.values()].reduce((n, v) => n + v, 0)
    if (!details) return { unread }
    const recent = db.prepare(`
      SELECT peer, latest, time,
        CASE WHEN text<>'' THEN substr(text,1,80)
          ELSE (SELECT CASE WHEN image THEN '[图片]' ELSE '[文件] ' || name END
                FROM attachments WHERE message=latest AND position=0) END preview
      FROM recent
      JOIN messages ON messages.id=recent.latest WHERE viewer=? ORDER BY latest DESC
    `).all(me).flatMap(row => {
      const member = members.get(Number(row.peer))
      return member ? [{
        ...contact(member), latest: Number(row.latest), preview: String(row.preview),
        time: Number(row.time), unread: counts.get(member.id) ?? 0,
      }] : []
    })
    const other = peer && find(peer)
    return { unread, recent, contact: other ? contact(other) : undefined }
  })

  route("/messages", history, (body, { me, peerId }) => messages(store(), me, peerId(body.peer), body))
  route("/send", send, (body, { me, peerId }) => saveMessage(store(), me, peerId(body.peer), now(), body))

  app.get(chatRoot + "/files/:id", async (req, reply) => {
    reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "same-origin").header("content-security-policy", "default-src 'none'; sandbox")
    const user = req.authUser
    if (!user || user.role !== "user" || user.mustChangePassword || !isSameOriginRequest(req))
      return reply.code(403).send({ error: "请使用普通成员账号登录" })
    const { id } = req.params as { id: string }
    const missing = () => reply.code(404).send({ error: "附件不可用" })
    if (!z.uuid().safeParse(id).success) return missing()
    try {
      const accounts = auth.listPlatformAccounts().filter(a => a.enabled && a.role === "user" && a.username !== DEFAULT_USER)
      if (!accounts.some(a => a.id === user.id && a.username === user.username && !a.mustChangePassword))
        return reply.code(403).send({ error: "账号不可用" })
      const row = store().prepare(`
        SELECT sender,recipient,name,content FROM attachments a JOIN messages m ON m.id=a.message
        WHERE a.id=? AND (sender=? OR recipient=?)
      `).get(id, user.id, user.id)
      if (!row || !(row.content instanceof Uint8Array) ||
          !accounts.some(a => a.id === (row.sender === user.id ? row.recipient : row.sender))) return missing()
      const content = Buffer.from(row.content)
      const image = detectImageMime(content)
      const download = !image || (req.query as { download?: string }).download === "1"
      const name = encodeURIComponent(String(row.name)).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16))
      return reply.type(download ? "application/octet-stream" : image!)
        .header("content-disposition", (download ? "attachment" : "inline") + "; filename*=UTF-8''" + name)
        .send(content)
    } catch {
      return reply.code(503).send({ error: "暂时无法读取附件" })
    }
  })

  route("/read", read, ({ peer, through }, { me, peerId }) => {
    const other = peerId(peer)
    // 只确认已显示到的消息，不能用别人的游标清掉这段会话中新到的消息。
    store().prepare(`
      UPDATE messages SET unread=0 WHERE recipient=? AND sender=? AND unread=1 AND id<=?
      AND EXISTS (SELECT 1 FROM messages WHERE id=? AND ((recipient=? AND sender=?) OR (sender=? AND recipient=?)))
    `).run(me, other, through, through, me, other, me, other)
    return { ok: true }
  })
}

class MissingMember extends Error {}

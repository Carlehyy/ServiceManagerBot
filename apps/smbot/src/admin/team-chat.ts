import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { messages, MissingMember, requireMessage } from "./team-chat-history.js"
import type { Projects } from "./projects.js"
import { ProjectError } from "./project-state.js"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { z } from "zod"
import { DEFAULT_USER, isSameOriginRequest, type AuthService, type PlatformAccount } from "./auth.js"
import { ReplayConflict, saveMessage, uploads } from "./team-chat-files.js"
import { detectImageMime } from "./feedback-store.js"
import { chatRoot, messageLimit, type Contact, type Inbox } from "./team-chat-contract.js"

type Directory = Pick<AuthService, "listPlatformAccounts">
// 两个 HTTP 入口共用同一账号服务。在线只代表最近收到网页心跳，重启后重新判断。
const presence = new WeakMap<Directory, Map<number, number>>()
const viewer = z.string().min(1).max(128)
const peer = viewer
const cursor = z.int().positive()
const inbox = z.strictObject({ viewer, details: z.boolean(), peer: peer.optional() })
const search = z.strictObject({ viewer, q: z.string().max(80).trim().min(1) })
const history = z.strictObject({ viewer, peer, before: cursor.optional(), after: cursor.optional(), around: cursor.optional() })
  .refine(v => [v.before, v.after, v.around].filter(Boolean).length <= 1)
const findMessages = z.strictObject({ viewer, peer, q: z.string().trim().max(100), files: z.boolean(), before: cursor.optional() })
  .refine(v => v.files || !!v.q)
export const chatText = z.string().max(messageLimit).trim().refine(v => !/\p{Cc}/u.test(v.replace(/[\r\n\t]/g, "")))
const send = z.strictObject({
  viewer, peer, clientId: z.uuid(), task: z.uuid().optional(), reply: cursor.optional(), files: uploads.optional(),
  text: chatText,
}).refine(body => !!body.text || !!body.task || !!body.files?.length)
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
      CREATE TABLE IF NOT EXISTS chat_digests(
        recipient INTEGER NOT NULL, sender INTEGER NOT NULL, first INTEGER NOT NULL,
        last INTEGER NOT NULL, count INTEGER NOT NULL, summary TEXT NOT NULL,
        PRIMARY KEY(recipient, sender, last)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS chat_replies(
        recipient INTEGER NOT NULL, sender INTEGER NOT NULL, last INTEGER NOT NULL,
        draft TEXT NOT NULL, PRIMARY KEY(recipient, sender)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS chat_reply_attempts(
        recipient INTEGER NOT NULL, sender INTEGER NOT NULL, last INTEGER NOT NULL,
        batch TEXT NOT NULL CHECK(json_valid(batch)), model TEXT NOT NULL, revision INTEGER NOT NULL,
        attempts INTEGER NOT NULL CHECK(attempts BETWEEN 1 AND 3), reason TEXT NOT NULL, due INTEGER,
        PRIMARY KEY(recipient, sender)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS retry_due ON chat_reply_attempts(due) WHERE due IS NOT NULL;
      CREATE TRIGGER IF NOT EXISTS cancel_chat_retry AFTER INSERT ON messages BEGIN
        DELETE FROM chat_reply_attempts WHERE (recipient=new.recipient AND sender=new.sender)
          OR (recipient=new.sender AND sender=new.recipient);
      END;
      DROP TRIGGER IF EXISTS clear_chat_failure;
      CREATE TRIGGER IF NOT EXISTS expire_chat_reply AFTER INSERT ON messages BEGIN
        DELETE FROM chat_replies WHERE (recipient=new.recipient AND sender=new.sender)
          OR (recipient=new.sender AND sender=new.recipient);
      END;
      CREATE TRIGGER IF NOT EXISTS discard_chat_digest AFTER UPDATE OF unread ON messages
      WHEN new.unread=0 BEGIN
        DELETE FROM chat_digests WHERE recipient=new.recipient AND sender=new.sender
          AND new.id BETWEEN first AND last AND NOT EXISTS (
            SELECT 1 FROM messages WHERE recipient=new.recipient AND sender=new.sender
              AND unread=1 AND id BETWEEN chat_digests.first AND chat_digests.last
          );
      END;
      CREATE TABLE IF NOT EXISTS attachments(
        id TEXT PRIMARY KEY, message INTEGER NOT NULL REFERENCES messages(id),
        position INTEGER NOT NULL, name TEXT NOT NULL, image INTEGER NOT NULL,
        content BLOB NOT NULL, UNIQUE(message,position)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS thread ON messages(min(sender,recipient), max(sender,recipient), id);
      CREATE INDEX IF NOT EXISTS unread ON messages(recipient,sender,id) WHERE unread=1;
      CREATE TABLE IF NOT EXISTS message_links(
        message INTEGER PRIMARY KEY REFERENCES messages(id), task TEXT, reply INTEGER REFERENCES messages(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pins(
        viewer INTEGER NOT NULL, peer INTEGER NOT NULL, PRIMARY KEY(viewer, peer)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS recent(
        viewer INTEGER NOT NULL, peer INTEGER NOT NULL, latest INTEGER NOT NULL REFERENCES messages(id),
        PRIMARY KEY(viewer, peer)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS update_recent AFTER INSERT ON messages BEGIN
        INSERT INTO recent VALUES (new.sender,new.recipient,new.id),(new.recipient,new.sender,new.id)
        ON CONFLICT(viewer,peer) DO UPDATE SET latest=excluded.latest;
      END;
    `)
    // Old attempts are generation zero. Opening a conversation clears only the unread digest.
    const columns = db.prepare("PRAGMA table_info(chat_reply_attempts)").all().map(row => row.name)
    if (!columns.includes("generation")) db.exec("ALTER TABLE chat_reply_attempts ADD COLUMN generation INTEGER NOT NULL DEFAULT 0")
    if (!columns.includes("http_status")) db.exec("ALTER TABLE chat_reply_attempts ADD COLUMN http_status INTEGER")
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function chatMembers(auth: Directory, viewer?: number) {
  return auth.listPlatformAccounts(viewer).filter(a => a.enabled && a.role === "user" && a.username !== DEFAULT_USER)
}

export function teamChatStore(app: FastifyInstance, file: string) {
  let database: DatabaseSync | undefined
  const store = () => database ??= open(file)
  app.addHook("onClose", async () => database?.close())
  return store
}

export function registerTeamChatRoutes(app: FastifyInstance, auth: Directory, file: string, now = Date.now, projectFor?: (id: number) => Projects) {
  const seen = presence.get(auth) ?? new Map<number, number>()
  presence.set(auth, seen)
  const store = teamChatStore(app, file)

  interface Context {
    me: number
    members: Map<number, PlatformAccount>
    contact: (row: PlatformAccount) => Contact
    find: (username: string) => PlatformAccount | undefined
    peerId: (username: string) => number
  }

  function route<T extends { viewer: string }>(
    path: string, schema: z.ZodType<T>,
    action: (body: T, context: Context, req: FastifyRequest) => unknown,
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
        const accounts = chatMembers(auth, user.id)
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
        return action(body, { me: me.id, members, contact, find, peerId }, req)
      } catch (error) {
        if (error instanceof ProjectError) return reply.code(error.status).send({ error: error.message })
        if (error instanceof MissingMember) return reply.code(404).send({ error: "成员或内容已不可用" })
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

  route("/directory", z.strictObject({ viewer, offset: z.int().min(0).optional() }), ({ offset = 0 }, { members, contact }) => {
    const all = [...members.values()].sort((a,b) => (a.name || a.username).localeCompare(b.name || b.username, "zh-CN")
      || a.username.localeCompare(b.username))
    return { members: all.slice(offset, offset + 50).map(contact), more: all.length > offset + 50 }
  })

  route("/pin", z.strictObject({ viewer, peer, pinned: z.boolean() }), ({ peer, pinned }, { me, peerId }) => {
    const other = peerId(peer)
    const db = store()
    if (pinned) db.prepare("INSERT OR IGNORE INTO pins SELECT viewer,peer FROM recent WHERE viewer=? AND peer=?").run(me, other)
    else db.prepare("DELETE FROM pins WHERE viewer=? AND peer=?").run(me, other)
    return { ok: true }
  })

  route("/inbox", inbox, ({ details, peer }, { me, members, contact, find }): Inbox => {
    seen.set(me, now())
    const db = store()
    const counts = new Map<number, number>()
    const first = new Map<number, number>()
    for (const row of db.prepare("SELECT sender, count(*) n, min(id) first FROM messages WHERE recipient=? AND unread=1 GROUP BY sender").all(me)) {
      if (details) first.set(Number(row.sender), Number(row.first))
      if (members.has(Number(row.sender))) counts.set(Number(row.sender), Number(row.n))
    }
    const unread = [...counts.values()].reduce((n, v) => n + v, 0)
    if (!details) return { unread }
    const recent = db.prepare(`
      SELECT peer, latest, time, EXISTS(SELECT 1 FROM pins p WHERE p.viewer=recent.viewer AND p.peer=recent.peer) pinned,
        CASE WHEN text<>'' THEN substr(text,1,80)
          WHEN EXISTS(SELECT 1 FROM message_links WHERE message=latest AND task IS NOT NULL) THEN '[任务]'
          ELSE (SELECT CASE WHEN image THEN '[图片]' ELSE '[文件] ' || name END
                FROM attachments WHERE message=latest AND position=0) END preview
      FROM recent
      JOIN messages ON messages.id=recent.latest WHERE viewer=? ORDER BY pinned DESC,latest DESC
    `).all(me).flatMap(row => {
      const member = members.get(Number(row.peer))
      return member ? [{
        ...contact(member), latest: Number(row.latest), preview: String(row.preview),
        pinned: !!row.pinned, firstUnread: first.get(member.id),
        time: Number(row.time), unread: counts.get(member.id) ?? 0,
      }] : []
    })
    const other = peer && find(peer)
    return { unread, recent, contact: other ? contact(other) : undefined }
  })

  function page(body: z.infer<typeof history> | z.infer<typeof findMessages>, { me, peerId }: Context) {
    const other = peerId(body.peer)
    return messages(store(), me, other, body, ids => projectFor?.(me).sharedTasks(other, ids) ?? new Set())
  }
  route("/messages", history, page)
  route("/find", findMessages, page)
  route("/send", send, (body, { me, peerId }) => {
    const other = peerId(body.peer)
    if (body.reply) requireMessage(store(), me, other, body.reply)
    if (body.task && !projectFor?.(me).sharedTasks(other, [body.task]).has(body.task)) throw new MissingMember()
    return saveMessage(store(), me, other, now(), body)
  })

  route("/save-file", z.strictObject({
    viewer, peer, project: z.uuid(), file: z.uuid(), task: z.union([z.literal(""), z.uuid()]),
  }), (body, { me, peerId }, req) => {
    const other = peerId(body.peer)
    const row = store().prepare(`SELECT name,content FROM attachments a JOIN messages m ON m.id=a.message
      WHERE a.id=? AND min(sender,recipient)=? AND max(sender,recipient)=?`)
      .get(body.file, Math.min(me, other), Math.max(me, other))
    if (!projectFor || !row || !(row.content instanceof Uint8Array)) throw new MissingMember()
    const projects = projectFor(me)
    projects.identify(req)
    return projects.changeFile(body.project, {
      action: "upload", name: row.name, task: body.task, data: Buffer.from(row.content).toString("base64"),
    })
  })

  route("/seen", z.strictObject({ viewer, peer, ids: z.array(cursor).min(1).max(100) }), ({ peer, ids }, { me, peerId }) => {
    store().prepare(`UPDATE messages SET unread=0 WHERE recipient=? AND sender=? AND unread=1
      AND id IN (SELECT value FROM json_each(?))`).run(me, peerId(peer), JSON.stringify(ids))
    return { ok: true }
  })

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
      const accounts = chatMembers(auth)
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

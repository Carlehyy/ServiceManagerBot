import { isDeepStrictEqual } from "node:util"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { z } from "zod"
import { logNoteFailure, noteException, noteMember, NoteDataError, registerNoteDiagnostics } from "./note-diagnostics.js"
import { noteKinds, type TemplateId, type ShapePreview, type NoteOperation } from "./note-contract.js"
import {
  postDocPlainText,
  sanitizePostDoc,
  postDocMediaRefs,
  postDocHasPendingUploads,
  isSafePostHref,
} from "./post-doc.js"

const templateId = z.custom<TemplateId>((v) => typeof v === "string" && Object.hasOwn(noteKinds, v))
const query = z.strictObject({
  archived: z.enum(["true", "false"]).default("false"),
  q: z.string().max(120).trim().default(""),
  kind: z.enum(["all", "doc", "board"]).default("all"),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
})
const input = z.strictObject({
  username: z.string(),
  template: templateId,
  title: z
    .string()
    .max(120)
    .regex(/^[^\p{Cc}]*$/u)
    .trim(),
  revision: z.int().nonnegative(),
  content: z.unknown(),
})
const target = z.strictObject({ username: z.string(), revision: z.int().positive() })
const metadata = target.extend({
  title: input.shape.title.min(1),
  description: z
    .string()
    .max(300)
    .refine((value) => !/\p{Cc}/u.test(value.replace(/[\n\r\t]/g, "")))
    .trim(),
  archived: z.boolean(),
})
const position = z.number().min(-1e7).max(1e7)
const point = z.tuple([position, position])
const color = z.string().regex(/^(?:transparent|#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8}))$/i)
const elementId = z.string().min(1).max(150)
const element = z
  .looseObject({
    id: elementId,
    type: z.enum(["rectangle", "ellipse", "diamond", "line", "arrow", "text", "freedraw", "frame"]),
    x: position,
    y: position,
    width: position,
    height: position,
    angle: z.number(),
    strokeColor: color,
    backgroundColor: color,
    points: z.array(point).max(30000).optional(),
    text: z.string().max(100000).optional(),
    originalText: z.string().max(100000).optional(),
    link: z.string().refine(isSafePostHref).nullish(),
    isDeleted: z.literal(false),
    groupIds: z.array(elementId).max(100),
    boundElements: z.array(z.object({ id: elementId, type: z.enum(["arrow", "text"]) })).nullish(),
    version: z.int().positive(),
    containerId: elementId.nullish(),
    frameId: elementId.nullish(),
    fontFamily: z.int().nonnegative().optional(),
    lineHeight: z.number().positive().optional(),
    pressures: z.array(z.number()).max(30000).optional(),
    customData: z.never().optional(),
  })
  .refine((e) => {
    if (e.type === "text")
      return typeof e.text === "string" && typeof e.fontSize === "number" && e.fontSize > 0 && e.fontSize < 10000
    if (["line", "freedraw", "arrow"].includes(e.type)) return !!e.points?.length
    return true
  })
const board = z.array(element).max(3000)

function normalize(template: TemplateId, raw: unknown) {
  if (noteKinds[template] === "doc") {
    const content = sanitizePostDoc(raw, "note")
    if (!isDeepStrictEqual(raw, content) || postDocMediaRefs(content).length || postDocHasPendingUploads(content))
      return
    return { content, text: postDocPlainText(content), preview: [] }
  }
  const parsed = board.safeParse(raw)
  if (!parsed.success) return
  const content = parsed.data
  if (new Set(content.map((e) => e.id)).size !== content.length) return
  const text = content
    .filter((e) => e.type === "text")
    .map((e) => e.originalText || e.text)
    .join(" ")
  const preview = content.slice(0, 80).map(
    ({ type, x, y, width, height, angle, backgroundColor, strokeColor, points }): ShapePreview => ({
      type,
      x,
      y,
      width,
      height,
      angle,
      backgroundColor,
      strokeColor,
      points: points?.filter((_, i) => i % Math.ceil(points.length / 16) === 0 || i === points.length - 1),
    }),
  )
  return { content, text, preview }
}

function openNotes(file: string) {
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS notes (
      owner INTEGER NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, updated INTEGER NOT NULL,
      title TEXT NOT NULL, template TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
      plain TEXT NOT NULL, preview TEXT NOT NULL, PRIMARY KEY (owner,id)
    );
    CREATE INDEX IF NOT EXISTS notes_recent ON notes(owner, updated DESC, id);`)
    const columns = new Set(
      db
        .prepare("PRAGMA table_info(notes)")
        .all()
        .map((c) => c.name),
    )
    if (!columns.has("description")) db.exec("ALTER TABLE notes ADD COLUMN description TEXT NOT NULL DEFAULT ''")
    if (!columns.has("archived"))
      db.exec("ALTER TABLE notes ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1))")
    // 只有上一次写入也是正文保存时，才允许相同的 PUT 作为重试成功。
    if (!columns.has("content_write")) db.exec("ALTER TABLE notes ADD COLUMN content_write INTEGER NOT NULL DEFAULT 1")
    // 删除时只保留归属和 UUID，避免延迟到达的首次保存重新创建笔记。
    db.exec(`CREATE TABLE IF NOT EXISTS deleted_notes (
      owner INTEGER NOT NULL, id TEXT NOT NULL, PRIMARY KEY (owner,id)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS notes_record_delete AFTER DELETE ON notes BEGIN
      INSERT INTO deleted_notes(owner,id) VALUES(OLD.owner,OLD.id);
    END;
    COMMIT;`)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

const missing = { ok: false, error: "笔记不存在或无法访问" }
const conflict = { ok: false, error: "这篇笔记已在其他窗口修改", code: "revision_conflict" }

function storedTemplate(value: unknown, row?: number) {
  const parsed = templateId.safeParse(value)
  if (!parsed.success) throw new NoteDataError("invalid_template", row)
  return parsed.data
}

function storedJson(value: unknown, row?: number) {
  try {
    const parsed = JSON.parse(String(value))
    if (row !== undefined && !Array.isArray(parsed)) throw new NoteDataError("invalid_preview", row)
    return parsed
  } catch {
    throw new NoteDataError(row === undefined ? "invalid_content_json" : "invalid_preview", row)
  }
}

export function registerNoteRoutes(app: FastifyInstance, file: string) {
  registerNoteDiagnostics(app)
  let db: DatabaseSync | undefined
  app.addHook("onClose", async () => db?.close())
  function route(
    operation: NoteOperation,
    method: "GET" | "PUT" | "PATCH" | "DELETE",
    path: string,
    run: (db: DatabaseSync, owner: number, id: string, req: FastifyRequest) => [number, object],
  ) {
    app.route({
      method,
      url: "/api/notes" + path,
      onResponse: logNoteFailure(operation),
      bodyLimit: 4 * 1024 * 1024,
      async handler(req, reply) {
        reply.header("cache-control", "no-store")
        const user = noteMember(req)
        if (!user) return reply.code(403).send({ ok: false, error: "请使用普通成员账号登录" })
        const { id = "" } = req.params as { id?: string }
        if (path && !z.uuid().safeParse(id).success) return reply.code(404).send(missing)
        try {
          const [status, response] = run((db ??= openNotes(file)), user.id, id, req)
          return reply.code(status).send(response)
        } catch (error) {
          noteException(req, db ? "operation" : "database_init", error)
          return reply.code(503).send({ ok: false, error: "笔记暂时不可用，请稍后重试" })
        }
      },
    })
  }

  route("catalog", "GET", "", (db, owner, _, req) => {
    const result = query.safeParse(req.query)
    if (!result.success) return [400, { error: "搜索条件无效" }]
    const { q, kind, offset, archived } = result.data
    const rows = db
      .prepare(
        `SELECT id, title, description, revision, template, updated, preview,
      substr(plain,max(1,instr(lower(plain),lower(?))-25),120) AS excerpt
      FROM notes WHERE owner=? AND archived=? AND (?='all' OR kind=?)
      AND (instr(lower(title),lower(?)) OR instr(lower(description),lower(?)) OR instr(lower(plain),lower(?)))
      ORDER BY updated DESC,id LIMIT 31 OFFSET ?`,
      )
      .all(q, owner, Number(archived === "true"), kind, kind, q, q, q, offset)
    return [
      200,
      {
        more: rows.length > 30,
        notes: rows.slice(0, 30).map((row, index) => ({
          ...row,
          template: storedTemplate(row.template, offset + index),
          preview: storedJson(row.preview, offset + index),
        })),
      },
    ]
  })

  route("detail", "GET", "/:id", (db, owner, id) => {
    const row = db
      .prepare("SELECT id, title, template, content, revision, archived FROM notes WHERE owner=? AND id=?")
      .get(owner, id)
    if (!row) return [404, missing]
    const template = storedTemplate(row.template)
    const normalized = normalize(template, storedJson(row.content))
    if (!normalized) throw new NoteDataError("invalid_content")
    return [200, { ...row, archived: Boolean(row.archived), content: normalized.content }]
  })

  function mutationResult(db: DatabaseSync, owner: number, id: string, changes: number | bigint): [number, object] {
    if (changes) return [200, { ok: true }]
    return db.prepare("SELECT 1 FROM notes WHERE owner=? AND id=?").get(owner, id) ? [409, conflict] : [404, missing]
  }

  route("metadata", "PATCH", "/:id", (db, owner, id, req) => {
    const parsed = metadata.safeParse(req.body)
    if (!parsed.success) return [400, { error: "请检查标题、简介和归档状态" }]
    const { username, revision, title, description, archived } = parsed.data
    if (username !== req.authUser?.username) return [403, { error: "登录账号已切换，请重新登录" }]
    const result = db
      .prepare(
        `UPDATE notes SET title=?, description=?, archived=?, updated=?, revision=revision+1, content_write=0
      WHERE owner=? AND id=? AND revision=?`,
      )
      .run(title, description, Number(archived), Date.now(), owner, id, revision)
    return mutationResult(db, owner, id, result.changes)
  })

  route("delete", "DELETE", "/:id", (db, owner, id, req) => {
    const parsed = target.safeParse(req.body)
    if (!parsed.success) return [400, { error: "删除请求无效" }]
    if (parsed.data.username !== req.authUser?.username) return [403, { error: "登录账号已切换，请重新登录" }]
    const result = db
      .prepare("DELETE FROM notes WHERE owner=? AND id=? AND revision=?")
      .run(owner, id, parsed.data.revision)
    return mutationResult(db, owner, id, result.changes)
  })

  // 每篇笔记的 UUID 在客户端首次输入前生成。丢失响应后重发相同版本，不重复新增或推进版本。
  route("save", "PUT", "/:id", (db, owner, id, req) => {
    const parsed = input.safeParse(req.body)
    if (!parsed.success) return [400, { error: "请检查标题和笔记格式" }]
    const { username, title, template, revision } = parsed.data
    if (username !== req.authUser?.username) return [403, { error: "登录账号已切换，请重新登录" }]
    let data
    try {
      data = normalize(template, parsed.data.content)
    } catch {
      data = undefined
    }
    if (!data) return [400, { error: "笔记格式或大小不支持，请检查正文或画布" }]
    const content = JSON.stringify(data.content)
    const preview = JSON.stringify(data.preview)
    const firstLine = data.text.trim().split(/[\r\n]/, 1)[0] ?? ""
    const name =
      title ||
      Array.from(firstLine.replace(/\p{Cc}/gu, " "))
        .slice(0, 60)
        .join("") ||
      "未命名笔记"
    const now = Date.now()
    const updated =
      revision === 0
        ? db
            .prepare(
              `INSERT INTO notes(owner,id,revision,updated,title,template,kind,content,plain,preview)
          SELECT ?,?,1,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM deleted_notes WHERE owner=? AND id=?)
          ON CONFLICT(owner,id) DO NOTHING`,
            )
            .run(owner, id, now, name, template, noteKinds[template], content, data.text, preview, owner, id)
        : db
            .prepare(
              `UPDATE notes SET revision=revision+1, content_write=1, updated=?, title=?, content=?, plain=?, preview=?
          WHERE owner=? AND id=? AND revision=? AND template=? AND archived=0`,
            )
            .run(now, name, content, data.text, preview, owner, id, revision, template)
    if (!updated.changes) {
      const row = db
        .prepare("SELECT revision,title,template,content,archived,content_write FROM notes WHERE owner=? AND id=?")
        .get(owner, id)
      if (!row) return [404, missing]
      if (
        row.archived ||
        !row.content_write ||
        row.revision !== revision + 1 ||
        row.title !== name ||
        row.template !== template ||
        row.content !== content
      )
        return [409, conflict]
    }
    return [200, { id, title: name, revision: revision + 1 }]
  })
}

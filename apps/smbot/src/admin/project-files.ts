import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { checkPhase, conflict, event, invalid, missing, parse, revision, visibleSQL } from "./project-state.js"

const scope = z.union([z.literal(""), z.uuid()])
const reference = { id: z.uuid(), version: revision }
const command = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("upload"),
    task: scope,
    name: z
      .string()
      .trim()
      .min(1)
      .max(180)
      .regex(/^[^/\\\p{Cc}]+$/u),
    data: z.string().max(11200000).optional(),
    url: z
      .url({ protocol: /^https?$/ })
      .max(2048)
      .optional(),
    previous: z.strictObject(reference).optional(),
    event: revision.optional(),
  }),
  z.strictObject({ action: z.enum(["link", "remove", "adopt"]), task: scope, ...reference, event: revision.optional() }),
])
export function visible(db: DatabaseSync, id: string, user: number) {
  const row = db.prepare("SELECT owner FROM projects WHERE id=? AND (" + visibleSQL + ")").get(id, user, user)
  if (!row) missing()
  return row.owner === user
}
export function listFiles(db: DatabaseSync, id: string, user: number) {
  visible(db, id, user)
  return db
    .prepare(
      `SELECT l.task,l.event,l.adopted,f.scope,f.id,f.version,f.name,length(f.body) bytes,
    f.author,f.at,f.url FROM project_links l JOIN project_files f USING(id,version,project)
    WHERE l.project=? ORDER BY f.at DESC`,
    )
    .all(id)
    .map((f) => ({ ...f, adopted: !!f.adopted }))
}
export function getFile(db: DatabaseSync, id: string, user: number, query: unknown) {
  visible(db, id, user)
  const q = parse(
    z.strictObject({
      id: z.uuid(),
      version: z.coerce.number().int().positive(),
      task: scope,
      mode: z.enum(["preview", "download"]),
    }),
    query,
  )
  const f = db
    .prepare(
      `SELECT f.name,f.body FROM project_links l JOIN project_files f USING(id,version,project)
    WHERE l.project=? AND l.id=? AND l.version=? AND l.task=?`,
    )
    .get(id, q.id, q.version, q.task)
  if (!f || !(f.body instanceof Uint8Array)) missing()
  event(db, id, q.task || null, user, "页面", q.mode === "preview" ? "预览资料" : "下载资料", f.name + " · v" + q.version)
  return { data: Buffer.from(f.body).toString("base64") }
}
export function changeFile(db: DatabaseSync, id: string, user: number, author: string, body: unknown) {
  const owner = visible(db, id, user)
  const q = parse(command, body)
  const task = q.task
    ? db.prepare("SELECT CASE WHEN isGroup=0 THEN assignee END AS assignee FROM tasks WHERE project=? AND id=? AND cancelled=0 AND eventArchived=0").get(id, q.task)
    : null
  if ((q.task && !task) || (!owner && task?.assignee !== user)) missing()
  checkPhase(db, id)
  if (
    q.event &&
    !db
      .prepare(
        "SELECT 1 FROM project_events WHERE project=? AND task=? AND id=? AND actor=? AND action NOT IN ('预览资料','下载资料')",
      )
      .get(id, q.task, q.event, String(user))
  )
    missing()
  const link = db.prepare("INSERT INTO project_links(project,task,id,version,event) VALUES (?,?,?,?,?)")
  const record = (action: string, name: string, version: number) =>
    event(db, id, q.task || null, user, "页面", action, name + " · v" + version)
  if (q.action === "upload") {
    if (!!q.url === !!q.data) invalid("请选择一个文件或链接")
    const content = Buffer.from(q.data ?? "", "base64")
    if (q.url) {
      const url = new URL(q.url)
      if (url.username || url.password) invalid("请使用不带登录信息的链接")
    }
    if (content.length > 8 * 1024 * 1024 || content.toString("base64") !== (q.data ?? ""))
      invalid("请上传不超过 8 MB 的有效文件")
    const file = q.previous?.id ?? randomUUID()
    if (q.previous) {
      const item = db
        .prepare(
          `SELECT f.version,f.scope FROM project_files f WHERE f.id=? AND f.project=?
        ORDER BY f.version DESC LIMIT 1`,
        )
        .get(file, id)
      if (
        item?.scope !== q.task ||
        !db.prepare("SELECT 1 FROM project_links WHERE task=? AND id=? AND version=?").get(q.task, file, q.previous.version)
      )
        missing()
      if (item.version !== q.previous.version) conflict()
    }
    // A removed version must never resolve to different content through a saved link.
    const version = Number(
      db
        .prepare("INSERT INTO project_versions VALUES(?,1) ON CONFLICT(id) DO UPDATE SET latest=latest+1 RETURNING latest")
        .get(file)!.latest,
    )
    const usage = db
      .prepare("SELECT count(*) n,coalesce(sum(length(body)),0) bytes FROM project_files WHERE project=?")
      .get(id)!
    if (Number(usage.n) >= 2000 || Number(usage.bytes) + content.length > 512 * 1024 * 1024)
      invalid("项目资料已达到容量上限")
    db.prepare("INSERT INTO project_files VALUES (?,?,?,?,?,?,?,?,?)").run(
      file,
      version,
      id,
      q.task,
      q.name,
      content,
      q.url ?? "",
      author,
      Date.now(),
    )
    link.run(id, q.task, file, version, q.event ?? null)
    record(q.previous ? "更新资料" : "添加资料", q.name, version)
    return { id: file, version }
  }
  const item = db
    .prepare(
      `SELECT f.name,l.adopted FROM project_files f JOIN project_links l USING(project,id,version)
    WHERE f.project=? AND f.id=? AND f.version=? AND (l.task=? OR ?='link')`,
    )
    .get(id, q.id, q.version, q.task, q.action)
  if (!item) missing()
  const key = [id, q.task, q.id, q.version] as const
  if (q.action === "link") {
    if (db.prepare("SELECT 1 FROM project_links WHERE project=? AND task=? AND id=? AND version=?").get(...key)) conflict()
    link.run(...key, q.event ?? null)
    record("引用资料", String(item.name), q.version)
  } else if (q.action === "adopt") {
    if (!task || task.assignee !== user) missing()
    if (item.adopted) return { ok: true }
    db.prepare("UPDATE project_links SET adopted=0 WHERE project=? AND task=? AND id=?").run(id, q.task, q.id)
    db.prepare("UPDATE project_links SET adopted=1 WHERE project=? AND task=? AND id=? AND version=?").run(...key)
    record("采纳交付物", String(item.name), q.version)
  } else {
    if (item.adopted) invalid("请保留已采纳的交付物")
    db.prepare("DELETE FROM project_links WHERE project=? AND task=? AND id=? AND version=?").run(...key)
    // Delete only unreferenced bytes. Other tasks and adopted versions remain intact.
    db.prepare(
      "DELETE FROM project_files WHERE id=? AND version=? AND NOT EXISTS(SELECT 1 FROM project_links WHERE id=? AND version=?)",
    ).run(q.id, q.version, q.id, q.version)
    record("移除引用", String(item.name), q.version)
  }
  return { ok: true }
}

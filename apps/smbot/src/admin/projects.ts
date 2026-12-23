import { randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { isSameOriginRequest, type AuthService, type PlatformAccount } from "./auth.js"
import type { Project, ProjectMember, ProjectWorkspace } from "./project-contract.js"

const ROOT = "/api/admin/projects"
const revision = z.int().positive()
const projectName = z.string().trim().min(1).max(80)
const taskInput = z.strictObject({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(4000),
  assignee: z.string().min(1).max(128),
  start: z.iso.date(),
  due: z.iso.date().refine(d => d >= "1900-01-01" && d <= "9999-12-31"),
  priority: z.enum(["low", "normal", "high", "urgent"]),
})
const progressInput = z.strictObject({ revision, progress: z.int().min(0).max(100) })
const projectRow = z.object({ id: z.uuid(), name: projectName, owner: revision, revision })
const taskRow = taskInput.extend({
  id: z.uuid(), project: z.uuid(), assignee: revision, revision,
  progress: progressInput.shape.progress, completedAt: z.int().nullable(), createdAt: z.int(),
})

function open(file: string) {
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, owner INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL,
        description TEXT NOT NULL, start TEXT NOT NULL, assignee INTEGER NOT NULL, due TEXT NOT NULL, priority TEXT NOT NULL,
        progress INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, completedAt INTEGER,
        revision INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project);
      CREATE INDEX IF NOT EXISTS tasks_member ON tasks(assignee, project);
    `)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function member(row: PlatformAccount): ProjectMember {
  return { username: row.username, name: row.name?.trim() || row.username }
}

function workspace(db: DatabaseSync, me: PlatformAccount, members: PlatformAccount[]): ProjectWorkspace {
  const names = new Map(members.map(row => [row.id, member(row)]))
  const lookup = (id: number) => names.get(id) ?? { username: "", name: "成员已停用" }
  const projects = new Map<string, Project>()
  // 只要仍有一项任务分给本人（包括已完成的），就能读该项目的全部任务。
  const visible = "owner = ? OR id IN (SELECT project FROM tasks WHERE assignee = ?)"
  for (const raw of db.prepare(`SELECT * FROM projects WHERE ${visible} ORDER BY rowid DESC`).all(me.id, me.id)) {
    const row = projectRow.parse(raw)
    projects.set(row.id, { ...row, owned: row.owner === me.id, owner: lookup(row.owner), tasks: [] })
  }
  for (const raw of db.prepare(`SELECT * FROM tasks WHERE project IN (SELECT id FROM projects WHERE ${visible}) ORDER BY rowid DESC`).all(me.id, me.id)) {
    const { project, assignee, ...task } = taskRow.parse(raw)
    projects.get(project)!.tasks.push({ ...task, assignee: lookup(assignee), mine: assignee === me.id })
  }
  return { me: member(me), projects: [...projects.values()] }
}

const fail = (reply: FastifyReply, status: number, error: string) => reply.code(status).send({ ok: false, error })
const invalid = (reply: FastifyReply) => fail(reply, 400, "请检查输入内容和版本号")
const missing = (reply: FastifyReply) => fail(reply, 404, "项目或任务不存在，或无权操作")
const conflict = (reply: FastifyReply) => fail(reply, 409, "内容已更新，请刷新后重试")

export function registerProjectRoutes(app: FastifyInstance, auth: Pick<AuthService, "listPlatformAccounts">, file: string) {
  let database: DatabaseSync | undefined
  app.addHook("onClose", async () => database?.close())

  function handle(action: (ctx: {
    req: FastifyRequest; reply: FastifyReply; me: PlatformAccount; members: PlatformAccount[]
    store: () => DatabaseSync; id: string
  }) => unknown) {
    return async (req: FastifyRequest, reply: FastifyReply) => {
      reply.header("cache-control", "no-store")
      const user = req.authUser
      if (!user || user.role !== "user" || user.mustChangePassword || !isSameOriginRequest(req)) {
        return fail(reply, 403, "请使用普通成员账号登录")
      }
      try {
        const members = auth.listPlatformAccounts().filter(a => a.enabled && a.role === "user" && a.username !== "admin")
        const me = members.find(a => a.id === user.id)
        if (!me) return fail(reply, 403, "账号不可用")
        const { id = "" } = req.params as { id?: string }
        if (id && !z.uuid().safeParse(id).success) return missing(reply)
        const store = () => database ??= open(file)
        if (req.method === "GET" || req.method === "HEAD") return action({ req, reply, me, members, store, id })
        // 在同一写事务内复核归属和 revision，不能用旧页面覆盖改派或进度。
        const db = store()
        db.exec("BEGIN IMMEDIATE")
        try {
          const result = action({ req, reply, me, members, store, id })
          db.exec("COMMIT")
          return result
        } catch (error) {
          db.exec("ROLLBACK")
          throw error
        }
      } catch {
        return fail(reply, 503, "项目数据暂时不可用，请稍后重试")
      }
    }
  }

  app.get(ROOT, handle(({ store, me, members }) => workspace(store(), me, members)))
  app.get(ROOT + "/members", handle(({ req, reply, members, me }) => {
    const query = z.strictObject({ q: z.string().trim().min(1).max(80) }).safeParse(req.query)
    if (!query.success) return invalid(reply)
    const term = query.data.q.toLowerCase()
    return { members: members.filter(a => a.id !== me.id &&
      (a.username.toLowerCase().includes(term) || a.name?.toLowerCase().includes(term))).slice(0, 20).map(member) }
  }))

  app.post(ROOT, handle(({ req, reply, store, me }) => {
    const body = z.strictObject({ name: projectName }).safeParse(req.body)
    if (!body.success) return invalid(reply)
    const id = randomUUID()
    store().prepare("INSERT INTO projects(id,name,owner) VALUES (?,?,?)").run(id, body.data.name, me.id)
    return { id }
  }))

  app.route({ method: ["PUT", "DELETE"], url: ROOT + "/:id", handler: handle(({ req, reply, store, me, id }) => {
    const db = store()
    const project = db.prepare("SELECT revision FROM projects WHERE id=? AND owner=?").get(id, me.id)
    if (!project) return missing(reply)
    const deleting = req.method === "DELETE"
    const body = (deleting ? z.strictObject({ revision }) : z.strictObject({ revision, name: projectName })).safeParse(req.body)
    if (!body.success) return invalid(reply)
    if (project.revision !== body.data.revision) return conflict(reply)
    if (deleting) {
      if (db.prepare("SELECT 1 FROM tasks WHERE project=? LIMIT 1").get(id)) return fail(reply, 409, "请先清空项目中的任务")
      db.prepare("DELETE FROM projects WHERE id=?").run(id)
    } else {
      if (!("name" in body.data) || typeof body.data.name !== "string") return invalid(reply)
      db.prepare("UPDATE projects SET name=?,revision=revision+1 WHERE id=?").run(body.data.name, id)
    }
    return { ok: true }
  }) })

  const saveTask = handle(({ req, reply, store, me, members, id }) => {
    const db = store()
    const creating = req.method === "POST"
    const target = creating
      ? db.prepare("SELECT id FROM projects WHERE id=? AND owner=?").get(id, me.id)
      : db.prepare("SELECT revision FROM tasks WHERE id=? AND project IN (SELECT id FROM projects WHERE owner=?)").get(id, me.id)
    if (!target) return missing(reply)
    if (req.method === "DELETE") {
      const body = z.strictObject({ revision }).safeParse(req.body)
      if (!body.success) return invalid(reply)
      if (body.data.revision !== target.revision) return conflict(reply)
      db.prepare("DELETE FROM tasks WHERE id=?").run(id)
      return { ok: true }
    }
    const body = (creating ? taskInput : taskInput.extend({ revision })).safeParse(req.body)
    if (!body.success) return invalid(reply)
    if ("revision" in body.data && body.data.revision !== target.revision) return conflict(reply)
    const { title, description, assignee, start, due, priority } = body.data
    if (start < "1900-01-01" || start > due) return invalid(reply)
    const recipient = members.filter(a => a.username === assignee)
    if (recipient.length !== 1) return fail(reply, 400, "请选择有效的普通成员")
    const values = [title, description, recipient[0]!.id, start, due, priority]
    if (creating) {
      const taskId = randomUUID()
      db.prepare("INSERT INTO tasks(id,project,createdAt,title,description,assignee,start,due,priority) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(taskId, id, Date.now(), ...values)
      return { id: taskId }
    }
    db.prepare("UPDATE tasks SET title=?,description=?,assignee=?,start=?,due=?,priority=?,revision=revision+1 WHERE id=?").run(...values, id)
    return { id }
  })
  app.post(ROOT + "/:id/tasks", saveTask)
  app.route({ method: ["PUT", "DELETE"], url: ROOT + "/tasks/:id", handler: saveTask })
  app.patch(ROOT + "/tasks/:id/progress", handle(({ req, reply, store, me, id }) => {
    const body = progressInput.safeParse(req.body)
    if (!body.success) return invalid(reply)
    const db = store()
    const task = db.prepare("SELECT revision FROM tasks WHERE id=? AND assignee=?").get(id, me.id)
    if (!task) return missing(reply)
    if (body.data.revision !== task.revision) return conflict(reply)
    const { progress } = body.data
    db.prepare(`UPDATE tasks SET progress=?, completedAt=CASE WHEN ?=100 THEN coalesce(completedAt,?) ELSE NULL END,
      revision=revision+1 WHERE id=?`).run(progress, progress, Date.now(), id)
    return { ok: true }
  }))
}

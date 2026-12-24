import { randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { z } from "zod"
import { isSameOriginRequest, type AuthService, type PlatformAccount } from "./auth.js"
import type { Project, ProjectMember, ProjectWorkspace } from "./project-contract.js"

const ROOT = "/api/admin/projects"
const revision = z.int().positive()
export const projectName = z.string().trim().min(1).max(80)
export const taskInput = z.strictObject({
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

const taskRecipient = z.strictObject({ task: taskInput, recipientId: revision, recipientName: z.string() })
export const taskPlan = z.strictObject({
  target: z.union([z.strictObject({ name: projectName }), z.strictObject({ projectId: z.uuid(), projectRevision: revision })]),
  items: z.array(taskRecipient).min(1).max(20),
})

function insertProject(db: DatabaseSync, name: string, owner: number, id: string) {
  db.prepare("INSERT INTO projects(id,name,owner) VALUES (?,?,?)").run(id, name, owner)
  return id
}

function insertTask(db: DatabaseSync, projectId: string, task: z.infer<typeof taskInput>, recipient: number, id: string) {
  db.prepare("INSERT INTO tasks(id,project,createdAt,title,description,assignee,start,due,priority) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(id, projectId, Date.now(), task.title, task.description, recipient, task.start, task.due, task.priority)
  return id
}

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
      CREATE TABLE IF NOT EXISTS assistant_receipts (
        owner INTEGER NOT NULL, operation TEXT NOT NULL, digest TEXT NOT NULL,
        PRIMARY KEY(owner, operation)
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

export class ProjectError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

function missing(): never { throw new ProjectError(404, "项目或任务不存在，或无权操作") }
function conflict(): never { throw new ProjectError(409, "内容已更新，请刷新后重试") }
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw)
  if (!result.success) throw new ProjectError(400, "请检查输入内容和版本号")
  return result.data
}

// Both the UI and in-process MCP resolve the current membership for each operation.
// Write callbacks must be synchronous: authorization, revision checks and SQL share one transaction.
export function projectAccess(app: FastifyInstance, auth: Pick<AuthService, "listPlatformAccounts">, file: string) {
  let database: DatabaseSync | undefined
  app.addHook("onClose", async () => database?.close())
  return (userId: number) => {
    const account = () => {
      const members = auth.listPlatformAccounts().filter(a => a.enabled && a.role === "user" && a.username !== "admin")
      const me = members.find(a => a.id === userId)
      if (!me || me.mustChangePassword) throw new ProjectError(403, "账号不可用")
      return { me, members }
    }
    const store = () => database ??= open(file)
    let grouped = false
    let nextId: () => string = randomUUID
    function receipt(operation: string, digest: string) {
      const row = store().prepare("SELECT digest FROM assistant_receipts WHERE owner=? AND operation=?").get(account().me.id, operation)
      if (row && row.digest !== digest) conflict()
      return !!row
    }
    function write<T>(action: (db: DatabaseSync, me: PlatformAccount, members: PlatformAccount[]) => T) {
      const { me, members } = account()
      const db = store()
      if (grouped) return action(db, me, members)
      db.exec("BEGIN IMMEDIATE")
      try {
        const result = action(db, me, members)
        db.exec("COMMIT")
        return result
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    }
    return {
      receipt,
      // Replay only inside a synchronous transaction. Never hold a lock across
      // model requests or while waiting for the member to confirm.
      preview<T>(apply: () => T): T {
        if (grouped) throw Error("nested_preview")
        const db = store()
        db.exec("BEGIN IMMEDIATE")
        grouped = true
        try { return apply() }
        finally { grouped = false; db.exec("ROLLBACK") }
      },
      withIds<T>(ids: string[], apply: () => T) {
        if (!grouped) throw Error("missing_transaction")
        let index = 0
        nextId = () => {
          const id = ids[index++]
          if (!id) throw Error("missing_id")
          return id
        }
        try {
          const value = apply()
          if (index !== ids.length) throw Error("unused_id")
          return value
        } finally { nextId = randomUUID }
      },
      // One synchronous, member-bound transaction. Nested domain methods still
      // enforce ownership and optimistic revisions on each operation.
      batch(operation: string, digest: string, apply: () => string) {
        return write((db, me) => {
          if (receipt(operation, digest)) return "变更已提交。"
          grouped = true
          try {
            const text = apply()
            if (typeof text !== "string") throw Error("invalid_batch")
            db.prepare("INSERT INTO assistant_receipts VALUES (?,?,?)").run(me.id, operation, digest)
            return text
          } finally { grouped = false }
        })
      },
      workspace() {
        const { me, members } = account()
        return workspace(store(), me, members)
      },
      search(query: unknown) {
        const { members, me } = account()
        const term = parse(z.strictObject({ q: z.string().trim().min(1).max(80) }), query).q.toLowerCase()
        return { members: members.filter(a => a.id !== me.id &&
          (a.username.toLowerCase().includes(term) || a.name?.toLowerCase().includes(term))).slice(0, 20).map(member) }
      },
      recipient(username: string) {
        const matches = account().members.filter(m => m.username === username)
        if (matches.length !== 1) throw new ProjectError(400, "请选择有效的普通成员")
        return { ...member(matches[0]!), id: matches[0]!.id }
      },
      create(body: unknown) {
        return write((db, me) => {
          const { name } = parse(z.strictObject({ name: projectName }), body)
          return { id: insertProject(db, name, me.id, nextId()) }
        })
      },
      // A project and its initial tasks are one unit. A late validation error must
      // roll back the project itself and every earlier task in this request.
      createPlan(body: z.infer<typeof taskPlan>, confirmed: boolean) {
        return write((db, me, members) => {
          const { target, items } = parse(taskPlan, body)
          let projectId: string
          if ("name" in target) {
            if (db.prepare("SELECT 1 FROM projects WHERE owner=? AND name=? COLLATE NOCASE").get(me.id, target.name))
              throw new ProjectError(409, "已有同名项目，请查找该项目后补充任务")
            projectId = insertProject(db, target.name, me.id, nextId())
          } else {
            projectId = target.projectId
            const project = db.prepare("SELECT revision FROM projects WHERE id=? AND owner=?").get(projectId, me.id)
            if (!project) missing()
            if (project.revision !== target.projectRevision) conflict()
          }
          const exists = db.prepare("SELECT 1 FROM tasks WHERE project=? AND title=? COLLATE NOCASE")
          const assigned = db.prepare("SELECT 1 FROM tasks WHERE project=? AND assignee=?")
          const tasks = items.map(({ task, recipientId, recipientName }) => {
            if (task.start < "1900-01-01" || task.start > task.due)
              throw new ProjectError(400, "请检查「" + task.title + "」的起止日期，本次未写入")
            const who = members.find(a => a.id === recipientId)
            if (!who || who.username !== task.assignee || member(who).name !== recipientName) conflict()
            if (!confirmed && recipientId !== me.id && !assigned.get(projectId, recipientId)) conflict()
            if (exists.get(projectId, task.title)) throw new ProjectError(409, "任务「" + task.title + "」重名，本次未写入")
            return { taskId: insertTask(db, projectId, task, recipientId, nextId()), title: task.title, revision: 1 }
          })
          return { projectId, revision: "name" in target ? 1 : target.projectRevision, tasks }
        })
      },
      edit(id: string, body: unknown, deleting = false) {
        return write((db, me) => {
          const project = db.prepare("SELECT revision FROM projects WHERE id=? AND owner=?").get(id, me.id)
          if (!project) missing()
          if (!deleting) {
            const data = parse(z.strictObject({ revision, name: projectName }), body)
            if (project.revision !== data.revision) conflict()
            db.prepare("UPDATE projects SET name=?,revision=revision+1 WHERE id=?").run(data.name, id)
          } else {
            if (parse(z.strictObject({ revision }), body).revision !== project.revision) conflict()
            if (db.prepare("SELECT 1 FROM tasks WHERE project=? LIMIT 1").get(id)) throw new ProjectError(409, "请先清空项目中的任务")
            db.prepare("DELETE FROM projects WHERE id=?").run(id)
          }
          return { ok: true }
        })
      },
      saveTask(method: "POST" | "PUT" | "DELETE", id: string, body: unknown,
        expected?: { projectId: string; projectRevision: number; recipientId: number; allowNewMember: boolean }) {
        return write((db, me, members) => {
          const creating = method === "POST"
          const target = creating
            ? db.prepare("SELECT id FROM projects WHERE id=? AND owner=?").get(id, me.id)
            : db.prepare("SELECT revision FROM tasks WHERE id=? AND project IN (SELECT id FROM projects WHERE owner=?)").get(id, me.id)
          if (!target) missing()
          if (method === "DELETE") {
            if (parse(z.strictObject({ revision }), body).revision !== target.revision) conflict()
            db.prepare("DELETE FROM tasks WHERE id=?").run(id)
            return { ok: true }
          }
          const data = creating ? parse(taskInput, body) : parse(taskInput.extend({ revision }), body)
          if ("revision" in data && data.revision !== target.revision) conflict()
          const { title, description, assignee, start, due, priority } = data
          if (start < "1900-01-01" || start > due) throw new ProjectError(400, "请检查起止日期")
          const recipient = members.filter(a => a.username === assignee)
          if (recipient.length !== 1) throw new ProjectError(400, "请选择有效的普通成员")
          if (expected) {
            const project = db.prepare("SELECT revision FROM projects WHERE id=? AND owner=?").get(expected.projectId, me.id)
            if (project?.revision !== expected.projectRevision || expected.recipientId !== recipient[0]!.id) conflict()
            if (creating ? id !== expected.projectId : !db.prepare("SELECT 1 FROM tasks WHERE id=? AND project=?").get(id, expected.projectId)) conflict()
            if (!expected.allowNewMember && expected.recipientId !== me.id &&
                !db.prepare("SELECT 1 FROM tasks WHERE project=? AND assignee=?").get(expected.projectId, expected.recipientId)) conflict()
          }
          const values = [title, description, recipient[0]!.id, start, due, priority]
          if (creating) return { id: insertTask(db, id, data, recipient[0]!.id, nextId()) }
          db.prepare("UPDATE tasks SET title=?,description=?,assignee=?,start=?,due=?,priority=?,revision=revision+1 WHERE id=?").run(...values, id)
          return { id }
        })
      },
      progress(id: string, body: unknown) {
        return write((db, me) => {
          const data = parse(progressInput, body)
          const task = db.prepare("SELECT revision FROM tasks WHERE id=? AND assignee=?").get(id, me.id)
          if (!task) missing()
          if (data.revision !== task.revision) conflict()
          const { progress } = data
          db.prepare(`UPDATE tasks SET progress=?, completedAt=CASE WHEN ?=100 THEN coalesce(completedAt,?) ELSE NULL END,
            revision=revision+1 WHERE id=?`).run(progress, progress, Date.now(), id)
          return { ok: true }
        })
      },
    }
  }
}

export type Projects = ReturnType<ReturnType<typeof projectAccess>>

export function registerProjectRoutes(app: FastifyInstance, auth: Pick<AuthService, "listPlatformAccounts">, file: string) {
  const access = projectAccess(app, auth, file)
  function route(method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH", path: string,
    action: (projects: Projects, req: FastifyRequest, id: string) => unknown) {
    app.route({ method, url: ROOT + path, async handler(req, reply) {
      reply.header("cache-control", "no-store")
      const user = req.authUser
      if (!user || user.role !== "user" || user.mustChangePassword || !isSameOriginRequest(req))
        return reply.code(403).send({ ok: false, error: "请使用普通成员账号登录" })
      try {
        const { id = "" } = req.params as { id?: string }
        if (id && !z.uuid().safeParse(id).success) missing()
        return action(access(user.id), req, id)
      } catch (error) {
        if (error instanceof ProjectError) return reply.code(error.status).send({ ok: false, error: error.message })
        return reply.code(503).send({ ok: false, error: "项目数据暂时不可用，请稍后重试" })
      }
    } })
  }
  route("GET", "", p => p.workspace())
  route("GET", "/members", (p, req) => p.search(req.query))
  route("POST", "", (p, req) => p.create(req.body))
  route("PUT", "/:id", (p, req, id) => p.edit(id, req.body))
  route("DELETE", "/:id", (p, req, id) => p.edit(id, req.body, true))
  route("POST", "/:id/tasks", (p, req, id) => p.saveTask("POST", id, req.body))
  route("PUT", "/tasks/:id", (p, req, id) => p.saveTask("PUT", id, req.body))
  route("DELETE", "/tasks/:id", (p, req, id) => p.saveTask("DELETE", id, req.body))
  route("PATCH", "/tasks/:id/progress", (p, req, id) => p.progress(id, req.body))
}

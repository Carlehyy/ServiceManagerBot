import { createHash, randomUUID } from "node:crypto"
import * as results from "./event-results.js"
import * as tracking from "./event-tasks.js"
import { mkdtempSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { z } from "zod"
import { isSameOriginRequest, type AuthService, type PlatformAccount } from "./auth.js"
import type { Project, ProjectMember, ProjectWorkspace } from "./project-contract.js"

import {
  lastActivitySQL,
  checkPhase,
  conflict,
  date,
  event,
  invalid,
  migrate,
  missing,
  parse,
  ProjectError,
  revision,
  transition,
  updateProgress,
  validateSchedule,
  visibleSQL,
} from "./project-state.js"
import { changeFile, getFile, listFiles, visible } from "./project-files.js"
import { editable, rollup } from "./project-contract.js"
export { ProjectError }
const ROOT = "/api/admin/projects"
const projectInfo = {
  goal: z.string().trim().max(2000).optional(),
  criteria: z.string().trim().max(2000).optional(),
  target: date.optional(),
}
export const projectName = z.string().trim().min(1).max(80)
export const taskInput = z.strictObject({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(4000),
  assignee: z.string().min(1).max(128),
  start: date,
  due: date,
  priority: z.enum(["low", "normal", "high", "urgent"]),
})
export const routingTarget = z.union([
  z.strictObject({ projectId: z.uuid(), projectRevision: revision, taskId: z.uuid(), taskRevision: revision }),
  z.strictObject({ projectId: z.uuid(), projectRevision: revision, title: taskInput.shape.title, due: date, description: taskInput.shape.description }),
  z.strictObject({ name: projectName, title: taskInput.shape.title, due: date, description: taskInput.shape.description }),
])
const progressInput = z.strictObject({ revision, progress: z.int().min(0).max(100) })
const projectRow = z.object({
  ...projectInfo,
  activity: z.int().nonnegative(),
  phase: z.enum(["planning", "active", "paused", "closed", "terminated"]),
  id: z.uuid(),
  name: projectName,
  owner: revision,
  revision,
})
const flag = z.union([z.literal(0), z.literal(1)]).transform(Boolean)
const taskRow = taskInput
  .extend({
    parent: z.uuid().nullable(),
    isGroup: flag,
    cancelled: flag,
    milestone: flag,
    originalDue: date,
    ongoing: flag,
    startedAt: z.int().nullable(),
    blockedAt: z.int().nullable(),
    reason: z.string(),
    undo: z.string().nullable(),
    id: z.uuid(),
    project: z.uuid(),
    assignee: revision,
    revision,
    progress: progressInput.shape.progress,
    completedAt: z.int().nullable(),
    createdAt: z.int(),
  })
  .strip()

const taskRecipient = z.strictObject({ task: taskInput, recipientId: revision, recipientName: z.string() })
export const taskPlan = z.strictObject({
  target: z.union([
    z.strictObject({ name: projectName }),
    z.strictObject({ projectId: z.uuid(), projectRevision: revision }),
  ]),
  items: z.array(taskRecipient).min(1).max(20),
})

function insertProject(db: DatabaseSync, name: string, owner: number, id: string) {
  db.prepare("INSERT INTO projects(id,name,owner) VALUES (?,?,?)").run(id, name, owner)
  return id
}

function insertTask(db: DatabaseSync, projectId: string, task: z.infer<typeof taskInput>, recipient: number, id: string) {
  db.prepare(
    "INSERT INTO tasks(id,project,createdAt,title,description,assignee,start,due,priority) VALUES (?,?,?,?,?,?,?,?,?)",
  ).run(id, projectId, Date.now(), task.title, task.description, recipient, task.start, task.due, task.priority)
  return id
}

function open(file: string) {
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version)
    if (version === 1 && file !== ":memory:") db.prepare("VACUUM INTO ?").run(mkdtempSync(file + ".pre-v2-") + "/backup.db")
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
      CREATE TABLE IF NOT EXISTS routing_tasks (
        owner INTEGER NOT NULL, item TEXT NOT NULL, task TEXT NOT NULL, digest TEXT NOT NULL,
        PRIMARY KEY(owner,item)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS assistant_receipts (
        owner INTEGER NOT NULL, operation TEXT NOT NULL, digest TEXT NOT NULL,
        PRIMARY KEY(owner, operation)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project);
      CREATE INDEX IF NOT EXISTS tasks_member ON tasks(assignee, project);
    `)
    migrate(db)
    if (version < 2) db.exec("BEGIN IMMEDIATE;" + tracking.eventSchema + "COMMIT;")
    db.exec(results.publicationSchema)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function member(row: PlatformAccount): ProjectMember {
  return { username: row.username, name: row.name?.trim() || row.username, ...(row.avatarRef && { avatarRef: row.avatarRef }) }
}

function workspace(db: DatabaseSync, me: PlatformAccount, members: PlatformAccount[], ids?: string[]): ProjectWorkspace {
  const names = new Map(members.map((row) => [row.id, member(row)]))
  const lookup = (id: number) => names.get(id) ?? { username: "", name: "成员已停用" }
  const projects = new Map<string, Project>()
  // 只要仍有一项任务分给本人（包括已完成的），就能读该项目的全部任务。
  // A background assessment may only project the member's own receipt IDs.
  const visible = ids ? "owner=? AND id IN (SELECT value FROM json_each(?))" : visibleSQL
  const inbox=db.prepare("SELECT project FROM event_inboxes WHERE owner=?").get(me.id)?.project
  const filter = ids ? JSON.stringify(ids) : me.id
  for (const raw of db
    .prepare(`SELECT *,(${lastActivitySQL}) activity FROM projects WHERE ${visible} ORDER BY rowid DESC`)
    .all(me.id, filter)) {
    const row = projectRow.parse(raw)
    projects.set(row.id, { ...row, ...(row.id===inbox?{eventInbox:true}:{}), owned: row.owner === me.id, owner: lookup(row.owner), tasks: [] })
  }
  for (const raw of db
    .prepare(
      `SELECT * FROM tasks WHERE eventArchived=0 AND project IN (SELECT id FROM projects WHERE ${visible}) ORDER BY rowid DESC`,
    )
    .all(me.id, filter)) {
    const { project, assignee, isGroup, undo, ...task } = taskRow.parse(raw)
    projects
      .get(project)!
      .tasks.push({
        ...task,
        assignee: lookup(assignee),
        group: isGroup,
        undoable: !!undo,
        mine: !isGroup && !task.cancelled && assignee === me.id,
      })
  }
  for (const project of projects.values()) {
    const { rows, summary } = rollup(project.tasks)
    project.tasks = rows
    project.summary = summary
    // Completion is derived. It never triggers a lifecycle transition or locks edits.
    if (editable(project) && summary.ready) project.phase = "completed"
  }
  return { me: member(me), projects: [...projects.values()] }
}

// Both the UI and in-process MCP resolve the current membership for each operation.
// Write callbacks must be synchronous: authorization, revision checks and SQL share one transaction.
export function projectAccess(app: FastifyInstance, auth: Pick<AuthService, "listPlatformAccounts">, file: string, source = "页面") {
  const service = projectService(auth, file, source)
  app.addHook("onClose", async () => service.close())
  return service.access
}

export function projectService(auth: Pick<AuthService, "listPlatformAccounts">, file: string, source = "事件中枢") {
  let database: DatabaseSync | undefined
  return {
    close() {
      database?.close()
      database = undefined
    },
    access: accessFor,
  }
  function accessFor(userId: number) {
    const account = () => {
      const members = auth
        .listPlatformAccounts(source === "页面" ? userId : undefined)
        .filter(a => a.enabled && a.role === "user" && a.username !== "admin")
      const me = members.find(a => a.id === userId)
      if (!me || me.mustChangePassword) throw new ProjectError(403, "账号不可用")
      return { me, members }
    }
    const store = () => (database ??= open(file))
    let grouped = false
    let request: { id: string; digest: string } | undefined
    let nextId: () => string = randomUUID
    function receipt(operation: string, digest: string) {
      const row = store()
        .prepare("SELECT digest FROM assistant_receipts WHERE owner=? AND operation=?")
        .get(account().me.id, operation)
      if (row && row.digest !== digest) conflict()
      return !!row
    }
    function write<T>(action: (db: DatabaseSync, me: PlatformAccount, members: PlatformAccount[]) => T) {
      const { me, members } = account()
      const db = store()
      if (grouped) return action(db, me, members)
      db.exec("BEGIN IMMEDIATE")
      try {
        if (request) {
          const previous = db.prepare("SELECT * FROM project_requests WHERE member=? AND request=?").get(me.id, request.id)
          if (previous) {
            if (previous.digest !== request.digest) conflict()
            db.exec("COMMIT")
            return JSON.parse(String(previous.result)) as T
          }
        }
        const result = action(db, me, members)
        if (request)
          db.prepare("INSERT INTO project_requests VALUES(?,?,?,?)").run(
            me.id,
            request.id,
            request.digest,
            JSON.stringify(result),
          )
        db.exec("COMMIT")
        return result
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    }
    return {
      identify(req: FastifyRequest) {
        if (req.method === "GET" || !req.headers["idempotency-key"]) return
        request = {
          id: parse(z.uuid(), req.headers["idempotency-key"]),
          digest: createHash("sha256")
            .update(JSON.stringify([req.method, req.url, req.body]))
            .digest("hex"),
        }
      },
      receipt,
      // A read-only check for triage. A stale link must still go through register's
      // ownership, cancellation and project checks, never silently start over.
      hasEventWork(item: string, business: string) {
        const db = store()
        const owner = account().me.id
        return !!db.prepare("SELECT 1 FROM routing_tasks WHERE owner=? AND item=?").get(owner, item) ||
          !!db.prepare(`SELECT 1 FROM event_bindings b LEFT JOIN tasks t ON t.id=b.task
            WHERE b.owner=? AND b.business=? AND t.progress IS NOT 100`).get(owner, business)
      },
      registerEvent: (r: tracking.Registration) => write((db, me) => tracking.register(db, me.id, r)),
      verifyEvent: (t: tracking.Ticket) => tracking.verifyTicket(store(), account().me.id, t),
      recordEvent: (r: tracking.Result) => write((db, me) => tracking.record(db, me.id, r)),
      previewEvent: (business: string | undefined, target?: string) => {
        const { me } = account()
        const db = store()
        const row = business
          ? db
              .prepare(
                `SELECT t.id,t.project,t.title,t.progress FROM event_bindings b LEFT JOIN tasks t ON t.id=b.task
          WHERE b.owner=? AND b.business=?`,
              )
              .get(me.id, business)
          : undefined
        if (row) {
          if (!row.id) return "原任务不可用，请核实"
          if (row.progress !== 100) {
            try {
              tracking.verifyTicket(db, me.id, {
                task: String(row.id),
                project: String(row.project),
                created: false,
                revision: 0,
                kind: "existing",
              })
            } catch {
              return "原任务不可写，请核对任务归属和项目状态"
            }
            if (target && target !== row.project) return "原任务属于另一项目，将停止派发"
            return "复用任务「" + row.title + "」 · " + row.progress + "%"
          }
        }
        if (!target) return "在个人事件收件箱新建任务"
        const project = db
          .prepare("SELECT name FROM projects WHERE id=? AND owner=? AND phase IN ('planning','active')")
          .get(target, me.id)
        return project ? "在「" + project.name + "」新建任务" : "项目不可写"
      },
      eventProjects: () =>
        store()
          .prepare(
            "SELECT id,name FROM projects WHERE owner=? AND phase IN ('planning','active') AND id NOT IN (SELECT project FROM event_inboxes)",
          )
          .all(account().me.id),
      deliveryTargets: (ops:string[])=>results.deliveryTargets(store(),account().me.id,ops),
      versions: (task:string,query:unknown)=>results.versions(store(),account().me.id,task,query),
      adopt: (task:string,input:unknown)=>write((db,me)=>results.adopt(db,me.id,member(me).name,task,input)),
      results: (task: string) => {
        const { me } = account()
        return store()
          .prepare(
            `SELECT op,created,body FROM event_results WHERE owner=? AND task=? AND task IN
          (SELECT id FROM tasks WHERE project IN (SELECT id FROM projects WHERE ${visibleSQL})) ORDER BY rowid DESC LIMIT 30`,
          )
          .all(me.id, task, me.id, me.id)
      },
      // Replay only inside a synchronous transaction. Never hold a lock across
      // model requests or while waiting for the member to confirm.
      preview<T>(apply: () => T): T {
        if (grouped) throw Error("nested_preview")
        const db = store()
        db.exec("BEGIN IMMEDIATE")
        grouped = true
        try {
          return apply()
        } finally {
          grouped = false
          db.exec("ROLLBACK")
        }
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
        } finally {
          nextId = randomUUID
        }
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
          } finally {
            grouped = false
          }
        })
      },
      // The binding stays private. Only fields confirmed for a new task enter shared project data.
      linkItem(item: string, target: z.infer<typeof routingTarget>) {
        return write((db, me) => {
          const digest = createHash("sha256").update(JSON.stringify(target)).digest("hex")
          const previous = db.prepare("SELECT digest FROM routing_tasks WHERE owner=? AND item=?").get(me.id, item)
          if (previous) {
            if (previous.digest !== digest) conflict()
            return
          }
          if (grouped) throw Error("nested_link")
          grouped = true
          try {
            let taskId: string
            if ("taskId" in target) {
              const row = db.prepare(`SELECT t.id FROM tasks t JOIN projects p ON p.id=t.project
                WHERE t.id=? AND t.project=? AND t.isGroup=0 AND t.cancelled=0
                AND p.revision=? AND t.revision=? AND p.id IN (SELECT id FROM projects WHERE ${visibleSQL})`)
                .get(target.taskId, target.projectId, target.projectRevision, target.taskRevision, me.id, me.id)
              if (!row) conflict()
              taskId = target.taskId
            } else {
              if ("name" in target && db.prepare("SELECT 1 FROM projects WHERE owner=? AND name=? COLLATE NOCASE").get(me.id, target.name))
                throw new ProjectError(409, "已有同名项目，请选择已有项目")
              const id = "name" in target ? this.create({ name: target.name }).id : target.projectId
              const result = this.saveTask("POST", id, {
                title: target.title, description: target.description, assignee: me.username, start: "", due: target.due,
                priority: "normal", projectRevision: "name" in target ? 1 : target.projectRevision,
              })
              if (!result.id) throw Error("missing_task")
              taskId = result.id
            }
            db.prepare("INSERT INTO routing_tasks VALUES (?,?,?,?)").run(me.id, item, taskId, digest)
          } finally {
            grouped = false
          }
        })
      },
      // Use the same results and membership boundary as itemTasks, as of the reply.
      versionAt(item: string, at: number) {
        const { me } = account()
        const row = store().prepare(`SELECT count(e.op) n FROM routing_tasks r
          JOIN tasks t ON t.id=r.task AND t.project IN (SELECT id FROM projects WHERE ${visibleSQL})
          LEFT JOIN event_results e ON e.owner=r.owner AND e.task=r.task AND e.created<=?
          WHERE r.owner=? AND r.item=? GROUP BY r.task`).get(me.id,me.id,at,me.id,item)
        return row ? Number(row.n) : undefined
      },
      itemTasks(items: string[]) {
        const { me, members } = account()
        const names = new Map(members.map(m => [m.id, member(m).name]))
        const rows = store().prepare(`SELECT r.item,p.name,p.id project,t.id,t.title,t.due,t.progress,t.assignee,t.blockedAt,t.reason,t.cancelled,
          (SELECT count(*) FROM event_results e WHERE e.owner=r.owner AND e.task=t.id) resultVersion,
          (SELECT detail FROM project_events WHERE task=t.id ORDER BY id DESC LIMIT 1) latest
          FROM routing_tasks r LEFT JOIN tasks t ON t.id=r.task AND t.project IN (SELECT id FROM projects WHERE ${visibleSQL})
          LEFT JOIN projects p ON p.id=t.project WHERE r.owner=? AND r.item IN (SELECT value FROM json_each(?))`)
          .all(me.id, me.id, me.id, JSON.stringify(items))
        return new Map(rows.map(r => [String(r.item), r.id == null ? null : {
          submitted: Number(r.resultVersion) > 0, resultVersion: Number(r.resultVersion), projectId: String(r.project), project: String(r.name), taskId: String(r.id), title: String(r.title),
          assignee: names.get(Number(r.assignee)) ?? "成员已停用", progress: Number(r.progress), due: String(r.due),
          cancelled: !!r.cancelled, blocked: !!r.blockedAt, reason: String(r.reason), latest: String(r.latest ?? "").slice(0, 500),
        }]))
      },
      // A personal report may include explicit item links, plus assigned tasks only after opt-in.
      briefTasks(items: string[], includeMine: boolean) {
        const { me, members } = account()
        const names = new Map(members.map(m => [m.id, member(m).name]))
        const rows = store().prepare(`WITH links AS (
            SELECT item,task FROM routing_tasks WHERE owner=? AND item IN (SELECT value FROM json_each(?))
          )
          SELECT t.id,t.title,t.due,t.start,t.progress,t.createdAt,t.assignee,t.blockedAt,t.reason,t.cancelled,t.milestone,
            p.id project,p.name,p.phase,l.item,e.at,e.detail
          FROM tasks t JOIN projects p ON p.id=t.project LEFT JOIN links l ON l.task=t.id
          LEFT JOIN project_events e ON e.id=(SELECT max(id) FROM project_events WHERE task=t.id
            AND action NOT IN ('下载资料','预览资料'))
          WHERE t.isGroup=0 AND t.eventArchived=0 AND (l.item IS NOT NULL OR (? AND t.assignee=?))
            AND p.id IN (SELECT id FROM projects WHERE ${visibleSQL})`,
          )
          .all(me.id, JSON.stringify(items), Number(includeMine), me.id, me.id, me.id)
        return rows.map(r => ({
          taskId: String(r.id), title: String(r.title), projectId: String(r.project), project: String(r.name),
          item: r.item ? String(r.item) : "", assignee: names.get(Number(r.assignee)) ?? "成员已停用",
          progress: Number(r.progress), due: String(r.due), start: String(r.start), milestone: !!r.milestone,
          blocked: !!r.blockedAt, cancelled: !!r.cancelled, phase: String(r.phase), created: Number(r.createdAt),
          updated: Number(r.at ?? r.createdAt), reason: String(r.reason || "").slice(0, 180),
          latest: String(r.detail ?? "").slice(0, 200),
        }))
      },
      practiceVersion() {
        // data_version covers other connections (the project page), while
        // total_changes covers writes through this MCP connection.
        const db = store()
        const row = db.prepare("SELECT data_version, total_changes() n FROM pragma_data_version").get()!
        return [row.data_version, row.n].join("/")
      },
      practiceWorkspace(ids: string[]) {
        const { me, members } = account()
        const db = store()
        const selected = z.array(z.uuid()).max(48).parse(ids)
        const space = workspace(db, me, members, selected)
        const reworked = new Set<string>()
        for (const row of db.prepare(
          `SELECT DISTINCT e.project FROM project_events e
           WHERE e.project IN (SELECT id FROM projects WHERE owner=? AND id IN (SELECT value FROM json_each(?)))
           AND e.action IN ('重开任务','撤销完成')`,
        ).all(me.id, JSON.stringify(selected))) reworked.add(String(row.project))
        return { ...space, reworked }
      },
      // Only share identifiers. Resolve titles through the viewer's current workspace.
      sharedTasks(other: number, ids: string[]) {
        const { me, members } = account()
        if (!members.some(m => m.id === other)) return new Set<string>()
        const rows = store().prepare(`SELECT id FROM tasks WHERE cancelled=0 AND eventArchived=0
          AND id IN (SELECT value FROM json_each(?))
          AND project IN (SELECT id FROM projects WHERE (${visibleSQL}) AND (${visibleSQL}))`)
          .all(JSON.stringify(ids), me.id, me.id, other, other)
        return new Set(rows.map(row => String(row.id)))
      },
      workspace() {
        const { me, members } = account()
        return workspace(store(), me, members)
      },
      search(query: unknown) {
        const { members, me } = account()
        const term = parse(z.strictObject({ q: z.string().trim().min(1).max(80) }), query).q.toLowerCase()
        return {
          members: members
            .filter(
              (a) => a.id !== me.id && (a.username.toLowerCase().includes(term) || a.name?.toLowerCase().includes(term)),
            )
            .slice(0, 20)
            .map(member),
        }
      },
      recipient(username: string) {
        const matches = account().members.filter((m) => m.username === username)
        if (matches.length !== 1) throw new ProjectError(400, "请选择有效的普通成员")
        return { ...member(matches[0]!), id: matches[0]!.id }
      },
      create(body: unknown) {
        return write((db, me) => {
          const {
            name,
            goal = "",
            criteria = "",
            target = "",
          } = parse(z.strictObject({ name: projectName, ...projectInfo }), body)
          const id = insertProject(db, name, me.id, nextId())
          db.prepare("UPDATE projects SET goal=?,criteria=?,target=? WHERE id=?").run(goal, criteria, target, id)
          event(db, id, null, me.id, source, "创建项目", name)
          return { id }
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
            event(db, projectId, null, me.id, source, "创建项目", target.name)
          } else {
            projectId = target.projectId
            const project = db.prepare("SELECT revision FROM projects WHERE id=? AND owner=?").get(projectId, me.id)
            if (!project) missing()
            if (project.revision !== target.projectRevision) conflict()
          }
          checkPhase(db, projectId)
          const exists = db.prepare("SELECT 1 FROM tasks WHERE project=? AND title=? COLLATE NOCASE")
          const assigned = db.prepare("SELECT 1 FROM tasks WHERE project=? AND assignee=? AND cancelled=0 AND isGroup=0")
          const tasks = items.map(({ task, recipientId, recipientName }) => {
            if (task.start > task.due) throw new ProjectError(400, "请检查「" + task.title + "」的起止日期，本次未写入")
            const who = members.find((a) => a.id === recipientId)
            if (!who || who.username !== task.assignee || member(who).name !== recipientName) conflict()
            if (recipientId !== me.id && db.prepare("SELECT 1 FROM event_inboxes WHERE project=?").get(projectId))
              throw new ProjectError(409, "事件收件箱不能转派给其他成员")
            if (!confirmed && recipientId !== me.id && !assigned.get(projectId, recipientId)) conflict()
            if (exists.get(projectId, task.title)) throw new ProjectError(409, "任务「" + task.title + "」重名，本次未写入")
            const taskId = insertTask(db, projectId, task, recipientId, nextId())
            event(db, projectId, taskId, me.id, source, "创建任务", recipientName + " · " + (task.due || "待排期"))
            return { taskId, title: task.title, revision: 1 }
          })
          return { projectId, revision: "name" in target ? 1 : target.projectRevision, tasks }
        })
      },
      edit(id: string, body: unknown, deleting = false) {
        return write((db, me) => {
          const row = db.prepare("SELECT * FROM projects WHERE id=? AND owner=?").get(id, me.id)
          if (!row) missing()
          checkPhase(db, id)
          if (deleting) {
            if (parse(z.strictObject({ revision }), body).revision !== row.revision) conflict()
            if (
              db.prepare("SELECT 1 FROM tasks WHERE project=? UNION SELECT 1 FROM project_files WHERE project=?").get(id, id)
            )
              throw new ProjectError(409, "请保留项目历史，使用结项或终止")
            event(db, id, null, me.id, source, "删除空项目", String(row.name))
            db.prepare("DELETE FROM projects WHERE id=?").run(id)
          } else {
            const q = parse(z.strictObject({ revision, name: projectName, ...projectInfo }), body)
            if (q.revision !== row.revision) conflict()
            db.prepare("UPDATE projects SET name=?,goal=?,criteria=?,target=?,revision=revision+1 WHERE id=?").run(
              q.name,
              q.goal ?? row.goal!,
              q.criteria ?? row.criteria!,
              q.target ?? row.target!,
              id,
            )
            event(
              db,
              id,
              null,
              me.id,
              source,
              "更新项目",
              [
                q.name !== row.name ? row.name + " → " + q.name : "",
                q.target !== undefined && q.target !== row.target
                  ? "目标日 " + (row.target || "未定") + " → " + (q.target || "未定")
                  : "",
                q.goal !== undefined && q.goal !== row.goal ? "更新目标" : "",
                q.criteria !== undefined && q.criteria !== row.criteria ? "更新完成条件" : "",
              ]
                .filter(Boolean)
                .join(" · "),
            )
          }
          return { ok: true }
        })
      },
      move(id: string, body: unknown) {
        return write((db, me) => transition(db, id, me.id, body))
      },
      files(id: string) {
        return listFiles(store(), id, account().me.id)
      },
      file(id: string, query: unknown) {
        return write((db, me) => getFile(db, id, me.id, query))
      },
      changeFile(id: string, body: unknown) {
        return write((db, me) => changeFile(db, id, me.id, member(me).name, body))
      },
      history(id: string, query: unknown) {
        const { me, members } = account()
        const db = store()
        const owner = visible(db, id, me.id)
        const q = parse(
          z.strictObject({
            task: z.uuid().optional(),
            before: z.coerce.number().int().positive().optional(),
            audit: z.literal("1").optional(),
          }),
          query,
        )
        if (q.audit && !owner) missing()
        const names = new Map(members.map((m) => [String(m.id), member(m)]))
        const attachments = db.prepare(
          "SELECT f.name,f.version FROM project_links l JOIN project_files f USING(project,id,version) WHERE l.project=? AND l.event=?",
        )
        return db
          .prepare(
            `SELECT * FROM project_events WHERE project=? AND id<? AND (? IS NULL OR task=?)
          AND (? OR action NOT IN ('下载资料','预览资料')) ORDER BY id DESC LIMIT 40`,
          )
          .all(id, q.before ?? Number.MAX_SAFE_INTEGER, q.task ?? null, q.task ?? null, Number(!!q.audit))
          .map((e) => ({
            ...e,
            attachments: attachments.all(id, e.id!).map((f) => f.name + " · v" + f.version),
            actor: names.get(String(e.actor))?.name ?? "成员已停用",
            avatarRef: names.get(String(e.actor))?.avatarRef,
          }))
      },
      saveTask(
        method: "POST" | "PUT" | "DELETE",
        id: string,
        body: unknown,
        expected?: { projectId: string; projectRevision: number; recipientId: number; allowNewMember: boolean },
      ) {
        return write((db, me, members) => {
          const creating = method === "POST"
          const old = creating
            ? undefined
            : db.prepare("SELECT * FROM tasks WHERE id=? AND cancelled=0 AND isGroup=0").get(id)
          if (!creating && !old) missing()
          const projectId = creating ? id : String(old!.project)
          const project = db.prepare("SELECT revision FROM projects WHERE id=? AND owner=?").get(projectId, me.id)
          if (!project) missing()
          checkPhase(db, projectId)
          if (method === "DELETE") {
            if (parse(z.strictObject({ revision }), body).revision !== old!.revision) conflict()
            db.prepare("UPDATE tasks SET cancelled=1,revision=revision+1 WHERE id=?").run(id)
            event(db, projectId, id, me.id, source, "取消任务")
            return { ok: true }
          }
          const q = parse(
            taskInput.extend({
              revision: revision.optional(),
              projectRevision: revision.optional(),
              milestone: z.boolean().optional(),
            }),
            body,
          )
          if (
            (!creating && q.revision !== old!.revision) ||
            (q.projectRevision !== undefined && q.projectRevision !== project.revision)
          )
            conflict()
          const marked = q.milestone ?? !!old?.milestone
          if (old?.parent && marked && !old.milestone) invalid("子任务不能设为里程碑")
          validateSchedule(q.start, q.due, marked)
          const matches = members.filter((m) => m.username === q.assignee)
          const who = matches[0]
          if (!who || matches.length !== 1) invalid("请选择有效的普通成员")
          if (
            expected &&
            (expected.projectId !== projectId ||
              expected.projectRevision !== project.revision ||
              expected.recipientId !== who.id ||
              (!expected.allowNewMember &&
                me.id !== who.id &&
                !db
                  .prepare("SELECT 1 FROM tasks WHERE project=? AND assignee=? AND isGroup=0 AND cancelled=0")
                  .get(projectId, who.id)))
          )
            conflict()
          if (who.id !== me.id && db.prepare("SELECT 1 FROM event_inboxes WHERE project=?").get(projectId))
            throw new ProjectError(409, "事件收件箱仅限本人，不能转派给其他成员")
          const taskId = creating ? insertTask(db, projectId, q, who.id, nextId()) : id
          if (!creating)
            db.prepare(
              "UPDATE tasks SET title=?,description=?,assignee=?,start=?,due=?,priority=?,undo=NULL,revision=revision+1 WHERE id=?",
            ).run(q.title, q.description, who.id, q.start, q.due, q.priority, id)
          db.prepare(
            "UPDATE tasks SET milestone=?,originalDue=CASE WHEN originalDue='' AND ? THEN due ELSE originalDue END WHERE id=?",
          ).run(Number(marked), Number(marked), taskId)
          const prev = members.find((m) => m.id === old?.assignee)
          const changes = [
            old && old.title !== q.title ? old.title + " → " + q.title : "",
            !old || old.assignee !== who.id
              ? (old ? (prev ? member(prev).name : "已停用") + " → " : "") + member(who).name
              : "",
            !old || old.due !== q.due || old.start !== q.start
              ? (old ? ([old.start, old.due].filter(Boolean).join(" 至 ") || "待排期") + " → " : "") +
                ([q.start, q.due].filter(Boolean).join(" 至 ") || "待排期")
              : "",
            marked !== !!old?.milestone ? (marked ? "设为里程碑" : "取消里程碑") : "",
            old && old.description !== q.description ? "更新说明" : "",
            old && old.priority !== q.priority ? "优先级 " + old.priority + " → " + q.priority : "",
          ]
          event(
            db,
            projectId,
            taskId,
            me.id,
            source,
            creating ? "创建任务" : "更新任务",
            changes.filter(Boolean).join(" · "),
          )
          return { id: taskId }
        })
      },
      taskAction(id: string, body: unknown) {
        return write((db, me) => {
          const q = parse(
            z.discriminatedUnion("action", [
              z.strictObject({
                action: z.literal("split"),
                revision,
                titles: z.array(taskInput.shape.title).min(1).max(30),
                dates: z.array(date).min(1).max(30).optional(),
              }),
              z.strictObject({ action: z.literal("note"), revision, text: z.string().trim().min(1).max(2000) }),
              z.strictObject({ action: z.literal("restore"), revision }),
              z.strictObject({ action: z.literal("cancel"), revision }),
              z.strictObject({ action: z.literal("mark"), revision, marked: z.boolean(), due: date.optional() }),
              z.strictObject({ action: z.literal("schedule"), revision, start: date, due: date }),
            ]),
            body,
          )
          const row = db
            .prepare(`SELECT * FROM tasks WHERE id=? AND cancelled=0 AND eventArchived=0 AND project IN (SELECT id FROM projects WHERE owner=?)`)
            .get(id, me.id)
          if (!row) missing()
          if (row.revision !== q.revision) conflict()
          const project = String(row.project)
          checkPhase(db, project)
          if (q.action === "note") {
            if (!row.isGroup) invalid("普通任务请由负责人记录进展")
            db.prepare("UPDATE tasks SET revision=revision+1 WHERE id=?").run(id)
            event(db, project, id, me.id, source, "记录进展", q.text)
          } else if (q.action === "restore" || q.action === "cancel") {
            if (!row.isGroup || row.parent ||
              db.prepare("SELECT 1 FROM tasks WHERE project=? AND parent=? AND cancelled=0 AND eventArchived=0").get(project, id))
              invalid("仅可处理没有有效子任务的父任务")
            if (q.action === "restore") {
              // Restoring a former assignee could grant access to the whole project again.
              db.prepare("UPDATE tasks SET isGroup=0,assignee=?,revision=revision+1 WHERE id=?").run(me.id, id)
              event(db, project, id, me.id, source, "恢复为普通任务", "由项目创建人负责")
            } else {
              db.prepare("UPDATE tasks SET cancelled=1,revision=revision+1 WHERE id=?").run(id)
              event(db, project, id, me.id, source, "取消父任务")
            }
            db.prepare("UPDATE projects SET revision=revision+1 WHERE id=?").run(project)
          } else if (q.action === "split") {
            if (
              row.parent ||
              row.ongoing ||
              row.blockedAt ||
              row.cancelled ||
              db.prepare("SELECT 1 FROM project_events WHERE task=? AND action IN ('遇到困难','撤销完成')").get(id) ||
              (!row.isGroup && db.prepare("SELECT 1 FROM project_links WHERE task=?").get(id))
            )
              invalid("仅可拆分未开始且没有资料的一级任务")
            if (q.dates && q.dates.length !== q.titles.length) invalid("请逐项核对截止日期")
            db.prepare("UPDATE tasks SET isGroup=1,start='',revision=revision+1 WHERE id=?").run(id)
            for (const [index, title] of q.titles.entries()) {
              const child = nextId()
              const inherit = !index && !row.isGroup
              const start = inherit ? String(row.start) : ""
              const due = q.dates?.[index] ?? (inherit ? String(row.due) : "")
              validateSchedule(start, due, false)
              db.prepare(
                `INSERT INTO tasks(id,project,createdAt,title,description,assignee,start,due,priority,parent)
                VALUES(?,?,?,?,?,?,?,?,?,?)`,
              ).run(
                child,
                project,
                Date.now(),
                title,
                inherit ? row.description! : "",
                inherit ? row.assignee! : me.id,
                start,
                due,
                row.priority!,
                id,
              )
              event(db, project, child, me.id, source, "创建子任务", String(row.title))
            }
            db.prepare("UPDATE projects SET revision=revision+1 WHERE id=?").run(project)
            event(db, project, id, me.id, source, "添加子任务", q.titles.join("、"))
          } else {
            if (q.action === "schedule" && row.isGroup && (!row.milestone || q.start))
              invalid("父任务仅可调整里程碑截止日")
            if (q.action === "mark" && q.marked && row.parent) invalid("子任务不能设为里程碑")
            const marked = q.action === "mark" ? q.marked : !!row.milestone
            const start = row.isGroup ? "" : q.action === "schedule" ? q.start : String(row.start),
              due = q.due ?? String(row.due)
            validateSchedule(start, due, marked)
            db.prepare(
              `UPDATE tasks SET start=?,due=?,milestone=?,originalDue=CASE WHEN originalDue='' AND ? THEN ? ELSE originalDue END,
              undo=NULL,revision=revision+1 WHERE id=?`,
            ).run(start, due, Number(marked), Number(marked), due, id)
            event(
              db,
              project,
              id,
              me.id,
              source,
              q.action === "schedule" ? "调整排期" : marked ? "设为里程碑" : "取消里程碑",
              row.due === due && row.start === start
                ? due
                : ([row.start, row.due].filter(Boolean).join(" 至 ") || "待排期") +
                    " → " +
                    ([start, due].filter(Boolean).join(" 至 ") || "待排期"),
            )
          }
          return { ok: true }
        })
      },
      progress(id: string, body: unknown) {
        return write((db, me) => updateProgress(db, id, me.id, source, body))
      },
    }
  }
}

export type Projects = ReturnType<ReturnType<typeof projectAccess>>

export function registerProjectRoutes(app: FastifyInstance, auth: Pick<AuthService, "listPlatformAccounts">, file: string) {
  const access = projectAccess(app, auth, file)
  function route(
    method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
    path: string,
    action: (projects: Projects, req: FastifyRequest, id: string) => unknown,
  ) {
    app.route({
      method,
      url: ROOT + path,
      ...(path.endsWith("/files") && method === "POST" ? { bodyLimit: 12 * 1024 * 1024 } : {}),
      async handler(req, reply) {
        reply.header("cache-control", "no-store")
        const user = req.authUser
        if (!user || user.role !== "user" || user.mustChangePassword || !isSameOriginRequest(req))
          return reply.code(403).send({ ok: false, error: "请使用普通成员账号登录" })
        try {
          const { id = "" } = req.params as { id?: string }
          if (id && !z.uuid().safeParse(id).success) missing()
          const service = access(user.id)
          service.identify(req)
          return action(service, req, id)
        } catch (error) {
          if (error instanceof ProjectError) return reply.code(error.status).send({ ok: false, error: error.message })
          return reply.code(503).send({ ok: false, error: "项目数据暂时不可用，请稍后重试" })
        }
      },
    })
  }
  route("GET","/tasks/:id/event-results",(p,req,id)=>p.versions(id,req.query))
  route("POST","/tasks/:id/event-results",(p,req,id)=>p.adopt(id,req.body))
  route("POST", "/:id/actions", (p, req, id) => p.move(id, req.body))
  route("POST", "/tasks/:id/actions", (p, req, id) => p.taskAction(id, req.body))
  route("GET", "/:id/history", (p, req, id) => p.history(id, req.query))
  route("GET", "/:id/files", (p, req, id) => p.files(id))
  route("GET", "/:id/content", (p, req, id) => p.file(id, req.query))
  route("POST", "/:id/files", (p, req, id) => p.changeFile(id, req.body))
  route("GET", "", (p) => p.workspace())
  route("GET", "/members", (p, req) => p.search(req.query))
  route("POST", "", (p, req) => p.create(req.body))
  route("PUT", "/:id", (p, req, id) => p.edit(id, req.body))
  route("DELETE", "/:id", (p, req, id) => p.edit(id, req.body, true))
  route("POST", "/:id/tasks", (p, req, id) => p.saveTask("POST", id, req.body))
  route("PUT", "/tasks/:id", (p, req, id) => p.saveTask("PUT", id, req.body))
  route("DELETE", "/tasks/:id", (p, req, id) => p.saveTask("DELETE", id, req.body))
  route("PATCH", "/tasks/:id/progress", (p, req, id) => p.progress(id, req.body))
  return access
}

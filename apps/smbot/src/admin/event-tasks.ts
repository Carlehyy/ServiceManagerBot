import { createHash, randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { checkPhase, event, ProjectError } from "./project-state.js"

export const eventSchema = `
  CREATE TABLE event_inboxes(owner INTEGER PRIMARY KEY, project TEXT UNIQUE NOT NULL REFERENCES projects(id));
  CREATE TABLE event_bindings(owner INTEGER, business TEXT, task TEXT NOT NULL, PRIMARY KEY(owner,business));
  CREATE TABLE event_work(task TEXT PRIMARY KEY, previous TEXT, kind TEXT);
  ALTER TABLE tasks ADD COLUMN eventArchived INTEGER NOT NULL DEFAULT 0 CHECK(eventArchived IN (0,1));
  CREATE INDEX tasks_current ON tasks(project) WHERE eventArchived=0;
  CREATE INDEX tasks_current_member ON tasks(assignee,project) WHERE eventArchived=0 AND cancelled=0 AND isGroup=0;
  CREATE TABLE event_receipts(owner INTEGER, op TEXT, digest TEXT, result TEXT, PRIMARY KEY(owner,op));
  CREATE TABLE event_results(owner INTEGER, task TEXT, op TEXT, created INTEGER, body TEXT, PRIMARY KEY(owner,task,op));
  CREATE INDEX event_task_links ON routing_tasks(owner,task);
  ${["INSERT", "UPDATE"]
    .map(
      (action) => `CREATE TRIGGER inbox_${action} BEFORE ${action} ON tasks
    WHEN EXISTS(SELECT 1 FROM event_inboxes WHERE project=NEW.project AND owner<>NEW.assignee)
    BEGIN SELECT RAISE(ABORT,'private_inbox'); END;`,
    )
    .join("")}
  PRAGMA user_version=2;`

export type Destination = {
  task: string
  revision: number
  from: string
  title: string
  to: string
  project: string
  targetRevision: number
  publicTitle: string
}
export class DestinationConflict extends ProjectError {
  constructor(readonly detail: Destination) {
    super(409, "请决定沿用原任务还是在新项目另起任务")
  }
}
export type Registration = {
  decision?: { choice: "reuse" | "split"; expected: Destination }
  run: string
  item: string
  business: string
  title: string
  project?: string
  goal: "draft" | "follow" | "triage"
}
export type Ticket = { task: string; project: string; revision: number; kind: string; created: boolean; archived?: boolean }
export type Result = { run: string; ticket: Ticket; status: string; body?: string; draft?: boolean; content?: { body: string; evidence?: string } }

function once(db: DatabaseSync, owner: number, op: string, input: Registration | Result, apply: () => Ticket) {
  const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex")
  const prior = db.prepare("SELECT digest,result FROM event_receipts WHERE owner=? AND op=?").get(owner, op)
  if (prior) {
    if (prior.digest !== digest) throw new ProjectError(409, "同一操作的内容已变化")
    return JSON.parse(String(prior.result)) as Ticket
  }
  const ticket = apply()
  db.prepare("INSERT INTO event_receipts VALUES(?,?,?,?)").run(owner, op, digest, JSON.stringify(ticket))
  return ticket
}

function inspect(db: DatabaseSync, owner: number, task: string) {
  const row = db
    .prepare(
      `SELECT t.*,w.kind FROM tasks t JOIN projects p ON p.id=t.project
    LEFT JOIN event_work w ON t.id=w.task WHERE t.id=? AND t.isGroup=0 AND p.owner=?`,
    )
    .get(task, owner)
  if (!row) throw new ProjectError(409,"原任务不可写，请核对项目权限或关闭事项")
  if (row.cancelled) throw new ProjectError(409,"原任务已取消，请先恢复任务再重试，或关闭事项")
  if (row.assignee!==owner) throw new ProjectError(409,"原任务已转派，请先确认负责人。恢复本人负责后可重试，或关闭事项")
  checkPhase(db, String(row.project))
  return row
}

export function verifyTicket(db: DatabaseSync, owner: number, t: Ticket) {
  const row = inspect(db, owner, t.task)
  if (row.project !== t.project || row.progress === 100) throw new ProjectError(409, "原任务已变化")
}

export function register(db: DatabaseSync, owner: number, r: Registration) {
  const ticket = once(db, owner, "register/" + r.run, r, () => {
    const linked = db.prepare("SELECT task,digest FROM routing_tasks WHERE owner=? AND item=?").get(owner, r.item)
    const old = linked ?? db.prepare("SELECT task FROM event_bindings WHERE owner=? AND business=?").get(owner, r.business)
    const row = old && inspect(db, owner, String(old.task))
    let split = false
    if (row && r.project && row.project !== r.project && row.progress !== 100 && !linked) {
      checkPhase(db, r.project)
      const target = db.prepare("SELECT name,revision FROM projects WHERE owner=? AND id=?").get(owner, r.project)
      if (!target) throw new ProjectError(409, "目标项目不可写")
      const detail: Destination = {
        task: String(row.id),
        revision: Number(row.revision),
        title: String(row.title),
        from: String(db.prepare("SELECT name FROM projects WHERE id=?").get(row.project!)!.name),
        project: r.project,
        to: String(target.name),
        targetRevision: Number(target.revision),
        publicTitle: r.title,
      }
      if (!r.decision || JSON.stringify(r.decision.expected) !== JSON.stringify(detail)) throw new DestinationConflict(detail)
      split = r.decision.choice === "split"
    } else if (r.decision) throw new ProjectError(409, "原绑定已变化，请重新核对")
    if (linked && row && r.project && row.project !== r.project && linked.digest !== "reuse/" + r.project)
      throw new ProjectError(409, "已有任务归属不一致，请核对")
    if (linked && row?.progress === 100) throw new ProjectError(409, "原任务已结束，请先核对")
    const created = split || !row || row.progress === 100
    let task = String(old?.task),
      project = String(row?.project)
    if (created) {
      task = randomUUID()
      project = r.project ?? String(db.prepare("SELECT project FROM event_inboxes WHERE owner=?").get(owner)?.project ?? "")
      if (!project) {
        project = randomUUID()
        db.prepare("INSERT INTO projects(id,name,owner) VALUES(?,?,?)").run(project, "事件收件箱", owner)
        db.prepare("INSERT INTO event_inboxes VALUES(?,?)").run(owner, project)
      }
      if (!db.prepare("SELECT id FROM projects WHERE id=? AND owner=?").get(project, owner))
        throw new ProjectError(409, "无法向所选项目写入")
      checkPhase(db, project)
      db.prepare(
        `INSERT INTO tasks(id,project,title,description,start,due,priority,assignee,createdAt)
        VALUES(?,?,?,?,'','','normal',?,?)`,
      ).run(task, project, r.title.slice(0, 100), r.goal === "draft" ? "生成草稿" : "由本人确认交付", owner, Date.now())
      db.prepare("UPDATE projects SET revision=revision+1 WHERE id=?").run(project)
      db.prepare("INSERT INTO event_work(task,previous,kind) VALUES(?,?,?)").run(task, old?.task ?? null, r.goal)
    }
    // An old item's follow-up must never switch the thread back after an explicit split.
    db.prepare(
      "INSERT INTO event_bindings VALUES(?,?,?) ON CONFLICT(owner,business) " +
        (linked ? "DO NOTHING" : "DO UPDATE SET task=excluded.task"),
    ).run(owner, r.business, task)
    if (!linked)
      db.prepare("INSERT INTO routing_tasks VALUES(?,?,?,?)").run(
        owner,
        r.item,
        task,
        r.decision?.choice === "reuse" ? "reuse/" + r.project : "event",
      )
    event(
      db,
      project,
      task,
      owner,
      "事件中枢",
      created ? "创建任务" : "关联事件",
      r.goal === "triage" ? "待分诊" : "已登记，等待处理",
    )
    return {
      task,
      project,
      kind: created ? r.goal : String(row?.kind ?? "existing"),
      created,
      revision: created ? 1 : Number(row?.revision),
    }
  })
  verifyTicket(db, owner, ticket)
  return ticket
}

export function record(db: DatabaseSync, owner: number, r: Result) {
  return once(db, owner, "result/" + r.run, r, () => {
    const t = r.ticket
    const row = inspect(db, owner, t.task)
    if (row.project !== t.project) throw new ProjectError(409, "任务归属已变化")
    const archive = t.created && t.kind === "triage" && r.status === "ignored"
    const draft = t.kind === "draft" && t.revision===1 && r.status === "completed" && r.draft &&
      (t.created || db.prepare("SELECT count(*) n FROM routing_tasks WHERE owner=? AND task=?").get(owner,t.task)?.n===1)
    const finish = (archive || draft) && row.revision === t.revision && row.progress === 0 && !row.blockedAt
    const labels: Record<string, string> = {
      decision: "待本人决定",
      blocked: "处理受阻，请核实",
      waiting: "等待复查",
      queued: "继续跟进",
      ignored: "无需跟进",
      completed: "助手已交稿，待本人确认交付",
      closed: "已停止跟进",
    }
    if (finish) {
      db.prepare("UPDATE tasks SET progress=100,completedAt=?,revision=revision+1,eventArchived=? WHERE id=?").run(
        Date.now(),
        Number(archive),
        t.task,
      )
    }
    if (t.kind === "triage" && !archive) db.prepare("UPDATE event_work SET kind='follow' WHERE task=?").run(t.task)
    if (r.body) db.prepare("INSERT INTO event_results VALUES(?,?,?,?,?)").run(owner, t.task, r.run, Date.now(), r.body)
    if (r.body && r.content) db.prepare("INSERT INTO event_content(owner,task,op,body,evidence) VALUES(?,?,?,?,?)")
      .run(owner,t.task,r.run,r.content.body,r.content.evidence ?? null)
    event(
      db,
      t.project,
      t.task,
      owner,
      "事件中枢",
      "处理进展",
      finish ? (archive ? "分诊归档" : "草稿已生成") : (labels[r.status] ?? "执行结果待核实"),
    )
    return { ...t, archived: !!(finish && archive) }
  })
}

import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { phaseNames, type ProjectPhase } from "./project-contract.js"

export class ProjectError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}
export function missing(): never {
  throw new ProjectError(404, "项目或任务不存在，或无权操作")
}
export function conflict(): never {
  throw new ProjectError(409, "内容已更新，请刷新后重试")
}
export function invalid(message: string): never {
  throw new ProjectError(400, message)
}
export function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw)
  if (!result.success) return invalid("请检查输入内容和版本号")
  return result.data
}

export const revision = z.int().positive()
export const date = z.union([z.literal(""), z.iso.date().refine((d) => d >= "1900-01-01")])
export const accessSQL = "assignee=? AND cancelled=0 AND isGroup=0 AND eventArchived=0"
export const visibleSQL = "owner=? OR id IN (SELECT project FROM tasks WHERE " + accessSQL + ")"

// Empty strings represent absent dates on the wire and in the original STRICT tables.
// Preserve old IDs, NOT NULL constraints and receipt history in a single migration.
export function migrate(db: DatabaseSync) {
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version)
  if (version > 2) throw Error("unsupported_project_schema")
  if (version >= 1) return
  db.exec(`BEGIN IMMEDIATE;
  ALTER TABLE projects ADD COLUMN phase TEXT NOT NULL DEFAULT 'planning';
  ALTER TABLE projects ADD COLUMN previous TEXT NOT NULL DEFAULT 'planning';
  ALTER TABLE projects ADD COLUMN goal TEXT NOT NULL DEFAULT '';
  ALTER TABLE projects ADD COLUMN criteria TEXT NOT NULL DEFAULT '';
  ALTER TABLE projects ADD COLUMN target TEXT NOT NULL DEFAULT '';
  ALTER TABLE tasks ADD COLUMN parent TEXT REFERENCES tasks(id);
  ALTER TABLE tasks ADD COLUMN isGroup INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN milestone INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN originalDue TEXT NOT NULL DEFAULT '';
  ALTER TABLE tasks ADD COLUMN ongoing INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN startedAt INTEGER;
  ALTER TABLE tasks ADD COLUMN blockedAt INTEGER;
  ALTER TABLE tasks ADD COLUMN reason TEXT NOT NULL DEFAULT '';
  ALTER TABLE tasks ADD COLUMN undo TEXT;
  ALTER TABLE tasks ADD COLUMN lastProgress INTEGER NOT NULL DEFAULT 0;
  UPDATE tasks SET ongoing=1 WHERE progress>0;
  UPDATE projects SET phase='active' WHERE id IN (SELECT project FROM tasks WHERE ongoing=1);
  CREATE TABLE project_events(id INTEGER PRIMARY KEY,project TEXT NOT NULL,task TEXT,title TEXT NOT NULL,
    actor TEXT NOT NULL,source TEXT NOT NULL,action TEXT NOT NULL,detail TEXT NOT NULL,at INTEGER NOT NULL) STRICT;
  CREATE INDEX events_page ON project_events(project,id);
  CREATE INDEX task_events ON project_events(task,id);
  CREATE TABLE project_versions(id TEXT PRIMARY KEY,latest INTEGER NOT NULL) STRICT;
  CREATE TABLE project_files(id TEXT NOT NULL,version INTEGER NOT NULL,project TEXT NOT NULL REFERENCES projects(id),
    scope TEXT NOT NULL,name TEXT NOT NULL,body BLOB NOT NULL,url TEXT NOT NULL,author TEXT NOT NULL,at INTEGER NOT NULL,
    PRIMARY KEY(id,version)) STRICT;
  CREATE TABLE project_links(project TEXT NOT NULL,task TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,
    adopted INTEGER NOT NULL DEFAULT 0,event INTEGER,PRIMARY KEY(task,id,version),
    FOREIGN KEY(id,version) REFERENCES project_files(id,version)) STRICT;
  CREATE INDEX files_progress ON project_links(project,event);
  CREATE INDEX files_project ON project_links(project,task);
  CREATE TABLE project_requests(member INTEGER NOT NULL,request TEXT NOT NULL,digest TEXT NOT NULL,result TEXT NOT NULL,
    PRIMARY KEY(member,request)) STRICT;
  PRAGMA user_version=1;
  COMMIT;`)
}

export function event(
  db: DatabaseSync,
  project: string,
  task: string | null,
  actor: number,
  source: string,
  action: string,
  detail = "",
) {
  const title = task ? db.prepare("SELECT title FROM tasks WHERE project=? AND id=?").get(project, task)?.title : ""
  return Number(
    db
      .prepare(
        `INSERT INTO project_events(project,task,title,actor,source,action,detail,at)
    VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(project, task, title ?? "", String(actor), source, action, detail, Date.now()).lastInsertRowid,
  )
}
export function checkPhase(db: DatabaseSync, project: string) {
  const phase = db.prepare("SELECT phase FROM projects WHERE id=?").get(project)?.phase
  if (phase !== "planning" && phase !== "active") throw new ProjectError(409, "项目当前不可修改，请先恢复或重开项目")
}
export function validateSchedule(start: string, due: string, marked: boolean) {
  if (start > due) invalid("请检查起止日期")
  if (marked && !due) invalid("里程碑需要截止日")
}
export const progressInput = z.strictObject({
  revision,
  progress: z.int().min(0).max(100).optional(),
  action: z.enum(["start", "block", "resolve", "undo", "reopen"]).optional(),
  note: z.string().trim().max(2000).optional(),
  attachments: z
    .array(z.strictObject({ id: z.uuid(), version: revision }))
    .max(2000)
    .optional(),
})
export function updateProgress(db: DatabaseSync, id: string, actor: number, source: string, body: unknown) {
  const { revision: rev, action, note = "", progress, attachments = [] } = parse(progressInput, body)
  const row = db.prepare("SELECT * FROM tasks WHERE id=? AND " + accessSQL).get(id, actor)
  if (!row) missing()
  if (row.revision !== rev) conflict()
  const project = String(row.project)
  checkPhase(db, project)
  if (!action && !note && progress === undefined) invalid("请记录进展或更新状态")
  if (action && progress !== undefined && (progress === 100 || (action !== "block" && action !== "resolve")))
    invalid("请单独提交完成或状态变更")
  if (attachments.length && !note && progress === undefined) invalid("请填写进展再关联资料")
  const old = {
    progress: Number(row.progress),
    ongoing: Number(row.ongoing),
    blockedAt: row.blockedAt as number | null,
    reason: String(row.reason),
  }
  const now = Date.now()
  let next = { ...old },
    undo: string | null = null,
    last = Number(row.lastProgress),
    started = row.startedAt
  let label = "记录进展"
  const done = old.progress === 100
  if (action === "undo") {
    if (!row.undo || !done) conflict()
    next = z
      .object({ progress: z.int().min(0).max(99), ongoing: z.int(), blockedAt: z.int().nullable(), reason: z.string() })
      .parse(JSON.parse(String(row.undo)))
    label = "撤销完成"
  } else if (action === "reopen" || (done && progress !== undefined && progress < 100)) {
    if (!done) conflict()
    next.progress = progress ?? last
    next.ongoing = 1
    label = "重开任务"
  } else if (progress === 100) {
    if (done) return { ok: true }
    last = old.progress
    undo = JSON.stringify(old)
    next = { progress: 100, ongoing: 1, blockedAt: null, reason: "" }
    label = row.milestone ? "完成任务并达成里程碑" : "完成任务"
  } else {
    if (done) conflict()
    if (progress !== undefined) {
      next.progress = progress
      if (progress > 0) next.ongoing = 1
    }
    if (action === "block") {
      next.blockedAt ??= now
      next.reason = note
      label = "遇到困难"
    } else if (action === "resolve") {
      if (!old.blockedAt) conflict()
      next.blockedAt = null
      next.reason = ""
      label = "已解决"
    } else {
      if (action === "start") {
        started ??= now
        label = "开始任务"
      }
      if (action || note || next.progress) next.ongoing = 1
    }
  }
  db.prepare(
    `UPDATE tasks SET progress=?,ongoing=?,blockedAt=?,reason=?,startedAt=?,completedAt=?,
    lastProgress=?,undo=?,revision=revision+1 WHERE id=?`,
  ).run(
    next.progress,
    next.ongoing,
    next.blockedAt,
    next.reason,
    started ?? null,
    next.progress === 100 ? now : null,
    last,
    undo,
    id,
  )
  if (next.ongoing) db.prepare("UPDATE projects SET phase='active' WHERE id=? AND phase='planning'").run(project)
  const diff = next.progress !== old.progress ? old.progress + "% → " + next.progress + "%" : ""
  const eventId = event(db, project, id, actor, source, label, [diff, note].filter(Boolean).join(" · "))
  // Bind the exact versions already attached to this task within the progress transaction.
  if (attachments.length) {
    const bind = db.prepare(
      "UPDATE project_links SET event=? WHERE project=? AND task=? AND id=? AND version=? AND event IS NULL",
    )
    for (const file of attachments) {
      if (bind.run(eventId, project, id, file.id, file.version).changes !== 1)
        throw new ProjectError(409, "附件已变化，请取消本次关联后重试")
    }
  }
  return { ok: true, eventId }
}

export const lastActivitySQL =
  "SELECT coalesce(max(id),0) FROM project_events WHERE project=projects.id AND action NOT IN ('下载资料','预览资料')"

export function transition(db: DatabaseSync, id: string, actor: number, body: unknown) {
  const {
    revision: rev,
    activity,
    action,
    text = "",
  } = parse(
    z.strictObject({
      revision,
      activity: z.int().nonnegative().optional(),
      action: z.enum(["close", "pause", "resume", "terminate", "reopen", "note"]),
      text: z.string().trim().max(2000).optional(),
    }),
    body,
  )
  const row = db
    .prepare(`SELECT phase,previous,revision,(${lastActivitySQL}) activity FROM projects WHERE id=? AND owner=?`)
    .get(id, actor)
  if (!row) missing()
  if (rev !== row.revision || (activity !== undefined && activity !== row.activity)) conflict()
  const phase = row.phase as ProjectPhase
  let next: ProjectPhase = phase
  if (action === "resume" && phase === "paused") next = row.previous as ProjectPhase
  else if (action === "reopen" && phase === "closed") next = "active"
  else if (action === "terminate" && ["planning", "active", "paused"].includes(phase)) {
    next = "terminated"
    db.prepare("UPDATE tasks SET cancelled=1,revision=revision+1 WHERE project=? AND progress<100 AND isGroup=0").run(id)
  } else {
    checkPhase(db, id)
    if (action === "pause") next = "paused"
    else if (action === "close") {
      const stats = db
        .prepare(`WITH active AS (SELECT id,parent,isGroup,progress FROM tasks WHERE project=? AND cancelled=0 AND eventArchived=0)
          SELECT min(CASE WHEN isGroup=0 THEN progress
            WHEN EXISTS (SELECT 1 FROM active child WHERE child.parent=t.id AND child.isGroup=0) THEN 100
            ELSE 0 END) low FROM active t`)
        .get(id)
      if (stats?.low !== 100) throw new ProjectError(409, "请先完成项目中的有效任务")
      next = "closed"
    } else if (action !== "note" || !text) invalid("请检查项目操作")
  }
  db.prepare("UPDATE projects SET phase=?,previous=?,revision=revision+1 WHERE id=?").run(next, phase, id)
  event(db, id, null, actor, "页面", action === "note" ? "记录进展" : phaseNames[phase] + " → " + phaseNames[next], text)
  return { ok: true }
}

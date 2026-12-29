import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { changeFile } from "./project-files.js"
import { conflict, missing, parse } from "./project-state.js"

// Only the owner can see the correspondence between a private draft and a shared file.
export const publicationSchema = `CREATE TABLE IF NOT EXISTS event_publications(
  owner INTEGER,task TEXT,op TEXT,file TEXT,version INTEGER,PRIMARY KEY(owner,task,op));
CREATE TABLE IF NOT EXISTS event_content(
  owner INTEGER,task TEXT,op TEXT,body TEXT NOT NULL,evidence TEXT,sharedEvidence INTEGER,PRIMARY KEY(owner,task,op))`

function scope(db: DatabaseSync, owner: number, task: string) {
  const row = db
    .prepare(
      `SELECT t.project,t.revision,p.revision projectRevision,p.phase,t.cancelled FROM tasks t JOIN projects p ON p.id=t.project
    WHERE t.id=? AND p.owner=? AND t.assignee=? AND t.isGroup=0 AND t.eventArchived=0`,
    )
    .get(task, owner, owner)
  if (!row) missing()
  const latest = db.prepare("SELECT count(*) n,max(rowid) last FROM event_results WHERE owner=? AND task=?").get(owner, task)!
  const files = db
    .prepare(
      `SELECT l.id,l.version,l.adopted FROM project_links l
    WHERE l.project=? AND l.task=? AND l.id IN (SELECT file FROM event_publications WHERE owner=? AND task=?) ORDER BY l.id,l.version`,
    )
    .all(row.project!, task, owner, task)
  return {
    project: String(row.project),
    total: Number(latest.n),
    writable: !row.cancelled && ["planning", "active"].includes(String(row.phase)),
    revision: createHash("sha256")
      .update(JSON.stringify([row, latest, files]))
      .digest("hex"),
  }
}

export function versions(db: DatabaseSync, owner: number, task: string, query: unknown) {
  const { page } = parse(z.strictObject({ page: z.coerce.number().int().min(1).max(100000).default(1) }), query)
  const state = scope(db, owner, task)
  const offset = (page - 1) * 20
  const items = db
    .prepare(
      `SELECT r.op,coalesce(c.body,r.body) body,c.evidence,c.sharedEvidence,r.created,l.adopted,l.version sharedVersion FROM event_results r
    LEFT JOIN event_content c ON c.owner=r.owner AND c.task=r.task AND c.op=r.op
    LEFT JOIN event_publications a ON a.owner=r.owner AND a.task=r.task AND a.op=r.op
    LEFT JOIN project_links l ON l.task=a.task AND l.id=a.file AND l.version=a.version
    WHERE r.owner=? AND r.task=? ORDER BY r.rowid DESC LIMIT 20 OFFSET ?`,
    )
    .all(owner, task, offset)
    .map((item, i) => ({ ...item, op:String(item.op), version: state.total - offset - i, adopted: !!item.adopted }))
  return { ...state, items, page }
}

export function adopt(db: DatabaseSync, owner: number, author: string, task: string, input: unknown) {
  const command = parse(
    z.strictObject({ op: z.uuid(), includeEvidence: z.boolean().optional(), revision: z.string().length(64) }),
    input,
  )
  const state = scope(db, owner, task)
  const row = db
    .prepare(
      `SELECT coalesce(c.body,r.body) body,c.evidence,c.sharedEvidence,l.id,l.version,l.adopted FROM event_results r
    LEFT JOIN event_content c ON c.owner=r.owner AND c.task=r.task AND c.op=r.op
    LEFT JOIN event_publications a ON a.owner=r.owner AND a.task=r.task AND a.op=r.op
    LEFT JOIN project_links l ON l.task=a.task AND l.id=a.file AND l.version=a.version
    WHERE r.owner=? AND r.task=? AND r.op=?`,
    )
    .get(owner, task, command.op)
  if (!row) missing()
  const include = !!command.includeEvidence && !!row.evidence
  if (row.sharedEvidence != null && !!row.sharedEvidence !== include) conflict()
  if (row.adopted) return { ok: true }
  if (command.revision !== state.revision || !state.writable) conflict()
  let file = { id: String(row.id), version: Number(row.version) }
  if (!row.id) {
    const previous = db
      .prepare(
        `SELECT l.id,l.version FROM project_links l WHERE l.project=? AND l.task=?
      AND l.id IN (SELECT file FROM event_publications WHERE owner=? AND task=?) ORDER BY l.version DESC LIMIT 1`,
      )
      .get(state.project, task, owner, task)
    const uploaded = changeFile(db, state.project, owner, author, {
      action: "upload",
      task,
      name: "事件成果.txt",
      data: Buffer.from(String(row.body) + (include ? "\n\n依据：" + row.evidence : "")).toString("base64"),
      previous,
    })
    if (!uploaded.id || !uploaded.version) conflict()
    db.prepare("UPDATE event_content SET sharedEvidence=? WHERE owner=? AND task=? AND op=?").run(
      Number(include),
      owner,
      task,
      command.op,
    )
    file = { id: uploaded.id, version: uploaded.version }
    db.prepare("INSERT OR REPLACE INTO event_publications VALUES(?,?,?,?,?)").run(
      owner,
      task,
      command.op,
      file.id,
      file.version,
    )
  }
  return changeFile(db, state.project, owner, author, { action: "adopt", task, ...file })
}

// Resolve only the latest private version of tasks still assigned to this owner.
export function deliveryTargets(db: DatabaseSync, owner: number, ops: string[]) {
  if (!ops.length)
    return new Map<string, { task: string; snippet: string; version: number; editable: boolean; finished: boolean }>()
  const rows = db
    .prepare(
      `SELECT r.op,r.task,t.progress,p.phase,substr(coalesce(c.body,r.body),1,120) snippet,
    (SELECT count(*) FROM event_results v WHERE v.owner=r.owner AND v.task=r.task) version
    FROM event_results r JOIN tasks t ON t.id=r.task JOIN projects p ON p.id=t.project
    LEFT JOIN event_content c ON c.owner=r.owner AND c.task=r.task AND c.op=r.op
    WHERE r.owner=? AND t.assignee=r.owner AND p.owner=r.owner AND t.isGroup=0 AND NOT t.cancelled AND NOT t.eventArchived
      AND r.op IN (SELECT value FROM json_each(?))
      AND r.rowid=(SELECT max(v.rowid) FROM event_results v WHERE v.owner=r.owner AND v.task=r.task)`,
    )
    .all(owner, JSON.stringify(ops))
  return new Map(
    rows.map((r) => [
      String(r.op),
      {
        task: String(r.task),
        snippet: String(r.snippet),
        version: Number(r.version),
        finished: r.progress === 100,
        editable: r.progress !== 100 && (r.phase === "active" || r.phase === "planning"),
      },
    ]),
  )
}

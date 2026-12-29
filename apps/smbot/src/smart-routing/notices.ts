import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { RoutingError, hashText } from "./models.js"
import { statement } from "./statements.js"

// The durable source of truth is still the pending question. A replacement id must
// never inherit a dismissal, snooze or delivery acknowledgement for the old facts.
export const NOTICE_SCHEMA = `
CREATE TABLE IF NOT EXISTS sr_notices (
  id TEXT PRIMARY KEY REFERENCES smart_routing_attention(id) ON DELETE CASCADE ON UPDATE CASCADE,
  due REAL, shown TEXT, dismissed INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS sr_notice_changed AFTER UPDATE OF id ON smart_routing_attention
WHEN OLD.id<>NEW.id BEGIN
  DELETE FROM sr_notices WHERE id IN (OLD.id,NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS sr_notice_done AFTER UPDATE OF status ON smart_routing_attention
WHEN NEW.status<>'pending' BEGIN
  DELETE FROM sr_notices WHERE id=NEW.id;
END;`

export const noticeAction = z.strictObject({
  action: z.enum(["shown", "dismiss", "quarter", "hour", "tomorrow"]),
  surface: z.enum(["chat", "workspace"]),
  generation: z.number().nullable(),
})
type Action = z.infer<typeof noticeAction>

const pending = ` FROM smart_routing_attention a JOIN smart_routing_runs r ON r.id=a.run_id AND r.owner_id=a.owner_id
  LEFT JOIN sr_notices n ON n.id=a.id
  WHERE a.owner_id=? AND a.status='pending' AND r.attention IN ('needed','urgent') AND coalesce(n.dismissed,0)=0`

export function noticeState(db: DatabaseSync, owner: number, now: number) {
  const rows = statement(
    db,
    `SELECT a.id,n.due,count(*) OVER () total,
    (r.attention='urgent' OR r.reason='task_conflict') IS TRUE urgent ` +
      pending +
      `
    AND COALESCE(n.due, a.updated_at + CASE WHEN r.attention='urgent' OR r.reason='task_conflict' THEN 0 ELSE 300000 END)<=?
    ORDER BY urgent DESC,a.updated_at,a.id LIMIT 10`,
  ).all(owner, now)
  const ready = rows.map(row => ({
    id: String(row.id),
    urgent: !!row.urgent,
    generation: row.due === null ? null : Number(row.due),
  }))
  const total = Number(rows[0]?.total ?? 0)
  return { version: hashText(JSON.stringify({ total, ready })), total, ready }
}

export function recordNotice(db: DatabaseSync, owner: number, id: string, input: Action, now: number) {
  const row = statement(
    db,
    "SELECT a.run_id run,r.item_id item,n.due,n.shown,a.updated_at updated,r.attention,r.reason" + pending + " AND a.id=?",
  ).get(owner, id)
  if (
    !row ||
    (row.due ?? null) !== input.generation ||
    (row.due !== null
      ? Number(row.due)
      : Number(row.updated) + (row.attention === "urgent" || row.reason === "task_conflict" ? 0 : 300_000)) > now
  )
    throw new RoutingError(409, "notice_changed", "提醒已变化，请查看最新待办")
  const shown = input.action === "shown"
  if (shown && row.shown) return
  const minutes = { quarter: 15, hour: 60, tomorrow: 1440, dismiss: 0, shown: 0 }[input.action]
  const due = minutes ? now + minutes * 60_000 : null
  // An initial display must not change the generation of the controls on screen.
  if (shown) {
    db.prepare("INSERT INTO sr_notices(id,shown) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET shown=excluded.shown").run(
      id,
      input.surface,
    )
  } else {
    db.prepare("INSERT OR REPLACE INTO sr_notices(id,due,dismissed) VALUES(?,?,?)").run(id, due, Number(!minutes))
  }
  if (row.item)
    db.prepare("INSERT INTO sr_steps(owner,item,run,kind,at,detail) VALUES(?,?,?,?,?,?)").run(
      owner,
      row.item,
      row.run!,
      shown ? "已展示提醒" : minutes ? "稍后提醒" : "收起提醒",
      now,
      shown ? (input.surface === "chat" ? "超级助理对话" : "工作区右下角") : minutes ? minutes + " 分钟后" : "保留待办",
    )
}

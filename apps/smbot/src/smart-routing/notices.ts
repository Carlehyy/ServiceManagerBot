import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { RoutingError, hashText } from "./models.js"
import { statement } from "./statements.js"

// The durable source of truth is still the pending question. A replacement id must
// never inherit a dismissal, snooze or delivery acknowledgement for the old facts.
export const NOTICE_SCHEMA = `
CREATE TABLE IF NOT EXISTS sr_notice_preferences (
  owner INTEGER PRIMARY KEY, auto_open INTEGER NOT NULL CHECK(auto_open IN (0,1)),
  revision INTEGER NOT NULL, through INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sr_popup_leases (
  owner INTEGER PRIMARY KEY REFERENCES sr_notice_preferences(owner) ON DELETE CASCADE,
  lease TEXT NOT NULL, id TEXT NOT NULL, generation REAL, expires INTEGER NOT NULL, presented INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sr_deliveries(
  op TEXT PRIMARY KEY REFERENCES smart_routing_runs(id) ON DELETE CASCADE,owner INTEGER NOT NULL,item TEXT NOT NULL,task TEXT NOT NULL,project TEXT NOT NULL,
  created INTEGER NOT NULL,due INTEGER NOT NULL,seen INTEGER,received INTEGER,urgent INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS sr_delivery_pending ON sr_deliveries(owner,received,due);
CREATE TABLE IF NOT EXISTS sr_notice_views (
  id TEXT PRIMARY KEY REFERENCES smart_routing_attention(id) ON DELETE CASCADE, opened INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS sr_view_reset BEFORE UPDATE OF id ON smart_routing_attention
WHEN OLD.id<>NEW.id BEGIN DELETE FROM sr_notice_views WHERE id=OLD.id; END;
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
  action: z.enum(["shown", "opened", "dismiss", "quarter", "hour", "tomorrow"]),
  surface: z.enum(["chat", "workspace", "employee", "team", "mobile"]),
  generation: z.number().nullable(),
})
type Action = z.infer<typeof noticeAction>

const account = z.strictObject({ memberId: z.number().int().positive(), revision: z.number().int().nonnegative() })
export const noticeSettings = account.extend({ autoOpen: z.boolean() })
export const noticeClaim = z.union([
  account.extend({ action: z.literal("reserve"), version: z.string().min(1).max(128), after: z.int().nonnegative().default(0) }),
  account.extend({ action: z.enum(["presented", "release"]), lease: z.uuid(), surface: noticeAction.shape.surface }),
])

export function noticePreference(db: DatabaseSync, owner: number) {
  const row = statement(db, "SELECT * FROM sr_notice_preferences WHERE owner=?").get(owner)
  return { autoOpen: row?.auto_open === 1, revision: Number(row?.revision ?? 0), through: Number(row?.through ?? 0) }
}

export function saveNoticePreference(db: DatabaseSync, owner: number, revision: number, autoOpen: boolean, now: number) {
  if (noticePreference(db, owner).revision !== revision)
    throw new RoutingError(409, "settings_changed", "提醒设置已在其他页面修改，请核对后重试")
  db.prepare(`INSERT INTO sr_notice_preferences(owner,auto_open,revision,through) VALUES(?,?,?,?)
    ON CONFLICT(owner) DO UPDATE SET auto_open=excluded.auto_open,revision=excluded.revision,through=excluded.through`)
    .run(owner, Number(autoOpen), revision + 1, now)
  db.prepare("DELETE FROM sr_popup_leases WHERE owner=?").run(owner)
  return { autoOpen, revision: revision + 1 }
}

const pending = ` FROM smart_routing_attention a JOIN smart_routing_runs r ON r.id=a.run_id AND r.owner_id=a.owner_id
  LEFT JOIN sr_notices n ON n.id=a.id
  WHERE a.owner_id=? AND a.status='pending' AND r.attention IN ('needed','urgent','first') AND coalesce(n.dismissed,0)=0`

export function noticeState(db: DatabaseSync, owner: number, now: number, after = 0) {
  const rows = statement(
    db,
    `SELECT a.id,n.due,a.updated_at at,a.title,EXISTS(SELECT 1 FROM sr_notice_views v WHERE v.id=a.id) opened,count(*) OVER () total,
    COALESCE(n.due, a.updated_at+CASE WHEN r.attention='needed' AND coalesce(r.reason,'')<>'task_conflict' THEN 300000 ELSE 0 END) eligible,
    (r.reason='task_conflict' OR EXISTS(
      SELECT 1 FROM sr_items i WHERE i.id=r.item_id AND i.owner_id=a.owner_id AND i.current_run=r.id AND i.status='decision'
    ) OR (r.item_id IS NULL AND a.options_json<>'[]')) IS TRUE decision,
    (r.attention='urgent' OR r.reason='task_conflict') IS TRUE urgent ` +
      pending +
      `
    AND eligible<=?
    ORDER BY urgent DESC,opened,a.updated_at DESC,a.rowid DESC`,
  ).all(owner, now)
  const ready = rows.map((row) => ({
    id: String(row.id),
    title: String(row.title),
    at: Number(row.at),
    opened: !!row.opened,
    decision: !!row.decision,
    urgent: !!row.urgent,
    generation: row.due === null ? null : Number(row.due),
  }))
  const total = Number(rows[0]?.total ?? 0)
  const delivered = statement(
    db,
    `SELECT d.op,d.task,d.project,d.item,d.created,d.due,d.urgent,d.seen,i.title,i.agent_name agent
    FROM sr_deliveries d JOIN sr_items i ON i.id=d.item AND i.current_run=d.op AND i.owner_id=d.owner
    WHERE d.owner=? AND d.received IS NULL AND d.due<=? AND i.status='completed'
    ORDER BY d.urgent DESC,d.seen IS NOT NULL,d.created DESC`,
  ).all(owner, now)
  const { through, ...preference } = noticePreference(db, owner)
  const leased = preference.autoOpen && statement(db, "SELECT 1 FROM sr_popup_leases WHERE owner=? AND expires>?").get(owner, now)
  const candidate = preference.autoOpen && !leased
    ? rows.find(row => row.decision && Number(row.eligible) > Math.max(through, after) && (!row.opened || row.due !== null))
    : undefined
  const popup = candidate ? String(candidate.id) : null
  const version = hashText(JSON.stringify({ ready, delivered, preference, popup }))
  return { version, total, ready, delivered, preference, popup }
}

// Serialized by the store transaction. Only the winner gets the lease id. Other
// feeds see popup=null until release/expiry, so a lost HTTP response is recoverable.
export function claimNotice(db: DatabaseSync, owner: number, input: z.infer<typeof noticeClaim>, now: number) {
  const none = { popup: null }
  const preference = noticePreference(db, owner)
  if (!preference.autoOpen || preference.revision !== input.revision) return none
  if (input.action === "reserve") {
    const state = noticeState(db, owner, now, input.after)
    const row = state.ready.find(n => n.id === state.popup)
    if (!row || state.version !== input.version) return none
    const lease = randomUUID()
    const ttl = 8000
    db.prepare("INSERT OR REPLACE INTO sr_popup_leases(owner,lease,id,generation,expires,presented) VALUES(?,?,?,?,?,0)")
      .run(owner, lease, row.id, row.generation, now + ttl)
    return { popup: row.id, lease, ttl }
  }
  const held = statement(db, "SELECT * FROM sr_popup_leases WHERE owner=? AND lease=? AND expires>?")
    .get(owner, input.lease, now)
  if (!held) return none
  if (input.action === "release") {
    db.prepare("DELETE FROM sr_popup_leases WHERE owner=?").run(owner)
    if (!held.presented) return none
  } else {
    if (!held.presented) {
      const id = String(held.id)
      const row = noticeState(db, owner, now).ready.find(n => n.id === id)
      if (!row?.decision || row.generation !== held.generation || (row.opened && row.generation === null)) {
        db.prepare("DELETE FROM sr_popup_leases WHERE owner=?").run(owner)
        return none
      }
      recordNotice(db, owner, id, { action: "opened", generation: row.generation, surface: input.surface }, now)
    }
    db.prepare("UPDATE sr_popup_leases SET presented=1,expires=? WHERE owner=?").run(now + 30000, owner)
  }
  // While a decision is on screen, additional arrivals join its queue. Never
  // mark the other questions as opened. Unconfirmed releases stop above.
  db.prepare("UPDATE sr_notice_preferences SET through=? WHERE owner=?").run(now, owner)
  return { popup: input.action === "release" ? null : held.id }
}

export function recordNotice(db: DatabaseSync, owner: number, id: string, input: Action, now: number) {
  const row = statement(
    db,
    "SELECT a.run_id run,r.item_id item,n.due,n.shown,a.updated_at updated,r.attention,r.reason" + pending + " AND a.id=?",
  ).get(owner, id)
  if (!row || (row.due ?? null) !== input.generation || (row.due !== null ? Number(row.due) : Number(row.updated)+(row.attention==="needed"&&row.reason!=="task_conflict"?300000:0)) > now)
    throw new RoutingError(409, "notice_changed", "提醒已变化，请查看最新待办")
  const surface = {
    chat: "超级助理对话", workspace: "工作区右下角", employee: "数字员工对话", team: "团队沟通", mobile: "底部导航上方",
  }[input.surface]
  if (input.action === "opened") {
    const result = db.prepare("INSERT OR IGNORE INTO sr_notice_views VALUES(?,?)").run(id, now)
    if (result.changes && row.item)
      db.prepare("INSERT INTO sr_steps(owner,item,run,kind,at,detail) VALUES(?,?,?,'查看提醒',?,?)").run(
        owner,
        row.item,
        row.run!,
        now,
        surface,
      )
    return
  }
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
      shown ? surface : minutes ? minutes + " 分钟后" : "保留待办",
    )
}

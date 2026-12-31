import { readProfile } from "./telemetry.js"
import { reasonText } from "./models.js"
import type { DatabaseSync } from "node:sqlite"

const eventTable = `CREATE TABLE smart_routing_events (
  id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, source TEXT NOT NULL, event_id TEXT NOT NULL,
  digest TEXT NOT NULL, payload_json TEXT NOT NULL, received_at REAL NOT NULL,
  channel TEXT NOT NULL DEFAULT '', UNIQUE(owner_id, channel, source, event_id))`

/** Called inside the exclusive upgrade transaction, with foreign keys checked before commit.
 * The durable index has no cascading dependency on the short-lived payload or credentials. */
export function upgradeLedger(db: DatabaseSync) {
  if (
    !db
      .prepare("PRAGMA table_info(smart_routing_events)")
      .all()
      .some(c => c.name === "channel")
  ) {
    db.exec(eventTable.replace("smart_routing_events", "sr_new_events"))
    db.exec(`INSERT INTO sr_new_events SELECT e.*, coalesce(c.key_id,'') FROM smart_routing_events e
      LEFT JOIN sr_event_channels c ON e.id=c.event_ref;
      DROP TABLE smart_routing_events;
      ALTER TABLE sr_new_events RENAME TO smart_routing_events;
      CREATE INDEX idx_sr_owner_intake ON smart_routing_events(owner_id,received_at,source);
      CREATE INDEX idx_sr_events_received ON smart_routing_events(received_at);`)
  }
  db.exec(`
  CREATE TABLE IF NOT EXISTS sr_inbox(
    ref TEXT PRIMARY KEY, owner INTEGER NOT NULL, channel TEXT NOT NULL, channel_name TEXT,
    event_id TEXT NOT NULL, source TEXT NOT NULL, type TEXT, thread TEXT, received INTEGER NOT NULL,
    history_seq INTEGER,steps TEXT, repeats INTEGER DEFAULT 0, last_repeat INTEGER, run TEXT, item TEXT, final TEXT, task TEXT);
  CREATE INDEX IF NOT EXISTS sr_inbox_run ON sr_inbox(owner,run);
  CREATE INDEX IF NOT EXISTS sr_inbox_owner ON sr_inbox(owner,received DESC,ref DESC);
  CREATE INDEX IF NOT EXISTS sr_inbox_item ON sr_inbox(item);
  CREATE INDEX IF NOT EXISTS sr_inbox_task ON sr_inbox(owner,task);
  CREATE TABLE IF NOT EXISTS sr_steps(
    seq INTEGER PRIMARY KEY, owner INTEGER, item TEXT, ref TEXT, run TEXT, kind TEXT, at INTEGER, detail TEXT);
  CREATE INDEX IF NOT EXISTS sr_steps_ref ON sr_steps(owner,ref,seq);
  CREATE INDEX IF NOT EXISTS sr_steps_item ON sr_steps(owner,item,seq);
  CREATE TABLE IF NOT EXISTS sr_samples(channel TEXT PRIMARY KEY REFERENCES smart_routing_keys(id) ON DELETE CASCADE, nonce TEXT, expires INTEGER, sample TEXT);
  CREATE TABLE IF NOT EXISTS sr_preferences(channel TEXT PRIMARY KEY REFERENCES smart_routing_keys(id) ON DELETE CASCADE, separate INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS sr_drafts(owner INTEGER PRIMARY KEY, version INTEGER, rules TEXT, base TEXT);
  CREATE TABLE IF NOT EXISTS sr_answers(owner INTEGER, request TEXT, digest TEXT, PRIMARY KEY(owner,request));
  CREATE TABLE IF NOT EXISTS sr_task_ops(
    id TEXT PRIMARY KEY, owner INTEGER, item TEXT, run TEXT, state TEXT, attempt INTEGER DEFAULT 0,
    due INTEGER, payload TEXT, task TEXT, project TEXT, reason TEXT,outcome TEXT,evidence INTEGER DEFAULT 0);
  CREATE INDEX IF NOT EXISTS sr_ops_due ON sr_task_ops(state,due);
  CREATE INDEX IF NOT EXISTS sr_ops_item ON sr_task_ops(item,state);
  INSERT OR IGNORE INTO sr_inbox(ref,owner,channel,channel_name,event_id,source,type,thread,received,run,item)
    SELECT e.id,e.owner_id,e.channel,k.name,e.event_id,e.source,
    CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json,'$.type') END,
    CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json,'$.thread_id') END,
    e.received_at,r.id,r.item_id FROM smart_routing_events e
    LEFT JOIN smart_routing_keys k ON e.channel=k.id LEFT JOIN smart_routing_runs r
    ON r.rowid=(SELECT rowid FROM smart_routing_runs WHERE event_ref=e.id ORDER BY rowid LIMIT 1);
  INSERT OR IGNORE INTO smart_routing_attention(id,owner_id,run_id,title,summary,options_json,status,created_at,updated_at)
    SELECT lower(hex(randomblob(16))),i.owner_id,i.current_run,i.title,coalesce(i.summary,'请核对原事项'), '[]','pending',i.updated_at,i.updated_at
    FROM sr_items i WHERE i.status IN ('decision','blocked');
  CREATE VIEW IF NOT EXISTS sr_active_items AS SELECT rowid,* FROM sr_items i WHERE NOT EXISTS(
    SELECT 1 FROM sr_task_ops o WHERE o.run=i.current_run AND o.state='synced' AND o.outcome='archived');
  CREATE TABLE IF NOT EXISTS sr_inputs(run TEXT, ref TEXT, PRIMARY KEY(run,ref));
  CREATE INDEX IF NOT EXISTS sr_inbox_thread ON sr_inbox(owner,channel,source,thread);
  CREATE INDEX IF NOT EXISTS sr_inputs_ref ON sr_inputs(ref);
  CREATE INDEX IF NOT EXISTS sr_task_run ON sr_task_ops(run);
  CREATE TRIGGER IF NOT EXISTS sr_dispatch AFTER UPDATE OF status ON smart_routing_runs
    WHEN NEW.status='running' BEGIN
      INSERT OR IGNORE INTO sr_inputs SELECT NEW.id,ref FROM sr_inbox WHERE item=NEW.item_id AND (
        history_seq IS NULL OR history_seq IN (SELECT seq FROM sr_history WHERE item_id=NEW.item_id ORDER BY seq DESC LIMIT 12)
        OR history_seq=(SELECT min(seq) FROM sr_history WHERE item_id=NEW.item_id)
        OR history_seq=(SELECT max(seq) FROM sr_history WHERE item_id=NEW.item_id AND kind='event'));
      INSERT INTO sr_steps(owner,item,run,kind,at,detail) VALUES(NEW.owner_id,NEW.item_id,NEW.id,'开始办理',NEW.started_at,NEW.agent_name);
    END;
  CREATE TRIGGER IF NOT EXISTS sr_result AFTER UPDATE OF status ON smart_routing_runs
    WHEN OLD.status='running' OR NEW.status='cancelled' OR (OLD.status='accepted' AND NEW.status='failed') BEGIN
      UPDATE sr_task_ops SET state='pending',due=0 WHERE run=NEW.id AND state='registered';
      INSERT INTO sr_steps(owner,item,run,kind,at,detail) VALUES(NEW.owner_id,NEW.item_id,NEW.id,'本轮结束',NEW.finished_at,coalesce(NEW.reason,NEW.status));
    END;
  CREATE TRIGGER IF NOT EXISTS sr_decide AFTER UPDATE OF status ON smart_routing_attention
    WHEN NEW.status='answered' BEGIN
      INSERT INTO sr_steps(owner,item,run,kind,at) SELECT NEW.owner_id,item_id,NEW.run_id,'本人已答复',NEW.updated_at FROM smart_routing_runs WHERE id=NEW.run_id;
    END;
  PRAGMA user_version=5;`)
  if (db.prepare("PRAGMA foreign_key_check").get()) throw Error("事件库关联损坏")
}

const messageTitle = "CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json,'$.title') END"
const pendingTask = "EXISTS(SELECT 1 FROM sr_task_ops WHERE item=b.item AND state='pending')"
const columns = `b.ref,b.channel_name channel,b.event_id eventId,b.source,b.type,b.thread,b.received,b.repeats,b.last_repeat lastRepeat,
  b.item,b.run,b.task,b.final,i.status,r.rule_id ruleId,r.rule_name rule,r.reason,
  ${messageTitle} title,
  (SELECT count(*) FROM sr_inputs x WHERE x.ref=b.ref) rounds,
  ${pendingTask} pending`
const withPayload = "FROM sr_inbox b LEFT JOIN smart_routing_events e ON e.id=b.ref"
const joins = `${withPayload} LEFT JOIN sr_items i ON i.id=b.item LEFT JOIN smart_routing_runs r ON r.id=b.run`

export function events(db: DatabaseSync, owner: number, page: number, search: string, task?: string, pending = false, archived = false) {
  const where =
    "WHERE b.owner=?" +
    (task ? " AND b.task=?" : "") +
    (search
      ? ` AND instr(lower(b.event_id||' '||b.source||' '||coalesce(b.thread,'')||' '||coalesce(b.channel_name,'')||' '||coalesce(${messageTitle},'')),lower(?))>0`
      : "") +
    (pending ? " AND " + pendingTask : "") +
    (archived ? " AND b.final='ignored'" : "")
  const args = [owner, ...(task ? [task] : []), ...(search ? [search] : [])]
  const items = db
    .prepare(`SELECT ${columns} ${joins} ${where} ORDER BY b.received DESC,b.ref DESC LIMIT 20 OFFSET ?`)
    .all(...args, (page - 1) * 20)
  // 关联表按主键最多匹配一行。只有搜索标题时才需要在计数时读取原文。
  const total = db.prepare(`SELECT count(*) total ${search ? withPayload : "FROM sr_inbox b"} ${where}`).get(...args)?.total
  return { items, page, pageSize: 20, total }
}

export function trace(db: DatabaseSync, owner: number, ref: string, after: number) {
  const head = db.prepare(`SELECT ${columns},b.steps,e.payload_json payload ${joins} WHERE b.owner=? AND b.ref=?`).get(owner, ref)
  if (!head) return null
  const { steps, payload, ...event } = head
  const rows = db
    .prepare(
      `SELECT s.seq,s.kind,s.at,coalesce((SELECT h.text FROM sr_step_answers a JOIN sr_history h ON h.seq=a.history
        WHERE a.step=s.seq AND h.item_id=s.item),
      CASE WHEN s.kind='开始办理' AND r.started_at IS NOT NULL THEN
        coalesce(s.detail,'助手') || printf(' · 排队 %.1f 秒',max(0,r.started_at-r.received_at)/1000.0) ||
        CASE WHEN r.finished_at IS NOT NULL THEN printf(' · 执行 %.1f 秒',max(0,r.finished_at-r.started_at)/1000.0) ELSE '' END
        ELSE s.detail END) detail,s.run,CASE WHEN s.kind='本轮结束' THEN r.result END result,
    EXISTS(SELECT 1 FROM sr_inputs WHERE run=s.run AND ref=?) consumed
    FROM sr_steps s LEFT JOIN smart_routing_runs r ON s.kind IN ('开始办理','本轮结束')
      AND r.id=s.run AND r.owner_id=s.owner AND r.item_id=s.item
    WHERE s.owner=? AND s.item=? AND s.seq>? ORDER BY s.seq LIMIT 51`,
    )
    .all(ref, owner, head.item!, after)
  return {
    event,
    previous:head.item?db.prepare(`SELECT p.ref,p.event_id eventId FROM sr_inbox p JOIN sr_inbox b ON b.ref=?
      WHERE p.owner=? AND (p.task=b.task OR (b.task IS NULL AND p.item=b.item)) AND p.rowid<b.rowid ORDER BY p.rowid DESC LIMIT 1`).get(ref,owner):undefined,
    matching: JSON.parse(String(steps ?? "[]")),
    payload: payload ? JSON.parse(String(payload)) : null,
    steps: rows.slice(0, 50).map(row => Object.assign(row, {
      attempts: row.kind === "开始办理" ? db.prepare(`SELECT ordinal,role,started,elapsed,model,provider,profile,
        budget,input,output,reasoning,reason,coalesce(action,CASE WHEN EXISTS(
          SELECT 1 FROM smart_routing_runs WHERE id=? AND status='running') THEN '进行中' ELSE '已中断' END) action
        FROM sr_model_attempts WHERE step=? ORDER BY ordinal`).all(row.run!, row.seq!)
        .map(a => ({ ...a, profile: readProfile(a.profile), reason: reasonText(String(a.reason)) })) : undefined,
    })),
    next: rows.length > 50 ? rows[49]!.seq : null,
  }
}

import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { TurnStart } from "../../smbot/src/agent/acp/turn-protocol.js"

export function agentKey(frame: TurnStart) {
  const e = frame.employee!
  return createHash("sha256")
    .update(JSON.stringify([frame.generation, e.hostId, e.agentOwnerId, e.agentId, frame.preset]))
    .digest("hex")
}

type Circuit = { failures: number; first_at: number; backoff: number; retry_at: number; probe: string | null }
type Decision = "done" | "neutral" | "fault" | "stalled" | "quota"
const minute = 60_000

// All mutation runs inside host registration, retirement or isolation.
// Never attribute an operator cancellation or an arbitrary model reply
// to a failing runtime. A half-open circuit admits one real turn only.
export class TurnHealth {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS turn_circuits(
      key TEXT PRIMARY KEY, failures INTEGER NOT NULL, first_at INTEGER NOT NULL,
      backoff INTEGER NOT NULL,retry_at INTEGER NOT NULL,probe TEXT
    );
    CREATE TABLE IF NOT EXISTS turn_events(
      id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL
    )`)
  }
  private read(key: string) {
    return this.db.prepare("SELECT * FROM turn_circuits WHERE key=?").get(key) as Circuit | undefined
  }
  note(
    id: string,
    kind: Decision | "admitted" | "claimed" | "rejoined" | "submitted" | "stop" | "open",
    now = Date.now(),
  ) {
    const row = this.db.prepare("INSERT INTO turn_events VALUES(?,?,?)").run(id, now, kind)
    if (Number(row.lastInsertRowid) % 64 === 0)
      this.db
        .prepare("DELETE FROM turn_events WHERE rowid<=? OR at<?")
        .run(Number(row.lastInsertRowid) - 2048, now - 86400000)
  }
  admit(key: string, id: string, now = Date.now()) {
    if (!key) return true
    const row = this.read(key)
    if (!row?.backoff) return true
    if (row.probe || (now < row.retry_at && row.retry_at - now <= 5 * minute)) return false
    return !!this.db.prepare("UPDATE turn_circuits SET probe=? WHERE key=? AND probe IS NULL").run(id, key).changes
  }
  finish(key: string, id: string, result: Decision, now = Date.now()) {
    if (!key) return
    this.note(id, result, now)
    const row = this.read(key)
    if (row?.backoff && row.probe !== id) return
    if (result === "done") {
      this.db.prepare("DELETE FROM turn_circuits WHERE key=?").run(key)
      return
    }
    if (result === "neutral") {
      if (row?.probe === id) this.db.prepare("UPDATE turn_circuits SET probe=NULL WHERE key=?").run(key)
      return
    }
    const recent = row && now >= row.first_at && now - row.first_at < minute
    const count = recent ? row.failures + 1 : 1
    const first = recent ? row.first_at : now
    const backoff = row?.backoff
      ? Math.min(5 * minute, row.backoff * 2)
      : result === "quota"
        ? minute
        : count >= 3
          ? 30000
          : 0
    this.db
      .prepare("INSERT OR REPLACE INTO turn_circuits VALUES(?,?,?,?,?,NULL)")
      .run(key, count, first, backoff, now + backoff)
    if (backoff) this.note(id, "open", now)
  }
  summary(now = Date.now()) {
    const open = Number(this.db.prepare("SELECT count(*) n FROM turn_circuits WHERE backoff>0").get()?.n)
    const faults = Number(
      this.db
        .prepare("SELECT count(*) n FROM turn_events WHERE kind IN ('fault','stalled') AND at>=?")
        .get(now - 3600000)?.n,
    )
    const peakTaskMiB = this.db.prepare("SELECT max(peak_mib) AS mib FROM turn_hosts WHERE isolated=0").get()?.mib
    const rejoined = Number(
      this.db.prepare("SELECT count(*) n FROM turn_events WHERE kind='rejoined' AND at>=?").get(now - 3600000)?.n,
    )
    return { open, faults, rejoined, ...(typeof peakTaskMiB === "number" ? { peakTaskMiB } : {}) }
  }
  prune() {
    const now = Date.now()
    this.db
      .prepare("DELETE FROM turn_circuits WHERE probe IS NULL AND (retry_at<? OR retry_at>?)")
      .run(now - 86400000, now + 300000)
    this.db.prepare("DELETE FROM turn_events WHERE at<?").run(now - 86400000)
  }
}

import type { DatabaseSync } from "node:sqlite"
import {
  EMPLOYEE_IDLE_MS,
  TURN_RECOVERY_MS,
  turnRequestDigest,
  type TurnStart,
  type TurnState,
} from "../../smbot/src/agent/acp/turn-protocol.js"
import { digestText, type SessionHead } from "./session-control.js"

type Phase = "ready" | "submitted" | "result" | "ended"
export type Evidence = {
  phase: Phase
  preset: string
  request: string
  deadline: number
  work_until: number | null
  native: string | null
  proof: string | null
  result: string | null
}

function activityTime(s: TurnState, now: number) {
  const at = s.activityAt
  if (at === undefined || at > now + 60_000) return
  const q = s.quietCommandAt
  return Math.min(now, !s.ask && q !== undefined && q >= at + EMPLOYEE_IDLE_MS - 1000 && q <= now + 60_000 ? q : at)
}

export function recoveryUntil(s: TurnState, e: Evidence) {
  // Older snapshots have no local work deadline. Never substitute reboot time.
  const work = e.work_until ?? (activityTime(s, Date.now()) ?? 0) + EMPLOYEE_IDLE_MS
  return Math.max(e.deadline, work) + TURN_RECOVERY_MS
}

// No raw prompts, credentials, paths or native ids. A result exists only in
// the interval between native completion and the final snapshot transaction.
export class TurnJournal {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS turn_execution(
      id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      scope TEXT NOT NULL, generation INTEGER NOT NULL, preset TEXT NOT NULL,
      request TEXT NOT NULL, deadline INTEGER NOT NULL,
      phase TEXT NOT NULL CHECK(phase IN ('ready','submitted','result','ended')),
      native TEXT,proof TEXT,result TEXT,updated INTEGER NOT NULL
    )`)
    if (
      !db
        .prepare("PRAGMA table_info(turn_execution)")
        .all()
        .some((row) => row.name === "work_until")
    )
      db.exec("ALTER TABLE turn_execution ADD COLUMN work_until INTEGER")
  }

  // Use the same activity evidence as EmployeeTurns. Convert to the local
  // clock once, while the offset is known, never on replay or grant renewal.
  recordWork(s: TurnState, now: number) {
    if (s.activityAt === undefined || s.recovery || s.queued || s.stop) return
    const at = activityTime(s, now)
    if (at)
      this.db
        .prepare(
          "UPDATE turn_execution SET work_until=max(coalesce(work_until,0),?) WHERE id=? AND phase='submitted'",
        )
        .run(at + Date.now() - now + EMPLOYEE_IDLE_MS, s.id)
  }

  transaction<T>(work: () => T) {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = work()
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  read(s: TurnState): Evidence | undefined {
    if (!s.generation) return
    return this.db
      .prepare("SELECT * FROM turn_execution WHERE id=? AND scope=? AND generation=?")
      .get(s.id, s.scope, s.generation) as Evidence | undefined
  }

  begin(f: TurnStart) {
    const native = this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(f.scope)?.native
    this.db
      .prepare(
        `INSERT INTO turn_execution(id,scope,generation,preset,request,deadline,phase,native,updated)
      VALUES(?,?,?,?,?,?,'ready',?,?)`,
      )
      .run(
        f.id,
        f.scope,
        f.generation!,
        f.preset,
        turnRequestDigest(f),
        f.deadline,
        native ? digestText(String(native)) : null,
        Date.now(),
      )
  }

  unchanged(e: Evidence, s: TurnState) {
    const current = this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(s.scope)?.native
    return e.native === (current ? digestText(String(current)) : null)
  }

  matches(e: Evidence, s: TurnState, frame: TurnStart) {
    return (
      !!frame.recoverable &&
      frame.resumeSeq === s.seq &&
      s.recovery === "ready" &&
      e.phase === "ready" &&
      e.request === turnRequestDigest(frame) &&
      e.deadline > Date.now() &&
      this.unchanged(e, s)
    )
  }

  // Write barrier immediately before session/prompt or thread/queue/add.
  // Every failure after this point is potentially side-effecting.
  submit(f: TurnStart, native: string, proof?: string) {
    if (
      !this.db
        .prepare(
          `UPDATE turn_execution SET phase='submitted',native=?,proof=?,updated=?
      WHERE id=? AND scope=? AND generation=? AND phase='ready' AND request=?`,
        )
        .run(digestText(native), proof ?? null, Date.now(), f.id, f.scope, f.generation!, turnRequestDigest(f))
        .changes
    )
      throw Error("missing submission fence")
  }

  result(s: TurnState, next?: SessionHead | null) {
    if (
      !this.db
        .prepare(
          `UPDATE turn_execution SET phase='result',result=?,updated=?
      WHERE id=? AND scope=? AND generation=? AND phase='submitted'`,
        )
        .run(JSON.stringify({ text: s.text, next, usage: s.usage }), Date.now(), s.id, s.scope, s.generation!).changes
    )
      throw Error("missing execution evidence")
  }

  end(s: TurnState) {
    this.db
      .prepare(
        `UPDATE turn_execution SET phase='ended',result=NULL,proof=NULL,updated=?
      WHERE id=? AND scope=? AND generation=?`,
      )
      .run(Date.now(), s.id, s.scope, s.generation!)
  }
}

import type { DatabaseSync } from "node:sqlite"
import { RECEIPT_RETENTION, type Outcome } from "../../smbot/src/agent/acp/command-protocol.js"

// The database already belongs to one paired node. Keep the 0.35 ID table
// usable on downgrade and store no arguments, results, file names or secrets.
export class CommandReceipts {
  constructor(private readonly db: DatabaseSync, recover = true) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY, until INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS command_expiry ON commands(until);
      CREATE TABLE IF NOT EXISTS rpc_outcomes(
        id TEXT PRIMARY KEY, generation INTEGER NOT NULL, state TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS outcome_expiry ON rpc_outcomes(expires);
    `)
    if (recover) db.exec("UPDATE rpc_outcomes SET state='unknown' WHERE state='running'")
  }

  claim(id: string, generation: number | undefined, now: number) {
    const db = this.db
    db.exec("BEGIN IMMEDIATE")
    try {
      db.prepare("DELETE FROM commands WHERE until<=?").run(now)
      db.prepare("DELETE FROM rpc_outcomes WHERE expires<=?").run(now)
      const reserved = db.prepare(`
        INSERT OR IGNORE INTO commands(id, until)
        SELECT ?, ? WHERE (SELECT count(*) FROM commands)<8192
          AND NOT EXISTS(SELECT 1 FROM rpc_outcomes WHERE id=?)
      `).run(id, now + 15 * 60_000, id).changes === 1
      if (reserved && generation !== undefined) {
        const row = db.prepare("INSERT INTO rpc_outcomes VALUES(?,?,'running',?)")
          .run(id, generation, now + RECEIPT_RETENTION)
        // Cap disk use on very busy nodes. Never discard a live operation.
        if (Number(row.lastInsertRowid) % 128 === 0)
          db.prepare("DELETE FROM rpc_outcomes WHERE rowid<=? AND state!='running'").run(Number(row.lastInsertRowid) - 32768)
      }
      db.exec("COMMIT")
      return reserved
    } catch (error) { db.exec("ROLLBACK"); throw error }
  }

  finish(id: string, generation: number, state: Exclude<Outcome, "running">) {
    return this.db.prepare("UPDATE rpc_outcomes SET state=? WHERE id=? AND generation=? AND state='running'")
      .run(state, id, generation).changes === 1
  }

  read(ids: string[], generation: number, now: number) {
    const read = this.db.prepare("SELECT state FROM rpc_outcomes WHERE id=? AND generation=? AND expires>?")
    return ids.map(id => {
      const state = read.get(id, generation, now)?.state
      return { id, state: (state ?? "unknown") as Outcome }
    })
  }
}

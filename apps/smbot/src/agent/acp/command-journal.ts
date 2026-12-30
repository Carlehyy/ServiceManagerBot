import { chmodSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { log } from "../../logger.js"
import type { DaemonRpcMethod } from "./daemon-protocol.js"
import type { CommandSummary } from "./daemon-telemetry.js"
import { RECEIPT_RETENTION, SYNC_LIMIT, type ReportReceipts } from "./command-protocol.js"

type Terminal = Exclude<CommandSummary["state"], "sent" | "accepted">

// Metadata only. The caller cannot recover a file, message or arbitrary result
// from this journal. In particular, no command body can be replayed on startup.
export class CommandJournal {
  private db?: DatabaseSync
  constructor(file = ":memory:") {
    try {
      if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true })
      const db = this.db = new DatabaseSync(file)
      if (file !== ":memory:" && process.platform !== "win32") chmodSync(file, 0o600)
      db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS rpc(
          id TEXT PRIMARY KEY, node TEXT NOT NULL, generation INTEGER NOT NULL,
          method TEXT NOT NULL, background INTEGER NOT NULL, sent INTEGER NOT NULL,
          state TEXT NOT NULL, accepted INTEGER, elapsed INTEGER, checked INTEGER,
          pending INTEGER NOT NULL, next_check INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS recent ON rpc(node,generation,sent DESC);
        CREATE INDEX IF NOT EXISTS pending ON rpc(node,generation,next_check) WHERE pending=1;
        CREATE INDEX IF NOT EXISTS expiry ON rpc(sent);
        UPDATE rpc SET state='unknown',next_check=0 WHERE state IN ('sent','accepted') OR pending=1;
      `)
    } catch { this.unavailable() }
  }

  private unavailable() {
    this.close()
    log("daemon", "指令记录库不可用，暂停新的 RPC")
  }
  close() {
    try { this.db?.close() } catch { /* already unavailable */ }
    this.db = undefined
  }
  private use<T>(fallback: T, action: (db: DatabaseSync) => T): T {
    if (!this.db) return fallback
    try { return action(this.db) }
    catch { this.unavailable(); return fallback }
  }

  // A failed insert must veto dispatch. Later updates are conditional, so an
  // old socket or a stale check cannot overwrite a committed result.
  begin(id: string, node: string, generation: number, method: DaemonRpcMethod, now: number, background: boolean, recoverable: boolean) {
    return this.use(false, db => {
      db.prepare(`INSERT INTO rpc(id,node,generation,method,background,sent,state,pending)
        VALUES(?,?,?,?,?,?,'sent',?)`).run(id, node, generation, method, +background, now, +recoverable)
      return true
    })
  }
  accept(id: string, now: number) {
    this.use(false, db => !!db.prepare(`UPDATE rpc SET state='accepted',accepted=max(0,?-sent)
      WHERE id=? AND state='sent'`).run(now, id).changes)
  }
  finish(id: string, state: Terminal, now: number) {
    return this.use(false, db => !!db.prepare(`UPDATE rpc SET state=?,elapsed=max(0,?-sent),
      pending=CASE WHEN ?='unknown' THEN pending ELSE 0 END
      WHERE id=? AND state IN ('sent','accepted')`).run(state, now, state, id).changes)
  }
  cooling(node: string, generation: number, now: number) {
    return this.use(true, db => !!db.prepare(`SELECT 1 FROM rpc WHERE node=? AND generation=?
      AND sent>? AND method='refreshTelemetry' LIMIT 1`).get(node, generation, now - 3000))
  }
  list(node: string, generation: number, now: number): CommandSummary[] {
    return this.use<CommandSummary[]>([], db => {
      const rows = db.prepare(`SELECT method,state,sent AS sentAt,background,accepted,elapsed,checked,pending FROM rpc
        WHERE node=? AND generation=? AND sent>? AND (sent>? OR pending=1 OR checked>?)
        AND (background=0 OR state!='succeeded' OR rowid=(
          SELECT rowid FROM rpc WHERE node=? AND generation=? AND background=1 AND state='succeeded'
          ORDER BY sent DESC,rowid DESC LIMIT 1))
        ORDER BY sent DESC,rowid DESC LIMIT 8`).all(node, generation, now - RECEIPT_RETENTION,
          now - 1800000, now - 1800000, node, generation)
      return rows.map(r => ({
        method: r.method as DaemonRpcMethod, state: r.state as CommandSummary["state"], sentAt: Number(r.sentAt),
        ...(r.background ? { backgroundRead: true } : {}),
        ...(r.accepted != null ? { acceptedMs: Number(r.accepted) } : {}),
        ...(r.elapsed != null && r.checked == null ? { elapsedMs: Number(r.elapsed) } : {}),
        ...(r.checked != null ? { reconciledAt: Number(r.checked) } : {}),
        ...(r.pending && r.state === "unknown" ? { checking: true } : {}),
      }))
    })
  }
  pending(node: string, generation: number, now: number) {
    return this.use<string[]>([], db => db.prepare(`SELECT id FROM rpc WHERE node=? AND generation=?
      AND pending=1 AND state='unknown' AND next_check<=? AND sent>?
      ORDER BY next_check,sent LIMIT ?`).all(node, generation, now, now - RECEIPT_RETENTION, SYNC_LIMIT).map(row => String(row.id)))
  }
  reconcile(node: string, generation: number, results: ReportReceipts["results"], now: number) {
    this.use(false, db => {
      const update = db.prepare(`UPDATE rpc SET state=?,pending=?,checked=?,next_check=?
        WHERE node=? AND generation=? AND id=? AND state='unknown' AND pending=1 AND sent>?`)
      db.exec("BEGIN IMMEDIATE")
      try {
        for (const { id, state } of results) {
          const running = state === "running"
          update.run(running ? "unknown" : state, +running, running ? null : now, now + 5000,
            node, generation, id, now - RECEIPT_RETENTION)
        }
        db.exec("COMMIT")
      } catch (error) { db.exec("ROLLBACK"); throw error }
      return true
    })
  }
  forget(node: string) {
    this.use(false, db => !!db.prepare("DELETE FROM rpc WHERE node=?").run(node))
  }
  sweep(now: number) {
    this.use(false, db => {
      db.prepare("DELETE FROM rpc WHERE sent<=?").run(now - RECEIPT_RETENTION)
      db.exec(`DELETE FROM rpc WHERE pending=0 AND rowid <=
        (SELECT rowid FROM rpc ORDER BY rowid DESC LIMIT 1 OFFSET 100000)`)
      return true
    })
  }
}

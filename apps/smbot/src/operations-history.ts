import { DatabaseSync } from "node:sqlite"
import type { AcpHost } from "./agent/acp/workspace.js"
import type { AcpDaemonService } from "./agent/acp/daemon-service.js"

type Resource = { ownerId: number; id: string }
type HostSample = Resource & { online: boolean }
type Counter = "accepted" | "busy" | "duplicates" | "rejected"
type StoredOutcome = "processing" | "sent" | "failed" | "busy"
export type ChannelReceipt = { last: number; outcome: StoredOutcome | "unconfirmed" }
const DAY = 86_400_000
const date = (at: number) => new Date(at + 8 * 3600_000).toISOString().slice(0, 10)

/** Only the running listener can distinguish an offline computer from a monitoring gap. */
export function hostSamples(hosts: readonly AcpHost[], daemon: AcpDaemonService): HostSample[] {
  if (!daemon.hub || daemon.nodes.corruptReason !== null) return []
  const views = daemon.nodeViews(hosts)
  return hosts.flatMap(({ id, ownerId }) => {
    const state = views[id]?.state
    if ((state !== "online" && state !== "offline") || daemon.nodes.byHost(id)?.ownerId !== ownerId) return []
    return [{ id, ownerId, online: state === "online" }]
  })
}

/** One shared writer for both admin listeners. Stores aggregates and the latest outcome, without message or sender data. */
export class OperationsHistory {
  private readonly db: DatabaseSync
  private pruned = ""
  private timer?: NodeJS.Timeout
  private closed = false
  private failed = false

  constructor(file: string, private readonly now = Date.now, private readonly warn = () => {}) {
    this.db = new DatabaseSync(file)
    try {
      if (Number(this.db.prepare("PRAGMA user_version").get()?.user_version) > 1) throw Error("Unsupported history version")
      this.db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS host_days (
          owner INTEGER NOT NULL, id TEXT NOT NULL, date TEXT NOT NULL,
          online INTEGER NOT NULL, samples INTEGER NOT NULL, minute INTEGER NOT NULL,
          PRIMARY KEY(owner,id,date)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS channel_days (
          owner INTEGER NOT NULL, id TEXT NOT NULL, date TEXT NOT NULL,
          accepted INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0,
          failed INTEGER NOT NULL DEFAULT 0, elapsedMs INTEGER NOT NULL DEFAULT 0,
          busy INTEGER NOT NULL DEFAULT 0, duplicates INTEGER NOT NULL DEFAULT 0,
          rejected INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(owner,id,date)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS channel_latest (
          owner INTEGER NOT NULL, id TEXT NOT NULL, last INTEGER NOT NULL,
          outcome TEXT NOT NULL CHECK(outcome IN ('processing','sent','failed','busy')),
          attempt INTEGER NOT NULL,
          PRIMARY KEY(owner,id)
        ) STRICT;
        PRAGMA user_version=1;
      `)
    } catch (err) { this.db.close(); throw err }
  }

  start(hosts: () => HostSample[], channels: () => Resource[]) {
    const tick = () => this.tryAccess(() => this.sample(hosts(), channels()))
    tick()
    this.timer = setInterval(tick, 60_000).unref()
  }

  // History storage can degrade without blocking deliveries or channel settings.
  private tryAccess<T>(action: () => T): T | undefined {
    if (this.closed) return
    try { return action() }
    catch {
      if (!this.failed) this.warn()
      this.failed = true
    }
  }

  private transaction<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const value = action()
      this.db.exec("COMMIT")
      return value
    } catch (err) {
      try { this.db.exec("ROLLBACK") } catch { /* SQLite may already have rolled back */ }
      throw err
    }
  }

  sample(hosts: HostSample[], channels: Resource[]) {
    const now = this.now()
    const day = date(now)
    this.transaction(() => {
      if (this.pruned !== day) {
        const first = date(now - 89 * DAY)
        this.db.prepare("DELETE FROM host_days WHERE date < ?").run(first)
        this.db.prepare("DELETE FROM channel_days WHERE date < ?").run(first)
      }
      const sample = this.db.prepare(`INSERT INTO host_days VALUES (?,?,?,?,1,?)
        ON CONFLICT(owner,id,date) DO UPDATE SET online=online+excluded.online, samples=samples+1,
          minute=excluded.minute WHERE minute < excluded.minute`)
      for (const h of hosts) sample.run(h.ownerId, h.id, day, Number(h.online), Math.floor(now / 60_000))
      // Distinguish observed idle days from days with no collection.
      const idle = this.db.prepare("INSERT OR IGNORE INTO channel_days(owner,id,date) VALUES (?,?,?)")
      for (const c of channels) idle.run(c.ownerId, c.id, day)
    })
    this.pruned = day
    this.failed = false
  }

  count(owner: number, id: string, counter: Counter, at = this.now()) {
    const day = date(at)
    const increment = () => {
      this.db.prepare(`INSERT INTO channel_days(owner,id,date,${counter}) VALUES (?,?,?,1)
        ON CONFLICT(owner,id,date) DO UPDATE SET ${counter}=${counter}+1`).run(owner, id, day)
    }
    if (counter === "duplicates") {
      this.tryAccess(increment)
      return
    }
    const outcome = counter === "accepted" ? "processing" : counter === "busy" ? "busy" : "failed"
    const attempt = this.tryAccess(() => this.transaction(() => {
      increment()
      const row = this.db.prepare(`INSERT INTO channel_latest(owner,id,last,outcome,attempt) VALUES (?,?,?,?,1)
        ON CONFLICT(owner,id) DO UPDATE SET last=excluded.last, outcome=excluded.outcome, attempt=channel_latest.attempt+1
        RETURNING attempt`).get(owner, id, at, outcome)
      return Number(row!.attempt)
    }))
    // A reply after midnight still belongs to the day the message was accepted.
    if (attempt === undefined || counter !== "accepted") return
    return (outcome: "sent" | "failed", elapsedMs: number) => this.tryAccess(() => this.transaction(() => {
      this.db.prepare(`UPDATE channel_days SET ${outcome}=${outcome}+1, elapsedMs=elapsedMs+?
        WHERE owner=? AND id=? AND date=?`).run(Math.max(0, Math.round(elapsedMs)), owner, id, day)
      // Older concurrent messages still count in the totals, but cannot replace a newer attempt.
      this.db.prepare(`UPDATE channel_latest SET outcome=?
        WHERE owner=? AND id=? AND attempt=? AND outcome='processing'`).run(outcome, owner, id, attempt)
    }))
  }

  latestChannel(owner: number, id: string): ChannelReceipt | undefined {
    const row = this.tryAccess(() => this.db.prepare("SELECT last,outcome FROM channel_latest WHERE owner=? AND id=?")
      .get(owner, id) as { last: number; outcome: StoredOutcome } | undefined)
    // The caller prefers live state. A stored processing result alone cannot confirm delivery.
    if (row) return { last: row.last, outcome: row.outcome === "processing" ? "unconfirmed" : row.outcome }
  }

  removeLatestChannel(owner: number, id: string) {
    this.tryAccess(() => this.db.prepare("DELETE FROM channel_latest WHERE owner=? AND id=?").run(owner, id))
  }

  read(kind: "hosts" | "channels", resources: Resource[]) {
    if (this.failed) throw Error("History unavailable")
    const now = this.now()
    const today = date(now)
    const table = kind === "hosts" ? "host_days" : "channel_days"
    const fields = kind === "hosts" ? "online,samples" : "accepted,sent,failed,elapsedMs,busy,duplicates,rejected"
    const scope = resources.map(({ ownerId, id }) => [ownerId, id])
    const days = this.db.prepare(`SELECT h.id,h.date,${fields} FROM json_each(?) AS s
      JOIN ${table} AS h ON h.owner = json_extract(s.value,'$[0]') AND h.id = json_extract(s.value,'$[1]')
      WHERE h.date BETWEEN ? AND ? ORDER BY h.date,h.id`).all(JSON.stringify(scope), date(now - 89 * DAY), today)
    return { today, days }
  }

  close() {
    clearInterval(this.timer)
    if (!this.closed) this.db.close()
    this.closed = true
  }
}

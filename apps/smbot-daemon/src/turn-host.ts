import { TurnHealth } from "./turn-health.js"
import { spawn } from "node:child_process"
import { randomUUID, createHash } from "node:crypto"
import { lstatSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { DAEMON_MAX_FRAME_BYTES, DAEMON_MAX_STREAMS } from "../../smbot/src/agent/acp/daemon-protocol.js"
import {
  turnCommand,
  type TurnStart,
  type TurnCommand,
  type TurnState,
} from "../../smbot/src/agent/acp/turn-protocol.js"
import { privateDirectory } from "./background.js"
import { TurnLease } from "./turn-lease.js"

export type HostInput = { frame: TurnStart; token: string }
type Row = {
  id: string
  seq: number
  slot: number
  digest: string
  started: number
  stop: number
  grant_at: number
  offset: number
  pulse: number
  online: number
  answer: string | null
  beat: number
  isolated: number
  agent_key: string
  outcome: string | null
}
const digest = (token: string) => createHash("sha256").update(token).digest("hex")
type Slot = Pick<
  Row,
  "id" | "slot" | "digest" | "seq" | "stop" | "started" | "beat" | "isolated" | "agent_key" | "outcome"
>
const startup = 15_000
export const staleHost = 15_000

export function daemonArgs() {
  return process.getBuiltinModule("node:sea")?.isSea() ? [] : [process.argv[1]!]
}

// Only the private one-shot pipe carries the prompt and capability. No RPC,
// listening port, persisted prompt, or process command line carries either.
export function startHost(input: HostInput) {
  const env = { ...process.env }
  for (const key of ["NODE_OPTIONS", "NODE_CHANNEL_FD", "SMBOT_DAEMON_WORKER", "SMBOT_DAEMON_TAKEOVER"])
    delete env[key]
  const child = spawn(process.execPath, [...daemonArgs(), "task-watch"], {
    detached: true,
    windowsHide: true,
    stdio: ["pipe", "ignore", "ignore"],
    env,
  })
  child.once("error", () => {}) // The parent observes failed startup through the claim deadline.
  child.stdin.on("error", () => {})
  child.stdin.end(JSON.stringify(input))
  child.unref()
}

export async function hostInput(): Promise<HostInput> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > DAEMON_MAX_FRAME_BYTES + 1024) throw Error("invalid task")
    chunks.push(chunk)
  }
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  const frame = turnCommand.safeParse(input?.frame)
  if (
    !frame.success ||
    frame.data.t !== "turn.start" ||
    !frame.data.recoverable ||
    typeof input.token !== "string" ||
    input.token.length !== 36
  )
    throw Error("invalid task")
  return { token: input.token, frame: frame.data }
}

// The OS releases this independent SQLite write lock even on SIGKILL. Never
// hold a transaction open on the actual journal while executing an agent.
// A slot is a bounded local resource, never a PID or a path from the network.
export class TurnHosts {
  private readonly watching = new Map<
    string,
    { seq: number; check: number; born: number; beat: number; silent: number; seen: number; isolated: boolean }
  >()
  private attach(id: string, isolated = false) {
    const now = performance.now()
    this.watching.set(id, { seq: 0, check: 0, born: now, beat: -1, silent: 0, seen: now, isolated })
  }
  get suspect() {
    return [...this.watching.values()].filter((w) => !w.isolated && w.silent >= 15000).length
  }
  get isolated() {
    return [...this.watching.values()].filter((w) => w.isolated).length
  }
  readonly health: TurnHealth
  private pulseAt = 0
  constructor(
    private db: DatabaseSync,
    private home: string,
    private node: string,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS turn_hosts(
      id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      slot INTEGER UNIQUE NOT NULL, digest TEXT NOT NULL,
      started INTEGER NOT NULL DEFAULT 0, stop INTEGER NOT NULL DEFAULT 0,
      grant_at INTEGER NOT NULL, offset INTEGER NOT NULL, pulse INTEGER NOT NULL,
      online INTEGER NOT NULL DEFAULT 1, answer TEXT, seq INTEGER NOT NULL
    )`)
    this.health = new TurnHealth(db)
    const columns = db.prepare("PRAGMA table_info(turn_hosts)").all()
    for (const [name, definition] of [
      ["beat", "INTEGER NOT NULL DEFAULT -1"],
      ["isolated", "INTEGER NOT NULL DEFAULT 0"],
      ["agent_key", "TEXT NOT NULL DEFAULT ''"],
      ["outcome", "TEXT"],
      ["peak_mib", "INTEGER"],
    ] as const)
      if (!columns.some((r) => r.name === name))
        db.exec("ALTER TABLE turn_hosts ADD COLUMN " + name + " " + definition)
  }

  get size() {
    return this.watching.size - this.isolated
  }
  has(id: string) {
    return this.watching.get(id)?.isolated === false
  }
  row(id: string) {
    return this.db.prepare("SELECT * FROM turn_hosts WHERE id=?").get(id) as Row | undefined
  }

  private lock(slot: number) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= DAEMON_MAX_STREAMS) throw Error("invalid slot")
    const path = join(privateDirectory(this.home, "task-locks"), this.node + "-" + slot + ".sqlite")
    const file = lstatSync(path, { throwIfNoEntry: false })
    if (file && (!file.isFile() || file.nlink !== 1)) throw Error("invalid slot")
    const db = new (process.getBuiltinModule("node:sqlite")!.DatabaseSync)(path)
    try {
      db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      return db
    } catch (err) {
      db.close()
      if ((err as { errcode?: number }).errcode === 5) return
      throw err
    }
  }

  launch(
    frame: TurnStart,
    state: TurnState,
    grant: number,
    offset: number,
    start: (input: HostInput) => void,
    agentKey = "",
  ) {
    const used = new Set(
      this.db
        .prepare("SELECT slot FROM turn_hosts")
        .all()
        .map((r) => r.slot),
    )
    let slot = 0
    while (used.has(slot)) slot++
    if (slot >= DAEMON_MAX_STREAMS) throw Error("no task slots")
    const token = randomUUID()
    this.db.exec("BEGIN IMMEDIATE")
    try {
      if (!this.health.admit(agentKey, frame.id)) {
        this.db.exec("COMMIT")
        return false
      }
      this.db
        .prepare(
          "INSERT INTO turn_hosts(id,slot,digest,grant_at,offset,pulse,seq,agent_key,beat) VALUES(?,?,?,?,?,?,?,?,0)",
        )
        .run(frame.id, slot, digest(token), grant, offset, Date.now(), state.seq, agentKey)
      this.health.note(frame.id, "admitted")
      this.db.exec("COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
    this.attach(frame.id)
    try {
      start({ token, frame })
    } catch {
      /* retain claim until reconciliation */
    }
    return true
  }

  claim({ token, frame }: HostInput) {
    const row = this.row(frame.id)
    if (!row || row.digest !== digest(token) || row.started) return
    const lock = this.lock(row.slot)
    if (!lock) return
    try {
      if (
        this.db
          .prepare("UPDATE turn_hosts SET started=1 WHERE id=? AND digest=? AND started=0")
          .run(row.id, row.digest).changes
      ) {
        this.health.note(row.id, "claimed")
        return lock
      }
    } catch (err) {
      lock.close()
      throw err
    }
    lock.close()
  }

  // Keep the slot locked until the claim is retired. A slow starting worker
  // cannot race recovery and launch a second prompt.
  private retired(row: Slot, lost?: (row: Slot) => void) {
    let lock
    try {
      lock = this.lock(row.slot)
    } catch {
      return false
    }
    if (!lock) return false
    try {
      this.db.exec("SAVEPOINT reap")
      try {
        const removed = this.db
          .prepare("DELETE FROM turn_hosts WHERE id=? AND digest=? RETURNING *")
          .get(row.id, row.digest) as Slot | undefined
        if (removed && !removed.isolated) {
          this.health.finish(
            removed.agent_key,
            removed.id,
            removed.outcome === "done" || removed.outcome === "quota"
              ? removed.outcome
              : removed.stop || removed.outcome === "neutral"
                ? "neutral"
                : "fault",
          )
          lost?.(removed)
        }
        this.db.exec("RELEASE reap")
        return !!removed
      } catch (err) {
        this.db.exec("ROLLBACK TO reap; RELEASE reap")
        throw err
      }
    } finally {
      lock.close()
    }
  }

  private slots() {
    return this.db
      .prepare("SELECT id,slot,digest,seq,started,stop,beat,isolated,agent_key,outcome FROM turn_hosts")
      .all() as Slot[]
  }

  memory(id: string, epoch: string, mib: number) {
    this.db
      .prepare("UPDATE turn_hosts SET peak_mib=max(coalesce(peak_mib,0),?) WHERE id=? AND digest=? AND isolated=0")
      .run(mib, id, epoch)
  }
  beat(id: string, epoch: string) {
    if (
      !this.db.prepare("UPDATE turn_hosts SET beat=beat+1 WHERE id=? AND digest=? AND isolated=0").run(id, epoch)
        .changes
    )
      throw Error("stale task epoch")
  }
  owns(id: string, epoch: string) {
    if (!this.db.prepare("SELECT 1 FROM turn_hosts WHERE id=? AND digest=? AND isolated=0").get(id, epoch))
      throw Error("stale task epoch")
  }
  // Rotate the execution capability under the same write barrier as the
  // terminal snapshot. Keep the physical slot reserved until the lock drops.
  private isolate(row: Slot, lost: (id: string, stopped: boolean, isolated: boolean) => void) {
    this.db.exec("SAVEPOINT isolate")
    try {
      const changed = this.db
        .prepare(
          "UPDATE turn_hosts SET stop=1,digest=?,answer=NULL,isolated=1 WHERE id=? AND digest=? AND beat=? AND isolated=0",
        )
        .run(digest(randomUUID()), row.id, row.digest, row.beat).changes
      if (changed) {
        this.health.finish(row.agent_key, row.id, row.stop ? "neutral" : "stalled")
        lost(row.id, true, true)
      }
      this.db.exec("RELEASE isolate")
      return !!changed
    } catch (err) {
      this.db.exec("ROLLBACK TO isolate; RELEASE isolate")
      throw err
    }
  }

  adopt() {
    const stopped = new Set<string>()
    this.offline()
    for (const row of this.slots()) {
      if (!this.retired(row)) {
        this.attach(row.id, !!row.isolated)
        this.health.note(row.id, "rejoined")
      } else if (row.stop) stopped.add(row.id)
    }
    return stopped
  }

  poll(publish: (id: string) => void, lost: (id: string, stopped: boolean, isolated: boolean) => void) {
    if (!this.watching.size) return
    const now = performance.now()
    if (now >= this.pulseAt) {
      this.db.prepare("UPDATE turn_hosts SET pulse=? WHERE online=1").run(Date.now())
      this.pulseAt = now + 3000
    }
    for (const row of this.slots()) {
      const watch = this.watching.get(row.id)
      if (!watch) continue
      if (now >= watch.check && (row.started || now - watch.born > startup)) {
        watch.check = now + 2000
        if (this.retired(row, (r) => lost(r.id, !!r.stop || !r.started, false))) {
          this.watching.delete(row.id)
          publish(row.id)
          continue
        }
      }
      if (row.isolated) continue
      const elapsed = now - watch.seen
      watch.seen = now
      // Old (0.39) workers have no reverse heartbeat. A long scheduling
      // gap, including suspend/resume, requires a new observation window.
      watch.silent =
        row.beat < 0 || row.beat !== watch.beat || elapsed > 5000 || elapsed < 0 ? 0 : watch.silent + elapsed
      watch.beat = row.beat
      if (watch.silent >= 60000 && this.isolate(row, lost)) {
        watch.isolated = true
        publish(row.id)
        continue
      }
      if (row.seq > watch.seq) {
        publish(row.id)
        watch.seq = row.seq
      }
    }
  }

  fence(generation: number) {
    this.db
      .prepare(
        "UPDATE turn_hosts SET stop=1,answer=NULL WHERE id IN (SELECT id FROM turn_execution WHERE generation<>?)",
      )
      .run(generation)
  }
  offline() {
    this.db.exec("UPDATE turn_hosts SET online=0")
  }
  stop() {
    this.db.exec("UPDATE turn_hosts SET stop=1,answer=NULL")
  }

  forward(f: TurnCommand, state: TurnState, now: number) {
    if (f.t === "turn.cancel") {
      if (this.db.prepare("UPDATE turn_hosts SET stop=1,answer=NULL WHERE id=? AND stop=0").run(f.id).changes)
        this.health.note(f.id, "stop")
    } else if (f.t === "turn.sync" && f.seq <= state.seq && new TurnLease().renew(f.grantAt, now)) {
      this.db
        .prepare(
          `UPDATE turn_hosts SET grant_at=?,offset=?,pulse=?,online=1
        WHERE id=? AND grant_at<? AND stop=0`,
        )
        .run(f.grantAt!, Date.now() - now, Date.now(), f.id, f.grantAt!)
    } else if (f.t === "turn.answer" && state.ask?.id === f.requestId) {
      this.db
        .prepare("UPDATE turn_hosts SET answer=? WHERE id=? AND stop=0 AND answer IS NULL AND seq=?")
        .run(JSON.stringify({ ...f, turnSession: undefined }), f.id, state.seq)
    }
  }
}

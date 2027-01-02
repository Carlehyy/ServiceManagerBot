import { randomUUID } from "node:crypto"
import { existsSync, linkSync, lstatSync, unlinkSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { ACP_MODEL_ID } from "../../smbot/src/agent/acp/launch.js"
import { nativeTurnScope, personalIdentity } from "../../smbot/src/agent/acp/turn-protocol.js"
import type { CodexSettingsResult } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { receive, type NativeOperation, type Query, type Snapshot, type Selection } from "./live/channel.js"

const model = z.string().regex(ACP_MODEL_ID)
const thought = z.string().regex(/^[a-zA-Z0-9_.:-]{1,100}$/)
const snapshot = z.strictObject({ model, thought, revision: z.int().nonnegative() })
const request = z.strictObject({
  scope: z.string().regex(/^[a-f0-9]{64}$/),
  preset: z.enum(["zcode", "deepseek"]),
  personal: personalIdentity,
  conversationId: z.uuid(),
  cwd: z.string().min(1).max(4096),
  at: z.int().nonnegative(),
  model: model.optional(),
  thought: thought.optional(),
})
type Auth = z.infer<typeof request>
type Options = {
  allowed?: (preset: string, scope: string) => boolean
  desktopOnline?: () => boolean
  desktopChanged?: (scope: string) => void
  beforeUpdate?: (scope: string) => void
  desktopWritten?: (scope: string) => void
  pairingGeneration?: () => number
  serverNow?: () => number
}
const same = (a: Selection, b: Selection) => a.model === b.model && a.thought === b.thought
type Peer = {
  terminalPid?: number
  writer?: boolean
  preset?: string
  seen?: number
  discovery?: boolean
  socket: Socket
  sessions: Map<string, string>
}
type Pending = { peer: Peer; id: string; resolve: (value?: unknown) => void }

// The local socket accepts only discovery hints and replies to our own queries.
// Neither the desktop nor the website gets to choose a binding on the other side.
export class DesktopSettings {
  private server = createServer((socket) => this.accept(socket))
  private peers = new Set<Peer>()
  private pending = new Map<string, Pending>()
  private hints = new Map<string, number>()
  private observed = new Map<string, number>()
  private busy = new Set<string>()
  private retry: NodeJS.Timeout
  private unpublish?: () => void
  private closed = false
  private now: () => number
  constructor(
    private db: DatabaseSync,
    private dir: string,
    private options: Options,
    private running: (scope: string) => boolean,
  ) {
    this.now = options.serverNow ?? Date.now
    const path = join(dir, "settings.sock")
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || Buffer.byteLength(path) >= 104)
      throw Error()
    const old = lstatSync(path, { throwIfNoEntry: false })
    if (old && (!old.isSocket() || old.uid !== stat.uid)) throw Error()
    db.exec(
      "CREATE TABLE IF NOT EXISTS desktop_settings(scope TEXT PRIMARY KEY REFERENCES bindings(scope),model TEXT,thought TEXT,at INTEGER)",
    )
    this.server.maxConnections = 64
    this.server.on("error", () => this.close())
    // Node unlinks its listen path on close, even if a successor already owns
    // that name. Give each process its own path within the same byte budget.
    const endpoint = join(dir, "s" + randomUUID().slice(0, 12))
    this.server.listen(endpoint).unref()
    const owned = lstatSync(endpoint, { throwIfNoEntry: false })
    if (!this.server.listening || !owned?.isSocket() || owned.uid !== stat.uid) {
      this.server.close()
      throw Error()
    }
    try {
      if (old) unlinkSync(path) // Only the holder of the single-instance lock publishes.
      linkSync(endpoint, path)
    } catch (error) {
      this.server.close()
      throw error
    }
    const ours = (name: string) => {
      const entry = lstatSync(name, { throwIfNoEntry: false })
      return entry?.isSocket() && entry.dev === owned.dev && entry.ino === owned.ino
    }
    this.unpublish = () => {
      if (ours(path)) unlinkSync(path)
    }
    let nextCheck = 0
    this.retry = setInterval(() => {
      if (!options.desktopOnline?.()) return
      // A pre-0.47.2 daemon can still unlink the shared path after its grace period.
      // linkSync never replaces a successor, symlink or unrelated file.
      if (performance.now() >= nextCheck) {
        nextCheck = performance.now() + 1000
        try {
          if (!lstatSync(path, { throwIfNoEntry: false }) && ours(endpoint)) linkSync(endpoint, path)
        } catch { /* Retry on the next online check. */ }
      }
      for (const [scope, next] of this.hints) {
        if (next > Date.now() || this.busy.has(scope) || this.running(scope)) continue
        this.hints.set(scope, Date.now() + 3000)
        options.desktopChanged?.(scope)
      }
    }, 150).unref()
  }
  get available() {
    return !this.closed
  }
  close() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.retry)
    try { this.unpublish?.() } catch { /* A later owner may have removed it already. */ }
    this.server.close()
    for (const p of this.peers) p.socket.destroy()
    for (const p of this.pending.values()) p.resolve()
    this.peers.clear()
  }
  inUse(scope: string) {
    return this.busy.has(scope) || [...this.peers].some(p => p.sessions.has(scope))
  }
  // A listening Daemon socket says nothing about the GUI. Hold a reference
  // to the same observer for the entire turn, including reconnect and ABA races.
  private readonly observers = new Set<() => void>()
  private notify() { for (const check of this.observers) check() }
  private peer(preset: string) {
    const peers = [...this.peers].filter((p) => p.preset === preset && !p.terminalPid && !p.socket.destroyed)
    const peer = peers[0]
    if (peers.length === 1 && peer?.seen !== undefined && performance.now() - peer.seen < 6500) return peer
  }
  connected(preset: string) { return !!this.peer(preset) }
  observe(preset: string, scope: string, lost: (busy: boolean) => void) {
    const initial = this.peer(preset)
    const check = () => {
      if (!initial || initial !== this.peer(preset) || this.inUse(scope)) lost(this.inUse(scope))
    }
    this.observers.add(check)
    const timer = setInterval(check, 1000).unref()
    check()
    return { check, release: () => { clearInterval(timer); this.observers.delete(check) } }
  }
  private accept(socket: Socket) {
    const peer: Peer = { socket, sessions: new Map() }
    this.peers.add(peer)
    socket.on("close", () => {
      this.peers.delete(peer)
      this.notify()
      for (const p of this.pending.values()) if (p.peer === peer) p.resolve()
      for (const scope of peer.sessions.keys()) this.removed(scope)
    })
    receive(socket, (frame) => {
      if (this.closed) return
      const { id, preset, requestId } = frame
      if (!requestId && preset !== "zcode" && preset !== "deepseek") return
      if (!requestId && typeof frame.ready === "boolean") {
        if (peer.preset && peer.preset !== preset) return socket.destroy()
        if (
          frame.terminalPid !== undefined &&
          (preset !== "zcode" || !Number.isSafeInteger(frame.terminalPid) || frame.terminalPid < 1 || !frame.writer)
        )
          return socket.destroy()
        if (peer.preset && peer.terminalPid !== frame.terminalPid) return socket.destroy()
        peer.terminalPid = frame.terminalPid
        peer.preset = preset
        peer.writer = frame.writer === true
        peer.seen = frame.ready ? performance.now() : undefined
        this.notify()
        return
      }
      if (preset === "deepseek" && frame.discovery === true) {
        peer.discovery = true
        return
      }
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) return
      if (requestId) {
        const p = this.pending.get(requestId)
        if (p?.peer === peer && p.id === id) p.resolve(frame.value)
        return
      }
      const row =
        preset === "zcode"
          ? this.db.prepare("SELECT scope FROM zcode_backends WHERE backend=?").get(id)
          : preset === "deepseek"
            ? this.db
                .prepare(
                  "SELECT scope FROM bindings WHERE native=? AND scope NOT IN (SELECT scope FROM zcode_backends)",
                )
                .get(id)
            : undefined
      if (typeof row?.scope !== "string" || this.options.allowed?.(preset, row.scope) === false) return
      const scope = row.scope
      if (frame.written === true) {
        if (preset === "deepseek" && peer.sessions.get(scope) === preset)
          this.options.desktopWritten?.(scope)
        return
      }
      if (frame.removed) {
        peer.sessions.delete(scope)
        this.removed(scope)
      } else {
        peer.sessions.set(scope, preset)
        this.notify()
        if (this.options.desktopOnline?.()) this.observed.set(scope, this.now())
        this.hints.set(scope, 0)
      }
    })
  }
  private removed(scope: string) {
    if ([...this.peers].some((p) => p.sessions.has(scope))) this.hints.set(scope, 0)
    else {
      this.hints.delete(scope)
      this.observed.delete(scope)
    }
  }
  private async query(peer: Peer, id: string, cwd: string, expected?: Snapshot, target?: Selection) {
    return snapshot.safeParse(await this.send(peer, id, cwd, { expected, target })).data
  }
  writer(preset: string) {
    return this.peer(preset)?.writer === true
  }

  // Pin the peer, the local binding and the daemon connection for the entire request.
  native(preset: string, scope: string, id: string, cwd: string) {
    const peer = this.peer(preset)
    if (!peer?.writer) return
    const valid = (create = false) => {
      if (
        this.closed ||
        !this.options.desktopOnline?.() ||
        this.options.allowed?.(preset, scope) === false ||
        this.peer(preset) !== peer ||
        !peer.writer
      )
        return false
      const row = this.db
        .prepare("SELECT native,backend FROM bindings LEFT JOIN zcode_backends USING(scope) WHERE scope=?")
        .get(scope)
      return create ? !row : preset === "deepseek" ? !row?.backend && row?.native === id : row?.backend === id
    }
    return async (native: NativeOperation) => {
      const create = native.action === "create"
      if (!valid(create)) return
      const result = await this.send(peer, id, cwd, { native })
      if (valid(create)) return result
    }
  }
  hasTerminal(scope?: string) {
    if (existsSync(join(this.dir, "zcode-disabled"))) return false
    return [...this.peers].some(
      (p) =>
        p.terminalPid &&
        (scope === undefined || p.sessions.has(scope)) &&
        p.preset === "zcode" &&
        p.seen !== undefined &&
        performance.now() - p.seen < 6500 &&
        !p.socket.destroyed,
    )
  }
  // An open window is an observer. A CLI can write only its own registered
  // session, and only while its PID is the sole native runtime in SQLite.
  terminal(scope: string, id: string, cwd: string, pid?: number) {
    const generation = this.options.pairingGeneration?.()
    const owner = () => {
      if (
        !generation ||
        !pid ||
        this.closed ||
        existsSync(join(this.dir, "zcode-disabled")) ||
        generation !== this.options.pairingGeneration?.() ||
        !this.options.desktopOnline?.() ||
        this.options.allowed?.("zcode", scope) === false
      )
        return
      const peers = [...this.peers].filter((p) => p.sessions.has(scope))
      const p = peers[0]
      if (
        peers.length !== 1 ||
        !p ||
        p.sessions.get(scope) !== "zcode" ||
        p.preset !== "zcode" ||
        p.terminalPid !== pid ||
        !p.writer ||
        p.socket.destroyed ||
        p.seen === undefined ||
        performance.now() - p.seen >= 6500
      )
        return
      if (this.db.prepare("SELECT backend FROM zcode_backends WHERE scope=?").get(scope)?.backend === id) return p
    }
    const peer = owner()
    if (!peer) return
    return async (native: NativeOperation) => {
      if (owner() !== peer) return
      const reply = await this.send(peer, id, cwd, { native })
      if (owner() === peer) return reply
    }
  }
  private send(peer: Peer, id: string, cwd: string, args: Partial<Query>) {
    const requestId = randomUUID()
    const q: Query = { requestId, id, cwd, ...args, deadline: Date.now() + 2000 }
    return new Promise<unknown>((finish) => {
      const resolve = (value?: unknown) => {
        clearTimeout(timer)
        this.pending.delete(requestId)
        finish(value)
      }
      const timer = setTimeout(resolve, 2000)
      this.pending.set(requestId, { peer, id, resolve })
      peer.socket.write(JSON.stringify(q) + "\n")
    })
  }
  private announced = new Map<string, number>()
  announce(scope: string, cwd: string) {
    if (this.closed || !this.options.desktopOnline?.() || this.running(scope) || this.options.allowed?.("deepseek", scope) === false) return
    const now = Date.now()
    if ((this.announced.get(scope) ?? 0) > now) return
    const peers = [...this.peers].filter(p => p.discovery && !p.socket.destroyed)
    if (peers.length !== 1 || peers[0]!.sessions.has(scope) || peers[0]!.socket.writableLength > 65536) return
    const id = this.db.prepare("SELECT native FROM bindings WHERE scope=? AND scope NOT IN (SELECT scope FROM zcode_backends)").get(scope)?.native
    if (typeof id !== "string") return
    for (const [key, until] of this.announced) if (until <= now) this.announced.delete(key)
    if (this.announced.size >= 64) return
    this.announced.set(scope, now + 30000)
    peers[0]!.socket.write(JSON.stringify({ discover: true, id, cwd }) + "\n")
  }
  private authorized(q: Auth, discover = false) {
    if (this.closed || !this.options.desktopOnline?.() || this.options.allowed?.(q.preset, q.scope) === false) return
    const { ownerId, agentId, hostId } = q.personal
    const generation = this.options.pairingGeneration?.()
    if (
      !generation ||
      nativeTurnScope(q.conversationId, ownerId, ownerId, agentId, hostId, generation, q.preset, q.cwd) !== q.scope
    )
      return
    const row = this.db
      .prepare("SELECT native,backend FROM bindings LEFT JOIN zcode_backends USING(scope) WHERE scope=?")
      .get(q.scope)
    const id = q.preset === "zcode" ? row?.backend : !row?.backend && row?.native
    if (typeof id !== "string") return
    const peers = [...this.peers].filter((p) => p.sessions.get(q.scope) === q.preset && !p.socket.destroyed)
    if (peers.length > 1) throw Error()
    if (peers[0]) return { peer: peers[0], id }
    if (discover && q.preset === "deepseek") this.announce(q.scope, q.cwd)
  }
  async sync(input: unknown): Promise<CodexSettingsResult> {
    const q = request.safeParse(input).data
    if (!q || q.at > this.now() + 5000) return { state: "unavailable" }
    const { scope } = q
    if (this.busy.has(scope)) return { state: "pending" }
    this.busy.add(scope)
    try {
      const active = this.authorized(q, true)
      if (!active) return { state: "unavailable" }
      const { peer, id } = active
      const verify = () => {
        const fresh = this.authorized(q)
        if (fresh?.peer !== peer || fresh.id !== id || this.running(scope)) throw Error()
      }
      verify()
      this.hints.delete(scope)
      const current = await this.query(peer, id, q.cwd)
      verify()
      if (!current) throw Error()
      const prior = this.db.prepare("SELECT model,thought,at FROM desktop_settings WHERE scope=?").get(scope) as
        | (Selection & { at: number })
        | undefined
      let at = prior?.at ?? 0
      const observedAt = this.observed.get(scope) ?? this.now()
      this.observed.delete(scope)
      if (prior && !same(prior, current)) at = Math.max(at + 1, observedAt)
      const target = { model: q.model ?? current.model, thought: q.thought ?? current.thought }
      let value = current
      if (q.preset === "zcode") {
        // Desktop is authoritative while visible. Never drive its menu, even on an older launcher.
        if (!same(current, target)) at = Math.max(at, q.at + 1, this.now())
        else at = Math.max(at, q.at)
      } else if (q.at > at || (q.at === at && q.at > 0 && prior && !same(prior, current))) {
        if (!same(current, target)) {
          this.options.beforeUpdate?.(scope)
          const result = await this.query(peer, id, q.cwd, current, target)
          verify()
          if (!result || !same(result, target)) throw Error()
          value = result
        }
        at = q.at
      } else if (!at || (at === q.at && !same(current, target))) at = Math.max(at + 1, this.now())
      if (!prior || prior.at !== at || !same(prior, value))
        this.db
          .prepare("INSERT OR REPLACE INTO desktop_settings VALUES(?,?,?,?)")
          .run(scope, value.model, value.thought, at)
      return { state: "ready", model: value.model, thought: value.thought, at }
    } catch {
      if (!this.closed && [...this.peers].some((p) => p.sessions.has(scope))) this.hints.set(scope, Date.now() + 700)
      return { state: "pending" }
    } finally {
      this.busy.delete(scope)
    }
  }
}

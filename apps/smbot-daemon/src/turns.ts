import { CommandReceipts } from "./command-receipts.js"
import { monitorWorkers } from "./command-processes.js"
import { beginDelivery } from "./deliveries.js"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { DatabaseSync } from "node:sqlite"
import { AcpConnection, AcpError, ACP_ERROR, type AcpTransportSink } from "../../smbot/src/agent/acp/stdio.js"
import { DAEMON_MAX_FRAME_BYTES, DAEMON_MAX_STREAMS } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { EMPLOYEE_IDLE_MS, TURN_RECOVERY_MS, nativeTurnScope, turnSelection, type SessionCheck, type SessionState, type TurnCommand, type TurnStart, type TurnState } from "../../smbot/src/agent/acp/turn-protocol.js"
import type { Logger } from "./log.js"
import { employeeMode, isAcpPresetId, SESSION_POLICY } from "../../smbot/src/agent/acp/presets.js"
import { desktopMode, recoverAgentInputs, sessionRoot, type DesktopMode } from "./background.js"
import { codexDesktopConnected, desktopTurn, desktopHistory, threadInfo, queue, openSharedDesktop, withEmployeeWriter, inspectWriter, type DesktopClient } from "./codex-desktop.js"
import { DesktopSettings } from "./desktop-settings.js"
import { CodexSettings } from "./codex-settings.js"
import { hasCodexGrant, checkCodexOwner, loadCodexSession, personalBinding } from "./codex-session.js"
import { SessionControl, changed, nextHead, digestText, type SessionHead } from "./session-control.js"
import { connectors } from "./connectors.js"
import type { NativeHarnessMode } from "./session-guards.js"
import { StreamManager, type StreamLauncher } from "./streams.js"
import { ZcodePluginCache } from "./zcode-plugin-cache.js"

interface RunnerOptions {
  serverNow?: () => number
  desktopOnline?: () => boolean
  desktopChanged?: (scope: string) => void
  watching?: () => boolean
  changed?: (scope: string) => void
  desktop?: (thread: string) => Promise<DesktopClient>
  inspectWriter?: typeof inspectWriter
  codexConnected?: () => Promise<boolean>
  mode?: (preset: string) => DesktopMode
  home: string
  nodeId: string
  pairingGeneration?: () => number
  log: Logger
  launch: StreamLauncher
  capacity: () => number
  available?: (signal: AbortSignal) => Promise<boolean>
  send: (s: TurnState) => void
}

interface Job {
  pid?: number
  state: TurnState
  controller: AbortController
  connection?: AcpConnection
  session?: string
  timer?: NodeJS.Timeout
  cancelled?: boolean
  confirmedAt?: number
  activity?: () => void
  lastSync?: number
}

type Row = { scope: string; snapshot: string | null }
const RETENTION = 24 * 3600_000
const MAX_WAITING = DAEMON_MAX_STREAMS

/** The socket owns neither the ACP process nor its output. Never persist or replay a prompt. */
export class TurnRunner {
  private readonly control: SessionControl
  private readonly syncing = new Set<string>()
  private readonly live?: DesktopSettings
  private readonly mode: (preset: string) => DesktopMode
  private background(scope: string) {
    return !!this.db.prepare("SELECT 1 FROM background_scopes WHERE scope=?").get(scope)
  }
  get desktopAvailable() { return this.live?.available }
  private writerConnected() { return (this.options.codexConnected ?? codexDesktopConnected)() }
  async connected(preset: string) {
    if (!isAcpPresetId(preset) || this.mode(preset) === "off") return false
    return connectors[preset].desktop === "writer"
      ? this.writerConnected()
      : !!this.live?.connected(preset)
  }
  private readonly inspecting = new Set<string>()
  async inspectSession(q: SessionCheck): Promise<SessionState["state"] | undefined> {
    const { scope, ownerId, agentId, hostId, conversationId, preset, cwd } = q
    const generation = this.options.pairingGeneration?.()
    if (this.closed || !generation || nativeTurnScope(conversationId, ownerId, ownerId, agentId, hostId,
        generation, preset, cwd) !== scope) return
    if (this.background(scope)) return "background"
    if ([...this.jobs.values()].some(job => job.state.scope === scope)) return "platform"
    const native = this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(scope)?.native
    if (this.mode(preset) === "off") return native ? "offline" : "background"
    if (this.inspecting.has(scope) || this.inspecting.size >= 4) return "checking"
    this.inspecting.add(scope)
    let client: DesktopClient | undefined
    try {
      const head = this.control.read(scope)
      if (!await this.connected(preset)) return "offline"
      if (preset !== "codex") return this.live?.inUse(scope) ? "desktop" : "ready"
      if (typeof native !== "string") return "ready"
      const writer = await (this.options.inspectWriter ?? inspectWriter)(native)
      if (writer === "free") return "ready"
      if (writer === "other") return "desktop"
      client = await (this.options.desktop ?? openSharedDesktop)(native)
      const { thread } = threadInfo.parse(await client.call("thread/read", { threadId: native }))
      if (thread.id !== native || thread.cwd !== cwd || thread.status?.type !== "idle") return "desktop"
      if (!queue.safeParse(await client.call("thread/queue/list", { threadId: native, limit: 1 })).success) return "desktop"
      if (head) await desktopHistory(client, native, head, AbortSignal.timeout(3000))
      return "ready"
    } catch (error) {
      if (error instanceof AcpError && error.code === "desktop_history_changed") return "changed"
      if (error instanceof AcpError && error.code === "desktop_unconfirmed") return "uncertain"
      return "checking"
    } finally {
      this.inspecting.delete(scope)
      client?.close()
    }
  }

  private async syncIdle<T>(params: unknown, run: () => Promise<T>) {
    const scope = (params as { scope?: unknown } | null)?.scope
    if (typeof scope !== "string" || this.closed) return { state: "unavailable" as const }
    if (this.syncing.has(scope) || [...this.jobs.values()].some(job => job.state.scope === scope))
      return { state: "pending" as const }
    try { this.control.read(scope) } catch { return { state: "unavailable" as const } }
    this.syncing.add(scope)
    try { return await run() } finally { this.syncing.delete(scope) }
  }
  async syncDesktop(params: unknown) {
    return this.live ? this.syncIdle(params, () => this.live!.sync(params)) : { state: "unavailable" as const }
  }
  private readonly settings: CodexSettings
  async syncSettings(params: unknown) {
    if (this.mode("codex") === "off") return { state: "unavailable" as const }
    return this.syncIdle(params, () => this.settings.sync(params))
  }
  readonly receipts: CommandReceipts
  private readonly db: DatabaseSync
  private readonly jobs = new Map<string, Job>()
  private readonly waiting = new Set<Job>()
  private readonly streams: StreamManager
  private readonly sinks = new Map<string, { sink: AcpTransportSink; job: Job }>()
  private readonly idle = new Map<string, { owner: boolean; connection: AcpConnection; session: string; model?: string; expires: number }>()
  private cursor = 0
  private readonly timer: NodeJS.Timeout
  private closed = false

  constructor(private readonly options: RunnerOptions) {
    this.mode = options.mode ?? desktopMode
    const key = createHash("sha256").update(options.nodeId).digest("hex")
    const file = join(options.home, "turns-" + key + ".sqlite")
    // Pairing, version checks and legacy clients must not initialize SQLite.
    const sqlite = process.getBuiltinModule("node:sqlite")
    if (!sqlite) throw new Error("请使用支持内置 SQLite 的 Node.js 22.13 或更高版本")
    this.db = new sqlite.DatabaseSync(file)
    if (process.platform !== "win32") chmodSync(file, 0o600)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS bindings(scope TEXT PRIMARY KEY, native TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS background_scopes(scope TEXT PRIMARY KEY REFERENCES bindings(scope));
      CREATE TABLE IF NOT EXISTS codex_owner_scopes(scope TEXT PRIMARY KEY REFERENCES bindings(scope));
      CREATE TABLE IF NOT EXISTS zcode_backends(scope TEXT PRIMARY KEY REFERENCES bindings(scope), backend TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS desktop_heads(scope TEXT PRIMARY KEY REFERENCES bindings(scope), digest TEXT NOT NULL, client TEXT);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, scope TEXT NOT NULL, expires INTEGER NOT NULL, snapshot TEXT, bytes INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS pending ON tasks(id) WHERE snapshot IS NOT NULL;
      CREATE INDEX IF NOT EXISTS expiry ON tasks(expires);

    `)
    this.receipts = new CommandReceipts(this.db)
    this.control = new SessionControl(this.db)
    this.settings = new CodexSettings(this.db, {
      ...options, background: scope => this.background(scope),
      beforeUpdate: async (scope, client, thread) => {
        const head = this.control.read(scope)
        if (!head) throw changed()
        await desktopHistory(client, thread, head, AbortSignal.timeout(3000))
      },
      watching: this.mode("codex") === "off" ? undefined : options.watching,
    })
    if (process.platform === "darwin" && options.desktopOnline && (this.mode("zcode") !== "off" || this.mode("deepseek") !== "off")) {
      try {
        this.live = new DesktopSettings(this.db, join(options.home, "live"),
          { ...options, allowed: (preset, scope) => this.mode(preset) !== "off" && !this.background(scope),
            beforeUpdate: scope => { this.control.read(scope) },
            desktopWritten: scope => this.control.invalidate(scope) },
          scope => [...this.jobs.values()].some(job => job.state.scope === scope))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") options.log.warn("turns", "桌面设置同步未启动")
      }
    }
    this.cleanup()
    for (const row of this.db.prepare("SELECT id FROM tasks WHERE snapshot IS NOT NULL").all()) {
      const state = this.read(String(row.id))
      if (state?.status === "running")
        this.save({ ...state, status: "interrupted", queued: undefined, ask: undefined,
          error: state.desktop ? "codex_desktop_pending" : "process_lost" }, false)
    }
    const plugins = new ZcodePluginCache(options.home, options.log)
    void recoverAgentInputs(options.home, options.log).then(() => plugins.recover())
    this.streams = new StreamManager({
      daemonHome: options.home,
      onZcodeClosed: root => { void plugins.released(root) },
      log: options.log,
      launch: options.launch,
      maxStreams: DAEMON_MAX_STREAMS,
      sink: {
        spawned: (id, pid) => {
          const stream = this.sinks.get(id)
          if (stream) stream.job.pid = pid
        },
        stderr: () => {},
        stdout: (id, data) => this.sinks.get(id)?.sink.data(data + "\n"),
        failed: (id, code) => {
          const sink = this.sinks.get(id)?.sink
          if (code === "frame_too_large") sink?.frameTooLarge()
          else if (code === "too_many_streams") sink?.spawnFailed(ACP_ERROR.HOST_BUSY)
          else sink?.spawnFailed()
          this.sinks.delete(id)
        },
        exit: (id, code, signal) => {
          this.sinks.get(id)?.sink.exit(code, signal)
          this.sinks.delete(id)
        },
      },
    })
    this.timer = setInterval(() => {
      try {
        this.cleanup()
        this.replay()
      } catch {
        options.log.error("turns", "本地回复暂时无法读取")
      }
    }, 5000)
    this.timer.unref()
  }

  get running() {
    return this.jobs.size
  }
  get size() {
    // Closing processes still count until the OS reports exit. Waiting jobs own no process.
    return Math.max(this.streams.size, this.jobs.size - this.waiting.size + this.idle.size)
  }
  get queued() {
    return this.waiting.size
  }
  disconnected() {
    for (const job of this.waiting) job.confirmedAt = undefined
  }

  private async waitForSlot(job: Job, signal: AbortSignal, deadline: number) {
    const confirmed = () => job.confirmedAt !== undefined && performance.now() - job.confirmedAt < 10_000
    this.waiting.add(job)
    try {
      for (;;) {
        signal.throwIfAborted()
        const first = this.waiting.values().next().value === job
        if (first && confirmed() && this.size < this.options.capacity() && await this.options.available!(signal)) {
          signal.throwIfAborted()
          if (Date.now() >= deadline) throw new AcpError(ACP_ERROR.TIMEOUT)
          if (confirmed() && this.size < this.options.capacity()) {
            if (job.state.queued) {
              delete job.state.queued
              this.save(job.state)
            }
            return
          }
        }
        if (!job.state.queued) {
          job.state.queued = true
          // A matching sync follows the platform's ownership and cancellation checks.
          job.confirmedAt = undefined
          this.save(job.state)
        }
        await delay(500, undefined, { signal })
      }
    } finally {
      this.waiting.delete(job)
    }
  }

  private cleanup() {
    this.db.prepare("DELETE FROM tasks WHERE expires < ?").run(Date.now())
    for (const [scope, lease] of this.idle) {
      if (lease.expires < Date.now() || !lease.connection.alive) {
        this.idle.delete(scope)
        lease.connection.close()
      }
    }
  }

  private read(id: string) {
    const row = this.db.prepare("SELECT snapshot FROM tasks WHERE id=?").get(id)
    return row?.snapshot ? (JSON.parse(String(row.snapshot)) as TurnState) : undefined
  }

  // Limit both the amount materialized from SQLite and per-tick WebSocket pressure.
  replay() {
    const rows = this.db
      .prepare("SELECT rowid,id FROM tasks WHERE snapshot IS NOT NULL AND rowid>? ORDER BY rowid LIMIT 8")
      .all(this.cursor)
    for (const row of rows) {
      this.cursor = Number(row.rowid)
      const state = this.read(String(row.id))
      if (state) this.options.send(state)
    }
    if (rows.length < 8) this.cursor = 0
  }

  private save(state: TurnState, publish = true) {
    state.seq++
    let data = JSON.stringify(state)
    if (state.outputs && Buffer.byteLength(data) > DAEMON_MAX_FRAME_BYTES) {
      delete state.outputs
      data = JSON.stringify(state)
    }
    if (Buffer.byteLength(data) > DAEMON_MAX_FRAME_BYTES) {
      Object.assign(state, { status: "failed", error: "too_large", text: "", ask: undefined })
      data = JSON.stringify(state)
      this.jobs.get(state.id)?.controller.abort()
    }
    // Keep the deduplication row and the final receipt for a full day after work,
    // including turns that run longer than the retention interval.
    this.db.prepare("UPDATE tasks SET snapshot=?,bytes=?,expires=? WHERE id=?")
      .run(data, Buffer.byteLength(data), Date.now() + RETENTION, state.id)
    if (publish) this.options.send({ ...state })
  }

  handle(frame: TurnCommand) {
    if (this.closed) return
    const { id, scope } = frame
    const row = this.db.prepare("SELECT scope,snapshot FROM tasks WHERE id=?").get(id) as Row | undefined
    if (row && row.scope !== scope) return
    const job = this.jobs.get(id)
    if (frame.t === "turn.cancel") {
      if (job) {
        job.cancelled = true
        job.controller.abort()
      }
      // Delayed starts can outlive the connection that carried a cancellation.
      if (row) this.db.prepare("UPDATE tasks SET snapshot=NULL,bytes=0 WHERE id=?").run(id)
      else this.db.prepare("INSERT INTO tasks VALUES(?,?,?,NULL,0)").run(id, scope, Date.now() + 11 * 60_000)
      return
    }
    if (frame.t === "turn.answer") {
      if (
        job?.state.ask?.id === frame.requestId &&
        job.session &&
        job.connection?.answerElicitation(frame.requestId, { action: "accept", content: frame.content }, job.session) === "ok"
      ) {
        job.state.ask = undefined
        job.activity?.()
        this.save(job.state)
      }
      return
    }
    const state: TurnState | undefined = row?.snapshot ? JSON.parse(row.snapshot) : undefined
    if (frame.t === "turn.ack") {
      if (state && state.status !== "running" && frame.seq === state.seq)
        this.db.prepare("UPDATE tasks SET snapshot=NULL WHERE id=?").run(id)
      return
    }
    if (frame.t === "turn.sync" || row) {
      if (frame.t === "turn.sync" && job && frame.seq === job.state.seq) {
        if (job.state.queued) job.confirmedAt = performance.now()
        if (job.activity) job.lastSync = Date.now()
      }
      if (state && (frame.t === "turn.start" || state.seq > frame.seq)) this.options.send(state)
      if (!state && frame.t === "turn.sync")
        this.options.send({ t: "turn.state", id, scope, seq: 1, status: "missing", text: "" })
      return
    }
    const initial: TurnState = { t: "turn.state", id, scope, seq: 1, status: "running", text: "" }
    const remaining = frame.deadline - Date.now()
    const queueable = !!this.options.available && isAcpPresetId(frame.preset) && frame.preset !== "codeagent"
    // Reserve room for each live task to grow to a full frame. Avoid scanning stored reply bodies.
    const bytes = this.db.prepare("SELECT sum(bytes) AS bytes,count(*) AS n FROM tasks WHERE snapshot IS NOT NULL").get()!
    if (
      this.syncing.has(scope) || remaining <= 0 ||
      remaining > 11 * 60_000 ||
      Number(bytes.n) >= 256 ||
      Number(bytes.bytes) + (this.jobs.size + 1) * DAEMON_MAX_FRAME_BYTES > 160 * 1024 * 1024 ||
      [...this.jobs.values()].some((j) => j.state.scope === scope) ||
      (queueable ? this.waiting.size >= MAX_WAITING : this.size >= this.options.capacity() && !this.idle.has(scope))
    ) {
      this.options.send({ ...initial, status: "failed", error: "acp_host_busy" })
      return
    }
    this.db.prepare("INSERT INTO tasks VALUES(?,?,?,?,0)").run(id, scope, Date.now() + RETENTION, JSON.stringify(initial))
    const lease = this.idle.get(scope)
    this.idle.delete(scope)
    const warm = !frame.employee && lease?.connection.alive && lease.owner === this.isOwner(frame) && lease.model === frame.model && !frame.required
    if (!warm) lease?.connection.close()
    const connection = warm ? lease.connection : undefined
    const task: Job = { state: initial, controller: new AbortController(), connection, session: warm ? lease.session : undefined }
    this.jobs.set(id, task)
    void this.run(task, frame, remaining, queueable).catch(() => this.options.log.error("turns", "本轮本地存储失败，未重新执行"))
  }

  // This identity is supplied by the platform after checking the logged-in user.
  // Rebuild both owner slots from a single id and the local pairing generation.
  private isOwner(frame: TurnStart) {
    const identity = frame.ownerSession
    const generation = this.options.pairingGeneration?.()
    if (!identity || !generation) return false
    const { conversationId, ownerId, agentId, hostId } = identity
    return frame.scope === nativeTurnScope(conversationId,ownerId,ownerId,agentId,hostId,generation,frame.preset,frame.cwd)
  }

  // The caller and the computer owner are distinct for a shared assistant.
  // Only a matching native scope may use the employee adapter mode. Desktop,
  // file delivery and settings remain exclusive to the verified owner.
  private employeeTurn(frame: TurnStart, owner: boolean) {
    const id = frame.employee
    if (!id) return false
    const generation = this.options.pairingGeneration?.()
    if (!generation || !employeeMode(frame.preset) || owner !== (id.ownerId === id.agentOwnerId) ||
        (!owner && (frame.codexOwner || frame.personal || frame.reportFiles || frame.syncedSettings)) ||
        frame.scope !== nativeTurnScope(id.conversationId, id.ownerId, id.agentOwnerId, id.agentId, id.hostId,
          generation, frame.preset, frame.cwd)) throw new AcpError("session_restore_failed")
    return true
  }

  private connect(job: Job, frame: TurnStart, storage: string | undefined, owner: boolean, nativeMode?: NativeHarnessMode) {
    const connection: AcpConnection = new AcpConnection(
      (sink) => {
        const streamId = randomUUID()
        this.sinks.set(streamId, {sink, job})
        const streams = this.streams
        streams.open({ streamId, preset: frame.preset, cwd: frame.cwd }, storage, () => connection.codexWorkspaceActive, owner, nativeMode)
        return {
          write: (data) => {
            streams.write(streamId, data)
            return this.sinks.has(streamId)
          },
          endInput: () => streams.endInput(streamId),
          terminate: () => streams.kill(streamId, false),
          kill: () => streams.kill(streamId, true),
          stderrBytes: 0,
        }
      },
      { sessionCwd: frame.cwd, model: frame.model, preset: frame.preset },
    )
    return connection
  }

  private async run(job: Job, frame: TurnStart, remaining: number, queueable: boolean) {
    const { state, controller } = job
    const { scope, id } = frame
    const signal = controller.signal
    const expire = () => controller.abort(new DOMException("运行超时", "TimeoutError"))
    let timeout = setTimeout(expire, remaining).unref()
    let workerRunning: (() => Promise<boolean>) | undefined
    let desktopCommandAt: number | undefined
    let revision = 0
    const canRenew = () => !signal.aborted && !this.closed && job.lastSync !== undefined &&
      Date.now() - job.lastSync < TURN_RECOVERY_MS
    const checkIdle = async () => {
      if (!frame.monitorCommands || !canRenew() || state.ask) return expire()
      const checking = revision
      const desktopRunning = desktopCommandAt !== undefined && performance.now() - desktopCommandAt < 15_000
      const running = state.desktop ? desktopRunning :
        job.connection?.executingCommand && workerRunning && await workerRunning().catch(() => false)
      // Output, cancellation or completion while the OS query was in flight wins.
      if (revision !== checking || signal.aborted || this.closed) return
      if (!running || !canRenew() || (!state.desktop && !job.connection?.executingCommand)) return expire()
      state.quietCommandAt = this.options.serverNow?.() ?? Date.now()
      try { this.save(state) } catch { controller.abort(); return }
      if (revision === checking && !signal.aborted && !this.closed)
        timeout = setTimeout(checkIdle, 60_000).unref()
    }
    let deliverySteps: TurnState["steps"]
    let collect: Awaited<ReturnType<typeof beginDelivery>> | undefined
    let history = ""
    let observer: ReturnType<DesktopSettings["observe"]> | undefined
    let collision: string | undefined
    let submitted = false
    let linked = false
    let previous: SessionHead | undefined
    let next: SessionHead | undefined
    let bound = ""
    let event: string | undefined
    const submit = () => {
      if (linked) {
        if (!state.bound || !bound) throw new AcpError("session_restore_failed")
        this.control.submit(scope, bound, id, previous)
      }
      submitted = true
      if (frame.renewOnActivity && frame.employee) {
        clearTimeout(timeout)
        timeout = setTimeout(checkIdle, EMPLOYEE_IDLE_MS).unref()
        job.lastSync = Date.now()
        job.activity = () => {
          // A lost platform must not leave an orphan renewing itself forever.
          // A matching sync follows the platform's account and ownership checks.
          if (!canRenew()) return
          revision++
          if (state.quietCommandAt === undefined) timeout.refresh()
          else {
            clearTimeout(timeout)
            timeout = setTimeout(checkIdle, EMPLOYEE_IDLE_MS).unref()
          }
          const now = this.options.serverNow?.() ?? Date.now()
          // Renew locally on each event. Send only a timestamp, at most once a minute.
          if (state.quietCommandAt !== undefined || state.activityAt === undefined || now - state.activityAt >= 60_000) {
            delete state.quietCommandAt
            state.activityAt = now
            progress()
          }
        }
        job.activity()
      }
    }
    let restoring = false
    const progress = () => {
      job.timer ??= setTimeout(() => {
        job.timer = undefined
        if (signal.aborted || this.closed) return
        try {
          this.save(state)
        } catch {
          controller.abort()
        }
      }, 250)
    }
    const personal = () => (frame.preset !== "codex" || !!frame.platformControls) && personalBinding(this.options, frame)
    const prepareDelivery = async () => {
      if (!frame.reportFiles) return
      await collect?.()
      collect = await beginDelivery(frame.cwd)
    }
    const runDesktop = async (thread: string, ordinary: boolean, open = this.options.desktop ?? openSharedDesktop) => {
      const authorize = () => {
        signal.throwIfAborted()
        if (this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(scope)?.native !== thread ||
            (ordinary ? !personal() : !checkCodexOwner(this.db, this.options, frame))) throw new AcpError("codex_mode_unavailable")
      }
      if (frame.text === "/compact") throw new AcpError("compact_unavailable")
      restoring = false
      authorize()
      state.bound = true
      state.text = await desktopTurn(open, thread, frame, signal, authorize, (model, thought, prefix) => {
        next = nextHead(frame.text, prefix, id)
        submit()
        if (frame.employee) state.selection = turnSelection.safeParse({ model, thought: thought ?? undefined }).data
        state.desktop = true
        this.save(state)
      }, prepareDelivery, previous, frame.renewOnActivity ? () => job.activity?.() : undefined,
      frame.monitorCommands ? running => { desktopCommandAt = running ? performance.now() : undefined } : undefined)
      signal.throwIfAborted()
      state.status = "complete"
    }
    try {
      if (queueable && !job.connection) {
        job.confirmedAt = performance.now()
        await this.waitForSlot(job, signal, frame.deadline)
        signal.throwIfAborted()
      }
      const owner = this.isOwner(frame)
      if (frame.ownerSession && !owner) throw new AcpError("session_restore_failed")
      const autonomous = this.employeeTurn(frame, owner)
      const mode = this.mode(frame.preset)
      const native = this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(scope)?.native
      const pinned = frame.preset === "codex" && native &&
        this.db.prepare("SELECT 1 FROM codex_owner_scopes WHERE scope=?").get(scope)
      if (pinned && !checkCodexOwner(this.db, this.options, frame)) throw new AcpError("codex_mode_unavailable")
      if (!isAcpPresetId(frame.preset)) throw new AcpError("session_restore_failed")
      // A background binding never becomes a desktop binding after a preference change.
      // Unmarked bindings predate isolation and may refer to the owner's personal store.
      const connector = connectors[frame.preset]
      const guarded = connector.desktop !== "none"
      const background = guarded && this.background(scope)
      // A native binding plus the local owner marker are required. An RPC
      // cannot turn a new, shared or isolated session into a desktop thread.
      const resumeEmployee = frame.preset === "codex" && typeof native === "string" && !background &&
        owner && autonomous && frame.required && personal() &&
        (mode !== "off" || (process.platform === "darwin" && process.env.SMBOT_CODEX_DESKTOP === undefined)) &&
        !!(pinned || this.db.prepare("SELECT 1 FROM codex_personal_scopes WHERE scope=?").get(scope))
      linked = resumeEmployee || guarded && mode !== "off" && !background &&
        (personal() || hasCodexGrant(this.options, frame))
      if (guarded && !background && !linked && owner && mode !== "off") throw new AcpError("desktop_offline")
      if (guarded && native && !linked && !background) {
        state.error = "desktop_disabled"
        state.status = "failed"
        return
      }
      if (linked && native) {
        bound = String(native)
        previous = this.control.read(scope)
      }
      if (linked && connector.desktop === "observer") {
        if (!this.live?.available || !this.options.desktopOnline?.()) throw new AcpError("desktop_offline")
        if (this.live.inUse(scope)) throw new AcpError("desktop_in_use")
        observer = this.live.observe(frame.preset, scope, busy => {
          collision ??= submitted ? "desktop_interrupted" : busy ? "desktop_in_use" : "desktop_offline"
          controller.abort()
        })
        signal.throwIfAborted()
      }
      const tryWriter = (thread: string) => withEmployeeWriter(thread, signal, frame.deadline,
        open => runDesktop(thread, !pinned, open), this.options.inspectWriter,
        this.options.desktop ? () => this.options.desktop!(thread) : undefined)
      // Avoid launching a second ACP process against a known loaded thread.
      if (resumeEmployee && await tryWriter(String(native))) return
      signal.throwIfAborted()
      if (linked && connector.desktop === "writer" && !(await this.writerConnected()))
        throw new AcpError("desktop_offline")
      signal.throwIfAborted()
      const root = guarded && !linked ? sessionRoot(this.options.home, frame.preset, scope) : undefined
      const nativeMode = autonomous ? connector.prepareMode?.() : undefined
      const connection = job.connection ??= this.connect(job, frame, linked ? "desktop" : root, owner || autonomous, nativeMode)
      if (!job.session) {
        restoring = !!native || frame.required
        connection.enableFormElicitation()
        await connection.initialize(signal, resumeEmployee ? {
          sessionId: native,
          authorize: () => {
            signal.throwIfAborted()
            if (!personal() || !this.isOwner(frame) || this.background(scope) ||
                this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(scope)?.native !== native ||
                !(pinned ? checkCodexOwner(this.db, this.options, frame)
                  : this.db.prepare("SELECT 1 FROM codex_personal_scopes WHERE scope=?").get(scope)))
              throw new AcpError("session_restore_failed")
          },
        } : undefined)
        const policy = SESSION_POLICY[frame.preset].resume
        if ((frame.required && !native) || (policy !== "optional" && !connection.supportsLoad))
          throw new AcpError("session_restore_failed")
        const bind = (session: string) => {
          if (!connection.supportsLoad || signal.aborted || this.closed) return
          this.db.exec("BEGIN IMMEDIATE")
          try {
            this.db.prepare("INSERT INTO bindings VALUES(?,?)").run(scope, session)
            if (root) this.db.prepare("INSERT INTO background_scopes VALUES(?)").run(scope)
            this.db.exec("COMMIT")
          } catch (error) { this.db.exec("ROLLBACK"); throw error }
          state.bound = true
          bound = session
        }
        const thread = native ? String(native) : undefined
        try {
          job.session = await connector.open({ db: this.db, connection, signal, frame, root, native: thread, bind })
        } catch (err) {
          if (!thread || frame.preset !== "codex" || !(err instanceof AcpError) || err.code !== "codex_session_busy") throw err
          // An employee binding is owner-scoped even when it predates the
          // local grant mechanism or never needed a grant. Never promote it.
          if (!linked) throw err
          if (resumeEmployee) {
            restoring = false
            if (await tryWriter(thread)) return
            // The original writer closed during discovery. Retry load only.
            restoring = true
            job.session = await loadCodexSession(connection, thread, signal)
          } else {
            if (mode !== "collaborate") throw err
            if (!pinned && !(frame.syncedSettings && personal() && (!autonomous || (owner && frame.required)))) throw err
            connection.close()
            await runDesktop(thread, !pinned)
            return
          }
        }
        if (native) state.bound = true
        if (linked) {
          event = nativeMode?.cursor?.(job.session)
          if (event !== undefined) {
            if (native && previous?.event !== event) throw changed()
          } else if (previous?.event || previous?.digest !== connection.replayedPromptDigest ||
              previous?.chain && previous.chain !== connection.replayedHistory) throw changed()
        }
        if (!native) history = frame.history
        restoring = false
      }
      signal.throwIfAborted()
      if (linked && frame.preset === "codex" && personal()) this.settings.remember(scope)
      if (!autonomous && frame.preset === "codex" && checkCodexOwner(this.db, this.options, frame)) {
        await connection.setCodexFullAccess(job.session, signal)
        signal.throwIfAborted()
        checkCodexOwner(this.db, this.options, frame)
      }
      if (frame.thought && (frame.preset !== "zcode" || native))
        await connection.applyThought(job.session, frame.thought, signal)
      if (autonomous) {
        await connection.prepareEmployeeTurn(job.session, signal, nativeMode?.verify, frame.planOnly)
        if (pinned) checkCodexOwner(this.db, this.options, frame)
        if (owner) state.selection = turnSelection.safeParse(connection.sessionSelection).data
      }
      if (frame.text === "/compact") {
        if (!native && history) throw new AcpError("compact_unavailable")
        await connection.requireCompact()
        history = ""
      }
      if (linked && this.live?.inUse(scope)) throw new AcpError("desktop_in_use")
      this.save(state)
      await prepareDelivery()
      if (autonomous && frame.renewOnActivity && frame.monitorCommands && job.pid && job.pid > 1)
        workerRunning = await monitorWorkers(job.pid, signal).catch(() => undefined)
      observer?.check()
      if (linked && connector.desktop === "writer" && !(await this.writerConnected()))
        throw new AcpError("desktop_offline")
      signal.throwIfAborted()
      if (linked && !personal() && !hasCodexGrant(this.options, frame)) throw new AcpError("desktop_disabled")
      if (pinned) checkCodexOwner(this.db, this.options, frame)
      if (linked && nativeMode?.cursor && event !== nativeMode.cursor(job.session)) throw changed()
      submit()
      const result = await connection.prompt(job.session, history + frame.text, signal, {
        autonomous, finalOnly: autonomous,
        onActivity: job.activity,
        ownerPermissions: owner && !autonomous,
        onSteps: autonomous ? (collect ? steps => { deliverySteps = steps } : undefined) : frame.reportSteps ? steps => {
          state.steps = steps
          progress()
        } : undefined,
        onText: autonomous ? undefined : (text) => {
          if (frame.preset === "zcode" && /\[(?:Turn failed:|回合失败：)/.test(text)) return
          state.text = text
          progress()
        },
        onPermissionDenied: () => {
          state.denials = (state.denials ?? 0) + 1
          progress()
        },
        onElicitation: ({ id, message, fields }) => {
          job.activity?.()
          state.ask = { id, message, fields }
          this.save(state)
        },
      })
      signal.throwIfAborted()
      state.usage = connection.usage
      if (result.stopReason === "cancelled") throw new AcpError(ACP_ERROR.ABORTED)
      if (!["end_turn", "max_tokens"].includes(result.stopReason) || !result.text.trim()) throw new AcpError("incomplete")
      connector.validate?.(result.text)
      observer?.check()
      signal.throwIfAborted()
      if (linked) {
        if (connector.desktop === "writer" && !(await this.writerConnected())) throw new AcpError("desktop_interrupted")
        signal.throwIfAborted()
        const after = nativeMode?.cursor?.(job.session)
        if (event !== undefined && (!after || event === after)) throw new AcpError("desktop_unconfirmed")
        next = after ? { digest: digestText(history + frame.text), client: null, event: after }
          : nextHead(history + frame.text, connection.replayedHistory)
      }
      state.text = result.text + (result.stopReason === "max_tokens" ? "\n\n（已达到回复长度上限，可发送“继续”）" : "")
      state.status = "complete"
      if (state.bound && !native && frame.preset === "deepseek" && linked && personal() && this.live)
        connection.onClose(() => { if (!this.closed && personal()) this.live?.announce(scope, frame.cwd) })
      if (!autonomous && !state.bound && connection.alive && this.idle.size < 8 && this.size < this.options.capacity() - 1)
        this.idle.set(scope, { owner, connection, session: job.session, model: frame.model, expires: Date.now() + 30 * 60_000 })
    } catch (error) {
      const code = error instanceof AcpError ? error.code : "failed"
      state.status = signal.aborted || code === ACP_ERROR.ABORTED ? "interrupted" : "failed"
      if (code === "desktop_history_changed" && bound && !this.closed) this.control.invalidate(scope)
      state.error = collision ?? (code.startsWith("desktop_") ? code : state.queued && (signal.aborted || code === ACP_ERROR.TIMEOUT)
        ? "queue_timeout"
        : signal.aborted
        ? state.desktop ? "codex_desktop_pending"
          : job.activity && signal.reason?.name === "TimeoutError" ? "employee_idle_timeout" : ACP_ERROR.TIMEOUT
        : restoring && ![ACP_ERROR.HOST_BUSY, ACP_ERROR.SELECTION_MISMATCH, ACP_ERROR.MODEL_UNAVAILABLE, ACP_ERROR.SESSION_BUSY, "codex_session_busy", "zcode_binding_invalid"].includes(code)
          ? "session_restore_failed"
          : code)
      if (linked && submitted && !collision && code === "incomplete") state.error = "desktop_unconfirmed"
      if (collision) {
        state.status = submitted ? "interrupted" : "failed"
        state.text = ""
      }
    } finally {
      revision++
      delete state.quietCommandAt
      delete state.queued
      clearTimeout(timeout)
      clearTimeout(job.timer)
      if (collect) {
        try {
          const files = await collect(state.status === "complete" ? state.text : undefined, deliverySteps ?? state.steps)
          if (files.length) state.outputs = files
        } catch { this.options.log.warn("turns", "本轮交付文件收集失败") }
      }
      observer?.release()
      this.jobs.delete(id)
      if (this.idle.get(scope)?.connection !== job.connection) job.connection?.close()
      state.ask = undefined
      if (this.closed || job.cancelled) return
      if (linked && submitted && state.status === "complete") {
        try {
          if (signal.aborted || !next) throw new AcpError("desktop_unconfirmed")
          this.control.confirm(scope, bound, id, next, () => {
            this.save(state, false)
            return state.status === "complete"
          })
        } catch {
          Object.assign(state, { text: "", outputs: undefined, status: "interrupted", error: collision ?? "desktop_unconfirmed" })
          this.save(state, false)
        }
        this.options.send({ ...state })
      } else this.save(state)
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.timer)
    for (const job of this.jobs.values()) {
      clearTimeout(job.timer)
      job.controller.abort()
      job.connection?.close()
      if (!job.cancelled) this.save({ ...job.state, status: "interrupted", queued: undefined, ask: undefined,
        error: job.state.desktop ? "codex_desktop_pending" : "process_lost" }, false)
    }
    for (const lease of this.idle.values()) lease.connection.close()
    this.streams.closeAll("stop")
    this.live?.close()
    this.settings.close()
    this.db.close()
  }
}

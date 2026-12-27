import { createHash, randomUUID } from "node:crypto"
import { chmodSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { AcpConnection, AcpError, ACP_ERROR, type AcpTransportSink } from "../../smbot/src/agent/acp/stdio.js"
import { DAEMON_MAX_FRAME_BYTES, DAEMON_MAX_STREAMS } from "../../smbot/src/agent/acp/daemon-protocol.js"
import type { TurnCommand, TurnStart, TurnState } from "../../smbot/src/agent/acp/turn-protocol.js"
import type { Logger } from "./log.js"
import { isAcpPresetId, SESSION_POLICY } from "../../smbot/src/agent/acp/presets.js"
import { desktopTurn, openMacDesktop, openSharedDesktop, prepareMacDesktop } from "./codex-desktop.js"
import { DesktopSettings } from "./desktop-settings.js"
import { CodexSettings } from "./codex-settings.js"
import { checkCodexOwner, loadCodexSession, personalBinding } from "./codex-session.js"
import { openZcodeSession } from "./session-guards.js"
import { StreamManager, type StreamLauncher } from "./streams.js"

interface RunnerOptions {
  serverNow?: () => number
  desktopOnline?: () => boolean
  desktopChanged?: (scope: string) => void
  watching?: () => boolean
  changed?: (scope: string) => void
  desktop?: typeof openMacDesktop
  preferredDesktop?: typeof openMacDesktop
  home: string
  nodeId: string
  pairingGeneration?: () => number
  log: Logger
  launch: StreamLauncher
  capacity: () => number
  send: (s: TurnState) => void
}

interface Job {
  state: TurnState
  controller: AbortController
  connection?: AcpConnection
  session?: string
  timer?: NodeJS.Timeout
  cancelled?: boolean
}

type Row = { scope: string; snapshot: string | null }
const RETENTION = 24 * 3600_000

/** The socket owns neither the ACP process nor its output. Never persist or replay a prompt. */
export class TurnRunner {
  private readonly live?: DesktopSettings
  get desktopAvailable() { return this.live?.available }
  async syncDesktop(params: unknown) { return this.live?.sync(params) ?? { state: "unavailable" as const } }
  private readonly settings: CodexSettings
  syncSettings(params: unknown) { return this.settings.sync(params) }
  private readonly db: DatabaseSync
  private readonly jobs = new Map<string, Job>()
  private readonly streams: StreamManager
  private readonly sinks = new Map<string, AcpTransportSink>()
  private readonly idle = new Map<string, { connection: AcpConnection; session: string; model?: string; expires: number }>()
  private cursor = 0
  private readonly timer: NodeJS.Timeout
  private closed = false

  constructor(private readonly options: RunnerOptions) {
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
      CREATE TABLE IF NOT EXISTS codex_owner_scopes(scope TEXT PRIMARY KEY REFERENCES bindings(scope));
      CREATE TABLE IF NOT EXISTS zcode_backends(scope TEXT PRIMARY KEY REFERENCES bindings(scope), backend TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, scope TEXT NOT NULL, expires INTEGER NOT NULL, snapshot TEXT, bytes INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS pending ON tasks(id) WHERE snapshot IS NOT NULL;
      CREATE INDEX IF NOT EXISTS expiry ON tasks(expires);
    `)
    this.settings = new CodexSettings(this.db, options)
    if (process.platform === "darwin" && options.desktopOnline) {
      try {
        this.live = new DesktopSettings(this.db, join(options.home, "live"), options,
          scope => [...this.jobs.values()].some(job => job.state.scope === scope))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") options.log.warn("turns", "桌面设置同步未启动")
      }
    }
    this.cleanup()
    for (const row of this.db.prepare("SELECT id FROM tasks WHERE snapshot IS NOT NULL").all()) {
      const state = this.read(String(row.id))
      if (state?.status === "running")
        this.save({ ...state, status: "interrupted", ask: undefined, error: "process_lost" }, false)
    }
    this.streams = new StreamManager({
      log: options.log,
      launch: options.launch,
      maxStreams: DAEMON_MAX_STREAMS,
      sink: {
        spawned: () => {},
        stderr: () => {},
        stdout: (id, data) => this.sinks.get(id)?.data(data + "\n"),
        failed: (id, code) => {
          const sink = this.sinks.get(id)
          if (code === "frame_too_large") sink?.frameTooLarge()
          else sink?.spawnFailed()
          this.sinks.delete(id)
        },
        exit: (id, code, signal) => {
          this.sinks.get(id)?.exit(code, signal)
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
    return Math.max(this.streams.size, this.jobs.size + this.idle.size)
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
    if (Buffer.byteLength(data) > DAEMON_MAX_FRAME_BYTES) {
      Object.assign(state, { status: "failed", error: "too_large", text: "", ask: undefined })
      data = JSON.stringify(state)
      this.jobs.get(state.id)?.controller.abort()
    }
    this.db.prepare("UPDATE tasks SET snapshot=?,bytes=? WHERE id=?").run(data, Buffer.byteLength(data), state.id)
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
      this.db.prepare("UPDATE tasks SET snapshot=NULL WHERE id=?").run(id)
      return
    }
    if (frame.t === "turn.answer") {
      if (
        job?.state.ask?.id === frame.requestId &&
        job.session &&
        job.connection?.answerElicitation(frame.requestId, { action: "accept", content: frame.content }, job.session) === "ok"
      ) {
        job.state.ask = undefined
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
      if (state && (frame.t === "turn.start" || state.seq > frame.seq)) this.options.send(state)
      if (!state && frame.t === "turn.sync")
        this.options.send({ t: "turn.state", id, scope, seq: 1, status: "missing", text: "" })
      return
    }
    const initial: TurnState = { t: "turn.state", id, scope, seq: 1, status: "running", text: "" }
    const remaining = frame.deadline - Date.now()
    // Reserve room for each live task to grow to a full frame. Avoid scanning stored reply bodies.
    const bytes = this.db.prepare("SELECT sum(bytes) AS bytes,count(*) AS n FROM tasks WHERE snapshot IS NOT NULL").get()!
    if (
      remaining <= 0 ||
      remaining > 11 * 60_000 ||
      Number(bytes.n) >= 256 ||
      Number(bytes.bytes) + (this.jobs.size + 1) * DAEMON_MAX_FRAME_BYTES > 160 * 1024 * 1024 ||
      [...this.jobs.values()].some((j) => j.state.scope === scope) ||
      (this.size >= this.options.capacity() && !this.idle.has(scope))
    ) {
      this.options.send({ ...initial, status: "failed", error: "acp_host_busy" })
      return
    }
    this.db.prepare("INSERT INTO tasks VALUES(?,?,?,?,0)").run(id, scope, Date.now() + RETENTION, JSON.stringify(initial))
    const lease = this.idle.get(scope)
    this.idle.delete(scope)
    const warm = lease?.connection.alive && lease.model === frame.model && !frame.required
    if (!warm) lease?.connection.close()
    const connection = warm ? lease.connection : undefined
    const task: Job = { state: initial, controller: new AbortController(), connection, session: warm ? lease.session : undefined }
    this.jobs.set(id, task)
    void this.run(task, frame, remaining).catch(() => this.options.log.error("turns", "本轮本地存储失败，未重新执行"))
  }

  private connect(frame: TurnStart) {
    return new AcpConnection(
      (sink) => {
        const streamId = randomUUID()
        this.sinks.set(streamId, sink)
        const streams = this.streams
        streams.open({ streamId, preset: frame.preset, cwd: frame.cwd })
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
  }

  private async run(job: Job, frame: TurnStart, remaining: number) {
    const { state, controller } = job
    const { scope, id } = frame
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(remaining)])
    // Prefer ACP for platform chats. Use the existing writer only on a confirmed conflict.
    const desktop = this.options.preferredDesktop ??
      (process.platform === "darwin" && process.env.SMBOT_CODEX_DESKTOP === "1" ? prepareMacDesktop : undefined)
    const preferred = frame.platformControls || frame.thought ? undefined : desktop
    let history = ""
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
    const personal = () => frame.platformControls && personalBinding(this.options, frame)
    const runDesktop = async (open: typeof openMacDesktop, thread: string, ordinary = false) => {
      const authorize = () => {
        signal.throwIfAborted()
        if (ordinary ? !personal() : !checkCodexOwner(this.db, this.options, frame)) throw new AcpError("codex_mode_unavailable")
      }
      if (frame.text === "/compact") throw new AcpError("compact_unavailable")
      restoring = false
      authorize()
      state.bound = true
      state.text = await desktopTurn(open, thread, { ...frame, text: history + frame.text }, signal, authorize, () => {
        state.desktop = true
        this.save(state)
      })
      signal.throwIfAborted()
      state.status = "complete"
    }
    try {
      const native = this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(scope)?.native
      const pinned = frame.preset === "codex" && native &&
        this.db.prepare("SELECT 1 FROM codex_owner_scopes WHERE scope=?").get(scope)
      if (pinned && !checkCodexOwner(this.db, this.options, frame)) throw new AcpError("codex_mode_unavailable")
      if (preferred && pinned) {
        await runDesktop(preferred, String(native))
        return
      }
      const connection = job.connection ??= this.connect(frame)
      if (!job.session) {
        restoring = !!native || frame.required
        connection.enableFormElicitation()
        await connection.initialize(signal)
        if (!isAcpPresetId(frame.preset)) throw new AcpError("session_restore_failed")
        const policy = SESSION_POLICY[frame.preset].resume
        if ((frame.required && !native) || (policy !== "optional" && !connection.supportsLoad))
          throw new AcpError("session_restore_failed")
        const bind = (session: string) => {
          if (!connection.supportsLoad || signal.aborted || this.closed) return
          this.db.prepare("INSERT INTO bindings VALUES(?,?)").run(scope, session)
          state.bound = true
        }
        if (policy === "verified-alias") {
          job.session = await openZcodeSession(this.db, connection, signal, scope, frame.cwd, native ? String(native) : undefined, bind, frame.thought)
          state.bound = true
        } else if (native) {
          const thread = String(native)
          try {
            job.session = frame.preset === "codex"
              ? await loadCodexSession(connection, thread, signal)
              : await connection.loadSession(thread, signal)
          } catch (err) {
            if (frame.preset !== "codex" || !(err instanceof AcpError) || err.code !== "codex_session_busy") throw err
            // Only a previously authorized thread may use the existing writer.
            if (!pinned && !(frame.syncedSettings && personal())) throw err
            connection.close()
            await runDesktop(this.options.desktop ?? (pinned ? openMacDesktop : openSharedDesktop), thread, !pinned)
            return
          }
          state.bound = true
        } else {
          job.session = await connection.newSession(signal, false, bind)
        }
        if (!native) history = frame.history
        restoring = false
      }
      signal.throwIfAborted()
      if (personal()) this.settings.remember(scope)
      if (frame.preset === "codex" && checkCodexOwner(this.db, this.options, frame)) {
        if (desktop && !native) {
          const title = Array.from(frame.text.trim().split("\n").at(-1)!.trim()).slice(0, 64).join("")
          await connection.persistCodexSession(job.session, title || "Codex", signal)
          checkCodexOwner(this.db, this.options, frame)
        }
        await connection.setCodexFullAccess(job.session, signal)
        signal.throwIfAborted()
        checkCodexOwner(this.db, this.options, frame)
        if (preferred) {
          // Relinquish the seed writer before opening the native chat. Never issue an ACP prompt as well.
          await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => {
              unsubscribe()
              reject(new AcpError("codex_session_busy"))
            }, 7000)
            const unsubscribe = connection.onClose(() => {
              clearTimeout(timeout)
              resolve()
            })
            connection.close()
          })
          await runDesktop(preferred, job.session)
          return
        }
      }
      if (frame.thought && (frame.preset !== "zcode" || native))
        await connection.applyThought(job.session, frame.thought, signal)
      if (frame.text === "/compact") {
        if (!native && history) throw new AcpError("compact_unavailable")
        await connection.requireCompact()
        history = ""
      }
      this.save(state)
      const result = await connection.prompt(job.session, history + frame.text, signal, {
        onSteps: frame.reportSteps ? steps => {
          state.steps = steps
          progress()
        } : undefined,
        onText: (text) => {
          if (frame.preset === "zcode" && /\[(?:Turn failed:|回合失败：)/.test(text)) return
          state.text = text
          progress()
        },
        onPermissionDenied: () => {
          state.denials = (state.denials ?? 0) + 1
          progress()
        },
        onElicitation: ({ id, message, fields }) => {
          state.ask = { id, message, fields }
          this.save(state)
        },
      })
      signal.throwIfAborted()
      state.usage = connection.usage
      if (result.stopReason === "cancelled") throw new AcpError(ACP_ERROR.ABORTED)
      if (!["end_turn", "max_tokens"].includes(result.stopReason) || !result.text.trim()) throw new AcpError("incomplete")
      if (
        frame.preset === "zcode" &&
        /\[(?:Turn failed:|回合失败：)/.test(result.text) &&
        /(?:This reply was not completed — resolve the cause above, then resend\.|本次回复未完成——请先处理上述问题，再重新发送。)\]$/.test(
          result.text.trimEnd(),
        )
      )
        throw new AcpError(/1310|使用上限/.test(result.text) ? "quota" : "zcode")
      state.text = result.text + (result.stopReason === "max_tokens" ? "\n\n（已达到回复长度上限，可发送“继续”）" : "")
      state.status = "complete"
      if (state.bound && !native && frame.preset === "deepseek" && personal() && this.live)
        connection.onClose(() => { if (!this.closed && personal()) this.live?.announce(scope, frame.cwd) })
      if (!state.bound && connection.alive && this.idle.size < 8 && this.size < this.options.capacity() - 1)
        this.idle.set(scope, { connection, session: job.session, model: frame.model, expires: Date.now() + 30 * 60_000 })
    } catch (error) {
      const code = error instanceof AcpError ? error.code : "failed"
      state.status = signal.aborted || code === ACP_ERROR.ABORTED ? "interrupted" : "failed"
      state.error = signal.aborted
        ? ACP_ERROR.TIMEOUT
        : restoring && ![ACP_ERROR.SELECTION_MISMATCH, ACP_ERROR.MODEL_UNAVAILABLE, ACP_ERROR.SESSION_BUSY, "codex_session_busy", "zcode_binding_invalid"].includes(code)
          ? "session_restore_failed"
          : code
    } finally {
      clearTimeout(job.timer)
      this.jobs.delete(id)
      if (this.idle.get(scope)?.connection !== job.connection) job.connection?.close()
      state.ask = undefined
      if (!this.closed && !job.cancelled) this.save(state)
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
      if (!job.cancelled) this.save({ ...job.state, status: "interrupted", ask: undefined, error: "process_lost" }, false)
    }
    for (const lease of this.idle.values()) lease.connection.close()
    this.streams.closeAll("stop")
    this.live?.close()
    this.settings.close()
    this.db.close()
  }
}

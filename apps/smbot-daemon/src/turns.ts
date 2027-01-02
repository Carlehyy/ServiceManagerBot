import { sharedCodexClient } from "./codex-shared.js"
import { NativeLive, sample, admission, type Sample } from "./native-live.js"
import type { NativeOperation } from "./live/channel.js"
import { homedir } from "node:os"
import { CodexLive } from "./codex-live.js"
import { agentKey } from "./turn-health.js"
import { TurnHosts, staleHost, type HostInput } from "./turn-host.js"
import { TurnJournal, recoveryUntil, type Evidence } from "./turn-journal.js"
import { captureNative, readNative, harnessSnapshot, zcodeSnapshot } from "./native-recovery.js"
import { turnCommand, turnRequestDigest, turnState } from "../../smbot/src/agent/acp/turn-protocol.js"
import { TurnLease } from "./turn-lease.js"
import { CommandReceipts } from "./command-receipts.js"
import { monitorWorkers, taskMiB } from "./command-processes.js"
import { beginDelivery } from "./deliveries.js"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, existsSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { DatabaseSync } from "node:sqlite"
import { codexCommand } from "../../smbot/src/agent/acp/codex-input.js"
import { AcpConnection, AcpError, ACP_ERROR, type AcpTransportSink } from "../../smbot/src/agent/acp/stdio.js"
import { DAEMON_MAX_FRAME_BYTES, DAEMON_MAX_STREAMS } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { EMPLOYEE_IDLE_MS, TURN_RECOVERY_MS, TURN_LEASE_MS, nativeTurnScope, turnSelection, type SessionCheck, type SessionState, type TurnCommand, type TurnStart, type TurnState } from "../../smbot/src/agent/acp/turn-protocol.js"
import type { Logger } from "./log.js"
import { employeeMode, isAcpPresetId, SESSION_POLICY } from "../../smbot/src/agent/acp/presets.js"
import {
  privateDirectory,
  zcodeSource,
  employeeDesktopMode,
  recoverAgentInputs,
  sessionRoot,
  type DesktopMode,
} from "./background.js"
import { platformInputs, recoverDesktopResult, codexDesktopConnected, desktopTurn, desktopHistory, readIdleDesktop, threadInfo, queue, openSharedDesktop, withEmployeeWriter, inspectWriter, verifyCodexReplay, type DesktopClient } from "./codex-desktop.js"
import { verifyQuestionHistory } from "./codex-questions.js"
import { DesktopSettings } from "./desktop-settings.js"
import { CodexSettings } from "./codex-settings.js"
import { hasCodexGrant, checkCodexOwner, loadCodexSession, personalBinding } from "./codex-session.js"
import { SessionControl, changed, nextHead, digestText, type SessionHead } from "./session-control.js"
import { connectors } from "./connectors.js"
import { desktopAlias, recoveryAlias, type NativeHarnessMode } from "./session-guards.js"
import { StreamManager, type StreamLauncher } from "./streams.js"
import { ZcodePluginCache } from "./zcode-plugin-cache.js"

interface RunnerOptions {
  startHost?: (input: HostInput) => void
  worker?: { paired: () => boolean; guardArgs?: string[] }
  serverNow?: () => number
  desktopOnline?: () => boolean
  desktopChanged?: (scope: string) => void
  watching?: () => boolean
  changed?: (scope: string) => void
  desktop?: (thread: string) => Promise<DesktopClient>
  inspectWriter?: typeof inspectWriter
  codexConnected?: () => Promise<boolean>
  mode?: (preset: string) => DesktopMode | "auto"
  home: string
  nodeId: string
  pairingGeneration?: () => number
  turnControl?: () => boolean
  log: Logger
  launch: StreamLauncher
  capacity: () => number
  available?: (signal: AbortSignal) => Promise<boolean>
  send: (s: TurnState) => void
}

interface Job {
  liveHead?: SessionHead
  nativeTask?: { head?: SessionHead; digest: string; preview?: string }
  pid?: number
  state: TurnState
  controller: AbortController
  connection?: AcpConnection
  session?: string
  timer?: NodeJS.Timeout
  cancelled?: boolean
  lease?: TurnLease
  stopping?: "turn_cancelled" | "lease_expired"
  forceStop?: NodeJS.Timeout
  submitted?: boolean
  acknowledged?: boolean
  exited?: Promise<void>
  confirmedAt?: number
  activity?: () => void
  lastSync?: number
}

type Row = { scope: string; snapshot: string | null }
const RETENTION = 24 * 3600_000
const MAX_WAITING = DAEMON_MAX_STREAMS

/** The socket owns neither the ACP process nor its output. Never persist or replay a prompt. */
export class TurnRunner {
  private readonly hosts: TurnHosts
  private storageBlocked = false
  private offlinePending = false
  private workerFault = false
  get executing() {
    return Math.min(DAEMON_MAX_STREAMS,this.jobs.size-this.waiting.size+this.hosts.size)
  }
  health(resources:import("./resource-health.js").Resources){
    const counters={suspect:this.hosts.suspect,isolated:this.hosts.isolated,recovering:this.recovering.size}
    try {
      const info=this.hosts.health.summary()
      return {...resources,...counters,...info,...(this.storageBlocked?{pressure:"storage" as const,effectiveSlots:0}:{})}
    } catch {
      this.storageBlocked=true
      return {...resources,...counters,open:0,faults:0,rejoined:0,pressure:"storage" as const,effectiveSlots:0}
    }
  }
  private readonly poller?: NodeJS.Timeout
  private offset = 0
  private workerDigest?: string
  private readonly journal: TurnJournal
  private readonly nextProbe = new Map<string,{ at:number; delay:number }>()
  private connectionEpoch = 0
  private readonly recovering = new Set<string>()
  private readonly reading = new Set<string>()
  private readonly control: SessionControl
  private readonly syncing = new Set<string>()
  private readonly live?: DesktopSettings
  private readonly mode: (preset: string) => DesktopMode | "auto"
  private background(scope: string) {
    return !!this.db.prepare("SELECT 1 FROM background_scopes WHERE scope=?").get(scope)
  }
  private knownCodexOwner(scope: string) {
    return !!this.db.prepare("SELECT 1 FROM codex_personal_scopes WHERE scope=? UNION SELECT 1 FROM codex_owner_scopes WHERE scope=?").get(scope, scope)
  }
  get desktopAvailable() {
    return this.live?.available
  }
  private zcodeLocal() {
    const home = zcodeSource(process.env)
    return (
      this.mode("zcode") === "auto" &&
      !!this.live?.available &&
      !!this.options.desktopOnline?.() &&
      !process.env.SMBOT_ACP_ZCODE &&
      !process.env.ZCODE_BIN &&
      !process.env.ZCODE_STORAGE_DIR &&
      (!process.env.ZCODE_ACP_REMOTE || process.env.ZCODE_ACP_REMOTE === "0") &&
      existsSync(join(home, "v2", "provider_config.json")) &&
      ["/Applications", join(homedir(), "Applications")].some((p) =>
        existsSync(join(p, "ZCode.app/Contents/Resources/glm/zcode.cjs")),
      )
    )
  }
  private zcodeView(scope: string, native: string, cwd: string, head?: SessionHead) {
    const backend = desktopAlias(native, cwd)
    if (this.db.prepare("SELECT backend FROM zcode_backends WHERE scope=?").get(scope)?.backend !== backend)
      throw changed()
    return { ...zcodeSnapshot(zcodeSource(process.env), backend, cwd, head), backend }
  }
  private writerConnected() {
    return (this.options.codexConnected ?? codexDesktopConnected)()
  }
  async connected(preset: string, scope?: string) {
    if (!isAcpPresetId(preset) || this.mode(preset) === "off") return false
    if (preset === "zcode" && (this.zcodeLocal() || this.live?.hasTerminal(scope))) return true
    return connectors[preset].desktop === "writer"
      ? this.writerConnected()
      : !!this.live?.connected(preset)
  }
  desktopPresets(): ("deepseek" | "zcode")[] {
    return (["deepseek", "zcode"] as const).filter((id) => this.mode(id) !== "off")
  }
  readonly nativeLive: NativeLive
  readonly codexLive: CodexLive
  private readonly inspecting = new Set<string>()
  async inspectSession(q: SessionCheck, detail: Pick<SessionState,"reason"|"pair"|"live"|"settled"|"aligned"> = {}): Promise<SessionState["state"] | undefined> {
    const { scope, ownerId, agentId, hostId, conversationId, preset, cwd } = q
    const generation = this.options.pairingGeneration?.()
    if (this.closed || !generation || nativeTurnScope(conversationId, ownerId, ownerId, agentId, hostId,
        generation, preset, cwd) !== scope) return
    if (this.background(scope)) return "background"
    const align = !!(q.align && q.detail && !q.mirror)
    const live = !!(q.live && q.mirror)
    if (!live) {
      this.nativeLive.drop(scope)
      this.codexLive.drop(scope)
    }
    const job = [...this.jobs.values()].find(job => job.state.scope === scope)
    if (job && (!live || !(job.liveHead || job.nativeTask) || job.stopping || job.cancelled)) return "platform"
    const epoch = this.connectionEpoch
    const native = this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(scope)?.native
    if (this.mode(preset) === "off") return native ? "offline" : "background"
    if (native && preset === "codex" && (align || this.mode(preset) === "auto" || q.agentName)) {
      const pinned = this.db.prepare("SELECT 1 FROM codex_owner_scopes WHERE scope=?").get(scope)
      if (!this.knownCodexOwner(scope) || (pinned && (!q.agentName || !hasCodexGrant(this.options, {
        preset, scope, cwd, codexOwner: { conversationId, agentName: q.agentName },
      })))) {
        this.codexLive.drop(scope)
        return "offline"
      }
    }
    if (this.inspecting.has(scope) || this.inspecting.size >= 4) return "checking"
    this.inspecting.add(scope)
    let client: DesktopClient | undefined
    try {
      if (!await this.connected(preset, scope)) return !native && this.mode(preset) === "auto" ? "background" : "offline"
      if (typeof native !== "string") return q.mirror ? "changed" : "ready"
      const frozen = preset === "codex" ? this.control.frozenCodexHead(scope, native) : undefined
      const head = job ? undefined : q.mirror ? this.control.resume(scope,native,q.mirror) : frozen ?? this.control.read(scope)
      const busy = (reason: SessionState["reason"]) => { detail.reason = reason; return "desktop" as const }
      let delta
      let verified: SessionHead | undefined
      if (preset !== "codex") {
        if (
          preset === "zcode" &&
          (this.zcodeLocal() || ((live || align) && (this.live?.connected(preset) || this.live?.hasTerminal(scope))))
        ) {
          if (!head && !job?.nativeTask) throw changed()
          const prior = job?.nativeTask?.head ?? head
          const view = this.zcodeView(scope, native, cwd, prior)
          if (
            job &&
            (!view.live ||
              (job.state.desktop && view.inputId !== job.state.id) ||
              digestText(view.live.inputs[0]?.text ?? "") !== job.nativeTask?.digest)
          )
            return "platform"
          // The native usage record can arrive only at completion. Pin the
          // *first* user input's admission ID and check it inside the owner.
          const terminal =
            live && (!job || job.state.desktop) && !view.delta && (!view.live || view.inputId)
              ? this.live?.terminal(scope, view.backend, cwd, view.pid)
              : undefined
          const writable = terminal && admission(await terminal({ action: "read", turn: view.inputId }))
          const valid = () =>
            !this.closed &&
            epoch === this.connectionEpoch &&
            generation === this.options.pairingGeneration?.() &&
            [...this.jobs.values()].find((j) => j.state.scope === scope) === job &&
            !job?.stopping &&
            !job?.cancelled
          if (!valid()) return "checking"
          if (head?.client && live && view.settled) detail.settled = { replyId: head.client, inputs: view.settled }
          if (view.live) {
            const send =
              job?.connection?.canGuide && job.session
                ? async (op: NativeOperation) => {
                    if (
                      this.jobs.get(job.state.id) !== job ||
                      job.stopping ||
                      job.cancelled ||
                      this.closed ||
                      epoch !== this.connectionEpoch ||
                      !job.connection?.canGuide ||
                      this.zcodeView(scope, native, cwd, prior).live?.id !== op.turn
                    )
                      return { accepted: false }
                    if (op.action === "interrupt") return { accepted: job.connection.requestTurnStop() }
                    if (op.action !== "steer" || !op.text) return { accepted: false }
                    return { accepted: await job.connection.guide(job.session!, op.text) }
                  }
                : terminal && writable && view.inputId
                  ? async (op: NativeOperation) => {
                      if (!valid() || op.turn !== view.live?.id || (op.action !== "steer" && op.action !== "interrupt"))
                        return { accepted: false }
                      const now = this.zcodeView(scope, native, cwd, prior)
                      if (now.pid !== view.pid || now.live?.id !== op.turn || now.inputId !== view.inputId)
                        return { accepted: false }
                      return terminal({ ...op, turn: view.inputId })
                    }
                  : undefined
            if (live)
              detail.live = this.nativeLive.observe(
                q,
                send,
                prior,
                { ...view.live, preview: job?.nativeTask?.preview ?? view.live.preview },
                job?.state.id,
              )
            detail.reason = "running"
            return job ? "platform" : "desktop"
          }
          this.nativeLive.drop(scope)
          if (!q.mirror && view.delta) throw changed()
          delta = view.delta
          if (!delta && writable && !view.pending) {
            const now = this.zcodeView(scope, native, cwd, prior)
            if (now.live || now.pending || now.delta || now.pid !== view.pid) return "checking"
            return "ready"
          }
          if (!delta && align && !view.pending && head && this.live?.terminal(scope, view.backend, cwd, view.pid)) {
            // Only an alignment bit before consent. Do not arm local steering.
            detail.aligned = true
            return "ready"
          }
          if (!delta && (view.busy || view.pending)) return busy(view.pending ? "queued" : "writer")
          if (!delta && align && !this.live?.inUse(scope)) verified = head
        } else if (
          preset === "deepseek" &&
          (live || align || this.mode(preset) === "auto") &&
          this.live?.writer(preset)
        ) {
          if (!head && !job?.nativeTask) throw changed()
          const prior = job?.nativeTask?.head ?? head
          const attached = this.live.inUse(scope) || job?.nativeTask
          const send = attached ? this.live.native(preset, scope, native, cwd) : undefined
          const view = send
            ? await sample(send, prior)
            : harnessSnapshot(process.env.DSH_HOME || join(homedir(), ".dsh"), native, cwd, prior!)
          if (
            this.closed ||
            epoch !== this.connectionEpoch ||
            generation !== this.options.pairingGeneration?.() ||
            [...this.jobs.values()].find((j) => j.state.scope === scope) !== job
          )
            return "checking"
          if (
            job &&
            (!view.live ||
              view.request !== job.state.id ||
              digestText(view.live.inputs[0]?.text ?? "") !== job.nativeTask?.digest)
          )
            return "platform"
          if (live && head?.client && view.settled) detail.settled = { replyId: head.client, inputs: view.settled }
          if (view.live) {
            if (live) detail.live = this.nativeLive.observe(q, send, prior, view.live, job?.state.id)
            detail.reason = view.live.paused ? "queued" : (view.live.reason ?? "running")
            return job ? "platform" : "desktop"
          }
          this.nativeLive.drop(scope)
          if (!q.mirror && view.delta) throw changed()
          delta = view.delta
          if (head && !delta) verified = head
        } else if (q.mirror && head) {
          const read = connectors[preset].readObserver
          if (!read) throw changed()
          delta = read(this.db, scope, native, cwd, head)
        }
        if (
          !delta &&
          !verified &&
          this.live?.inUse(scope) &&
          !(live && preset === "deepseek" && this.live.writer(preset))
        )
          return busy("visible")
      } else {
        const writer = await (this.options.inspectWriter ?? inspectWriter)(native)
        if (writer === "free" && !q.mirror && !frozen && !align) return "ready"
        if (writer === "other") return busy("writer")
        client = this.options.desktop ? await this.options.desktop(native)
          : writer === "free" ? await readIdleDesktop(native) : await sharedCodexClient(writer.socket)
        const { thread } = threadInfo.parse(await client.call("thread/read", { threadId: native }))
        if (thread.id !== native || thread.cwd !== cwd || thread.path?.includes("/archived_sessions/")) { detail.reason = "directory"; return "changed" }
        const active = thread.status?.type === "active"
        const flags = thread.status?.activeFlags
        const reason = flags?.includes("waitingOnApproval")
          ? "approval"
          : flags?.includes("waitingOnUserInput")
            ? "input"
            : "running"
        if (
          live &&
          (active || thread.status?.type === "idle" || (writer === "free" && thread.status?.type === "notLoaded"))
        ) {
          const signal = AbortSignal.timeout(3500)
          const valid = () =>
            !signal.aborted &&
            !this.closed &&
            epoch === this.connectionEpoch &&
            generation === this.options.pairingGeneration?.() &&
            [...this.jobs.values()].find((j) => j.state.scope === scope) === job
          if (job?.liveHead) {
            if (!active || typeof writer !== "object") return "platform"
            const current = await platformInputs(client, native, job.liveHead, signal)
            if (!current || !valid()) return "platform"
            const snapshot = await this.codexLive.observe(q, native, current, reason === "running")
            if (!valid()) return "checking"
            detail.live = snapshot
            detail.reason = reason
            return "platform"
          }
          if (!head) throw changed()
          const platform =
            !!head.client &&
            !!this.db.prepare("SELECT 1 FROM codex_platform_heads WHERE scope=? AND reply=?").get(scope, head.client)
          const history = await desktopHistory(client, native, head, signal, undefined, true, true, platform)
          if (!valid()) return "checking"
          this.codexLive.record(scope, history.proofs ?? [])
          delta = history.delta
          if (history.settled && platform) detail.settled = history.settled
          if (delta) {
            this.codexLive.drop(scope)
            detail.pair = this.control.offer(scope, native, head, delta)
            detail.reason = "syncing"
            return "changed"
          }
          if (history.live && active && typeof writer === "object") {
            const snapshot = await this.codexLive.observe(q, native, history.live, reason === "running")
            if (!valid()) return "checking"
            detail.live = snapshot
            return busy(reason)
          }
          this.codexLive.drop(scope)
          if (active || history.live) return busy(reason)
          if (!queue.safeParse(await client.call("thread/queue/list", { threadId: native, limit: 1 })).success)
            return busy("queued")
          if (frozen) {
            await verifyQuestionHistory(client, native, history.summaries, signal).catch(() => {
              throw changed()
            })
            if (!valid()) return "checking"
            this.control.restoreCodexHead(scope, native, head)
          }
          if (!valid()) return "checking"
          this.control.read(scope)
          return "ready"
        }
        if (thread.status?.type !== "idle" && !(writer === "free" && thread.status?.type === "notLoaded")) {
          const flags = thread.status?.activeFlags
          return busy(flags?.includes("waitingOnApproval") ? "approval" : flags?.includes("waitingOnUserInput")
            ? "input" : thread.status?.type === "active" ? "running" : "writer")
        }
        if (!queue.safeParse(await client.call("thread/queue/list", { threadId: native, limit: 1 })).success)
          return busy("queued")
        if (head) {
          const signal = AbortSignal.timeout(3000)
          const history = await desktopHistory(client, native, head, signal, undefined, !!q.mirror)
          delta = history.delta
          if (align && !frozen && head.chain && client.shared) {
            // Summaries alone omit native steers. Check every input locally
            // before emitting the single bit that allows the first mirror.
            await verifyQuestionHistory(client, native, history.summaries, signal, undefined, history.compactions, undefined, true)
              .catch(() => { throw changed() })
            if (epoch !== this.connectionEpoch || this.control.read(scope)?.chain !== head.chain) return "checking"
            verified = head
          }
          if (frozen && !delta) {
            await verifyQuestionHistory(client, native, history.summaries, signal).catch(() => { throw changed() })
            verified = head
          }
        }
      }
      if (
        this.closed ||
        epoch !== this.connectionEpoch ||
        generation !== this.options.pairingGeneration?.() ||
        [...this.jobs.values()].some((job) => job.state.scope === scope)
      )
        return "checking"
      if (delta && head && q.mirror) {
        detail.pair = this.control.offer(scope,native,head,delta)
        detail.reason = "syncing"
        return "changed"
      }
      if (verified && frozen) this.control.restoreCodexHead(scope, native, verified)
      this.control.read(scope)
      if (align && verified && !frozen) detail.aligned = true
      return "ready"
    } catch (error) {
      if (error instanceof AcpError && error.code === "desktop_unconfirmed") return "uncertain"
      // An observer can see the native journal between a user event and its
      // final reply. Keep the writer blocked and revalidate after release.
      if (preset !== "codex" && this.live?.inUse(scope)) {
        detail.reason = "visible"
        return "desktop"
      }
      if (error instanceof AcpError && error.code === "desktop_history_changed") {
        detail.reason = "history"
        return "changed"
      }
      return "checking"
    } finally {
      this.inspecting.delete(scope)
      client?.close()
    }
  }

  private async syncIdle<T>(params: unknown, run: () => Promise<T>) {
    const scope = (params as { scope?: unknown } | null)?.scope
    if (typeof scope !== "string" || this.closed) return { state: "unavailable" as const }
    if (this.syncing.has(scope) || [...this.jobs.values()].some(job => job.state.scope === scope) ||
        this.db.prepare("SELECT 1 FROM turn_execution WHERE scope=? AND phase!='ended'").get(scope))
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
  private readonly sinks = new Map<string, { sink: AcpTransportSink; job: Job; exited: () => void }>()
  private readonly idle = new Map<string, { owner: boolean; connection: AcpConnection; session: string; model?: string; expires: number }>()
  private cursor = 0
  private readonly timer: NodeJS.Timeout
  private closed = false

  // A crashed or frozen task can be inside a short journal transaction.
  // Wait outside the event loop while its independent watchdog releases it.
  static async awaitJournal(home:string,nodeId:string,stopped:()=>boolean) {
    const path=join(home,"turns-"+createHash("sha256").update(nodeId).digest("hex")+".sqlite")
    if(!existsSync(path))return
    const db=new (process.getBuiltinModule("node:sqlite")!.DatabaseSync)(path)
    try {
      const until=performance.now()+45000
      while(!stopped()){
        try {db.exec("BEGIN IMMEDIATE; ROLLBACK");return}
        catch(error){
          if((error as {errcode?:number}).errcode!==5 || performance.now()>=until)throw error
          await delay(250)
        }
      }
    } finally {db.close()}
  }

  constructor(private readonly options: RunnerOptions) {
    this.mode = options.mode ?? employeeDesktopMode
    const key = createHash("sha256").update(options.nodeId).digest("hex")
    const file = join(options.home, "turns-" + key + ".sqlite")
    // Pairing, version checks and legacy clients must not initialize SQLite.
    const sqlite = process.getBuiltinModule("node:sqlite")
    if (!sqlite) throw new Error("请使用支持内置 SQLite 的 Node.js 22.13 或更高版本")
    this.db = new sqlite.DatabaseSync(file)
    if (process.platform !== "win32") chmodSync(file, 0o600)
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS bindings(scope TEXT PRIMARY KEY, native TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS background_scopes(scope TEXT PRIMARY KEY REFERENCES bindings(scope));
      CREATE TABLE IF NOT EXISTS codex_owner_scopes(scope TEXT PRIMARY KEY REFERENCES bindings(scope));
      CREATE TABLE IF NOT EXISTS zcode_backends(scope TEXT PRIMARY KEY REFERENCES bindings(scope), backend TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS desktop_heads(scope TEXT PRIMARY KEY REFERENCES bindings(scope), digest TEXT NOT NULL, client TEXT);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, scope TEXT NOT NULL, expires INTEGER NOT NULL, snapshot TEXT, bytes INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS pending ON tasks(id) WHERE snapshot IS NOT NULL;
      CREATE INDEX IF NOT EXISTS expiry ON tasks(expires);
      CREATE TABLE IF NOT EXISTS codex_platform_heads(scope TEXT PRIMARY KEY REFERENCES bindings(scope),reply TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS turn_recovery(
        id TEXT PRIMARY KEY, cwd_hash TEXT NOT NULL, digest TEXT NOT NULL, chain TEXT NOT NULL
      );
    `)
    this.hosts = new TurnHosts(this.db, options.home, key)
    this.journal = new TurnJournal(this.db)
    this.receipts = new CommandReceipts(this.db, !options.worker)
    this.control = new SessionControl(this.db)
    this.nativeLive = new NativeLive(this.db, () => this.options.pairingGeneration?.())
    this.codexLive = new CodexLive(this.db,options)
    this.settings = new CodexSettings(this.db, {
      ...options, background: scope => this.background(scope) || (this.mode("codex") === "auto" && !this.knownCodexOwner(scope)),
      beforeUpdate: async (scope, client, thread) => {
        const head = this.control.read(scope)
        if (!head) throw changed()
        await desktopHistory(client, thread, head, AbortSignal.timeout(3000))
      },
      watching: this.mode("codex") === "off" ? undefined : options.watching,
    })
    if (process.platform === "darwin" && options.desktopOnline && (this.mode("zcode") !== "off" || this.mode("deepseek") !== "off")) {
      try {
        this.live = new DesktopSettings(
          this.db,
          privateDirectory(options.home, "live"),
          {
            ...options,
            allowed: (preset, scope) => this.mode(preset) !== "off" && !this.background(scope),
            beforeUpdate: (scope) => {
              this.control.read(scope)
            },
            desktopWritten: (scope) => this.control.invalidate(scope),
          },
          (scope) => [...this.jobs.values()].some((job) => job.state.scope === scope),
        )
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") options.log.warn("turns", "桌面设置同步未启动")
      }
    }
    if (!options.worker) {
      const stopped = this.hosts.adopt()
      this.cleanup()
      for (const row of this.db.prepare("SELECT id FROM tasks WHERE snapshot IS NOT NULL").all()) {
        const id = String(row.id)
        if (!this.hosts.has(id)) this.recoverLost(id, stopped.has(id))
      }
      this.db.exec("PRAGMA busy_timeout=250")
      this.poller = setInterval(() => {
        try {
          if(this.offlinePending){this.hosts.offline();this.offlinePending=false}
          this.hosts.poll(id => {
            const state = this.read(id)
            if (state && state.generation === options.pairingGeneration?.() && options.turnControl?.()) options.send(state)
          }, (id, stopped, isolated) => this.recoverLost(id, stopped, isolated))
        } catch {
          if (!this.storageBlocked) options.log.warn("turns", "任务进程状态暂时无法读取")
          this.storageBlocked=true
        }
      }, 300).unref()
    }
    const plugins = new ZcodePluginCache(options.home, options.log)
    if (!options.worker) void recoverAgentInputs(options.home, options.log).then(() => plugins.recover())
    this.streams = new StreamManager({
      daemonHome: options.home,
      guardArgs: options.worker?.guardArgs,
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
          this.sinks.get(id)?.exited()
          this.sinks.get(id)?.sink.exit(code, signal)
          this.sinks.delete(id)
        },
      },
    })
    this.timer = setInterval(() => {
      try {
        this.checkLeases()
        if (options.worker) return
        this.cleanup()
        this.replay()
        this.storageBlocked=false
      } catch {
        this.storageBlocked=true
        options.log.error("turns", "本地回复暂时无法读取")
      }
    }, 5000)
    this.timer.unref()
  }

  private recoverLost(id: string, stopped: boolean, isolated = false) {
    const state = this.read(id)
    if (isolated && state?.status === "running") {
      this.save({ ...state, queued:undefined, ask:undefined, recovery:undefined, text:"",
        status:"interrupted",stop:"unconfirmed",error:"worker_stalled" },false)
      return
    }
    if (stopped && state?.status === "running") state.stop = "pending"
    if (state?.status === "running" && state.generation) {
      const e = this.journal.read(state)
      if (e?.phase === "ready") {
        if (state.stop || e.deadline <= Date.now() || !this.journal.unchanged(e,state)) {
          this.save({ ...state, recovery:undefined, queued:undefined, status:"interrupted", stop:"not_started", error:"queue_timeout" }, false)
        } else this.save({ ...state, recovery:"ready", queued:true, ask:undefined }, false)
        return
      }
      if (e && (e.phase === "result" || (!state.stop && e.proof))) {
        this.recovering.add(state.id)
        this.save({ ...state, recovery:"reading", queued:undefined, stop:undefined, ask:undefined }, false)
        return
      }
    }
    if (state?.status === "running" && state.generation && state.desktop && state.selection &&
        !state.stop && this.db.prepare("SELECT 1 FROM turn_recovery WHERE id=?").get(state.id)) {
      this.recovering.add(state.id)
      return
    }
    if (state?.status === "running")
      this.save({ ...state, status: "interrupted", queued: undefined, ask: undefined,
        ...(state.generation ? { stop: "unconfirmed" as const } : {}),
        error: state.desktop ? "codex_desktop_pending" : "process_lost" }, false)
  }

  get running() {
    return this.jobs.size + this.recovering.size + this.hosts.size
  }
  get size() {
    // Closing processes still count until the OS reports exit. Waiting jobs own no process.
    return this.hosts.size + Math.max(this.streams.size, this.jobs.size - this.waiting.size + this.idle.size)
  }
  get queued() {
    return this.waiting.size
  }
  private now() { return this.options.serverNow?.() ?? Date.now() - this.offset }

  private checkLeases() {
    for (const job of this.jobs.values()) {
      if (job.lease?.expired(this.now())) {
        try { this.stopJob(job, "lease_expired") }
        catch { job.controller.abort() }
      }
    }
  }

  private stopJob(job: Job, reason: NonNullable<Job["stopping"]>) {
    if (job.stopping || job.state.status !== "running") return
    job.stopping = reason
    clearTimeout(job.timer)
    job.state.ask = undefined
    job.state.stop = "pending"
    try { this.save(job.state) }
    finally {
      // A desktop writer belongs to the user. Abort our observation only.
      if (!job.state.desktop && job.submitted && job.connection?.requestTurnStop()) {
        job.forceStop = setTimeout(() => job.controller.abort(), 2000).unref()
      } else job.controller.abort()
    }
  }

  paired(generation: number) {
    if(this.offlinePending){this.hosts.offline();this.offlinePending=false}
    this.hosts.fence(generation)
  }

  disconnected() {
    this.nativeLive.clear()
    this.codexLive.clear()
    this.connectionEpoch++
    try { this.hosts.offline() }
    catch { this.storageBlocked = true; this.offlinePending=true }
    this.checkLeases()
    for (const job of this.jobs.values()) job.lease?.offline()
    for (const job of this.waiting) job.confirmedAt = undefined
  }

  private async waitForSlot(job: Job, signal: AbortSignal, deadline: number) {
    const confirmed = () => job.confirmedAt !== undefined && performance.now() - job.confirmedAt < 10_000
    this.waiting.add(job)
    try {
      for (;;) {
        signal.throwIfAborted()
        const first = this.waiting.values().next().value === job
        if (first && !this.storageBlocked && confirmed() && this.size < this.options.capacity() && await this.options.available!(signal)) {
          signal.throwIfAborted()
          if (Date.now() >= deadline) throw new AcpError(ACP_ERROR.TIMEOUT)
          if (!this.storageBlocked && confirmed() && this.size < this.options.capacity()) {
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
    this.hosts.health.prune()
    this.db.prepare("DELETE FROM tasks WHERE expires < ? AND id NOT IN (SELECT id FROM turn_hosts)").run(Date.now())
    this.db.exec("DELETE FROM turn_execution WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.id=turn_execution.id AND snapshot IS NOT NULL)")
    for (const id of this.recovering) if (!this.db.prepare("SELECT 1 FROM tasks WHERE id=?").get(id)) {
      this.recovering.delete(id)
      this.nextProbe.delete(id)
    }
    this.db.exec("DELETE FROM turn_recovery WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.id=turn_recovery.id AND snapshot IS NOT NULL)")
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
      // Unversioned snapshots on a new link require an explicit sync with
      // the original scope. Never push a previous pairing's reply.
      if (state && (state.generation !== undefined
        ? state.generation === this.options.pairingGeneration?.() && this.options.turnControl?.()
        : !this.options.turnControl?.())) this.options.send(state)
    }
    if (rows.length < 8) this.cursor = 0
  }

  private save(state: TurnState, publish = true) {
    state.seq++
    let data = JSON.stringify(state)
    // The transport attaches a fresh connection UUID after reading this row.
    const limit = DAEMON_MAX_FRAME_BYTES - (state.generation ? 64 : 0)
    if (state.outputs && Buffer.byteLength(data) > limit) {
      delete state.outputs
      data = JSON.stringify(state)
    }
    if (Buffer.byteLength(data) > limit) {
      // A large transcript must never suppress a stop receipt.
      Object.assign(state, { text: "", ask: undefined, steps: undefined })
      if (!state.stop) {
        Object.assign(state, { status: "failed", error: "too_large" })
        this.jobs.get(state.id)?.controller.abort()
      }
      data = JSON.stringify(state)
    }
    // Keep the deduplication row and the final receipt for a full day after work,
    // including turns that run longer than the retention interval.
    const update = () => this.db.prepare("UPDATE tasks SET snapshot=?,bytes=?,expires=? WHERE id=?")
      .run(data, Buffer.byteLength(data), Date.now() + RETENTION, state.id)
    if (state.generation) {
      // Also safe inside SessionControl.confirm's transaction on Node 22.13.
      this.db.exec("SAVEPOINT terminal")
      try {
        update()
        if (state.status !== "running") {
          this.journal.end(state)
          if(this.options.worker) this.db.prepare("UPDATE turn_hosts SET outcome=? WHERE id=? AND digest=?")
            .run(state.status==="complete"?"done":state.error==="quota"?"quota":this.workerFault?"fault":"neutral",state.id,this.workerDigest!)
        }
        else this.journal.recordWork(state,this.now())
        if (this.options.worker && !this.db
          .prepare("UPDATE turn_hosts SET seq=?,answer=CASE WHEN ? THEN answer END WHERE id=? AND digest=? AND seq<?")
          .run(state.seq,state.ask ? 1 : 0,state.id,this.workerDigest!,state.seq).changes)
          throw Error("task ownership lost")
        this.db.exec("RELEASE terminal")
      } catch (err) {
        this.db.exec("ROLLBACK TO terminal; RELEASE terminal")
        throw err
      }
    } else update()
    if (publish) this.options.send({ ...state })
  }

  private retryRead(state: TurnState, evidence?: Evidence) {
    if (this.closed || !this.recovering.has(state.id)) return
    if (evidence && Date.now() > recoveryUntil(state, evidence)) throw changed()
    const delay = Math.min(60_000,(this.nextProbe.get(state.id)?.delay ?? 1500) * 2)
    this.nextProbe.set(state.id,{at:performance.now()+delay,delay})
  }

  private restoreNative(state: TurnState, e: Evidence) {
    const { id, scope } = state
    const binding = this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(scope)?.native
    if (typeof binding !== "string" || digestText(binding) !== e.native || !isAcpPresetId(e.preset)) return false
    const raw = e.result ? JSON.parse(e.result) : undefined
    let text = raw?.text
    if (!raw && e.proof && e.phase === "submitted" && this.background(scope)) {
      const backend = e.preset === "zcode" ? this.db.prepare("SELECT backend FROM zcode_backends WHERE scope=?").get(scope)?.backend : binding
      if (typeof backend !== "string") return false
      const root = sessionRoot(this.options.home,e.preset,scope)
      if (e.preset === "zcode") {
        const alias = recoveryAlias(root,binding)
        if (alias.backend !== backend || digestText(alias.cwd) !== JSON.parse(e.proof).cwd) return false
      }
      text = readNative(root, e.preset, backend, e.proof)
    }
    if (typeof text !== "string" || !text.trim() || (e.phase === "result") !== !!raw) return false
    const result = turnState.parse({ ...state, recovery:undefined, text, usage:raw?.usage, status:"complete" })
    connectors[e.preset].validate?.(text)
    const save = () => {
      this.save(result,false)
      return result.status === "complete"
    }
    if (raw?.next || (e.preset === "codex" && raw?.next === null)) this.control.confirm(scope,binding,id,raw.next,save)
    else if (this.background(scope)) this.journal.transaction(save)
    else return false
    Object.assign(state,result)
    return true
  }

  private async recover(state: TurnState, at: number) {
    const { id, scope, generation, selection } = state
    if (this.reading.has(id) || this.reading.size >= 4 || (this.nextProbe.get(id)?.at ?? 0) > performance.now()) return
    this.reading.add(id)
    let client: DesktopClient | undefined
    const epoch = this.connectionEpoch
    const valid = () => !this.closed && epoch === this.connectionEpoch &&
      this.options.turnControl?.() && this.recovering.has(id) &&
      this.options.pairingGeneration?.() === generation && this.now() < at + TURN_LEASE_MS
    try {
      const evidence = this.journal.read(state)
      if (evidence && (evidence.result || evidence.proof)) {
        if (!valid()) return
        if (this.restoreNative(state, evidence)) {
          this.recovering.delete(id)
          this.nextProbe.delete(id)
          this.options.send({ ...state })
          return
        }
        if (!evidence.result) return this.retryRead(state,evidence)
        throw changed()
      }
      if (!selection) throw changed()
      const row = this.db.prepare(`SELECT r.digest,r.chain,r.cwd_hash,b.native
        FROM turn_recovery r JOIN desktop_heads h ON h.client=r.id JOIN bindings b ON b.scope=h.scope
        WHERE r.id=? AND h.scope=? AND h.digest='external'`).get(id, scope)
      if (!row || this.mode("codex") === "off") throw changed()
      const native = String(row.native)
      const head = { digest: String(row.digest), chain: String(row.chain), client: id }
      try { client = await (this.options.desktop ?? openSharedDesktop)(native) }
      catch { return this.retryRead(state, evidence) }
      if (!valid()) return
      const text = await recoverDesktopResult(client, native, head, String(row.cwd_hash), selection, AbortSignal.timeout(10000))
      if (!valid()) return
      if (!text) return this.retryRead(state, evidence)
      this.control.confirm(scope, native, id, head, () => {
        Object.assign(state, { text, status: "complete", recovery: undefined })
        this.save(state, false)
        return state.status === "complete"
      })
      this.recovering.delete(id)
      this.nextProbe.delete(id)
      this.options.send(state)
    } catch {
      if (!valid()) return
      const evidence = this.journal.read(state)
      if (evidence?.phase === "submitted" && evidence.proof && Date.now() <= recoveryUntil(state, evidence))
        return this.retryRead(state,evidence)
      this.nextProbe.delete(id)
      this.save({ ...state, status: "interrupted", recovery:undefined, stop: "unconfirmed", text: "", error: state.desktop ? "codex_desktop_pending" : "process_lost" })
      this.recovering.delete(id)
    } finally {
      client?.close()
      this.reading.delete(id)
    }
  }

  handle(frame: TurnCommand) {
    if (this.closed) return
    const { id, scope } = frame
    const row = this.db.prepare("SELECT scope,snapshot FROM tasks WHERE id=?").get(id) as Row | undefined
    if (row && row.scope !== scope) return
    const job = this.jobs.get(id)
    const state: TurnState | undefined = row?.snapshot ? JSON.parse(row.snapshot) : undefined
    const { generation } = frame
    if (generation !== undefined && (!this.options.turnControl?.() || generation !== this.options.pairingGeneration?.())) return
    if ((state && state.generation !== generation) || (job && job.state.generation !== generation)) return
    if (state?.status === "running" && this.hosts.has(id)) {
      this.hosts.forward(frame, state, this.now())
      if (frame.t === "turn.start" || (frame.t === "turn.sync" && frame.seq < state.seq)) this.options.send(state)
      return
    }
    if (state?.recovery === "ready" && !job) {
      if (frame.t === "turn.cancel" || frame.t === "turn.sync" && Date.now() >= (this.journal.read(state)?.deadline ?? 0)) {
        this.save({ ...state, queued:undefined, recovery:undefined, status:"interrupted", stop:"not_started", error:"queue_timeout" })
        return
      }
      if (frame.t !== "turn.start" || !frame.resumeSeq) {
        if (frame.t === "turn.sync") this.options.send(state)
        return
      }
    }
    if (state && this.recovering.has(id)) {
      if (frame.t === "turn.cancel") {
        this.recovering.delete(id)
        this.nextProbe.delete(id)
        const evidence = this.journal.read(state)
        if (evidence?.phase === "result") {
          try {
            if (this.restoreNative(state,evidence)) return this.options.send(state)
          } catch { /* An unverifiable result cannot release the scope. */ }
        }
        this.save({ ...state, recovery:undefined, status: "interrupted", stop: "unconfirmed", text:"", error: "process_lost" })
      } else if (frame.t === "turn.sync" && new TurnLease().renew(frame.grantAt, this.now())) {
        void this.recover(state, frame.grantAt!).catch(() => this.options.log.warn("turns", "未能保存恢复结果"))
      }
      return
    }
    if (frame.t === "turn.cancel") {
      if (generation !== undefined) {
        if (job) {
          this.stopJob(job, "turn_cancelled")
          return
        }
        if (state) return this.options.send(state) // The terminal commit won the race.
        if (!row) this.db.prepare("INSERT INTO tasks VALUES(?,?,?,NULL,0)").run(id, scope, Date.now() + RETENTION)
        // Missing evidence cannot prove that the command never ran.
        this.options.send({ t: "turn.state", id, scope, generation, seq: 1, status: "missing", text: "" })
        return
      }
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
      if (job?.stopping || job?.lease?.expired(this.now(), true)) return
      if (
        job?.state.ask?.id === frame.requestId &&
        job.session &&
        (!frame.action || job.state.ask.codexAsync) &&
        job.connection?.answerElicitation(frame.requestId,
          frame.action ? { action: frame.action } : { action: "accept", content: frame.content }, job.session) === "ok"
      ) {
        if (job.state.ask.codexAsync) job.state.answeredRequestId = frame.requestId
        job.state.ask = undefined
        job.activity?.()
        this.save(job.state)
      }
      return
    }
    if (frame.t === "turn.ack") {
      if (state && state.status !== "running" && frame.seq === state.seq)
        this.db.prepare("UPDATE tasks SET snapshot=NULL WHERE id=?").run(id)
      return
    }
    if (frame.t === "turn.sync" || (row && state?.recovery !== "ready")) {
      if (frame.t === "turn.sync" && job && !job.stopping && frame.seq <= job.state.seq) {
        // A busy model may advance seq between sending progress and receiving
        // its grant. Starting queued work still requires the exact snapshot.
        const fresh = job.lease ? job.lease.renew(frame.grantAt, this.now()) : frame.seq === job.state.seq
        if (fresh && job.state.queued && frame.seq === job.state.seq) job.confirmedAt = performance.now()
        if (fresh && job.activity) job.lastSync = Date.now()
      }
      if (state && (frame.t === "turn.start" || state.seq > frame.seq)) this.options.send(state)
      if (!state && frame.t === "turn.sync")
        this.options.send({ t: "turn.state", id, scope, generation, seq: 1, status: "missing", text: "" })
      return
    }
    if ((frame.recoverable || frame.resumeSeq) && !generation) return
    const resume = state && this.journal.read(state)
    if (frame.resumeSeq !== undefined) {
      if (!resume || !state || !this.journal.matches(resume,state,frame)) return
      frame.deadline = Math.min(frame.deadline,resume.deadline)
    } else if (row) return
    if (frame.recoverable && (!frame.employee || !employeeMode(frame.preset))) return
    const execution = generation !== undefined ? new TurnLease() : undefined
    if (execution && (!frame.employee || !execution.renew(frame.grantAt, this.now()))) return
    const initial: TurnState = { t: "turn.state", id, scope, generation, seq: (state?.seq ?? 0) + 1, status: "running", text: "" }
    const remaining = frame.deadline - Date.now()
    const queueable = !!this.options.available && isAcpPresetId(frame.preset) && frame.preset !== "codeagent"
    // Reserve room for each live task to grow to a full frame. Avoid scanning stored reply bodies.
    const bytes = this.db.prepare("SELECT sum(bytes) AS bytes,count(*) AS n FROM tasks WHERE snapshot IS NOT NULL").get()!
    if (
      (this.syncing.has(scope) &&
        !(
          ((frame.codexLive && frame.preset === "codex") ||
            (frame.desktopLive && ["deepseek", "zcode"].includes(frame.preset))) &&
          frame.employee &&
          this.isOwner(frame)
        )) ||
      remaining <= 0 ||
      this.storageBlocked || !!this.db.prepare("SELECT 1 FROM tasks JOIN turn_hosts USING(id) WHERE tasks.scope=? AND isolated=1").get(scope) ||
      !!this.db.prepare("SELECT 1 FROM turn_execution WHERE scope=? AND phase!='ended' AND id<>?").get(scope,id) ||
      remaining > 11 * 60_000 ||
      Number(bytes.n) >= 256 ||
      Number(bytes.bytes) + (this.jobs.size + this.hosts.size + 1) * DAEMON_MAX_FRAME_BYTES > 160 * 1024 * 1024 ||
      [...this.jobs.values()].some((j) => j.state.scope === scope) ||
      (queueable ? this.waiting.size >= MAX_WAITING : this.size >= this.options.capacity() && !this.idle.has(scope))
    ) {
      if (!resume) this.options.send({ ...initial, status: "failed", error: "acp_host_busy" })
      return
    }
    this.journal.transaction(() => {
      if (resume) this.save(initial,false)
      else {
        this.db.prepare("INSERT INTO tasks VALUES(?,?,?,?,0)").run(id, scope, Date.now() + RETENTION, JSON.stringify(initial))
        if (frame.recoverable) this.journal.begin(frame)
      }
    })
    const lease = this.idle.get(scope)
    this.idle.delete(scope)
    const warm = !frame.employee && lease?.connection.alive && lease.owner === this.isOwner(frame) && lease.model === frame.model && !frame.required
    if (!warm) lease?.connection.close()
    const connection = warm ? lease.connection : undefined
    const task: Job = { lease: execution, state: initial, controller: new AbortController(), connection, session: warm ? lease.session : undefined }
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
        job.exited = new Promise<void>(exited => this.sinks.set(streamId, { sink, job, exited }))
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
      state.quietCommandAt = this.now()
      try { this.save(state) } catch { controller.abort(); return }
      if (revision === checking && !signal.aborted && !this.closed)
        timeout = setTimeout(checkIdle, 60_000).unref()
    }
    let deliverySteps: TurnState["steps"]
    let collect: Awaited<ReturnType<typeof beginDelivery>> | undefined
    let history = ""
    let observer: ReturnType<DesktopSettings["observe"]> | undefined
    let collision: string | undefined
    let delegated = false
    let submitted = false
    let transientStatus = false
    let linked = false
    let previous: SessionHead | undefined
    let next: SessionHead | null | undefined
    let bound = ""
    let event: string | undefined
    const submit = (proof?: string) => {
      if (job.stopping || job.lease?.expired(this.now(), true)) {
        this.stopJob(job, "lease_expired")
        throw new AcpError(ACP_ERROR.ABORTED)
      }
      if (frame.recoverable) {
        const native = this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(scope)?.native
        // A read-only first query still needs the execution fence, but its
        // ephemeral session must never replace a durable native binding.
        const session = transientStatus && !native ? job.session : state.bound ? native : undefined
        if (typeof session !== "string") throw new AcpError("session_restore_failed")
        this.journal.transaction(() => {
          if (this.options.worker) {
            const row = this.hosts.row(id)
            if (!row?.online || row.digest !== this.workerDigest || row.stop || !this.options.worker.paired() || Math.abs(Date.now() - row.pulse) > staleHost)
              throw new AcpError(ACP_ERROR.ABORTED)
          }
          this.journal.submit(frame,session,proof)
          if (this.options.worker) this.hosts.health.note(id,"submitted")
        })
      }
      if (linked && !transientStatus) {
        if (!state.bound || !bound) throw new AcpError("session_restore_failed")
        this.control.submit(scope, bound, id, previous)
      }
      submitted = job.submitted = true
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
          const now = this.now()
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
        job.liveHead = next
        this.db.prepare("INSERT OR REPLACE INTO codex_platform_heads VALUES(?,?)").run(scope,id)
        if (frame.employee) state.selection = turnSelection.safeParse({ model, thought: thought ?? undefined }).data
        state.desktop = true
        if (state.generation && state.selection && personal() && next.chain) {
          this.db.prepare("INSERT OR REPLACE INTO turn_recovery VALUES(?,?,?,?)")
            .run(id, digestText(frame.cwd), next.digest, next.chain)
        }
        this.save(state)
      }, prepareDelivery, previous, frame.renewOnActivity ? () => job.activity?.() : undefined,
      frame.monitorCommands ? running => { desktopCommandAt = running ? performance.now() : undefined } : undefined)
      signal.throwIfAborted()
      state.status = "complete"
    }
    try {
      // Reserve the scope first so another settings refresh cannot overtake
      // a live handoff. Wait only for the existing refresh, before any write.
      if (frame.codexLive || frame.desktopLive) {
        const until = Math.min(frame.deadline, Date.now() + 10000)
        while (this.syncing.has(scope)) {
          if (Date.now() >= until) throw new AcpError(ACP_ERROR.HOST_BUSY)
          await delay(40, undefined, { signal })
        }
        signal.throwIfAborted()
      }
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
      // Codex persists a new thread only on its first real turn. A local
      // /status can answer on a fresh connection but creates no reloadable ID.
      if (!native && !frame.required && frame.preset === "codex") {
        const command = codexCommand(frame.text)
        if (command === "compact") throw new AcpError("compact_unavailable")
        transientStatus = command === "status"
      }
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
        mode !== "off" &&
        !!(pinned || this.db.prepare("SELECT 1 FROM codex_personal_scopes WHERE scope=?").get(scope))
      const zcodeCandidate =
        !this.options.worker &&
        frame.preset === "zcode" &&
        !background &&
        owner &&
        autonomous &&
        personal() &&
        (this.zcodeLocal() ||
          (mode === "sync" && (this.live?.connected(frame.preset) || (native && this.live?.hasTerminal(scope))))) &&
        (native ? frame.required && (frame.desktopLive || mode === "auto") : !frame.required && frame.desktopAutoSync)
      const nativeCandidate =
        !this.options.worker &&
        frame.preset === "deepseek" &&
        (!!native || (!frame.planOnly && frame.text !== "/compact")) &&
        !background &&
        mode !== "off" &&
        owner &&
        autonomous &&
        personal() &&
        !!this.live?.writer(frame.preset) &&
        (native ? frame.required && (frame.desktopLive || mode === "auto") : !frame.required && frame.desktopAutoSync)
      const autoCandidate = !this.options.worker && frame.codexAutoSync && frame.preset === "codex" && !native && !frame.required &&
        !transientStatus && owner && autonomous && personal()
      // No service for a new conversation means the existing isolated path.
      // Never rebind an old background session or promote a shared caller.
      const explicit = mode !== "off" && mode !== "auto"
      linked =
        !!zcodeCandidate ||
        !!nativeCandidate ||
        resumeEmployee ||
        (guarded &&
          !background &&
          (explicit
            ? personal() || hasCodexGrant(this.options, frame)
            : mode === "auto" && !!autoCandidate && (await this.writerConnected())))
      if (guarded && !background && !linked && owner && explicit) throw new AcpError("desktop_offline")
      if (guarded && native && !linked && !background) {
        state.error = "desktop_disabled"
        state.status = "failed"
        return
      }
      if (this.options.worker && (linked || !connector.hostBackground || !autonomous || !frame.recoverable))
        throw new AcpError("session_restore_failed")
      if (autonomous && !linked && frame.recoverable && connector.hostBackground && this.options.startHost) {
        if (!job.lease || job.lease.expired(this.now(),true)) throw new AcpError(ACP_ERROR.ABORTED)
        if (!this.hosts.launch(frame, state, job.lease.lastGrant, Date.now() - this.now(), this.options.startHost,agentKey(frame)))
          throw new AcpError("agent_cooling")
        delegated = true
        return
      }
      if (linked && native) {
        bound = String(native)
        previous = this.control.read(scope)
      }
      if (nativeCandidate && this.live && (!native || this.live.inUse(scope))) {
        if (frame.planOnly || frame.text === "/compact") throw new AcpError("compact_unavailable")
        const thread = native ? String(native) : randomUUID()
        const send = this.live.native(frame.preset, scope, thread, frame.cwd)
        if (!send || (native && !previous?.event)) throw changed()
        const selection = { model: frame.model, thought: frame.thought }
        if (!native) {
          if (!admission(await send({ action: "create", ...selection }))) throw new AcpError("desktop_offline")
          signal.throwIfAborted()
          if (!personal() || this.closed) throw changed()
          this.db.prepare("INSERT INTO bindings VALUES(?,?)").run(scope, thread)
          bound = thread
        }
        state.bound = true
        const initial = await sample(send, previous)
        if (initial.delta || initial.live) throw changed()
        const text = (native ? "" : frame.history) + frame.text
        await prepareDelivery()
        signal.throwIfAborted()
        if (!personal() || this.closed) throw changed()
        submit()
        state.desktop = true
        const accepted = admission(await send({ action: "start", head: previous, request: id, text, ...selection }))
        if (accepted === false) {
          next = previous ?? null
          throw new AcpError("desktop_in_use")
        }
        job.nativeTask = { head: previous, digest: digestText(text) }
        if (accepted && !native) state.desktopAutoSync = true
        this.save(state)
        // Poll snapshots anchored at the pre-submit cursor. A timeout or lost
        // acknowledgement must never cause a second prompt.
        let last = Date.now(),
          progressKey = ""
        while (true) {
          await delay(250, undefined, { signal })
          if (this.closed || !personal()) throw changed()
          let view: Sample | undefined
          try {
            const read = this.live.native(frame.preset, scope, thread, frame.cwd)
            if (read) view = await sample(read, previous)
          } catch {
            /* the plugin may be reconnecting */
          }
          if (!view || (!view.delta && !view.live)) {
            if (Date.now() - last > 15000) throw new AcpError("desktop_unconfirmed")
            continue
          }
          if (view.request !== id || (view.delta?.question ?? view.live?.inputs[0]?.text) !== text) throw changed()
          if (view.delta) {
            next = { ...view.delta.next, client: id }
            if (view.delta.outcome)
              throw new AcpError(view.delta.outcome === "interrupted" ? "codex_live_interrupted" : "codex_live_failed")
            state.text = view.delta.answer
            state.status = "complete"
            if (!native) state.desktopAutoSync = true
            return
          }
          last = Date.now()
          const key = JSON.stringify(view.live)
          if (key !== progressKey) {
            job.activity?.()
            progressKey = key
          }
        }
      }
      if (zcodeCandidate && native) {
        if (!previous?.chain) throw new AcpError("desktop_in_use")
        const read = () => this.zcodeView(scope, String(native), frame.cwd, previous)
        const current = read()
        if (current.live || current.pending) throw new AcpError("desktop_in_use")
        if (current.delta) throw changed()
        if (current.busy || this.live?.inUse(scope)) {
          const send = frame.desktopLive && this.live?.terminal(scope, current.backend, frame.cwd, current.pid)
          if (
            !send ||
            frame.planOnly ||
            frame.text.trimStart().startsWith("/") ||
            !admission(await send({ action: "read" }))
          )
            throw new AcpError("desktop_in_use")
          await prepareDelivery()
          signal.throwIfAborted()
          if (this.closed || !personal() || !this.isOwner(frame)) throw changed()
          const confirmed = read()
          if (confirmed.pid !== current.pid || confirmed.live || confirmed.delta || confirmed.pending)
            throw new AcpError("desktop_in_use")
          state.bound = true
          state.desktop = true
          submit()
          const accepted = admission(
            await send({ action: "start", request: id, text: frame.text, model: frame.model, thought: frame.thought }),
          )
          if (accepted === false) {
            next = previous
            throw new AcpError("desktop_in_use")
          }
          job.nativeTask = { head: previous, digest: digestText(frame.text) }
          this.save(state)
          let last = Date.now(),
            progressKey = ""
          while (true) {
            await delay(250, undefined, { signal })
            if (this.closed || !personal()) throw changed()
            const view = read()
            if (!view.delta && !view.live) {
              if (Date.now() - last > 15000) throw new AcpError("desktop_unconfirmed")
              continue
            }
            if (view.inputId !== id || (view.delta?.question ?? view.live?.inputs[0]?.text) !== frame.text)
              throw new AcpError("desktop_unconfirmed")
            if (view.delta) {
              next = { ...view.delta.next, client: id }
              if (view.delta.outcome)
                throw new AcpError(
                  view.delta.outcome === "interrupted" ? "codex_live_interrupted" : "codex_live_failed",
                )
              state.text = view.delta.answer
              state.status = "complete"
              return
            }
            if (current.pid !== view.pid) throw new AcpError("desktop_unconfirmed")
            const key = JSON.stringify(view.live)
            if (key !== progressKey) {
              job.activity?.()
              progressKey = key
            }
            last = Date.now()
          }
        }
      }
      if (linked && connector.desktop === "observer" && !(zcodeCandidate && this.zcodeLocal())) {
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
      if (resumeEmployee) {
        if (await tryWriter(String(native))) return
        // Only an explicit new submission may load the verified owner binding.
        // Keep a synchronized thread on the same service when its lock expired.
        if (frame.codexLive) {
          const open = this.options.desktop ?? readIdleDesktop
          await runDesktop(String(native), !pinned, async (threadId) => {
            const client = await open(threadId)
            try {
              const { thread } = threadInfo.parse(await client.call("thread/read", { threadId }))
              if (
                !client.shared ||
                thread.id !== threadId ||
                thread.cwd !== frame.cwd ||
                thread.path?.includes("/archived_sessions/")
              )
                throw changed()
              if (thread.status?.type === "notLoaded") {
                signal.throwIfAborted()
                await client.call("thread/resume", { threadId, excludeTurns: true })
              }
              return client
            } catch (error) {
              client.close()
              throw error
            }
          })
          return
        }
      }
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
          if (transientStatus || !connection.supportsLoad || signal.aborted || this.closed) return
          this.db.exec("BEGIN IMMEDIATE")
          try {
            if(this.workerDigest) this.hosts.owns(id,this.workerDigest)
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
              previous?.chain && previous.chain !== connection.replayedHistory) {
            if (!resumeEmployee || !previous || !bound) throw changed()
            try {
              await verifyCodexReplay(this.options.desktop ?? readIdleDesktop, bound, frame.cwd, previous, {
                digest: connection.replayedPromptDigest, chain: connection.replayedHistory,
              }, AbortSignal.any([signal, AbortSignal.timeout(5000)]),
                (turn,digest) => this.codexLive.known(scope,turn,digest))
            } catch {
              // Stopping a read-only preflight is not a change in the native history.
              signal.throwIfAborted()
              throw changed()
            }
          }
        }
        if (!native && !transientStatus) history = frame.history
        restoring = false
      }
      signal.throwIfAborted()
      if (linked && !transientStatus && frame.preset === "codex" && personal()) this.settings.remember(scope)
      if (!autonomous && !transientStatus && frame.preset === "codex" && checkCodexOwner(this.db, this.options, frame)) {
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
      const source = frame.preset === "zcode"
        ? this.db.prepare("SELECT backend FROM zcode_backends WHERE scope=?").get(scope)?.backend : job.session
      const proof = typeof source === "string" && frame.recoverable && owner && root && !linked && !frame.planOnly && !transientStatus && frame.text !== "/compact"
        ? captureNative(root,frame.preset,source,frame.cwd,history + frame.text,nativeMode?.offset?.(),!native) : undefined
      if (zcodeCandidate && !frame.planOnly && frame.text !== "/compact") {
        const check = this.zcodeView(scope, bound, frame.cwd, previous)
        if (check.live || check.pending || check.delta) throw changed()
        job.nativeTask = { head: previous, digest: digestText(history + frame.text) }
        if (!native && connection.supportsLoad) state.desktopAutoSync = true
      }
      submit(proof)
      if (job.nativeTask) this.save(state)
      const result = await connection.prompt(job.session, history + frame.text, signal, {
        autonomous, finalOnly: autonomous,
        onActivity: job.activity,
        ownerPermissions: owner && !autonomous,
        onSteps: autonomous
          ? collect
            ? (steps) => {
                deliverySteps = steps
              }
            : undefined
          : frame.reportSteps
            ? (steps) => {
                state.steps = steps
                progress()
              }
            : undefined,
        onText: job.nativeTask
          ? (text) => {
              if (job.nativeTask && text.trim() && !/\[(?:Turn failed:|回合失败：)/.test(text))
                job.nativeTask.preview = text.slice(0, 65536)
            }
          : autonomous
            ? undefined
            : (text) => {
                if (frame.preset === "zcode" && /\[(?:Turn failed:|回合失败：)/.test(text)) return
                state.text = text
                progress()
              },
        onPermissionDenied: () => {
          state.denials = (state.denials ?? 0) + 1
          progress()
        },
        onFormClosed: note => {
          if (state.ask?.id === note.id) state.ask = undefined
          const notes = state.formNotes ??= []
          if (notes.length < 12 && (note.kind === "expired" || !notes.some(n => n.kind === note.kind))) notes.push(note)
          this.save(state)
        },
        onDroppedAnswer: () => {
          state.droppedAnswer = true
          this.save(state)
        },
        onElicitation: ({ id, message, fields, codexAsync }) => {
          job.activity?.()
          state.ask = { id, message, fields, codexAsync }
          this.save(state)
        },
      })
      signal.throwIfAborted()
      state.usage = connection.usage
      if (result.stopReason === "cancelled") {
        job.acknowledged = true
        if (zcodeCandidate && job.nativeTask) {
          // The ACP cancellation response can overtake the native SQLite
          // receipt. Keep the same writer alive until the exact turn settles.
          for (let i = 0; i < 30 && !signal.aborted && !this.closed; i++) {
            let current
            try {
              current = this.zcodeView(scope, bound, frame.cwd, previous)
            } catch {
              /* WAL commit in progress */
            }
            if (current?.delta?.outcome === "interrupted" && current.delta.question === history + frame.text) {
              next = { ...current.delta.next, client: id }
              throw new AcpError("codex_live_interrupted")
            }
            if (current?.delta) break
            await delay(100, undefined, { signal })
          }
        }
        throw new AcpError(ACP_ERROR.ABORTED)
      }
      if (!["end_turn", "max_tokens"].includes(result.stopReason) || !result.text.trim()) throw new AcpError("incomplete")
      connector.validate?.(result.text)
      observer?.check()
      signal.throwIfAborted()
      if (linked && !transientStatus) {
        if (connector.desktop === "writer" && !(await this.writerConnected())) throw new AcpError("desktop_interrupted")
        signal.throwIfAborted()
        const after = nativeMode?.cursor?.(job.session)
        if (event !== undefined && (!after || event === after)) throw new AcpError("desktop_unconfirmed")
        // null is an explicitly verified empty head (e.g. /status as the
        // first command). undefined still means the outcome is uncertain.
        next = result.unchangedInput && !history && !after ? previous ?? null
          : after ? { digest: digestText(history + frame.text), client: null, event: after }
          : nextHead(history + frame.text, previous?.chain ?? connection.replayedHistory)
      }
      if (zcodeCandidate && job.nativeTask) {
        const current = this.zcodeView(scope, bound, frame.cwd, previous)
        if (
          !current.delta ||
          current.delta.question !== history + frame.text ||
          current.delta.answer.trim() !== result.text.trim() ||
          current.delta.outcome
        )
          throw new AcpError("desktop_unconfirmed")
        next = { ...current.delta.next, client: id }
      }
      if (linked && autoCandidate && state.bound && next?.chain) state.codexAutoSync = true
      state.text = result.text + (result.stopReason === "max_tokens" ? "\n\n（已达到回复长度上限，可发送“继续”）" : "")
      state.status = "complete"
      if (state.bound && !native && frame.preset === "deepseek" && linked && personal() && this.live)
        connection.onClose(() => { if (!this.closed && personal()) this.live?.announce(scope, frame.cwd) })
      if (!autonomous && !transientStatus && !state.bound && connection.alive && this.idle.size < 8 && this.size < this.options.capacity() - 1)
        this.idle.set(scope, { owner, connection, session: job.session, model: frame.model, expires: Date.now() + 30 * 60_000 })
    } catch (error) {
      const code = error instanceof AcpError ? error.code : "failed"
      if (this.options.worker && !submitted && code === ACP_ERROR.ABORTED && !job.stopping)
        job.stopping = this.hosts.row(id)?.stop ? "turn_cancelled" : "lease_expired"
      state.status = signal.aborted || code === ACP_ERROR.ABORTED || code === "codex_live_interrupted" ? "interrupted" : "failed"
      if (code === "desktop_history_changed" && bound && !this.closed) this.control.invalidate(scope)
      state.error = collision ?? (code.startsWith("desktop_") ? code : state.queued && (signal.aborted || code === ACP_ERROR.TIMEOUT)
        ? "queue_timeout"
        : signal.aborted
        ? state.desktop ? "codex_desktop_pending"
          : job.activity && signal.reason?.name === "TimeoutError" ? "employee_idle_timeout" : ACP_ERROR.TIMEOUT
        : restoring && code!=="agent_cooling" && ![ACP_ERROR.HOST_BUSY, ACP_ERROR.SELECTION_MISMATCH, ACP_ERROR.MODEL_UNAVAILABLE, ACP_ERROR.SESSION_BUSY, "codex_session_busy", "zcode_binding_invalid"].includes(code)
          ? "session_restore_failed"
          : code)
      if(this.options.worker && !job.stopping && !signal.aborted &&
        [ACP_ERROR.SPAWN_FAILED,ACP_ERROR.TRANSPORT_OFFLINE,ACP_ERROR.WRITE_FAILED].some(e=>e===code)) {
        this.workerFault=true
        if(submitted) Object.assign(state,{status:"interrupted",stop:"unconfirmed",text:"",error:"process_lost"})
      }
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
      if (delegated) {
        this.jobs.delete(id)
        return
      }
      if (frame.recoverable && state.status === "complete" && !this.closed && !signal.aborted) {
        try { this.journal.transaction(() => {
          if(this.workerDigest) this.hosts.owns(id,this.workerDigest)
          this.journal.result(state,linked ? next : undefined)
        }) }
        catch {
          Object.assign(state,{status:"interrupted", stop:"unconfirmed", text:"", error:"process_lost"})
        }
      }
      if (collect) {
        try {
          const files = await collect(state.status === "complete" ? state.text : undefined, deliverySteps ?? state.steps)
          if (files.length) state.outputs = files
        } catch { this.options.log.warn("turns", "本轮交付文件收集失败") }
      }
      observer?.release()
      clearTimeout(job.forceStop)
      if (this.idle.get(scope)?.connection !== job.connection) job.connection?.close()
      if (job.stopping) {
        if (state.status === "complete") delete state.stop
        else {
          const exited = job.exited && !state.desktop &&
            await Promise.race([job.exited.then(() => true), delay(3500, false, { ref: false })])
          state.stop = !submitted ? "not_started" : state.desktop ? "unconfirmed" :
            job.acknowledged ? "cancelled" : exited ? "exited" : "unconfirmed"
          state.status = "interrupted"
          state.error = job.stopping
        }
      }
      this.jobs.delete(id)
      state.ask = undefined
      if (this.closed || job.cancelled) return
      const nativeEnd =
        (((frame.codexLive && state.desktop) || !!job.nativeTask) &&
          (state.error === "codex_live_interrupted" || state.error === "codex_live_failed")) ||
        (state.desktop && state.error === "desktop_in_use" && next !== undefined)
      if (linked && !transientStatus && submitted && (state.status === "complete" || nativeEnd)) {
        try {
          if (signal.aborted || next === undefined) throw new AcpError("desktop_unconfirmed")
          this.control.confirm(scope, bound, id, next, () => {
            this.save(state, false)
            return state.status === "complete" || !!nativeEnd
          })
        } catch {
          Object.assign(state, { text: "", outputs: undefined, status: "interrupted", error: collision ?? "desktop_unconfirmed" })
          this.save(state, false)
        }
        this.options.send({ ...state })
      } else this.save(state)
    }
  }

  // Only the task process owns the stream and terminal transaction. The
  // network process can disappear, read snapshots and deliver controls only.
  async runHosted(input: HostInput) {
    const { frame } = input
    const { id } = frame
    const worker = this.options.worker
    if (!worker || !worker.paired()) return
    const lock = this.hosts.claim(input)
    if (!lock) return
    try {
      const state = this.read(id)
      const evidence = state && this.journal.read(state)
      const row = this.hosts.row(id)
      if (!row || !state || state.scope !== frame.scope || state.status !== "running" ||
          state.generation !== frame.generation || state.seq !== row.seq || state.stop || state.recovery ||
          evidence?.phase !== "ready" || evidence.request !== turnRequestDigest(frame) ||
          !this.journal.unchanged(evidence,state)) return
      const lease = new TurnLease()
      this.workerDigest = row.digest
      this.offset = row.offset
      frame.deadline = Math.min(evidence.deadline,frame.deadline)
      const remaining = frame.deadline - Date.now()
      if (row.stop || !row.online || Math.abs(Date.now()-row.pulse) > staleHost ||
          remaining <= 0 || remaining > 660_000 || !lease.renew(row.grant_at,this.now())) {
        this.save({ ...state, status:"interrupted", stop:"not_started", error:row.stop ? "turn_cancelled" : "lease_expired" })
        return
      }
      const job: Job = { state, lease, controller: new AbortController() }
      this.jobs.set(id,job)
      const stop = () => {
        try { this.stopJob(job,"turn_cancelled") } catch { job.controller.abort() }
      }
      let nextCheck = 0
      let nextSample = 0
      const sampling = new AbortController()
      const timer = setInterval(() => {
        if (job.stopping || state.status !== "running") return
        try {
          const command = this.hosts.row(id)
          if (!command || command.digest !== row.digest || command.stop) return stop()
          if (performance.now() >= nextCheck) {
            nextCheck = performance.now() + 3000
            this.hosts.beat(id,row.digest)
            if (!worker.paired()) return stop()
            if (job.pid && performance.now() >= nextSample) {
              nextSample = performance.now() + 15_000
              void taskMiB(job.pid,AbortSignal.any([sampling.signal, AbortSignal.timeout(4000)])).then(mib=>{
                if(!sampling.signal.aborted && mib!==undefined) this.hosts.memory(id,row.digest,mib)
              }).catch(()=>{}) // Optional accounting never interrupts execution.
            }
          }
          if (!command.online || Math.abs(Date.now()-command.pulse) > staleHost) lease.offline()
          else if (command.grant_at > lease.lastGrant && lease.renew(command.grant_at, Date.now()-command.offset)) {
            this.offset = command.offset
            job.lastSync = Date.now()
          }
          if (lease.expired(this.now())) return this.stopJob(job,"lease_expired")
          if (command.answer) {
            const parsed = turnCommand.safeParse(JSON.parse(command.answer))
            if (parsed.success && parsed.data.t === "turn.answer" && parsed.data.id === id) this.handle(parsed.data)
            this.db.prepare("UPDATE turn_hosts SET answer=NULL WHERE id=? AND answer=?").run(id,command.answer)
          }
        } catch { stop() }
      }, 250)
      process.once("SIGTERM",stop)
      process.once("SIGINT",stop)
      try {
        try { await this.run(job,frame,remaining,false) }
        catch (err) {
          if(this.hosts.row(id)?.digest===row.digest) throw err
          // A fenced worker may wake after its slot was quarantined.
          job.controller.abort()
        }
        if (job.exited) await Promise.race([job.exited,delay(4000,undefined,{ref:false})])
      } finally {
        sampling.abort()
        clearInterval(timer)
        process.off("SIGTERM",stop)
        process.off("SIGINT",stop)
      }
    } finally { lock.close() }
  }

  close(stopHosted = false) {
    if (this.closed) return
    this.closed = true
    clearInterval(this.timer)
    clearInterval(this.poller)
    try {
      if (stopHosted) this.hosts.stop()
      else if (!this.options.worker) this.hosts.offline()
    } catch {this.options.log.warn("turns","任务存储不可用，等待执行租约到期") }
    for (const job of this.jobs.values()) {
      clearTimeout(job.timer)
      clearTimeout(job.forceStop)
      job.controller.abort()
      job.connection?.close()
      if (this.journal.read(job.state)) continue
      if (!job.cancelled && !(job.state.desktop && job.state.generation && !job.stopping &&
          this.db.prepare("SELECT 1 FROM turn_recovery WHERE id=?").get(job.state.id))) this.save({ ...job.state, status: "interrupted", queued: undefined, ask: undefined,
        ...(job.state.generation ? { stop: "unconfirmed" as const } : {}),
        error: job.state.desktop ? "codex_desktop_pending" : "process_lost" }, false)
    }
    for (const lease of this.idle.values()) lease.connection.close()
    this.streams.closeAll("stop")
    this.live?.close()
    this.nativeLive.clear()
    this.codexLive.clear()
    this.settings.close()
    this.db.close()
  }
}

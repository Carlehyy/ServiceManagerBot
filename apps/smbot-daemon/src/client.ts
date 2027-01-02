import { canDispatch, commandLane, queryReceipts, SYNC_LIMIT, type Lane, type Outcome } from "../../smbot/src/agent/acp/command-protocol.js"
import { CommandChannel } from "./command-channel.js"
import { sessionKey } from "../../smbot/src/agent/acp/daemon-telemetry.js"
import { PollClient } from "./poll-client.js"
import { HttpUpdate } from "./http-update.js"
import { managedScript, supervised, replaceWorker } from "./posix-supervisor.js"
import { observeModelChanges } from "./model-changes.js"
import { employeeDesktopMode } from "./background.js"
import { TurnRunner } from "./turns.js"
import { codexSteer, turnCommand, sessionCheck, type SessionState } from "../../smbot/src/agent/acp/turn-protocol.js"
/**
 * Daemon 的连接生命周期：连上去、握手、分发帧、心跳、断线与重连。
 *
 * 关不上连接时的处理由平台关闭码决定（见 `DAEMON_CLOSE`）：
 *   UNAUTHORIZED / PROTOCOL_MISMATCH —— 重连也没用，交回给 CLI 打印中文指引后退出；
 *   REPLACED —— 本进程被同节点的新连接替代：是本进程发起的升级就留观新版本的健康窗口，其余情况直接退出；
 *   SERVER_SHUTDOWN / BAD_FRAME / 网络断开 —— 指数退避重连。
 * 断线时回收连接级流。原生任务由 TurnRunner 持有，重连后同步状态。
 */
import { spawn, type ChildProcess } from "node:child_process"
import os from "node:os"
import path from "node:path"
import WebSocket from "ws"
import {
  DAEMON_CLOSE,
  DAEMON_MAX_FRAME_BYTES,
  DAEMON_MAX_STREAMS,
  DAEMON_PROTOCOL_VERSION,
  DAEMON_RPC_ERROR,
  type DaemonFrame, type DaemonRpcResultFrame, type DaemonRpcErrorCode,
} from "../../smbot/src/agent/acp/daemon-protocol.js"
import type { Logger } from "./log.js"
import { createRpcDispatch, type DaemonRpcDispatch } from "./methods.js"
import { RpcError, type CommandRunner } from "./rpc.js"
import { StreamManager, type StreamLauncher } from "./streams.js"
import {
  nextReconnectDelay,
  openSocket,
  PUBLIC_TLS, probePinnedCertificate,
  TransportError,
  type BackoffOptions,
  type ServerEndpoint,
} from "./transport.js"
import { UpdateManager, DAEMON_TAKEOVER_ENV, type UpdateOfferFrame } from "./update.js"

/** 心跳：每 20s 发一次 ping，60s 内没有任何 pong 或帧就判定断线。 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 60_000
const HEARTBEAT_CHECK_INTERVAL_MS = 5_000

/** 可自动安装的预设清单搬到了方法登记表里；这里保留导出，避免外部导入路径失效。 */
export { INSTALLABLE_PRESETS } from "./methods.js"

export type StopReason = "stopped" | "replaced" | "unauthorized" | "protocol_mismatch" | "fatal"

export interface DaemonClientOptions {
  turns?: { home:string; nodeId:string; startHost?: typeof import("./turn-host.js").startHost }
  /** Tests may emulate the Windows runtime on a POSIX host. */
  platform?: NodeJS.Platform
  endpoint: ServerEndpoint
  /** 升级请求头的值：`Pair <code>` 或 `Bearer <token>`。 */
  authorization: string
  /** 安装命令里的平台公钥指纹：每次连接前都拿它与本次探测到的证书比对。 */
  pin: string
  version: string
  computerName: string
  log: Logger
  runner: CommandRunner
  launch: StreamLauncher
  /** 收到 `paired` 时回调（`install` 用它受保护落盘令牌）。抛错即中止配对。必须是同步的：
   * 平台的 `welcome` 可能在它之后立刻到达，异步落盘会与「启动后台进程」竞争。 */
  onPaired?: (frame: { nodeId: string; token: string; generation: number; protocol: number }) => void
  /** 收到 `welcome` 时回调；`singleShot` 模式在它完成后退出。 */
  onWelcome?: (frame: { protocol: number; nodeId: string; generation: number; serverTime: number; updateKey: string }) => void
  /** 配对模式：收到 welcome 就结束，不进入常驻循环。 */
  singleShot?: boolean
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  reconnect?: BackoffOptions
  maxStreams?: number
  resources?: () => import("./resource-health.js").Resources
  loadLimit?: () => Promise<number>
  probeTimeoutMs?: number
  isDirectory?: (dir: string) => boolean
  /** 覆盖升级管理器（测试注入临时目录与假启动命令）。 */
  createUpdateManager?: (send: (frame: DaemonFrame) => void, hasActiveStreams: () => boolean, onRetire: () => void) => UpdateManager
  /** 升级交接：拉起新进程前让出控制管道（必须等关闭完成）。 */
  beforeSpawn?: () => Promise<void>
  replacementReady?: (version: string) => Promise<boolean>
  /** 升级回滚后重新监听控制管道；失败只记日志。 */
  afterRollback?: (reason: string) => Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readOffer(frame: Record<string, unknown>): UpdateOfferFrame {
  return {
    version: typeof frame.version === "string" ? frame.version : "",
    size: typeof frame.size === "number" ? frame.size : Number.NaN,
    sha256: typeof frame.sha256 === "string" ? frame.sha256 : "",
    signature: typeof frame.signature === "string" ? frame.signature : "",
    chunkSize: typeof frame.chunkSize === "number" ? frame.chunkSize : Number.NaN,
  }
}

function platformOsName(platform: NodeJS.Platform = process.platform): "windows" | "linux" | "macos" {
  if (platform === "win32") return "windows"
  if (platform === "darwin") return "macos"
  return "linux"
}

export class DaemonClient {
  private socket: WebSocket | PollClient | null = null
  private turns?: TurnRunner
  private generation = 0
  private turnControl = false
  private turnRecovery = false
  private negotiated = false
  private clockOffset = 0
  private controlEnabled = false
  private sessionSync = false
  private liveEnabled = false
  private desktopLive: string[] = []
  private desktopEnabled = false
  private checkModels?: ReturnType<typeof observeModelChanges>
  private settingsEnabled = false
  private streams: StreamManager
  /** RPC 方法登记表：分发只按方法名查表，未登记的一律回 daemon_not_supported。 */
  private readonly rpc: DaemonRpcDispatch
  private update: UpdateManager | null = null
  private pull: AbortController | null = null
  private httpConfirmed = false
  private nextHttpCheck = 0
  get updateTransportReady() { return this.online || this.httpConfirmed }
  private stopped = false
  private stopReason: StopReason | null = null
  private settle: ((reason: "retry" | StopReason) => void) | null = null
  private sleepTimer: NodeJS.Timeout | null = null
  private sleepResolve: (() => void) | null = null
  private pingTimer: NodeJS.Timeout | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private lastActivityAt = 0
  private attempts = 0
  private online = false
  private healthEnabled = false
  private telemetry = false
  private channel?: CommandChannel
  private sampleTimer?: NodeJS.Timeout
  private connectedOnce = false
  private counters = { completed: 0, failed: 0, rejected: 0, reconnects: 0, suppressed: 0 }
  /** 认证/协议类硬失败的原文，交回给 CLI 打印。 */
  failure: string | null = null
  private get posixUpdate() {
    return !!this.options.turns && supervised() && managedScript(this.options.turns.home)
  }
  private readonly pendingRpc = new Map<string, Lane>()
  private readonly recentRpc = new Set<string>()

  // Called only by the head of the native FIFO, before opening a stream or
  // starting the ACP handshake timeout. Recount after every asynchronous check.
  private async turnAvailable(signal: AbortSignal) {
    const { loadLimit, maxStreams = DAEMON_MAX_STREAMS } = this.options
    const limit = async () => loadLimit ? Math.min(maxStreams, await loadLimit()) : maxStreams
    const slots = await limit()
    signal.throwIfAborted()
    if (!this.online || !this.negotiated || !Number.isInteger(slots)) return false
    const used = () => (this.turns?.size ?? 0) + this.streams.size
    if (used() < slots) return true
    if (!loadLimit) return false
    const keep = slots - (this.turns?.size ?? 0) - this.streams.tasks + this.streams.unmarkedCodex - 1
    if (keep < 0 || !await this.streams.yieldProbes(keep, signal, true)) return false
    const current = await limit()
    return this.online && this.negotiated && Number.isInteger(current) && used() < current
  }

  // Legacy streams reserve their position synchronously before invoking launch.
  // Capture the position before awaiting so simultaneous starts cannot all
  // claim the last slot (or all reject one another).
  private readonly launch: StreamLauncher = async (preset, request) => {
    const { loadLimit, maxStreams = DAEMON_MAX_STREAMS } = this.options
    if (loadLimit && request) {
      const { signal, probe, native } = request
      const waiting = () => this.streams.probes + (native ? this.streams.unmarkedCodex : 0)
      const position = (this.turns?.size ?? 0) + this.streams.size + (probe ? this.turns?.queued ?? 0 : -waiting())
      const limit = Math.min(maxStreams, await loadLimit())
      signal.throwIfAborted()
      const busy = () => new RpcError(DAEMON_RPC_ERROR.HOST_BUSY, "电脑正忙，请稍后重试")
      if (!Number.isInteger(limit) || position > limit) throw busy()
      if (!probe && waiting() > limit - position) {
        if (!await this.streams.yieldProbes(limit - position, signal, native)) throw busy()
        // The laptop may have become busy while we waited for the catalog.
        const current = Math.min(maxStreams, await loadLimit())
        signal.throwIfAborted()
        if (!Number.isInteger(current) || position + waiting() > current) throw busy()
      }
    }
    return this.options.launch(preset)
  }

  constructor(private readonly options: DaemonClientOptions) {
    this.rpc = createRpcDispatch({
      refreshTelemetry: () => this.sample(true),
      connected: async preset => this.turns?.connected(preset) ?? false,
      desktopSettings: async params => this.desktopEnabled && this.online && this.turns
        ? this.turns.syncDesktop(params) : { state: "unavailable" },
      codexSteer: async params => {
        const input = codexSteer.safeParse(params).data
        const unavailable = { state: "unavailable" } as const
        if (!input || !this.online || !this.turns) return unavailable
        if (input.preset) return this.desktopLive.includes(input.preset) ? this.turns.nativeLive.steer(input) : unavailable
        return this.liveEnabled && this.settingsEnabled ? this.turns.codexLive.steer(input) : unavailable
      },
      codexSettings: async params => this.settingsEnabled && this.online && this.turns
        ? this.turns.syncSettings(params) : { state: "unavailable" },
      pairingIdentity: options.authorization, posix: (options.platform ?? process.platform) !== "win32", runner: options.runner, log: options.log })
    this.streams = new StreamManager({
      launch: this.launch,
      daemonHome: options.turns?.home,
      sink: {
        spawned: (streamId, pid, modelProvider) => this.send({ t: "stream.spawned", streamId, pid, modelProvider: this.checkModels ? modelProvider : undefined }),
        stdout: (streamId, data) => this.send({ t: "stream.stdout", streamId, data }),
        stderr: (streamId, bytes) => this.send({ t: "stream.stderr", streamId, bytes }),
        exit: (streamId, code, signal) => this.send({ t: "stream.exit", streamId, code, signal }),
        failed: (streamId, code, message) => this.send({ t: "stream.failed", streamId, error: message === undefined ? { code } : { code, message } }),
      },
      log: options.log,
      // Count queued streams separately from running processes. dispatch caps
      // task reservations; launch enforces the physical limit before spawning.
      maxStreams: options.loadLimit ? DAEMON_MAX_STREAMS : options.maxStreams ?? DAEMON_MAX_STREAMS,
      ...(options.isDirectory === undefined ? {} : { isDirectory: options.isDirectory }),
    })
  }

  /** 是否已经完成 hello/welcome 握手（测试与 status 用）。 */
  get isOnline(): boolean {
    return this.online
  }

  /** 常驻循环：一直重连，直到 stop() 或遇到不可重连的关闭码。 */
  async run(): Promise<StopReason> {
    // Only inspect abandoned tasks once runDaemonCore has acquired the single-instance lock.
    const options = this.options
    if (options.turns) await TurnRunner.awaitJournal(options.turns.home,options.turns.nodeId,()=>this.stopped)
    if (this.stopped) return this.stopReason ?? "stopped"
    if (options.turns) this.turns = new TurnRunner({
      ...options.turns, log:options.log,
      available: signal => this.turnAvailable(signal),
      launch: (preset, request) => preset === "codeagent" ? this.launch(preset, request) : options.launch(preset),
      pairingGeneration: () => this.generation,
      turnControl: () => this.turnControl,
      serverNow: () => Date.now() - this.clockOffset,
      desktopOnline: () => this.online && this.desktopEnabled,
      desktopChanged: scope => {
        if (this.online && this.desktopEnabled && this.socket && this.socket.bufferedAmount < DAEMON_MAX_FRAME_BYTES)
          this.send({ t: "desktop.changed", scope })
      },
      watching: () => this.online && this.settingsEnabled,
      changed: scope => {
        if (this.online && this.settingsEnabled && this.socket && this.socket.bufferedAmount < DAEMON_MAX_FRAME_BYTES)
          this.send({ t: "codex.changed", scope })
      },
      capacity: () => (options.maxStreams ?? DAEMON_MAX_STREAMS) -
        (options.loadLimit ? this.streams.tasks - this.streams.unmarkedCodex : this.streams.size),
      send: state => {
        this.scheduleSample()
        if (!this.online || !this.negotiated || !this.socket ||
            this.socket.bufferedAmount >= DAEMON_MAX_FRAME_BYTES + (state.stop ? 16384 : 0)) return
        if (state.generation !== undefined) {
          if (!this.turnControl || state.generation !== this.channel?.generation || state.recovery && !this.turnRecovery) return
          this.send({ ...state, turnSession: this.channel.session })
        } else this.send(state)
      },
    })
    while (!this.stopped) {
      const result = await this.attempt()
      if (result !== "retry") {
        this.rpc.close()
        this.turns?.close(result !== "replaced")
        this.stopped = true
        return result
      }
      if (this.stopped) return this.stopReason ?? "stopped"
      // Keep the old process off the network while its successor owns the lock.
      if (this.update?.replacing) await this.awaitReplacement(this.update)
      else if (this.canPull && Date.now() >= this.nextHttpCheck) await this.offlineUpdate()
      if (this.stopped) return this.stopReason ?? "stopped"
      const delay = nextReconnectDelay(this.attempts, this.options.reconnect)
      this.attempts += 1
      this.options.log.warn("client", `连接断开，${delay}ms 后重连（第 ${this.attempts} 次）`)
      await this.sleep(delay)
    }
    return this.stopReason ?? "stopped"
  }

  stop(reason: StopReason = "stopped"): void {
    if (this.stopped) return
    this.stopped = true
    this.stopReason = reason
    this.online = false
    this.clearTimers()
    this.pull?.abort()
    this.update?.dispose()
    this.rpc.close()
    this.turns?.close(reason !== "replaced")
    this.streams.closeAll(`本地停止 reason=${reason}`)
    this.settle?.(reason)
    this.settle = null
    if (this.sleepResolve !== null) {
      this.sleepResolve()
      this.sleepResolve = null
    }
    this.closeSocket()
  }

  private sleep(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve()
    return new Promise((resolve) => {
      this.sleepResolve = resolve
      this.sleepTimer = setTimeout(() => {
        this.sleepTimer = null
        this.sleepResolve = null
        resolve()
      }, ms)
    })
  }

  /** 一次完整连接（探测 → 握手 → 收发）直到连接结束。 */
  private async attempt(): Promise<"retry" | StopReason> {
    // 指纹直连模式的信任锚是本次连接前刚探测到的证书：平台用同一把密钥续期后，之前抓到的 PEM 已经过期。
    let pinnedCertPem = ""
    const publicTls = this.options.pin === PUBLIC_TLS
    if (this.options.endpoint.secure && !publicTls) {
      try {
        pinnedCertPem = await probePinnedCertificate(this.options.endpoint, this.options.pin, this.options.probeTimeoutMs)
      } catch (error) {
        const code = error instanceof TransportError ? error.code : "tls_probe_failed"
        const message = error instanceof Error ? error.message : String(error)
        if (code === "certificate_mismatch" || code === "pin_invalid" || code === "server_url_invalid" || code === "server_scheme_insecure") {
          this.failure = message
          this.options.log.error("client", `连接被拒绝：${message}`)
          return "fatal"
        }
        this.options.log.warn("client", `连接平台失败：${message}`)
        return "retry"
      }
    }
    if (this.stopped) return this.stopReason ?? "stopped"

    const connect = (poll: boolean) => new Promise<"retry" | StopReason | "poll">((resolve) => {
      let settled = false
      const settle = (reason: "retry" | StopReason): void => {
        if (settled) return
        settled = true
        this.settle = null
        resolve(reason)
      }
      this.settle = settle
      let socket: WebSocket | PollClient
      let opened = false
      let fallback = false
      try {
        const options = {
          headers: { Authorization: this.options.authorization, "X-Smbot-OS": platformOsName(this.options.platform) },
          publicTls, pinnedCertPem,
        }
        socket = poll ? new PollClient(this.options.endpoint, options) : openSocket(this.options.endpoint, options)
      } catch (error) {
        this.options.log.warn("client", `无法建立连接：${error instanceof Error ? error.message : String(error)}`)
        settle("retry")
        return
      }
      this.socket = socket
      socket.on("open", () => {
        opened = true
        this.lastActivityAt = Date.now()
        this.options.log.info("client", poll ? "正在通过 HTTP 长轮询接入" : `已连接 ${this.options.endpoint.wsUrl}`)
        const rolledBack = this.update?.pendingRollback() ?? null
        this.send({
          ...(this.turns ? { isolatedZcodeProbe: true } : {}),
          ...(this.turns ? { sessionOwnership: true, sessionSync: true } : {}),
          ...(this.turns?.desktopAvailable ? { desktopSettings: true, desktopLive: this.turns.desktopPresets() } : {}),
          ...(this.turns && employeeDesktopMode("codex") !== "off" ? { codexSettings: true, personalSettings: true, codexLive:true, codexAutoSync:true } : {}),
          ...(this.posixUpdate ? { posixUpdate: true } : {}),
          t: "hello", modelChanges: true,
          ...(this.turns ? {
            turns: true, telemetry: true, ...(this.options.resources ? {healthV1:true} : {}), controlV1: true, controlV2: true, computersV1: true, turnControl: true, turnRecovery: true,
            ownerTurns: true, employeeTurns: true, employeeChecks: true, activityTurns: true, commandMonitoring: true,
            sessionGuards: true, sessionControls: true, isolatedSelection: true,
          } : {}),
          ...(this.options.loadLimit ? { taskPriority: true } : {}),
          ...(this.options.maxStreams ? { maxStreams: this.options.maxStreams } : {}),
          protocol: DAEMON_PROTOCOL_VERSION,
          daemonVersion: this.options.version,
          os: { name: platformOsName(this.options.platform), release: os.release(), arch: process.arch },
          computerName: this.options.computerName,
          // 上一次升级的新版本连上后又退出、已经回滚：告诉平台把记成的成功改为失败。
          ...(rolledBack === null ? {} : { rolledBack }),
        })
        this.startHeartbeat()
      })
      socket.on("message", (data: WebSocket.RawData) => {
        this.lastActivityAt = Date.now()
        this.onMessage(data)
      })
      socket.on("pong", () => {
        this.lastActivityAt = Date.now()
      })
      socket.on("ping", () => {
        this.lastActivityAt = Date.now()
      })
      socket.on("error", (error: NodeJS.ErrnoException) => {
        // Never switch after a 101 or retry authentication, redirects, protocol
        // or certificate errors. A failed HTTP channel rejoins via WSS first.
        fallback = !poll && !opened && (
          /^(?:Unexpected server response: (?:200|400|404|405|426|50[0-4])|Opening handshake has timed out|socket hang up)$/.test(error.message) ||
          ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND"].includes(error.code ?? ""))
        this.options.log.warn("client", "连接错误：" + (error.code ?? "handshake"))
      })
      socket.on("close", (code: number, reason: Buffer) => {
        this.online = false
        this.pull?.abort()
        this.turns?.disconnected()
        this.clearTimers()
        this.streams.closeAll(`连接关闭 code=${code}`)
        if (this.socket === socket) this.socket = null
        if (this.stopped) {
          settle(this.stopReason ?? "stopped")
          return
        }
        if (fallback && !opened && code === 1006) {
          settled = true
          this.settle = null
          resolve("poll")
          return
        }
        this.options.log.info("client", `连接关闭 code=${code}`)
        if (code === DAEMON_CLOSE.UNAUTHORIZED || code === DAEMON_CLOSE.PROTOCOL_MISMATCH) {
          this.failure = code === DAEMON_CLOSE.UNAUTHORIZED
            ? "平台拒绝了本机的节点令牌（可能已被移除或重新配对），请重新执行 install"
            : `协议版本不兼容（Daemon ${this.options.version}），请升级 Daemon`
          this.stopReason = code === DAEMON_CLOSE.UNAUTHORIZED ? "unauthorized" : "protocol_mismatch"
          settle(this.stopReason)
          return
        }
        if (code === DAEMON_CLOSE.REPLACED) {
          // 升级交接：新进程已经接管连接。不是本进程发起的升级就直接退出；是的话留观健康窗口，
          // 期间不能 settle——run() 一返回进程就会退出，窗口内的回滚和备份清理都来不及做。
          const replaced = this.update?.handleReplaced() ?? null
          if (replaced === null) {
            this.options.log.info("client", "本机已有新连接接管（REPLACED），退出")
            this.stopReason = "replaced"
            settle("replaced")
            return
          }
          void replaced.then((retired) => {
            if (retired || this.stopped) return
            // 新进程没活过健康窗口：文件已经恢复，回到重连循环继续用旧版本服务。
            this.options.log.warn("client", "新版本没有正常运行，已回滚；重新连接平台")
            settle("retry")
          })
          return
        }
        settle("retry")
      })
    })
    const result = await connect(false)
    if (result !== "poll" || this.stopped) return result === "poll" ? "retry" : result
    const next = await connect(true)
    return next === "poll" ? "retry" : next
  }

  private closeSocket(): void {
    const socket = this.socket
    this.socket = null
    if (socket === null) return
    try {
      socket.removeAllListeners()
      // 连接还没建立时 terminate 会 emit('error')：没有监听器就是未捕获异常，先挂一个空实现。
      socket.on("error", () => {})
      socket.terminate()
    } catch {
      // 已经关闭。
    }
  }

  /** 处理帧失败时断开当前连接：`close` 事件会结束残留流并按既有退避重连。 */
  private dropConnection(): void {
    const socket = this.socket
    if (socket === null) return
    try {
      socket.terminate()
    } catch {
      // 已经关闭。
    }
  }

  private send(frame: DaemonFrame): void { this.trySend(frame) }

  private trySend(frame: DaemonFrame): boolean {
    const socket = this.socket
    if (socket === null || socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(JSON.stringify(frame))
      return socket.readyState === WebSocket.OPEN
    } catch {
      this.options.log.warn("client", "发送失败")
      return false
    }
  }

  private onMessage(raw: WebSocket.RawData): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw.toString())
    } catch {
      // 无法解析的帧只记日志：断开重连也拿不到正确数据，但也不能让对端一句话把进程打挂。
      this.options.log.warn("client", "收到无法解析的帧，已忽略")
      return
    }
    if (!isRecord(parsed)) {
      this.options.log.warn("client", "收到缺少 t 的帧，已忽略")
      return
    }
    const frame = parsed
    const type = frame.t
    if (typeof type !== "string") {
      this.options.log.warn("client", "收到缺少 t 的帧，已忽略")
      return
    }
    try {
      this.dispatch(frame, type)
    } catch (error) {
      // 未预期异常不能把常驻进程带走：记日志后断开当前连接，交给既有的断线清理与重连路径。
      this.options.log.error("client", `处理帧出错 t=${type.slice(0, 40)}：${error instanceof Error ? error.message : String(error)}`)
      this.dropConnection()
    }
  }

  private dispatch(frame: Record<string, unknown>, type: string): void {
    if (!this.online && type !== "paired" && type !== "welcome") return this.dropConnection()
    if (this.online && (type === "welcome" || type === "paired")) return this.dropConnection()
    if (type === "rpc.query") {
      const channel = this.channel
      if (!channel?.generation || !this.turns || frame.session !== channel.session || frame.generation !== channel.generation ||
          !Array.isArray(frame.ids) || frame.ids.length > SYNC_LIMIT) return
      const query = queryReceipts.safeParse(frame)
      if (!query.success) return
      const { session, generation, queryId, ids } = query.data
      try {
        const results = this.turns.receipts.read(ids, generation, channel.now())
        this.send({ t: "rpc.status", session, generation, queryId, results })
      } catch { this.dropConnection() }
      return
    }
    if (type === "session.check") {
      const check = sessionCheck.safeParse(frame)
      const socket = this.socket
      if (check.success && this.controlEnabled && this.turns && socket) {
        const { id, scope } = check.data
        if ((check.data.detail || check.data.mirror) && !this.sessionSync || check.data.mirror && !check.data.detail) return
        const supported = check.data.preset === "codex" ? this.liveEnabled : this.desktopLive.includes(check.data.preset)
        if (check.data.align && (!supported || !check.data.detail || check.data.mirror)) return
        if (check.data.live && (!supported || !check.data.mirror)) return
        const detail: Pick<SessionState, "pair" | "reason" | "live" | "settled" | "aligned"> = {}
        void this.turns.inspectSession(check.data, detail).then(state => {
          if (state && this.online && this.socket === socket && socket.bufferedAmount < DAEMON_MAX_FRAME_BYTES)
            this.send({ t: "session.state", id, scope, state, ...(check.data.detail ? detail : {}) })
        }).catch(() => {})
      }
      return
    }
    if (type.startsWith("turn.")) {
      if (this.online && this.negotiated) {
        if (frame.generation !== undefined && (!this.turnControl || !this.channel ||
            frame.generation !== this.channel.generation || frame.turnSession !== this.channel.session)) return
        if (this.turnControl && type === "turn.start" && frame.employee && frame.generation === undefined) return
        if (type === "turn.start" && (frame.recoverable || frame.resumeSeq) && !this.turnRecovery) return
        const parsed = turnCommand.safeParse(frame)
        if (parsed.success) {
          if (parsed.data.t === "turn.start") parsed.data.deadline += this.clockOffset
          this.turns?.handle(parsed.data)
        }
      }
      return
    }
    switch (type) {
      case "paired":
        void this.onPaired(frame)
        return
      case "welcome":
        this.onWelcome(frame)
        return
      case "rpc":
        void this.onRpc(frame)
        return
      case "stream.open": {
        const used = this.options.loadLimit && frame.probe !== true ? this.streams.tasks : this.streams.size
        if (used + (this.turns?.size ?? 0) >= (this.options.maxStreams ?? DAEMON_MAX_STREAMS)) {
          this.send({t:"stream.failed",streamId:String(frame.streamId),error:{code:"too_many_streams"}})
          return
        }
        this.streams.open({ streamId: String(frame.streamId ?? ""), preset: String(frame.preset ?? ""), cwd: String(frame.cwd ?? ""), probe: frame.probe === true })
        return
      }
      case "stream.stdin":
        this.streams.write(String(frame.streamId ?? ""), typeof frame.data === "string" ? frame.data : "")
        return
      case "stream.stdin.end":
        this.streams.endInput(String(frame.streamId ?? ""))
        return
      case "stream.kill":
        this.streams.kill(String(frame.streamId ?? ""), frame.force === true)
        return
      case "update.offer":
        if ((this.options.platform ?? process.platform) !== "win32" && !this.posixUpdate) return this.send({ t: "update.decline", version: String(frame.version), reason: "unsupported" })
        this.onUpdateOffer(frame)
        return
      case "update.pull":
        if (typeof frame.transferId === "string" && this.update && this.canPull)
          void this.pullPackage(this.update, frame.transferId)
        return
      case "update.chunk":
        this.update?.handleChunk(String(frame.transferId ?? ""), Number(frame.seq), typeof frame.data === "string" ? frame.data : "")
        return
      case "update.done":
        void this.update?.handleDone(String(frame.transferId ?? ""))
        return
      case "update.abort":
        this.pull?.abort()
        this.update?.handleAbort(String(frame.transferId ?? ""))
        return
      default:
        // 未知类型向前兼容：新平台可能加帧类型，旧 Daemon 忽略即可。
        this.options.log.info("client", `忽略未知帧类型 t=${type.slice(0, 40)}`)
    }
  }

  private async onPaired(frame: Record<string, unknown>): Promise<void> {
    const { nodeId, token, generation, protocol } = frame
    if (typeof nodeId !== "string" || typeof token !== "string" || typeof generation !== "number" || typeof protocol !== "number") {
      this.options.log.error("client", "paired 帧字段无效，已断开")
      this.stop("fatal")
      this.failure = "平台返回的配对结果无效"
      return
    }
    if (protocol !== DAEMON_PROTOCOL_VERSION) {
      this.failure = `协议版本不兼容（平台 ${protocol}，Daemon ${DAEMON_PROTOCOL_VERSION}），请升级 Daemon`
      this.options.log.error("client", this.failure)
      this.stop("protocol_mismatch")
      return
    }
    try {
      this.options.onPaired?.({ nodeId, token, generation, protocol })
    } catch (error) {
      this.failure = `配对结果无法保存：${error instanceof Error ? error.message : String(error)}`
      this.options.log.error("client", this.failure)
      this.stop("fatal")
    }
  }

  private onWelcome(frame: Record<string, unknown>): void {
    const { protocol, nodeId, generation, serverTime, updateKey } = frame
    if (typeof protocol !== "number" || typeof updateKey !== "string" || typeof nodeId !== "string"
      || typeof generation !== "number" || typeof serverTime !== "number") {
      this.options.log.error("client", "welcome 帧字段无效，已断开")
      this.failure = "平台返回的 welcome 帧无效"
      this.stop("fatal")
      return
    }
    if (protocol !== DAEMON_PROTOCOL_VERSION) {
      this.failure = `协议版本不兼容（平台 ${protocol}，Daemon ${DAEMON_PROTOCOL_VERSION}），请升级 Daemon`
      this.options.log.error("client", this.failure)
      this.stop("protocol_mismatch")
      return
    }
    if (this.options.turns && this.options.turns.nodeId !== nodeId) return this.stop("unauthorized")
    this.checkModels = frame.modelChanges === true ? observeModelChanges() : undefined
    this.controlEnabled = frame.turns === true && frame.sessionOwnership === true
    this.sessionSync = this.controlEnabled && frame.sessionSync === true
    this.liveEnabled = this.sessionSync && frame.codexLive === true
    this.desktopEnabled = frame.turns === true && frame.desktopSettings === true
    this.desktopLive = this.sessionSync && this.desktopEnabled && Array.isArray(frame.desktopLive)
      ? this.turns?.desktopPresets().filter(p=>Array.isArray(frame.desktopLive) && frame.desktopLive.includes(p)) ?? [] : []
    this.settingsEnabled = employeeDesktopMode("codex") !== "off" &&
      frame.turns === true && frame.codexSettings === true
    this.generation = generation
    this.clockOffset = Date.now() - serverTime
    this.channel = undefined
    if (frame.controlV2 !== undefined && (frame.controlV2 !== true || !frame.controlV1 ||
        !Number.isSafeInteger(generation) || generation < 1)) return this.dropConnection()
    if (frame.controlV1 !== undefined) {
      const key = sessionKey.safeParse(frame.controlV1)
      if (!key.success || frame.telemetry !== true || !this.turns || frame.turns !== true ||
          !Number.isSafeInteger(serverTime) || serverTime < 0) return this.dropConnection()
      this.channel = new CommandChannel(key.data, serverTime, frame.controlV2 === true ? generation : undefined)
    }
    if (this.connectedOnce) this.counters.reconnects++
    this.turnControl = frame.turnControl === true && !!this.channel?.generation
    this.turnRecovery = this.turnControl && frame.turnRecovery === true
    this.connectedOnce = true
    this.negotiated = frame.turns === true
    this.online = true
    this.healthEnabled = frame.healthV1 === true && frame.controlV2 === true
    this.telemetry = frame.telemetry === true
    if (this.turnControl) this.turns?.paired(generation)
    this.reportLoad()
    if (this.negotiated) this.turns?.replay()
    this.attempts = 0
    this.nextHttpCheck = 0
    this.manager().setUpdateKey(updateKey)
    // 平台已经收到这条连接的 hello：回滚告知送达，不必再随之后的连接重发。
    this.manager().acknowledgeRollback()
    this.options.log.info("client", `握手完成 nodeId=${nodeId} generation=${generation} 平台时间=${serverTime}`)
    this.options.onWelcome?.({ protocol, nodeId, generation, serverTime, updateKey })
    if (this.options.singleShot === true) {
      // 配对完成：不再进入常驻循环，交回给 CLI 启动后台进程。
      this.stopped = true
      this.stopReason = "stopped"
      this.clearTimers()
      this.settle?.("stopped")
      this.settle = null
      this.closeSocket()
    }
  }

  private manager(): UpdateManager {
    if (this.update === null) {
      const update = this.options.createUpdateManager === undefined
        ? new UpdateManager({
          posix: this.posixUpdate,
          exeDir: this.posixUpdate ? this.options.turns!.home : defaultExeDir(),
          currentVersion: this.options.version,
          log: this.options.log,
          send: (out) => this.send(out),
          hasActiveStreams: () => this.streams.size > 0 || !!this.turns?.running || !!this.pendingRpc.size,
          spawnReplacement: this.posixUpdate ? replaceWorker : (version, exeDir) => defaultSpawnReplacement(exeDir, version),
          ...(this.options.beforeSpawn === undefined ? {} : { beforeSpawn: this.options.beforeSpawn }),
          ...(this.options.afterRollback === undefined ? {} : { afterRollback: this.options.afterRollback }),
          onRetire: () => this.stop("replaced"),
        })
        : this.options.createUpdateManager(
          (out) => this.send(out),
          () => this.streams.size > 0 || !!this.turns?.running || !!this.pendingRpc.size,
          () => this.stop("replaced"),
        )
      this.update = update
    }
    return this.update
  }

  private get canPull() {
    return (
      !!this.options.replacementReady &&
      !!this.options.turns &&
      !this.options.singleShot &&
      ((this.options.platform ?? process.platform) === "win32" || this.posixUpdate)
    )
  }

  private async pullPackage(update: UpdateManager, id: string) {
    if (this.pull && !this.pull.signal.aborted) return
    const controller = (this.pull = new AbortController())
    try {
      const size = update.downloadSize(id)
      if (!size) throw Error("invalid_offer")
      this.options.log.info("update", "WebSocket 传输较慢，正在通过 HTTPS 下载升级包")
      const http = await HttpUpdate.connect(this.options, platformOsName(this.options.platform))
      let last = 0
      const body = await http.download(id, size, controller.signal, (received) => {
        if (Date.now() - last < 500 && received < size) return
        last = Date.now()
        this.send({ t: "update.progress", transferId: id, received })
      })
      controller.signal.throwIfAborted()
      if (!update.supplyDownload(id, body)) throw Error("verification_failed")
      this.send({ t: "update.ready", transferId: id })
    } catch {
      if (!controller.signal.aborted) {
        this.options.log.warn("update", "HTTPS 下载未完成，继续通过 WebSocket 传输")
        this.send({ t: "update.resume", transferId: id })
      }
    } finally {
      if (this.pull === controller) this.pull = null
    }
  }

  // A healthy replacement must own our authenticated control socket AND
  // have reached the paired server over WSS or HTTPS. Keep the normal
  // rollback deadline and 30-second child liveness test for both paths.
  private async awaitReplacement(update: UpdateManager) {
    while (!this.stopped && update.replacing) {
      const version = update.replacing
      const ready = await this.options.replacementReady?.(version).catch(() => false)
      if (ready && !this.stopped && update.replacing === version) return await update.handleReplaced()
      await this.sleep(1000)
    }
    return false
  }

  private async offlineUpdate() {
    if (this.streams.size || this.turns?.running || this.pendingRpc.size) return
    this.nextHttpCheck = Date.now() + 60_000
    const controller = (this.pull = new AbortController())
    const { signal } = controller
    const update = this.manager()
    let id: string | undefined
    let http: HttpUpdate | undefined
    try {
      http = await HttpUpdate.connect(this.options, platformOsName(this.options.platform))
      const manifest = await http.control("check", signal)
      if (manifest.nodeId !== this.options.turns?.nodeId) return
      this.httpConfirmed = true
      update.scheduleResidueCleanup()
      if (
        !isRecord(manifest.offer) ||
        typeof manifest.updateKey !== "string" ||
        typeof manifest.transferId !== "string"
      )
        return
      const offer = readOffer(manifest.offer)
      id = manifest.transferId
      update.setUpdateKey(manifest.updateKey)
      if (update.handleOffer(offer).t !== "accept") return
      const size = update.downloadSize(id)
      if (!size) throw Error("invalid_offer")
      this.options.log.info("update", "WebSocket 不可用，正在通过 HTTPS 下载升级包")
      let last = 0,
        report: Promise<void> | undefined
      const channel = http,
        transfer = id
      const body = await http.download(id, size, signal, (received) => {
        if (report || Date.now() - last < 2000) return
        last = Date.now()
        report = channel
          .control("progress", signal, transfer, received)
          .then(
            () => {},
            () => {},
          )
          .finally(() => {
            report = undefined
          })
      })
      await report
      if (!update.supplyDownload(id, body)) throw Error("verification_failed")
      // Re-authorize after downloading. Revocation, changed package, disabled
      // auto-upgrade or an existing live connection must veto installation.
      const permit = await http.control("install", signal, id, size)
      if (permit.nodeId !== this.options.turns?.nodeId) throw Error("stale")
      signal.throwIfAborted()
      await update.handleDone(id)
      if (!(await this.awaitReplacement(update))) throw Error("replacement_failed")
      await http.control("complete", AbortSignal.timeout(10_000), id, size, offer.version)
    } catch {
      if (http && id && !this.stopped) {
        await http.control("failed", signal, id).catch(() => {})
      }
      if (!this.stopped) this.options.log.warn("update", "HTTPS 升级未完成，稍后重试")
    } finally {
      if (id) update.handleAbort(id)
      this.pull = null
    }
  }

  private onUpdateOffer(frame: Record<string, unknown>): void {
    const update = this.update
    if (update === null) return
    const decision = update.handleOffer(readOffer(frame))
    if (decision.t === "accept")
      this.send({ t: "update.accept", version: String(frame.version), ...(this.canPull ? { http: true } : {}) })
    else this.send({ t: "update.decline", version: String(frame.version), reason: decision.reason })
  }

  private async onRpc(frame: Record<string, unknown>): Promise<void> {
    const { id, method } = frame
    if (typeof id !== "string" || !id || id.length > 200) return
    const channel = this.channel
    const request = channel?.admit(id, frame.command)
    if (request === "resync") return this.dropConnection()
    if (channel ? !request : frame.command !== undefined) return
    const receipt = request?.receipt
    const socket = this.socket
    const respond = (out: DaemonRpcResultFrame) => {
      if (this.online && socket === this.socket) this.send({ ...out, receipt })
    }
    const refuse = (code: DaemonRpcErrorCode, message: string) => {
      this.counters.rejected++
      respond({ t: "rpc.result", id, ok: false, error: { code, message } })
    }
    if (request?.expired) return refuse(DAEMON_RPC_ERROR.TIMEOUT, "指令已过期")
    if (!this.rpc.has(method) || (method === "computer" && !channel?.generation) || (method === "refreshTelemetry" && !channel))
      return refuse(DAEMON_RPC_ERROR.NOT_SUPPORTED, "不支持的方法")
    if (this.pendingRpc.has(id) || this.recentRpc.has(id))
      return refuse(DAEMON_RPC_ERROR.FAILED, "重复的请求 id")
    const lane = commandLane(method, frame.params)
    const generation = channel?.generation
    if (!canDispatch(lane, this.pendingRpc.values(), generation !== undefined))
      return refuse(DAEMON_RPC_ERROR.HOST_BUSY, "电脑正忙，请稍后重试")
    let recorded = true
    const settle = (state: Exclude<Outcome, "running">) => {
      if (generation === undefined) return
      try { recorded = this.turns?.receipts.finish(id, generation, state) === true }
      catch { recorded = false }
      if (!recorded) {
        this.options.log.warn("client", "指令终态未能持久化，请核对本机结果")
        if (socket === this.socket) this.dropConnection()
      }
    }
    if (request && channel) {
      if (!socket || socket.bufferedAmount >= DAEMON_MAX_FRAME_BYTES) return this.dropConnection()
      try {
        if (!this.turns?.receipts.claim(id, generation, request.now)) return refuse(DAEMON_RPC_ERROR.NOT_ALLOWED, "无法登记指令")
      } catch {
        return refuse(DAEMON_RPC_ERROR.FAILED, "无法登记指令")
      }
      if (request.expiresAt <= channel.now()) {
        settle("expired")
        return refuse(DAEMON_RPC_ERROR.TIMEOUT, "指令已过期")
      }
      if (!this.trySend({ t: "rpc.accepted", id, receipt: request.receipt })) {
        settle("rejected")
        return this.dropConnection()
      }
    }
    this.pendingRpc.set(id, lane)
    this.scheduleSample()
    try {
      const result = await this.rpc.run(method, frame.params, outcome => {
        settle(outcome)
        this.pendingRpc.delete(id)
        this.recentRpc.add(id)
        if (this.recentRpc.size > 512) this.recentRpc.delete(this.recentRpc.values().next().value!)
        this.scheduleSample()
      })
      if (!recorded) return
      this.counters.completed++
      respond({ t: "rpc.result", id, ok: true, result })
    } catch (error) {
      if (!recorded) return
      this.counters.failed++
      const code = error instanceof RpcError ? error.code : DAEMON_RPC_ERROR.FAILED
      const message = error instanceof RpcError ? error.message : "目标电脑操作失败"
      this.options.log.warn("client", `rpc 失败 code=${code}`)
      respond({ t: "rpc.result", id, ok: false, error: { code, message } })
    }
  }

  private sample(manual = false) {
    if (!this.turns || !this.channel) throw new RpcError(DAEMON_RPC_ERROR.NOT_SUPPORTED, "未协商遥测")
    const resources = this.healthEnabled && this.options.resources?.()
    return this.channel.sample({
      ...(resources ? {health:this.turns.health(resources)} : {}),
      running: this.turns.executing, queued: this.turns.queued,
      streams: this.streams.size, maxStreams: this.options.maxStreams ?? DAEMON_MAX_STREAMS,
      // Exclude the instantaneous sample request itself.
      rpcBusy: this.pendingRpc.size > (manual ? 1 : 0),
    }, this.counters)
  }

  private scheduleSample() {
    if (!this.channel || !this.online || this.sampleTimer) return
    this.sampleTimer = setTimeout(() => {
      this.sampleTimer = undefined
      this.reportLoad()
    }, 1000)
    this.sampleTimer.unref()
  }

  private reportLoad() {
    if (!this.online || !this.telemetry || !this.turns || !this.socket) return
    if (this.socket.bufferedAmount >= DAEMON_MAX_FRAME_BYTES) {
      this.counters.suppressed++
      return
    }
    this.send(this.channel ? this.sample()
      : { t: "turn.load", running: this.turns.executing, queued: this.turns.queued })
  }

  private startHeartbeat(): void {
    this.clearHeartbeat()
    const interval = this.options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    const timeout = this.options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
    this.pingTimer = setInterval(() => {
      const socket = this.socket
      if (socket === null || socket.readyState !== WebSocket.OPEN) return
      try {
        socket.ping()
        this.reportLoad()
        if (this.online && this.checkModels && socket.bufferedAmount < DAEMON_MAX_FRAME_BYTES) {
          for (const preset of this.checkModels()) this.send({ t: "models.changed", preset })
        }
      } catch {
        // 发送失败由 close 事件体现。
      }
    }, interval)
    this.heartbeatTimer = setInterval(() => {
      if (Date.now() - this.lastActivityAt <= timeout) return
      this.options.log.warn("client", `${Math.round(timeout / 1000)}s 内没有收到任何心跳或帧，判定断线并重连`)
      // 直接 terminate：半开连接上 close 不会自己到来。
      const socket = this.socket
      if (socket === null) return
      try {
        socket.terminate()
      } catch {
        // 已经关闭。
      }
    }, Math.min(HEARTBEAT_CHECK_INTERVAL_MS, Math.max(1, Math.floor(timeout / 4))))
  }

  private clearHeartbeat(): void {
    this.checkModels = undefined
    if (this.pingTimer !== null) clearInterval(this.pingTimer)
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer)
    this.pingTimer = null
    this.heartbeatTimer = null
  }

  private clearTimers(): void {
    this.clearHeartbeat()
    clearTimeout(this.sampleTimer)
    this.sampleTimer = undefined
    if (this.sleepTimer !== null) clearTimeout(this.sleepTimer)
    this.sleepTimer = null
  }
}

/** 升级包与 GUI 副本所在目录。SEA 里没有 `__filename`，只能用 `process.execPath`。 */
function defaultExeDir(): string {
  return path.dirname(process.execPath)
}

function defaultSpawnReplacement(exeDir: string, version: string): ChildProcess | null {
  const file = path.join(exeDir, "smbot-daemon-run.exe")
  try {
    const child = spawn(file, ["run"], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      shell: false,
      // 接管标记：旧进程（尤其没有先让出控制管道的旧版本）可能还占着管道，新进程要重试。
      env: { ...process.env, [DAEMON_TAKEOVER_ENV]: "1" },
    })
    child.unref()
    return child
  } catch {
    // 新版本起不来时由 UpdateManager 回滚。
    return null
  }
}

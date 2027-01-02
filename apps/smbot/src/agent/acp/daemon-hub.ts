import { CommandJournal } from "./command-journal.js"
import { canDispatch, commandLane, reportReceipts, type Lane } from "./command-protocol.js"
import {
  CLOCK_TOLERANCE_MS, MAX_COMMAND_MS, SAMPLE_TTL_MS, DeviceSession, proof,
  type Command, type DeviceOverview,
} from "./daemon-telemetry.js"
import { sessionState, type SessionCheck, type SessionState, turnState, type TurnCommand, type TurnState } from "./turn-protocol.js"
/**
 * Daemon 接入层：平台一侧的 WebSocket 和长轮询会话。
 *
 * - 独立监听与 HTTPS 代理共用接入层。握手与每次轮询均从请求头鉴权。
 * - 一个节点同一时刻只保留一条连接：新连接完成握手后旧连接以 REPLACED 关闭，旧连接上的流全部结束。
 * - 每个流对应一个 agent 进程：ACP 帧按行原样交给 AcpTransportSink，这里不解析、不改写。
 * - 入站帧逐字段校验，不信任对端；无法解析的帧直接断开。
 * - 日志只记节点、帧类型与字节数，不记令牌、配对码与帧内容。
 */
import { randomUUID } from "node:crypto"
import { PollSession } from "./daemon-poll.js"
import type { IncomingMessage, Server, ServerResponse } from "node:http"
import type { Duplex } from "node:stream"
import { WebSocket, WebSocketServer, type RawData } from "ws"
import { log } from "../../logger.js"
import {
  DAEMON_CLOSE, DAEMON_MAX_FRAME_BYTES, DAEMON_MAX_STREAMS, DAEMON_PAIRING_CODE_RE, DAEMON_PROTOCOL_VERSION,
  DAEMON_RPC_ERROR, DAEMON_STREAM_ERROR, DAEMON_WS_PATH, daemonUpdatePayload, newerRelease,
  type DaemonHelloFrame, type DaemonOsName, type DaemonRpcMethod, type DaemonRpcParams, type DaemonRpcResults, type PlatformFrame,
} from "./daemon-protocol.js"
import type { AcpNodeRecord, DaemonSigning } from "./nodes.js"
import type { AcpTransport, AcpTransportSink } from "./stdio.js"

const HELLO_TIMEOUT_MS = 30_000
const PING_INTERVAL_MS = 20_000
const PING_TIMEOUT_MS = 60_000
const AUTH_FAILURE_LIMIT = 10
const AUTH_FAILURE_WINDOW_MS = 60_000
/** 失败来源表的上限：IPv6 来源可以轮换地址，表必须有界。 */
const AUTH_FAILURE_MAX_SOURCES = 1_024
const UPDATE_CHUNK_BYTES = 256 * 1024
const UPDATE_ACCEPT_TIMEOUT_MS = 30_000
const UPDATE_APPLY_TIMEOUT_MS = 15 * 60_000
/**
 * 升级完成确认超时：Daemon 回 update.applied 只表示文件已替换并拉起新进程，还要等新进程连上来报告版本。
 * 比 Daemon 侧 120 秒的回滚窗口略长，留出重连退避的余量。
 */
const UPDATE_CONFIRM_TIMEOUT_MS = 150_000
/** 已超时的 RPC id 最多记这么多：迟到的应答直接忽略，但集合必须有界。 */
const MAX_ABANDONED_RPC = 32
/** 关闭时给连接自行收尾的宽限，超时强制断开，避免无响应的 Daemon 拖住停机。 */
const CLOSE_GRACE_MS = 2_000
const OS_NAMES: readonly DaemonOsName[] = ["windows", "linux", "macos"]
const UPDATE_ANSWERS = new Set(["update.accept", "update.decline", "update.applied", "update.failed"])
/**
 * Daemon 升级协议里约定的失败机器码（update.decline / update.failed 的 reason）。
 * 只有这些原样进节点视图，页面才能给出对应说明；Daemon 送回的其它文本只进日志，视图里归到 declined / failed。
 */
const DAEMON_UPDATE_REASONS = new Set([
  "busy", "no_update_key", "invalid_offer", "same_version",
  "incomplete", "size_mismatch", "sha256_mismatch", "signature_mismatch", "apply_failed",
])

export type DaemonUpdateState = "offering" | "transferring" | "applying" | "succeeded" | "failed"

/**
 * 一次升级在节点上的最终结果：以新连接上报的版本为准，不只信 update.applied。
 * 每种终态保留到该节点下一次升级开始。
 */
export interface DaemonUpgradeOutcome {
  state: "applying" | "succeeded" | "failed"
  version: string
  /**
   * 失败原因（简短机器码）：平台侧的 declined / failed / release_unavailable / offline / timeout / confirm_timeout / rolled_back，
   * 或 Daemon 送回的约定机器码（见 DAEMON_UPDATE_REASONS，如 busy）。进行中与成功时为 null。
   */
  reason: string | null
  at: number
}

export class DaemonHubError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = "DaemonHubError"
  }
}

export interface DaemonHubOptions {
  journalFile?: string
  /** 把配对码换成节点：占用配对码、提交工作区与节点登记都在这里完成。失败返回 null，配对码作废。 */
  matchesOs?: (hostId: string, os: DaemonOsName) => boolean
  pair: (code: string, os: DaemonOsName) => { nodeId: string; token: string; generation: number } | null
  nodes: {
    byId(nodeId: string): AcpNodeRecord | null
    byToken(token: string): AcpNodeRecord | null
    signing(): DaemonSigning
  }
  automatic?: (hostId: string) => boolean
  posixRelease?: () => { version: string; sha256: string; size: number } | null
  posixReleaseBytes?: () => Buffer | null
  release: () => { version: string; sha256: string; size: number } | null
  releaseBytes: () => Buffer | null
  now?: () => number
  pingIntervalMs?: number
  /** 测试可调的握手超时：配对或令牌校验通过后必须在这段时间内收到 hello。 */
  helloTimeoutMs?: number
  /** 测试可调的升级协商超时：offer 发出后等待 accept/decline 的时间。 */
  updateAcceptTimeoutMs?: number
  updateChunkTimeoutMs?: number
  /** 测试可调的升级完成超时：update.done 发出后等待 applied/failed 的时间。 */
  updateApplyTimeoutMs?: number
  /** 测试可调的升级确认超时：update.applied 之后等待新版本连接的时间。 */
  updateConfirmTimeoutMs?: number
  /** 节点从在线变为离线（断线、被新连接替代、平台关闭）时调用；被替代的连接紧接着会由新连接接管。 */
  onOffline?: (nodeId: string) => void
  /** 节点 hello 通过校验、welcome 已发出后调用（每次重连都会调用）；回调抛错只记日志，不影响接入。 */
  onHello?: (nodeId: string, hello: DaemonHelloFrame) => void
}

type Frame = Record<string, unknown>

interface Waiter<T> { resolve: (value: T) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }

interface UpdateState {
  version: string
  transferId: string
  received: number
  total: number
  pulling?: boolean
  state: DaemonUpdateState
  reason?: string
  waiter: Waiter<Frame> | null
}

interface UpgradeRecord extends DaemonUpgradeOutcome { timer: NodeJS.Timeout | null }

interface Session {
  ws: WebSocket | PollSession
  remote: string
  nodeId: string | null
  hello: DaemonHelloFrame | null
  load?: { running: number; queued: number; at: number }
  device?: DeviceSession
  generation: number
  controls?: Map<string, { id?: string; requested: number; received?: number; state?: SessionState["state"]
    align?: true; watch?: boolean; live?: SessionState["live"]; mirror?: SessionCheck["mirror"]; reason?: SessionState["reason"]; since?: number }>
  modelChanges?: Record<string, number>
  connectedAt: number
  lastSeenAt: number
  streams: Map<string, DaemonStreamTransport>
  rpcs: Map<string, { command?: Command; lane: Lane; method: DaemonRpcMethod; accepted: boolean } & Waiter<unknown>>
  query?: { queryId: string; ids: string[]; until: number }
  checkAgain?: NodeJS.Timeout
  /** 已超时、已被放弃的 RPC id：迟到的应答直接忽略，不能按坏帧把整条连接断开。 */
  abandoned: Set<string>
  update: UpdateState | null
  nextCheck?: number
  helloTimer: NodeJS.Timeout | null
  online: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function clean(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
}

function parseHello(frame: Frame): { hello: DaemonHelloFrame } | { close: number } {
  const protocol = frame.protocol
  if (typeof protocol !== "number") return { close: DAEMON_CLOSE.BAD_FRAME }
  if (protocol !== DAEMON_PROTOCOL_VERSION) return { close: DAEMON_CLOSE.PROTOCOL_MISMATCH }
  const os = frame.os
  if (!clean(frame.daemonVersion, 32) || !clean(frame.computerName, 64) || !isRecord(os)) return { close: DAEMON_CLOSE.BAD_FRAME }
  if (typeof os.name !== "string" || !OS_NAMES.includes(os.name as DaemonOsName) || !clean(os.release, 64) || !clean(os.arch, 32)) {
    return { close: DAEMON_CLOSE.BAD_FRAME }
  }
  const limit = frame.maxStreams
  if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > DAEMON_MAX_STREAMS))
    return { close: DAEMON_CLOSE.BAD_FRAME }
  let rolledBack: DaemonHelloFrame["rolledBack"]
  const report = frame.rolledBack
  if (report !== undefined) {
    // 和 hello 的其它字段一样：告知字段非法就按坏帧处理。
    if (!isRecord(report) || !clean(report.version, 32) || !clean(report.reason, 64)) {
      return { close: DAEMON_CLOSE.BAD_FRAME }
    }
    rolledBack = { version: report.version, reason: report.reason }
  }
  return {
    hello: {
      ...(limit === undefined ? {} : { maxStreams: limit }),
      ...(frame.turnControl === true && frame.turns === true && frame.controlV1 === true && frame.controlV2 === true &&
          frame.telemetry === true && frame.activityTurns === true && frame.employeeChecks === true &&
          frame.ownerTurns === true && frame.employeeTurns === true ? { turnControl: true, ...(frame.turnRecovery === true ? { turnRecovery: true } : {}) } : {}),
      ...(frame.turns === true && frame.telemetry === true && frame.controlV1 === true
        ? { controlV1: true, ...(frame.controlV2 === true ? { controlV2: true, ...(frame.healthV1 === true ? { healthV1: true } : {}) } : {}) } : {}),
      ...(frame.turns === true && frame.telemetry === true ? { telemetry: true } : {}),
      ...(frame.modelChanges === true ? { modelChanges: true } : {}),
      ...(frame.taskPriority === true ? { taskPriority: true } : {}),
      ...(frame.turns === true && frame.sessionOwnership === true ? { sessionOwnership: true, ...(frame.sessionSync === true ? {sessionSync: true} : {}) } : {}),
      ...(frame.codexLive === true && frame.sessionSync === true && frame.sessionOwnership === true &&
        frame.turns === true && frame.codexSettings === true && frame.personalSettings === true ? {codexLive:true,
          ...(frame.codexAutoSync === true && os.name === "macos" ? { codexAutoSync: true } : {})} : {}),
      ...(frame.turns === true && frame.codexSettings === true && frame.personalSettings === true ? { personalSettings: true } : {}),
      ...(frame.turns === true && frame.codexSettings === true ? { codexSettings: true } : {}),
      ...(frame.sessionGuards === true && frame.isolatedZcodeProbe === true ? { isolatedZcodeProbe: true } : {}),
      ...(frame.computersV1 === true && frame.controlV2 === true ? { computersV1: true } : {}),
      ...(frame.posixUpdate === true ? { posixUpdate: true } : {}),
      ...(frame.isolatedSelection === true ? { isolatedSelection: true } : {}),
      ...(frame.turns === true && frame.isolatedSelection === true && frame.desktopSettings === true ? { desktopSettings: true,
        ...(os.name === "macos" && frame.sessionSync === true && frame.sessionOwnership === true && Array.isArray(frame.desktopLive)
          ? { desktopLive: (["deepseek","zcode"] as const).filter(p => Array.isArray(frame.desktopLive) && frame.desktopLive.includes(p)) } : {}),
      } : {}),
      ...(frame.turns === true && frame.ownerTurns === true ? { ownerTurns: true } : {}),
      ...(frame.turns === true && frame.ownerTurns === true && frame.employeeTurns === true ? { employeeTurns: true } : {}),
      ...(frame.turns === true && frame.ownerTurns === true && frame.employeeTurns === true && frame.employeeChecks === true
        ? { employeeChecks: true, ...(frame.activityTurns === true
          ? { activityTurns: true, ...(frame.commandMonitoring === true ? { commandMonitoring: true } : {}) } : {}) } : {}),
      ...(frame.sessionControls === true ? { sessionControls: true } : {}),
      ...(frame.sessionGuards === true ? { sessionGuards: true } : {}),
      ...(frame.turns === true ? { turns: true } : {}),
      t: "hello", protocol, daemonVersion: frame.daemonVersion, computerName: frame.computerName,
      os: { name: os.name as DaemonOsName, release: os.release, arch: os.arch },
      ...(rolledBack === undefined ? {} : { rolledBack }),
    },
  }
}

function parseAuth(header: unknown): { kind: "pair"; code: string } | { kind: "token"; token: string } | null {
  if (typeof header !== "string" || header.length > 1024) return null
  const pair = /^Pair ([A-Z2-9]{6}-[A-Z2-9]{6})$/.exec(header)
  if (pair?.[1] !== undefined) return { kind: "pair", code: pair[1] }
  const token = /^Bearer ([A-Za-z0-9_-]{16,256})$/.exec(header)
  if (token?.[1] !== undefined) return { kind: "token", token: token[1] }
  return null
}

function sendFrame(session: Session, frame: PlatformFrame): boolean {
  if (session.ws.readyState !== WebSocket.OPEN) return false
  try {
    session.ws.send(JSON.stringify(frame))
    return true
  } catch {
    return false
  }
}

/**
 * 鉴权失败计数：按来源地址做 60 秒滑动窗口限速。
 * 窗口外的记录在 sweep 时清理，来源数设上限（超限淘汰最旧的），IPv6 轮换地址也不会让表无限增长。
 */
export class DaemonAuthFailures {
  private readonly hits = new Map<string, number[]>()

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxSources = AUTH_FAILURE_MAX_SOURCES,
  ) {}

  /** 该来源是否已达到失败上限；只读，不记录本次。 */
  blocked(remote: string, now: number): boolean {
    return this.recent(remote, now).length >= this.limit
  }

  /** 记录一次失败；来源数超限时淘汰最旧的来源。 */
  record(remote: string, now: number): void {
    const recent = this.recent(remote, now)
    recent.push(now)
    // 重新插入以更新「最旧来源」的顺序。
    this.hits.delete(remote)
    this.hits.set(remote, recent)
    while (this.hits.size > this.maxSources) {
      const oldest = this.hits.keys().next().value
      if (oldest === undefined) break
      this.hits.delete(oldest)
    }
  }

  /** 清理窗口内没有新失败的来源；定时巡检调用。 */
  sweep(now: number): void {
    for (const remote of [...this.hits.keys()]) {
      if (this.recent(remote, now).length === 0) this.hits.delete(remote)
    }
  }

  private recent(remote: string, now: number): number[] {
    return (this.hits.get(remote) ?? []).filter((at) => now - at < this.windowMs)
  }
}

/** 升级流程内部的失败：code 是给页面看的简短机器码，detail 只进日志与 update.reason。 */
class UpdateFailure extends Error {
  constructor(readonly code: string, readonly detail?: string) {
    super(code)
    this.name = "UpdateFailure"
  }
}

/** 升级失败原因只保留机器码；异常原文（可能是路径或命令输出）不放进视图。 */
function updateFailureCode(error: unknown): string {
  if (error instanceof UpdateFailure) return error.code
  const message = error instanceof Error ? error.message : ""
  return message === "timeout" || message === "offline" || message === "send stalled" ? message : "failed"
}

/**
 * 一个 agent 进程在接入层这一侧的传输：把 AcpConnection 的写入原样变成 Daemon 帧。
 * 进程结束（或无法启动）后 finished 置位：此后连接不会再写入，迟到的帧也由接入层丢弃。
 */
class DaemonStreamTransport implements AcpTransport {
  private stderr = 0
  private finished = false

  constructor(private readonly session: Session, readonly streamId: string, private readonly sink: AcpTransportSink, readonly probe: boolean) {}

  modelProvider(value: string) {
    if (this.probe) this.sink.modelProvider?.(value)
  }

  get stderrBytes(): number { return this.stderr }

  write(data: string): boolean {
    return !this.finished && sendFrame(this.session, { t: "stream.stdin", streamId: this.streamId, data })
  }

  endInput(): void {
    if (!this.finished) sendFrame(this.session, { t: "stream.stdin.end", streamId: this.streamId })
  }

  terminate(): void {
    if (!this.finished) sendFrame(this.session, { t: "stream.kill", streamId: this.streamId, force: false })
  }

  kill(): void {
    if (!this.finished) sendFrame(this.session, { t: "stream.kill", streamId: this.streamId, force: true })
  }

  /** Daemon 送来的一行完整输出（不含换行）；换行由这里补回，连接按行分帧。 */
  onLine(line: string): void {
    if (!this.finished) this.sink.data(`${line}\n`)
  }

  onStderr(bytes: number): void { this.stderr = bytes }
  finish(): void { this.finished = true }

  // 收尾通知：调用前已 finish()，这里不再看 finished，保证连接一定能得知进程已结束。
  notifyExit(code: number | null, signal: string | null): void { this.sink.exit(code, signal) }
  notifySpawnFailed(): void { this.sink.spawnFailed() }
  notifyBusy(): void { this.sink.spawnFailed("acp_host_busy") }
  notifyFrameTooLarge(): void { this.sink.frameTooLarge() }
}

export interface DaemonNodeStatus {
  load?: { running: number; queued: number }
  transport?: "websocket" | "http"
  online: boolean
  hello: DaemonHelloFrame | null
  connectedAt: number | null
  lastSeenAt: number | null
  update: { state: DaemonUpdateState; version: string; reason?: string; received?: number; total?: number } | null
}

export { newerRelease } from "./daemon-protocol.js"

export class DaemonHub {
  private readonly history: CommandJournal
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: DAEMON_MAX_FRAME_BYTES, perMessageDeflate: false })
  private readonly sessions = new Map<string, Session>()
  // Replacement can fall between two polls. Remember only the close signal,
  // briefly and for the original authenticated node, so the old process exits.
  private readonly replaced = new Map<string, { nodeId: string; until: number }>()
  /** 已接入但还没完成握手的连接（含配对码或令牌已校验、等待 hello 的）。 */
  private readonly pending = new Set<Session>()
  private readonly failures = new DaemonAuthFailures(AUTH_FAILURE_LIMIT, AUTH_FAILURE_WINDOW_MS)
  /** 节点级升级结果：确认可能来自一条新连接，不能只挂在原会话上。 */
  private readonly upgrades = new Map<string, UpgradeRecord>()
  private readonly now: () => number
  private server: Server | null = null
  private pingTimer: NodeJS.Timeout | null = null
  private closed = false

  constructor(private readonly options: DaemonHubOptions) {
    this.history = new CommandJournal(options.journalFile)
    this.now = options.now ?? Date.now
  }

  /** 绑定到独立监听；只处理 DAEMON_WS_PATH，其余路径直接断开。 */
  attach(server: Server): void {
    this.server = server
    server.on("upgrade", this.onUpgrade)
    this.pingTimer = setInterval(() => this.sweep(), this.options.pingIntervalMs ?? PING_INTERVAL_MS)
    this.pingTimer.unref()
  }

  async close(): Promise<void> {
    this.closed = true
    clearInterval(this.upgradeTimer)
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.pingTimer = null
    for (const record of this.upgrades.values()) {
      if (record.timer) clearTimeout(record.timer)
    }
    this.upgrades.clear()
    this.server?.off("upgrade", this.onUpgrade)
    const sessions = [...this.sessions.values(), ...this.pending]
    for (const session of sessions) {
      this.retire(session)
      if (session.ws.readyState === WebSocket.OPEN) session.ws.close(DAEMON_CLOSE.SERVER_SHUTDOWN, "server shutdown")
      else session.ws.terminate()
    }
    this.history.close()
    // 无响应的 Daemon 可能一直不回关闭帧：先给 2 秒宽限，之后强制断开，不让停机等到 ws 的关闭超时。
    await new Promise<void>((resolve) => {
      const grace = setTimeout(() => {
        for (const session of sessions) session.ws.terminate()
        resolve()
      }, CLOSE_GRACE_MS)
      grace.unref()
      this.wss.close(() => { clearTimeout(grace); resolve() })
    })
  }

  onCodexAligned?: (nodeId: string, scope: string) => void
  onSessionReady?: (nodeId: string, scope: string, cursor: NonNullable<SessionCheck["mirror"]>, requested: number) => void
  onCodexInputs?: (nodeId:string,scope:string,cursor:NonNullable<SessionCheck["mirror"]>,settled:NonNullable<SessionState["settled"]>)=>boolean
  onDesktopPair?: (nodeId: string, scope: string, cursor: NonNullable<SessionCheck["mirror"]>, pair: NonNullable<SessionState["pair"]>) => void
  forgetOwnership(nodeId: string, scope: string) {
    this.sessions.get(nodeId)?.controls?.delete(scope)
  }
  sessionDetail(nodeId: string, scope: string, cursor?:SessionCheck["mirror"]) {
    const item = this.sessions.get(nodeId)?.controls?.get(scope)
    if (item?.received !== undefined && this.now() - item.received < 6000) return { reason: item.reason, since: item.since,
      ...(item.watch && cursor && item.mirror?.revision===cursor.revision && item.mirror.ack===cursor.ack && item.live ? {live:item.live} : {}) }
  }
  onCodexChange?: (nodeId: string, scope: string) => void
  onTurn?: (nodeId: string, frame: TurnState) => void

  sendTurn(nodeId: string, frame: TurnCommand): boolean {
    const s = this.sessions.get(nodeId)
    if (frame.t === "turn.start" && s?.update?.state === "applying") return false
    if (!s?.hello?.turns) return false
    const urgent = frame.t === "turn.cancel" || frame.t === "turn.sync"
    if (s.ws.bufferedAmount >= DAEMON_MAX_FRAME_BYTES + (urgent ? 16384 : 0)) return false
    if (frame.generation !== undefined) {
      if (!s.hello.turnControl || !s.device || frame.generation !== s.generation) return false
      if (frame.t === "turn.start" && frame.recoverable && !s.hello.turnRecovery) return false
      const { t, ...body } = frame
      return sendFrame(s, { t, ...body, turnSession: s.device.session } as TurnCommand)
    }
    return sendFrame(s, frame)
  }

  // Advisory, scoped to this authenticated transport. Never block settings RPC
  // or message delivery waiting for a desktop inspection.
  sessionOwnership(nodeId: string, query: Omit<SessionCheck, "t" | "id">): SessionState["state"] | undefined {
    const session = this.sessions.get(nodeId)
    if (!session?.online || !session.hello?.sessionOwnership) return
    const controls: NonNullable<Session["controls"]> = session.controls ??= new Map()
    const now = this.now()
    for (const [scope, item] of controls) if (now - item.requested > 12000) controls.delete(scope)
    if (!session.hello.sessionSync && query.mirror) return
    const native = query.preset !== "codex" && session.hello.desktopLive?.includes(query.preset)
    if (query.align && (query.mirror || !(query.preset === "codex" ? session.hello.codexAutoSync : native))) return
    const watch = !!(query.mirror && (query.preset === "codex" ? session.hello.codexLive : native))
    let old = controls.get(query.scope)
    if (old && (old.align !== query.align || old.mirror?.revision !== query.mirror?.revision || old.mirror?.ack !== query.mirror?.ack)) {
      controls.delete(query.scope)
      old = undefined
    }
    if ((!old || now - old.requested >= (old.id ? 5000 : watch ? old.state === "ready" ? 750 : 350 : 1500)) && (old || controls.size < 64) &&
        session.ws.bufferedAmount < DAEMON_MAX_FRAME_BYTES) {
      const id = randomUUID()
      controls.set(query.scope, { ...old, id, requested: now, align: query.align, mirror: query.mirror, watch })
      sendFrame(session, { ...query, live: watch ? true : undefined, ...(session.hello.sessionSync ? {detail:true} : {}), id, t: "session.check" })
    }
    return old?.received !== undefined && now - old.received < 6000 ? old.state : "checking"
  }

  modelRevision(nodeId: string, preset: string) {
    const session = this.sessions.get(nodeId)
    return session?.modelChanges?.[preset] ?? session?.connectedAt
  }

  overview(nodeId: string, generation: number): DeviceOverview {
    const current = this.sessions.get(nodeId)
    const now = this.now()
    const commands = this.history.list(nodeId, generation, now)
    if (!current || current.generation !== generation) return { state: "offline", commands, gaps: 0 }
    const view: DeviceOverview = current.device?.view(now, commands) ?? { state: "unsupported", commands, gaps: 0 }
    view.connection = { transport: current.ws instanceof PollSession ? "http" : "websocket", lastSeenAt: current.lastSeenAt }
    return view
  }

  nodeStatus(nodeId: string): DaemonNodeStatus {
    const session = this.sessions.get(nodeId)
    if (!session) return { online: false, hello: null, connectedAt: null, lastSeenAt: null, update: null }
    return {
      ...(session.load && session.load.at <= this.now() + CLOCK_TOLERANCE_MS && this.now() - session.load.at <= SAMPLE_TTL_MS
        ? { load: { running: session.load.running, queued: session.load.queued } } : {}),
      transport: session.ws instanceof PollSession ? "http" : "websocket",
      online: true, hello: session.hello, connectedAt: session.connectedAt, lastSeenAt: session.lastSeenAt,
      update: session.update === null ? null : {
        state: session.update.state, version: session.update.version,
        ...(session.update.state === "transferring" ? { received: session.update.received, total: session.update.total } : {}),
        ...(session.update.reason ? { reason: session.update.reason } : {}),
      },
    }
  }

  /** 该节点最近一次升级的结果（含仍在确认中的）；从未升级过返回 null。 */
  upgradeOutcome(nodeId: string): DaemonUpgradeOutcome | null {
    const record = this.upgrades.get(nodeId)
    return record === undefined ? null : { state: record.state, version: record.version, reason: record.reason, at: record.at }
  }

  /** 主动断开某节点（撤销、删除主机）：Daemon 收到 UNAUTHORIZED 后不再重连。 */
  disconnect(nodeId: string, code: number, reason: string): void {
    const session = this.sessions.get(nodeId)
    if (code === DAEMON_CLOSE.UNAUTHORIZED) this.history.forget(nodeId)
    if (session) this.closeSession(session, code, reason)
  }

  /**
   * 在线节点上开一条 agent 流；节点不在线返回 null。
   * 流数已满时抛 daemon_host_busy：与离线区分开，服务层会换成 acp_host_busy 并回收空闲会话。
   */
  openStream(nodeId: string, params: { preset: string; cwd: string; probe?: true }, sink: AcpTransportSink): AcpTransport | null {
    const session = this.sessions.get(nodeId)
    if (!session) return null
    if (session.update?.state === "applying" || this.isFull(nodeId, params.probe !== true)) throw new DaemonHubError(DAEMON_RPC_ERROR.HOST_BUSY)
    const streamId = randomUUID()
    const transport = new DaemonStreamTransport(session, streamId, sink, params.probe === true)
    session.streams.set(streamId, transport)
    if (!sendFrame(session, { t: "stream.open", streamId, preset: params.preset, cwd: params.cwd, ...(params.probe ? { probe: true } : {}) })) {
      session.streams.delete(streamId)
      return null
    }
    return transport
  }

  /** 单节点流数是否已满：服务层在建立连接前据此给出专用错误码。 */
  isFull(nodeId: string, forTask = false): boolean {
    const session = this.sessions.get(nodeId)
    if (!session) return false
    const limit = session.hello?.maxStreams ?? DAEMON_MAX_STREAMS
    if (session.streams.size >= DAEMON_MAX_STREAMS) return true
    if (forTask && session.hello?.taskPriority)
      return [...session.streams.values()].filter(stream => !stream.probe).length >= limit
    return session.streams.size >= limit
  }

  pulling(nodeId: string, transferId: string): boolean {
    const update = this.sessions.get(nodeId)?.update
    return update?.pulling === true && update.transferId === transferId && update.state === "transferring"
  }

  isOnline(nodeId: string): boolean {
    return this.sessions.has(nodeId)
  }

  async rpc<K extends DaemonRpcMethod>(nodeId: string, method: K, params: DaemonRpcParams[K], timeoutMs: number): Promise<DaemonRpcResults[K]> {
    const session = this.sessions.get(nodeId)
    if (!session) throw new DaemonHubError(DAEMON_RPC_ERROR.OFFLINE)
    const parallel = session.hello?.controlV2 === true
    const lane = commandLane(method, params)
    if (session.update?.state === "applying" || session.ws.bufferedAmount >= DAEMON_MAX_FRAME_BYTES ||
        !canDispatch(lane, Array.from(session.rpcs.values(), op => op.lane), parallel))
      throw new DaemonHubError(DAEMON_RPC_ERROR.BUSY)
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_COMMAND_MS)
      throw new DaemonHubError(DAEMON_RPC_ERROR.TIMEOUT)
    const now = this.now()
    if (method === "refreshTelemetry") {
      if (!session.device) throw new DaemonHubError(DAEMON_RPC_ERROR.NOT_SUPPORTED)
      if (this.history.cooling(nodeId, session.generation, now)) throw new DaemonHubError(DAEMON_RPC_ERROR.BUSY)
    }
    const id = randomUUID()
    const backgroundRead = method === "openbot" && "op" in params &&
      (params.op === "probe" || params.op === "list" || params.op === "poll")
    if (!this.history.begin(id, nodeId, session.generation, method, now, backgroundRead, parallel))
      throw new DaemonHubError(DAEMON_RPC_ERROR.FAILED)
    const command = session.device?.issue(now, timeoutMs, parallel ? session.generation : undefined)
    return new Promise<DaemonRpcResults[K]>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!session.rpcs.delete(id)) return
        this.history.finish(id, "unknown", this.now())
        this.abandon(session, id)
        reject(new DaemonHubError(DAEMON_RPC_ERROR.TIMEOUT))
        this.queryReceipts(session)
      }, timeoutMs)
      timer.unref()
      session.rpcs.set(id, { command, lane, method, accepted: false, timer,
        resolve: value => resolve(value as DaemonRpcResults[K]), reject })
      if (!sendFrame(session, { t: "rpc", id, command, method, params })) {
        this.history.finish(id, "unknown", this.now())
        clearTimeout(timer)
        session.rpcs.delete(id)
        reject(new DaemonHubError(DAEMON_RPC_ERROR.OFFLINE))
      }
    })
  }

  private queryReceipts(session: Session) {
    const now = this.now()
    if (!session.online || !session.hello?.controlV2 || !session.nodeId || !session.device ||
        (session.query && session.query.until > now) || session.ws.bufferedAmount >= DAEMON_MAX_FRAME_BYTES) return
    const ids = this.history.pending(session.nodeId, session.generation, now)
    if (!ids.length) return
    const queryId = randomUUID()
    session.query = { ids, queryId, until: now + 10_000 }
    if (!sendFrame(session, { t: "rpc.query", queryId, session: session.device.session, generation: session.generation, ids }))
      session.query = undefined
  }

  private onReceipts(session: Session, frame: Frame) {
    const query = session.query
    const now = this.now()
    if (!query || !session.nodeId || query.until <= now || frame.queryId !== query.queryId ||
        frame.session !== session.device?.session || frame.generation !== session.generation ||
        !Array.isArray(frame.results) || frame.results.length !== query.ids.length) return
    const report = reportReceipts.safeParse(frame)
    if (!report.success || report.data.results.some((result, index) => result.id !== query.ids[index])) return
    session.query = undefined
    this.history.reconcile(session.nodeId, session.generation, report.data.results, now)
    if (report.data.results.some(result => result.state === "running") && !session.checkAgain) {
      session.checkAgain = setTimeout(() => {
        session.checkAgain = undefined
        this.queryReceipts(session)
      }, 5100)
      session.checkAgain.unref()
    }
    // The next bounded batch is pulled by the hub. A device cannot push
    // unsolicited outcomes or use this path to complete a live RPC.
    this.queryReceipts(session)
  }

  private packageFor(hello: DaemonHelloFrame | null) {
    if (hello?.os.name === "windows") return this.options.release()
    return hello?.posixUpdate ? this.options.posixRelease?.() ?? null : null
  }

  // One timer also covers connections accepted via the HTTPS proxy without attach().
  private upgradeTimer?: NodeJS.Timeout
  checkUpdates(): void {
    if (!this.options.automatic || this.closed) return
    const now = this.now()
    let slots = 2
    for (const s of this.sessions.values()) if (s.update && s.update.state !== "failed") slots--
    for (const [id, s] of this.sessions) {
      if (slots <= 0) break
      if (!s.hello || (s.nextCheck ?? 0) > now || s.rpcs.size || s.streams.size || (s.update && s.update.state !== "failed")) continue
      s.nextCheck = now + 60_000
      try {
        const node = this.options.nodes.byId(id)
        if (!node || node.revoked || !this.options.automatic(node.hostId)) continue
        const release = this.packageFor(s.hello)
        if (!release || !newerRelease(release.version, s.hello.daemonVersion)) continue
        const previous = this.upgrades.get(id)
        if (previous?.version === release.version && (previous.state === "applying" ||
          (previous.state === "failed" && previous.reason !== "busy" && now - previous.at < 30 * 60_000))) continue
        this.startUpdate(id)
        slots--
      } catch { /* Recheck the workspace and package on the next tick. */ }
    }
  }

  /** 开始给在线节点推送安装包；推送在后台进行，结果经 nodeStatus().update 与 upgradeOutcome() 反映。 */
  startUpdate(nodeId: string): void {
    const session = this.sessions.get(nodeId)
    if (!session) throw new DaemonHubError(DAEMON_RPC_ERROR.OFFLINE)
    // 升级会重启 Daemon，正在运行的助手进程无法续接：有活动流时先拒绝（Daemon 收齐后还会再检查一次）。
    if (session.rpcs.size || session.streams.size > 0) throw new DaemonHubError(DAEMON_RPC_ERROR.BUSY)
    const current = session.update
    if (current && (current.state === "offering" || current.state === "transferring" || current.state === "applying")) {
      throw new DaemonHubError(DAEMON_RPC_ERROR.BUSY)
    }
    const release = this.packageFor(session.hello)
    if (!release) throw new DaemonHubError("daemon_release_unavailable")
    if (!session.hello || !newerRelease(release.version, session.hello.daemonVersion)) throw new DaemonHubError("daemon_up_to_date")
    // 新的升级开始：上一次升级的结果不再展示。
    this.clearUpgrade(nodeId)
    void this.pushUpdate(session, release)
  }

  private async pushUpdate(session: Session, release: { version: string; sha256: string; size: number }): Promise<void> {
    const update: UpdateState = { version: release.version, transferId: randomUUID(), received: 0, total: release.size, state: "offering", waiter: null }
    session.update = update
    const transferId = update.transferId
    const nodeId = session.nodeId ?? "-"
    try {
      const signature = this.options.nodes.signing().sign(daemonUpdatePayload(release.version, release.sha256, release.size)).toString("hex")
      if (!sendFrame(session, { t: "update.offer", version: release.version, size: release.size, sha256: release.sha256, signature, chunkSize: UPDATE_CHUNK_BYTES })) throw new Error("offline")
      const answer = await this.waitFor(session, update, this.options.updateAcceptTimeoutMs ?? UPDATE_ACCEPT_TIMEOUT_MS)
      if (answer.t !== "update.accept") {
        const reason = clean(answer.reason, 64) ? answer.reason : "declined"
        throw new UpdateFailure("declined", reason)
      }
      update.state = "transferring"
      const exe = session.hello?.os.name === "windows" ? this.options.releaseBytes() : this.options.posixReleaseBytes?.()
      if (!exe) throw new UpdateFailure("release_unavailable")
      let adaptive = answer.http === true
      for (let seq = 0, offset = 0; offset < exe.length; seq++) {
        if (session.update !== update) throw new Error("offline")
        const end = Math.min(offset + (adaptive && seq === 0 ? 32 * 1024 : UPDATE_CHUNK_BYTES), exe.length)
        const started = performance.now()
        if (!sendFrame(session, { t: "update.chunk", transferId, seq, data: exe.subarray(offset, end).toString("base64") })) {
          throw new Error("offline")
        }
        let acknowledged = true
        try {
          await this.confirmChunk(session, adaptive ? 1500 : undefined)
        } catch (error) {
          if (!adaptive || !session.online) throw error
          acknowledged = false
        }
        // Sample on the wire, never from the server's outbound queue. A slow
        // control channel should not also carry the entire release as Base64.
        const slow = performance.now() - started > (seq === 0 ? 250 : 750)
        offset = end
        if (acknowledged) update.received = offset
        if (adaptive && (!acknowledged || (slow && offset < exe.length))) {
          adaptive = false
          update.pulling = true
          if (!sendFrame(session, { t: "update.pull", transferId })) throw new Error("offline")
          const result = await this.waitFor(session, update, 90_000)
          update.pulling = false
          if (result.t === "update.ready") {
            offset = exe.length
          } else if (result.t !== "update.resume") {
            throw new UpdateFailure("failed", "incomplete")
          }
          // A resume also confirms all preceding chunks on this ordered socket.
          update.received = offset
        }
        // Let a file request already behind this chunk finish before sending more.
        const reads = Array.from(session.rpcs).filter(([, rpc]) => rpc.lane === "workspaceRead")
        while (session.online && reads.some(([id]) => session.rpcs.has(id))) {
          await new Promise<void>(resolve => setTimeout(resolve, 25))
        }
        if (!session.online) throw new Error("offline")
      }
      if (session.rpcs.size || session.streams.size) {
        throw new UpdateFailure("failed", "busy")
      }
      if (!sendFrame(session, { t: "update.done", transferId })) throw new Error("offline")
      update.state = "applying"
      const done = await this.waitFor(session, update, this.options.updateApplyTimeoutMs ?? UPDATE_APPLY_TIMEOUT_MS)
      if (done.t !== "update.applied") {
        const reason = clean(done.reason, 64) ? done.reason : "update failed"
        throw new UpdateFailure("failed", reason)
      }
      // update.applied 只表示文件已替换并拉起新进程：以新连接上报的版本为准，等它连上来再定成功。
      this.expectConfirm(nodeId, update.version)
      log("daemon", `节点 ${nodeId} 已安装新版本 ${release.version}，等待新进程连接确认`)
    } catch (error) {
      const code = updateFailureCode(error)
      const detail = error instanceof UpdateFailure ? error.detail : undefined
      // Daemon 给了约定的机器码（如 busy）就用它；其余文本不进视图，用大类码。
      const reason = detail !== undefined && DAEMON_UPDATE_REASONS.has(detail) ? detail : code
      if (session.update === update) {
        if (session.online && update.state === "transferring") sendFrame(session, { t: "update.abort", transferId })
        update.state = "failed"
        update.reason = error instanceof UpdateFailure ? error.detail ?? error.code : code
        log("daemon", `节点 ${nodeId} 升级未完成: ${update.reason}`)
      }
      this.failUpgrade(nodeId, update.version, reason)
    }
  }

  /** 记录「已应用、等待新连接确认」；超时仍没等到目标版本就记为失败。 */
  private expectConfirm(nodeId: string, version: string): void {
    this.clearUpgrade(nodeId)
    const timer = setTimeout(() => {
      const record = this.upgrades.get(nodeId)
      if (record === undefined || record.state !== "applying") return
      record.state = "failed"
      record.reason = "confirm_timeout"
      const session = this.sessions.get(nodeId)
      if (session?.update?.state === "applying" && session.update.version === version) {
        session.update.state = "failed"
        session.update.reason = record.reason
      }
      record.at = this.now()
      record.timer = null
      log("daemon", `节点 ${nodeId} 升级后未等到版本 ${version} 的连接，记为未完成`)
    }, this.options.updateConfirmTimeoutMs ?? UPDATE_CONFIRM_TIMEOUT_MS)
    timer.unref()
    this.upgrades.set(nodeId, { state: "applying", version, reason: null, at: this.now(), timer })
  }

  /** 新连接完成握手：版本与待确认记录一致才算升级成功；版本不同（旧进程重连）继续等。 */
  private confirmUpgrade(nodeId: string, version: string): void {
    const record = this.upgrades.get(nodeId)
    if (record === undefined || record.state !== "applying" || record.version !== version) return
    if (record.timer) clearTimeout(record.timer)
    record.state = "succeeded"
    record.reason = null
    record.at = this.now()
    record.timer = null
    log("daemon", `节点 ${nodeId} 已升级到 ${version}`)
  }

  private clearUpgrade(nodeId: string): void {
    const record = this.upgrades.get(nodeId)
    if (record === undefined) return
    if (record.timer) clearTimeout(record.timer)
    this.upgrades.delete(nodeId)
  }

  private failUpgrade(nodeId: string, version: string, reason: string): void {
    // 已经有更晚的升级记录时不要用旧结果覆盖。
    if (this.upgrades.has(nodeId)) return
    this.upgrades.set(nodeId, { state: "failed", version, reason, at: this.now(), timer: null })
  }

  private abandon(session: Session, id: string): void {
    session.abandoned.add(id)
    while (session.abandoned.size > MAX_ABANDONED_RPC) {
      const oldest = session.abandoned.values().next().value
      if (oldest === undefined) break
      session.abandoned.delete(oldest)
    }
  }

  /** 等待 Daemon 对升级某一阶段的答复；连接断开或被新连接替代时立即失败。 */
  private waitFor(session: Session, update: UpdateState, ms: number): Promise<Frame> {
    return new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (update.waiter?.timer === timer) update.waiter = null
        reject(new Error("timeout"))
      }, ms)
      timer.unref()
      update.waiter = { resolve, reject, timer }
    })
  }

  // bufferedAmount only measures the local queue. A matching WebSocket pong
  // follows the data on the wire, including on older Windows and POSIX clients.
  // Keep at most one upgrade chunk ahead of an interactive workspace request.
  private confirmChunk({ ws }: Session, timeout?: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const marker = randomUUID()
      const finish = (error?: Error) => {
        clearTimeout(timer)
        ws.off("pong", pong)
        ws.off("close", close)
        if (error) reject(error)
        else resolve()
      }
      const pong = (data: Buffer) => { if (data.toString() === marker) finish() }
      const close = () => finish(new Error("offline"))
      const timer = setTimeout(() => finish(new Error("timeout")), this.options.updateChunkTimeoutMs ?? timeout ?? 60_000)
      timer.unref()
      ws.on("pong", pong)
      ws.once("close", close)
      try { ws.ping(marker) } catch { close() }
    })
  }

  private onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    this.acceptUpgrade(req, socket, head, req.socket.remoteAddress ?? "-")
  }

  /** 公网与内网共享同一份配对码、节点、限流和心跳，来源由入口校验后传入。 */
  acceptUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, remote: string): void {
    let pathname = ""
    try {
      pathname = new URL(req.url ?? "/", "http://daemon.local").pathname
    } catch {
      socket.destroy()
      return
    }
    if (this.closed || pathname !== DAEMON_WS_PATH) {
      socket.destroy()
      return
    }
    // 失败次数过多的来源不再握手：配对码只有 12 位，必须挡住穷举。
    if (this.failures.blocked(remote, this.now())) {
      socket.destroy()
      return
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, req, remote))
  }

  acceptPoll(req: IncomingMessage, res: ServerResponse, remote: string, body: string) {
    if (this.closed) return res.writeHead(503).end()
    if (this.failures.blocked(remote, this.now())) return res.writeHead(429).end()
    const phase = req.headers["x-smbot-phase"]
    if (phase === "open") {
      // Validate before consuming a one-time pairing code or replacing a writer.
      let hello: unknown
      try { hello = JSON.parse(body) } catch { return res.writeHead(400).end() }
      if (req.headers["x-smbot-seq"] !== "0" || !isRecord(hello) || hello.t !== "hello" || !("hello" in parseHello(hello)) ||
          !isRecord(hello.os) || hello.os.name !== req.headers["x-smbot-os"] || req.headers["x-smbot-session"])
        return res.writeHead(400).end()
      const link = new PollSession()
      this.accept(link, req, remote)
      link.open(body, res)
      if (req.headers.authorization?.startsWith("Pair ")) link.close(1000)
      return
    }
    const auth = parseAuth(req.headers.authorization)
    const node = auth?.kind === "token" && this.options.nodes.byToken(auth.token)
    if (!node || node.revoked) {
      this.failures.record(remote, this.now())
      return res.writeHead(403).end()
    }
    const sid = req.headers["x-smbot-session"]
    const old = typeof sid === "string" && this.replaced.get(sid)
    if (old && old.nodeId === node.nodeId && old.until > this.now())
      return res.writeHead(410, { "x-smbot-close": String(DAEMON_CLOSE.REPLACED) }).end()
    const session = this.sessions.get(node.nodeId)
    if (!session || !(session.ws instanceof PollSession) || session.ws.id !== sid ||
        session.hello?.os.name !== req.headers["x-smbot-os"]) return res.writeHead(409).end()
    try {
      session.ws.exchange(String(phase), req.headers["x-smbot-seq"], body, res)
    } catch {
      session.ws.terminate()
      if (!res.headersSent) res.writeHead(400).end()
    }
  }

  private accept(ws: WebSocket | PollSession, req: IncomingMessage, remote: string) {
    const auth = parseAuth(req.headers.authorization)
    const session: Session = {
      ws, remote, nodeId: null, generation: 0, hello: null, connectedAt: this.now(), lastSeenAt: this.now(),
      streams: new Map(), rpcs: new Map(), abandoned: new Set(), update: null, helloTimer: null, online: false,
    }
    this.pending.add(session)
    ws.on("message", (raw: RawData, isBinary: boolean) => this.onMessage(session, raw, isBinary))
    ws.on("pong", () => { session.lastSeenAt = this.now() })
    ws.on("error", () => this.retire(session))
    ws.on("close", () => this.onClose(session))
    if (auth === null) return this.refuse(session, DAEMON_CLOSE.UNAUTHORIZED)
    if (auth.kind === "pair") {
      const os = req.headers["x-smbot-os"] ?? "windows"
      if (os !== "windows" && os !== "macos" && os !== "linux") return this.refuse(session, DAEMON_CLOSE.UNAUTHORIZED)
      return this.startPairing(session, auth.code, os)
    }
    return this.startToken(session, auth.token)
  }

  private refuse(session: Session, code: number): void {
    this.failures.record(session.remote, this.now())
    this.closeSession(session, code, "unauthorized")
  }

  private startPairing(session: Session, code: string, os: DaemonOsName): void {
    if (!DAEMON_PAIRING_CODE_RE.test(code)) return this.refuse(session, DAEMON_CLOSE.UNAUTHORIZED)
    const paired = this.options.pair(code, os)
    if (paired === null) return this.refuse(session, DAEMON_CLOSE.UNAUTHORIZED)
    // Credential rotation takes effect before the new peer sends hello.
    // A disconnected installer may never complete the handshake.
    this.disconnect(paired.nodeId, DAEMON_CLOSE.REPLACED, "repaired")
    this.history.forget(paired.nodeId)
    session.nodeId = paired.nodeId
    session.generation = paired.generation
    if (!sendFrame(session, { t: "paired", nodeId: paired.nodeId, token: paired.token, generation: paired.generation, protocol: DAEMON_PROTOCOL_VERSION })) {
      return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "send failed")
    }
    log("daemon", `节点完成配对: ${paired.nodeId}`)
    this.expectHello(session)
  }

  private startToken(session: Session, token: string): void {
    const node = this.options.nodes.byToken(token)
    if (node === null) return this.refuse(session, DAEMON_CLOSE.UNAUTHORIZED)
    session.nodeId = node.nodeId
    session.generation = node.generation
    this.expectHello(session)
  }

  private expectHello(session: Session): void {
    session.helloTimer = setTimeout(() => this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "hello timeout"), this.options.helloTimeoutMs ?? HELLO_TIMEOUT_MS)
    session.helloTimer.unref()
  }

  private onHello(session: Session, frame: Frame): void {
    const parsed = parseHello(frame)
    if ("close" in parsed) return this.closeSession(session, parsed.close, "hello invalid")
    const nodeId = session.nodeId
    if (nodeId === null) return this.closeSession(session, DAEMON_CLOSE.UNAUTHORIZED, "no node")
    // 握手期间节点可能已被撤销或删除：以当前登记为准。
    const node = this.options.nodes.byId(nodeId)
    if (node === null || node.revoked || node.generation !== session.generation) return this.closeSession(session, DAEMON_CLOSE.UNAUTHORIZED, "node revoked")
    if (this.options.matchesOs?.(node.hostId, parsed.hello.os.name) === false) return this.closeSession(session, DAEMON_CLOSE.UNAUTHORIZED, "host mismatch")
    let updateKey: string
    try {
      updateKey = this.options.nodes.signing().publicKey
    } catch {
      log("daemon", "升级签名私钥无法解开，拒绝节点接入")
      return this.closeSession(session, DAEMON_CLOSE.SERVER_SHUTDOWN, "signing key unavailable")
    }
    if (session.helloTimer) clearTimeout(session.helloTimer)
    session.helloTimer = null
    session.hello = parsed.hello
    if (parsed.hello.controlV1) session.device = new DeviceSession(randomUUID())
    session.online = true
    this.pending.delete(session)
    const release = this.packageFor(session.hello)
    const previous = this.sessions.get(nodeId)
    this.sessions.set(nodeId, session)
    if (!sendFrame(session, {
      t: "welcome",
      ...(parsed.hello.sessionOwnership ? { sessionOwnership: true, sessionSync: parsed.hello.sessionSync, codexLive:parsed.hello.codexLive } : {}),
      ...(parsed.hello.desktopSettings ? { desktopSettings: true, desktopLive: parsed.hello.desktopLive } : {}),
      ...(parsed.hello.codexSettings ? { codexSettings: true } : {}),
      ...(parsed.hello.turns ? { turns: true } : {}),
      ...(session.hello.controlV2 ? { controlV2: true } : {}),
      ...(session.hello.turnControl ? { turnControl: true } : {}),
      ...(session.hello.turnRecovery ? { turnRecovery: true } : {}),
      ...(session.device ? { controlV1: session.device.session } : {}),
      ...(parsed.hello.healthV1 ? { healthV1: true } : {}),
      ...(parsed.hello.telemetry ? { telemetry: true } : {}),
      ...(parsed.hello.modelChanges ? { modelChanges: true } : {}),
      protocol: DAEMON_PROTOCOL_VERSION, nodeId, generation: node.generation, serverTime: this.now(),
      updateKey, release: release === null ? null : { version: release.version, size: release.size, sha256: release.sha256 },
    })) return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "send failed")
    if (previous && previous !== session) this.closeSession(previous, DAEMON_CLOSE.REPLACED, "replaced")
    this.queryReceipts(session)
    // 升级后的确认来自一条新连接：版本相符才算升级成功。
    this.confirmUpgrade(nodeId, parsed.hello.daemonVersion)
    this.recordRollback(nodeId, parsed.hello.rolledBack)
    if (this.options.automatic && !this.upgradeTimer) {
      this.upgradeTimer = setInterval(() => this.checkUpdates(), 15_000)
      this.upgradeTimer.unref()
    }
    log("daemon", `节点上线: ${parsed.hello.computerName} (${parsed.hello.os.name} ${parsed.hello.os.release}) daemon=${parsed.hello.daemonVersion}`)
    try {
      this.options.onHello?.(nodeId, parsed.hello)
    } catch (error) {
      // 与 onOffline 同理：ws 的 message 回调里不能抛。落盘失败只记日志，接入不受影响。
      log("daemon", `节点 ${nodeId} 上线回调失败，已忽略（${(error as NodeJS.ErrnoException | null)?.code ?? "unknown"}）`)
    }
  }

  /**
   * 新进程连上后没活过健康窗口、旧进程已回滚并重连：升级记录已按新进程连上记成成功，这里改为失败。
   * 只认版本相符的成功记录；之后又发起过升级的记录不碰。
   */
  private recordRollback(nodeId: string, rolledBack: { version: string; reason: string } | undefined): void {
    if (rolledBack === undefined) return
    const record = this.upgrades.get(nodeId)
    if (record === undefined || record.state !== "succeeded" || record.version !== rolledBack.version) return
    record.state = "failed"
    record.reason = "rolled_back"
    record.at = this.now()
    log("daemon", `节点 ${nodeId} 新版本 ${rolledBack.version} 连上后退出，已回滚 reason=${rolledBack.reason}`)
  }

  private onClose(session: Session): void {
    const wasOnline = session.online
    this.retire(session)
    if (wasOnline) log("daemon", `节点离线: ${session.hello?.computerName ?? session.nodeId ?? "-"}`)
  }

  /** 连接结束：摘除登记、结束全部流、了结在途请求。可重复调用；节点从在线变为离线只通知一次。 */
  private retire(session: Session): void {
    const wentOffline = session.online
    const nodeId = session.nodeId
    if (nodeId !== null && this.sessions.get(nodeId) === session) this.sessions.delete(nodeId)
    this.pending.delete(session)
    session.online = false
    if (session.helloTimer) clearTimeout(session.helloTimer)
    session.helloTimer = null
    for (const [streamId, transport] of session.streams) {
      session.streams.delete(streamId)
      transport.finish()
      transport.notifyExit(null, null)
    }
    for (const [id, rpc] of session.rpcs) {
      clearTimeout(rpc.timer)
      this.history.finish(id, "unknown", this.now())
      rpc.reject(new DaemonHubError(DAEMON_RPC_ERROR.OFFLINE))
    }
    session.rpcs.clear()
    clearTimeout(session.checkAgain)
    session.query = undefined
    const update = session.update
    if (update?.waiter) {
      const waiter = update.waiter
      update.waiter = null
      clearTimeout(waiter.timer)
      waiter.reject(new Error("offline"))
    }
    if (wentOffline && nodeId !== null) {
      try {
        this.options.onOffline?.(nodeId)
      } catch (error) {
        // ws 的 close/error 回调里不能抛：写盘失败（杀软 / 索引器短暂占用）只记一条日志，进程继续服务。
        const code = (error as NodeJS.ErrnoException | null)?.code ?? "unknown"
        log("daemon", `节点 ${nodeId} 离线回调失败，已忽略（${code}）`)
      }
    }
  }

  private closeSession(session: Session, code: number, reason: string): void {
    if (code === DAEMON_CLOSE.REPLACED && session.nodeId && session.ws instanceof PollSession) {
      this.replaced.set(session.ws.id, { nodeId: session.nodeId, until: this.now() + 60_000 })
      if (this.replaced.size > 512) this.replaced.delete(this.replaced.keys().next().value!)
    }
    this.retire(session)
    if (session.ws.readyState === WebSocket.OPEN) session.ws.close(code, reason)
    else session.ws.terminate()
  }

  private sweep(): void {
    const now = this.now()
    this.failures.sweep(now)
    this.history.sweep(now)
    for (const [sid, old] of this.replaced) if (old.until <= now) this.replaced.delete(sid)
    for (const session of [...this.sessions.values(), ...this.pending]) {
      if (now - session.lastSeenAt > PING_TIMEOUT_MS) {
        log("daemon", `连接心跳超时: ${session.hello?.computerName ?? session.nodeId ?? session.remote}`)
        this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "heartbeat timeout")
      } else if (session.online) {
        try {
          session.ws.ping()
          this.queryReceipts(session)
        } catch {
          /* 下一轮会按超时处理 */
        }
      }
    }
  }

  private onMessage(session: Session, raw: RawData, isBinary: boolean): void {
    if (!this.pending.has(session) && (!session.nodeId || this.sessions.get(session.nodeId) !== session)) return
    session.lastSeenAt = this.now()
    let frame: unknown
    try {
      if (isBinary) throw new Error("binary")
      frame = JSON.parse(raw.toString())
    } catch {
      return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "bad frame")
    }
    if (!isRecord(frame) || typeof frame.t !== "string" || frame.t.length > 40) return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "bad frame")
    if (session.hello === null) {
      if (frame.t !== "hello") return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "expected hello")
      return this.onHello(session, frame)
    }
    if (frame.t === "telemetry") {
      if (Buffer.isBuffer(raw) && raw.length > 2048) return
      this.ingest(session, frame)
      return
    }
    if (frame.t === "turn.load") {
      if (session.device) return
      const { running, queued } = frame
      const valid = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= DAEMON_MAX_STREAMS
      if (session.hello.telemetry && valid(running) && valid(queued)) session.load = { running, queued, at: this.now() }
      return
    }
    if (frame.t === "models.changed") {
      const preset = frame.preset
      if (session.hello.modelChanges && session.nodeId && this.sessions.get(session.nodeId) === session &&
          (preset === "codex" || preset === "zcode" || preset === "deepseek")) {
        const revisions = session.modelChanges ??= {}
        revisions[preset] = Math.max(this.now(), (revisions[preset] ?? session.connectedAt) + 1)
      }
      return
    }
    if (frame.t === "session.state") {
      if (!session.hello.sessionOwnership || !session.nodeId || this.sessions.get(session.nodeId) !== session) return
      const result = sessionState.safeParse(frame)
      if (!result.success) return
      const item = session.controls?.get(result.data.scope)
      const now = this.now()
      if (item && item.id === result.data.id && now - item.requested < 5000) {
        const { scope, state, reason, pair, live, settled } = result.data
        if (result.data.aligned && !item.align) return
        if ((reason || pair) && !session.hello.sessionSync || pair && !item.mirror) return
        if ((live || settled || pair?.additions || pair?.outcome) && (!item.watch || !item.mirror)) return
        item.id = undefined
        item.live = live
        if (settled && item.mirror) {
          // Do not dispatch the next turn until the preceding additions commit.
          item.state="checking"
          try { if (!this.onCodexInputs?.(session.nodeId,scope,item.mirror,settled)) return }
          catch { return }
        }
        if (item.state !== state || item.reason !== reason || item.received === undefined || now - item.received >= 6000)
          item.since = now
        item.state = state
        item.reason = reason
        if (pair && item.mirror) {
          try { this.onDesktopPair?.(session.nodeId, scope, item.mirror, pair) }
          catch { /* No commit, no acknowledgement. Retry from the same cursor. */ }
        }
        item.received = now
        if (result.data.aligned && item.align) {
          try { this.onCodexAligned?.(session.nodeId, scope) }
          catch { /* The next read will check the history again. */ }
        }
        if (item.mirror && state === "ready") {
          try { this.onSessionReady?.(session.nodeId,scope,item.mirror,item.requested) }
          catch { /* The durable queue will initiate another probe. */ }
        }
      }
      return
    }
    if (frame.t === "codex.changed" || frame.t === "desktop.changed") {
      const enabled = frame.t === "codex.changed" ? session.hello.codexSettings : session.hello.desktopSettings
      if (session.nodeId && enabled && this.sessions.get(session.nodeId) === session &&
          typeof frame.scope === "string" && /^[a-f0-9]{64}$/.test(frame.scope))
        this.onCodexChange?.(session.nodeId, frame.scope)
      return
    }
    if (frame.t === "turn.state") {
      if (!session.nodeId || this.sessions.get(session.nodeId) !== session || !session.hello.turns) return
      if (frame.generation !== undefined && (!session.hello.turnControl || !session.device ||
          frame.generation !== session.generation || frame.turnSession !== session.device.session)) return
      if (frame.stop !== undefined && frame.generation === undefined) return
      if (frame.recovery !== undefined && !session.hello.turnRecovery) return
      const result = turnState.safeParse(frame)
      if (!result.success) return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "invalid turn")
      try { this.onTurn?.(session.nodeId, result.data) }
      catch { log("daemon", "回复暂未落库，等待重传") }
      return
    }
    if (frame.t.startsWith("stream.")) return this.onStreamFrame(session, frame)
    switch (frame.t) {
      case "hello": return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "duplicate hello")
      case "rpc.status": return this.onReceipts(session, frame)
      case "rpc.accepted":
      case "rpc.result": return this.onRpcResult(session, frame)
      case "update.accept": case "update.decline": case "update.applied": case "update.failed": case "update.progress": case "update.ready": case "update.resume":
        return this.onUpdateFrame(session, frame)
      default:
        // 未知帧类型按向前兼容忽略；已知类型的字段错误才断开。
        return
    }
  }

  private onStreamFrame(session: Session, frame: Frame): void {
    const streamId = frame.streamId
    if (typeof streamId !== "string" || streamId.length === 0 || streamId.length > 64) return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "bad frame")
    const transport = session.streams.get(streamId)
    // 已结束或未知的流：迟到的帧直接忽略。
    if (transport === undefined) return
    switch (frame.t) {
      case "stream.spawned":
        if (typeof frame.modelProvider === "string") transport.modelProvider(frame.modelProvider)
        if (!Number.isInteger(frame.pid)) return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "bad frame")
        return
      case "stream.stdout":
        if (typeof frame.data !== "string") return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "bad frame")
        transport.onLine(frame.data)
        return
      case "stream.stderr":
        if (!Number.isInteger(frame.bytes) || (frame.bytes as number) < 0) return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "bad frame")
        transport.onStderr(frame.bytes as number)
        return
      case "stream.exit": {
        const code = frame.code
        const signal = frame.signal
        if (!(code === null || Number.isInteger(code)) || !(signal === null || clean(signal, 32))) return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "bad frame")
        session.streams.delete(streamId)
        transport.finish()
        transport.notifyExit(code as number | null, signal as string | null)
        return
      }
      case "stream.failed": {
        const error = frame.error
        if (!isRecord(error) || !clean(error.code, 64)) return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "bad frame")
        session.streams.delete(streamId)
        transport.finish()
        if (error.code === DAEMON_STREAM_ERROR.FRAME_TOO_LARGE) transport.notifyFrameTooLarge()
        else if (error.code === DAEMON_STREAM_ERROR.TOO_MANY_STREAMS) transport.notifyBusy()
        else transport.notifySpawnFailed()
        return
      }
      default:
        return this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "bad frame")
    }
  }

  private ingest(session: Session, input: unknown) {
    if (!session.hello?.healthV1 && input && typeof input === "object" && "health" in input) return
    const sample = session.device?.ingest(input, this.now())
    if (sample) session.load = { running: sample.running, queued: sample.queued, at: sample.sampledAt }
    return sample
  }

  private onRpcResult(session: Session, frame: Frame): void {
    const { id } = frame
    if (typeof id !== "string" || session.abandoned.has(id)) return
    const rpc = session.rpcs.get(id)
    if (!rpc) {
      if (!session.device && session.rpcs.size && frame.t === "rpc.result")
        this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "bad frame")
      return
    }
    const now = this.now()
    if (rpc.command) {
      const parsed = proof.safeParse(frame.receipt)
      if (!parsed.success || parsed.data.session !== rpc.command.session ||
          parsed.data.generation !== rpc.command.generation ||
          parsed.data.seq !== rpc.command.seq || now >= rpc.command.expiresAt) return
      if (frame.t === "rpc.accepted") {
        if (!rpc.accepted) this.history.accept(id, now)
        rpc.accepted = true
        return
      }
      if (frame.ok === true && !rpc.accepted) return
    } else if (frame.t === "rpc.accepted") return
    session.rpcs.delete(id)
    clearTimeout(rpc.timer)
    this.abandon(session, id)
    if (frame.ok === true) {
      if (rpc.method === "refreshTelemetry" && (!isRecord(frame.result) ||
          typeof frame.result.sampledAt !== "number" || frame.result.sampledAt < (rpc.command?.issuedAt ?? now) - CLOCK_TOLERANCE_MS ||
          !this.ingest(session, frame.result))) {
        this.history.finish(id, "failed", now)
        return rpc.reject(new DaemonHubError(DAEMON_RPC_ERROR.FAILED))
      }
      if (!this.history.finish(id, "succeeded", now)) return rpc.reject(new DaemonHubError(DAEMON_RPC_ERROR.FAILED))
      return rpc.resolve(frame.result)
    }
    if (frame.ok === false && isRecord(frame.error) && clean(frame.error.code, 64)) {
      const beforeStart = rpc.command && !rpc.accepted
      this.history.finish(id, frame.error.code === DAEMON_RPC_ERROR.TIMEOUT
        ? (beforeStart ? "expired" : "unknown") : beforeStart ? "rejected" : "failed", now)
      if (frame.error.code === DAEMON_RPC_ERROR.TIMEOUT) this.queryReceipts(session)
      // Only a local, unsent request may signal BUSY. Retrying a peer's
      // response under a fresh command ID could repeat a completed write.
      const code = frame.error.code === DAEMON_RPC_ERROR.BUSY ? DAEMON_RPC_ERROR.FAILED : frame.error.code
      return rpc.reject(new DaemonHubError(code))
    }
    this.history.finish(id, "unknown", now)
    this.closeSession(session, DAEMON_CLOSE.BAD_FRAME, "bad frame")
    rpc.reject(new DaemonHubError(DAEMON_RPC_ERROR.OFFLINE))
  }

  private onUpdateFrame(session: Session, frame: Frame): void {
    const update = session.update
    if (update === null || update.waiter === null) return
    if (update.pulling) {
      if (frame.transferId !== update.transferId) return
      if (frame.t === "update.progress") {
        const bytes = frame.received
        if (typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes > update.received && bytes <= update.total) {
          update.received = bytes
          update.waiter.timer.refresh()
        }
        return
      }
      if (frame.t !== "update.ready" && frame.t !== "update.resume") return
    } else if (typeof frame.t !== "string" || !UPDATE_ANSWERS.has(frame.t)) return
    const waiter = update.waiter
    update.waiter = null
    clearTimeout(waiter.timer)
    waiter.resolve(frame)
  }
}

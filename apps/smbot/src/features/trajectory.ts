/**
 * 会话执行轨迹（records/trajectory.jsonl）：一回合一行，含 Pi 工具过程与推送。
 *
 * 设计要点（SPEC §3.1）：
 * - AsyncLocalStorage 把「当前回合」从 orchestrator 带到 AgentService / Pi 事件 / Messenger，
 *   各层无需层层传参即可补写同一条轨迹；
 * - 回合结束（含异常）在 finally 里落一行 kind="turn"；纯跳过路径可落 kind="skip"；
 *   回合之外的出站（定时/巡检/HTTP /send 等推送）落独立的 kind="push" 行；
 * - 所有文本统一脱敏（出站过滤 + secrets 打码）+ 截断：单行 ≤16KB、steps ≤40、
 *   args/result ≤300 字、正文 ≤2000 字，thinking 只累计字符数绝不落原文；
 * - Agent 标识按后端落盘：ACP 回合只写 agentBackend="acp" 与 agentId（本机登记的 Agent），
 *   远端 agent 的会话 id（行级 agentSessionId 与步骤 sessionId）一律不落盘；
 *   Pi 等本机后端的会话 id 照旧保留；
 * - 任何序列化/写盘失败只记日志，绝不外冒影响回复（非阻塞）。
 *
 * 该文件只做「新增」，不改 chat.jsonl / questions.jsonl 语义。
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { randomBytes } from "node:crypto"
import { appendFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import type { DataMode } from "../paths.js"
import { log, nowText } from "../logger.js"
import { sanitizeOutbound } from "./outbound-filter.js"

/** 轨迹文件名（records 目录下）。 */
export const TRAJECTORY_NAME = "trajectory.jsonl"
/** 单行字节上限：超过则按降级阶梯裁剪，绝不写超长行。 */
export const TRAJECTORY_MAX_LINE_BYTES = 16 * 1024
const MAX_STEPS = 40
const MAX_RAW_STEPS = 200
const MAX_FIELD_CHARS = 300
const MAX_BODY_CHARS = 2000
const MAX_REPLIES = 20
const MAX_SESSION_BINDINGS = 64
const MAX_AGENT_ID_CHARS = 64
const SESSION_TURN_TTL_MS = 5 * 60 * 1000
const REDACTION_FALLBACK = "（内部内容已过滤）"

export type TrajectoryKind = "turn" | "skip" | "push"
export type TrajectoryRole = "admin" | "team" | "guest"
export type TrajectoryBackend = "pi" | "acp" | "print" | "codeagent" | "none"
export type TrajectoryOutcome =
  | "replied"
  | "silent"
  | "buffered"
  | "denied"
  | "duplicate"
  | "loop_guard"
  | "cancelled"
  | "reset"
  | "queued"
  | "failed"
export type TrajectoryStepKind = "agent_start" | "agent_end" | "assistant" | "tool_start" | "tool_end" | "router" | "note"

/** 一步：Pi 工具调用/助手消息/路由/说明（args/result/text 均已脱敏截断）。 */
export interface TrajectoryStep {
  at: string
  kind: TrajectoryStepKind
  tool?: string
  args?: string
  result?: string
  isError?: boolean
  durationMs?: number
  sessionId?: string
  text?: string
}

export interface TrajectoryInbound {
  text?: string
  quoted?: string
  msgId?: string
  senderName?: string
}

export interface TrajectoryOutbound {
  sent: boolean
  text?: string
  fromKb?: boolean
  error?: string
  replies?: string[]
}

export interface TrajectoryAgent {
  accepted?: boolean
  error?: string
  timedOut?: boolean
  aborted?: boolean
  stopReason?: string
  durationMs?: number
  usage?: Record<string, number>
  thinkingChars?: number
}

/** 一行轨迹（kind="turn"/"skip" 为回合行，kind="push" 为推送行）。 */
export interface TrajectoryLine {
  ts: string
  ts_epoch: number
  kind: TrajectoryKind
  turnId: string
  runId?: string
  convKey: string
  chatKey?: string
  sceneKey?: string | null
  agentSlot?: string | null
  /** Agent 后端（SPEC 枚举）；ACP 回合恒为 "acp"。 */
  agentBackend?: TrajectoryBackend
  /** ACP 回合的 Agent ID（本机登记标识）；非 ACP 回合不写。 */
  agentId?: string
  /** 本机 Agent 运行时的会话 id（Pi 等）；ACP 回合一律不写。 */
  agentSessionId?: string
  person: string
  groupId?: string
  role?: TrajectoryRole | null
  isPrivate: boolean
  inbound?: TrajectoryInbound
  intent?: string
  outbound?: TrajectoryOutbound
  agent?: TrajectoryAgent
  steps?: TrajectoryStep[]
  outcome?: TrajectoryOutcome
  error?: string
  durationMs?: number
  source?: string
}

/** withTurn 的入参：一条入站消息的身份/来源信息。 */
export interface TurnSeed {
  convKey: string
  person: string
  groupId?: string
  chatKey?: string
  role?: TrajectoryRole | null
  isPrivate?: boolean
  inbound?: TrajectoryInbound
  runId?: string
  source?: string
  /** 纯跳过路径用 "skip"（默认 "turn"）。 */
  kind?: "turn" | "skip"
}

/** 回合内可变状态：各层通过 getTrajectory().current() 补写。 */
export interface TurnState {
  readonly turnId: string
  readonly startedAt: number
  kind: "turn" | "skip"
  convKey: string
  person: string
  groupId?: string
  chatKey?: string
  role?: TrajectoryRole | null
  isPrivate: boolean
  runId?: string
  source?: string
  inbound?: TrajectoryInbound
  intent?: string
  outbound?: TrajectoryOutbound
  agent?: TrajectoryAgent
  steps: TrajectoryStep[]
  outcome?: TrajectoryOutcome
  error?: string
  sceneKey?: string | null
  agentSlot?: string | null
  agentBackend?: TrajectoryBackend
  /** 仅当回合是 ACP 回合（见 isAcpMeta）时有值；回合回到其它本机后端时清空。 */
  agentId?: string
  /** 只保存本机 Agent 运行时的会话 id；ACP 结果的 sessionId 从不写入这里。 */
  agentSessionId?: string
  /** 内部：最近一次 agent.ask 的会话键（拼 agentSlot 用）。 */
  agentKey?: string
  /** 内部：Pi 工具开始时间（toolCallId/toolName → ms），用于算 durationMs。 */
  toolStarts: Map<string, number>
  /** 内部：已落盘标记，迟到事件不再补写。 */
  closed: boolean
}

export interface NoteReplyOptions {
  fromKb?: boolean
  sent?: boolean
  error?: string
  /** true：Messenger 分片/单条发送的回调（只进 replies）；false/缺省：最终回复全文。 */
  chunk?: boolean
  via?: "sendText" | "quoteReply" | "userReply" | "reply" | "emoji" | string
}

export interface NoteAgentStartMeta {
  key: string
  kind?: string
}

export interface NoteAgentResultMeta {
  backend?: string
  /** ACP 回合的 Agent ID（本机登记标识）；只有结果按 ACP 处理时才落盘。 */
  agentId?: string
  /**
   * 本机 Agent 运行时的会话 id（Pi 等），照旧落盘。
   * ACP 结果里它是远端 agent 的会话标识，只在进程内续用：既不保存也不绑定，绝不落盘。
   */
  sessionId?: string
  accepted?: boolean
  error?: string
  durationMs?: number
  usage?: Record<string, unknown>
}

export interface RecordPushMeta {
  convKey: string
  person?: string
  groupId?: string
  text: string
  sent?: boolean
  error?: string
  source?: string
  agentBackend?: string
}

export interface TrajectoryRecorderOptions {
  recordsDir: string
  baseDir: string
  dataMode: DataMode
  env?: NodeJS.ProcessEnv
  now?: () => number
}

// ── 小工具 ──────────────────────────────────────────────────────────────

const SECRET_PLACEHOLDER = "（敏感内容已打码）"
const SECRET_SHAPES: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /Bearer\s+[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/gi,
  /\b[0-9a-fA-F]{32,}\b/g,
  /\b[A-Za-z0-9+/]{40,}={0,2}/g,
]
const SECRET_ASSIGN = /((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)\S+/gi

/** secrets 打码（与 admin/sessions 同款规则，管理面之外单独复制一份，避免写侧依赖只读模块）。 */
function redactSecrets(text: string): string {
  let out = text
  for (const re of SECRET_SHAPES) out = out.replace(re, SECRET_PLACEHOLDER)
  return out.replace(SECRET_ASSIGN, (_m, head: string) => `${head}${SECRET_PLACEHOLDER}`)
}

/** 按字符截断，附截断标记（避免读侧误以为内容完整）。 */
function clip(text: string, max: number): string {
  const s = text ?? ""
  if (max <= 0) return ""
  if (s.length <= max) return s
  return `${s.slice(0, max)}…(截断)`
}

function errorText(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`
  if (typeof err === "string") return err
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

/** Agent 后端名 → SPEC 枚举（pi/acp/print 原样，http/sdk/sdk+print 归为 codeagent）。 */
export function trajectoryBackend(raw?: string): TrajectoryBackend | undefined {
  const b = String(raw ?? "").toLowerCase()
  if (!b) return undefined
  if (b === "pi") return "pi"
  if (b === "acp") return "acp"
  if (b === "print") return "print"
  if (b === "none") return "none"
  if (b.startsWith("http") || b.startsWith("sdk") || b === "codeagent") return "codeagent"
  if (b.startsWith("fallback")) return "codeagent"
  return undefined
}

/**
 * 落盘口径的 ACP 判定（与读侧 admin/sessions 的 isAcpTurn 同款从宽）：后端为 acp，或带 Agent ID。
 * 一旦算作 ACP，会话 id（行级 agentSessionId 与步骤 sessionId）都按远端 agent 的会话标识处理，不落盘。
 */
function isAcpMeta(backend: string | undefined, agentId: string | undefined): boolean {
  return backend === "acp" || Boolean(agentId)
}

/** 推送目标 → convKey：纯数字（群 id，现网 9 位如 490481024）用 group_，其余（工号 h00914276 等）按私聊 dm_。 */
export function pushConvKey(target: string): string {
  const t = String(target ?? "").trim()
  if (!t) return "dm_unknown"
  return /^\d+$/.test(t) ? `group_${t}` : `dm_${t}`
}

function compactUsage(u: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "reasoning"]) {
    const v = u[key]
    if (typeof v === "number" && Number.isFinite(v)) out[key] = v
  }
  return out
}

function newTurnId(): string {
  return randomBytes(6).toString("hex")
}

function newPushId(): string {
  return `p_${randomBytes(6).toString("hex")}`
}

function str(v: unknown): string {
  return typeof v === "string" ? v : ""
}

function record(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

// ── 记录器 ──────────────────────────────────────────────────────────────

export class TrajectoryRecorder {
  /** records 目录（与 chat.jsonl/questions.jsonl 同目录）。 */
  readonly dir: string
  /** protocol 轨迹文件绝对路径。 */
  readonly file: string
  readonly dataMode: DataMode
  private readonly baseDir: string
  private readonly clock: () => number
  private readonly roots: string[]
  private readonly enabled: boolean
  private readonly als = new AsyncLocalStorage<TurnState>()
  private readonly sessions = new Map<string, { state: TurnState; at: number }>()
  private dead = false

  constructor(opts: TrajectoryRecorderOptions) {
    this.dir = opts.recordsDir
    this.file = path.join(opts.recordsDir, TRAJECTORY_NAME)
    this.dataMode = opts.dataMode
    this.baseDir = opts.baseDir
    this.clock = opts.now ?? (() => Date.now())
    this.roots = [opts.baseDir].filter(Boolean)
    const flag = String(opts.env?.SMBOT_TRAJECTORY ?? "").toLowerCase()
    this.enabled = !(flag === "0" || flag === "off" || flag === "false" || flag === "disabled")
  }

  /** 当前回合上下文（无回合或已落盘时返回 undefined）。 */
  current(): TurnState | undefined {
    const st = this.als.getStore()
    return st && !st.closed ? st : undefined
  }

  /**
   * 在一个回合上下文中执行 fn：正常/异常都在 finally 落一行 kind="turn"。
   * 异常会向上抛给 safeHandle（由它回错误回执），但轨迹里先记 outcome=failed。
   */
  async withTurn<T>(seed: TurnSeed, fn: () => Promise<T>): Promise<T> {
    if (this.dead || !this.enabled) return fn()
    const state = this.newTurn(seed)
    try {
      return await this.als.run(state, fn)
    } catch (e) {
      state.error = state.error ?? clip(this.clean(errorText(e)), MAX_FIELD_CHARS)
      if (!state.outcome) state.outcome = "failed"
      throw e
    } finally {
      try {
        this.flush(state)
      } catch (e) {
        log("轨迹", `落盘失败: ${errorText(e)}`)
      }
    }
  }

  noteOutcome(o: TrajectoryOutcome): void {
    const st = this.current()
    if (!st) return
    // 已判定失败（超时/异常）的回合不允许被后续「已有出站」覆盖成成功
    if (st.outcome === "failed" && o !== "failed") return
    st.outcome = o
  }

  noteIntent(intent: string): void {
    const st = this.current()
    if (!st) return
    const text = clip(this.clean(intent), 64)
    st.intent = text
    this.pushStep(st, { kind: "router", text })
  }

  noteError(err: unknown): void {
    const st = this.current()
    if (!st) return
    st.error = clip(this.clean(errorText(err)), MAX_FIELD_CHARS)
    if (!st.outcome) st.outcome = "failed"
  }

  /**
   * 记一条出站：
   * - chunk=true（Messenger 回调，分片/单条）：进 outbound.replies，sent 取或；
   * - 否则（orchestrator 的最终回复全文）：写 outbound.text，可带 fromKb；
   * - via="emoji"：表情回执只留一步说明，不污染回复文本。
   */
  noteReply(text: string, opts: NoteReplyOptions = {}): void {
    const st = this.current()
    if (!st) return
    if (opts.via === "emoji") {
      if (opts.sent === false) {
        const ob = (st.outbound ??= { sent: false })
        ob.error = ob.error ?? "emoji_failed"
      }
      this.pushStep(st, { kind: "note", text: opts.sent === false ? "emoji_failed" : "emoji_sent" })
      return
    }
    const body = clip(this.clean(text), MAX_BODY_CHARS)
    const ob = (st.outbound ??= { sent: false })
    if (opts.sent !== undefined) ob.sent = ob.sent || opts.sent
    if (opts.error) ob.error = clip(this.clean(opts.error), MAX_FIELD_CHARS)
    if (opts.fromKb !== undefined) ob.fromKb = opts.fromKb
    if (opts.chunk) {
      const arr = (ob.replies ??= [])
      if (body && arr[arr.length - 1] !== body && arr.length < MAX_REPLIES) arr.push(body)
    } else {
      ob.text = body
      // 回合内发送回调已把同一段全文（单条/单片）写进 replies：全文再记一次会导致
      // 详情里「正文 + 连续回复 1 条：同一段全文」重复展示，故等价时清掉。
      // 多片回复必须保留（正文是全文，replies 是实际分片）。
      if (body && ob.replies?.length === 1 && ob.replies[0] === body) ob.replies = undefined
    }
  }

  /** agent 调用开始：记会话键/槽位，落一步 agent_start。 */
  noteAgentStart(meta: NoteAgentStartMeta): void {
    const st = this.current()
    if (!st) return
    const key = clip(this.clean(meta.key), 200)
    st.agentKey = key
    st.sceneKey = key
    if (st.agentBackend) st.agentSlot = `${st.agentBackend}:${key}`
    this.pushStep(st, {
      kind: "agent_start",
      text: meta.kind ? clip(this.clean(meta.kind), 32) : undefined,
      sessionId: st.agentSessionId,
    })
  }

  /** agent 调用结果：accepted/error/耗时/用量；超时与中止单独标记，绝不当作成功空回复。 */
  noteAgentResult(meta: NoteAgentResultMeta): void {
    const st = this.current()
    if (!st) return
    const backend = trajectoryBackend(meta.backend)
    // ACP 结果从宽认定：后端标为 acp，或带 Agent ID（只有 ACP 路径会给出）。
    const agentId = clip(this.clean(str(meta.agentId)), MAX_AGENT_ID_CHARS)
    const acp = isAcpMeta(backend, agentId)
    if (acp) {
      st.agentBackend = "acp"
      st.agentId = agentId || undefined
    } else if (backend) {
      // 回合回到本机后端：这一行不再属于 ACP，Agent ID 一并清掉
      st.agentBackend = backend
      st.agentId = undefined
    }
    if (st.agentBackend && st.agentKey) st.agentSlot = `${st.agentBackend}:${st.agentKey}`
    // ACP 结果的 sessionId 是远端 agent 的会话标识：不保存、不绑定；落盘时整行也不带任何会话 id。
    if (meta.sessionId && !acp) {
      st.agentSessionId = clip(this.clean(meta.sessionId), 200)
      this.bindSession(st.agentSessionId, st)
    }
    const ag = (st.agent ??= {})
    if (meta.accepted !== undefined) ag.accepted = meta.accepted
    if (meta.durationMs !== undefined && Number.isFinite(meta.durationMs)) {
      ag.durationMs = Math.max(0, Math.round(meta.durationMs))
    }
    if (meta.usage) {
      const u = compactUsage(meta.usage)
      if (Object.keys(u).length) ag.usage = u
    }
    if (meta.error) {
      ag.error = clip(this.clean(meta.error), MAX_FIELD_CHARS)
      if (meta.error === "timeout") ag.timedOut = true
      else if (meta.error === "aborted" || meta.error === "cancelled") ag.aborted = true
      else if (meta.accepted) ag.aborted = true
      if (!st.outcome) st.outcome = "failed"
    }
  }

  /**
   * Pi 事件 → 轨迹步骤。优先当前回合；否则按 sessionId 找最近 5 分钟内的回合；
   * 都没有就丢弃（不产生无主行）。
   * ACP 回合没有 Pi 会话：步骤照记，但落盘时不带 sessionId（见 buildLine）。
   */
  notePiEvent(sessionId: string, event: unknown): void {
    if (this.dead || !this.enabled) return
    try {
      this.handlePiEvent(String(sessionId ?? ""), event)
    } catch (e) {
      log("轨迹", `Pi 事件忽略: ${errorText(e)}`)
    }
  }

  /** 回合之外的推送（定时/巡检/HTTP /send 等）：独立一行 kind="push"。 */
  recordPush(meta: RecordPushMeta): void {
    if (this.dead || !this.enabled) return
    const ts = this.clock()
    const line: TrajectoryLine = {
      ts: nowText(new Date(ts)),
      ts_epoch: ts,
      kind: "push",
      turnId: newPushId(),
      convKey: meta.convKey || (meta.groupId ? pushConvKey(meta.groupId) : "dm_unknown"),
      person: clip(this.clean(meta.person ?? ""), 100),
      groupId: meta.groupId ? clip(this.clean(meta.groupId), 100) : undefined,
      role: null,
      isPrivate: !meta.groupId,
      outbound: {
        sent: Boolean(meta.sent),
        text: clip(this.clean(meta.text), MAX_BODY_CHARS),
        error: meta.error ? clip(this.clean(meta.error), MAX_FIELD_CHARS) : undefined,
      },
      source: meta.source ?? "outbound",
      agentBackend: trajectoryBackend(meta.agentBackend),
      durationMs: 0,
    }
    this.writeWithShrink(line)
  }

  /** 关停：后续写入/事件一律忽略。 */
  close(): void {
    this.dead = true
    this.sessions.clear()
    if (singleton === this) singleton = null
  }

  // ── 内部 ──

  private newTurn(seed: TurnSeed): TurnState {
    const startedAt = this.clock()
    const groupId = seed.groupId ? clip(this.clean(seed.groupId), 100) : undefined
    return {
      turnId: newTurnId(),
      startedAt,
      kind: seed.kind ?? "turn",
      convKey: clip(this.clean(seed.convKey), 200) || "unknown",
      person: clip(this.clean(seed.person), 100),
      groupId,
      chatKey: seed.chatKey ? clip(this.clean(seed.chatKey), 200) : undefined,
      role: seed.role ?? null,
      isPrivate: seed.isPrivate ?? !groupId,
      runId: seed.runId,
      source: seed.source,
      inbound: seed.inbound
        ? {
            text: seed.inbound.text !== undefined ? clip(this.clean(seed.inbound.text), MAX_BODY_CHARS) : undefined,
            quoted: seed.inbound.quoted ? clip(this.clean(seed.inbound.quoted), MAX_BODY_CHARS) : undefined,
            msgId: seed.inbound.msgId ? clip(this.clean(seed.inbound.msgId), 80) : undefined,
            senderName: seed.inbound.senderName ? clip(this.clean(seed.inbound.senderName), 80) : undefined,
          }
        : undefined,
      steps: [],
      toolStarts: new Map(),
      closed: false,
    }
  }

  private flush(state: TurnState): void {
    if (state.closed) return
    state.closed = true
    this.writeWithShrink(this.buildLine(state))
  }

  private buildLine(state: TurnState): TrajectoryLine {
    const ts = this.clock()
    // ACP 回合：远端 agent 的会话标识绝不落盘 —— 行级 agentSessionId 与每一步的 sessionId 都不写。
    // 同回合更早的其它调用留下的会话 id 也不保留：整行以后端为准（读侧对 ACP 回合同样不输出会话 id）。
    const acp = isAcpMeta(state.agentBackend, state.agentId)
    const steps = this.trimSteps(state).map((step) => (acp ? { ...step, sessionId: undefined } : step))
    return {
      ts: nowText(new Date(ts)),
      ts_epoch: ts,
      kind: state.kind,
      turnId: state.turnId,
      runId: state.runId,
      convKey: state.convKey,
      chatKey: state.chatKey,
      sceneKey: state.sceneKey ?? null,
      agentSlot: state.agentSlot ?? null,
      agentBackend: state.agentBackend,
      agentId: acp ? state.agentId : undefined,
      agentSessionId: acp ? undefined : state.agentSessionId,
      person: state.person,
      groupId: state.groupId,
      role: state.role ?? null,
      isPrivate: state.isPrivate,
      inbound: state.inbound,
      intent: state.intent,
      outbound: state.outbound,
      agent: state.agent,
      steps: steps.length ? steps : undefined,
      outcome: state.outcome ?? this.inferOutcome(state),
      error: state.error,
      durationMs: Math.max(0, Math.round(ts - state.startedAt)),
      source: state.source,
    }
  }

  private inferOutcome(state: TurnState): TrajectoryOutcome {
    if (state.outbound?.sent) return "replied"
    if (state.agent?.error || state.error) return "failed"
    if (state.agent?.timedOut || state.agent?.aborted) return "failed"
    return "silent"
  }

  private trimSteps(state: TurnState): TrajectoryStep[] {
    const steps = state.steps
    if (steps.length <= MAX_STEPS) return steps
    return [
      ...steps.slice(0, MAX_STEPS - 1),
      { at: nowText(new Date(this.clock())), kind: "note", text: `steps_truncated(${steps.length})` },
    ]
  }

  private pushStep(state: TurnState, step: Omit<TrajectoryStep, "at">): void {
    if (state.closed || this.dead) return
    if (state.steps.length >= MAX_RAW_STEPS) return
    state.steps.push({ at: nowText(new Date(this.clock())), ...step })
  }

  private clean(text: string): string {
    const s = String(text ?? "")
    if (!s) return ""
    let out = s
    try {
      out = sanitizeOutbound(s, { roots: this.roots, fallback: REDACTION_FALLBACK }).text
    } catch {
      // 过滤失败也继续走 secrets 打码，绝不因此丢整条轨迹
    }
    return redactSecrets(out).trim()
  }

  private bindSession(sessionId: string, state: TurnState): void {
    if (!sessionId) return
    this.pruneSessions()
    this.sessions.set(sessionId, { state, at: this.clock() })
  }

  private pruneSessions(): void {
    const now = this.clock()
    for (const [k, v] of this.sessions) {
      if (v.state.closed || now - v.at > SESSION_TURN_TTL_MS) this.sessions.delete(k)
    }
    while (this.sessions.size >= MAX_SESSION_BINDINGS) {
      const first = this.sessions.keys().next()
      if (first.done) break
      this.sessions.delete(first.value)
    }
  }

  private resolveTurn(sessionId: string): TurnState | undefined {
    const cur = this.current()
    if (cur) {
      if (sessionId) this.bindSession(sessionId, cur)
      return cur
    }
    if (!sessionId) return undefined
    const bound = this.sessions.get(sessionId)
    if (!bound) return undefined
    if (bound.state.closed || this.clock() - bound.at > SESSION_TURN_TTL_MS) {
      this.sessions.delete(sessionId)
      return undefined
    }
    return bound.state
  }

  private handlePiEvent(sessionId: string, event: unknown): void {
    const ev = record(event)
    if (!ev) return
    const type = str(ev.type)
    if (!type) return
    const state = this.resolveTurn(sessionId)
    if (!state) return
    switch (type) {
      case "tool_execution_start": {
        const tool = clip(this.clean(str(ev.toolName) || "tool"), 80)
        const callId = str(ev.toolCallId) || tool
        if (callId) state.toolStarts.set(callId, this.clock())
        const args = ev.args === undefined ? "" : this.argText(ev.args)
        this.pushStep(state, { kind: "tool_start", tool, args: args || undefined, sessionId: sessionId || undefined })
        return
      }
      case "tool_execution_end": {
        const tool = clip(this.clean(str(ev.toolName) || "tool"), 80)
        const callId = str(ev.toolCallId) || tool
        const started = callId ? state.toolStarts.get(callId) : undefined
        if (callId) state.toolStarts.delete(callId)
        const resultText = ev.result === undefined ? "" : this.argText(ev.result)
        this.pushStep(state, {
          kind: "tool_end",
          tool,
          result: resultText || undefined,
          isError: ev.isError === true,
          durationMs: started === undefined ? undefined : Math.max(0, this.clock() - started),
          sessionId: sessionId || undefined,
        })
        return
      }
      case "message_end": {
        const message = record(ev.message)
        if (!message || message.role !== "assistant") return
        const text = this.messageText(message)
        const thinking = this.thinkingChars(message)
        const ag = (state.agent ??= {})
        if (thinking) ag.thinkingChars = (ag.thinkingChars ?? 0) + thinking
        const stop = str(message.stopReason)
        if (stop) ag.stopReason = clip(this.clean(stop), 40)
        const usage = this.messageUsage(message)
        if (usage) ag.usage = usage
        if (text.trim()) this.pushStep(state, { kind: "assistant", text: clip(this.clean(text), MAX_FIELD_CHARS), sessionId: sessionId || undefined })
        return
      }
      case "turn_end": {
        const message = record(ev.message)
        if (!message) return
        const ag = (state.agent ??= {})
        const usage = this.messageUsage(message)
        if (usage) ag.usage = usage
        const stop = str(message.stopReason)
        if (stop) ag.stopReason = clip(this.clean(stop), 40)
        return
      }
      case "agent_end":
        this.pushStep(state, { kind: "agent_end", sessionId: sessionId || undefined })
        return
      default:
        // agent_start/agent_settled/queue_update/compaction_* 等不落步骤
        return
    }
  }

  /** 工具参数/结果 → 单行文本（脱敏 + 截断）。 */
  private argText(value: unknown): string {
    let text: string
    if (typeof value === "string") text = value
    else {
      try {
        text = JSON.stringify(value)
      } catch {
        text = String(value)
      }
    }
    return clip(this.clean(text), MAX_FIELD_CHARS)
  }

  private messageText(message: Record<string, unknown>): string {
    const parts = Array.isArray(message.content) ? message.content : []
    const out: string[] = []
    for (const p of parts) {
      const part = record(p)
      if (part && part.type === "text" && typeof part.text === "string") out.push(part.text)
    }
    return out.join("\n")
  }

  private thinkingChars(message: Record<string, unknown>): number {
    const parts = Array.isArray(message.content) ? message.content : []
    let n = 0
    for (const p of parts) {
      const part = record(p)
      if (part && part.type === "thinking" && typeof part.thinking === "string") n += part.thinking.length
    }
    return n
  }

  private messageUsage(message: Record<string, unknown>): Record<string, number> | undefined {
    const u = record(message.usage)
    if (!u) return undefined
    const compact = compactUsage(u)
    return Object.keys(compact).length ? compact : undefined
  }

  // ── 落盘（含 16KB 降级阶梯） ──

  private writeWithShrink(line: TrajectoryLine): void {
    if (this.dead || !this.enabled) return
    if (this.tryWrite(line)) return
    // ① steps 减半 + 截断说明
    const steps = line.steps ?? []
    if (steps.length > 1) {
      const keep = Math.max(1, Math.floor(steps.length / 2))
      const next: TrajectoryLine = {
        ...line,
        steps: [...steps.slice(0, keep), { at: nowText(new Date(this.clock())), kind: "note", text: `steps_truncated(${steps.length})` }],
      }
      if (this.tryWrite(next)) return
    }
    // ② 只留一条说明步骤
    if (steps.length) {
      const next: TrajectoryLine = {
        ...line,
        steps: [{ at: nowText(new Date(this.clock())), kind: "note", text: `steps_truncated(${steps.length})` }],
      }
      if (this.tryWrite(next)) return
      if (this.tryWrite({ ...line, steps: undefined })) return
    }
    // ③ 正文降级（正文 200 / 引用 64 / 回复保留最后两条）
    const inbound = line.inbound
      ? { ...line.inbound, text: clip(line.inbound.text ?? "", 200), quoted: clip(line.inbound.quoted ?? "", 64) }
      : undefined
    const outbound = line.outbound
      ? {
          ...line.outbound,
          text: line.outbound.text ? clip(line.outbound.text, 200) : undefined,
          replies: line.outbound.replies?.slice(-2).map((r) => clip(r, 200)),
        }
      : undefined
    const trimmed: TrajectoryLine = {
      ...line,
      inbound,
      outbound,
      error: line.error ? clip(line.error, 200) : undefined,
      intent: line.intent ? clip(line.intent, 64) : undefined,
    }
    if (this.tryWrite(trimmed)) return
    // ④ 最小行兜底：保证一条可定位的记录，绝不因超长而丢事件
    const minimal: TrajectoryLine = {
      ts: line.ts,
      ts_epoch: line.ts_epoch,
      kind: line.kind,
      turnId: line.turnId,
      convKey: line.convKey,
      person: line.person,
      isPrivate: line.isPrivate,
      outcome: line.outcome ?? "failed",
      error: "line_overflow",
      durationMs: line.durationMs,
    }
    this.writeRaw(JSON.stringify(minimal))
  }

  private tryWrite(obj: unknown): boolean {
    let text: string
    try {
      text = JSON.stringify(obj)
    } catch {
      return false
    }
    if (Buffer.byteLength(text, "utf8") > TRAJECTORY_MAX_LINE_BYTES) return false
    this.writeRaw(text)
    return true
  }

  private writeRaw(text: string): void {
    try {
      mkdirSync(this.dir, { recursive: true })
      appendFileSync(this.file, `${text}\n`, "utf8")
    } catch (e) {
      // 写失败非阻塞：会话与回复照常，只留一条日志
      log("轨迹", `写入失败(${this.file}): ${errorText(e)}`)
    }
  }
}

// ── 进程级单例（assemble 初始化，各层 getTrajectory() 取用） ──────────────

let singleton: TrajectoryRecorder | null = null

export function initTrajectory(opts: TrajectoryRecorderOptions): TrajectoryRecorder {
  singleton?.close()
  singleton = new TrajectoryRecorder(opts)
  return singleton
}

export function getTrajectory(): TrajectoryRecorder | null {
  return singleton
}

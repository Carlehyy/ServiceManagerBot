/**
 * 后台「会话记录」API（挂在 /api/admin 下，沿用 preHandler 的 Cookie / Bearer 登录校验）。
 *
 * 数据只读自已落盘的文件，绝不写库、绝不改表结构、不改 Pi runtime 持久化策略：
 * - smbot_sessions.db（session_map / idle）：node:sqlite DatabaseSync 以 readOnly 打开；
 * - records/trajectory.jsonl：读侧主来源（回合 + Pi 工具过程 + 推送），缺失时降级；
 * - records/chat.jsonl + questions.jsonl：补充仅存在于记录中的键，并为升级前的历史会话还原问答；
 * - logs/tool-audit.jsonl：按 conv_key 挂到会话详情（含旧键 p:/g: 等价）。
 *
 * 合并口径（SPEC §4.1/§4.2）：所有来源的键先经 resolveReadKey 归一成 convKey（dm_/group_，旧键 p:/g:
 * 与真实槽 pi:chat|dm_…|… 都能落回同一个会话），同一 convKey 只出一条：sources 取并集、
 * createdAt 取最早、lastActiveAt 取最晚；idle 只作「存在过」的兜底，不覆盖真实 hasSession。
 * 没有 trajectory 的历史数据用 chat + questions 按文本配对还原成 traceSource=legacy 的回合，
 * 不虚构执行过程（trace.available=false, coverage="replies"）。
 *
 * 隔离口径与 dm-history.ts 一致：chat/questions 行的键归一到该会话 convKey 且 normalizeId(sender)
 * 等于该会话人员，绝不跨人、绝不把群缓冲当该成员会话。所有文本出站前经 sanitizeOutbound 脱敏；
 * diagnostics 里的绝对路径是管理员诊断用的，按 SPEC 有意保留。
 */
import type { FastifyInstance } from "fastify"
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { effectiveRoleLists, resolveRole, type Role, type RoleLists } from "../acl/roles.js"
import { AUDIT_NAME } from "../agent/audit.js"
import { sanitizeOutbound } from "../features/outbound-filter.js"
import { LOGS_DIR_NAME, dataMode, recordsDir, runtimeDataPath, type DataMode } from "../paths.js"
import { normalizeId } from "../session/keys.js"
import { isDetailAllowed, isGroupLevel, resolveReadKey, type ReadKeyKind, type ResolvedReadKey } from "../session/read-key.js"
import type { AdminDeps } from "./routes.js"

// 兼容旧调用方：键归一化实现已移到 session/read-key.ts（读侧唯一口径）。
export { canonicalKey, equivalentKeys } from "../session/read-key.js"

/** 只读尾部字节上限：记录/审计文件会越来越大，不整读、不全文件扫描。 */
const TAIL_RECORDS_BYTES = 512 * 1024
const TAIL_TRAJECTORY_BYTES = 1024 * 1024
const TAIL_AUDIT_BYTES = 256 * 1024
const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 100
const UNRESOLVED_LIMIT = 50
/** tool-audit 里这几类只表示会话开启/上下文注入，不算「工具过程」。 */
const AUDIT_NON_TOOL = new Set(["session_start", "group_recent_context"])
const STEP_FIELD_CLIP = 600

const SOURCE_ORDER: SourceName[] = ["trajectory", "session_map", "idle", "chat", "questions"]

type SourceName = "trajectory" | "session_map" | "idle" | "chat" | "questions"

type TraceCoverage = "full" | "replies" | "none"

interface TraceInfo {
  available: boolean
  reason: string
  coverage: TraceCoverage
  steps: number
  notes: string[]
}

interface Counts {
  turns: number
  user: number
  bot: number
  tools: number
  errors: number
  approx: boolean
}

interface SessionMapRow {
  conv_key: string
  session_id: string
  kind: string
  created_at: number
  updated_at: number
  last_active_at: number
}

interface ChatRecord {
  at: number
  ts: string
  sender: string
  text: string
  quoted: string
  msgId: string
  answered: boolean | undefined
}

interface QaRecord {
  at: number
  ts: string
  sender: string
  question: string
  answer: string
  fromKb: boolean
}

interface TurnStep {
  kind: string
  tool: string
  args: string
  result: string
  /** assistant 文本步骤（写侧 trajectory 的 step.text；tool_audit 老路径没有，给空串）。 */
  text: string
  /** Pi 会话 id（写侧 trajectory 的 step.sessionId；老路径给空串）。 */
  sessionId: string
  isError: boolean
  at: number
  durationMs: number
}

interface TurnView {
  turnId: string
  kind: "turn" | "skip" | "push"
  at: number
  ts: string
  person: string
  role: Role | null
  convKey: string
  sceneKey: string
  agentSlot: string
  agentBackend: string
  agentSessionId: string
  runId: string
  intent: string
  outcome: string
  error: string
  durationMs: number
  inbound: { text: string; quoted: string; msgId: string }
  outbound: { text: string; sent: boolean; fromKb: boolean; error: string; replies: string[] }
  steps: TurnStep[]
  traceSource: "trajectory" | "legacy"
}

interface SessionItem {
  key: string
  convKey: string
  kind: ReadKeyKind
  person: string
  groupId: string
  role: Role | null
  createdAt: number
  updatedAt: number
  lastActiveAt: number
  source: string
  sources: SourceName[]
  hasSession: boolean
  sessionId: string
  agentSessionId: string
  agentSlot: string
  sceneKey: string
  agentBackend: string
  legacy: boolean
  counts: Counts
  lastQuestion: string
  lastAnswer: string
  lastOutcome: string
  trace: TraceInfo
  detailAllowed: boolean
}

interface MergeCount {
  turns: number
  user: number
  bot: number
  tools: number
  errors: number
}

interface MergedEntry {
  resolved: ResolvedReadKey
  sources: Set<SourceName>
  hasSession: boolean
  sessionId: string
  agentSessionId: string
  agentSlot: string
  sceneKey: string
  agentBackend: string
  legacy: boolean
  createdAt: number
  updatedAt: number
  lastActiveAt: number
  mapLastActive: number
  turns: TurnView[]
  chats: ChatRecord[]
  qas: QaRecord[]
  count: MergeCount
  lastQuestion: string
  lastQuestionAt: number
  lastAnswer: string
  lastAnswerAt: number
  lastOutcome: string
  lastTurnAt: number
  trajSteps: number
  truncated: boolean
}

interface FileDiag {
  name: string
  path: string
  exists: boolean
  size: number
  mtime: number
  windowBytes: number
  truncated: boolean
}

interface DbDiag {
  path: string
  exists: boolean
  size: number
  mtime: number
  error: string
}

interface Diagnostics {
  dataMode: DataMode
  recordsDir: string
  recordsDirLabel: string
  db: DbDiag
  records: FileDiag[]
  trajectory: { path: string; exists: boolean; size: number; lines: number }
  toolAudit: { path: string; exists: boolean; size: number; hasToolEvents: boolean }
  instanceStartedAt: number
  agentBackend: string
  limits: { pageSize: number; chatBytes: number; trajectoryBytes: number; toolAuditBytes: number }
  skipped: { sessionMapRows: number; recordsLines: number; systemEntries: number; unresolvedKeys: string[] }
}

interface ScanResult {
  entries: Map<string, MergedEntry>
  roleMap: RoleLists
  auditRows: Array<Record<string, unknown>>
  diagnostics: Diagnostics
}

/** 与 dm-history.ts 相同的尾部读取：只读文件尾部，控制内存。 */
function tailLines(file: string, maxBytes: number): string[] {
  if (!existsSync(file)) return []
  let fd = -1
  try {
    fd = openSync(file, "r")
    const size = fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    readSync(fd, buf, 0, buf.length, start)
    const lines = buf.toString("utf8").split(/\r?\n/)
    if (start > 0) lines.shift() // 首行可能被截断
    return lines.filter((l) => l.trim())
  } catch {
    return []
  } finally {
    if (fd >= 0) try { closeSync(fd) } catch { /* 已关闭 */ }
  }
}

function parseJsonl(lines: string[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const l of lines) {
    try {
      const v = JSON.parse(l) as unknown
      if (v && typeof v === "object" && !Array.isArray(v)) out.push(v as Record<string, unknown>)
    } catch { /* 跳过坏行 */ }
  }
  return out
}

function tsMs(ts: unknown): number {
  // 写侧时间有三种形态：epoch 毫秒（数字）、logger 的 "YYYY-MM-DD HH:mm:ss"（本地时区）、ISO 字符串。
  if (typeof ts === "number") return Number.isFinite(ts) ? ts : 0
  const v = Date.parse(String(ts ?? "").replace(" ", "T"))
  return Number.isFinite(v) ? v : 0
}

function fileStat(file: string): { exists: boolean; size: number; mtime: number } {
  try {
    const st = statSync(file)
    return { exists: true, size: st.size, mtime: Math.round(st.mtimeMs) }
  } catch {
    return { exists: false, size: 0, mtime: 0 }
  }
}

/** 取「最早的非 0 值」：trajectory/session_map/records 的 createdAt 谁最早用谁。 */
function earliest(a: number, b: number): number {
  if (a <= 0) return b
  if (b <= 0) return a
  return Math.min(a, b)
}

function asText(v: unknown): string {
  if (typeof v === "string") return v
  if (v == null) return ""
  return JSON.stringify(v) ?? ""
}

/** recordsDir 的对外标签：相对位置（区分开发副本/现网），绝不返回绝对路径。 */
function recordsDirLabel(mode: DataMode, configured: string): string {
  if (mode === "isolated") return "data/smbot-dev/records（开发隔离副本）"
  const rel = String(configured || "records").replace(/\\/g, "/").trim()
  if (!rel) return "records（现网）"
  if (/^[A-Za-z]:[\\/]/.test(rel) || rel.startsWith("/") || rel.startsWith("//")) {
    return "records_dir 已配置为绝对目录（已隐藏）（现网）"
  }
  return `${rel}（现网）`
}

/** 密钥/token 形态打码（sanitizeOutbound 只拦路径与措辞，这里补上凭据形态）：sk-…、AKIA…、Bearer 后的 JWT 三段、长十六进制/Base64 随机串、password/secret/token/api_key=… 的值。 */
const SECRET_PLACEHOLDER = "（敏感内容已打码）"
const SECRET_SHAPES: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /Bearer\s+[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/gi,
  /\b[0-9a-fA-F]{32,}\b/g,
  /\b[A-Za-z0-9+/]{40,}={0,2}/g,
]

function redactSecrets(text: string): string {
  let out = text
  for (const re of SECRET_SHAPES) out = out.replace(re, SECRET_PLACEHOLDER)
  return out.replace(
    /((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)\S+/gi,
    `$1${SECRET_PLACEHOLDER}`,
  )
}

/** 只读打开会话库；文件不存在或表缺失都返回空+error，绝不写库、绝不建表。 */
function readSessionsDb(file: string): { rows: SessionMapRow[]; idle: Map<string, number>; error: string } {
  const out = { rows: [] as SessionMapRow[], idle: new Map<string, number>(), error: "" }
  if (!existsSync(file)) return out
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(file, { readOnly: true })
    out.rows = db.prepare(
      "SELECT conv_key, session_id, kind, created_at, updated_at, last_active_at FROM session_map",
    ).all() as unknown as SessionMapRow[]
    const idleRows = db.prepare("SELECT conv_key, last_active_at FROM idle").all() as unknown as Array<{
      conv_key: string
      last_active_at: number
    }>
    for (const r of idleRows) {
      const key = String(r.conv_key ?? "").trim()
      if (key) out.idle.set(key, Math.round(Number(r.last_active_at) * 1000) || 0)
    }
  } catch (e) {
    out.error = e instanceof Error ? e.message : String(e)
    out.rows = []
    out.idle = new Map()
  } finally {
    try { db?.close() } catch { /* 已关闭 */ }
  }
  return out
}

export async function registerSessionsRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  const env = deps.env ?? process.env
  const mode: DataMode = deps.dataMode ?? dataMode(env)
  const configured = String(deps.loader.get("records_dir", "records") || "records")
  const dbFile = runtimeDataPath(deps.baseDir, "sessions_db", mode)
  const recsDir = recordsDir(deps.baseDir, mode, configured)
  const chatFile = path.join(recsDir, "chat.jsonl")
  const qaFile = path.join(recsDir, "questions.jsonl")
  const trajFile = path.join(recsDir, "trajectory.jsonl")
  const auditFile = path.join(deps.baseDir, LOGS_DIR_NAME, AUDIT_NAME)
  const recordsLabel = recordsDirLabel(mode, configured)
  const instanceStartedAt = deps.startedAt ? deps.startedAt.getTime() : 0
  const backendDefault = String(deps.agentBackend ?? "")

  /** 所有文本字段出站前脱敏：先抹 Windows 绝对路径/泄露措辞（roots 至少含 baseDir），再打码密钥/token 形态。 */
  const clean = (t: unknown): string => redactSecrets(sanitizeOutbound(String(t ?? ""), { roots: [deps.baseDir] }).text)

  const clip = (t: unknown, max = STEP_FIELD_CLIP): string => {
    const s = asText(t)
    return clean(s.length > max ? `${s.slice(0, max)}…` : s)
  }

  const roleOf = (person: string, lists: RoleLists): Role | null => (person ? resolveRole(person, lists) : null)

  const listNote =
    "会话按归一化键（dm_/group_）合并 session_map、idle、records/trajectory.jsonl 与历史 chat/questions 后展示；"
    + "默认隐藏后台系统条目（includeSystem=1 可看），counts.approx=true 表示只扫描了文件尾部。"

  const limitations = [
    "只读展示：不改库、不改 Pi 持久化策略，数据来自落盘文件与内存中的运行时状态。",
    "执行过程（turns/steps）来自 records/trajectory.jsonl；升级前的历史数据没有执行过程记录，仅还原问答。",
    "logs/tool-audit.jsonl 只反映权限判定，不代表完整工具过程；工具过程以 trajectory 的 steps 为准。",
    "trajectory/chat/questions 只读尾部窗口（1MB / 512KB / 512KB），counts.approx=true 表示统计可能不完整。",
    "群级历史键（g:{群} / group_{群}）没有人员归属，不展开成员内容；旧键 p:{工号} 已归并到 dm_{工号}。",
    "所有文本经脱敏（Windows 绝对路径、密钥/token 形态打码）。",
  ]

  /** 从 trajectory 行造一个回合（不含脱敏与角色；两者在输出前补）。 */
  const turnOf = (row: Record<string, unknown>, rr: ResolvedReadKey, lists: RoleLists): TurnView => {
    const at = Number(row.ts_epoch) || tsMs(row.ts)
    const rawKind = String(row.kind ?? "turn")
    const kind: TurnView["kind"] = rawKind === "push" ? "push" : rawKind === "skip" ? "skip" : "turn"
    const inbound = (row.inbound ?? {}) as Record<string, unknown>
    const outbound = (row.outbound ?? {}) as Record<string, unknown>
    const person = normalizeId(row.person ?? rr.person) || rr.person
    const personRole = roleOf(person, lists)
    const rowRole = String(row.role ?? "")
    const role: Role | null = personRole ?? (rowRole === "admin" || rowRole === "team" || rowRole === "guest" ? rowRole : null)
    const steps: TurnStep[] = []
    if (Array.isArray(row.steps)) {
      for (const s of row.steps) {
        if (!s || typeof s !== "object") continue
        const step = s as Record<string, unknown>
        steps.push({
          kind: String(step.kind ?? ""),
          tool: clip(step.tool),
          args: clip(step.args),
          result: clip(step.result),
          text: clip(step.text),
          sessionId: clean(step.sessionId ?? ""),
          isError: Boolean(step.isError),
          at: tsMs(step.at),
          durationMs: Number(step.durationMs) || 0,
        })
        if (steps.length >= 64) break
      }
    }
    const replies = Array.isArray(outbound.replies)
      ? outbound.replies.map((r) => clean(r)).filter((r) => r !== "")
      : []
    return {
      turnId: clean(row.turnId ?? ""),
      kind,
      at,
      ts: clean(row.ts ?? ""),
      person: clean(person),
      role,
      convKey: clean(rr.convKey),
      sceneKey: clean(row.sceneKey ?? rr.sceneKey ?? ""),
      agentSlot: clean(row.agentSlot ?? rr.agentSlot ?? ""),
      agentBackend: clean(row.agentBackend ?? rr.agentBackend ?? ""),
      agentSessionId: clean(row.agentSessionId ?? ""),
      runId: clean(row.runId ?? ""),
      intent: clip(row.intent),
      outcome: clean(row.outcome ?? ""),
      error: clip(row.error),
      durationMs: Number(row.durationMs) || 0,
      inbound: {
        text: clean(inbound.text ?? ""),
        quoted: clean(inbound.quoted ?? ""),
        msgId: clean(inbound.msgId ?? ""),
      },
      outbound: {
        text: clean(outbound.text ?? ""),
        sent: outbound.sent === undefined ? kind !== "skip" : Boolean(outbound.sent),
        fromKb: Boolean(outbound.fromKb),
        error: clean(outbound.error ?? ""),
        replies,
      },
      steps,
      traceSource: "trajectory",
    }
  }

  /** 升级前的历史会话：chat 的用户消息与 questions 的问答按文本配对还原成回合（不虚构步骤）。 */
  const legacyTurnsOf = (e: MergedEntry, lists: RoleLists): TurnView[] => {
    const out: TurnView[] = []
    const person = e.resolved.person
    const role = roleOf(person, lists)
    const used = e.qas.map(() => false)
    const emptyInbound = { text: "", quoted: "", msgId: "" }
    const emptyOutbound = { text: "", sent: false, fromKb: false, error: "", replies: [] as string[] }
    const base = {
      convKey: clean(e.resolved.convKey),
      sceneKey: clean(e.sceneKey),
      agentSlot: clean(e.agentSlot),
      agentBackend: clean(e.agentBackend || backendDefault),
      agentSessionId: "",
      runId: "",
      person: clean(person),
      role,
      traceSource: "legacy" as const,
    }
    for (const c of e.chats) {
      let matched: QaRecord | null = null
      const idx = e.qas.findIndex((q, i) => !used[i] && q.question.trim() === c.text.trim())
      if (idx >= 0) {
        used[idx] = true
        matched = e.qas[idx] ?? null
      }
      out.push({
        ...base,
        turnId: `legacy-${out.length + 1}`,
        kind: "turn",
        at: c.at || matched?.at || 0,
        ts: clean(c.ts || matched?.ts || ""),
        intent: "",
        outcome: matched ? "replied" : "",
        error: "",
        durationMs: 0,
        inbound: { text: clean(c.text), quoted: clean(c.quoted), msgId: clean(c.msgId) },
        outbound: matched
          ? { text: clean(matched.answer), sent: true, fromKb: matched.fromKb, error: "", replies: [] }
          : { ...emptyOutbound },
        steps: [],
      })
    }
    for (let i = 0; i < e.qas.length; i++) {
      if (used[i]) continue
      const qa = e.qas[i]
      if (!qa) continue
      out.push({
        ...base,
        turnId: `legacy-${out.length + 1}`,
        kind: "turn",
        at: qa.at,
        ts: clean(qa.ts),
        intent: "",
        outcome: "replied",
        error: "",
        durationMs: 0,
        inbound: { ...emptyInbound },
        outbound: { text: clean(qa.answer), sent: true, fromKb: qa.fromKb, error: "", replies: [] },
        steps: [],
      })
    }
    return out.sort((a, b) => (a.at === b.at ? 0 : a.at - b.at))
  }

  /** 追溯能力口径：齐 = 有 trajectory 且抓到步骤；只还原问答 = 只有历史记录或本回合没工具；none = 只有推送。 */
  const traceOf = (e: MergedEntry): TraceInfo => {
    if (e.turns.length > 0) {
      const steps = e.trajSteps
      if (e.count.user === 0 && e.count.bot === 0) {
        return { available: true, reason: "该条目只有跳过回合，没有实际问答", coverage: "none", steps, notes: [] }
      }
      if (e.count.user === 0 && e.count.bot > 0) {
        return { available: true, reason: "该条目只有外部推送，没有用户消息", coverage: "none", steps, notes: [] }
      }
      if (steps === 0) return { available: true, reason: "本回合没有工具调用", coverage: "replies", steps: 0, notes: [] }
      return { available: true, reason: "", coverage: "full", steps, notes: [] }
    }
    if (e.chats.length > 0 || e.qas.length > 0) {
      return { available: false, reason: "升级前的历史数据没有执行过程记录，仅还原问答", coverage: "replies", steps: 0, notes: [] }
    }
    if (e.hasSession) {
      return { available: false, reason: "该会话已有 Pi 会话映射，但还没有写入执行过程记录", coverage: "none", steps: 0, notes: [] }
    }
    return { available: false, reason: "没有该会话的落盘数据", coverage: "none", steps: 0, notes: [] }
  }

  const detailTraceOf = (e: MergedEntry | null): TraceInfo => {
    if (!e) return { available: false, reason: "没有该会话的落盘数据", coverage: "none", steps: 0, notes: [] }
    const t = traceOf(e)
    const notes: string[] = []
    if (e.turns.length > 0) {
      if (e.turns.some((x) => x.traceSource === "legacy")) notes.push("部分历史回合来自问答记录，没有执行过程")
    } else if (e.chats.length > 0 || e.qas.length > 0) {
      notes.push("问答已从 chat.jsonl / questions.jsonl 还原，不含 Pi 执行过程")
      notes.push("升级后产生的新会话才会带步骤明细")
    }
    if (e.truncated) notes.push("统计与明细受尾部窗口影响，可能不完整")
    return { ...t, notes }
  }

  const primarySource = (e: MergedEntry): string => {
    // 系统条目 / 无法识别的键先标类型来源，避免被 trajectory 行“抢走”来源徽标（前端按来源区分可展开性）。
    if (e.resolved.kind === "system") return "system"
    if (e.resolved.kind === "unknown") return "unknown"
    if (e.turns.length > 0) return "trajectory"
    if (e.sources.has("session_map")) return "session_map"
    if (e.sources.has("idle")) return "idle"
    if (e.sources.has("chat") || e.sources.has("questions")) return "records"
    return "records"
  }

  const itemOf = (e: MergedEntry, lists: RoleLists): SessionItem => {
    const hasTraj = e.turns.length > 0
    const legacyTurns = hasTraj ? [] : legacyTurnsOf(e, lists)
    const counts: Counts = hasTraj
      ? { ...e.count, approx: e.truncated }
      : {
          turns: legacyTurns.length,
          user: e.chats.length,
          bot: e.qas.length,
          tools: 0,
          errors: 0,
          approx: e.truncated,
        }
    return {
      key: clean(e.resolved.convKey),
      convKey: clean(e.resolved.convKey),
      kind: e.resolved.kind,
      person: clean(e.resolved.person),
      groupId: clean(e.resolved.groupId),
      role: roleOf(e.resolved.person, lists),
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
      lastActiveAt: e.lastActiveAt,
      source: primarySource(e),
      sources: SOURCE_ORDER.filter((s) => e.sources.has(s)),
      hasSession: e.hasSession,
      sessionId: clean(e.sessionId),
      agentSessionId: clean(e.agentSessionId || e.sessionId),
      agentSlot: clean(e.agentSlot),
      sceneKey: clean(e.sceneKey),
      agentBackend: clean(e.agentBackend || backendDefault),
      legacy: e.legacy,
      counts,
      lastQuestion: clean(e.lastQuestion),
      lastAnswer: clean(e.lastAnswer),
      lastOutcome: clean(e.lastOutcome),
      trace: traceOf(e),
      detailAllowed: isDetailAllowed(e.resolved),
    }
  }

  /** 一次扫描：把四类落盘来源按 convKey 合并成条目，同时产出诊断。 */
  const scan = (): ScanResult => {
    const roleMap = effectiveRoleLists(deps.loader.current)
    const dbStat = fileStat(dbFile)
    const chatStat = fileStat(chatFile)
    const qaStat = fileStat(qaFile)
    const trajStat = fileStat(trajFile)
    const auditStat = fileStat(auditFile)
    const dbRead = readSessionsDb(dbFile)
    const chatLines = tailLines(chatFile, TAIL_RECORDS_BYTES)
    const qaLines = tailLines(qaFile, TAIL_RECORDS_BYTES)
    const trajLines = tailLines(trajFile, TAIL_TRAJECTORY_BYTES)
    const auditLines = tailLines(auditFile, TAIL_AUDIT_BYTES)
    const chatRows = parseJsonl(chatLines)
    const qaRows = parseJsonl(qaLines)
    const trajRows = parseJsonl(trajLines)
    const auditRows = parseJsonl(auditLines)
    const chatTruncated = chatStat.exists && chatStat.size > TAIL_RECORDS_BYTES
    const qaTruncated = qaStat.exists && qaStat.size > TAIL_RECORDS_BYTES
    const trajTruncated = trajStat.exists && trajStat.size > TAIL_TRAJECTORY_BYTES

    const entries = new Map<string, MergedEntry>()
    const unresolved = new Set<string>()
    let droppedRecords = chatLines.length - chatRows.length + (qaLines.length - qaRows.length) + (trajLines.length - trajRows.length)
    let droppedSessionMap = 0

    const noteUnresolved = (rr: ResolvedReadKey): void => {
      if (rr.kind === "unknown" && rr.convKey) unresolved.add(rr.convKey)
    }

    const ensure = (rr: ResolvedReadKey): MergedEntry => {
      const existing = entries.get(rr.convKey)
      if (existing) {
        existing.legacy = existing.legacy || rr.legacy
        if (!existing.agentSlot && rr.agentSlot) existing.agentSlot = rr.agentSlot
        if (!existing.sceneKey && rr.sceneKey) existing.sceneKey = rr.sceneKey
        if (!existing.agentBackend && rr.agentBackend) existing.agentBackend = rr.agentBackend
        return existing
      }
      const created: MergedEntry = {
        resolved: rr,
        sources: new Set(),
        hasSession: false,
        sessionId: "",
        agentSessionId: "",
        agentSlot: rr.agentSlot,
        sceneKey: rr.sceneKey,
        agentBackend: rr.agentBackend,
        legacy: rr.legacy,
        createdAt: 0,
        updatedAt: 0,
        lastActiveAt: 0,
        mapLastActive: 0,
        turns: [],
        chats: [],
        qas: [],
        count: { turns: 0, user: 0, bot: 0, tools: 0, errors: 0 },
        lastQuestion: "",
        lastQuestionAt: 0,
        lastAnswer: "",
        lastAnswerAt: 0,
        lastOutcome: "",
        lastTurnAt: 0,
        trajSteps: 0,
        truncated: false,
      }
      entries.set(rr.convKey, created)
      return created
    }

    // 1) trajectory：读侧主来源（回合 + 工具过程 + 推送）。
    for (const row of trajRows) {
      const rr = resolveReadKey(row.convKey ?? row.chatKey)
      if (!rr.convKey) { droppedRecords += 1; continue }
      noteUnresolved(rr)
      const e = ensure(rr)
      e.sources.add("trajectory")
      e.truncated = trajTruncated
      const turn = turnOf(row, rr, roleMap)
      e.turns.push(turn)
      e.count.turns += 1
      if (turn.inbound.text) e.count.user += 1
      // 统一取 bot 文本：普通回合落 outbound.text，分条回复回合（重置/取消等早退）内容只在 replies 里。
      const botText = turn.outbound.text || turn.outbound.replies.join("\n\n")
      if (botText) e.count.bot += 1
      const toolStarts = turn.steps.filter((s) => s.kind === "tool_start").length
      e.count.tools += toolStarts
      e.trajSteps += turn.steps.length
      // 失败看发送结果/错误/结果判定，不看文本是否为空（分条回复回合的 outbound.text 本就为空）。
      const failed = turn.outbound.sent === false || Boolean(turn.error) || turn.outcome === "failed"
      if (failed) e.count.errors += 1
      if (turn.at > 0) {
        e.createdAt = earliest(e.createdAt, turn.at)
        e.updatedAt = Math.max(e.updatedAt, turn.at)
        e.lastActiveAt = Math.max(e.lastActiveAt, turn.at)
      }
      if (turn.agentSessionId) e.agentSessionId = turn.agentSessionId
      if (turn.agentSlot) e.agentSlot = turn.agentSlot
      if (turn.sceneKey) e.sceneKey = turn.sceneKey
      if (turn.agentBackend) e.agentBackend = turn.agentBackend
      if (turn.inbound.text && turn.at >= e.lastQuestionAt) {
        e.lastQuestion = turn.inbound.text
        e.lastQuestionAt = turn.at
      }
      if (botText && turn.at >= e.lastAnswerAt) {
        e.lastAnswer = botText
        e.lastAnswerAt = turn.at
      }
      if (turn.at >= e.lastTurnAt) {
        e.lastTurnAt = turn.at
        e.lastOutcome = turn.outcome
      }
    }

    // 2) session_map：真实 Pi 会话槽（pi:chat|dm_…|…）也归一到 dm_/group_。
    for (const row of dbRead.rows) {
      const rr = resolveReadKey(row.conv_key)
      if (!rr.convKey) { droppedSessionMap += 1; continue }
      noteUnresolved(rr)
      const e = ensure(rr)
      e.sources.add("session_map")
      const createdAt = Math.round(Number(row.created_at) * 1000) || 0
      const updatedAt = Math.round(Number(row.updated_at) * 1000) || 0
      const lastActiveAt = Math.round(Number(row.last_active_at) * 1000) || 0
      const sessionId = String(row.session_id ?? "").trim()
      e.createdAt = earliest(e.createdAt, createdAt)
      e.updatedAt = Math.max(e.updatedAt, updatedAt)
      e.lastActiveAt = Math.max(e.lastActiveAt, lastActiveAt)
      if (lastActiveAt >= e.mapLastActive) {
        e.mapLastActive = lastActiveAt
        if (sessionId) {
          e.hasSession = true
          e.sessionId = sessionId
        }
        if (rr.agentBackend) e.agentBackend = rr.agentBackend
        if (rr.agentSlot) e.agentSlot = rr.agentSlot
        if (rr.sceneKey) e.sceneKey = rr.sceneKey
      } else if (sessionId) {
        e.hasSession = true
      }
      e.resolved = { ...e.resolved, legacy: e.resolved.legacy || rr.legacy }
    }

    // 3) idle：只作存在过的兜底时间，不覆盖真实 hasSession。
    for (const [idleKey, lastActive] of dbRead.idle) {
      const rr = resolveReadKey(idleKey)
      if (!rr.convKey) { droppedSessionMap += 1; continue }
      noteUnresolved(rr)
      const e = ensure(rr)
      e.sources.add("idle")
      e.lastActiveAt = Math.max(e.lastActiveAt, lastActive)
      if (!e.hasSession) e.updatedAt = Math.max(e.updatedAt, lastActive)
    }

    // 4) 历史 chat/questions：按 convKey 归一，并按人员隔离（群缓冲绝不跨人）。
    for (const row of chatRows) {
      const rr = resolveReadKey(row.chatKey)
      if (!rr.convKey) { droppedRecords += 1; continue }
      noteUnresolved(rr)
      const text = String(row.content ?? "")
      if (!text.trim()) continue
      const sender = normalizeId(row.sender)
      if (rr.person && sender !== rr.person) continue
      const e = ensure(rr)
      e.sources.add("chat")
      e.truncated = e.truncated || chatTruncated
      const at = tsMs(row.ts)
      e.createdAt = earliest(e.createdAt, at)
      e.updatedAt = Math.max(e.updatedAt, at)
      e.lastActiveAt = Math.max(e.lastActiveAt, at)
      e.chats.push({
        at,
        ts: String(row.ts ?? ""),
        sender: String(row.sender ?? ""),
        text,
        quoted: String(row.quoted ?? ""),
        msgId: String(row.msgId ?? ""),
        answered: typeof row.answered === "boolean" ? row.answered : undefined,
      })
      if (at >= e.lastQuestionAt) {
        e.lastQuestion = text
        e.lastQuestionAt = at
      }
    }
    for (const row of qaRows) {
      const rr = resolveReadKey(row.chatKey)
      if (!rr.convKey) { droppedRecords += 1; continue }
      noteUnresolved(rr)
      const question = String(row.question ?? "")
      const answer = String(row.answer ?? "")
      if (!question.trim() && !answer.trim()) continue
      const sender = normalizeId(row.sender)
      if (rr.person && sender !== rr.person) continue
      const e = ensure(rr)
      e.sources.add("questions")
      e.truncated = e.truncated || qaTruncated
      const at = tsMs(row.ts)
      e.createdAt = earliest(e.createdAt, at)
      e.updatedAt = Math.max(e.updatedAt, at)
      e.lastActiveAt = Math.max(e.lastActiveAt, at)
      e.qas.push({
        at,
        ts: String(row.ts ?? ""),
        sender: String(row.sender ?? ""),
        question,
        answer,
        fromKb: row.from_kb === true,
      })
      if (answer && at >= e.lastAnswerAt) {
        e.lastAnswer = answer
        e.lastAnswerAt = at
      }
      if (!e.turns.length && at >= e.lastQuestionAt) {
        e.lastQuestion = question
        e.lastQuestionAt = at
      }
    }

    const systemEntries = [...entries.values()].filter((e) => e.resolved.kind === "system").length
    const diagnostics: Diagnostics = {
      dataMode: mode,
      recordsDir: recsDir,
      recordsDirLabel: recordsLabel,
      db: { path: dbFile, exists: dbStat.exists, size: dbStat.size, mtime: dbStat.mtime, error: dbRead.error },
      records: [
        { name: "chat.jsonl", path: chatFile, exists: chatStat.exists, size: chatStat.size, mtime: chatStat.mtime, windowBytes: TAIL_RECORDS_BYTES, truncated: chatTruncated },
        { name: "questions.jsonl", path: qaFile, exists: qaStat.exists, size: qaStat.size, mtime: qaStat.mtime, windowBytes: TAIL_RECORDS_BYTES, truncated: qaTruncated },
      ],
      trajectory: { path: trajFile, exists: trajStat.exists, size: trajStat.size, lines: trajRows.length },
      toolAudit: {
        path: auditFile,
        exists: auditStat.exists,
        size: auditStat.size,
        hasToolEvents: auditRows.some((r) => !AUDIT_NON_TOOL.has(String(r.tool ?? ""))),
      },
      instanceStartedAt,
      agentBackend: backendDefault,
      limits: {
        pageSize: MAX_PAGE_SIZE,
        chatBytes: TAIL_RECORDS_BYTES,
        trajectoryBytes: TAIL_TRAJECTORY_BYTES,
        toolAuditBytes: TAIL_AUDIT_BYTES,
      },
      skipped: {
        sessionMapRows: droppedSessionMap,
        recordsLines: droppedRecords,
        systemEntries,
        unresolvedKeys: [...unresolved].slice(0, UNRESOLVED_LIMIT).sort(),
      },
    }
    return { entries, roleMap, auditRows, diagnostics }
  }

  const sortedItems = (scanRes: ScanResult): SessionItem[] =>
    [...scanRes.entries.values()]
      .map((e) => itemOf(e, scanRes.roleMap))
      .sort((a, b) => (b.lastActiveAt - a.lastActiveAt) || a.key.localeCompare(b.key))

  app.get("/api/admin/sessions", async (request, reply) => {
    const q = (request.query ?? {}) as Record<string, unknown>
    const page = Math.max(1, Math.trunc(Number(q.page) || 1))
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(Number(q.pageSize) || DEFAULT_PAGE_SIZE)))
    const kind = String(q.kind ?? "").trim().toLowerCase()
    if (kind && kind !== "dm" && kind !== "group" && kind !== "system") {
      return reply.code(400).send({ ok: false, error: "kind 只支持 dm / group / system" })
    }
    const roleFilter = String(q.role ?? "").trim().toLowerCase()
    if (roleFilter && roleFilter !== "admin" && roleFilter !== "team" && roleFilter !== "guest") {
      return reply.code(400).send({ ok: false, error: "role 只支持 admin / team / guest" })
    }
    const person = normalizeId(q.person)
    const includeSystem = kind === "system" || ["1", "true", "yes", "on"].includes(String(q.includeSystem ?? "").toLowerCase())
    const since = Number(q.since)
    const until = Number(q.until)

    const scanRes = scan()
    const all = sortedItems(scanRes)
    const systemTotal = all.filter((i) => i.kind === "system").length
    const filtered = all.filter((i) => {
      if (!includeSystem && i.kind === "system") return false
      if (kind && i.kind !== kind) return false
      if (person && !i.person.toLowerCase().includes(person.toLowerCase())) return false
      if (roleFilter && i.role !== roleFilter) return false
      if (Number.isFinite(since) && since > 0 && i.lastActiveAt < since) return false
      if (Number.isFinite(until) && until > 0 && i.lastActiveAt > until) return false
      return true
    })
    const start = (page - 1) * pageSize
    const items = filtered.slice(start, start + pageSize)
    const diagnostics: Diagnostics = {
      ...scanRes.diagnostics,
      skipped: { ...scanRes.diagnostics.skipped, systemEntries: includeSystem ? 0 : systemTotal },
    }
    return {
      ok: true,
      total: filtered.length,
      page,
      pageSize,
      // 兼容旧字段：前端旧版按字符串显示数据目录。
      recordsDir: recordsLabel,
      recordsDirLabel: recordsLabel,
      items,
      sessions: items,
      note: clean(listNote),
      diagnostics,
    }
  })

  app.get("/api/admin/sessions/detail", async (request, reply) => {
    const q = (request.query ?? {}) as Record<string, unknown>
    const rawKey = String(q.key ?? "").trim()
    const resolved = resolveReadKey(rawKey)
    if (!rawKey || resolved.kind === "unknown") {
      return reply.code(400).send({ ok: false, error: "无法识别会话键" })
    }
    if (resolved.kind === "system") {
      return reply.code(400).send({ ok: false, error: "系统条目没有会话内容" })
    }
    if (isGroupLevel(resolved)) {
      return reply.code(400).send({ ok: false, error: "群级历史记录不展开成员内容" })
    }

    const scanRes = scan()
    const entry = scanRes.entries.get(resolved.convKey) ?? null
    const person = resolved.person
    const role = entry ? roleOf(entry.resolved.person, scanRes.roleMap) : roleOf(person, scanRes.roleMap)
    const trace = detailTraceOf(entry)

    // 历史消息（旧详情结构，前端仍在用）：chat 的用户消息 + questions 的问答。
    const messages: Array<{ ts: string; role: "user" | "bot"; sender: string; text: string; meta: Record<string, string | boolean> }> = []
    const chats = entry ? [...entry.chats] : []
    for (const c of chats.sort((a, b) => a.at - b.at)) {
      const meta: Record<string, string | boolean> = {}
      if (c.msgId) meta.msgId = clean(c.msgId)
      if (c.quoted) meta.quoted = clean(c.quoted)
      if (c.answered !== undefined) meta.answered = c.answered
      messages.push({ ts: clean(c.ts), role: "user", sender: clean(c.sender), text: clean(c.text), meta })
    }
    const qas = entry ? [...entry.qas] : []
    for (const qa of qas.sort((a, b) => a.at - b.at)) {
      const meta: Record<string, string | boolean> = {}
      if (qa.fromKb) meta.fromKb = true
      messages.push({ ts: clean(qa.ts), role: "bot", sender: clean(qa.sender), text: clean(qa.answer), meta })
    }

    // 工具事件：tool-audit 按 convKey 归一 + 请求人隔离（旧群键 g:{群} 只作群内成员兼容匹配）。
    const toolEvents = scanRes.auditRows
      .filter((r) => {
        const rr = resolveReadKey(r.conv_key)
        const sameConv = rr.convKey === resolved.convKey
        const legacyGroup = rr.kind === "group" && !rr.person && rr.groupId === resolved.groupId
        if (!sameConv && !legacyGroup) return false
        return normalizeId(r.requester_id) === person
      })
      .map((r) => ({
        ts: clean(r.ts ?? ""),
        run_id: clean(r.run_id ?? ""),
        tool: clean(r.tool ?? ""),
        data: r.data === undefined ? "" : clip(r.data),
        allowed: Boolean(r.allowed),
        detail: clip(r.detail),
      }))
      .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))

    const turns = (entry ? (entry.turns.length > 0 ? entry.turns : legacyTurnsOf(entry, scanRes.roleMap)) : [])
      .slice()
      .sort((a, b) => (a.at === b.at ? 0 : a.at - b.at))
    const item = entry ? itemOf(entry, scanRes.roleMap) : null

    // 明细时间线（给管理面画回合）：先由历史消息按时间铺开，再把 trajectory 回合里未被消息覆盖的问答并进来。
    // 这样「升级前 chat/questions 的老消息」和「升级后 trajectory 的新回合 + 步骤」在同一会话里都看得到；
    // 去重口径：优先 msgId 相同，其次文本相同（trajectory 的 inbound/outbound 正文与 chat/questions 落盘内容一致）。
    const timeline: Array<{ role: "user" | "bot"; text: string; ts: number; fromKb: boolean }> = []
    const seenMsgIds = new Set<string>()
    const seenTexts = new Set<string>()
    for (const m of messages) {
      const msgId = typeof m.meta.msgId === "string" ? m.meta.msgId : ""
      if (msgId) seenMsgIds.add(msgId)
      seenTexts.add(m.text)
      timeline.push({ role: m.role, text: m.text, ts: tsMs(m.ts), fromKb: m.meta.fromKb === true })
    }
    const pushTurnMessage = (role: "user" | "bot", text: string, at: number, fromKb: boolean, msgId: string): void => {
      if (!text) return
      if (msgId && seenMsgIds.has(msgId)) return
      if (seenTexts.has(text)) return
      seenTexts.add(text)
      timeline.push({ role, text, ts: at, fromKb })
    }
    for (const t of turns) {
      pushTurnMessage("user", t.inbound.text, t.at, false, t.inbound.msgId)
      // 写侧 outbound.text 是首条回复；分条回复（replies）时整回合仍只占一条 bot 消息，用空行连接，
      // 避免与前端「连续回复 N 条」重复铺开。
      const botText = t.outbound.text || (t.outbound.replies.length > 0 ? t.outbound.replies.join("\n\n") : "")
      pushTurnMessage("bot", botText, t.at, t.outbound.fromKb, "")
    }
    // 稳定排序：同一时间戳下先保留历史消息顺序，回合内先用户后机器人。
    timeline.sort((a, b) => a.ts - b.ts)

    return {
      ok: true,
      // 兼容旧字段
      key: clean(resolved.convKey),
      convKey: clean(resolved.convKey),
      kind: resolved.kind,
      groupId: clean(resolved.groupId),
      person: clean(person),
      legacy: resolved.legacy || (entry ? entry.legacy : false),
      // SPEC §7 顶层字段（前端也会从 session 合并，但接口契约要求顶层可直读，与列表同口径）
      sessionId: item ? item.sessionId : "",
      hasSession: item ? item.hasSession : false,
      source: item ? item.source : "none",
      createdAt: item ? item.createdAt : 0,
      updatedAt: item ? item.updatedAt : 0,
      lastActiveAt: item ? item.lastActiveAt : 0,
      session: item ? { ...item, messages: timeline } : null,
      messages,
      toolEvents,
      turns,
      trace,
      recordsDir: { label: recordsLabel, path: recsDir, mode },
      recordsDirLabel: recordsLabel,
      diagnostics: scanRes.diagnostics,
      limitations: limitations.map(clean),
    }
  })
}

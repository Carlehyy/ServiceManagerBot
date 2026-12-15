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
 * ACP 口径（本机 ACP 改造）：
 * - acp_sessions 只经 readAcpSessionMetadata 取「列表元数据」（逻辑槽 / 人员 / Agent / 时间），
 *   远端 session_id 与授权、配置指纹两列从不查询；该表只反映进程内仍活跃的 ACP 会话；
 * - ACP 逻辑槽按获准来源隔离：槽的会话键与行内人员必须是同一人的现行会话键，否则不归并到任何会话；
 * - ACP 不是 Pi 会话映射：不写 hasSession / sessionId，也不作为「可续用 Pi 会话」的依据；
 * - trajectory 的 ACP 回合不输出 agentSessionId 与步骤 sessionId（ACP 下它们是远端会话标识）；
 *   没有标成已知本机后端（pi / print / codeagent）的回合同样不输出会话 id，也不加后端标注；
 * - 历史不被改标：升级前还原的回合、旧键会话不继承 ACP 的后端与 Agent。
 *
 * 隔离口径与 dm-history.ts 一致：chat/questions 行的键归一到该会话 convKey 且 normalizeId(sender)
 * 等于该会话人员，绝不跨人、绝不把群缓冲当该成员会话。所有文本出站前经 sanitizeOutbound 脱敏；
 * diagnostics 里的绝对路径是管理员诊断用的，按 SPEC 有意保留。
 *
 * 角色口径（只做展示，绝不授予任何权限）：
 * - 已配置 access_policy 时以现行策略为准：roleId / 角色名如实展示，三档 role 兼容旧筛选
 *   （admin→admin、guest→guest、自定义角色→team，与写侧 turnSeed 的归并一致）；
 * - 策略里没有现行授权的人，只按可核实的记录（approved_sessions 的 role_id）还原角色并标注
 *   已撤权 / 角色已删除 / 黑名单；没有记录时按游客显示，绝不回退旧 admins/team_members 名单；
 * - 未配置 access_policy（迁移期）沿用旧名单口径显示存量会话；策略键已写入但无效时，
 *   现行授权无法核实，同样不借旧名单显示；
 * - 回合上的 role 是写侧落盘的三档记录；获准记录只提供 roleId，不含授权指纹，指纹绝不出站。
 */
import type { FastifyInstance } from "fastify"
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { isMentioned, stripBotMention } from "../chat/messaging.js"
import { ACCESS_POLICY_KEY, accessRoleFor, isBlockedPerson, type AccessPolicy } from "../acl/access-policy.js"
import { effectiveRoleLists, type Role, type RoleLists } from "../acl/roles.js"
import { AUDIT_NAME } from "../agent/audit.js"
import { sanitizeOutbound } from "../features/outbound-filter.js"
import { LOGS_DIR_NAME, dataMode, recordsDir, runtimeDataPath, type DataMode } from "../paths.js"
import { normalizeId, writableConvKey } from "../session/keys.js"
import {
  ACP_BACKEND,
  isAcpBackend,
  isDetailAllowed,
  isGroupLevel,
  parseAcpSlot,
  resolveReadKey,
  type AcpSlot,
  type ReadKeyKind,
  type ResolvedReadKey,
} from "../session/read-key.js"
import { readAcpSessionMetadata, type AcpSessionMetadata } from "../session/sqlite.js"
import { ACP_AGENT_ID } from "../agent/acp/registry.js"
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
const SCAN_CACHE_TTL_MS = 1500

const SOURCE_ORDER: SourceName[] = ["trajectory", "session_map", "acp_sessions", "idle", "chat", "questions"]

type SourceName = "trajectory" | "session_map" | "acp_sessions" | "idle" | "chat" | "questions"

/**
 * 会话 id 属于本机 Agent 运行时的后端：只有这些后端的回合才展示 agentSessionId / 步骤 sessionId。
 * 其余回合（未标后端、未知后端、ACP）无法证明其会话 id 不是远端 agent 的标识，一律不输出。
 */
const LOCAL_SESSION_BACKENDS = new Set(["pi", "print", "codeagent"])

/** ACP 逻辑槽（读侧汇总，已按获准来源归到本会话）。不含远端会话 id 与授权指纹。 */
interface AcpSlotView {
  /** 裸逻辑槽：`scene|scope|tier|topic`。 */
  slot: string
  sceneKey: string
  tier: string
  topic: string
  /** 登记的 Agent ID；落盘值不符合 ID 形态时为空串。 */
  agentId: string
  createdAt: number
  updatedAt: number
  lastActiveAt: number
}

type TraceCoverage = "full" | "replies" | "none"
type ExecutionStatus = "unknown" | "normal" | "failed"

/** 角色展示来源：现行策略 / 获准记录 / 旧名单（未配置策略的迁移期口径）/ 无。 */
type RoleSource = "policy" | "recorded" | "legacy" | "none"

/** 会话的角色展示视图（只读展示口径，不构成任何授权）。 */
interface RoleView {
  /** 旧三档角色：兼容旧 role 筛选与旧前端；没有现行授权时按游客（当前事实）归类。 */
  role: Role | null
  /** 现行策略的角色 ID；没有现行授权时为空串。 */
  roleId: string
  /** 展示名：现行策略的角色名，或按获准记录还原的标签；出站前脱敏。 */
  roleLabel: string
  roleSource: RoleSource
  /** 补充说明（已撤权 / 角色已删除 / 策略无效等）；空串表示无需说明。 */
  roleNote: string
}

/** 一次扫描内的角色解析上下文。 */
interface RoleContext {
  /** 现行权限策略；null = 未配置或无效（见 policyConfigured 区分）。 */
  policy: AccessPolicy | null
  /** access_policy 键已写入：现行授权只能来自策略，绝不回退旧名单。 */
  policyConfigured: boolean
  /** 未配置策略时的旧名单（迁移期显示兼容口径；不授予任何权限）。 */
  legacyLists: RoleLists
  /** approved_sessions 记录的 role_id（键为归一化 convKey；行内人员与会话键核对一致）。 */
  recordedRoleIds: Map<string, string>
}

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
  /**
   * 本机 Agent 运行时的会话 id（写侧 trajectory 的 step.sessionId；老路径给空串）。
   * 只在后端为 pi / print / codeagent 的回合里有值；ACP 与未标后端的回合恒为空串。
   */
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
  /** ACP 回合的 Agent ID（写侧 trajectory 的 agentId）；非 ACP 回合为空串。 */
  agentId: string
  /**
   * 本机 Agent 运行时的会话 id：仅 pi / print / codeagent 的回合可有值；
   * ACP 回合与未标后端的回合恒为空串（无法证明不是远端 agent 的会话标识）。
   */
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
  /** 现行策略的角色 ID；没有现行授权时为空串（见 RoleView）。 */
  roleId: string
  /** 角色展示名（现行策略角色名，或按获准记录还原的标签）；已脱敏。 */
  roleLabel: string
  roleSource: RoleSource
  /** 已撤权 / 角色已删除等标注；空串表示无需说明。 */
  roleNote: string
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
  /** 当前槽位为 ACP 时的 Agent ID；当前槽位不是 ACP 时为空串。 */
  agentId: string
  /** 本会话的 ACP 逻辑槽（仅进程内活跃的 ACP 会话），不含远端会话 id 与授权指纹。 */
  acpSlots: AcpSlotView[]
  legacy: boolean
  counts: Counts
  lastQuestion: string
  lastAnswer: string
  lastOutcome: string
  lastError: string
  executionStatus: ExecutionStatus
  executionError: string
  executionAt: number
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
  /** 与 agentSlot / agentBackend / sceneKey 同步写入：当前槽位是 ACP 时为 Agent ID，否则为空串。 */
  agentId: string
  /** 当前槽位信息对应的时间（毫秒）：ACP 来源只在不旧于它时才覆盖，避免把 Pi 历史改标成 ACP。 */
  slotAt: number
  /** Pi 会话映射自带的槽位信息（session_map 的带前缀键）：只用于给历史回合标注，不被 ACP 覆盖。 */
  piSlot: string
  piSceneKey: string
  piBackend: string
  /** 本会话的 ACP 逻辑槽（来自 acp_sessions），按槽去重。 */
  acpSlots: AcpSlotView[]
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
  lastError: string
  executionStatus: ExecutionStatus
  executionError: string
  executionAt: number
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
  error: string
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
  trajectory: { path: string; exists: boolean; size: number; lines: number; error: string }
  toolAudit: { path: string; exists: boolean; size: number; hasToolEvents: boolean; error: string }
  instanceStartedAt: number
  agentBackend: string
  limits: { pageSize: number; chatBytes: number; trajectoryBytes: number; toolAuditBytes: number }
    skipped: { sessionMapRows: number; recordsLines: number; systemEntries: number; unresolvedKeys: string[]; groupLevelRecords: number; contextOnlyRecords: number; acpSlotRows: number }
}

interface ScanResult {
  entries: Map<string, MergedEntry>
  roleCtx: RoleContext
  auditRows: Array<Record<string, unknown>>
  diagnostics: Diagnostics
  degradedSources: string[]
}

/** 与 dm-history.ts 相同的尾部读取：只读文件尾部，控制内存；读取失败与文件不存在分开报告。 */
function tailLines(file: string, maxBytes: number): { lines: string[]; error: string } {
  if (!existsSync(file)) return { lines: [], error: "" }
  let fd = -1
  try {
    fd = openSync(file, "r")
    const size = fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    readSync(fd, buf, 0, buf.length, start)
    const lines = buf.toString("utf8").split(/\r?\n/)
    if (start > 0) lines.shift() // 首行可能被截断
    return { lines: lines.filter((l) => l.trim()), error: "" }
  } catch (e) {
    return { lines: [], error: e instanceof Error ? e.message : String(e) }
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

function fileStat(file: string): { exists: boolean; size: number; mtime: number; error: string } {
  try {
    const st = statSync(file)
    return { exists: true, size: st.size, mtime: Math.round(st.mtimeMs), error: "" }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return {
      exists: false,
      size: 0,
      mtime: 0,
      error: code === "ENOENT" ? "" : e instanceof Error ? e.message : String(e),
    }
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

/** ACP Agent ID 只认登记形态（字母开头的小写 ID）；落盘值不符合时不展示，但也不影响槽位归属。 */
function acpAgentIdOf(value: unknown): string {
  const id = String(value ?? "").trim()
  return ACP_AGENT_ID.test(id) ? id : ""
}

/**
 * trajectory 行是否为 ACP 回合：后端标为 acp、带 Agent ID、或槽位带 acp: 前缀，任一成立即算。
 * 判定从宽：一旦算作 ACP，该行的 agentSessionId 与步骤 sessionId 都按远端会话标识处理，不出站。
 */
function isAcpTurn(row: Record<string, unknown>, agentId: string): boolean {
  return isAcpBackend(row.agentBackend) || agentId !== "" || /^acp:/i.test(String(row.agentSlot ?? ""))
}

/** ACP 回合的逻辑槽：只展示与该回合同属一个获准来源（同一会话键）的槽，跨来源的槽不带到本会话。 */
function acpSlotOf(row: Record<string, unknown>, convKey: string): AcpSlot | null {
  const slot = parseAcpSlot(row.agentSlot)
  return slot && slot.convKey === convKey ? slot : null
}

/** 获准会话记录（approved_sessions）的读侧投影：只取角色展示需要的列，绝不查指纹。 */
interface ApprovedRoleRow {
  conv_key: string
  person: string
  role_id: string
}

/** 只读打开会话库；文件不存在或表缺失都返回空+error，绝不写库、绝不建表。 */
function readSessionsDb(file: string): {
  rows: SessionMapRow[]
  idle: Map<string, number>
  /** ACP 逻辑槽的列表元数据（不含 session_id 与指纹）；旧库没有该表时为空。 */
  acp: AcpSessionMetadata[]
  /** 获准会话记录的 role_id（不含指纹）；旧库没有该表时为空。 */
  approved: ApprovedRoleRow[]
  error: string
  /** ACP 元数据读取失败的原因；不影响 Pi 会话映射的返回。 */
  acpError: string
  /** 获准记录读取失败的原因；只影响角色回退显示，不影响其余来源。 */
  approvedError: string
} {
  const out = {
    rows: [] as SessionMapRow[],
    idle: new Map<string, number>(),
    acp: [] as AcpSessionMetadata[],
    approved: [] as ApprovedRoleRow[],
    error: "",
    acpError: "",
    approvedError: "",
  }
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
    // 只取列表元数据：readAcpSessionMetadata 的投影里没有 session_id 与授权 / 配置指纹两列。
    // 这一步单独兜错：ACP 元数据读不出来时，Pi 会话映射照常返回，另按降级来源报告。
    try {
      out.acp = readAcpSessionMetadata(db)
    } catch (e) {
      out.acpError = e instanceof Error ? e.message : String(e)
    }
    // 获准记录同样单独兜错：读不出来时只影响「已记录角色」的回退显示，其余照常。
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'approved_sessions'").get()) {
        out.approved = db.prepare("SELECT conv_key, person, role_id FROM approved_sessions").all() as unknown as ApprovedRoleRow[]
      }
    } catch (e) {
      out.approvedError = e instanceof Error ? e.message : String(e)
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

  /** 与写侧 turnSeed 相同的三档归并：内置 admin/guest 之外的角色（含自定义）都归入 team。 */
  const coarseRoleOf = (roleId: string): Role => (roleId === "admin" ? "admin" : roleId === "guest" ? "guest" : "team")

  const LEGACY_ROLE_LABEL: Record<Role, string> = { admin: "管理员", team: "团队成员", guest: "游客" }
  /** 角色 ID 只在符合策略登记形态（与 access-policy 校验一致）时展示，其余视为无法核实。 */
  const ROLE_ID_DISPLAY = /^[a-z][a-z0-9_-]{0,47}$/

  /**
   * 角色展示视图（只读展示，不授予任何权限）：
   * - 已配置策略：现行授权优先（roleId + 策略角色名）；无现行授权时按获准记录还原并标注
   *   已撤权 / 黑名单 / 角色已删除；没有记录按游客显示。绝不回退旧 admins/team_members 名单。
   * - 策略键已写入但无效：现行授权无法核实，同样不借旧名单显示。
   * - 未配置策略（迁移期）：沿用旧名单口径显示存量会话（仅显示兼容，不构成授权）。
   */
  const roleViewOf = (person: string, ctx: RoleContext, recordedRoleId = ""): RoleView => {
    const id = normalizeId(person)
    if (!id) return { role: null, roleId: "", roleLabel: "", roleSource: "none", roleNote: "" }
    const recorded = ROLE_ID_DISPLAY.test(recordedRoleId) ? recordedRoleId : ""
    if (ctx.policy) {
      const access = accessRoleFor(ctx.policy, id)
      if (access) {
        return { role: coarseRoleOf(access.id), roleId: access.id, roleLabel: clean(access.role.name), roleSource: "policy", roleNote: "" }
      }
      if (recorded) {
        const known = Object.hasOwn(ctx.policy.roles, recorded) ? ctx.policy.roles[recorded] : undefined
        if (known) {
          return {
            role: "guest",
            roleId: "",
            roleLabel: clean(known.name),
            roleSource: "recorded",
            roleNote: isBlockedPerson(ctx.policy, id)
              ? "已列入黑名单，当前无授权；角色按获准记录显示"
              : "当前策略已无此授权（已撤权），角色按获准记录显示",
          }
        }
        return {
          role: "guest",
          roleId: "",
          roleLabel: "未知角色",
          roleSource: "recorded",
          roleNote: `获准记录中的角色 ${recorded} 已不在当前策略中`,
        }
      }
      return { role: "guest", roleId: "", roleLabel: LEGACY_ROLE_LABEL.guest, roleSource: "policy", roleNote: "" }
    }
    if (ctx.policyConfigured) {
      const note = "权限策略无效，无法核实现行角色"
      if (recorded) {
        return { role: "guest", roleId: "", roleLabel: `角色 ${recorded}`, roleSource: "recorded", roleNote: `${note}，仅按获准记录显示` }
      }
      return { role: "guest", roleId: "", roleLabel: LEGACY_ROLE_LABEL.guest, roleSource: "none", roleNote: note }
    }
    if (ctx.legacyLists.admins.has(id)) return { role: "admin", roleId: "", roleLabel: LEGACY_ROLE_LABEL.admin, roleSource: "legacy", roleNote: "" }
    if (ctx.legacyLists.teamMembers.has(id)) return { role: "team", roleId: "", roleLabel: LEGACY_ROLE_LABEL.team, roleSource: "legacy", roleNote: "" }
    return { role: "guest", roleId: "", roleLabel: LEGACY_ROLE_LABEL.guest, roleSource: "legacy", roleNote: "" }
  }

  /** 旧调用方兼容：只取三档角色（回合/旧断言用），完整展示视图走 roleViewOf。 */
  const roleOf = (person: string, ctx: RoleContext): Role | null => roleViewOf(person, ctx).role

  const listNote =
    "会话按归一化键（dm_/group_）合并 session_map、idle、records/trajectory.jsonl 与历史 chat/questions 后展示；"
    + "默认隐藏后台系统条目（includeSystem=1 可看），counts.approx=true 表示只扫描了文件尾部；"
    + "abnormal=1 只筛选最近一次实际 Agent 执行失败的会话；发送失败与历史累计错误不决定当前状态；"
    + "旧群级记录仅在人员明确时按 sender/person 归并，群级推送与无归属记录不进入普通会话列表；"
    + "旧群级 chat 仅在明确 @Bot 或匹配 QA/实际回合时归并，普通上下文不计为会话；"
    + "ACP 会话按获准来源（会话键 + 人员）单独展示逻辑槽与 Agent，不计入 Pi 会话映射，也不展示远端会话标识与授权指纹；"
    + "角色按现行权限策略显示（自定义角色在旧筛选中归入团队成员档），无现行授权时按获准记录还原并标注已撤权；"
    + "未配置策略前沿用旧名单口径显示存量会话，旧名单与历史记录都不授予任何权限。"

  const limitations = [
    "只读展示：不改库、不改 Pi 持久化策略，数据来自落盘文件与内存中的运行时状态。",
    "执行过程（turns/steps）来自 records/trajectory.jsonl；升级前的历史数据没有执行过程记录，仅还原问答。",
    "logs/tool-audit.jsonl 只反映权限判定，不代表完整工具过程；工具过程以 trajectory 的 steps 为准。",
    "trajectory/chat/questions 只读尾部窗口（1MB / 512KB / 512KB），counts.approx=true 表示统计可能不完整。",
    "最近执行状态仅由最新实际用户回合派生；push/skip 不覆盖，发送失败不等于 Agent 执行失败，成功或其他明确非失败终态会清除旧错误。",
    "旧群级记录仅在 sender/person 明确时按人员归并；无归属历史、群级推送和共享群槽位不进入普通会话列表。",
    "旧群级 chat 仅在明确 @Bot 或匹配 QA/实际回合时归并；普通上下文只计数，不生成会话。",
    "ACP 会话槽只展示逻辑槽与 Agent 标识，不含远端会话 id 与授权指纹；ACP 会话只在原进程内续用，不作为 Pi 会话恢复依据。",
    "回合的会话 id 只在后端为 Pi / Print / CodeAgent 时展示；ACP 回合与没有后端标记的回合不展示会话 id。",
    "角色只是展示口径：现行权限策略优先，其次按获准会话记录还原（标注已撤权 / 已删除）；旧名单与历史记录不构成任何授权。",
    "所有文本经脱敏（Windows 绝对路径、密钥/token 形态打码）。",
  ]

  /** 从 trajectory 行造一个回合（不含脱敏与角色；两者在输出前补）。 */
  const turnOf = (row: Record<string, unknown>, rr: ResolvedReadKey, ctx: RoleContext): TurnView => {
    const at = Number(row.ts_epoch) || tsMs(row.ts)
    const rawKind = String(row.kind ?? "turn")
    const kind: TurnView["kind"] = rawKind === "push" ? "push" : rawKind === "skip" ? "skip" : "turn"
    const inbound = (row.inbound ?? {}) as Record<string, unknown>
    const outbound = (row.outbound ?? {}) as Record<string, unknown>
    const person = normalizeId(row.person ?? rr.person) || rr.person
    // 回合角色：现行策略的三档归并优先（与写侧一致）；人员无法认定时才用行内落盘的记录角色。
    const personRole = roleOf(person, ctx)
    const rowRole = String(row.role ?? "")
    const role: Role | null = personRole ?? (rowRole === "admin" || rowRole === "team" || rowRole === "guest" ? rowRole : null)
    // ACP 回合：agentSessionId / 步骤 sessionId 是远端 agent 的会话标识，只用于进程内续用，不出管理面。
    const agentId = acpAgentIdOf(row.agentId)
    const acp = isAcpTurn(row, agentId)
    const acpSlot = acp ? acpSlotOf(row, rr.convKey) : null
    const backend = clean(row.agentBackend ?? rr.agentBackend ?? "")
    // 兜底（与是否 ACP 无关）：回合没有标成已知本机后端时，同样不输出会话 id，也不给它加任何后端标注。
    const localSession = !acp && LOCAL_SESSION_BACKENDS.has(backend.trim().toLowerCase())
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
          sessionId: localSession ? clean(step.sessionId ?? "") : "",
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
      // ACP 回合只展示归属本会话的逻辑槽（裸槽），后端统一记为 acp。
      agentSlot: acp ? acpSlot?.slot ?? "" : clean(row.agentSlot ?? rr.agentSlot ?? ""),
      agentBackend: acp ? ACP_BACKEND : backend,
      agentId,
      agentSessionId: localSession ? clean(row.agentSessionId ?? "") : "",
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

  /** 升级前的 chat/questions 先按原文配对；列表计数和详情还原共用同一套规则。 */
  const legacyPairsOf = (e: MergedEntry): Array<{ chat: ChatRecord | null; qa: QaRecord | null }> => {
    const out: Array<{ chat: ChatRecord | null; qa: QaRecord | null }> = []
    const used = e.qas.map(() => false)
    for (const c of e.chats) {
      let matched: QaRecord | null = null
      const idx = e.qas.findIndex((q, i) => !used[i] && q.question.trim() === c.text.trim())
      if (idx >= 0) {
        used[idx] = true
        matched = e.qas[idx] ?? null
      }
      out.push({ chat: c, qa: matched })
    }
    for (let i = 0; i < e.qas.length; i++) {
      if (used[i]) continue
      const qa = e.qas[i]
      if (qa) out.push({ chat: null, qa })
    }
    return out
  }

  const legacyTurnCountOf = (e: MergedEntry): number => legacyPairsOf(e).length

  /** 升级前的历史会话：chat 的用户消息与 questions 的问答按文本配对还原成回合（不虚构步骤）。 */
  const legacyTurnsOf = (e: MergedEntry, ctx: RoleContext): TurnView[] => {
    const person = e.resolved.person
    const role = roleOf(person, ctx)
    const emptyInbound = { text: "", quoted: "", msgId: "" }
    const emptyOutbound = { text: "", sent: false, fromKb: false, error: "", replies: [] as string[] }
    // 升级前的历史回合不可能由 ACP 执行：只按 Pi 会话映射自带的槽位信息标注，
    // 绝不继承当前 ACP 槽的后端、槽位与 Agent。
    const base = {
      convKey: clean(e.resolved.convKey),
      sceneKey: clean(e.piSceneKey),
      agentSlot: clean(e.piSlot),
      agentBackend: clean(e.piBackend || backendDefault),
      agentId: "",
      agentSessionId: "",
      runId: "",
      person: clean(person),
      role,
      traceSource: "legacy" as const,
    }
    const out = legacyPairsOf(e).map(({ chat: c, qa: matched }, index): TurnView => {
      if (c) {
        return {
          ...base,
          turnId: `legacy-${index + 1}`,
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
        }
      }
      const qa = matched as QaRecord
      return {
        ...base,
        turnId: `legacy-${index + 1}`,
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
      }
    })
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
    if (e.acpSlots.length > 0) {
      // ACP 槽不是 Pi 会话映射：如实说明只有 ACP 会话记录，不套用「Pi 会话映射」的说法。
      return { available: false, reason: "该会话已有 ACP 会话槽，但还没有写入执行过程记录", coverage: "none", steps: 0, notes: [] }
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
    if (e.sources.has("acp_sessions")) return "acp_sessions"
    if (e.sources.has("idle")) return "idle"
    if (e.sources.has("chat") || e.sources.has("questions")) return "records"
    return "records"
  }

  const itemOf = (e: MergedEntry, ctx: RoleContext): SessionItem => {
    const hasTraj = e.turns.length > 0
    const legacyTurnCount = hasTraj ? 0 : legacyTurnCountOf(e)
    // 角色按「现行策略 → 获准记录」解析：记录的 role_id 只用于还原展示，不改变三档归类。
    const view = roleViewOf(e.resolved.person, ctx, ctx.recordedRoleIds.get(e.resolved.convKey) ?? "")
    const counts: Counts = hasTraj
      ? { ...e.count, approx: e.truncated }
      : {
          turns: legacyTurnCount,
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
      role: view.role,
      roleId: clean(view.roleId),
      roleLabel: clean(view.roleLabel),
      roleSource: view.roleSource,
      roleNote: clean(view.roleNote),
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
      lastActiveAt: e.lastActiveAt,
      source: primarySource(e),
      sources: SOURCE_ORDER.filter((s) => e.sources.has(s)),
      hasSession: e.hasSession,
      sessionId: clean(e.sessionId),
      // ACP 没有可展示的会话标识：当前槽位是 ACP 时不回退到 Pi 会话 id，避免把两种会话混为一谈。
      agentSessionId: isAcpBackend(e.agentBackend) ? "" : clean(e.agentSessionId || e.sessionId),
      agentSlot: clean(e.agentSlot),
      sceneKey: clean(e.sceneKey),
      // 进程默认后端只用于没有任何轨迹的会话；有轨迹却没有任何后端标记时留空，不拿默认值冒充。
      agentBackend: clean(e.agentBackend || (e.turns.length > 0 ? "" : backendDefault)),
      agentId: clean(e.agentId),
      acpSlots: e.acpSlots.map((s) => ({
        slot: clean(s.slot),
        sceneKey: clean(s.sceneKey),
        tier: clean(s.tier),
        topic: clean(s.topic),
        agentId: clean(s.agentId),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        lastActiveAt: s.lastActiveAt,
      })),
      legacy: e.legacy,
      counts,
      lastQuestion: clean(e.lastQuestion),
      lastAnswer: clean(e.lastAnswer),
      lastOutcome: clean(e.lastOutcome),
      lastError: clip(e.lastError, 200),
      executionStatus: e.executionStatus,
      executionError: clip(e.executionError, 200),
      executionAt: e.executionAt,
      trace: traceOf(e),
      detailAllowed: isDetailAllowed(e.resolved),
    }
  }

  let scanCache: { key: string; at: number; result: ScanResult } | null = null

  /** 一次扫描：把四类落盘来源按 convKey 合并成条目，同时产出诊断。 */
  const scan = (): ScanResult => {
    // 角色解析上下文：现行策略优先（accessPolicy 自带热加载），未配置策略时才用旧名单口径。
    const policy = deps.loader.accessPolicy()
    const policyConfigured = Object.hasOwn(deps.loader.current, ACCESS_POLICY_KEY)
    const legacyLists = effectiveRoleLists(deps.loader.current)
    const roleCtx: RoleContext = { policy, policyConfigured, legacyLists, recordedRoleIds: new Map() }
    const botMentionNames = Array.from(new Set([
      ...(Array.isArray(deps.loader.current.bot_mention_names) ? deps.loader.current.bot_mention_names : []),
      deps.loader.current.bot_display_name,
      deps.loader.current.self_sender,
    ].map((name) => String(name ?? "").trim()).filter(Boolean)))
    const botMentionNamesLower = botMentionNames.map((name) => name.toLowerCase())
    // 旧网关记录可能只保留 @账号，且账号大小写与 self_sender 不完全一致；这里只补读侧证据，不改变写侧群门禁。
    const hasBotMention = (text: string): boolean =>
      isMentioned(text, botMentionNames) || isMentioned(text.toLowerCase(), botMentionNamesLower)
    const dbStat = fileStat(dbFile)
    const chatStat = fileStat(chatFile)
    const qaStat = fileStat(qaFile)
    const trajStat = fileStat(trajFile)
    const auditStat = fileStat(auditFile)
    const stats = [dbStat, chatStat, qaStat, trajStat, auditStat]
    const statFailed = stats.some((stat) => stat.error)
    const roleKey = JSON.stringify({
      // 策略快照进缓存键：授权/角色名变化后即使文件 stat 没变，也会重新解析角色。
      policy: policy
        ? { people: policy.people, roleNames: Object.entries(policy.roles).map(([id, r]) => [id, r.name]), blocked: policy.blocked }
        : policyConfigured ? "invalid" : null,
      admins: [...legacyLists.admins].sort(),
      teamMembers: [...legacyLists.teamMembers].sort(),
      mentions: botMentionNames,
    })
    const cacheKey = JSON.stringify([
      roleKey,
      ...stats.map((stat) => [stat.exists, stat.size, stat.mtime]),
    ])
    if (!statFailed && scanCache && scanCache.key === cacheKey && Date.now() - scanCache.at <= SCAN_CACHE_TTL_MS) {
      return scanCache.result
    }
    const dbRead = readSessionsDb(dbFile)
    const chatRead = tailLines(chatFile, TAIL_RECORDS_BYTES)
    const qaRead = tailLines(qaFile, TAIL_RECORDS_BYTES)
    const trajRead = tailLines(trajFile, TAIL_TRAJECTORY_BYTES)
    const auditRead = tailLines(auditFile, TAIL_AUDIT_BYTES)
    const chatRows = parseJsonl(chatRead.lines)
    const qaRows = parseJsonl(qaRead.lines)
    const trajRows = parseJsonl(trajRead.lines)
    const auditRows = parseJsonl(auditRead.lines)
    const chatTruncated = chatStat.exists && chatStat.size > TAIL_RECORDS_BYTES
    const qaTruncated = qaStat.exists && qaStat.size > TAIL_RECORDS_BYTES
    const trajTruncated = trajStat.exists && trajStat.size > TAIL_TRAJECTORY_BYTES

    // 获准记录（approved_sessions）→ 已记录角色：键归一后，行内人员必须就是会话键的人，
    // 绝不把别人的获准角色挂到本会话；只取 role_id，不查授权指纹。
    for (const row of dbRead.approved) {
      const rr = resolveReadKey(row.conv_key)
      const roleId = String(row.role_id ?? "")
      if (!rr.convKey || !rr.person || !roleId) continue
      if (normalizeId(row.person) !== rr.person) continue
      roleCtx.recordedRoleIds.set(rr.convKey, roleId)
    }

    const entries = new Map<string, MergedEntry>()
    const unresolved = new Set<string>()
    let droppedRecords = chatRead.lines.length - chatRows.length + (qaRead.lines.length - qaRows.length) + (trajRead.lines.length - trajRows.length)
    let droppedSessionMap = 0
    let groupLevelRecords = 0
    let contextOnlyRecords = 0
    /** ACP 槽行无法归属到唯一获准来源（槽不合规或人员与会话键不一致）而被跳过的条数。 */
    let droppedAcpSlots = 0

    /** 旧群级记录只有在人员明确时才归一为成员会话；绝不把共享群槽位或推送目标当成个人身份。 */
    const attributeGroupRecord = (rr: ResolvedReadKey, person: unknown): ResolvedReadKey | null => {
      if (!isGroupLevel(rr)) return rr
      const sender = normalizeId(person)
      const invalidSender = !sender
        || sender.includes("敏感内容已打码")
        || sender.includes("内部路径已隐藏")
        || /^[a-z0-9+/]{40,}={0,2}$/i.test(sender)
      if (!rr.groupId || rr.groupId === "0" || invalidSender) {
        groupLevelRecords += 1
        return null
      }
      const member = resolveReadKey(writableConvKey(rr.groupId, sender))
      if (member.kind !== "group" || !member.person || member.person !== sender || member.groupId !== normalizeId(rr.groupId)) {
        groupLevelRecords += 1
        return null
      }
      // 只有旧群级键才进入这个分支；保留轨迹/槽位元数据，但明确其历史来源。
      member.legacy = true
      member.sceneKey = rr.sceneKey
      member.agentSlot = rr.agentSlot
      member.agentBackend = rr.agentBackend
      member.raw = rr.raw
      return member
    }

    const skipGroupLevel = (): null => {
      groupLevelRecords += 1
      return null
    }

    /** 旧群级 chat 没有 mentions 字段，使用明确 @、QA 或实际回合作为正向交互证据。 */
    const groupEvidenceBase = (rr: ResolvedReadKey, person: unknown): string => {
      const groupId = normalizeId(rr.groupId)
      const sender = normalizeId(person)
      return rr.kind === "group" && groupId && sender ? `${groupId}\u0000${sender}` : ""
    }
    const qaEvidence = new Set<string>()
    for (const row of qaRows) {
      const rr = resolveReadKey(row.chatKey)
      const base = groupEvidenceBase(rr, row.sender)
      const text = stripBotMention(String(row.question ?? ""), botMentionNames).trim()
      if (base && text) qaEvidence.add(`${base}\u0000${text}`)
    }
    const trajectoryEvidence = new Set<string>()
    for (const row of trajRows) {
      if (String(row.kind ?? "turn") !== "turn") continue
      const rr = resolveReadKey(row.convKey ?? row.chatKey)
      const base = groupEvidenceBase(rr, row.person || rr.person)
      const inbound = (row.inbound ?? {}) as Record<string, unknown>
      const msgId = String(inbound.msgId ?? "").trim()
      const text = stripBotMention(String(inbound.text ?? ""), botMentionNames).trim()
      if (base && msgId) trajectoryEvidence.add(`${base}\u0000id:${msgId}`)
      if (base && text) trajectoryEvidence.add(`${base}\u0000text:${text}`)
    }
    const hasGroupInteraction = (rr: ResolvedReadKey, sender: string, text: string, msgId: string): boolean => {
      if (hasBotMention(text)) return true
      const base = groupEvidenceBase(rr, sender)
      if (!base) return false
      if (msgId && trajectoryEvidence.has(`${base}\u0000id:${msgId}`)) return true
      const normalized = stripBotMention(text, botMentionNames).trim()
      return Boolean(normalized) && (qaEvidence.has(`${base}\u0000${normalized}`) || trajectoryEvidence.has(`${base}\u0000text:${normalized}`))
    }

    const noteUnresolved = (rr: ResolvedReadKey): void => {
      if (rr.kind === "unknown" && rr.convKey) unresolved.add(rr.convKey)
    }

    const ensure = (rr: ResolvedReadKey): MergedEntry => {
      // 键自带的槽位信息只描述 Pi 会话映射；带 acp: 前缀的键由 ACP 分支单独归并，不在这里当作槽位信息。
      const info = isAcpBackend(rr.agentBackend)
        ? { agentSlot: "", sceneKey: "", agentBackend: "" }
        : { agentSlot: rr.agentSlot, sceneKey: rr.sceneKey, agentBackend: rr.agentBackend }
      const existing = entries.get(rr.convKey)
      if (existing) {
        existing.legacy = existing.legacy || rr.legacy
        // 当前槽位已是 ACP 时，不用 Pi 键自带的槽位信息补空：否则会出现「后端 acp + Pi 槽位」的错配。
        // Pi 映射自带的槽位信息另存到 pi* 字段，供历史回合标注使用。
        if (!isAcpBackend(existing.agentBackend)) {
          if (!existing.agentSlot && info.agentSlot) existing.agentSlot = info.agentSlot
          if (!existing.sceneKey && info.sceneKey) existing.sceneKey = info.sceneKey
          if (!existing.agentBackend && info.agentBackend) existing.agentBackend = info.agentBackend
        }
        if (!existing.piSlot && info.agentSlot) existing.piSlot = info.agentSlot
        if (!existing.piSceneKey && info.sceneKey) existing.piSceneKey = info.sceneKey
        if (!existing.piBackend && info.agentBackend) existing.piBackend = info.agentBackend
        return existing
      }
      const created: MergedEntry = {
        resolved: rr,
        sources: new Set(),
        hasSession: false,
        sessionId: "",
        agentSessionId: "",
        agentSlot: info.agentSlot,
        sceneKey: info.sceneKey,
        agentBackend: info.agentBackend,
        agentId: "",
        slotAt: 0,
        piSlot: info.agentSlot,
        piSceneKey: info.sceneKey,
        piBackend: info.agentBackend,
        acpSlots: [],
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
        lastError: "",
        executionStatus: "unknown",
        executionError: "",
        executionAt: 0,
        lastTurnAt: 0,
        trajSteps: 0,
        truncated: false,
      }
      entries.set(rr.convKey, created)
      return created
    }

    // 1) trajectory：读侧主来源（回合 + 工具过程 + 推送）。
    for (const row of trajRows) {
      const resolved = resolveReadKey(row.convKey ?? row.chatKey)
      if (!resolved.convKey) { droppedRecords += 1; continue }
      const rr = isGroupLevel(resolved) && row.kind === "push"
        ? skipGroupLevel()
        : attributeGroupRecord(resolved, row.person)
      if (!rr) continue
      noteUnresolved(rr)
      const e = ensure(rr)
      e.sources.add("trajectory")
      e.truncated = trajTruncated
      const turn = turnOf(row, rr, roleCtx)
      if (turn.kind === "turn" && turn.at >= e.executionAt) {
        e.executionAt = turn.at
        e.executionError = turn.error
        e.executionStatus = !turn.outcome && !turn.error
          ? "unknown"
          : turn.outcome === "failed" || turn.error ? "failed" : "normal"
      }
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
      if (isAcpBackend(turn.agentBackend)) {
        // ACP 回合接管「当前槽位」时整组写入：槽位缺失就留空，不保留更早的 Pi 槽位造成错配。
        e.agentSlot = turn.agentSlot
        e.sceneKey = turn.sceneKey
        e.agentBackend = turn.agentBackend
        e.agentId = turn.agentId
        e.slotAt = Math.max(e.slotAt, turn.at)
      } else {
        if (turn.agentSlot) e.agentSlot = turn.agentSlot
        if (turn.sceneKey) e.sceneKey = turn.sceneKey
        if (turn.agentBackend) {
          e.agentBackend = turn.agentBackend
          e.agentId = ""
        }
        // 记录这组槽位信息的时间：ACP 会话槽与 Pi 映射据此判断谁更新，互不把对方改标。
        if (turn.agentSlot || turn.agentBackend) e.slotAt = Math.max(e.slotAt, turn.at)
      }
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
        e.lastError = turn.error || turn.outbound.error || ""
      }
    }

    /**
     * 把一条 ACP 记录归并到会话（acp_sessions 行；防御性地也用于 session_map 里带 acp: 前缀的键）。
     * 槽必须已通过获准来源校验（parseAcpSlot）并确认属于该会话的人，由调用方保证。
     * ACP 不是 Pi 会话映射：这里不写 hasSession / sessionId，也不接触远端会话 id 与授权指纹。
     */
    const applyAcp = (slot: AcpSlot | null, agentId: string, times: { createdAt: number; updatedAt: number; lastActiveAt: number }): void => {
      if (!slot) {
        droppedAcpSlots += 1
        return
      }
      const e = ensure(resolveReadKey(slot.convKey))
      e.sources.add("acp_sessions")
      const known = e.acpSlots.find((s) => s.slot === slot.slot)
      if (known) {
        known.createdAt = earliest(known.createdAt, times.createdAt)
        known.updatedAt = Math.max(known.updatedAt, times.updatedAt)
        known.lastActiveAt = Math.max(known.lastActiveAt, times.lastActiveAt)
        if (agentId) known.agentId = agentId
      } else {
        e.acpSlots.push({
          slot: slot.slot,
          sceneKey: slot.scene,
          tier: slot.tier,
          topic: slot.topic,
          agentId,
          ...times,
        })
      }
      e.createdAt = earliest(e.createdAt, times.createdAt)
      e.updatedAt = Math.max(e.updatedAt, times.updatedAt)
      e.lastActiveAt = Math.max(e.lastActiveAt, times.lastActiveAt)
      // 只有不旧于已有槽位信息时，ACP 才成为「当前槽位」；更早的 Pi 执行不会被改标成 ACP。
      if (times.lastActiveAt >= e.slotAt) {
        e.agentSlot = slot.slot
        e.agentBackend = ACP_BACKEND
        e.agentId = agentId
        e.sceneKey = slot.scene
        e.slotAt = times.lastActiveAt
      }
    }

    // 2) session_map：真实 Pi 会话槽（pi:chat|dm_…|…）也归一到 dm_/group_。
    for (const row of dbRead.rows) {
      const rr = attributeGroupRecord(resolveReadKey(row.conv_key), "")
      if (!rr) continue
      if (!rr.convKey) { droppedSessionMap += 1; continue }
      const createdAt = Math.round(Number(row.created_at) * 1000) || 0
      const updatedAt = Math.round(Number(row.updated_at) * 1000) || 0
      const lastActiveAt = Math.round(Number(row.last_active_at) * 1000) || 0
      // 防御：session_map 里不该出现 ACP 槽（写侧只写 acp_sessions）。万一出现带 acp: 前缀的键，
      // 按 ACP 逻辑槽归并；其中的 session_id 绝不当作可续用的 Pi 会话映射输出。
      if (isAcpBackend(rr.agentBackend)) {
        applyAcp(parseAcpSlot(row.conv_key), "", { createdAt, updatedAt, lastActiveAt })
        continue
      }
      noteUnresolved(rr)
      const e = ensure(rr)
      e.sources.add("session_map")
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
        // Pi 映射照旧提供槽位信息；唯一的例外是 ACP 执行记录比它更新（角色改绑 ACP 后，
        // session_map 里的旧 Pi 行仍在）：此时不得把后端改标回 Pi。
        if (lastActiveAt >= e.slotAt || !isAcpBackend(e.agentBackend)) {
          if (rr.agentBackend) {
            e.agentBackend = rr.agentBackend
            e.agentId = ""
          }
          if (rr.agentSlot) e.agentSlot = rr.agentSlot
          if (rr.sceneKey) e.sceneKey = rr.sceneKey
          e.slotAt = Math.max(e.slotAt, lastActiveAt)
        }
        if (rr.agentSlot) e.piSlot = rr.agentSlot
        if (rr.sceneKey) e.piSceneKey = rr.sceneKey
        if (rr.agentBackend) e.piBackend = rr.agentBackend
      } else if (sessionId) {
        e.hasSession = true
      }
      e.resolved = { ...e.resolved, legacy: e.resolved.legacy || rr.legacy }
    }

    // 2b) acp_sessions：ACP 逻辑槽（只反映进程内仍活跃的 ACP 会话，连接回收或进程退出时写侧会删除）。
    for (const row of dbRead.acp) {
      const slot = parseAcpSlot(row.conv_key)
      // 来源隔离：行内人员必须就是槽所属会话的人，绝不把 ACP 会话算到别人的会话上。
      if (!slot || !row.person || normalizeId(row.person) !== slot.person) {
        droppedAcpSlots += 1
        continue
      }
      applyAcp(slot, acpAgentIdOf(row.agent_id), {
        createdAt: Math.round(Number(row.created_at) * 1000) || 0,
        updatedAt: Math.round(Number(row.updated_at) * 1000) || 0,
        lastActiveAt: Math.round(Number(row.last_active_at) * 1000) || 0,
      })
    }

    // 3) idle：只作存在过的兜底时间，不覆盖真实 hasSession。
    for (const [idleKey, lastActive] of dbRead.idle) {
      const rr = attributeGroupRecord(resolveReadKey(idleKey), "")
      if (!rr) continue
      if (!rr.convKey) { droppedSessionMap += 1; continue }
      noteUnresolved(rr)
      const e = ensure(rr)
      e.sources.add("idle")
      e.lastActiveAt = Math.max(e.lastActiveAt, lastActive)
      if (!e.hasSession) e.updatedAt = Math.max(e.updatedAt, lastActive)
    }

    // 4) 历史 chat/questions：按 convKey 归一，并按人员隔离（群缓冲绝不跨人）。
    for (const row of chatRows) {
      const resolved = resolveReadKey(row.chatKey)
      if (!resolved.convKey) { droppedRecords += 1; continue }
      const text = String(row.content ?? "")
      if (!text.trim()) continue
      const sender = normalizeId(row.sender)
      const rr = attributeGroupRecord(resolved, sender)
      if (!rr) continue
      if (isGroupLevel(resolved) && !hasGroupInteraction(resolved, sender, text, String(row.msgId ?? "").trim())) {
        contextOnlyRecords += 1
        continue
      }
      noteUnresolved(rr)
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
      const resolved = resolveReadKey(row.chatKey)
      if (!resolved.convKey) { droppedRecords += 1; continue }
      const question = String(row.question ?? "")
      const answer = String(row.answer ?? "")
      if (!question.trim() && !answer.trim()) continue
      const sender = normalizeId(row.sender)
      const rr = attributeGroupRecord(resolved, sender)
      if (!rr) continue
      noteUnresolved(rr)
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
    const degradedSources = [
      dbStat.error || dbRead.error ? "sessions_db" : "",
      dbRead.acpError ? "acp_sessions" : "",
      chatStat.error || chatRead.error ? "chat" : "",
      qaStat.error || qaRead.error ? "questions" : "",
      trajStat.error || trajRead.error ? "trajectory" : "",
      auditStat.error || auditRead.error ? "tool_audit" : "",
    ].filter(Boolean)
    const diagnostics: Diagnostics = {
      dataMode: mode,
      recordsDir: recsDir,
      recordsDirLabel: recordsLabel,
      db: {
        path: dbFile,
        exists: dbStat.exists,
        size: dbStat.size,
        mtime: dbStat.mtime,
        error: dbStat.error || dbRead.error || dbRead.acpError || dbRead.approvedError,
      },
      records: [
        { name: "chat.jsonl", path: chatFile, exists: chatStat.exists, size: chatStat.size, mtime: chatStat.mtime, windowBytes: TAIL_RECORDS_BYTES, truncated: chatTruncated, error: chatStat.error || chatRead.error },
        { name: "questions.jsonl", path: qaFile, exists: qaStat.exists, size: qaStat.size, mtime: qaStat.mtime, windowBytes: TAIL_RECORDS_BYTES, truncated: qaTruncated, error: qaStat.error || qaRead.error },
      ],
      trajectory: { path: trajFile, exists: trajStat.exists, size: trajStat.size, lines: trajRows.length, error: trajStat.error || trajRead.error },
      toolAudit: {
        path: auditFile,
        exists: auditStat.exists,
        size: auditStat.size,
        hasToolEvents: auditRows.some((r) => !AUDIT_NON_TOOL.has(String(r.tool ?? ""))),
        error: auditStat.error || auditRead.error,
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
        groupLevelRecords,
        contextOnlyRecords,
        acpSlotRows: droppedAcpSlots,
      },
    }
    const result = { entries, roleCtx, auditRows, diagnostics, degradedSources }
    if (degradedSources.length > 0) scanCache = null
    else scanCache = { key: cacheKey, at: Date.now(), result }
    return result
  }

  const sortedItems = (scanRes: ScanResult): SessionItem[] =>
    [...scanRes.entries.values()]
      .map((e) => itemOf(e, scanRes.roleCtx))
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
    const abnormal = ["1", "true", "yes", "on"].includes(String(q.abnormal ?? "").toLowerCase())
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
      if (abnormal && i.executionStatus !== "failed") return false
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
      degraded: scanRes.degradedSources.length > 0,
      degradedSources: scanRes.degradedSources,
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

    const turns = (entry ? (entry.turns.length > 0 ? entry.turns : legacyTurnsOf(entry, scanRes.roleCtx)) : [])
      .slice()
      .sort((a, b) => (a.at === b.at ? 0 : a.at - b.at))
    const item = entry ? itemOf(entry, scanRes.roleCtx) : null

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
      // ACP：当前后端 / Agent 与逻辑槽清单。hasSession 与 sessionId 仍只表示 Pi 会话映射。
      agentBackend: item ? item.agentBackend : "",
      agentId: item ? item.agentId : "",
      acpSlots: item ? item.acpSlots : [],
      source: item ? item.source : "none",
      createdAt: item ? item.createdAt : 0,
      updatedAt: item ? item.updatedAt : 0,
      lastActiveAt: item ? item.lastActiveAt : 0,
      session: item ? { ...item, messages: timeline } : null,
      messages,
      toolEvents,
      turns,
      trace,
      degraded: scanRes.degradedSources.length > 0,
      degradedSources: scanRes.degradedSources,
      recordsDir: { label: recordsLabel, path: recsDir, mode },
      recordsDirLabel: recordsLabel,
      diagnostics: scanRes.diagnostics,
      limitations: limitations.map(clean),
    }
  })
}

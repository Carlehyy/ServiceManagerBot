/**
 * 会话记录读接口：列表 / 详情。
 *
 * 契约以 SPEC §4.2 为准；同时对旧接口做运行时归一化（items ?? sessions、recordsDir 字符串/对象、
 * 详情 messages 在 session 内/顶层、缺 diagnostics/turns/trace 等），保证新前端在旧后端上不会崩。
 * 401 与 lib/api.ts 一致：派发全局 smbot:unauthorized，由 App 统一处理登录态。
 */
import { ApiError } from '@/lib/api'

export type SessionKind = 'dm' | 'group' | 'system' | 'unknown'
export type ExecutionStatus = 'normal' | 'failed' | 'unknown'
export type SessionRole = 'admin' | 'team' | 'guest'
/**
 * 角色展示来源：现行权限策略 / 获准记录（无现行授权时按记录还原并标注）/
 * 旧名单（未配置策略的迁移期口径）/ 无。仅为展示口径，不构成任何授权。
 */
export type SessionRoleSource = 'policy' | 'recorded' | 'legacy' | 'none'
export type TraceCoverage = 'full' | 'replies' | 'none'

type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '')
const num = (v: unknown): number => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return 0
}
const bool = (v: unknown): boolean => v === true
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const rawTs = (v: unknown): number | string => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim()) return v
  return ''
}

/* ---------------------------------- 列表 ---------------------------------- */

export interface SessionCounts {
  turns: number
  user: number
  bot: number
  tools: number
  errors: number
  approx: boolean
}

export interface SessionTrace {
  available: boolean
  reason: string
  coverage: TraceCoverage | string
  steps: number
  notes: string[]
}

/**
 * ACP 逻辑槽：只有来源身份（场景 / 会话 / 层级 / 话题）、Agent 与时间。
 * 远端会话 id 与授权指纹不进管理面，这里也没有对应字段。
 */
export interface AcpSlotView {
  slot: string
  sceneKey: string
  tier: string
  topic: string
  agentId: string
  createdAt: number
  updatedAt: number
  lastActiveAt: number
}

/** 列表项。旧接口只有 key/kind/person/legacy/hasSession/source/时间，新字段缺失时取保守默认值。 */
export interface SessionListItem {
  key: string
  convKey: string
  kind: SessionKind
  person: string
  groupId: string
  role: SessionRole | ''
  /** 现行策略的角色 ID；没有现行授权时为空串。旧接口缺省。 */
  roleId?: string
  /** 角色展示名（策略角色名或按获准记录还原的标签，已脱敏）；旧接口缺省时回退三档标签。 */
  roleLabel?: string
  roleSource?: SessionRoleSource
  /** 已撤权 / 角色已删除等标注；空串表示无需说明。 */
  roleNote?: string
  legacy: boolean
  hasSession: boolean
  sessionId: string
  agentSessionId: string
  agentSlot: string
  sceneKey: string
  agentBackend: string
  /** 当前槽位为 ACP 时的 Agent ID；不是 ACP 时为空串。旧接口缺省，手工构造的对象可省略。 */
  agentId?: string
  /** 本会话的 ACP 逻辑槽；旧接口缺省，手工构造的对象可省略。 */
  acpSlots?: AcpSlotView[]
  createdAt: number
  updatedAt: number
  lastActiveAt: number
  source: string
  sources: string[]
  /** 旧接口无计数 → null（界面显示 —，不伪装成 0）。 */
  counts: SessionCounts | null
  lastQuestion: string
  lastAnswer: string
  lastOutcome: string
  lastError: string
  /** 新后端按最近实际用户回合派生；旧后端缺省时只用 lastOutcome 保守回退。 */
  executionStatus?: ExecutionStatus
  executionError: string
  executionAt: number
  /** 旧接口无轨迹信息 → null。 */
  trace: SessionTrace | null
  detailAllowed: boolean
}

export interface DiagnosticsDb {
  path: string
  exists: boolean
  size: number
  mtime: number
  error: string
}

export interface DiagnosticsRecordFile {
  name: string
  path: string
  exists: boolean
  size: number
  mtime: number
  windowBytes: number
  truncated: boolean
  error: string
}

export interface DiagnosticsTrajectory {
  path: string
  exists: boolean
  size: number
  lines: number
  error: string
}

export interface DiagnosticsToolAudit {
  path: string
  exists: boolean
  size: number
  hasToolEvents: boolean
  error: string
}

export interface DiagnosticsLimits {
  pageSize: number
  chatBytes: number
  trajectoryBytes: number
  toolAuditBytes: number
}

export interface DiagnosticsSkipped {
  sessionMapRows: number
  recordsLines: number
  systemEntries: number
  unresolvedKeys: string[]
  /** 新后端单独报告无归属/群级记录；旧后端缺省为 0。 */
  groupLevelRecords?: number
  /** 仅用于诊断，不表示读取错误。 */
  contextOnlyRecords?: number
  /** 无法归属到唯一获准来源而跳过的 ACP 槽行；旧后端缺省为 0。 */
  acpSlotRows?: number
}

/** 列表/详情共用的诊断块；旧接口没有 → null。 */
export interface SessionsDiagnostics {
  dataMode: string
  recordsDir: string
  recordsDirLabel: string
  db: DiagnosticsDb | null
  records: DiagnosticsRecordFile[]
  trajectory: DiagnosticsTrajectory | null
  toolAudit: DiagnosticsToolAudit | null
  instanceStartedAt: number
  agentBackend: string
  limits: DiagnosticsLimits | null
  skipped: DiagnosticsSkipped | null
}

export interface RecordsDirInfo {
  label: string
  path: string
  mode: string
}

export interface SessionsListResult {
  total: number
  page: number
  pageSize: number
  items: SessionListItem[]
  diagnostics: SessionsDiagnostics | null
  note: string
  /** 旧接口的 recordsDir 只是标签（如 "records（现网）"）；绝对路径优先取 diagnostics.recordsDir。 */
  recordsDirLabel: string
  recordsDirPath: string
  degraded: boolean
  degradedSources: string[]
}

/** 兼容旧调用方（如概览页）的类型别名。 */
export type SessionsListResp = SessionsListResult

export interface SessionsListParams {
  page: number
  pageSize: number
  kind?: string
  role?: string
  person?: string
  abnormal?: boolean
}

/* ---------------------------------- 详情 ---------------------------------- */

export interface DetailMessage {
  ts: number | string
  role: 'user' | 'bot'
  sender: string
  text: string
  fromKb: boolean
  meta: Obj
}

export interface ToolEvent {
  ts: string
  tool: string
  allowed?: boolean
  run_id?: string
  data?: unknown
  detail?: string
}

export interface TraceStep {
  kind: string
  tool: string
  args: string
  result: string
  isError: boolean
  at: number | string
  durationMs: number
  sessionId: string
  text: string
}

export interface TurnInbound {
  text: string
  quoted: string
  msgId: string
}

export interface TurnOutbound {
  text: string
  sent: boolean
  fromKb: boolean
  error: string
  replies: string[]
}

export interface SessionTurn {
  turnId: string
  kind: 'turn' | 'skip' | 'push'
  at: number
  ts: number | string
  person: string
  role: SessionRole | ''
  convKey: string
  sceneKey: string
  agentSlot: string
  agentBackend: string
  /** ACP 回合的 Agent ID；非 ACP 回合为空串。旧接口缺省，手工构造的对象可省略。 */
  agentId?: string
  agentSessionId: string
  runId: string
  intent: string
  outcome: string
  error: string
  durationMs: number
  inbound: TurnInbound | null
  outbound: TurnOutbound | null
  steps: TraceStep[]
  traceSource: string
}

export interface SessionDetailResult {
  key: string
  convKey: string
  kind: SessionKind
  person: string
  groupId: string
  role: SessionRole | ''
  legacy: boolean
  /** 合并后的列表项信息（新接口在 session 内，旧接口在顶层）。 */
  item: SessionListItem
  /** 原始会话映射；旧接口无映射时为 null。 */
  session: SessionListItem | null
  messages: DetailMessage[]
  turns: SessionTurn[]
  trace: SessionTrace
  diagnostics: SessionsDiagnostics | null
  recordsDir: RecordsDirInfo
  limitations: string[]
  toolEvents: ToolEvent[]
  note: string
  degraded: boolean
  degradedSources: string[]
}

/** 兼容旧调用方的类型别名。 */
export type SessionDetailResp = SessionDetailResult

/* -------------------------------- 请求与错误 ------------------------------- */

/** 带上响应 diagnostics 的接口错误：加载失败时仍能展示诊断信息。 */
export class SessionsApiError extends ApiError {
  constructor(message: string, status: number, readonly diagnostics: SessionsDiagnostics | null) {
    super(message, status)
    this.name = 'SessionsApiError'
  }
}

/** 与 lib/api.ts 相同的取数语义，额外保留错误响应里的 diagnostics。 */
async function requestJson(path: string, signal?: AbortSignal): Promise<Obj> {
  const res = await fetch('/api/admin' + path, { credentials: 'same-origin', headers: { accept: 'application/json' }, signal })
  const text = await res.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  if (res.status === 401) window.dispatchEvent(new Event('smbot:unauthorized'))
  const body = isObj(data) ? data : null
  if (!res.ok) {
    const message = str(body?.error) || str(body?.reason) || `HTTP ${res.status}`
    throw new SessionsApiError(message, res.status, normalizeDiagnostics(body?.diagnostics))
  }
  if (!body) throw new SessionsApiError('会话接口返回了非 JSON 数据', res.status, null)
  return body
}

export async function fetchSessions(params: SessionsListParams, signal?: AbortSignal): Promise<SessionsListResult> {
  const q = new URLSearchParams()
  q.set('page', String(params.page))
  q.set('pageSize', String(params.pageSize))
  if (params.kind) q.set('kind', params.kind)
  if (params.role) q.set('role', params.role)
  const person = (params.person ?? '').trim()
  if (person) q.set('person', person)
  if (params.abnormal) q.set('abnormal', '1')
  return normalizeListResponse(await requestJson(`/sessions?${q.toString()}`, signal))
}

export async function fetchSessionDetail(key: string, signal?: AbortSignal): Promise<SessionDetailResult> {
  return normalizeDetailResponse(await requestJson(`/sessions/detail?key=${encodeURIComponent(key)}`, signal))
}

/* --------------------------------- 归一化 --------------------------------- */

/** 剥后端前缀 + scene|scope|tier|topic 取 scope（与读侧 resolveReadKey 规则保持一致）。 */
function scopeOf(key: string): { scope: string; legacy: boolean } {
  const stripped = key.replace(/^(pi|print|sdk|http|fake|once|codeagent):/i, '')
  const parts = stripped.split('|')
  const scope = parts.length >= 4 ? parts[1] : stripped
  return { scope, legacy: scope.startsWith('p:') || scope.startsWith('g:') }
}

function inferFromKey(key: string): { kind: SessionKind; person: string; groupId: string; legacy: boolean } {
  const { scope, legacy } = scopeOf(key)
  if (scope.startsWith('dm_')) return { kind: 'dm', person: scope.slice(3), groupId: '', legacy }
  if (scope.startsWith('group_')) {
    const rest = scope.slice('group_'.length)
    const at = rest.lastIndexOf('_')
    if (at <= 0) return { kind: 'group', groupId: rest, person: '', legacy }
    return { kind: 'group', groupId: rest.slice(0, at), person: rest.slice(at + 1), legacy }
  }
  if (scope.startsWith('p:')) return { kind: 'dm', person: scope.slice(2), groupId: '', legacy: true }
  if (scope.startsWith('g:')) return { kind: 'group', groupId: scope.slice(2), person: '', legacy: true }
  if (/^(log|teamwork|watch|sched):/i.test(scope)) return { kind: 'system', person: '', groupId: '', legacy }
  return { kind: 'unknown', person: '', groupId: '', legacy }
}

function parseKind(v: unknown, key: string): SessionKind {
  if (v === 'dm' || v === 'group' || v === 'system') return v
  return inferFromKey(key).kind
}

function parseRole(v: unknown): SessionRole | '' {
  return v === 'admin' || v === 'team' || v === 'guest' ? v : ''
}

function parseRoleSource(v: unknown): SessionRoleSource | undefined {
  return v === 'policy' || v === 'recorded' || v === 'legacy' || v === 'none' ? v : undefined
}

function parseCounts(v: unknown): SessionCounts | null {
  if (!isObj(v)) return null
  return {
    turns: num(v.turns),
    user: num(v.user),
    bot: num(v.bot),
    tools: num(v.tools),
    errors: num(v.errors),
    approx: bool(v.approx),
  }
}

function parseTrace(v: unknown): SessionTrace | null {
  if (!isObj(v)) return null
  const coverage = str(v.coverage)
  return {
    available: bool(v.available),
    reason: str(v.reason),
    coverage: coverage || (bool(v.available) ? 'full' : 'none'),
    steps: num(v.steps),
    notes: list(v.notes).map(str).filter(Boolean),
  }
}

/** ACP 逻辑槽只取约定的元数据字段；其余字段（包括任何会话标识）一律不带进界面数据。 */
function parseAcpSlots(v: unknown): AcpSlotView[] {
  return list(v)
    .filter(isObj)
    .filter((slot) => Boolean(str(slot.slot)))
    .map((slot) => ({
      slot: str(slot.slot),
      sceneKey: str(slot.sceneKey),
      tier: str(slot.tier),
      topic: str(slot.topic),
      agentId: str(slot.agentId),
      createdAt: num(slot.createdAt),
      updatedAt: num(slot.updatedAt),
      lastActiveAt: num(slot.lastActiveAt),
    }))
}

/** ACP 回合的判定与后端读侧一致并从宽：算作 ACP 的回合，会话标识字段一律清空。 */
function isAcpPayload(turn: { agentBackend: string; agentId: string; agentSlot: string }): boolean {
  return turn.agentBackend.trim().toLowerCase() === 'acp' || turn.agentId !== '' || /^acp:/i.test(turn.agentSlot)
}

function normalizeListItem(v: unknown, fallbackKey = ''): SessionListItem {
  const o = isObj(v) ? v : {}
  const key = str(o.key) || str(o.convKey) || fallbackKey
  const convKey = str(o.convKey) || key
  const inferred = inferFromKey(convKey || key)
  const source = str(o.source)
  const sources = list(o.sources).map(str).filter(Boolean)
  return {
    key,
    convKey,
    kind: parseKind(o.kind, convKey || key),
    person: str(o.person) || inferred.person,
    groupId: str(o.groupId) || inferred.groupId,
    role: parseRole(o.role),
    roleId: str(o.roleId),
    roleLabel: str(o.roleLabel),
    roleSource: parseRoleSource(o.roleSource),
    roleNote: str(o.roleNote),
    legacy: bool(o.legacy) || inferred.legacy,
    hasSession: bool(o.hasSession),
    sessionId: str(o.sessionId),
    agentSessionId: str(o.agentSessionId),
    agentSlot: str(o.agentSlot),
    sceneKey: str(o.sceneKey),
    agentBackend: str(o.agentBackend),
    agentId: str(o.agentId),
    acpSlots: parseAcpSlots(o.acpSlots),
    createdAt: num(o.createdAt),
    updatedAt: num(o.updatedAt),
    lastActiveAt: num(o.lastActiveAt),
    source,
    sources: sources.length > 0 ? sources : source ? [source] : [],
    counts: parseCounts(o.counts),
    lastQuestion: str(o.lastQuestion),
    lastAnswer: str(o.lastAnswer),
    lastOutcome: str(o.lastOutcome),
    lastError: str(o.lastError),
    executionStatus: o.executionStatus === 'normal' || o.executionStatus === 'failed' || o.executionStatus === 'unknown' ? o.executionStatus : undefined,
    executionError: str(o.executionError),
    executionAt: num(o.executionAt),
    trace: parseTrace(o.trace),
    detailAllowed: o.detailAllowed !== false,
  }
}

function normalizeDiagnostics(v: unknown): SessionsDiagnostics | null {
  if (!isObj(v)) return null
  const dbRaw = isObj(v.db) ? v.db : null
  const trajectoryRaw = isObj(v.trajectory) ? v.trajectory : null
  const toolAuditRaw = isObj(v.toolAudit) ? v.toolAudit : null
  const limitsRaw = isObj(v.limits) ? v.limits : null
  const skippedRaw = isObj(v.skipped) ? v.skipped : null
  return {
    dataMode: str(v.dataMode),
    recordsDir: str(v.recordsDir),
    recordsDirLabel: str(v.recordsDirLabel),
    db: dbRaw
      ? { path: str(dbRaw.path), exists: bool(dbRaw.exists), size: num(dbRaw.size), mtime: num(dbRaw.mtime), error: str(dbRaw.error) }
      : null,
    records: list(v.records)
      .map((r): DiagnosticsRecordFile | null => {
        if (!isObj(r)) return null
        return {
          name: str(r.name),
          path: str(r.path),
          exists: bool(r.exists),
          size: num(r.size),
          mtime: num(r.mtime),
          windowBytes: num(r.windowBytes),
          truncated: bool(r.truncated),
          error: str(r.error),
        }
      })
      .filter((r): r is DiagnosticsRecordFile => r !== null),
    trajectory: trajectoryRaw
      ? { path: str(trajectoryRaw.path), exists: bool(trajectoryRaw.exists), size: num(trajectoryRaw.size), lines: num(trajectoryRaw.lines), error: str(trajectoryRaw.error) }
      : null,
    toolAudit: toolAuditRaw
      ? {
          path: str(toolAuditRaw.path),
          exists: bool(toolAuditRaw.exists),
          size: num(toolAuditRaw.size),
          hasToolEvents: bool(toolAuditRaw.hasToolEvents),
          error: str(toolAuditRaw.error),
        }
      : null,
    instanceStartedAt: num(v.instanceStartedAt),
    agentBackend: str(v.agentBackend),
    limits: limitsRaw
      ? {
          pageSize: num(limitsRaw.pageSize),
          chatBytes: num(limitsRaw.chatBytes),
          trajectoryBytes: num(limitsRaw.trajectoryBytes),
          toolAuditBytes: num(limitsRaw.toolAuditBytes),
        }
      : null,
    skipped: skippedRaw
      ? {
          sessionMapRows: num(skippedRaw.sessionMapRows),
          recordsLines: num(skippedRaw.recordsLines),
          systemEntries: num(skippedRaw.systemEntries),
          unresolvedKeys: list(skippedRaw.unresolvedKeys).map(str).filter(Boolean),
          groupLevelRecords: num(skippedRaw.groupLevelRecords),
          contextOnlyRecords: num(skippedRaw.contextOnlyRecords),
          acpSlotRows: num(skippedRaw.acpSlotRows),
        }
      : null,
  }
}

function normalizeListResponse(raw: Obj): SessionsListResult {
  const diagnostics = normalizeDiagnostics(raw.diagnostics)
  const rawItems = Array.isArray(raw.items) ? raw.items : Array.isArray(raw.sessions) ? raw.sessions : []
  return {
    total: num(raw.total),
    page: Math.max(1, num(raw.page) || 1),
    pageSize: Math.max(1, num(raw.pageSize) || 20),
    items: rawItems.map((item, i) => normalizeListItem(item, `unknown_${i}`)),
    diagnostics,
    note: str(raw.note),
    recordsDirLabel: diagnostics?.recordsDirLabel || str(raw.recordsDir),
    recordsDirPath: diagnostics?.recordsDir ?? '',
    degraded: raw.degraded === true,
    degradedSources: list(raw.degradedSources).map(str).filter(Boolean),
  }
}

function normalizeMessage(v: unknown): DetailMessage {
  const o = isObj(v) ? v : {}
  const meta = isObj(o.meta) ? o.meta : {}
  return {
    ts: rawTs(o.ts),
    role: o.role === 'bot' ? 'bot' : 'user',
    sender: str(o.sender),
    text: str(o.text),
    fromKb: bool(o.fromKb) || meta.fromKb === true,
    meta,
  }
}

function normalizeToolEvent(v: unknown): ToolEvent {
  const o = isObj(v) ? v : {}
  const allowed = typeof o.allowed === 'boolean' ? o.allowed : undefined
  return {
    ts: str(o.ts),
    tool: str(o.tool),
    allowed,
    run_id: str(o.run_id) || str(o.runId) || undefined,
    data: o.data,
    detail: str(o.detail) || str(o.error) || undefined,
  }
}

function normalizeStep(v: unknown): TraceStep {
  const o = isObj(v) ? v : {}
  return {
    kind: str(o.kind),
    tool: str(o.tool),
    args: str(o.args),
    result: str(o.result),
    isError: bool(o.isError),
    at: rawTs(o.at),
    durationMs: num(o.durationMs),
    sessionId: str(o.sessionId),
    text: str(o.text),
  }
}

function normalizeTurn(v: unknown): SessionTurn {
  const o = isObj(v) ? v : {}
  const kind: SessionTurn['kind'] = o.kind === 'skip' || o.kind === 'push' ? o.kind : 'turn'
  const inboundRaw = isObj(o.inbound) ? o.inbound : null
  const outboundRaw = isObj(o.outbound) ? o.outbound : null
  const agentSlot = str(o.agentSlot)
  const agentBackend = str(o.agentBackend)
  const agentId = str(o.agentId)
  // ACP 回合没有可展示的会话标识：远端会话 id 不进界面数据，回合级与步骤级一并清空。
  const acp = isAcpPayload({ agentBackend, agentId, agentSlot })
  return {
    turnId: str(o.turnId),
    kind,
    at: num(o.at),
    ts: rawTs(o.ts) || num(o.at),
    person: str(o.person),
    role: parseRole(o.role),
    convKey: str(o.convKey),
    sceneKey: str(o.sceneKey),
    agentSlot,
    agentBackend,
    agentId,
    agentSessionId: acp ? '' : str(o.agentSessionId),
    runId: str(o.runId),
    intent: str(o.intent),
    outcome: str(o.outcome),
    error: str(o.error),
    durationMs: num(o.durationMs),
    inbound: inboundRaw
      ? { text: str(inboundRaw.text), quoted: str(inboundRaw.quoted), msgId: str(inboundRaw.msgId) }
      : null,
    outbound: outboundRaw
      ? {
          text: str(outboundRaw.text),
          sent: outboundRaw.sent !== false,
          fromKb: bool(outboundRaw.fromKb),
          error: str(outboundRaw.error),
          replies: list(outboundRaw.replies).map(str).filter(Boolean),
        }
      : null,
    steps: list(o.steps).map(normalizeStep).map((step) => (acp ? { ...step, sessionId: '' } : step)),
    traceSource: str(o.traceSource) || (kind === 'push' ? 'push' : 'trajectory'),
  }
}

/** 旧接口没有 trace 字段：按回合/消息的实际情况给出诚实文案。 */
function deriveTrace(turns: SessionTurn[], messages: DetailMessage[]): SessionTrace {
  const steps = turns.reduce((n, t) => n + t.steps.length, 0)
  if (turns.length > 0) {
    const hasTrajectory = turns.some((t) => t.traceSource === 'trajectory')
    const hasLegacy = turns.some((t) => t.traceSource === 'legacy')
    if (hasTrajectory) {
      return {
        available: true,
        reason: steps === 0 ? '本回合没有工具调用' : '',
        coverage: steps === 0 ? 'replies' : 'full',
        steps,
        notes: hasLegacy ? ['部分历史回合没有执行过程记录，仅还原问答'] : [],
      }
    }
    return {
      available: false,
      reason: '升级前的历史数据没有执行过程记录，仅还原问答',
      coverage: 'replies',
      steps,
      notes: [],
    }
  }
  if (messages.length > 0) {
    return {
      available: false,
      reason: '升级前的历史数据没有执行过程记录，仅还原问答',
      coverage: 'replies',
      steps: 0,
      notes: [],
    }
  }
  return { available: false, reason: '该条目暂无可还原的问答或执行过程', coverage: 'none', steps: 0, notes: [] }
}

function normalizeRecordsDir(v: unknown, diagnostics: SessionsDiagnostics | null): RecordsDirInfo {
  if (isObj(v)) return { label: str(v.label), path: str(v.path), mode: str(v.mode) }
  const label = str(v)
  return { label, path: diagnostics?.recordsDir ?? '', mode: '' }
}

function normalizeDetailResponse(raw: Obj): SessionDetailResult {
  const sessionRaw = isObj(raw.session) ? raw.session : null
  const merged = normalizeListItem({ ...raw, ...(sessionRaw ?? {}), key: str(sessionRaw?.key) || str(raw.key) })
  const rawMessages = sessionRaw && Array.isArray(sessionRaw.messages) ? sessionRaw.messages : raw.messages
  const messages = list(rawMessages).map(normalizeMessage)
  const turns = list(raw.turns).map(normalizeTurn)
  const trace = parseTrace(raw.trace) ?? deriveTrace(turns, messages)
  const diagnostics = normalizeDiagnostics(raw.diagnostics)
  const limitations = list(raw.limitations).map(str).filter(Boolean)
  if (limitations.length === 0) {
    limitations.push('页面展示的是落盘记录（按尾部窗口读取），不代表进程内完整会话；权限审计不等同于执行轨迹。')
  }
  return {
    key: merged.key,
    convKey: merged.convKey,
    kind: merged.kind,
    person: merged.person,
    groupId: merged.groupId,
    role: merged.role,
    legacy: merged.legacy,
    item: merged,
    session: sessionRaw ? merged : null,
    messages,
    turns,
    trace,
    diagnostics,
    recordsDir: normalizeRecordsDir(raw.recordsDir, diagnostics),
    limitations,
    toolEvents: list(raw.toolEvents).map(normalizeToolEvent),
    note: str(raw.note),
    degraded: raw.degraded === true,
    degradedSources: list(raw.degradedSources).map(str).filter(Boolean),
  }
}

/** epoch 毫秒 → 本地时间格式化（0 / 无效 → 占位符） */
export function fmtMs(ms: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '—'
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString('zh-CN', { hour12: false })
}

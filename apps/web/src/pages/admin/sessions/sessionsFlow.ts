/** 会话页纯展示与状态逻辑：不访问 DOM，便于在 node 环境单测。 */
import type { SessionDetailResult, SessionListItem, SessionsDiagnostics, SessionRole, SessionTurn, TraceStep, TurnOutbound } from './sessionsApi'
import { fmtMs } from './sessionsApi'
import { fmtDuration, kindLabel, outcomeLabel, roleBadgeVariant, roleLabel, roleSourceLabel, stepKindLabel, type BadgeVariant } from './sessionsFormat'

export type SessionKindFilter = '' | 'dm' | 'group'
/** 角色筛选沿用后端旧三档：自定义角色在接口侧归入 team。 */
export type SessionRoleFilter = '' | SessionRole

export interface SessionFilterState {
  kind: SessionKindFilter
  role: SessionRoleFilter
  person: string
  abnormal: boolean
  page: number
}

export const DEFAULT_SESSION_FILTERS: SessionFilterState = { kind: '', role: '', person: '', abnormal: false, page: 1 }

export function parseSessionQuery(search: string): SessionFilterState {
  const q = new URLSearchParams(search)
  const rawKind = q.get('kind')
  const rawRole = q.get('role')
  const rawPage = Number(q.get('page'))
  return {
    kind: rawKind === 'dm' || rawKind === 'group' ? rawKind : '',
    role: rawRole === 'admin' || rawRole === 'team' || rawRole === 'guest' ? rawRole : '',
    person: (q.get('person') ?? '').trim(),
    abnormal: ['1', 'true', 'yes', 'on'].includes((q.get('abnormal') ?? '').toLowerCase()),
    page: Number.isFinite(rawPage) && rawPage > 0 ? Math.trunc(rawPage) : 1,
  }
}

export function buildSessionQuery(state: SessionFilterState): string {
  const q = new URLSearchParams()
  if (state.kind) q.set('kind', state.kind)
  if (state.role) q.set('role', state.role)
  const person = state.person.trim()
  if (person) q.set('person', person)
  if (state.abnormal) q.set('abnormal', '1')
  if (state.page > 1) q.set('page', String(Math.trunc(state.page)))
  const text = q.toString()
  return text ? `?${text}` : ''
}

export function hasActiveSessionFilters(state: Pick<SessionFilterState, 'kind' | 'role' | 'person' | 'abnormal'>): boolean {
  return Boolean(state.kind || state.role || state.person.trim() || state.abnormal)
}

export function sessionPageCount(total: number, pageSize: number): number {
  const size = Number.isFinite(pageSize) && pageSize > 0 ? Math.trunc(pageSize) : 20
  return Math.max(1, Math.ceil(Math.max(0, total) / size))
}

export function effectivePage(page: number, total: number, pageSize: number): number {
  const requested = Number.isFinite(page) && page > 0 ? Math.trunc(page) : 1
  return Math.min(requested, sessionPageCount(total, pageSize))
}

type ExecutionItem = Pick<SessionListItem, 'lastOutcome' | 'lastError' | 'executionStatus' | 'executionError'>

export function isExecutionFailed(item: ExecutionItem): boolean {
  return item.executionStatus ? item.executionStatus === 'failed' : item.lastOutcome === 'failed'
}

/** 新后端只给出执行错误；旧后端缺 executionStatus 时才回退到兼容字段 lastError。 */
export function failureReasonOf(item: Pick<ExecutionItem, 'executionStatus' | 'executionError' | 'lastError'>): string {
  return item.executionStatus ? item.executionError : item.lastError
}

export function rowOutcome(item: ExecutionItem): { text: string; tone: 'muted' | 'fail' } {
  if (isExecutionFailed(item)) {
    const error = failureReasonOf(item)
    return { text: error ? `执行失败 · ${error}` : '执行失败', tone: 'fail' }
  }
  if (item.executionStatus === 'normal') return { text: '最近执行正常', tone: 'muted' }
  if (item.executionStatus === 'unknown') return { text: '历史记录', tone: 'muted' }
  if (item.lastOutcome) return { text: outcomeLabel(item.lastOutcome), tone: 'muted' }
  return { text: '历史记录', tone: 'muted' }
}

export function degradedReason(input: {
  degraded?: boolean
  degradedSources?: string[]
  diagnostics?: SessionsDiagnostics | null
} | null): string | null {
  if (!input) return null
  const diagnostics = input.diagnostics
  const readFailed = input.degraded === true
    || Boolean(input.degradedSources?.length)
    || Boolean(diagnostics?.db?.error)
    || Boolean(diagnostics?.records.some((file) => file.error))
    || Boolean(diagnostics?.trajectory?.error)
    || Boolean(diagnostics?.toolAudit?.error)
  if (readFailed) return '部分记录读取失败，当前结果可能不完整。'
  if ((diagnostics?.skipped?.recordsLines ?? 0) > 0) return '部分记录无法解析，当前结果可能不完整。'
  return null
}

export function fmtRelative(ms: number, now = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const elapsed = Math.max(0, now - ms)
  if (elapsed < 60_000) return '刚刚'
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)} 分钟前`
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)} 小时前`
  if (elapsed < 7 * 86_400_000) return `${Math.floor(elapsed / 86_400_000)} 天前`
  return new Date(ms).toLocaleDateString('zh-CN')
}

export function createLatestGuard(): { next: () => number; isLatest: (id: number) => boolean } {
  let latest = 0
  return {
    next: () => ++latest,
    isLatest: (id: number) => id === latest,
  }
}

/* --------------------------------- 时间格式 --------------------------------- */

const pad = (value: number) => String(value).padStart(2, '0')

/** 当天只显示时分；更早显示月日与时分，跨年补年份。完整时间由调用方放进 title。 */
export function fmtActiveTime(ms: number, now = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const ref = new Date(now)
  if (date.toDateString() === ref.toDateString()) return time
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  return date.getFullYear() === ref.getFullYear() ? `${day} ${time}` : `${date.getFullYear()}-${day}`
}

/** 详情里的时刻：今天 / 昨天 / 日期，均带时分秒。 */
export function fmtDayTime(ms: number, now = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  const ref = new Date(now)
  const dayDiff = Math.round((startOfDay(ref) - startOfDay(date)) / 86_400_000)
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  if (dayDiff === 0) return `今天 ${time}`
  if (dayDiff === 1) return `昨天 ${time}`
  return `${day} ${time}`
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/* --------------------------------- 人员与标题 --------------------------------- */

export interface RoleDisplay {
  /** 主标签：接口的角色展示名（已脱敏）；旧接口缺省时回退三档标签；都没有则空串。 */
  label: string
  /** 撤权 / 删除等标注；空串表示无需说明。 */
  note: string
  /** 徽标配色：来源是获准记录（无现行授权）时用警示色，与现行授权区分。 */
  variant: BadgeVariant
  /** 完整说明（悬浮提示用）：标签 + 角色 ID + 来源 + 标注。 */
  title: string
}

/**
 * 会话角色的展示视图：优先接口给的角色展示名（现行策略角色名或按获准记录还原的标签），
 * 旧接口没有该字段时回退三档标签。来源与标注只陈述接口事实，不推断授权。
 */
export function roleDisplayOf(item: Pick<SessionListItem, 'role' | 'roleId' | 'roleLabel' | 'roleSource' | 'roleNote'>): RoleDisplay {
  const label = item.roleLabel || (item.role ? roleLabel(item.role) : '')
  const note = item.roleNote || ''
  const variant = item.roleSource === 'recorded' ? 'warning-light' : roleBadgeVariant(item.role)
  const title = [
    label,
    item.roleId ? `角色 ${item.roleId}` : '',
    roleSourceLabel(item.roleSource),
    note,
  ].filter(Boolean).join(' · ')
  return { label, note, variant, title }
}

/** 列表与详情共用的人员标题：优先工号，其次会话键。 */
export function sessionTitleOf(session: Pick<SessionListItem, 'person' | 'key'>): string {
  return session.person || session.key || '未识别会话'
}

/** 列表第二行：场景 · 群号（群聊）· 回合数；旧接口没有计数时不显示回合数。 */
export function sessionMetaOf(session: Pick<SessionListItem, 'kind' | 'groupId' | 'counts'>): string {
  const parts = [kindLabel(session.kind)]
  if (session.kind === 'group' && session.groupId) parts.push(`群 ${session.groupId}`)
  if (session.counts) parts.push(`${session.counts.turns} 回合`)
  return parts.join(' · ')
}

/** 详情副标题：场景 · 人员 · 回合数；群聊补充群号。 */
export function sessionDescriptionOf(
  session: Pick<SessionDetailResult, 'kind' | 'person' | 'groupId' | 'key' | 'turns' | 'messages'>,
): string {
  const parts = [kindLabel(session.kind)]
  if (session.kind === 'group' && session.groupId) parts.push(`群 ${session.groupId}`)
  parts.push(session.person || session.key || '人员未识别')
  parts.push(session.turns.length > 0 ? `${session.turns.length} 回合` : `${session.messages.length} 条消息`)
  return parts.join(' · ')
}

export type AvatarTone = 'brand' | 'success' | 'info' | 'warning'

const AVATAR_TONES: readonly AvatarTone[] = ['brand', 'success', 'info', 'warning']

/** 头像底色按人员/会话键稳定取色：同一个人在列表与详情保持一致，不代表任何业务状态。 */
export function avatarToneOf(id: string): AvatarTone {
  let hash = 0
  for (const char of id) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0
  return AVATAR_TONES[hash % AVATAR_TONES.length] ?? 'brand'
}

/** 头像字取姓名首字（仅中文等汉字姓名有意义）；工号这类标识返回空，由调用方显示人形图标。 */
export function avatarGlyphOf(name: string): string {
  const first = Array.from(name.trim())[0] ?? ''
  return /\p{Script=Han}/u.test(first) ? first : ''
}

/* --------------------------------- ACP 会话槽 --------------------------------- */

/** 当前槽位是否为 ACP：后端标为 acp，或带有 ACP Agent ID。 */
export function isAcpItem(item: Pick<SessionListItem, 'agentBackend' | 'agentId'>): boolean {
  return item.agentBackend.trim().toLowerCase() === 'acp' || Boolean(item.agentId)
}

/**
 * 「运行态映射」的说明。Pi 会话映射如实说已建立 / 未建立；
 * 没有 Pi 映射、只有进程内 ACP 会话槽时按 ACP 的实际语义说明，不套用「可续用会话」的说法。
 */
export function mappingStateOf(session: Pick<SessionListItem, 'hasSession' | 'acpSlots'> | null): string {
  if (!session) return '未建立'
  if (session.hasSession) return '已建立'
  if ((session.acpSlots?.length ?? 0) > 0) return 'ACP 会话（仅当前进程内续用）'
  return '未建立'
}

/** 「Agent 会话」一行的说明：ACP 没有可展示的会话标识。 */
export function agentSessionLabelOf(item: Pick<SessionListItem, 'agentBackend' | 'agentId' | 'agentSessionId'>): string {
  if (isAcpItem(item)) return 'ACP 远端会话标识不展示'
  return item.agentSessionId || '未记录'
}

export interface AcpSlotRow {
  key: string
  /** 逻辑槽原样。 */
  slot: string
  /** 场景 / 层级 / 话题 · Agent · 最近活动。 */
  detail: string
}

/** ACP 会话槽的展示行：一槽一行，只陈述接口给出的槽位、Agent 与时间。 */
export function acpSlotRowsOf(item: Pick<SessionListItem, 'acpSlots'>): AcpSlotRow[] {
  const seen = new Set<string>()
  const rows: AcpSlotRow[] = []
  for (const slot of item.acpSlots ?? []) {
    if (!slot.slot || seen.has(slot.slot)) continue
    seen.add(slot.slot)
    const parts = [slot.sceneKey, slot.tier, slot.topic].filter(Boolean).join(' / ')
    rows.push({
      key: slot.slot,
      slot: slot.slot,
      detail: [
        parts,
        `Agent ${slot.agentId || '未记录'}`,
        slot.lastActiveAt > 0 ? `最近 ${fmtMs(slot.lastActiveAt)}` : '',
      ].filter(Boolean).join(' · '),
    })
  }
  return rows
}

/* --------------------------------- 执行状态 --------------------------------- */

export type ExecutionTone = 'fail' | 'success' | 'warn' | 'muted'

/**
 * 「最近执行」：接口能判定时才给出结论（正常 / 当前失败）。
 * 旧接口没有 executionStatus 时回退到最近回合的结果；无法判定返回 null，界面显示占位符而不伪装成正常。
 */
export function executionStateOf(item: ExecutionItem): { text: string; tone: ExecutionTone } | null {
  if (isExecutionFailed(item)) return { text: '当前失败', tone: 'fail' }
  if (item.executionStatus === 'normal') return { text: '正常', tone: 'success' }
  if (item.executionStatus === 'unknown') return null
  if (!item.lastOutcome) return null
  return { text: outcomeLabel(item.lastOutcome), tone: item.lastOutcome === 'denied' ? 'warn' : 'muted' }
}

/** 详情里的状态徽标：label 用于对话卡片，short 用于执行过程卡片。 */
export function executionBadgeOf(item: ExecutionItem): { label: string; short: string; variant: BadgeVariant } | null {
  const state = executionStateOf(item)
  if (!state) return null
  if (state.tone === 'fail') return { label: '当前失败', short: '失败', variant: 'destructive-light' }
  if (state.tone === 'success') return { label: '执行正常', short: '正常', variant: 'success-light' }
  if (state.tone === 'warn') return { label: state.text, short: state.text, variant: 'warning-light' }
  return { label: state.text, short: state.text, variant: 'outline' }
}

/* --------------------------------- 回合视图 --------------------------------- */

/** 详情接口的 ts 可能是毫秒数，也可能是 chat.jsonl 里的时间字符串。 */
export function tsToMs(ts: number | string): number {
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : 0
  const raw = ts.trim()
  if (!raw) return 0
  if (/^\d{10,}$/.test(raw)) return Number(raw)
  const parsed = Date.parse(raw)
  return Number.isNaN(parsed) ? 0 : parsed
}

/** 回合发生时间：优先数值 at，其次解析 ts。 */
export function turnTimeMs(turn: Pick<SessionTurn, 'at' | 'ts'>): number {
  return Number.isFinite(turn.at) && turn.at > 0 ? turn.at : tsToMs(turn.ts)
}

/** 详情按最新回合在前展示；时间相同时保持接口给出的先后顺序。 */
export function turnsNewestFirst(turns: SessionTurn[]): SessionTurn[] {
  return turns
    .map((turn, index) => ({ turn, index }))
    .sort((a, b) => turnTimeMs(b.turn) - turnTimeMs(a.turn) || a.index - b.index)
    .map((entry) => entry.turn)
}

export function turnErrorOf(turn: Pick<SessionTurn, 'error'> & { outbound?: Pick<TurnOutbound, 'error'> | null }): string {
  return turn.error || turn.outbound?.error || ''
}

/**
 * 回合是否失败：结果为 failed 或带错误文本，与后端判定「最近执行」的口径一致；任一步骤报错也算。
 * outbound.sent === false 单独不算失败：升级前还原的历史回合没有发送信息，缺省就是 false。
 */
export function turnFailed(turn: Pick<SessionTurn, 'error' | 'outcome' | 'steps'> & { outbound?: Pick<TurnOutbound, 'error'> | null }): boolean {
  return Boolean(turnErrorOf(turn)) || turn.outcome === 'failed' || turn.steps.some((step) => step.isError)
}

/** Bot 实际发出的文本：正常回合取 outbound.text；提前结束的回合只有分条 replies 或助手步骤文本。 */
export function turnBotTextOf(turn: Pick<SessionTurn, 'steps' | 'outbound'>): string {
  const assistantText = turn.steps
    .filter((step) => step.kind === 'assistant')
    .map((step) => step.text)
    .filter(Boolean)
    .join('\n\n')
  const replies = (turn.outbound?.replies ?? []).filter((reply) => reply.trim() !== '')
  return turn.outbound?.text || assistantText || replies.join('\n\n')
}

/**
 * 需要单独列出的分条回复：正常回合 outbound.text 已包含整段回复，replies 只是同一段文本的分条，不重复铺一遍；
 * 仅当分多条、或单条内容与正文不同（提前结束只发了分条）时才单独列出。
 */
export function extraRepliesOf(turn: Pick<SessionTurn, 'steps' | 'outbound'>): string[] {
  const replies = (turn.outbound?.replies ?? []).filter((reply) => reply.trim() !== '')
  const joined = replies.join('\n\n')
  if (joined !== '' && joined.trim() === turnBotTextOf(turn).trim()) return []
  return replies.length > 1 || (replies.length === 1 && replies[0].trim() !== turnBotTextOf(turn).trim()) ? replies : []
}

/** 折叠态的回合摘要：提问摘要 · 知识库 · 耗时。 */
export function turnSummaryOf(turn: Pick<SessionTurn, 'inbound' | 'outbound' | 'durationMs'>): string {
  const question = turn.inbound?.text.trim()
  return [
    question ? `“${question}”` : '',
    turn.outbound?.fromKb ? '知识库' : '',
    turn.durationMs > 0 ? `耗时 ${fmtDuration(turn.durationMs)}` : '',
  ].filter(Boolean).join(' · ')
}

/* --------------------------------- 执行时间线 --------------------------------- */

export type TimelineItem =
  | { kind: 'tool'; key: string; name: string; args: string; result: string; isError: boolean; durationMs: number; sessionId: string }
  | { kind: 'step'; key: string; step: TraceStep }

/**
 * 把回合步骤整理成按发生顺序排列的执行时间线：tool_start / tool_end 按工具名配对成一次调用，
 * 其余步骤原样保留。助手输出步骤已作为回复正文展示，这里跳以免重复。
 * 配不上 tool_end 的开始事件保留在末尾，不吞掉过程。
 */
export function executionItemsOf(steps: TraceStep[]): TimelineItem[] {
  const items: TimelineItem[] = []
  const pending = new Map<string, Array<{ step: TraceStep; index: number }>>()
  const toolOf = (start: TraceStep | undefined, end: TraceStep | undefined, index: number): TimelineItem => ({
    kind: 'tool',
    key: `tool-${index}`,
    name: end?.tool || start?.tool || '工具',
    args: start?.args ?? '',
    result: end?.result || end?.text || '',
    isError: end?.isError || Boolean(start?.isError),
    durationMs: end?.durationMs || start?.durationMs || 0,
    sessionId: end?.sessionId || start?.sessionId || '',
  })
  steps.forEach((step, index) => {
    if (step.kind === 'tool_start') {
      const key = step.tool || 'tool'
      const queue = pending.get(key) ?? []
      queue.push({ step, index })
      pending.set(key, queue)
      return
    }
    if (step.kind === 'tool_end') {
      const start = pending.get(step.tool || 'tool')?.shift()
      items.push(toolOf(start?.step, step, index))
      return
    }
    if (step.kind !== 'assistant') items.push({ kind: 'step', key: `step-${index}`, step })
  })
  for (const queue of pending.values()) {
    for (const { step, index } of queue) items.push(toolOf(step, undefined, index))
  }
  return items
}

export interface ExecutionNode {
  key: string
  tone: 'success' | 'error' | 'neutral'
  icon: 'tool' | 'router' | 'agent' | 'note' | 'reply'
  title: string
  status: string
  durationMs: number
  desc: string
  /** 工具调用节点：可展开查看参数与结果。 */
  call?: { name: string; args: string; result: string; isError: boolean }
}

/** 有执行过程可展示的回合（最新在前）：升级前由问答还原的回合没有步骤，不进入执行过程。 */
export function executionTurnsOf(turns: SessionTurn[]): SessionTurn[] {
  return turnsNewestFirst(turns).filter((turn) => turn.traceSource !== 'legacy')
}

/** 执行过程头部的计数：工具数按配对后的调用计，步骤数为接口返回的原始步骤数。 */
export function executionTotalsOf(turns: Pick<SessionTurn, 'steps'>[]): { tools: number; steps: number } {
  return turns.reduce(
    (total, turn) => ({
      tools: total.tools + executionItemsOf(turn.steps).filter((item) => item.kind === 'tool').length,
      steps: total.steps + turn.steps.length,
    }),
    { tools: 0, steps: 0 },
  )
}

/** 详情「对话记录」右侧的时刻：最新回合的时间；没有回合时退回最新消息，再退回最近活跃时间。 */
export function latestDialogueMs(
  detail: Pick<SessionDetailResult, 'turns' | 'messages'> & { item: Pick<SessionListItem, 'lastActiveAt'> },
): number {
  const turnAt = Math.max(0, ...detail.turns.map(turnTimeMs))
  if (turnAt > 0) return turnAt
  const messageAt = Math.max(0, ...detail.messages.map((message) => tsToMs(message.ts)))
  return messageAt > 0 ? messageAt : detail.item.lastActiveAt
}

const STEP_ICONS: Record<string, ExecutionNode['icon']> = { router: 'router', agent_start: 'agent', agent_end: 'agent', note: 'note' }

/** 取第一行非空文本作为节点摘要，完整内容由调用方放进 title 或展开区。 */
function firstLineOf(text: string): string {
  return text.split('\n').map((line) => line.trim()).find(Boolean) ?? ''
}

/**
 * 回合的执行节点：步骤按发生顺序排列，末尾补一个「回复与推送」节点说明本轮结果。
 * 末节点只陈述接口记录的发送状态，不推断原因：未发送时附上错误文本或结果标签。
 */
export function executionNodesOf(turn: Pick<SessionTurn, 'kind' | 'outcome' | 'error' | 'steps' | 'outbound'>): ExecutionNode[] {
  const nodes = executionItemsOf(turn.steps).map((item): ExecutionNode => {
    if (item.kind === 'tool') {
      return {
        key: item.key,
        tone: item.isError ? 'error' : 'success',
        icon: 'tool',
        title: item.name,
        status: item.isError ? '错误' : '完成',
        durationMs: item.durationMs,
        desc: firstLineOf(item.isError ? item.result || item.args : item.args || item.result),
        call: { name: item.name, args: item.args, result: item.result, isError: item.isError },
      }
    }
    const step = item.step
    return {
      key: item.key,
      tone: step.isError ? 'error' : 'neutral',
      icon: STEP_ICONS[step.kind] ?? 'note',
      title: stepKindLabel(step.kind),
      status: step.isError ? '错误' : '已记录',
      durationMs: step.durationMs,
      desc: step.text,
    }
  })
  const outbound = turn.outbound
  if (outbound) {
    // 跳过回合按设计不回复，缺省的 sent=false 属于预期结果，不表述为「未发送」。
    const skipped = turn.kind === 'skip'
    const delivered = outbound.sent !== false
    nodes.push({
      key: 'delivery',
      tone: delivered ? 'success' : 'neutral',
      icon: 'reply',
      title: turn.kind === 'push' ? '主动推送' : '回复与推送',
      status: delivered ? '已发送' : skipped ? '未回复' : '未发送',
      durationMs: 0,
      desc: delivered || skipped ? '' : turnErrorOf(turn) || outcomeLabel(turn.outcome),
    })
  }
  return nodes
}

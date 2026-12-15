/** 会话记录页的展示映射：徽标文案 / 颜色、时间与大小格式化。 */
import { fmtMs, type SessionCounts, type SessionKind, type SessionRole, type SessionRoleSource, type SessionTrace } from './sessionsApi'

export type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'info' | 'warning' | 'premium' | 'outline' | 'ghost'

const KIND_LABELS: Record<SessionKind, string> = { dm: '私聊', group: '群聊', system: '系统', unknown: '未知' }

export function kindLabel(kind: SessionKind | string): string {
  return KIND_LABELS[kind as SessionKind] ?? '未知'
}

export function kindBadgeVariant(kind: SessionKind | string): BadgeVariant {
  if (kind === 'dm') return 'info'
  if (kind === 'group') return 'default'
  if (kind === 'system') return 'outline'
  return 'secondary'
}

const ROLE_LABELS: Record<SessionRole, string> = { admin: '管理员', team: '团队成员', guest: '游客' }

export function roleLabel(role: SessionRole | string): string {
  return ROLE_LABELS[role as SessionRole] ?? '未识别'
}

export function roleBadgeVariant(role: SessionRole | string): BadgeVariant {
  if (role === 'admin') return 'premium'
  if (role === 'team') return 'info'
  if (role === 'guest') return 'secondary'
  return 'outline'
}

/** 角色展示来源的说明：接口带 roleSource 时标注角色信息的出处。 */
const ROLE_SOURCE_LABELS: Record<SessionRoleSource, string> = {
  policy: '现行策略',
  recorded: '获准记录',
  legacy: '旧名单（迁移期）',
  none: '未核实',
}

export function roleSourceLabel(source: SessionRoleSource | string | undefined): string {
  if (!source) return ''
  return ROLE_SOURCE_LABELS[source as SessionRoleSource] ?? ''
}

const SOURCE_LABELS: Record<string, string> = {
  trajectory: '轨迹',
  session_map: '会话映射',
  acp_sessions: 'ACP 会话',
  chat: '问答',
  questions: '问答',
  idle: '闲置',
  records: '记录',
  tool_audit: '审计',
}

export function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? (source || '未知')
}

export function sourceBadgeVariant(source: string): BadgeVariant {
  if (source === 'trajectory') return 'default'
  if (source === 'session_map' || source === 'acp_sessions') return 'info'
  if (source === 'chat' || source === 'questions') return 'secondary'
  if (source === 'records') return 'warning'
  if (source === 'idle') return 'outline'
  return 'outline'
}

/** 执行后端的展示名：ACP 用规范写法，其余沿用接口原值。 */
export function backendLabel(backend: string | null | undefined): string {
  const raw = String(backend ?? '')
  return raw.trim().toLowerCase() === 'acp' ? 'ACP' : raw
}

const OUTCOME_LABELS: Record<string, string> = {
  replied: '已回复',
  silent: '静默',
  buffered: '已缓冲',
  denied: '被拒绝',
  duplicate: '重复消息',
  loop_guard: '循环拦截',
  cancelled: '已取消',
  reset: '已重置',
  queued: '排队中',
  failed: '失败',
}

export function outcomeLabel(outcome: string): string {
  return OUTCOME_LABELS[outcome] ?? outcome
}

export function outcomeBadgeVariant(outcome: string): BadgeVariant {
  if (outcome === 'replied') return 'default'
  if (outcome === 'failed') return 'destructive'
  // 被拒绝是策略拦截的预期结果，按设计稿用警示色，不与执行失败同级。
  if (outcome === 'denied') return 'warning'
  if (outcome === 'loop_guard') return 'warning'
  if (outcome === 'buffered' || outcome === 'queued') return 'info'
  return 'outline'
}

export function dataModeLabel(mode: string): string {
  if (mode === 'shared') return '现网共享数据'
  if (mode === 'isolated') return '开发隔离数据'
  return '数据模式未知'
}

export function coverageLabel(coverage: string): string {
  if (coverage === 'full') return '完整执行过程'
  if (coverage === 'replies') return '仅问答/回复'
  if (coverage === 'none') return '无执行过程'
  return coverage || '未知覆盖'
}

export function traceBadge(trace: SessionTrace | null): { label: string; variant: BadgeVariant; title: string } | null {
  if (!trace) return null
  if (trace.available) {
    if (trace.coverage === 'replies') {
      return { label: '仅问答', variant: 'outline', title: trace.reason || '有回复记录，但没有工具调用步骤' }
    }
    return { label: '有轨迹', variant: 'default', title: trace.reason || `已记录 ${trace.steps} 个执行过程步骤` }
  }
  return { label: '无轨迹', variant: 'warning', title: trace.reason || '升级前的历史数据没有执行过程记录' }
}

export function turnKindLabel(kind: string): string {
  if (kind === 'push') return '推送'
  if (kind === 'skip') return '跳过'
  return '回合'
}

export function turnKindBadgeVariant(kind: string): BadgeVariant {
  if (kind === 'push') return 'warning'
  if (kind === 'skip') return 'outline'
  return 'secondary'
}

export function stepKindLabel(kind: string): string {
  if (kind === 'agent_start') return 'Agent 开始'
  if (kind === 'agent_end') return 'Agent 结束'
  if (kind === 'assistant') return '助手输出'
  if (kind === 'router') return '路由'
  if (kind === 'note') return '备注'
  if (kind === 'tool_start') return '工具开始'
  if (kind === 'tool_end') return '工具结束'
  return kind || '过程'
}

export function fmtCount(v: number | null | undefined): string {
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : '—'
}

/** 回合/工具计数的短标签，旧接口无 counts 时返回空数组。 */
export function countParts(counts: SessionCounts | null): string[] {
  if (!counts) return []
  const parts = [`${counts.turns} 回合`, `${counts.tools} 工具`]
  if (counts.errors > 0) parts.push(`${counts.errors} 错误`)
  if (counts.approx) parts.push('近似')
  return parts
}

export function fmtWhen(ts: number | string): string {
  if (typeof ts === 'number') return fmtMs(ts)
  const raw = ts.trim()
  if (!raw) return '—'
  const parsed = Date.parse(raw)
  return Number.isNaN(parsed) ? raw : fmtMs(parsed)
}

export function fmtBytes(size: number | null | undefined): string {
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return '—'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(2)} MB`
}

export function fmtDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(1)} s`
}

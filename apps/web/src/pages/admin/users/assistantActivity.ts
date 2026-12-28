import type { AcpWorkspaceView, assistantRows } from './acpWorkspace'
import { ACTIVITY_DAY_MS, activityDate, parseActivityRange, type EmployeeActivityRange } from '../../../../../smbot/src/admin/employee-activity-range'

export type AssistantRow = ReturnType<typeof assistantRows>[number]
export type Period = 7 | 30 | EmployeeActivityRange
export type Source = 'all' | 'own' | 'outgoing' | 'incoming'
type Counts = { complete: number; failed: number; interrupted: number; elapsedMs: number; timed: number }
type Day = Counts & { date: string; agentId: string; failedConversation: string | null }
export type Activity = {
  today: string
  days: Day[]
  waiting: { agentId: string; conversationId: string }[]
  conversations?: { agentId: string; total: number }[]
  modelCounts?: { agentId: string; total: number }[]
  range?: EmployeeActivityRange
}

export function validActivity(data: Activity) {
  const count = (v: number) => Number.isSafeInteger(v) && v >= 0
  return data && activityDate(data.today) && Array.isArray(data.days) && Array.isArray(data.waiting)
    && (!data.range || (!!parseActivityRange(data.range.from, data.range.to) && data.range.to <= data.today))
    && data.days.every(d => typeof d.agentId === 'string' && activityDate(d.date)
      && [d.complete, d.failed, d.interrupted, d.elapsedMs, d.timed].every(count) && d.timed <= d.complete
      && (d.failedConversation === null || typeof d.failedConversation === 'string'))
    && data.waiting.every(w => typeof w.agentId === 'string' && typeof w.conversationId === 'string')
    && [data.conversations, data.modelCounts].every(totals => totals === undefined ||
      (Array.isArray(totals) && totals.every(row => row && typeof row.agentId === 'string' && count(row.total))))
}

export function inSource(row: AssistantRow, source: Source) {
  switch (source) {
    case 'own': return row.canManage
    case 'incoming': return !!row.sharedProfile
    case 'outgoing': return row.profile?.shared === true && row.canManage
    case 'all': return true
  }
}

export function connectionIssue(row: AssistantRow, nodes: AcpWorkspaceView['nodes']) {
  if (row.sharedProfile || row.bot?.hidden) return
  if (row.bot?.missing) return '已失效'
  if (row.offline) return
  const host = row.profile?.hostId ?? row.bot?.hostId
  if (!host) return '未绑定'
  const state = nodes[host]?.state
  if (state === 'online') return
  return state === 'revoked' ? '配对已撤销' : state === 'offline' ? '电脑离线' : '未连接'
}

export function assistantAvailability(row: AssistantRow, nodes: AcpWorkspaceView['nodes'], canUseDigitalEmployee = false) {
  if (row.bot?.hidden) return { label: '已隐藏', variant: 'outline', canChat: false } as const
  if (row.bot?.missing) return { label: '已失效', variant: 'destructive-light', canChat: false } as const
  if (row.offline) return { label: '已停用', variant: 'outline', canChat: false } as const
  if (row.sharedProfile) return { label: '同事共享', variant: 'outline', canChat: canUseDigitalEmployee } as const
  const issue = connectionIssue(row, nodes)
  if (issue) return { label: issue, variant: 'destructive-light', canChat: false } as const
  const canChat = canUseDigitalEmployee || !!row.bot
  return { label: canChat ? '可对话' : '已启用', variant: canChat ? 'success-light' : 'outline', canChat } as const
}

export function activityBounds(today: string, period: Period): EmployeeActivityRange {
  if (typeof period !== 'number') return period
  const start = Date.parse(today) - (period - 1) * ACTIVITY_DAY_MS
  return { from: new Date(start).toISOString().slice(0, 10), to: today }
}

export function activityPeriodLabel(period: Period) {
  return typeof period === 'number' ? `近 ${period} 天` : `${period.from} 至 ${period.to}`
}

function emptyCounts() {
  return { complete: 0, failed: 0, interrupted: 0, elapsedMs: 0, timed: 0, total: 0 }
}

function add(target: ReturnType<typeof emptyCounts>, d: Counts) {
  target.complete += d.complete
  target.failed += d.failed
  target.interrupted += d.interrupted
  target.total += d.complete + d.failed + d.interrupted
  target.timed += d.timed
  target.elapsedMs += d.elapsedMs
}

export function activitySummary(data: Activity, period: Period, rows: AssistantRow[]) {
  const { from, to } = activityBounds(data.today, period)
  const start = Date.parse(from)
  const length = (Date.parse(to) - start) / ACTIVITY_DAY_MS + 1
  const crossesYear = from.slice(0, 4) !== to.slice(0, 4)
  const series = Array.from({ length }, (_, i) => {
    const date = new Date(start + i * ACTIVITY_DAY_MS).toISOString().slice(0, 10)
    return { date, label: (crossesYear ? date : date.slice(5)).replaceAll('-', '/'), ...emptyCounts() }
  })
  const dates = new Map(series.map(d => [d.date, d]))
  const total = emptyCounts()
  const agents = new Map(rows.map(row => [row.id, {
    ...emptyCounts(), days: new Map<string, Day>(), waiting: [] as string[], lastFailure: '', failedConversation: '',
  }]))
  for (const d of data.days) {
    const agent = agents.get(d.agentId)
    const day = dates.get(d.date)
    if (!agent || !day) continue
    add(total, d)
    agent.days.set(d.date, d)
    add(agent, d)
    add(day, d)
    if (d.failedConversation && d.date > agent.lastFailure) {
      agent.lastFailure = d.date
      agent.failedConversation = d.failedConversation
    }
  }
  for (const w of data.waiting) agents.get(w.agentId)?.waiting.push(w.conversationId)
  return { series, totals: total, agents }
}

export type ActivitySummary = ReturnType<typeof activitySummary>
export type AgentActivity = NonNullable<ReturnType<ActivitySummary['agents']['get']>>

export function activityRates(counts: Counts) {
  const { complete, failed, elapsedMs, timed, interrupted } = counts
  return {
    total: complete + failed + interrupted,
    completion: complete + failed ? 100 * complete / (complete + failed) : null,
    seconds: timed ? elapsedMs / timed / 1000 : null,
  }
}

export function metrics(counts: Counts) {
  const { total, completion, seconds } = activityRates(counts)
  return [
    ['已结束轮次', String(total)],
    ['回复完成率', completion !== null ? completion.toFixed(1) + '%' : '—'],
    ['平均耗时', seconds !== null ? seconds.toFixed(1) + ' 秒' : '—'],
  ]
}

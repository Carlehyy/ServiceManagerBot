import { describe, expect, it } from 'vitest'
import { activityRates, activitySummary, assistantAttention, assistantAvailability, connectionIssue, inSource, metrics, validActivity, type Activity, type AssistantRow } from './assistantActivity'
import type { AcpWorkspaceView } from './acpWorkspace'

const mine = { id: 'mine', canManage: true, profile: { hostId: 'pc', shared: true } } as AssistantRow
const shared = { id: 'shared', sharedProfile: { hostName: 'pc' }, canManage: false } as AssistantRow
const counts = { complete: 2, failed: 1, interrupted: 5, elapsedMs: 800, timed: 1 }
const data: Activity = {
  today: '2026-01-02',
  days: [
    { ...counts, agentId: 'mine', date: '2026-01-02', failedConversation: 'new' },
    { ...counts, agentId: 'mine', date: '2025-12-27', failedConversation: 'old' },
    { ...counts, agentId: 'shared', date: '2025-12-26', failedConversation: 'earlier' },
    { ...counts, agentId: 'hidden', date: '2026-01-01', failedConversation: 'excluded' },
  ],
  waiting: [{ agentId: 'shared', conversationId: 'current' }, { agentId: 'hidden', conversationId: 'other' }],
}

describe('我的助手统计', () => {
  it('只有确认可连接的自有助手才标记可对话，保留共享助手的访问入口', () => {
    const node = { state: 'online', lastSeenAt: null, daemonVersion: null, computerName: null, os: null, update: null } as const
    expect(assistantAvailability(mine, { pc: node }, true)).toMatchObject({ label: '可对话', canChat: true })
    expect(assistantAvailability(mine, { pc: { ...node, state: 'offline' } }, true)).toMatchObject({ label: '电脑离线', canChat: false })
    expect(assistantAvailability({ ...mine, offline: true }, { pc: node }, true)).toMatchObject({ label: '已停用', canChat: false })
    expect(assistantAvailability(shared, {}, true)).toMatchObject({ label: '同事共享', canChat: true })
    expect(assistantAvailability(mine, { pc: node }, false)).toMatchObject({ label: '已启用', canChat: false })
  })

  it('关注项只统计其他条件筛选后仍在清单里的助手', () => {
    const usage = activitySummary(data, 7, [mine, shared]).agents
    const base = [mine, shared].filter(row => inSource(row, 'incoming'))
    const groups = assistantAttention(base, {}, usage)
    expect([...groups.waiting]).toEqual(['shared'])
    expect(groups.failed.size).toBe(0)
    expect(groups.connection.size).toBe(0)
    expect([...assistantAttention([mine], {}, usage).failed]).toEqual(['mine'])
  })

  it('补齐跨年日期，周期限制历史，当前待答独立于时间段，汇总只含列表可见助手', () => {
    const week = activitySummary(data, 7, [mine, shared])
    expect(week.series.map(d => d.total)).toEqual([8, 0, 0, 0, 0, 0, 8])
    expect(week.series.map(activityRates).map(d => d.seconds)).toEqual([0.8, null, null, null, null, null, 0.8])
    expect(activityRates({ ...counts, complete: 0, timed: 0 }).completion).toBe(0)
    expect(activityRates({ ...counts, failed: 0, complete: 0, timed: 0 }).completion).toBeNull()
    expect(week.totals.total).toBe(16)
    expect(week.agents.get('mine')?.failedConversation).toBe('new')
    expect(week.agents.get('shared')).toMatchObject({ total: 0, waiting: ['current'] })
    expect(week.agents.has('hidden')).toBe(false)
    expect(activitySummary(data, 30, [mine, shared]).totals.total).toBe(24)
  })
  it('中断单列，耗时只平均有计时的完成回复，零分母不冒充 0%', () => {
    expect(metrics(counts).map(v => v[1])).toEqual(['8', '66.7%', '0.8 秒'])
    expect(metrics({ ...counts, complete: 0, failed: 0, timed: 0 }).map(v => v[1])).toEqual(['5', '—', '—'])
    expect(validActivity(data)).toBe(true)
    expect(validActivity({ ...data, days: [{ ...data.days[0], failed: -1 }] })).toBe(false)
    expect(validActivity({ ...data, today: 'broken' })).toBe(false)
  })
  it('按共享方向筛选，电脑异常不包含同事或主动停用的助手', () => {
    const nodes: AcpWorkspaceView['nodes'] = { pc: { state: 'offline', lastSeenAt: null, daemonVersion: null, computerName: null, os: null, update: null } }
    expect([mine, shared].filter(row => inSource(row, 'outgoing'))).toEqual([mine])
    expect([mine, shared].filter(row => inSource(row, 'incoming'))).toEqual([shared])
    expect(connectionIssue(shared, nodes)).toBeUndefined()
    expect(connectionIssue({ ...mine, offline: true }, nodes)).toBeUndefined()
    expect(connectionIssue(mine, nodes)).toBe('电脑离线')
    expect(connectionIssue(mine, {})).toBe('未连接')
    expect(connectionIssue({ ...mine, bot: { missing: true } } as AssistantRow, nodes)).toBe('已失效')
    nodes.pc.state = 'online'
    expect(connectionIssue(mine, nodes)).toBeUndefined()
  })
})

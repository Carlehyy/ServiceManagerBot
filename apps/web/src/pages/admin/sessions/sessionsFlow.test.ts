import { describe, expect, it } from 'vitest'
import type { SessionListItem, SessionsDiagnostics } from './sessionsApi'
import { fmtMs } from './sessionsApi'
import { fmtWhen } from './sessionsFormat'
import {
  DEFAULT_SESSION_FILTERS,
  buildSessionQuery,
  createLatestGuard,
  degradedReason,
  effectivePage,
  fmtRelative,
  hasActiveSessionFilters,
  isExecutionFailed,
  parseSessionQuery,
  roleDisplayOf,
  rowOutcome,
  sessionPageCount,
} from './sessionsFlow'

function diagnostics(overrides: Partial<SessionsDiagnostics> = {}): SessionsDiagnostics {
  return {
    dataMode: 'isolated',
    recordsDir: '',
    recordsDirLabel: '隔离记录',
    db: { path: '', exists: true, size: 1, mtime: 1, error: '' },
    records: [],
    trajectory: { path: '', exists: true, size: 1, lines: 1, error: '' },
    toolAudit: { path: '', exists: true, size: 1, hasToolEvents: false, error: '' },
    instanceStartedAt: 0,
    agentBackend: 'pi',
    limits: null,
    skipped: { sessionMapRows: 0, recordsLines: 0, systemEntries: 0, unresolvedKeys: [] },
    ...overrides,
  }
}

function outcomeItem(overrides: Partial<Pick<SessionListItem, 'lastOutcome' | 'lastError' | 'executionStatus' | 'executionError'>> & { counts?: SessionListItem['counts'] } = {}) {
  return { lastOutcome: '', lastError: '', executionStatus: undefined, executionError: '', counts: null, ...overrides }
}

describe('会话页纯状态逻辑（node 环境，不渲染组件）', () => {
  it('URL 筛选可往返，并忽略非法参数', () => {
    expect(buildSessionQuery(DEFAULT_SESSION_FILTERS)).toBe('')
    const state = parseSessionQuery('?kind=group&role=team&person=%20h00900001%20&abnormal=yes&page=3')
    expect(state).toEqual({ kind: 'group', role: 'team', person: 'h00900001', abnormal: true, page: 3 })
    expect(parseSessionQuery(buildSessionQuery(state))).toEqual(state)
    expect(parseSessionQuery('?kind=system&role=root&page=-4&abnormal=abc')).toEqual(DEFAULT_SESSION_FILTERS)
  })

  it('只保留有效筛选，页码不越界', () => {
    expect(hasActiveSessionFilters({ kind: '', role: '', person: '  ', abnormal: false })).toBe(false)
    expect(hasActiveSessionFilters({ kind: '', role: 'guest', person: '', abnormal: false })).toBe(true)
    expect(hasActiveSessionFilters({ kind: '', role: '', person: '', abnormal: true })).toBe(true)
    expect(sessionPageCount(0, 20)).toBe(1)
    expect(effectivePage(5, 60, 20)).toBe(3)
    expect(effectivePage(2, 60, 20)).toBe(2)
    expect(effectivePage(0, 0, 20)).toBe(1)
  })

  it('角色展示视图：接口角色名优先，旧接口回退三档标签；记录来源用警示色', () => {
    // 现行策略的自定义角色：展示策略角色名，角色是事实标签，统一用中性轮廓徽章
    expect(roleDisplayOf({ role: 'team', roleId: 'devops', roleLabel: '运维', roleSource: 'policy', roleNote: '' })).toEqual({
      label: '运维', note: '', variant: 'outline', title: '运维 · 角色 devops · 现行策略',
    })
    // 已撤权：标签来自获准记录，note 如实标注，配色改警示
    const revoked = roleDisplayOf({ role: 'guest', roleId: '', roleLabel: '运维', roleSource: 'recorded', roleNote: '当前策略已无此授权（已撤权），角色按获准记录显示' })
    expect(revoked.label).toBe('运维')
    expect(revoked.note).toContain('已撤权')
    expect(revoked.variant).toBe('warning-light')
    expect(revoked.title).toContain('获准记录')
    // 旧接口没有角色字段：回退三档标签
    expect(roleDisplayOf({ role: 'admin' })).toMatchObject({ label: '管理员', variant: 'outline' })
    expect(roleDisplayOf({ role: '' })).toEqual({ label: '', note: '', variant: 'outline', title: '' })
    // 迁移期旧名单口径
    expect(roleDisplayOf({ role: 'team', roleSource: 'legacy' }).title).toBe('团队成员 · 旧名单（迁移期）')
  })

  it('最近结果区分正常、失败和旧接口缺字段', () => {
    expect(rowOutcome(outcomeItem({ lastOutcome: 'replied' }))).toEqual({ text: '已回复', tone: 'muted' })
    expect(rowOutcome(outcomeItem({ lastOutcome: 'failed', lastError: '模型超时' }))).toEqual({ text: '执行失败 · 模型超时', tone: 'fail' })
    expect(rowOutcome(outcomeItem({ lastOutcome: 'replied', lastError: '发送失败' }))).toEqual({ text: '已回复', tone: 'muted' })
    expect(rowOutcome(outcomeItem({ counts: { turns: 2, user: 1, bot: 0, tools: 0, errors: 2, approx: false } }))).toEqual({ text: '历史记录', tone: 'muted' })
    expect(rowOutcome(outcomeItem({ executionStatus: 'normal', lastOutcome: 'failed', lastError: '旧错误' }))).toEqual({ text: '最近执行正常', tone: 'muted' })
    const failed = outcomeItem({ executionStatus: 'failed', executionError: 'LLM 配额耗尽', lastOutcome: 'replied', lastError: '发送失败' })
    expect(rowOutcome(failed)).toEqual({ text: '执行失败 · LLM 配额耗尽', tone: 'fail' })
    expect(isExecutionFailed(failed)).toBe(true)
    expect(isExecutionFailed(outcomeItem({ executionStatus: 'normal', lastOutcome: 'failed' }))).toBe(false)
    expect(rowOutcome(outcomeItem({ executionStatus: 'unknown' }))).toEqual({ text: '历史记录', tone: 'muted' })
  })

  it('只有读取或解析失败才提示降级，不制造旧接口警告', () => {
    expect(degradedReason(null)).toBeNull()
    expect(degradedReason({ diagnostics: diagnostics() })).toBeNull()
    const intentionalSkip = diagnostics()
    intentionalSkip.skipped = { sessionMapRows: 0, recordsLines: 0, systemEntries: 0, unresolvedKeys: [], groupLevelRecords: 2, contextOnlyRecords: 3 }
    expect(degradedReason({ diagnostics: intentionalSkip })).toBeNull()
    const truncated = diagnostics()
    truncated.records = [{ name: 'chat.jsonl', path: '', exists: true, size: 10, mtime: 1, windowBytes: 5, truncated: true, error: '' }]
    expect(degradedReason({ diagnostics: truncated })).toBeNull()
    const broken = diagnostics()
    broken.db = { path: '', exists: true, size: 1, mtime: 1, error: 'SQLITE_CORRUPT' }
    expect(degradedReason({ diagnostics: broken })).toBe('部分记录读取失败，当前结果可能不完整。')
    expect(degradedReason({ degraded: true, degradedSources: ['trajectory'], diagnostics: null })).toContain('读取失败')
    const skipped = diagnostics()
    skipped.skipped = { sessionMapRows: 0, recordsLines: 1, systemEntries: 0, unresolvedKeys: [] }
    expect(degradedReason({ diagnostics: skipped })).toContain('无法解析')
    expect(degradedReason({ diagnostics: null })).toBeNull()
  })

  it('相对时间使用固定当前时间计算', () => {
    const now = Date.parse('2026-12-03T12:00:00Z')
    expect(fmtRelative(0, now)).toBe('—')
    expect(fmtRelative(now - 20_000, now)).toBe('刚刚')
    expect(fmtRelative(now - 3 * 60_000, now)).toBe('3 分钟前')
    expect(fmtRelative(now - 2 * 3_600_000, now)).toBe('2 小时前')
    expect(fmtRelative(now - 2 * 86_400_000, now)).toBe('2 天前')
  })

  it('详情时间统一格式化，无法解析时保留原始值', () => {
    const iso = '2026-12-03T12:00:00.000Z'
    expect(fmtWhen(iso)).toBe(fmtMs(Date.parse(iso)))
    expect(fmtWhen('')).toBe('—')
    expect(fmtWhen('无法解析的时间')).toBe('无法解析的时间')
  })

  it('晚到的旧请求序号不会生效', () => {
    const latest = createLatestGuard()
    const first = latest.next()
    const second = latest.next()
    expect(latest.isLatest(first)).toBe(false)
    expect(latest.isLatest(second)).toBe(true)
  })
})

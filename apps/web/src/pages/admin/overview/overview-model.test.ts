import { describe, expect, it } from 'vitest'
import {
  MODULE_EMPTY_DETAIL, MODULE_EMPTY_VALUE,
  botDisplayName, formatCheckedAt, overviewArchitecture, overviewCards, overviewModuleCards, overviewStatus,
  type OverviewResponse,
} from './overview-model'
import { initialOverviewState, overviewReducer } from './overview-state'

function response(mutate?: (value: OverviewResponse) => void): OverviewResponse {
  const value: OverviewResponse = {
    ok: true,
    bot: { displayName: '服务经理Bot' },
    meta: { dataMode: 'isolated', generatedAt: '2026-12-03T12:30:00.000Z', partial: false },
    health: {
      overall: 'ok',
      gateway: { state: 'disabled' },
      agent: { state: 'ok', backend: 'acp' },
      accessPolicy: { state: 'ok' },
      assistants: { state: 'ready', registered: 2, boundRoles: 1, unavailableBindings: 0 },
    },
    pending: [],
    errors: [],
  }
  mutate?.(value)
  return value
}

describe('overview product view', () => {
  it('presents a normal service without the abstract operations-todo wording', () => {
    const value = response((draft) => {
      draft.health.overall = 'todo'
      draft.pending = [{ code: 'acp_agent_unbound', kind: 'ops', severity: 'low', area: 'assistants' }]
    })
    expect(overviewStatus(value).label).toBe('服务状态正常')
    expect(JSON.stringify(overviewStatus(value))).not.toContain('运营待办')
    expect(JSON.stringify(overviewCards(value))).not.toContain('运营待办')
  })

  it('surfaces service incident count and unknown state honestly', () => {
    const incident = response((draft) => {
      draft.pending = [
        { code: 'gateway_disconnected', kind: 'service', severity: 'high', area: 'gateway' },
        { code: 'acp_registry_invalid', kind: 'service', severity: 'high', area: 'assistants', count: 2 },
      ]
    })
    expect(overviewStatus(incident)).toMatchObject({ label: '2 项服务异常', tone: 'error' })
    const unknown = response((draft) => {
      draft.meta.partial = true
      draft.health.overall = 'unknown'
      draft.errors = ['assistants']
    })
    expect(overviewStatus(unknown)).toMatchObject({ label: '部分状态未知', tone: 'warning' })
  })

  it('uses a safe display-name fallback', () => {
    expect(botDisplayName(response())).toBe('服务经理Bot')
    expect(botDisplayName(response((draft) => { draft.bot = { displayName: '  ' } }))).toBe('服务经理Bot')
    expect(botDisplayName(response((draft) => { draft.bot = { displayName: '团队助手' } }))).toBe('团队助手')
  })

  it('maps the four module cards (one per pending area) to concrete values and actions', () => {
    const value = response((draft) => {
      draft.meta.dataMode = 'shared'
      draft.health.gateway.state = 'connected'
    })
    const cards = overviewCards(value)
    expect(cards.map((card) => card.id)).toEqual(['access', 'policy', 'agent', 'assistants'])
    expect(cards.map((card) => card.title)).toEqual(['服务接入', '权限策略', '执行内核', '助手绑定'])
    expect(cards[0]).toMatchObject({ value: 'WeLink 已连接', tone: 'ok', href: '/system', actionLabel: '查看系统配置' })
    expect(cards[1]).toMatchObject({ value: '策略已生效', detail: '名单与角色按策略生效', tone: 'ok', href: '/roles', actionLabel: '去角色配置' })
    expect(cards[2]).toMatchObject({ value: 'ACP 内核已接入', tone: 'ok', href: '/system' })
    expect(cards[3]).toMatchObject({
      value: '2 个助手已登记', detail: '1 个角色已绑定助手', tone: 'ok', href: '/roles', actionLabel: '管理助手分配',
    })
    // agent.state=ok 只说明执行内核为 ACP，卡片文案不得暗示助手进程测活。
    expect(cards[2]!.detail).toContain('助手可用性看绑定')
  })

  it('routes access, policy, kernel and assistant issues to their actual handling pages', () => {
    const cards = overviewCards(response((draft) => {
      draft.health.gateway.state = 'disconnected'
      draft.health.accessPolicy.state = 'missing'
      draft.health.agent = { state: 'unavailable', backend: 'acp', reason: 'pi_gate_failed' }
    }))
    expect(cards[0]).toMatchObject({ value: 'WeLink 连接异常', tone: 'error', href: '/system', actionLabel: '检查系统配置' })
    expect(cards[1]).toMatchObject({ value: '尚未配置', tone: 'error', href: '/users', actionLabel: '去用户配置' })
    expect(cards[2]).toMatchObject({ value: '执行内核不可用', tone: 'error', href: '/roles' })
    const disabled = overviewCards(response((draft) => {
      draft.health.agent = { state: 'unavailable', backend: 'acp', reason: 'agent_disabled' }
    }))[2]
    expect(disabled).toMatchObject({ href: '/system', actionLabel: '检查系统配置' })
    const unknownKernel = overviewCards(response((draft) => { draft.health.agent = { state: 'weird' } }))[2]
    expect(unknownKernel).toMatchObject({ value: '执行内核状态未知', tone: 'unknown', href: '/system' })
  })

  it('keeps zero, unknown and broken registry states distinct on the assistants card', () => {
    const zeroRegistered = overviewCards(response((draft) => {
      draft.health.assistants = { state: 'ready', registered: 0, boundRoles: 0, unavailableBindings: 0 }
    }))[3]
    // 没有登记时只能先去登记（助手配置），谈不上绑定。
    expect(zeroRegistered).toMatchObject({ value: '尚未登记助手', tone: 'neutral', actionLabel: '去助手配置', href: '/assistants' })
    const zeroBound = overviewCards(response((draft) => {
      draft.health.assistants = { state: 'ready', registered: 2, boundRoles: 0, unavailableBindings: 0 }
    }))[3]
    // 零分配是运营待办（acp_agent_unbound），不给中性色；绑定入口在角色配置。
    expect(zeroBound).toMatchObject({
      value: '2 个助手已登记', detail: '0 个角色已绑定助手', tone: 'warning', actionLabel: '去角色配置', href: '/roles',
    })
    const unknownCounts = overviewCards(response((draft) => {
      draft.health.assistants = { state: 'ready', registered: null, boundRoles: null, unavailableBindings: null }
    }))[3]
    expect(unknownCounts).toMatchObject({ value: '登记数量未知', tone: 'unknown' })
    const missing = overviewCards(response((draft) => {
      draft.health.assistants = { state: 'missing', registered: null, boundRoles: null, unavailableBindings: null }
    }))[3]
    expect(missing).toMatchObject({ value: '登记文件不存在', tone: 'warning', actionLabel: '去助手配置', href: '/assistants' })
    const invalid = overviewCards(response((draft) => {
      draft.health.assistants = { state: 'invalid', registered: null, boundRoles: null, unavailableBindings: null }
    }))[3]
    expect(invalid).toMatchObject({ value: '登记配置无效', tone: 'error', actionLabel: '去助手配置', href: '/assistants' })
    const broken = overviewCards(response((draft) => {
      draft.health.assistants = { state: 'ready', registered: 2, boundRoles: 1, unavailableBindings: 1 }
    }))[3]
    expect(broken).toMatchObject({ note: '1 个绑定当前不可用', tone: 'error' })
  })

  it('maps six architecture nodes along the real message path', () => {
    const graph = overviewArchitecture(response((draft) => { draft.health.gateway.state = 'connected' }))
    expect(graph.nodes.map((node) => node.id)).toEqual([
      'gateway', 'core', 'agent', 'assistants', 'delivery', 'records',
    ])
    expect(graph.nodes.map((node) => node.title)).toEqual([
      'WeLink 接入', '权限与消息编排', 'ACP 内核', 'ACP 助手登记', '回复与推送', '会话与执行记录',
    ])
    expect(graph.nodes[0]).toMatchObject({ subtitle: '私聊 · 定向 @', tone: 'ok' })
    expect(graph.edges.filter((edge) => edge.lane === 'message')).toEqual([
      { from: 'gateway', to: 'core', lane: 'message' },
      { from: 'core', to: 'agent', lane: 'message' },
      { from: 'agent', to: 'delivery', lane: 'message' },
    ])
    expect(graph.edges).toContainEqual({ from: 'agent', to: 'assistants', lane: 'dependency' })
    expect(graph.edges).toContainEqual({ from: 'core', to: 'records', lane: 'record' })
    // 退役能力不得留在图里。
    for (const retired of ['FAQ', '模型', 'TaskRunner', '定时']) {
      expect(JSON.stringify(graph)).not.toContain(retired)
    }
  })

  it('marks architecture states without implying assistant liveness', () => {
    const graph = overviewArchitecture(response((draft) => {
      draft.health.gateway.state = 'unauthenticated'
      draft.health.accessPolicy.state = 'invalid'
      draft.health.agent = { state: 'unavailable', backend: 'acp' }
      draft.health.assistants = { state: 'invalid', registered: null, boundRoles: null, unavailableBindings: null }
    }))
    const byId = Object.fromEntries(graph.nodes.map((node) => [node.id, node]))
    expect(byId.gateway).toMatchObject({ tone: 'error', subtitle: '私聊 · 定向 @' })
    expect(byId.core).toMatchObject({ tone: 'error', subtitle: '身份 · 会话 · 意图' })
    expect(byId.agent.tone).toBe('error')
    expect(byId.assistants).toMatchObject({ tone: 'error', subtitle: '登记配置无效' })
    expect(byId.delivery).toMatchObject({ tone: 'neutral', subtitle: '原路回复 · 即时派发' })
    expect(byId.records).toMatchObject({ tone: 'neutral', subtitle: '消息 · 轨迹 · 结果' })
  })

  it('shows registry counts in the assistants node and keeps the summary honest', () => {
    const graph = overviewArchitecture(response())
    const byId = Object.fromEntries(graph.nodes.map((node) => [node.id, node])) as Record<string, { subtitle: string }>
    expect(byId.assistants!.subtitle).toBe('2 个助手 · 1 个角色绑定')
    expect(graph.ariaLabel).toContain('原路回复')
    expect(graph.ariaLabel).toContain('即时派发')
    expect(graph.ariaLabel).toContain('不代表助手进程测活')
    expect(graph.ariaLabel).not.toContain('实时')
    const empty = overviewArchitecture(response((draft) => {
      draft.health.assistants = { state: 'ready', registered: 0, boundRoles: 0, unavailableBindings: 0 }
    }))
    expect(empty.nodes.map((node) => [node.id, node.subtitle])).toContainEqual(['assistants', '尚无已登记助手'])
  })

  it('labels the kernel node from the backend field without inventing products', () => {
    expect(overviewArchitecture(response((draft) => { draft.health.agent = { state: 'ok' } })).nodes[2]).toMatchObject({ title: 'ACP 内核' })
    expect(overviewArchitecture(response((draft) => { draft.health.agent = { state: 'ok', backend: 'sandbox' } })).nodes[2]).toMatchObject({ title: 'sandbox 内核' })
  })

  it('formats same-day and cross-day check times with an injected now', () => {
    const now = new Date(2026, 11, 3, 20, 30, 0)
    expect(formatCheckedAt(now.toISOString(), now)).toBe('今天 20:30:00')
    const previous = new Date(2026, 11, 2, 23, 59, 0)
    expect(formatCheckedAt(previous.toISOString(), now)).toBe('2026-12-02 23:59:00')
    expect(formatCheckedAt('bad-time', now)).toBe('时间未知')
  })
})

describe('overview module cards', () => {
  it('shows an empty state on every card when no snapshot is available', () => {
    const cards = overviewModuleCards(null)
    expect(cards.map((card) => card.id)).toEqual(['access', 'policy', 'agent', 'assistants'])
    expect(cards.map((card) => card.title)).toEqual(['服务接入', '权限策略', '执行内核', '助手绑定'])
    for (const card of cards) {
      expect(card).toMatchObject({ value: MODULE_EMPTY_VALUE, detail: MODULE_EMPTY_DETAIL, tone: 'unknown', empty: true })
      // 空态卡不得出现任何示例数值。
      expect(card.value).not.toMatch(/\d/)
      expect(card.note).toBeUndefined()
      expect(card.href).toMatch(/^\//)
      expect(card.actionLabel.length).toBeGreaterThan(0)
    }
    expect(cards.map((card) => card.href)).toEqual([
      '/system', '/roles', '/system', '/assistants',
    ])
  })

  it('uses the real snapshot values and marks the cards as filled', () => {
    const value = response((draft) => {
      draft.health.gateway.state = 'connected'
      draft.health.assistants = { state: 'ready', registered: 2, boundRoles: 1, unavailableBindings: 1 }
    })
    const cards = overviewModuleCards(value)
    expect(cards.every((card) => card.empty === false)).toBe(true)
    const real = overviewCards(value)
    expect(cards.map(({ empty: _empty, ...card }) => card)).toEqual(real)
    expect(cards[3]).toMatchObject({ value: '2 个助手已登记', note: '1 个绑定当前不可用' })
  })
})

describe('overview request state', () => {
  it('moves from initial loading to ready', () => {
    const started = overviewReducer(initialOverviewState, { type: 'start', seq: 1 })
    expect(started.phase).toBe('loading')
    const result = response()
    const ready = overviewReducer(started, { type: 'success', seq: 1, response: result, updatedAt: 100 })
    expect(ready).toMatchObject({ phase: 'ready', response: result, updatedAt: 100, error: '' })
  })

  it('retains old data and updatedAt when a refresh fails', () => {
    const result = response()
    const ready = overviewReducer(
      overviewReducer(initialOverviewState, { type: 'start', seq: 1 }),
      { type: 'success', seq: 1, response: result, updatedAt: 100 },
    )
    const refreshing = overviewReducer(ready, { type: 'start', seq: 2 })
    expect(refreshing.phase).toBe('refreshing')
    expect(refreshing.response).toBe(result)
    const stale = overviewReducer(refreshing, { type: 'failure', seq: 2, error: '网络失败' })
    expect(stale).toMatchObject({ phase: 'stale', response: result, updatedAt: 100, error: '网络失败' })
  })

  it('drops stale success and failure responses by sequence', () => {
    const started = overviewReducer(initialOverviewState, { type: 'start', seq: 2 })
    expect(overviewReducer(started, { type: 'success', seq: 1, response: response(), updatedAt: 100 })).toBe(started)
    expect(overviewReducer(started, { type: 'failure', seq: 1, error: '旧请求失败' })).toBe(started)
  })

  it('uses an explicit error state when the initial request fails', () => {
    const started = overviewReducer(initialOverviewState, { type: 'start', seq: 1 })
    const failed = overviewReducer(started, { type: 'failure', seq: 1, error: '读取失败' })
    expect(failed).toMatchObject({ phase: 'error', response: null, error: '读取失败' })
  })
})

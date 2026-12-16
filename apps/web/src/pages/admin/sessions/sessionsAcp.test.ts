/**
 * 会话页的 ACP 展示：接口归一化、纯展示函数与静态渲染，node 环境，不访问网络。
 * 全部使用合成数据（ACP 逻辑槽、Agent 与回合），不读真实会话。
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionTimeline } from './ExecutionTimeline'
import { SessionDetailBody } from './SessionDetailView'
import { SessionsRows } from './SessionsPage'
import { TurnTimeline } from './TurnTimeline'
import { fetchSessionDetail, fetchSessions, type AcpSlotView, type SessionDetailResult, type SessionTurn } from './sessionsApi'
import { backendLabel, sourceLabel } from './sessionsFormat'
import { acpSlotRowsOf, agentSessionLabelOf, isAcpItem, mappingStateOf, roleDisplayOf } from './sessionsFlow'

const REMOTE = 'remote-session-must-not-render'
const AGENT = 'audit_agent'
const SLOT = 'chat|dm_h00920001|public|main'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

function acpSlot(extra: Partial<AcpSlotView> = {}): AcpSlotView {
  return { slot: SLOT, sceneKey: 'chat', tier: 'public', topic: 'main', agentId: AGENT, createdAt: 1_000, updatedAt: 2_000, lastActiveAt: 2_000, ...extra }
}

/** 接口原始回合：ACP 回合带着远端会话 id，用来验证归一化与界面都不会把它带出来。 */
function acpTurn(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    turnId: 'acp-turn',
    kind: 'turn',
    at: 1_700_000_000_000,
    person: 'h00920001',
    convKey: 'dm_h00920001',
    agentBackend: 'acp',
    agentId: AGENT,
    agentSlot: SLOT,
    agentSessionId: REMOTE,
    inbound: { text: '合成的 ACP 提问', quoted: '', msgId: 'm-acp' },
    outbound: { text: '合成的 ACP 回答', sent: true, fromKb: false, error: '', replies: [] },
    steps: [
      { kind: 'agent_start', tool: '', args: '', result: '', isError: false, at: 0, durationMs: 0, sessionId: REMOTE, text: 'chat' },
      { kind: 'agent_end', tool: '', args: '', result: '', isError: false, at: 0, durationMs: 0, sessionId: REMOTE, text: '' },
    ],
    outcome: 'replied',
    durationMs: 1200,
    traceSource: 'trajectory',
    ...extra,
  }
}

function piTurn(): Record<string, unknown> {
  return {
    turnId: 'pi-turn', kind: 'turn', at: 1_699_999_000_000, person: 'h00920001', convKey: 'dm_h00920001',
    agentBackend: 'pi', agentSessionId: 'pi_session_1', agentSlot: 'pi:chat|dm_h00920001|public|main',
    inbound: { text: '合成的 Pi 提问', quoted: '', msgId: 'm-pi' },
    outbound: { text: '合成的 Pi 回答', sent: true, fromKb: false, error: '', replies: [] },
    steps: [{ kind: 'agent_start', tool: '', args: '', result: '', isError: false, at: 0, durationMs: 0, sessionId: 'pi_session_1', text: '' }],
    outcome: 'replied', durationMs: 800, traceSource: 'trajectory',
  }
}

async function detailOf(session: Record<string, unknown>, turns: Record<string, unknown>[] = []): Promise<SessionDetailResult> {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
    ok: true,
    key: 'dm_h00920001',
    kind: 'dm',
    person: 'h00920001',
    role: 'team',
    session: { key: 'dm_h00920001', kind: 'dm', person: 'h00920001', role: 'team', ...session },
    turns,
    messages: [],
    toolEvents: [],
    trace: { available: true, reason: '', coverage: 'full', steps: 0, notes: [] },
    limitations: [],
  })))
  return fetchSessionDetail('dm_h00920001')
}

function renderDetail(detail: SessionDetailResult): string {
  return renderToStaticMarkup(createElement(SessionDetailBody, { detail, executionRef: { current: null }, onShowExecution: () => {} }))
}

afterEach(() => vi.unstubAllGlobals())

describe('接口归一化：ACP 字段', () => {
  it('列表项带出 Agent 与 ACP 逻辑槽；槽位只保留约定的元数据字段', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      ok: true, total: 1, page: 1, pageSize: 20,
      items: [{
        key: 'dm_h00920001', kind: 'dm', person: 'h00920001', agentBackend: 'acp', agentId: AGENT, hasSession: false,
        acpSlots: [{ ...acpSlot(), sessionId: REMOTE, grantFingerprint: 'a1'.repeat(32) }],
      }],
      diagnostics: null,
    })))
    const list = await fetchSessions({ page: 1, pageSize: 20 })
    expect(list.items[0]).toMatchObject({ agentBackend: 'acp', agentId: AGENT, hasSession: false, sessionId: '', agentSessionId: '' })
    // 归一化后的槽位没有会话标识与指纹，哪怕接口多带了字段
    expect(list.items[0]?.acpSlots).toEqual([acpSlot()])
    expect(JSON.stringify(list)).not.toContain(REMOTE)
    expect(JSON.stringify(list)).not.toContain('a1a1a1')
  })

  it('旧接口不带 ACP 字段时取保守缺省值', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      ok: true, total: 1, page: 1, pageSize: 20, items: [{ key: 'dm_h00920001', kind: 'dm', person: 'h00920001' }], diagnostics: null,
    })))
    const item = (await fetchSessions({ page: 1, pageSize: 20 })).items[0]
    expect(item).toMatchObject({ agentId: '', acpSlots: [], agentBackend: '' })
  })

  it('ACP 回合的会话标识（回合级与步骤级）在归一化时清空，Pi 回合原样保留', async () => {
    const detail = await detailOf({ agentBackend: 'acp', agentId: AGENT, hasSession: false }, [piTurn(), acpTurn()])
    const [pi, acp] = detail.turns as [SessionTurn, SessionTurn]
    expect(pi).toMatchObject({ agentBackend: 'pi', agentSessionId: 'pi_session_1', agentId: '' })
    expect(pi.steps.map((step) => step.sessionId)).toEqual(['pi_session_1'])
    expect(acp).toMatchObject({ agentBackend: 'acp', agentId: AGENT, agentSlot: SLOT, agentSessionId: '' })
    expect(acp.steps.map((step) => step.sessionId)).toEqual(['', ''])
    // 标记不完整时同样从宽处理
    const onlyAgent = await detailOf({}, [acpTurn({ agentBackend: undefined, agentSlot: undefined })])
    expect(onlyAgent.turns[0]).toMatchObject({ agentSessionId: '', agentId: AGENT })
    expect(onlyAgent.turns[0]?.steps.every((step) => step.sessionId === '')).toBe(true)
    const onlySlot = await detailOf({}, [acpTurn({ agentBackend: undefined, agentId: undefined, agentSlot: `acp:${SLOT}` })])
    expect(onlySlot.turns[0]).toMatchObject({ agentSessionId: '' })
    expect(JSON.stringify([detail, onlyAgent, onlySlot])).not.toContain(REMOTE)
  })
})

describe('ACP 展示映射（纯函数）', () => {
  it('后端与来源标签：ACP 用规范写法，其余沿用接口原值', () => {
    expect(backendLabel('acp')).toBe('ACP')
    expect(backendLabel(' ACP ')).toBe('ACP')
    expect(backendLabel('pi')).toBe('pi')
    expect(backendLabel(undefined)).toBe('')
    expect(sourceLabel('acp_sessions')).toBe('ACP 会话')
    expect(sourceLabel('session_map')).toBe('会话映射')
  })

  it('运行态映射：Pi 映射如实说明，只有 ACP 会话槽时不套用可续用会话的说法', () => {
    expect(mappingStateOf(null)).toBe('未建立')
    expect(mappingStateOf({ hasSession: false, acpSlots: [] })).toBe('未建立')
    expect(mappingStateOf({ hasSession: true, acpSlots: [] })).toBe('已建立')
    expect(mappingStateOf({ hasSession: true, acpSlots: [acpSlot()] })).toBe('已建立')
    expect(mappingStateOf({ hasSession: false, acpSlots: [acpSlot()] })).toBe('ACP 会话（仅当前进程内续用）')
    expect(mappingStateOf({ hasSession: false })).toBe('未建立')
  })

  it('Agent 会话：ACP 说明不展示远端会话标识，Pi 显示会话 id', () => {
    expect(isAcpItem({ agentBackend: 'acp', agentId: '' })).toBe(true)
    expect(isAcpItem({ agentBackend: '', agentId: AGENT })).toBe(true)
    expect(isAcpItem({ agentBackend: 'pi', agentId: '' })).toBe(false)
    expect(agentSessionLabelOf({ agentBackend: 'acp', agentId: AGENT, agentSessionId: REMOTE })).toBe('ACP 远端会话标识不展示')
    expect(agentSessionLabelOf({ agentBackend: 'pi', agentId: '', agentSessionId: 'pi_session_1' })).toBe('pi_session_1')
    expect(agentSessionLabelOf({ agentBackend: 'pi', agentId: '', agentSessionId: '' })).toBe('未记录')
  })

  it('ACP 会话槽一槽一行：槽位原样，附场景 / 层级 / 话题、Agent 与最近活动', () => {
    const rows = acpSlotRowsOf({ acpSlots: [
      acpSlot(),
      acpSlot(), // 同一槽只展示一次
      acpSlot({ slot: '' }), // 没有槽位文本的不展示
      acpSlot({ slot: 'log|group_7000000001_h00920001|internal|t2', sceneKey: 'log', tier: 'internal', topic: 't2', agentId: '', lastActiveAt: 0 }),
    ] })
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ key: SLOT, slot: SLOT })
    expect(rows[0]?.detail).toContain('chat / public / main · Agent audit_agent · 最近 ')
    expect(rows[1]).toMatchObject({ slot: 'log|group_7000000001_h00920001|internal|t2' })
    expect(rows[1]?.detail).toBe('log / internal / t2 · Agent 未记录')
    expect(acpSlotRowsOf({})).toEqual([])
  })
})

describe('角色字段（现行策略优先，记录回退）', () => {
  it('列表项带出角色展示字段；非法来源值被丢弃', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      ok: true, total: 1, page: 1, pageSize: 20,
      items: [{
        key: 'dm_h00920001', kind: 'dm', person: 'h00920001', role: 'team',
        roleId: 'devops', roleLabel: '运维', roleSource: 'policy', roleNote: '',
      }, {
        key: 'dm_h00920004', kind: 'dm', person: 'h00920004', role: 'guest',
        roleId: '', roleLabel: '运维', roleSource: 'recorded', roleNote: '当前策略已无此授权（已撤权），角色按获准记录显示',
      }, {
        key: 'dm_h00920005', kind: 'dm', person: 'h00920005', role: 'guest', roleSource: 'bogus',
      }],
      diagnostics: null,
    })))
    const list = await fetchSessions({ page: 1, pageSize: 20 })
    expect(list.items[0]).toMatchObject({ role: 'team', roleId: 'devops', roleLabel: '运维', roleSource: 'policy', roleNote: '' })
    expect(list.items[1]).toMatchObject({ role: 'guest', roleId: '', roleSource: 'recorded' })
    expect(list.items[1]?.roleNote).toContain('已撤权')
    expect(list.items[2]).toMatchObject({ roleId: '', roleLabel: '', roleSource: undefined, roleNote: '' })
  })

  it('旧接口没有角色展示字段时取保守缺省值，三档标签照常回退', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      ok: true, total: 1, page: 1, pageSize: 20, items: [{ key: 'dm_h00920001', kind: 'dm', person: 'h00920001', role: 'admin' }], diagnostics: null,
    })))
    const item = (await fetchSessions({ page: 1, pageSize: 20 })).items[0]
    expect(item).toMatchObject({ roleId: '', roleLabel: '', roleSource: undefined, roleNote: '' })
    expect(roleDisplayOf(item)).toMatchObject({ label: '管理员', variant: 'primary-light' })
  })

  it('详情头部显示角色展示名与撤权标注；技术信息里可见角色 ID 与来源', async () => {
    const detail = await detailOf({
      role: 'guest', roleId: '', roleLabel: '运维', roleSource: 'recorded',
      roleNote: '当前策略已无此授权（已撤权），角色按获准记录显示',
    }, [acpTurn()])
    const html = renderDetail(detail)
    expect(html).toContain('运维')
    expect(html).toContain('已撤权')
    expect(html).toContain('获准记录')
    // 现行授权的详情：显示策略角色名与角色 ID
    const current = await detailOf({ role: 'team', roleId: 'devops', roleLabel: '运维', roleSource: 'policy' }, [acpTurn()])
    const currentHtml = renderDetail(current)
    expect(currentHtml).toContain('devops')
    expect(currentHtml).toContain('现行策略')
    expect(currentHtml).not.toContain('已撤权')
  })
})

describe('ACP 会话的静态渲染', () => {
  it('详情：ACP 后端、Agent 与逻辑槽可见，远端会话标识与「可续用会话」的说法都不出现', async () => {
    const html = renderDetail(await detailOf({ agentBackend: 'acp', agentId: AGENT, hasSession: false, acpSlots: [acpSlot()] }, [acpTurn()]))
    expect(html).toContain('ACP 会话（仅当前进程内续用）')
    expect(html).toContain('ACP 远端会话标识不展示')
    expect(html).toContain('ACP Agent')
    expect(html).toContain(AGENT)
    expect(html).toContain(SLOT)
    // 两处技术信息里的执行后端都按规范写法显示
    expect(html.match(/>执行后端</g)).toHaveLength(2)
    expect(html.match(/>ACP</g)).toHaveLength(2)
    expect(html).not.toContain(REMOTE)
  })

  it('详情：既有 Pi 映射又有 ACP 槽时，两种会话各按各的语义显示', async () => {
    const html = renderDetail(await detailOf({
      agentBackend: 'acp', agentId: AGENT, hasSession: true, sessionId: 'pi_session_1', agentSessionId: '', acpSlots: [acpSlot()],
    }, [piTurn(), acpTurn()]))
    // Pi 映射如实显示为已建立，并保留 Pi 的会话 id
    expect(html).toContain('已建立')
    expect(html).toContain('Pi session_id')
    expect(html).toContain('pi_session_1')
    expect(html).toContain('ACP 远端会话标识不展示')
    expect(html).toContain(AGENT)
    expect(html).not.toContain(REMOTE)
  })

  it('纯 Pi 会话的详情保持原有显示，不出现 ACP 相关文案', async () => {
    const html = renderDetail(await detailOf({ agentBackend: 'pi', hasSession: true, sessionId: 'pi_session_1', agentSessionId: 'pi_session_1' }, [piTurn()]))
    expect(html).toContain('已建立')
    expect(html).toContain('pi_session_1')
    expect(html).not.toContain('ACP')
  })

  it('列表行与执行过程不依赖新增字段，旧数据照常渲染', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      ok: true, total: 1, page: 1, pageSize: 20,
      items: [{ key: 'dm_h00920001', kind: 'dm', person: 'h00920001', agentBackend: 'acp', agentId: AGENT, lastActiveAt: 1_700_000_000_000, lastOutcome: 'replied', executionStatus: 'normal' }],
      diagnostics: null,
    })))
    const list = await fetchSessions({ page: 1, pageSize: 20 })
    const html = renderToStaticMarkup(createElement(SessionsRows, { items: list.items, onOpenDetail: () => {} }))
    expect(html).toContain('h00920001')
    expect(html).toContain('正常')
    expect(html).not.toContain(REMOTE)

    const detail = await detailOf({ agentBackend: 'acp', agentId: AGENT }, [acpTurn({ error: 'ACP agent 进程已退出', outcome: 'failed', agentSessionId: REMOTE })])
    const timeline = renderToStaticMarkup(createElement(ExecutionTimeline, { turns: [detail.turns[0]!] }))
    expect(timeline).toContain('Agent 开始')
    expect(timeline).not.toContain(REMOTE)
  })

  it('失败的 ACP 回合：排查信息里并列显示后端与 Agent', async () => {
    const detail = await detailOf({ agentBackend: 'acp', agentId: AGENT }, [acpTurn({ error: 'ACP agent 进程已退出', outcome: 'failed', agentSessionId: REMOTE })])
    const html = renderToStaticMarkup(createElement(TurnTimeline, { turns: detail.turns, onShowExecution: () => {} }))
    expect(html).toContain('后端：ACP')
    expect(html).toContain(`Agent：${AGENT}`)
    expect(html).toContain(`槽位：${SLOT}`)
    // 错误标题由「执行失败：」与错误文本两段组成
    expect(html).toContain('执行失败：')
    expect(html).toContain('ACP agent 进程已退出')
    expect(html).not.toContain(REMOTE)
    // Pi 回合的显示不变：后端沿用接口原值，没有 Agent 一项
    const piHtml = renderToStaticMarkup(createElement(TurnTimeline, { turns: [{ ...piTurn(), error: '模型超时', outcome: 'failed' } as unknown as SessionTurn] }))
    expect(piHtml).toContain('后端：pi')
    expect(piHtml).not.toContain('Agent：')
  })
})

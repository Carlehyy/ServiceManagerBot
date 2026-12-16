import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionTimeline } from './ExecutionTimeline'
import { PersonAvatar } from './PersonAvatar'
import { SessionDetailBody, SessionDetailView } from './SessionDetailView'
import { SessionsPage, SessionsRows } from './SessionsPage'
import { TurnTimeline } from './TurnTimeline'
import { fetchSessionDetail, fetchSessions, type DetailMessage, type SessionListItem, type SessionTurn, type TraceStep } from './sessionsApi'
import {
  avatarGlyphOf,
  avatarToneOf,
  executionBadgeOf,
  executionItemsOf,
  executionNodesOf,
  executionStateOf,
  executionTotalsOf,
  executionTurnsOf,
  extraRepliesOf,
  failureReasonOf,
  fmtActiveTime,
  fmtDayTime,
  latestDialogueMs,
  sessionDescriptionOf,
  sessionMetaOf,
  sessionTitleOf,
  turnBotTextOf,
  turnFailed,
  turnSummaryOf,
  turnTimeMs,
  tsToMs,
  turnsNewestFirst,
} from './sessionsFlow'

function step(kind: string, extra: Partial<TraceStep> = {}): TraceStep {
  return { kind, tool: '', args: '', result: '', isError: false, at: 0, durationMs: 0, sessionId: '', text: '', ...extra }
}

function turn(extra: Partial<SessionTurn> = {}): SessionTurn {
  return {
    turnId: '',
    kind: 'turn',
    at: 0,
    ts: '',
    person: 'h00900001',
    role: 'team',
    convKey: '',
    sceneKey: '',
    agentSlot: '',
    agentBackend: '',
    agentSessionId: '',
    runId: '',
    intent: '',
    outcome: 'replied',
    error: '',
    durationMs: 0,
    inbound: { text: '', quoted: '', msgId: '' },
    outbound: { text: '', sent: true, fromKb: false, error: '', replies: [] },
    steps: [],
    traceSource: 'trajectory',
    ...extra,
  }
}

type ListItem = Pick<SessionListItem, 'lastOutcome' | 'lastError' | 'executionStatus' | 'executionError'>

function item(extra: Partial<ListItem> = {}): ListItem {
  return { lastOutcome: '', lastError: '', executionStatus: undefined, executionError: '', ...extra }
}

/** 用本地时间构造，避免用例依赖运行机器的时区。 */
const local = (year: number, month: number, day: number, hour = 0, minute = 0, second = 0) =>
  new Date(year, month - 1, day, hour, minute, second).getTime()

afterEach(() => vi.unstubAllGlobals())

describe('列表展示映射', () => {
  it('最近执行只在接口可判定时给出结论', () => {
    expect(executionStateOf(item({ executionStatus: 'failed', executionError: '模型超时' }))).toEqual({ text: '当前失败', tone: 'fail' })
    expect(executionStateOf(item({ executionStatus: 'normal' }))).toEqual({ text: '正常', tone: 'success' })
    // 无法判定时不伪装成正常
    expect(executionStateOf(item({ executionStatus: 'unknown' }))).toBeNull()
    expect(executionStateOf(item())).toBeNull()
    // 旧接口没有 executionStatus：回退到最近回合结果
    expect(executionStateOf(item({ lastOutcome: 'failed', lastError: '发送失败' }))).toEqual({ text: '当前失败', tone: 'fail' })
    expect(executionStateOf(item({ lastOutcome: 'replied' }))).toEqual({ text: '已回复', tone: 'muted' })
    expect(executionStateOf(item({ lastOutcome: 'denied' }))).toEqual({ text: '被拒绝', tone: 'warn' })
    expect(failureReasonOf(item({ executionStatus: 'failed', executionError: '新错误', lastError: '旧错误' }))).toBe('新错误')
    expect(failureReasonOf(item({ lastError: '旧错误' }))).toBe('旧错误')
  })

  it('详情状态徽标在页头与执行卡片上使用同一判定', () => {
    expect(executionBadgeOf(item({ executionStatus: 'failed' }))).toEqual({ label: '当前失败', short: '失败', variant: 'destructive-light' })
    expect(executionBadgeOf(item({ executionStatus: 'normal' }))).toEqual({ label: '执行正常', short: '正常', variant: 'outline' })
    expect(executionBadgeOf(item({ executionStatus: 'unknown' }))).toBeNull()
  })

  it('人员标题与第二行只使用接口字段，缺失时留空而不编造', () => {
    expect(sessionTitleOf({ person: 'h00900001', key: 'dm_h00900001' })).toBe('h00900001')
    expect(sessionTitleOf({ person: '', key: 'dm_x' })).toBe('dm_x')
    expect(sessionTitleOf({ person: '', key: '' })).toBe('未识别会话')
    expect(sessionMetaOf({ kind: 'dm', groupId: '', counts: { turns: 12, user: 6, bot: 6, tools: 2, errors: 0, approx: false } })).toBe('私聊 · 12 回合')
    expect(sessionMetaOf({ kind: 'group', groupId: 'g1', counts: null })).toBe('群聊 · 群 g1')
    expect(sessionMetaOf({ kind: 'system', groupId: '', counts: null })).toBe('系统')
    expect(
      sessionDescriptionOf({ kind: 'dm', person: 'h00900001', groupId: '', key: 'dm_h00900001', turns: [turn()], messages: [] }),
    ).toBe('私聊 · h00900001 · 1 回合')
    expect(
      sessionDescriptionOf({ kind: 'group', person: 'h00900001', groupId: 'g1', key: 'x', turns: [], messages: [] }),
    ).toBe('群聊 · 群 g1 · h00900001 · 0 条消息')
  })

  it('头像：底色按标识稳定取色，工号没有可读首字时留给图标兜底', () => {
    const tones = ['brand', 'success', 'info', 'warning']
    for (const id of ['', 'h00900001', '103315', '张三']) expect(tones).toContain(avatarToneOf(id))
    expect(avatarToneOf('h00900001')).toBe(avatarToneOf('h00900001'))
    expect(avatarGlyphOf('张三')).toBe('张')
    expect(avatarGlyphOf(' h00900001 ')).toBe('')
    expect(avatarGlyphOf('')).toBe('')
    const named = renderToStaticMarkup(createElement(PersonAvatar, { name: '张三' }))
    expect(named).toContain('>张<')
    const coded = renderToStaticMarkup(createElement(PersonAvatar, { name: 'h00900001' }))
    expect(coded).toContain('aria-hidden="true"')
    expect(coded).not.toContain('h00900001')
  })
})

describe('时间格式', () => {
  it('列表最近活跃：当天只显示时分，更早带月日，跨年带年份', () => {
    const now = local(2026, 12, 9, 16, 0)
    expect(fmtActiveTime(local(2026, 12, 9, 14, 28), now)).toBe('14:28')
    expect(fmtActiveTime(local(2026, 12, 8, 14, 28), now)).toBe('12-08 14:28')
    expect(fmtActiveTime(local(2025, 12, 8, 14, 28), now)).toBe('2025-12-08')
    expect(fmtActiveTime(0, now)).toBe('—')
    expect(fmtActiveTime(Number.NaN, now)).toBe('—')
  })

  it('详情时刻：今天 / 昨天 / 完整日期，均带时分秒', () => {
    const now = local(2026, 12, 9, 16, 0)
    expect(fmtDayTime(local(2026, 12, 9, 13, 52, 16), now)).toBe('今天 13:52:16')
    expect(fmtDayTime(local(2026, 12, 8, 13, 52, 16), now)).toBe('昨天 13:52:16')
    expect(fmtDayTime(local(2026, 12, 1, 13, 52, 16), now)).toBe('2026-12-01 13:52:16')
    expect(fmtDayTime(0, now)).toBe('—')
  })

  it('回合时间兼容数值与字符串时间戳', () => {
    expect(tsToMs(1700000000000)).toBe(1700000000000)
    expect(tsToMs('1700000000000')).toBe(1700000000000)
    expect(tsToMs('2026-12-03T12:00:00.000Z')).toBe(Date.parse('2026-12-03T12:00:00.000Z'))
    expect(tsToMs('  ')).toBe(0)
    expect(turnTimeMs({ at: 500, ts: '1700000000000' })).toBe(500)
    expect(turnTimeMs({ at: 0, ts: '1700000000000' })).toBe(1700000000000)
  })
})

describe('回合视图', () => {
  it('最新回合在前，时间相同时保持接口顺序', () => {
    const older = turn({ turnId: 'a', at: 100 })
    const newer = turn({ turnId: 'b', at: 300 })
    const middle = turn({ turnId: 'c', at: 200 })
    const same = turn({ turnId: 'd', at: 200 })
    expect(turnsNewestFirst([older, newer, middle, same]).map((t) => t.turnId)).toEqual(['b', 'c', 'd', 'a'])
    expect(turnsNewestFirst([])).toEqual([])
  })

  it('失败判定与原「执行过程自动展开」一致，历史回合缺省的未发送不算失败', () => {
    // 升级前还原的历史回合：没有发送信息，sent 缺省为 false
    const legacy = turn({ traceSource: 'legacy', outcome: '', outbound: { text: '', sent: false, fromKb: false, error: '', replies: [] } })
    expect(turnFailed(legacy)).toBe(false)
    expect(turnFailed(turn({ error: '模型超时' }))).toBe(true)
    expect(turnFailed(turn({ outcome: 'failed' }))).toBe(true)
    expect(turnFailed(turn({ outbound: { text: '', sent: true, fromKb: false, error: '推送失败', replies: [] } }))).toBe(true)
    expect(turnFailed(turn({ steps: [step('tool_end', { isError: true })] }))).toBe(true)
    expect(turnFailed(turn())).toBe(false)
  })

  it('Bot 文本与分条回复的取舍保持原口径', () => {
    const outbound = (text: string, replies: string[]) => ({ text, sent: true, fromKb: false, error: '', replies })
    expect(turnBotTextOf(turn({ outbound: outbound('正文', ['正文']) }))).toBe('正文')
    expect(turnBotTextOf(turn({ outbound: outbound('', ['分条一', '分条二']) }))).toBe('分条一\n\n分条二')
    expect(turnBotTextOf(turn({ steps: [step('assistant', { text: '助手输出' })] }))).toBe('助手输出')
    // 正文已包含分条时不重复列出
    expect(extraRepliesOf(turn({ outbound: outbound('正文', ['正文']) }))).toEqual([])
    // 没有正文时分条本身就是回复正文（已整体展示），不再单列
    expect(extraRepliesOf(turn({ outbound: outbound('', ['分条一', '分条二']) }))).toEqual([])
    expect(extraRepliesOf(turn({ outbound: outbound('', ['只有分条']) }))).toEqual([])
    // 正文之外还有分条：分多条，或单条与正文不同（提前结束只发了分条）时单独列出
    expect(extraRepliesOf(turn({ outbound: outbound('正文', ['分条一', '分条二']) }))).toEqual(['分条一', '分条二'])
    expect(extraRepliesOf(turn({ outbound: outbound('正文', ['不同的分条']) }))).toEqual(['不同的分条'])
  })

  it('折叠摘要由提问、知识库标记与耗时组成', () => {
    expect(turnSummaryOf(turn({ durationMs: 1800 }))).toBe('耗时 1.8 s')
    expect(
      turnSummaryOf(turn({
        durationMs: 1800,
        inbound: { text: ' 查询值班安排 ', quoted: '', msgId: '' },
        outbound: { text: '', sent: true, fromKb: true, error: '', replies: [] },
      })),
    ).toBe('“查询值班安排” · 知识库 · 耗时 1.8 s')
    expect(turnSummaryOf(turn())).toBe('')
  })
})

describe('执行时间线', () => {
  it('工具调用按发生顺序配对，助手输出不重复列出，配不上的开始事件保留在末尾', () => {
    const items = executionItemsOf([
      step('router', { text: '路由' }),
      step('tool_start', { tool: 'read', args: '{"path":"a"}' }),
      step('tool_end', { tool: 'read', result: '内容', durationMs: 12 }),
      step('assistant', { text: '回复正文' }),
      step('tool_start', { tool: 'write', args: '{"path":"b"}' }),
      step('note', { text: 'emoji_sent' }),
    ])
    expect(items.map((entry) => (entry.kind === 'tool' ? `tool:${entry.name}` : `step:${entry.step.kind}`))).toEqual([
      'step:router',
      'tool:read',
      'step:note',
      'tool:write',
    ])
    const read = items[1]
    expect(read).toMatchObject({ kind: 'tool', args: '{"path":"a"}', result: '内容', isError: false, durationMs: 12 })
    const unmatched = items[3]
    expect(unmatched).toMatchObject({ kind: 'tool', name: 'write', args: '{"path":"b"}', result: '' })
    // 同名工具先后两次调用不会串配
    const twice = executionItemsOf([
      step('tool_start', { tool: 'read', args: '1' }),
      step('tool_start', { tool: 'read', args: '2' }),
      step('tool_end', { tool: 'read', result: '先', durationMs: 5 }),
      step('tool_end', { tool: 'read', result: '后', durationMs: 6, isError: true }),
    ])
    expect(twice.filter((entry) => entry.kind === 'tool').map((entry) => entry.kind === 'tool' && [entry.args, entry.result, entry.isError])).toEqual([
      ['1', '先', false],
      ['2', '后', true],
    ])
  })

  it('节点状态只陈述接口记录的事实，末节点说明本轮发送结果', () => {
    const nodes = executionNodesOf(turn({
      steps: [step('tool_end', { tool: 'read', result: '第一行\n第二行', durationMs: 86 }), step('agent_start', { text: '模型名' })],
      outbound: { text: '回复', sent: false, fromKb: false, error: '', replies: [] },
      error: '模型接口响应超时',
    }))
    expect(nodes.map((node) => [node.title, node.status, node.tone])).toEqual([
      ['read', '完成', 'success'],
      ['Agent 开始', '已记录', 'neutral'],
      ['回复与推送', '未发送', 'neutral'],
    ])
    expect(nodes[0]?.durationMs).toBe(86)
    expect(nodes[0]?.desc).toBe('第一行\n第二行'.split('\n')[0])
    expect(nodes[0]?.call).toMatchObject({ name: 'read', result: '第一行\n第二行' })
    expect(nodes[2]?.desc).toBe('模型接口响应超时')

    const delivered = executionNodesOf(turn({ outbound: { text: '回复', sent: true, fromKb: false, error: '', replies: [] } }))
    expect(delivered.at(-1)).toMatchObject({ title: '回复与推送', status: '已发送', tone: 'success', desc: '' })
    // 跳过回合按设计不回复，不表述为「未发送」
    const skipped = executionNodesOf(turn({ kind: 'skip', outcome: 'loop_guard', outbound: { text: '', sent: false, fromKb: false, error: '', replies: [] } }))
    expect(skipped.at(-1)).toMatchObject({ status: '未回复', desc: '' })
    // 没有发送信息时不补末节点
    expect(executionNodesOf(turn({ outbound: null }))).toEqual([])
  })

  it('执行过程只收录有步骤记录的回合，计数按配对后的调用统计', () => {
    const legacy = turn({ turnId: 'legacy', at: 100, traceSource: 'legacy' })
    const newer = turn({
      turnId: 'newer',
      at: 300,
      steps: [step('tool_start', { tool: 'read' }), step('tool_end', { tool: 'read' }), step('note')],
    })
    const older = turn({ turnId: 'older', at: 200, steps: [step('router')] })
    expect(executionTurnsOf([legacy, older, newer]).map((t) => t.turnId)).toEqual(['newer', 'older'])
    expect(executionTotalsOf([legacy, older, newer])).toEqual({ tools: 1, steps: 4 })
  })

  it('对话记录的时刻取最新回合，没有回合时退回消息或最近活跃时间', () => {
    expect(latestDialogueMs({ turns: [turn({ at: 100 }), turn({ at: 300 })], messages: [], item: { lastActiveAt: 999 } })).toBe(300)
    const messages: DetailMessage[] = [
      { ts: '2026-12-03T12:00:00.000Z', role: 'user', sender: 'a', text: 'x', fromKb: false, meta: {} },
      { ts: '2026-12-02T12:00:00.000Z', role: 'bot', sender: 'b', text: 'y', fromKb: false, meta: {} },
    ]
    expect(latestDialogueMs({ turns: [], messages, item: { lastActiveAt: 1 } })).toBe(Date.parse('2026-12-03T12:00:00.000Z'))
    expect(latestDialogueMs({ turns: [], messages: [], item: { lastActiveAt: 7 } })).toBe(7)
  })
})

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('已加载状态的版面', () => {
  it('详情正文：左栏对话、右栏执行，底部三项折叠区与接口字段齐备', async () => {
    const at = Date.parse('2026-12-05T10:00:00.000Z')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      ok: true,
      key: 'dm_h00900001',
      kind: 'dm',
      person: 'h00900001',
      session: {
        key: 'dm_h00900001',
        kind: 'dm',
        person: 'h00900001',
        role: 'team',
        sessionId: 'pi_session_1',
        agentSessionId: 'agent_session_1',
        agentBackend: 'pi',
        hasSession: true,
        lastActiveAt: at + 3_600_000,
        counts: { turns: 2, user: 2, bot: 1, tools: 1, errors: 1, approx: false },
        executionStatus: 'failed',
        executionError: '模型接口响应超时',
      },
      // 升级前的问答：早于首个轨迹回合，应归入「此前的问答」
      messages: [
        { ts: '2026-12-03T12:00:00.000Z', role: 'user', sender: 'h00900001', text: '升级前的提问', meta: {} },
        { ts: '2026-12-03T12:00:05.000Z', role: 'bot', sender: 'bot', text: '升级前的回答', meta: {} },
      ],
      turns: [
        {
          turnId: 't1', kind: 'turn', at, ts: String(at), person: 'h00900001', outcome: 'failed', error: '模型接口响应超时', durationMs: 600_000,
          inbound: { text: '生成周报', quoted: '', msgId: 'm1' },
          outbound: { text: '', sent: false, fromKb: false, error: '', replies: [] },
          steps: [
            { kind: 'tool_start', tool: 'read', args: '{"path":"records"}' },
            { kind: 'tool_end', tool: 'read', result: '内容', durationMs: 86 },
            { kind: 'note', text: 'emoji_failed' },
          ],
        },
        {
          turnId: 't2', kind: 'turn', at: at + 60_000, ts: String(at + 60_000), person: 'h00900001', outcome: 'replied', durationMs: 1800,
          inbound: { text: '查询值班安排', quoted: '', msgId: 'm2' },
          outbound: { text: '周一：值班甲', sent: true, fromKb: true, error: '', replies: [] },
          steps: [],
        },
      ],
      toolEvents: [{ ts: '2026-12-05 10:00:00', tool: 'read', allowed: false, run_id: 'run-1', data: '{"path":"records"}' }],
      trace: { available: true, reason: '', coverage: 'full', steps: 3, notes: [] },
      limitations: [],
    })))
    const detail = await fetchSessionDetail('dm_h00900001')
    const html = renderToStaticMarkup(createElement(SessionDetailBody, {
      detail,
      executionRef: { current: null },
      onShowExecution: () => {},
    }))
    expect(html).toContain('xl:grid-cols-[minmax(0,1fr)_420px]')
    // 左栏在前、右栏在后；窄屏依赖同一段标记自动落成单栏
    expect(html.indexOf('对话记录（2 回合）')).toBeLessThan(html.indexOf('执行过程'))
    expect(html).toContain('工具数 1 · 步骤数 3')
    expect(html).toContain('当前失败')
    expect(html).toContain('此前的问答 · 2 条')
    expect(html).toContain('升级前的提问')
    // 状态徽标、人员与场景均来自接口字段
    expect(html).toContain('h00900001')
    expect(html).toContain('私聊 · 团队成员')
    expect(html).toContain('Pi session_id')
    expect(html).toContain('pi_session_1')
    // 底部折叠区
    expect(html).toContain('原始问答记录')
    expect(html).toContain('权限审计')
    expect(html).toContain('技术信息')
    expect(html).toContain('session_key: dm_h00900001')
  })

  it('列表行：表头、结果徽标、失败行高亮与不可展开提示', async () => {
    const at = Date.parse('2026-12-08T14:28:00.000Z')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      ok: true,
      total: 4,
      page: 1,
      pageSize: 20,
      items: [
        { key: 'dm_h00900001', kind: 'dm', person: 'h00900001', counts: { turns: 12, user: 6, bot: 6, tools: 0, errors: 0, approx: false }, lastActiveAt: at, lastQuestion: '如何申请临时权限', lastOutcome: 'replied', executionStatus: 'normal' },
        { key: 'dm_h00900002', kind: 'dm', person: 'h00900002', counts: { turns: 3, user: 2, bot: 1, tools: 0, errors: 1, approx: false }, lastActiveAt: at, lastQuestion: '生成周报', lastOutcome: 'failed', executionStatus: 'failed', executionError: '模型接口响应超时' },
        { key: 'dm_h00900003', kind: 'dm', person: 'h00900003', lastActiveAt: at, lastOutcome: 'denied' },
        { key: 'group_g1', kind: 'group', person: '', groupId: 'g1', lastActiveAt: at, detailAllowed: false },
      ],
      diagnostics: null,
    })))
    const list = await fetchSessions({ page: 1, pageSize: 20 })
    const opened: string[] = []
    const html = renderToStaticMarkup(createElement(SessionsRows, {
      items: list.items,
      onOpenDetail: (session) => { opened.push(session.key) },
      total: 80,
      page: 2,
      pageSize: 20,
      onPageChange: () => {},
    }))
    for (const label of ['会话 / 人员', '最近任务与结果', '最近活跃', '最近执行', '操作']) expect(html).toContain(label)
    expect(html).toContain('data-slot="data-grid-table"')
    expect(html).toContain('data-slot="data-grid-scroll-area"')
    expect(html).toContain('data-slot="data-grid-pagination"')
    expect(html).toContain('第 2 / 4 页，共 80 条')
    expect(html).toContain('每页行数')
    expect(html).toContain('上一页')
    expect(html).toContain('下一页')
    expect(html).toContain('如何申请临时权限')
    expect(html).toContain('已回复')
    expect(html).toContain('正常')
    expect(html).toContain('私聊 · 12 回合')
    // 失败行：徽标、接口返回的失败原因与行高亮
    expect(html).toContain('模型接口响应超时')
    expect(html).toContain('当前失败')
    expect(html).toContain('bg-accent/60')
    // 旧接口回退：结果标签原样显示，用警示色
    expect(html).toContain('被拒绝')
    // 群级历史不可展开：没有「查看」按钮，只给说明
    expect(html).toContain('群级历史不可展开')
    // 桌面表格与窄屏卡片各渲染一份（同一时刻只有一份可见）
    expect(html.match(/data-session-detail="/g)).toHaveLength(6)
    expect(renderToStaticMarkup(createElement(SessionsRows, { items: [], onOpenDetail: () => {} }))).toBe('')
    expect(opened).toEqual([])
  })
})

describe('组件静态渲染', () => {
  it('对话记录：最新回合在前，失败回合默认展开、其余折叠且展开区保留在 DOM', () => {
    const older = turn({ turnId: 'older', at: 100, outcome: 'failed', error: '模型超时', inbound: { text: '较早的提问', quoted: '', msgId: '' } })
    const newer = turn({ turnId: 'newer', at: 300, inbound: { text: '最新的提问', quoted: '', msgId: '' } })
    const html = renderToStaticMarkup(createElement(TurnTimeline, { turns: [older, newer] }))
    expect(html.indexOf('最新的提问')).toBeLessThan(html.indexOf('较早的提问'))
    expect(html.match(/aria-expanded="(true|false)"/g)).toEqual(['aria-expanded="false"', 'aria-expanded="true"'])
    // 折叠的回合只是隐藏，aria-controls 仍指向真实节点
    expect(html).toContain('hidden=""')
    expect(html).toContain('失败回合已自动展开执行过程')
    expect(html).toContain('执行失败：')
  })

  it('执行过程：失败回合默认展开并给出调用参数入口，已发送的回合折叠', () => {
    const failed = turn({
      turnId: 'failed',
      at: 200,
      error: '模型超时',
      steps: [step('tool_start', { tool: 'read', args: '{"path":"a"}' }), step('tool_end', { tool: 'read', result: '内容', durationMs: 12 })],
      outbound: { text: '', sent: false, fromKb: false, error: '', replies: [] },
    })
    const ok = turn({ turnId: 'ok', at: 100, outbound: { text: '回复', sent: true, fromKb: false, error: '', replies: [] } })
    const html = renderToStaticMarkup(createElement(ExecutionTimeline, { turns: [failed, ok] }))
    expect(html).toContain('1 工具 · 2 步骤')
    expect(html).toContain('完成 · 12 ms')
    expect(html).toContain('未发送')
    expect(html).toContain('查看调用参数')
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('aria-expanded="false"')
  })

  it('详情全页视图提供明确的返回按钮，进入时先展示加载态', () => {
    const html = renderToStaticMarkup(createElement(SessionDetailView, { sessionKey: 'dm_x', onBack: () => {} }))
    expect(html).toContain('会话详情')
    expect(html).toContain('返回会话记录')
    expect(html).toContain('aria-label="正在加载会话详情"')
  })

  it('列表页筛选项保留可访问名称', () => {
    vi.stubGlobal('window', { location: { search: '', pathname: '/sessions' } })
    const html = renderToStaticMarkup(createElement(SessionsPage))
    expect(html).toContain('id="session-person"')
    expect(html).toContain('输入工号或工号片段')
    expect(html).toContain('id="session-abnormal"')
    expect(html).toContain('仅看执行失败')
    expect(html).toContain('id="session-kind"')
    expect(html).toContain('清除筛选')
    expect(html).toContain('data-slot="frame"')
    expect(html).toContain('data-slot="frame-panel"')
    // 首次渲染即为加载态
    expect(html).toContain('刷新中')
    expect(html).toContain('aria-label="正在加载会话记录"')
  })
})

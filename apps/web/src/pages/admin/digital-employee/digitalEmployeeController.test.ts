import { describe, expect, it, vi } from 'vitest'
import type { DigitalEmployeeConversation, DigitalEmployeeConversationSnapshot, DigitalEmployeeMessage } from './digitalEmployeeApi'
import {
  acceptEmployeeSnapshot,
  advanceEmployeeReadPosition,
  clearEmployeeDrafts,
  clearSentEmployeeDraft,
  employeeConversationFromSearch,
  resolveEmployeeEntry,
  employeeConversationNeedsSnapshot,
  employeeDeliveryRevision,
  employeeDraftKey,
  employeeDraftsKey,
  employeeMessagePreview,
  employeeQueueKey,
  employeeQueueText,
  employeeReadPositionsKey,
  employeeSnapshotIsBlocking,
  ensureEmployeeReadPositions,
  loadFreshEmployeeSnapshot,
  moveEmployeeDraft,
  normalizeEmployeeReadPosition,
  parseEmployeeDrafts,
  reconcileEmployeeConversations,
  serializeEmployeeDrafts,
  setEmployeeQueue,
  withEmployeeConversationParam,
} from './digitalEmployeeController'
import { employeeRoster, matchEmployeeRosterItem } from './employeeRoster'

const conversation = (overrides: Partial<DigitalEmployeeConversation> = {}): DigitalEmployeeConversation => ({
  id: 'c1', agentId: 'writer', title: '会话一', status: 'idle', createdAt: 100, updatedAt: 100, ...overrides,
})

const message = (overrides: Partial<DigitalEmployeeMessage> = {}): DigitalEmployeeMessage => ({
  id: 'a1', conversationId: 'c1', role: 'assistant', text: '回复', status: 'complete', createdAt: 100, ...overrides,
})

describe('数字员工控制层草稿', () => {
  it('显式会话链接不可见时阻止回退，过期的浏览记录仍可回到名册默认选择', () => {
    const list = [conversation()]
    expect(resolveEmployeeEntry('missing', true, list)).toEqual({ kind: 'unavailable' })
    expect(resolveEmployeeEntry('missing', false, list)).toEqual({ kind: 'fallback' })
    expect(resolveEmployeeEntry('c1', true, list)).toEqual({ kind: 'found', conversation: list[0] })
    expect(resolveEmployeeEntry('', false, list)).toEqual({ kind: 'fallback' })
  })

  it('读位置按用户名隔离，空会话草稿按助手隔离', () => {
    expect(employeeReadPositionsKey('alice')).not.toBe(employeeReadPositionsKey('bob'))
    expect(employeeReadPositionsKey('甲/乙')).toContain(encodeURIComponent('甲/乙'))
    expect(employeeDraftKey('writer', '')).not.toBe(employeeDraftKey('reviewer', ''))
    expect(employeeDraftKey('writer', 'c1')).toBe('conversation:c1')
  })

  it('创建会话后移动草稿，但不覆盖目标处已经输入的内容', () => {
    const original = { 'agent:writer': '第一条消息' }
    expect(moveEmployeeDraft(original, 'agent:writer', 'conversation:c1')).toEqual({ 'conversation:c1': '第一条消息' })
    const occupied = { ...original, 'conversation:c1': '保留这份输入' }
    expect(moveEmployeeDraft(occupied, 'agent:writer', 'conversation:c1')).toBe(occupied)
  })

  it('发送成功只清掉已发送文本，保留发送期间的新输入', () => {
    expect(clearSentEmployeeDraft({ 'conversation:c1': ' 原文 ' }, ['conversation:c1'], '原文')).toEqual({})
    const edited = { 'conversation:c1': '下一条草稿' }
    expect(clearSentEmployeeDraft(edited, ['conversation:c1'], '原文')).toBe(edited)
  })
})

describe('数字员工草稿与排队的本地存储', () => {
  it('草稿按用户名隔离；只存非空白草稿，一件不剩时返回 null', () => {
    expect(employeeDraftsKey('alice')).not.toBe(employeeDraftsKey('bob'))
    const stored = { 'conversation:c1': ' 下一条 ', 'queued:c1': '排队的' }
    expect(parseEmployeeDrafts(serializeEmployeeDrafts(stored)!)).toEqual(stored)
    expect(serializeEmployeeDrafts({ 'conversation:c1': '   ' })).toBeNull()
    expect(serializeEmployeeDrafts({})).toBeNull()
  })

  it('存下来的草稿只认值为字符串的对象，损坏或异形的记录整体丢弃且不回显原文', () => {
    expect(parseEmployeeDrafts(null)).toEqual({})
    expect(parseEmployeeDrafts('')).toEqual({})
    expect(parseEmployeeDrafts('{broken secret')).toEqual({})
    expect(parseEmployeeDrafts('[{"a":1}]')).toEqual({})
    expect(parseEmployeeDrafts('null')).toEqual({})
    expect(parseEmployeeDrafts('"字符串"')).toEqual({})
    expect(parseEmployeeDrafts(JSON.stringify({ ok: '保留', bad: 42, nested: { x: 1 }, nil: null }))).toEqual({ ok: '保留' })
    expect(JSON.stringify(parseEmployeeDrafts('{broken secret'))).not.toContain('secret')
  })

  it('排队只留一条；移除与清空不改原对象，没有可删的键时原样返回', () => {
    const queued = setEmployeeQueue({ 'conversation:c1': '', 'queued:c1': '旧的' }, 'c1', ' 排队的这条 ')
    expect(queued).toEqual({ 'conversation:c1': '', 'queued:c1': ' 排队的这条 ' })
    expect(employeeQueueText(queued, 'c1')).toBe(' 排队的这条 ')
    expect(employeeQueueText(queued, 'c2')).toBe('')
    expect(setEmployeeQueue(queued, 'c1', '   ')).toEqual({ 'conversation:c1': '' })
    expect(clearEmployeeDrafts(queued, [employeeQueueKey('c1'), employeeDraftKey('', 'c1')])).toEqual({})
    expect(queued).toEqual({ 'conversation:c1': '', 'queued:c1': ' 排队的这条 ' })
    expect(clearEmployeeDrafts(queued, ['missing'])).toBe(queued)
  })
})

describe('数字员工地址栏里的当前会话', () => {
  it('写入与去掉只改这一项，路径、其余查询参数与锚点不动', () => {
    const location = { pathname: '/digital-employee', search: '?x=1', hash: '#top' }
    expect(withEmployeeConversationParam(location, 'abc def')).toBe('/digital-employee?x=1&c=abc+def#top')
    expect(withEmployeeConversationParam({ pathname: '/digital-employee', search: '?x=1&c=old', hash: '' }, 'new')).toBe('/digital-employee?x=1&c=new')
    expect(withEmployeeConversationParam({ pathname: '/digital-employee', search: '?x=1&c=old', hash: '' }, '')).toBe('/digital-employee?x=1')
    expect(withEmployeeConversationParam({ pathname: '/digital-employee', search: '?c=only', hash: '' }, '')).toBe('/digital-employee')
  })

  it('从查询串里取回会话 ID，没有时为空串', () => {
    expect(employeeConversationFromSearch('?c=abc')).toBe('abc')
    expect(employeeConversationFromSearch('?x=1&c=abc&y=2')).toBe('abc')
    expect(employeeConversationFromSearch('?c=%E4%BC%9A')).toBe('会')
    expect(employeeConversationFromSearch('')).toBe('')
    expect(employeeConversationFromSearch('?x=1')).toBe('')
    expect(employeeConversationFromSearch('', 'prior')).toBe('prior')
    expect(employeeConversationFromSearch('?agent=writer', 'prior')).toBe('')
    expect(employeeConversationFromSearch('?c=link', 'prior')).toBe('link')
  })
})

describe('数字员工读位置', () => {
  const messages = [
    message({ id: 'a1', createdAt: 101 }),
    message({ id: 'u1', role: 'user', createdAt: 102 }),
    message({ id: 'a2', createdAt: 103 }),
    message({ id: 'a3', createdAt: 104 }),
    message({ id: 'running', status: 'running', createdAt: 105 }),
  ]

  it('只向后面的已结束助手消息推进，不回退也不接受运行中消息', () => {
    expect(advanceEmployeeReadPosition(messages, 'a1', 'a2')).toBe('a2')
    expect(advanceEmployeeReadPosition(messages, 'a2', 'a1')).toBe('a2')
    expect(advanceEmployeeReadPosition(messages, 'a1', 'u1')).toBe('a1')
    expect(advanceEmployeeReadPosition(messages, 'a1', 'missing')).toBe('a1')
    expect(advanceEmployeeReadPosition(messages, 'a1', 'running')).toBe('a1')
    expect(advanceEmployeeReadPosition(messages, 'missing', 'a1')).toBe('missing')
    expect(advanceEmployeeReadPosition(messages, '', 'a1')).toBe('a1')
  })

  it('多条未读可逐条推进，迟到回执不能回退；只有完整历史允许恢复缺失的旧位置', () => {
    let position = 'a1'
    position = advanceEmployeeReadPosition(messages, position, 'a2', true)
    position = advanceEmployeeReadPosition(messages, position, 'a3', true)
    expect(position).toBe('a3')
    expect(advanceEmployeeReadPosition(messages, position, 'a2', true)).toBe('a3')
    expect(advanceEmployeeReadPosition(messages, 'not-in-snapshot', 'a2')).toBe('not-in-snapshot')
    expect(normalizeEmployeeReadPosition(messages, 'not-in-snapshot', false)).toBe('not-in-snapshot')
    expect(normalizeEmployeeReadPosition(messages, 'not-in-snapshot', true)).toBe('')
    expect(normalizeEmployeeReadPosition(messages, 'a2', true)).toBe('a2')
    expect(advanceEmployeeReadPosition(messages, 'not-in-snapshot', 'a2', true)).toBe('a2')
  })

  it('列表出现新会话时只补空位置，不重置已有确认位置', () => {
    const positions = { c1: 'a3' }
    expect(ensureEmployeeReadPositions(positions, [conversation(), conversation({ id: 'c2' })])).toEqual({ c1: 'a3', c2: '' })
    expect(ensureEmployeeReadPositions(positions, [conversation()])).toBe(positions)
  })
})

describe('数字员工消息摘要', () => {
  it('切回后列表先于事件流到达终态时补拉快照，活动期间则继续原游标', () => {
    const running = conversation({ status: 'running' })
    expect(employeeConversationNeedsSnapshot(running, conversation({ lastReplyId: 'a2' }))).toBe(true)
    expect(employeeConversationNeedsSnapshot(running, conversation({ status: 'interrupted' }))).toBe(true)
    expect(employeeConversationNeedsSnapshot(running, conversation({ status: 'waiting_input' }))).toBe(false)
    expect(employeeConversationNeedsSnapshot(running, { ...running, preview: '增量' })).toBe(false)
  })

  it('多行长文与列表摘要同口径，搜索结果稳定且不会误触发补拉', () => {
    const content = '　\n第一行\n第二行\n' + '长'.repeat(120) + '尾部关键词'
    const expected = '第一行 第二行 ' + '长'.repeat(92)
    const localPreview = employeeMessagePreview(content)
    expect(localPreview).toBe(expected)
    expect(employeeConversationNeedsSnapshot(
      conversation({ preview: localPreview }),
      conversation({ preview: expected }),
    )).toBe(false)

    const search = (preview: string | undefined, query: string) => {
      const [item] = employeeRoster([{ id: 'writer', name: '写作助手' }], [conversation({ preview })], {})
      return matchEmployeeRosterItem(item, query, false)?.target?.id ?? null
    }
    expect(search(localPreview, '第二行 长')).toBe('c1')
    expect(search(expected, '第二行 长')).toBe('c1')
    expect(search(localPreview, '尾部关键词')).toBeNull()
    expect(search(expected, '尾部关键词')).toBeNull()
  })

  it('先按 Unicode 码点截断再折叠空白，全空白保留已有有效摘要', () => {
    // 两个换行也占截断额度，折叠后不能多带一个乙；行尾空白最终去掉。
    expect(employeeMessagePreview('甲'.repeat(60) + '\n\n' + '乙'.repeat(60))).toBe('甲'.repeat(60) + ' ' + '乙'.repeat(38))
    expect(employeeMessagePreview('甲'.repeat(98) + '\n\n乙')).toBe('甲'.repeat(98))
    // emoji 是一个 SQLite/Unicode 码点，不能按 UTF-16 截成半个代理对。
    expect(employeeMessagePreview('甲'.repeat(99) + '😀乙')).toBe('甲'.repeat(99) + '😀')
    expect(employeeMessagePreview(' \n\t　', '已有摘要')).toBe('已有摘要')
    expect(employeeMessagePreview(' \n\t　')).toBeUndefined()
  })
})

describe('数字员工静默刷新', () => {
  it('完整空历史也不阻断；初次或跨会话未完成才使用阻断错误', () => {
    expect(employeeSnapshotIsBlocking(false, 'c1', 'c1')).toBe(true)
    expect(employeeSnapshotIsBlocking(true, 'c1', 'c1')).toBe(false)
    expect(employeeSnapshotIsBlocking(true, 'c2', 'c1')).toBe(true)
  })

  it('只有当前会话的详情字段变化才补拉，无变化或仅时间戳变化不重复请求', () => {
    const current = conversation({ preview: '旧回复', lastReplyId: 'a1' })
    expect(employeeConversationNeedsSnapshot(current, { ...current })).toBe(false)
    expect(employeeConversationNeedsSnapshot(current, { ...current, updatedAt: 999 })).toBe(false)
    expect(employeeConversationNeedsSnapshot(current, { ...current, lastReplyId: 'a2' })).toBe(true)
    expect(employeeConversationNeedsSnapshot(current, { ...current, preview: '新回复' })).toBe(true)
    expect(employeeConversationNeedsSnapshot(current, { ...current, status: 'waiting_input' })).toBe(true)
    expect(employeeConversationNeedsSnapshot(current, conversation({ id: 'c2', lastReplyId: 'a2' }))).toBe(false)
  })
})

describe('数字员工快照竞态', () => {
  const oldSnapshot: DigitalEmployeeConversationSnapshot = {
    messages: [message({ id: 'a1' })],
    asks: [], askHistory: [], lastEventId: 10, status: 'idle',
  }

  it('发送导致版本变化时整份旧快照必须重取，不能应用旧状态或事件游标', () => {
    expect(acceptEmployeeSnapshot(oldSnapshot, 7, 8, 'a1')).toBeNull()
    const running = {
      ...oldSnapshot,
      messages: [message({ id: 'a1' }), message({ id: 'a2', status: 'running', text: '' })],
      lastEventId: 12,
      status: 'running' as const,
    }
    expect(acceptEmployeeSnapshot(running, 8, 8, 'a1')).toBe(running)
  })

  it('版本相同但缺少已知最后回复，或该回复仍在运行时，也视为旧/不完整快照', () => {
    expect(acceptEmployeeSnapshot({ ...oldSnapshot, messages: [] }, 3, 3, 'a2')).toBeNull()
    expect(acceptEmployeeSnapshot({ ...oldSnapshot, messages: [message({ id: 'a2', status: 'running' })] }, 3, 3, 'a2')).toBeNull()
    const complete = { ...oldSnapshot, messages: [message({ id: 'a2' })] }
    expect(acceptEmployeeSnapshot(complete, 3, 3, 'a2')).toBe(complete)
  })

  it('旧快照晚于发送返回后会自动串行重取，最终返回可启动轮询的新状态与游标', async () => {
    let version = 7
    let resolveFirst!: (value: typeof oldSnapshot) => void
    let resolveSecond!: (value: typeof oldSnapshot) => void
    const load = vi.fn()
      .mockImplementationOnce(() => new Promise<typeof oldSnapshot>(resolve => { resolveFirst = resolve }))
      .mockImplementationOnce(() => new Promise<typeof oldSnapshot>(resolve => { resolveSecond = resolve }))
    const commit = vi.fn()
    const pending = loadFreshEmployeeSnapshot({
      load,
      version: () => version,
      knownLastReplyId: () => 'a1',
      cancelled: () => false,
      commit,
    })
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1))
    version = 8 // 发送返回：本地已成为 running，旧快照不能把它覆盖回 idle。
    resolveFirst(oldSnapshot)
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2))
    const running = { ...oldSnapshot, lastEventId: 12, status: 'running' as const }
    resolveSecond(running)
    await expect(pending).resolves.toBe(running)
    expect(commit).toHaveBeenCalledTimes(1)
    expect(commit).toHaveBeenCalledWith(running)
  })

  it('切换助手取消加载后，旧响应不会触发额外请求或提交', async () => {
    let cancelled = false
    let resolveLoad!: (value: typeof oldSnapshot) => void
    const load = vi.fn(() => new Promise<typeof oldSnapshot>(resolve => { resolveLoad = resolve }))
    const commit = vi.fn()
    const pending = loadFreshEmployeeSnapshot({
      load,
      version: () => 1,
      knownLastReplyId: () => undefined,
      cancelled: () => cancelled,
      commit,
    })
    cancelled = true
    resolveLoad(oldSnapshot)
    await expect(pending).resolves.toBeNull()
    expect(load).toHaveBeenCalledTimes(1)
    expect(commit).not.toHaveBeenCalled()
  })
})

describe('数字员工后台列表归并', () => {
  it('请求期间发生本地事件时，旧终态和旧摘要不能覆盖新状态', () => {
    const running = conversation({ status: 'running', updatedAt: 200, preview: '正在回复', lastReplyId: 'a2' })
    const stale = conversation({ status: 'idle', updatedAt: 100, preview: '旧回复', lastReplyId: 'a1' })
    expect(reconcileEmployeeConversations([running], [stale], new Set(['c1']))).toEqual([running])
    expect(reconcileEmployeeConversations([running], [stale], new Set())).toEqual([running])
  })

  it('其它会话刷新状态、摘要与排序，响应省略摘要时保留已知字段', () => {
    const current = [
      conversation({ id: 'c1', updatedAt: 100, preview: '旧摘要', lastReplyId: 'a1' }),
      conversation({ id: 'c2', title: '会话二', updatedAt: 200, preview: '已有摘要', lastReplyId: 'old-reply' }),
    ]
    const incoming = [
      conversation({ id: 'c1', updatedAt: 300, status: 'waiting_input', preview: '请补充信息', lastReplyId: 'a2' }),
      { ...conversation({ id: 'c2', updatedAt: 200, status: 'running' }), preview: undefined, lastReplyId: undefined },
    ]
    const next = reconcileEmployeeConversations(current, incoming, new Set())
    expect(next.map(item => item.id)).toEqual(['c1', 'c2'])
    expect(next[0]).toMatchObject({ status: 'waiting_input', preview: '请补充信息', lastReplyId: 'a2' })
    expect(next[1]).toMatchObject({ status: 'running', preview: '已有摘要', lastReplyId: 'old-reply' })
  })

  it('受保护项不重复，仅保留请求期间变化的缺失项；正常空列表由服务端生效', () => {
    const current = [
      conversation({ status: 'running' }),
      conversation({ id: 'local', title: '本地新会话' }),
      conversation({ id: 'removed', title: '服务端已移除' }),
    ]
    const incoming = [conversation({ status: 'idle' })]
    const next = reconcileEmployeeConversations(current, incoming, new Set(['c1', 'local']))
    expect(next).toHaveLength(2)
    expect(next.filter(item => item.id === 'c1')).toHaveLength(1)
    expect(next.some(item => item.id === 'local')).toBe(true)
    expect(next.some(item => item.id === 'removed')).toBe(false)
    expect(reconcileEmployeeConversations(current, [], new Set())).toEqual([])
  })
})

it('迟到的会话列表可以更新摘要，但不能覆盖已同步的模型和思考深度', () => {
  const latest = conversation({ settingsAt: 200, model: 'two', thought: 'low' })
  const delayed = conversation({ settingsAt: 100, model: 'one', thought: 'high', preview: '新摘要' })
  expect(reconcileEmployeeConversations([latest], [delayed], new Set())[0])
    .toMatchObject({ settingsAt: 200, model: 'two', thought: 'low', preview: '新摘要' })
})

describe('会话交付物刷新', () => {
  it('切换时旧消息、空列表和已知历史回复共用一次请求，新回复与状态变化仍刷新', () => {
    const current = conversation({ lastReplyId: 'a1' })
    const opening = employeeDeliveryRevision(current, undefined)
    expect(employeeDeliveryRevision(current, message({ id: 'old', conversationId: 'c2' }))).toBe(opening)
    expect(employeeDeliveryRevision(current, message())).toBe(opening)
    expect(employeeDeliveryRevision(current, message({ id: 'a2' }))).not.toBe(opening)
    expect(employeeDeliveryRevision({ ...current, status: 'running' }, message())).not.toBe(opening)
  })
})

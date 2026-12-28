import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '@/lib/api'
import {
  answerDigitalEmployeeAsk,
  cancelDigitalEmployeeConversation,
  createDigitalEmployeeConversation,
  DIGITAL_EMPLOYEE_PATH,
  digitalEmployeeErrorMessage,
  drainDigitalEmployeeEvents,
  listDigitalEmployeeAgents,
  modelLabel,
  employeeModels,
  employeeCatalog,
  listDigitalEmployeeConversations,
  listDigitalEmployeeMessages,
  loadDigitalEmployeeConversationSnapshot,
  pollDigitalEmployeeEvents,
  resolveDigitalEmployeeMessageRequest,
  sendDigitalEmployeeMessage,
} from './digitalEmployeeApi'

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, api: vi.fn() }
})

const mockedApi = vi.mocked(api)
beforeEach(() => mockedApi.mockReset())

describe('数字员工 API', () => {
  it('忙碌跨过 30 秒后仍能自动恢复模型、档位和技能，始终只读同一助手的同一候选模型', async () => {
    vi.useFakeTimers()
    try {
      const waiting = vi.fn()
      const revision = 'first'
      const ready = { ids: ['new/model'], skills: ['doc'], thought: { values: ['high'], current: 'high' }, compact: true }
      const start = Date.now()
      mockedApi.mockImplementation(async () => Date.now() - start < 45_000
        ? { pending: true, revision, previousIds: ['old/model'] } : ready)
      const result = employeeCatalog('abc', new AbortController().signal, 'new/model', waiting)
      await vi.advanceTimersByTimeAsync(32_000)
      expect(waiting).toHaveBeenCalledWith(['old/model'])
      expect(mockedApi.mock.calls.length).toBeLessThan(13)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(await result).toEqual(ready)
      for (const [i, call] of mockedApi.mock.calls.entries()) {
        expect(call[0]).toBe('GET')
        const url = new URL(call[1], 'https://test.invalid')
        expect(url.pathname).toBe(DIGITAL_EMPLOYEE_PATH + '/agents/abc/models')
        expect(url.searchParams.get('model')).toBe('new/model')
        expect(url.searchParams.get('recover')).toBe('1')
        expect(url.searchParams.get('revision')).toBe(i ? revision : null)
      }
    } finally { vi.useRealTimers() }
  })

  it('离开时中止等待，不继续发请求，普通错误不重试', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      mockedApi.mockResolvedValueOnce({ pending: true, revision: 'v1' })
      const aborted = expect(employeeCatalog('abc', controller.signal, undefined, vi.fn())).rejects.toMatchObject({ name: 'AbortError' })
      await vi.advanceTimersByTimeAsync(50)
      controller.abort()
      await aborted
      await vi.advanceTimersByTimeAsync(60_000)
      expect(mockedApi).toHaveBeenCalledOnce()
      mockedApi.mockRejectedValueOnce(new ApiError('登录失效', 409))
      await expect(employeeCatalog('abc', new AbortController().signal, undefined, vi.fn())).rejects.toThrow('登录失效')
      expect(mockedApi).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })

  it('持续繁忙也有截止时间，超时后不再自动探测', async () => {
    vi.useFakeTimers()
    try {
      mockedApi.mockResolvedValue({ pending: true, revision: 'v1' })
      const timedOut = expect(employeeCatalog('abc', new AbortController().signal, undefined, vi.fn())).rejects.toThrow('等待超时')
      await vi.advanceTimersByTimeAsync(601_000)
      await timedOut
      const calls = mockedApi.mock.calls.length
      expect(calls).toBeLessThan(130)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(mockedApi).toHaveBeenCalledTimes(calls)
    } finally { vi.useRealTimers() }
  })

  it('一次读取模型和运行时 Skill，兼容只返回模型的服务端', async () => {
    mockedApi.mockResolvedValueOnce({ ids: ['demo'], skills: ['dsh-doc'] })
    await expect(employeeCatalog('a')).resolves.toEqual({ ids: ['demo'], skills: ['dsh-doc'] })
    mockedApi.mockResolvedValueOnce({ ids: ['demo'] })
    await expect(employeeCatalog('a')).resolves.toEqual({ ids: ['demo'], skills: [] })
  })

  it('按会话所选模型请求真实档位，未上报时保持为空', async () => {
    mockedApi.mockResolvedValueOnce({ ids: ['demo/fast'] })
    expect((await employeeCatalog('a', undefined, 'demo/fast')).thought).toBeUndefined()
    expect(mockedApi.mock.calls[0]?.[1]).toBe(DIGITAL_EMPLOYEE_PATH + '/agents/a/models?model=demo%2Ffast')
  })

  it('保留旧版电脑的升级提示，区分助手未提供思考深度', async () => {
    mockedApi.mockResolvedValueOnce({ ids: ['demo'], requiresControlUpdate: true })
    expect((await employeeCatalog('a')).requiresControlUpdate).toBe(true)
    mockedApi.mockResolvedValueOnce({ ids: ['demo'] })
    expect((await employeeCatalog('a')).requiresControlUpdate).toBeUndefined()
  })

  it('模型列表缺失或格式错误会结束等待并报错，空列表仍可用默认模型', async () => {
    for (const result of [{}, { ids: 'model' }, { ids: [null] }]) {
      mockedApi.mockResolvedValueOnce(result)
      await expect(employeeModels('a')).rejects.toThrow('模型列表格式错误')
    }
    mockedApi.mockResolvedValueOnce({ ids: [] })
    await expect(employeeModels('a')).resolves.toEqual([])
  })

  it('内置模型显示短名称，保留其他提供商的完整模型标识', () => {
    expect(modelLabel('deepseek-official::deepseek-flash')).toBe('DeepSeek Flash')
    expect(modelLabel('deepseek-official::deepseek-v4-pro')).toBe('DeepSeek V4 Pro')
    expect(modelLabel('other::deepseek-flash')).toBe('other::deepseek-flash')
  })
  it('可用助手与全量会话只使用当前登录会话，AbortSignal 不进入请求体', async () => {
    const controller = new AbortController()
    mockedApi.mockResolvedValue({ agents: [] })
    await listDigitalEmployeeAgents(controller.signal)
    expect(mockedApi).toHaveBeenLastCalledWith('GET', `${DIGITAL_EMPLOYEE_PATH}/agents`, undefined, { signal: controller.signal })

    mockedApi.mockResolvedValue({ conversations: [] })
    await listDigitalEmployeeConversations(undefined, controller.signal)
    expect(mockedApi).toHaveBeenLastCalledWith('GET', `${DIGITAL_EMPLOYEE_PATH}/conversations`, undefined, { signal: controller.signal })
  })

  it('会话筛选编码 agentId，创建只提交 agentId 与可选标题', async () => {
    mockedApi.mockResolvedValue({ conversations: [] })
    await listDigitalEmployeeConversations('agent/a ?')
    expect(mockedApi).toHaveBeenLastCalledWith('GET', `${DIGITAL_EMPLOYEE_PATH}/conversations?agentId=agent%2Fa+%3F`, undefined, { signal: undefined })

    mockedApi.mockResolvedValue({ conversation: { id: 'c1' } })
    await createDigitalEmployeeConversation({ agentId: 'writer', title: '周报整理' })
    expect(mockedApi).toHaveBeenLastCalledWith('POST', `${DIGITAL_EMPLOYEE_PATH}/conversations`, { agentId: 'writer', title: '周报整理' })
    await createDigitalEmployeeConversation({ agentId: 'writer' })
    expect(mockedApi).toHaveBeenLastCalledWith('POST', `${DIGITAL_EMPLOYEE_PATH}/conversations`, { agentId: 'writer' })
  })

  it('消息、事件、ASK 与停止接口对全部路径 ID 编码', async () => {
    const root = `${DIGITAL_EMPLOYEE_PATH}/conversations/conv%2Fa%20%3F`
    mockedApi.mockResolvedValue({ messages: [] })
    await listDigitalEmployeeMessages('conv/a ?')
    expect(mockedApi).toHaveBeenLastCalledWith('GET', `${root}/messages`, undefined, { signal: undefined })

    mockedApi.mockResolvedValue({ message: { id: 'm1' } })
    await sendDigitalEmployeeMessage('conv/a ?', { clientMessageId: 'client-fixed-1', text: '整理本周进展' })
    expect(mockedApi).toHaveBeenLastCalledWith('POST', `${root}/messages`, { clientMessageId: 'client-fixed-1', text: '整理本周进展' })

    mockedApi.mockResolvedValue({ events: [], lastEventId: 'event/2 ?', status: 'idle' })
    await pollDigitalEmployeeEvents('conv/a ?', 'event/1 ?')
    expect(mockedApi).toHaveBeenLastCalledWith('GET', `${root}/events?after=event%2F1+%3F`, undefined, { signal: undefined })
    await pollDigitalEmployeeEvents('conv/a ?')
    expect(mockedApi).toHaveBeenLastCalledWith('GET', `${root}/events`, undefined, { signal: undefined })

    mockedApi.mockResolvedValue({ ok: true })
    await answerDigitalEmployeeAsk('conv/a ?', 'ask/1 ?', [['答案一'], [], ['答案三']])
    expect(mockedApi).toHaveBeenLastCalledWith('POST', `${root}/asks/ask%2F1%20%3F/answer`, { answers: [['答案一'], [], ['答案三']] })
    await cancelDigitalEmployeeConversation('conv/a ?')
    expect(mockedApi).toHaveBeenLastCalledWith('POST', `${root}/cancel`)
  })

  it('切换会话只读取一次含游标的消息页，空会话的零游标也有效', async () => {
    mockedApi.mockResolvedValueOnce({ messages: [], lastEventId: 0, status: 'idle' })
    await expect(loadDigitalEmployeeConversationSnapshot('c1')).resolves.toMatchObject({ lastEventId: 0, status: 'idle' })
    expect(mockedApi.mock.calls.map(call => call[1])).toEqual([`${DIGITAL_EMPLOYEE_PATH}/conversations/c1/messages?limit=100`])
  })

  it('旧端未返回游标时，先定位最新事件再重读消息和 pending asks，不回放历史事件', async () => {
    const root = `${DIGITAL_EMPLOYEE_PATH}/conversations/c1`
    const messages = [{ id: 'm1', conversationId: 'c1', role: 'user', text: '历史消息', status: 'complete', createdAt: 100 }]
    const asks = [{ id: 'pending-ask', questions: [{ id: 'q1', label: '当前问题' }] }]
    mockedApi
      .mockResolvedValueOnce({ messages: [] })
      .mockResolvedValueOnce({
        // 即使旧服务误返回历史 ASK，快照加载也不能把它当作增量事件消费。
        events: [{ id: 99, type: 'ask', ask: { id: 'expired-ask', questions: [] } }],
        lastEventId: 120, hasMore: false, status: 'running',
      })
      .mockResolvedValueOnce({ messages, asks })

    await expect(loadDigitalEmployeeConversationSnapshot('c1')).resolves.toEqual({
      messages, asks, askHistory: [], lastEventId: 120, status: 'running',
    })
    expect(mockedApi.mock.calls.map(call => call[1])).toEqual([
      `${root}/messages?limit=100`,
      `${root}/events?after=latest`,
      `${root}/messages?limit=100`,
    ])
  })

  it('增量事件按 hasMore 持续 drain，中间页终态不会截断后续页', async () => {
    const controller = new AbortController()
    const firstEvent = { id: 200, type: 'status', status: 'idle' }
    const lastEvent = { id: 201, type: 'status', status: 'idle' }
    mockedApi
      .mockResolvedValueOnce({ events: [firstEvent], lastEventId: 200, hasMore: true, status: 'idle' })
      .mockResolvedValueOnce({ events: [lastEvent], lastEventId: 201, hasMore: true, status: 'idle' })
      .mockResolvedValueOnce({ events: [], lastEventId: 201, hasMore: false, status: 'idle' })

    await expect(drainDigitalEmployeeEvents('c1', 100, controller.signal)).resolves.toEqual({
      events: [firstEvent, lastEvent], lastEventId: 201, hasMore: false, status: 'idle',
    })
    expect(mockedApi.mock.calls.map(call => call[1])).toEqual([
      `${DIGITAL_EMPLOYEE_PATH}/conversations/c1/events?after=100`,
      `${DIGITAL_EMPLOYEE_PATH}/conversations/c1/events?after=200`,
      `${DIGITAL_EMPLOYEE_PATH}/conversations/c1/events?after=201`,
    ])
    expect(mockedApi.mock.calls.every(call => call[3]?.signal === controller.signal)).toBe(true)
  })

  it('同一会话的同一草稿重试复用 clientMessageId，内容或会话变化才生成新键', () => {
    const createId = vi.fn()
      .mockReturnValueOnce('client-a')
      .mockReturnValueOnce('client-b')
      .mockReturnValueOnce('client-c')
    const first = resolveDigitalEmployeeMessageRequest(null, 'c1', '同一草稿', createId)
    expect(first).toEqual({ conversationId: 'c1', text: '同一草稿', clientMessageId: 'client-a' })
    expect(resolveDigitalEmployeeMessageRequest(first, 'c1', '同一草稿', createId)).toBe(first)
    expect(resolveDigitalEmployeeMessageRequest(first, 'c1', '修改后的草稿', createId)).toMatchObject({ clientMessageId: 'client-b' })
    expect(resolveDigitalEmployeeMessageRequest(first, 'c2', '同一草稿', createId)).toMatchObject({ clientMessageId: 'client-c' })
    expect(createId).toHaveBeenCalledTimes(3)
  })

  it('通过 HTTP 访问时仍生成可发送的消息键，重试保留原键', () => {
    const webCrypto = globalThis.crypto
    vi.stubGlobal('crypto', { getRandomValues: webCrypto.getRandomValues.bind(webCrypto) })
    try {
      const first = resolveDigitalEmployeeMessageRequest(null, 'c1', '第一条消息')
      expect(first.clientMessageId).toMatch(/^[\w-]{8,100}$/)
      expect(resolveDigitalEmployeeMessageRequest(first, 'c1', '第一条消息')).toBe(first)
      const second = resolveDigitalEmployeeMessageRequest(first, 'c1', '第二条消息')
      expect(second.clientMessageId).not.toBe(first.clientMessageId)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('网络与 5xx 使用中文兜底，4xx 保留可操作原因', () => {
    expect(digitalEmployeeErrorMessage(new TypeError('Failed to fetch'), '加载失败')).toBe('加载失败')
    expect(digitalEmployeeErrorMessage(new ApiError('Internal Server Error', 500), '发送失败')).toBe('发送失败')
    expect(digitalEmployeeErrorMessage(new ApiError('会话不存在', 404), '加载失败')).toBe('会话不存在')
    expect(digitalEmployeeErrorMessage({ message: ' ' }, '提交失败')).toBe('提交失败')
  })
})

it('目录按完整 ID 对齐，拒绝来源错位的列表，手动刷新与按需补齐互相独立', async () => {
  const ids = ['a::same', 'b::same']
  const choices = [{ id: ids[0], provider: 'a' }, { id: ids[1], provider: 'b' }]
  mockedApi.mockResolvedValueOnce({ ids, choices }).mockResolvedValueOnce({ ids, choices: [...choices].reverse() })
  expect((await employeeCatalog('a', undefined, undefined, undefined, { detail: false, refresh: true })).choices).toEqual(choices)
  expect(mockedApi.mock.calls[0]?.[1]).toContain('directory=1&refresh=1')
  await expect(employeeCatalog('a', undefined, ids[1], undefined, { detail: true, refresh: false })).rejects.toThrow('模型目录格式错误')
  expect(mockedApi.mock.calls[1]?.[1]).toContain('model=b%3A%3Asame&directory=1&detail=1')
})

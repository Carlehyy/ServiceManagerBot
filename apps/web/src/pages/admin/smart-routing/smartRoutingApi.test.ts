/**
 * 事件中枢前端 API 封装：路径、请求体字段与错误归一。
 * 这里守的是页面与服务端之间的契约：只提交允许的字段，路径 ID 编码，不把 5xx 细节露给用户。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '@/lib/api'
import {
  SMART_ROUTING_PATH, routingMessage, saveAssistant, optimizeStrategy, generateRoutingDraft, testRoutingSample, closeRoutingItem, answerRoutingAttention, createSmartRoutingKey, getSmartRouting, getSmartRoutingAttentionCount, getSmartRoutingRun,
  listSmartRoutingAttention, listSmartRoutingRuns, revokeSmartRoutingKey, saveSmartRoutingEnabled,
  saveSmartRoutingRules, smartRoutingErrorMessage, updateSmartRoutingAttention, type SmartRoutingView,
} from './smartRoutingApi'

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, api: vi.fn() }
})

const assistant = { revision: 'v1', agentId: '', enabled: false, principles: '', delegates: [] }
const mockedApi = vi.mocked(api)
const view: SmartRoutingView = { assistant, legacyRules: [],
  enabled: true, revision: 'a'.repeat(64), rules: [], agents: [], keys: [],
  endpoint: '/api/smart-routing/ingest', pendingCount: 0,
}

beforeEach(() => mockedApi.mockReset())

describe('事件中枢 API', () => {
  it('读取视图并带 AbortSignal，不把它混进请求体', async () => {
    const controller = new AbortController()
    mockedApi.mockResolvedValue(view)
    await expect(getSmartRouting(controller.signal)).resolves.toBe(view)
    expect(mockedApi).toHaveBeenCalledWith('GET', SMART_ROUTING_PATH, undefined, { signal: controller.signal })
  })

  it('保存开关只提交 enabled 与 revision', async () => {
    mockedApi.mockResolvedValue(view)
    await saveSmartRoutingEnabled(false, 'rev-1')
    expect(mockedApi).toHaveBeenCalledWith('PUT', `${SMART_ROUTING_PATH}/settings`, { enabled: false, revision: 'rev-1' })
  })

  it('保存规则整组提交并带 revision', async () => {
    mockedApi.mockResolvedValue(view)
    const rules = [{ name: '新规则', enabled: true, source: 'tickets', eventType: '', keyword: '', agentId: 'helper', attention: 'needed' as const }]
    await saveSmartRoutingRules(rules, 'rev-1')
    expect(mockedApi).toHaveBeenCalledWith('PUT', `${SMART_ROUTING_PATH}/rules`, { rules, revision: 'rev-1' })
  })

  it('密钥签发只提交名称；撤销与注意力更新对路径 ID 编码', async () => {
    mockedApi.mockResolvedValue({ key: { id: 'key-1', name: '工单系统', createdAt: 1, lastUsedAt: null, active: true }, token: 'one-time' })
    await createSmartRoutingKey('工单系统')
    expect(mockedApi).toHaveBeenLastCalledWith('POST', `${SMART_ROUTING_PATH}/keys`, { name: '工单系统' })

    mockedApi.mockResolvedValue({ ok: true })
    await revokeSmartRoutingKey('id/with space')
    expect(mockedApi).toHaveBeenLastCalledWith('DELETE', `${SMART_ROUTING_PATH}/keys/id%2Fwith%20space`)

    await updateSmartRoutingAttention('att-1', 'handled')
    expect(mockedApi).toHaveBeenLastCalledWith('PATCH', `${SMART_ROUTING_PATH}/attention/att-1`, { status: 'handled' })
  })

  it('执行记录与待办带页码查询，详情路径编码', async () => {
    const page = { items: [], total: 0, page: 1, pageSize: 20 }
    mockedApi.mockResolvedValue(page)
    await listSmartRoutingRuns(2)
    expect(mockedApi).toHaveBeenLastCalledWith('GET', `${SMART_ROUTING_PATH}/runs?page=2`, undefined, { signal: undefined })
    await listSmartRoutingAttention(3)
    expect(mockedApi).toHaveBeenLastCalledWith('GET', `${SMART_ROUTING_PATH}/attention?page=3`, undefined, { signal: undefined })
    mockedApi.mockResolvedValue({ run: {} })
    await expect(getSmartRoutingRun('run/1')).resolves.toEqual({ run: {} })
    expect(mockedApi).toHaveBeenLastCalledWith('GET', `${SMART_ROUTING_PATH}/runs/run%2F1`, undefined, { signal: undefined })
    mockedApi.mockResolvedValue({ pendingCount: 2 })
    await expect(getSmartRoutingAttentionCount()).resolves.toEqual({ pendingCount: 2 })
    expect(mockedApi).toHaveBeenLastCalledWith('GET', `${SMART_ROUTING_PATH}/attention/count`, undefined, { signal: undefined })
  })

  it('详情关闭后，迟到的成功响应和错误均不再返回给弹窗', async () => {
    const controller = new AbortController()
    mockedApi.mockResolvedValueOnce({ run: { id: 'old' } }).mockRejectedValueOnce(new Error('offline'))
    const success = getSmartRoutingRun('old', controller.signal)
    const failure = getSmartRoutingRun('other', controller.signal)
    controller.abort()
    await expect(Promise.all([success, failure])).resolves.toEqual([null, null])
    expect(mockedApi).toHaveBeenCalledWith('GET', `${SMART_ROUTING_PATH}/runs/old`, undefined, { signal: controller.signal })
  })

  it('详情仍打开时保留读取失败提示', async () => {
    mockedApi.mockRejectedValueOnce(new Error('offline'))
    await expect(getSmartRoutingRun('current', new AbortController().signal)).rejects.toThrow('offline')
  })

  it('原服务端的暂停原因和繁忙提示使用新名称', () => {
    expect(routingMessage('智能路由已暂停，未执行')).toBe('事件中枢已暂停，未执行')
    expect(smartRoutingErrorMessage(new ApiError('智能路由正在处理其他请求', 429), '兜底')).toBe('事件中枢正在处理其他请求')
  })

  it('错误归一：冲突提示刷新，503 提示暂不可用，5xx 不露实现细节，4xx 用服务端中文原因', () => {
    expect(smartRoutingErrorMessage(new ApiError('x', 409, 'revision_conflict'), '兜底')).toBe('规则已被更新，请刷新后重新保存')
    expect(smartRoutingErrorMessage(new ApiError('x', 503), '兜底')).toBe('事件中枢暂时不可用，请稍后重试')
    expect(smartRoutingErrorMessage(new ApiError('stack trace', 500), '兜底')).toBe('兜底')
    expect(smartRoutingErrorMessage(new ApiError('密钥不存在或已被撤销', 404), '兜底')).toBe('密钥不存在或已被撤销')
    expect(smartRoutingErrorMessage(new TypeError('fetch failed'), '兜底')).toBe('兜底')
    expect(smartRoutingErrorMessage(null, '兜底')).toBe('兜底')
  })
})

it('续办只发当前决定，关闭带用户看到的版本', async () => {
  await answerRoutingAttention('decision/3', '生成草稿')
  expect(mockedApi).toHaveBeenLastCalledWith('POST', '/api/admin/smart-routing/attention/decision%2F3/answer', { answer: '生成草稿' })
  await closeRoutingItem('item/4', 123)
  expect(mockedApi).toHaveBeenLastCalledWith('POST', '/api/admin/smart-routing/items/item%2F4/close', { updatedAt: 123 })
})

it('生成和样例测试分别提交必要字段，不保存规则', async () => {
  const signal = new AbortController().signal
  await generateRoutingDraft('helper', '仅关注客户投诉', signal)
  expect(mockedApi).toHaveBeenLastCalledWith('POST', '/api/admin/smart-routing/draft', {
    agentId: 'helper', description: '仅关注客户投诉',
  }, { signal })
  const sample = { source: 'tickets', type: 'created', title: 'VPN', body: '我要投诉' }
  await testRoutingSample([], sample, signal)
  expect(mockedApi).toHaveBeenLastCalledWith('POST', '/api/admin/smart-routing/preview', {
    rules: [], ...sample,
  }, { signal })
})

it('模拟测试和优化传入未保存的处理原则、委派范围和版本，不走保存接口', async () => {
  const signal = new AbortController().signal
  const draft = { ...assistant, enabled: true, agentId: '@personal', principles: '涉及费用先请示' }
  const sample = { source: 'tickets', type: 'update', title: '费用减免' }
  await testRoutingSample([], sample, signal, draft)
  await optimizeStrategy(draft, signal)
  expect(mockedApi.mock.calls).toEqual([
    ['POST', SMART_ROUTING_PATH + '/preview', { rules: [], ...sample, assistant: draft }, { signal }],
    ['POST', SMART_ROUTING_PATH + '/optimize', draft, { signal }],
  ])
})

it('助理独立携带其设置版本，保存时不附带规则或总开关', async () => {
  const settings = { ...assistant, enabled: true, agentId: 'mine', principles: '先分析', delegates: [{ agentId: 'network', capability: '网络分析' }] }
  await saveAssistant(settings)
  expect(mockedApi).toHaveBeenCalledWith('PUT', '/api/admin/smart-routing/assistant', settings)
})

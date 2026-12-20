/**
 * 智能路由前端 API 封装：路径、请求体字段与错误归一。
 * 这里守的是页面与服务端之间的契约：只提交允许的字段，路径 ID 编码，不把 5xx 细节露给用户。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '@/lib/api'
import {
  SMART_ROUTING_PATH, createSmartRoutingKey, getSmartRouting, getSmartRoutingAttentionCount, getSmartRoutingRun,
  listSmartRoutingAttention, listSmartRoutingRuns, revokeSmartRoutingKey, saveSmartRoutingEnabled,
  saveSmartRoutingRules, smartRoutingErrorMessage, updateSmartRoutingAttention, type SmartRoutingView,
} from './smartRoutingApi'

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, api: vi.fn() }
})

const mockedApi = vi.mocked(api)
const view: SmartRoutingView = {
  enabled: true, revision: 'a'.repeat(64), rules: [], agents: [], keys: [],
  endpoint: '/api/smart-routing/ingest', pendingCount: 0,
}

beforeEach(() => mockedApi.mockReset())

describe('智能路由 API', () => {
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
    await getSmartRoutingRun('run/1')
    expect(mockedApi).toHaveBeenLastCalledWith('GET', `${SMART_ROUTING_PATH}/runs/run%2F1`, undefined, { signal: undefined })
    mockedApi.mockResolvedValue({ pendingCount: 2 })
    await expect(getSmartRoutingAttentionCount()).resolves.toEqual({ pendingCount: 2 })
    expect(mockedApi).toHaveBeenLastCalledWith('GET', `${SMART_ROUTING_PATH}/attention/count`, undefined, { signal: undefined })
  })

  it('错误归一：冲突提示刷新，503 提示暂不可用，5xx 不露实现细节，4xx 用服务端中文原因', () => {
    expect(smartRoutingErrorMessage(new ApiError('x', 409, 'revision_conflict'), '兜底')).toBe('规则已被更新，请刷新后重新保存')
    expect(smartRoutingErrorMessage(new ApiError('x', 503), '兜底')).toBe('智能路由暂时不可用，请稍后重试')
    expect(smartRoutingErrorMessage(new ApiError('stack trace', 500), '兜底')).toBe('兜底')
    expect(smartRoutingErrorMessage(new ApiError('密钥不存在或已被撤销', 404), '兜底')).toBe('密钥不存在或已被撤销')
    expect(smartRoutingErrorMessage(new TypeError('fetch failed'), '兜底')).toBe('兜底')
    expect(smartRoutingErrorMessage(null, '兜底')).toBe('兜底')
  })
})

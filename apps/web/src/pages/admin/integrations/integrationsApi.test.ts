import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '@/lib/api'
import {
  disconnectXiaoluban, getXiaolubanIntegration, integrationErrorMessage, issueXiaolubanMcpKey,
  revokeXiaolubanMcpKey, saveXiaolubanToken, sendXiaolubanTest,
  XIAOLUBAN_INTEGRATIONS_PATH, type XiaolubanIntegrationState,
} from './integrationsApi'

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, api: vi.fn() }
})

const mockedApi = vi.mocked(api)
const state: XiaolubanIntegrationState = {
  connection: { configured: true, savedAt: '2026-12-17T08:00:00Z', lastResult: null },
  keys: [],
  upstreamReady: true,
  recipient: '固定测试收件人',
  testMessage: '固定测试正文',
  mcpUrl: 'http://127.0.0.1:3111/mcp',
  remoteMcp: false,
}

beforeEach(() => mockedApi.mockReset())

describe('外部集成 API', () => {
  it('GET 使用固定根路径，AbortSignal 只作为请求选项而不进入表单', async () => {
    const controller = new AbortController()
    mockedApi.mockResolvedValue(state)
    await expect(getXiaolubanIntegration(controller.signal)).resolves.toBe(state)
    expect(mockedApi).toHaveBeenCalledWith('GET', XIAOLUBAN_INTEGRATIONS_PATH, undefined, { signal: controller.signal })
  })

  it('保存 Token 只提交 token 字段，PUT 与 DELETE 都使用根路径状态契约', async () => {
    mockedApi.mockResolvedValue(state)
    await saveXiaolubanToken('synthetic-token')
    expect(mockedApi).toHaveBeenLastCalledWith('PUT', XIAOLUBAN_INTEGRATIONS_PATH, { token: 'synthetic-token' })
    expect(Object.keys(mockedApi.mock.calls[0][2] as object)).toEqual(['token'])

    await disconnectXiaoluban()
    expect(mockedApi).toHaveBeenLastCalledWith('DELETE', XIAOLUBAN_INTEGRATIONS_PATH)
    expect(mockedApi.mock.calls[1][2]).toBeUndefined()
  })

  it('测试提交人工确认、调用方给出的 request_id 与收件人，不在 API 层擅自换 ID 或重试', async () => {
    mockedApi.mockResolvedValue({ outcome: 'unknown', replayed: false })
    await sendXiaolubanTest('request-fixed-1', 'h00914276')
    expect(mockedApi).toHaveBeenCalledTimes(1)
    expect(mockedApi).toHaveBeenCalledWith('POST', `${XIAOLUBAN_INTEGRATIONS_PATH}/test`, {
      confirm: true,
      request_id: 'request-fixed-1',
      recipient: 'h00914276',
    })
  })

  it('MCP 签发只提交名称；撤销对路径 ID 编码', async () => {
    mockedApi.mockResolvedValue({ key: { id: 'key-1', name: '值班电脑', createdAt: state.connection.savedAt }, token: 'one-time' })
    await issueXiaolubanMcpKey('值班电脑')
    expect(mockedApi).toHaveBeenLastCalledWith('POST', `${XIAOLUBAN_INTEGRATIONS_PATH}/keys`, { name: '值班电脑' })

    mockedApi.mockResolvedValue({ ok: true })
    await revokeXiaolubanMcpKey('key/a ?')
    expect(mockedApi).toHaveBeenLastCalledWith('DELETE', `${XIAOLUBAN_INTEGRATIONS_PATH}/keys/key%2Fa%20%3F`)
  })

  it('断网与 5xx 使用中文兜底，4xx 保留服务端可处理提示', () => {
    expect(integrationErrorMessage(new TypeError('Failed to fetch'), '加载失败')).toBe('加载失败')
    expect(integrationErrorMessage(new ApiError('Internal Server Error', 500), '保存失败')).toBe('保存失败')
    expect(integrationErrorMessage(new ApiError('Token 无效', 400, 'token_invalid'), '保存失败')).toBe('Token 无效')
    expect(integrationErrorMessage({ message: ' ' }, '撤销失败')).toBe('撤销失败')
  })
})

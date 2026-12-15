import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import {
  createPushKey, createPushPreview, deletePushKey, listPushKeys, searchPushRecipients, sendPush, updatePushKey,
} from './pushApi'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

afterEach(() => vi.unstubAllGlobals())

describe('消息推送请求封装（node 环境）', () => {
  it('收件人检索编码 query 并透传 AbortSignal；空关键词不发请求', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ employees: [], truncated: false }))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    await searchPushRecipients('张 三', controller.signal)
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/admin/message-push/recipients?query=%E5%BC%A0%20%E4%B8%89')
    expect(options.signal).toBe(controller.signal)

    fetchMock.mockClear()
    expect(await searchPushRecipients('   ')).toEqual({ employees: [], truncated: false })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('检索结果做防御性归一化（跳过空条目、部门缺省为空串、truncated 布尔化）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      employees: [
        { name: '测试员工甲', employeeNo: '80000001', account: 'synthetic01', department: '测试部门' },
        null,
        { name: '', employeeNo: '', account: '' },
      ],
      truncated: 1,
    })))
    const result = await searchPushRecipients('测')
    expect(result.employees).toEqual([{ name: '测试员工甲', employeeNo: '80000001', account: 'synthetic01', department: '测试部门' }])
    expect(result.truncated).toBe(false) // 只有 true 才算 true
  })

  it('预览只提交 recipient + 受限 doc JSON，并归一 ISO 过期时间与 parts', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      confirmation: 'abcdefghij0123456789abcdefghij01',
      expiresAt: '2026-12-12T08:00:00.000Z',
      recipient: { name: '测试员工甲', employeeNo: '80000001', account: 'synthetic01' },
      text: '通知',
      mode: 'gateway',
      totalChunks: 2,
      parts: ['(1/2)\n通知', '(2/2)\n通知续'],
    }))
    vi.stubGlobal('fetch', fetchMock)
    const document = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '通知' }] }] }
    const result = await createPushPreview({ recipient: 'synthetic01', document })
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/admin/message-push/preview')
    expect(options.method).toBe('POST')
    expect(JSON.parse(options.body as string)).toEqual({ recipient: 'synthetic01', document })
    expect(result.expiresAt).toBe(Date.parse('2026-12-12T08:00:00.000Z'))
    expect(result.parts).toEqual(['(1/2)\n通知', '(2/2)\n通知续'])
    expect(result.mode).toBe('gateway')
    expect(result.totalChunks).toBe(2)
  })

  it('异常形状不保守改写：未知 mode 保留为 unknown、缺失计数保留为 0（由完整性校验禁止发送）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      confirmation: 'c-2', expiresAt: 123, recipient: {}, text: '', mode: 'whatever', totalChunks: 0,
    })))
    const result = await createPushPreview({ recipient: 'a', document: {} })
    expect(result.mode).toBe('unknown')
    expect(result.totalChunks).toBe(0)
    expect(result.parts).toEqual([])
  })

  it('发送只提交一次性 confirmation，并透传 status / code', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      mode: 'gateway', status: 'partial', sentChunks: 1, totalChunks: 3, code: 'send_failed',
    }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await sendPush('c-3')
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/admin/message-push/send')
    expect(JSON.parse(options.body as string)).toEqual({ confirmation: 'c-3' })
    expect(result).toEqual({ mode: 'gateway', status: 'partial', sentChunks: 1, totalChunks: 3, code: 'send_failed' })
  })

  it('未知发送状态不回退成 submitted 成功态', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ mode: 'outbox', status: 'mystery', sentChunks: 1, totalChunks: 1 })))
    const result = await sendPush('c-invalid-status')
    expect(result.status).toBe('unknown')
  })

  it('缺失或无效分片计数保留为非法值交由结果校验拦截', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ mode: 'outbox', status: 'submitted', sentChunks: 'invalid' })))
    const result = await sendPush('c-invalid-counts')
    expect(result.sentChunks).toBe(-1)
    expect(result.totalChunks).toBe(-1)
  })

  it('无效 / 过期凭据的结构化错误抛 ApiError（含 code）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ error: '预览凭据已过期', code: 'confirmation_expired' }, 409)))
    try {
      await sendPush('stale')
      expect.unreachable('应当抛出 ApiError')
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError)
      const apiError = error as ApiError
      expect(apiError.status).toBe(409)
      expect(apiError.message).toBe('预览凭据已过期')
      expect(apiError.code).toBe('confirmation_expired')
    }
  })

  it.each([false, undefined, 'true'])('入口未明确启用（%s）时不开放签发或调整能力', async enabled => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ keys: [], enabled })))
    await expect(listPushKeys()).resolves.toEqual({ keys: [], enabled: false })
  })

  it('密钥增删改查打到约定路径并归一化响应；PATCH 只提交范围契约字段（不含名称）', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ enabled: true, keys: [{ id: 'k1', name: '值班', scope: 'all', recipients: [], createdAt: '2026-12-01T00:00:00Z' }] }))
      .mockResolvedValueOnce(jsonResponse({ key: { id: 'k2', name: '脚本', scope: 'whitelist', recipients: ['synthetic01'], createdAt: '' }, token: 'tok-plain' }))
      .mockResolvedValueOnce(jsonResponse({ key: { id: 'k2', name: '脚本', scope: 'all', recipients: [], createdAt: '' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
    vi.stubGlobal('fetch', fetchMock)

    expect(await listPushKeys()).toEqual({
      enabled: true,
      keys: [{ id: 'k1', name: '值班', scope: 'all', recipients: [], createdAt: '2026-12-01T00:00:00Z' }],
    })

    const issued = await createPushKey({ name: '脚本', scope: 'whitelist', recipients: ['synthetic01'] })
    expect(issued.token).toBe('tok-plain')
    expect(issued.key.scope).toBe('whitelist')

    const updated = await updatePushKey('k2', { scope: 'all', recipients: [], confirmAll: true })
    expect(updated).toMatchObject({ id: 'k2', scope: 'all' })

    await expect(deletePushKey('k2')).resolves.toBeUndefined()

    const calls = fetchMock.mock.calls as Array<[string, RequestInit]>
    expect(calls.map(([url, options]) => `${options.method} ${url}`)).toEqual([
      'GET /api/admin/message-push/keys',
      'POST /api/admin/message-push/keys',
      'PATCH /api/admin/message-push/keys/k2',
      'DELETE /api/admin/message-push/keys/k2',
    ])
    expect(JSON.parse(calls[2][1].body as string)).toEqual({ scope: 'all', recipients: [], confirmAll: true })
  })
})

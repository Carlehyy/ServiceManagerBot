import { afterEach, describe, expect, it, vi } from 'vitest'
import { lookupPushAccounts } from './pushApi'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

afterEach(() => vi.unstubAllGlobals())

describe('员工目录批量解析请求封装（node 环境）', () => {
  it('POST 账号数组并透传 AbortSignal；结果做防御性归一化（丢弃无账号条目与空 unresolved）', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      employees: [
        { name: '测试员工甲', employeeNo: '80000001', account: 't00990001', department: '测试部门' },
        { name: '无账号', employeeNo: '80000002', account: '', department: '' },
        null,
      ],
      unresolved: ['t00100001', '', 7],
    }))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    const result = await lookupPushAccounts(['t00990001', 't00100001'], controller.signal)
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/admin/message-push/directory/lookup')
    expect(options.method).toBe('POST')
    expect(JSON.parse(options.body as string)).toEqual({ accounts: ['t00990001', 't00100001'] })
    expect(options.signal).toBe(controller.signal)
    expect(result).toEqual({
      employees: [{ name: '测试员工甲', employeeNo: '80000001', account: 't00990001', department: '测试部门' }],
      unresolved: ['t00100001'],
    })
  })

  it('目录不可用：抛出带状态码与错误码的 ApiError，由调用方回落为只显示工号', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ error: '员工目录暂不可用', code: 'directory_unavailable' }, 503)))
    await expect(lookupPushAccounts(['t00990001'])).rejects.toMatchObject({ status: 503, code: 'directory_unavailable' })
  })
})

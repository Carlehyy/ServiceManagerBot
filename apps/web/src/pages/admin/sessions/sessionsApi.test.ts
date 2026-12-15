import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchSessionDetail, fetchSessions } from './sessionsApi'

const emptyList = { ok: true, total: 0, page: 1, pageSize: 20, items: [], diagnostics: null }

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

afterEach(() => vi.unstubAllGlobals())

describe('会话请求封装（node 环境）', () => {
  it('传递异常筛选、去空白工号和 AbortSignal', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(emptyList))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    await fetchSessions({ page: 2, pageSize: 20, kind: 'dm', person: '  h00900001  ', abnormal: true }, controller.signal)
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit]
    const query = new URL(url, 'http://localhost').searchParams
    expect(query.get('page')).toBe('2')
    expect(query.get('kind')).toBe('dm')
    expect(query.get('person')).toBe('h00900001')
    expect(query.get('abnormal')).toBe('1')
    expect(options.signal).toBe(controller.signal)
  })

  it('空工号和非异常状态不制造多余查询参数', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(emptyList))
    vi.stubGlobal('fetch', fetchMock)
    await fetchSessions({ page: 1, pageSize: 20, person: '   ', abnormal: false })
    const [url] = fetchMock.mock.calls[0] as [string]
    const query = new URL(url, 'http://localhost').searchParams
    expect(query.has('person')).toBe(false)
    expect(query.has('abnormal')).toBe(false)
  })

  it('兼容旧 sessions 字段及新增字段缺省值', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      ...emptyList,
      items: undefined,
      sessions: [{ key: 'dm_h00900001', kind: 'dm', person: 'h00900001' }],
    })))
    const result = await fetchSessions({ page: 1, pageSize: 20 })
    expect(result.items).toHaveLength(1)
    expect(result.items[0]?.key).toBe('dm_h00900001')
    expect(result.items[0]?.lastError).toBe('')
    expect(result.items[0]?.executionStatus).toBeUndefined()
    expect(result.items[0]?.executionError).toBe('')
    expect(result.items[0]?.executionAt).toBe(0)
    expect(result.degraded).toBe(false)
    expect(result.degradedSources).toEqual([])
  })

  it('详情请求编码会话键并透传 AbortSignal', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true, session: null, messages: [], turns: [] }))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    await fetchSessionDetail('dm_user 1', controller.signal)
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('key=dm_user%201')
    expect(options.signal).toBe(controller.signal)
  })
})

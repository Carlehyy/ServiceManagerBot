import { afterEach, expect, it, vi } from 'vitest'
import { noteRequest, noteTrace } from './noteRequest'
import { catalogErrorMessage, readCatalogPage } from './catalogRead'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function stubRequests(get: (url: string, options: RequestInit) => unknown) {
  vi.stubGlobal('fetch', (url: string, options: RequestInit) =>
    url === '/api/notes/diagnostics' ? Promise.resolve(new Response(null, { status: 204 })) : get(url, options),
  )
}

const params = new URLSearchParams({ archived: 'true', kind: 'board', q: '回访', offset: '30' })
const page = { notes: [], more: false }

it.each(['network', 502, 503, 504])('目录读取遇到 %s 自动恢复，保留筛选和页码', async (failure) => {
  vi.useFakeTimers()
  const get = vi.fn()
  if (typeof failure === 'string') get.mockRejectedValueOnce(new TypeError('Failed to fetch'))
  else get.mockResolvedValueOnce(new Response('upstream unavailable', { status: failure }))
  get.mockResolvedValueOnce(Response.json(page))
  stubRequests(get)
  const signal = new AbortController().signal
  const result = expect(readCatalogPage(params, signal)).resolves.toEqual(page)
  await Promise.all([result, vi.runAllTimersAsync()])
  expect(get).toHaveBeenCalledTimes(2)
  for (const [url, options] of get.mock.calls) {
    expect(url).toBe('/api/notes?' + params)
    expect(options).toMatchObject({ method: 'GET', signal })
  }
})

it('连续失败只补发一次，保留最后一次错误以便人工重试', async () => {
  vi.useFakeTimers()
  const get = vi
    .fn()
    .mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(new Response('', { status: 503 }))
  stubRequests(get)
  const result = expect(readCatalogPage(params, new AbortController().signal)).rejects.toMatchObject({ status: 503 })
  await Promise.all([result, vi.runAllTimersAsync()])
  expect(get).toHaveBeenCalledTimes(2)
})

it.each([400, 401, 403, 429, 500])('HTTP %i 不自动重复请求', async (status) => {
  const get = vi.fn().mockResolvedValueOnce(new Response('', { status }))
  stubRequests(get)
  vi.stubGlobal('window', { dispatchEvent: vi.fn() })
  await expect(readCatalogPage(params, new AbortController().signal)).rejects.toMatchObject({ status })
  expect(get).toHaveBeenCalledTimes(1)
  if (status === 401) expect(window.dispatchEvent).toHaveBeenCalledOnce()
})

it('切换筛选时取消即将重试的旧请求', async () => {
  vi.useFakeTimers()
  const get = vi.fn().mockRejectedValue(new TypeError('network'))
  stubRequests(get)
  const controller = new AbortController()
  const result = expect(readCatalogPage(params, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await vi.advanceTimersByTimeAsync(50)
  controller.abort()
  await Promise.all([result, vi.runAllTimersAsync()])
  expect(get).toHaveBeenCalledTimes(1)
})

it('错误页内容不会冒充目录或泄露给用户', async () => {
  const get = vi
    .fn()
    .mockResolvedValueOnce(new Response('<html>private-upstream</html>'))
    .mockResolvedValueOnce(new Response('{"error":"private-path"}', { status: 500 }))
  stubRequests(get)
  const read = () => readCatalogPage(params, new AbortController().signal).catch(catalogErrorMessage)
  expect(await read()).toBe('未能加载笔记，请稍后重试')
  expect(await read()).toBe('未能加载笔记（HTTP 500）')
  expect(get).toHaveBeenCalledTimes(2)
})

it('首次失败、重试结果和提示共用编号，上报失败不影响目录，取消和正常读取不记录', async () => {
  vi.useFakeTimers()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const get = vi
    .fn()
    .mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(new Response('private-error', { status: 502 }))
    .mockResolvedValueOnce(Response.json(page))
    .mockRejectedValueOnce(new TypeError('private-network'))
    .mockResolvedValueOnce(new Response('private', { status: 503 }))
    .mockRejectedValueOnce(new TypeError())
  const reports: string[] = []
  vi.stubGlobal('fetch', (url: string, options: RequestInit) => {
    if (url !== '/api/notes/diagnostics') return get(url, options)
    reports.push(String(options.body))
    return Promise.reject(new Error('offline'))
  })
  const controller = new AbortController()
  const read = () => readCatalogPage(params, controller.signal).catch(noteTrace)
  expect(await read()).toEqual(page)
  expect(warn).not.toHaveBeenCalled()
  const recovered = read()
  await vi.runAllTimersAsync()
  expect(await recovered).toEqual(page)
  const failed = read()
  await vi.runAllTimersAsync()
  const cancelled = read()
  await vi.advanceTimersByTimeAsync(20)
  controller.abort()
  await cancelled
  expect(reports).toHaveLength(2)
  const [a, b] = reports.map((line) => JSON.parse(line))
  expect(a).toMatchObject({ operation: 'archive', attempts: [{ result: 'http', status: 502 }, { result: 'ok' }] })
  expect(b.attempts).toMatchObject([{ result: 'network' }, { result: 'http', status: 503 }])
  expect(a.trace).not.toBe(b.trace)
  expect(get.mock.calls.slice(1, 5).map(([, o]) => o.headers['x-client-trace'])).toEqual([
    a.trace + '.1',
    a.trace + '.2',
    b.trace + '.1',
    b.trace + '.2',
  ])
  expect(await failed).toBe(b.trace)
  expect(warn).toHaveBeenCalledTimes(2)
  expect(JSON.stringify([reports, warn.mock.calls])).not.toMatch(/private|回访|%E5|api\/notes/)
})

it.each([
  ['save', 'PUT'],
  ['metadata', 'PATCH'],
  ['delete', 'DELETE'],
] as const)('诊断不会重放 %s 或记录写入内容', async (operation, method) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response('private-response', { status: 503 }))
    .mockRejectedValueOnce(new TypeError())
  vi.stubGlobal('fetch', request)
  await expect(noteRequest(operation, '/api/notes/private-id', { title: 'private-title' })).rejects.toMatchObject({
    status: 503,
  })
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[0][1].method).toBe(method)
  const [url, options] = request.mock.calls[1]
  expect(url).toBe('/api/notes/diagnostics')
  expect(JSON.parse(options.body)).toMatchObject({ operation, attempts: [{ result: 'http', status: 503 }] })
  expect(JSON.stringify([warn.mock.calls, options])).not.toContain('private-')
})

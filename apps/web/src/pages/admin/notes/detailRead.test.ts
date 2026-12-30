import { afterEach, expect, it, vi } from 'vitest'
import { noteRequest, noteTrace } from './noteRequest'

const path = '/api/notes/synthetic-detail'
const note = { id: 'synthetic-detail', title: '合成笔记', content: {} }

function stubRequests(get: (url: string, options: RequestInit) => Promise<Response>) {
  const reports: string[] = []
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('fetch', (url: string, options: RequestInit) => {
    if (url !== '/api/notes/diagnostics') return get(url, options)
    reports.push(String(options.body))
    return Promise.resolve(new Response(null, { status: 204 }))
  })
  return reports
}

function stalledResponse(_url: string, { signal }: RequestInit) {
  // Headers arrive, but the stream never finishes unless the browser cancels it.
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{'))
      signal?.addEventListener('abort', () => controller.error(new DOMException('Body cancelled', 'AbortError')), { once: true })
    },
  })
  return Promise.resolve(new Response(body))
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('未读完的详情响应在 8 秒时终止，并生成可用于重试的排查编号', async () => {
  vi.useFakeTimers()
  const parent = new AbortController()
  const get = vi.fn(stalledResponse)
  const reports = stubRequests(get)
  let failure: unknown
  const read = noteRequest('detail', path, undefined, parent.signal).catch(error => { failure = error })
  await vi.advanceTimersByTimeAsync(8_000)
  try {
    expect(failure).toMatchObject({ status: 408, message: '打开笔记超时，请重试' })
    expect(get.mock.calls[0]?.[1].signal?.aborted).toBe(true)
    expect(parent.signal.aborted).toBe(false)
    expect(reports).toHaveLength(1)
    expect(JSON.parse(reports[0]!)).toMatchObject({ operation: 'detail', trace: noteTrace(failure), attempts: [{ result: 'timeout' }] })
    expect(noteTrace(failure)).toMatch(/^[0-9a-f]{16}$/)
    expect(get).toHaveBeenCalledOnce()
  } finally {
    parent.abort()
    await read
  }
})

it('笔记详情遇到短暂的服务不可用自动重读一次', async () => {
  vi.useFakeTimers()
  const get = vi.fn<typeof stalledResponse>()
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(Response.json(note))
  const reports = stubRequests(get)
  const read = expect(noteRequest('detail', path, undefined, new AbortController().signal)).resolves.toEqual(note)
  await Promise.all([read, vi.runAllTimersAsync()])
  expect(get.mock.calls.map(([url, options]) => [url, options.method])).toEqual([[path, 'GET'], [path, 'GET']])
  expect(JSON.parse(reports[0]!)).toMatchObject({ attempts: [{ result: 'http', status: 503 }, { result: 'ok' }] })
})

it('离开详情时取消当前读取，权限错误与取消都不自动重读', async () => {
  vi.useFakeTimers()
  const parent = new AbortController()
  const get = vi.fn(stalledResponse)
    .mockResolvedValueOnce(new Response('', { status: 403 }))
  const reports = stubRequests(get)
  await expect(noteRequest('detail', path, undefined, parent.signal)).rejects.toMatchObject({ status: 403 })
  const read = expect(noteRequest('detail', path, undefined, parent.signal)).rejects.toMatchObject({ name: 'AbortError' })
  parent.abort()
  await Promise.all([read, vi.runAllTimersAsync()])
  expect(get).toHaveBeenCalledTimes(2)
  expect(reports).toHaveLength(1)
  expect(JSON.parse(reports[0]!)).toMatchObject({ attempts: [{ result: 'http', status: 403 }] })
})

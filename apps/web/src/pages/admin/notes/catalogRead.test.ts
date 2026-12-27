import { afterEach, expect, it, vi } from 'vitest'
import { catalogErrorMessage, readCatalogPage } from './catalogRead'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const params = new URLSearchParams({ archived: 'true', kind: 'board', q: '回访', offset: '30' })
const page = { notes: [], more: false }

it.each(['network', 502, 503, 504])('目录读取遇到 %s 自动恢复，保留筛选和页码', async (failure) => {
  vi.useFakeTimers()
  const get = vi.fn()
  if (typeof failure === 'string') get.mockRejectedValueOnce(new TypeError('Failed to fetch'))
  else get.mockResolvedValueOnce(new Response('upstream unavailable', { status: failure }))
  get.mockResolvedValueOnce(Response.json(page))
  vi.stubGlobal('fetch', get)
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
  vi.stubGlobal('fetch', get)
  const result = expect(readCatalogPage(params, new AbortController().signal)).rejects.toMatchObject({ status: 503 })
  await Promise.all([result, vi.runAllTimersAsync()])
  expect(get).toHaveBeenCalledTimes(2)
})

it.each([400, 401, 403, 429, 500])('HTTP %i 不自动重复请求', async (status) => {
  const get = vi.fn().mockResolvedValueOnce(new Response('', { status }))
  vi.stubGlobal('fetch', get)
  vi.stubGlobal('window', { dispatchEvent: vi.fn() })
  await expect(readCatalogPage(params, new AbortController().signal)).rejects.toMatchObject({ status })
  expect(get).toHaveBeenCalledTimes(1)
  if (status === 401) expect(window.dispatchEvent).toHaveBeenCalledOnce()
})

it('切换筛选时取消即将重试的旧请求', async () => {
  vi.useFakeTimers()
  const get = vi.fn().mockRejectedValue(new TypeError('network'))
  vi.stubGlobal('fetch', get)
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
  vi.stubGlobal('fetch', get)
  const read = () => readCatalogPage(params, new AbortController().signal).catch(catalogErrorMessage)
  expect(await read()).toBe('未能加载笔记，请稍后重试')
  expect(await read()).toBe('未能加载笔记（HTTP 500）')
  expect(get).toHaveBeenCalledTimes(2)
})

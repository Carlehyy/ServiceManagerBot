import { afterEach, expect, it, vi } from 'vitest'
import { readHistory } from './historyRequest'

const data = { today: '2026-12-27', days: [{ id: 'a', date: '2026-12-27', samples: 8, online: 7 }] }
const request = () => readHistory('hosts', new AbortController().signal)

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('不支持组合信号时仍能请求电脑历史，临时错误只重试一次', async () => {
  vi.stubGlobal('AbortSignal', {})
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(Response.json(data))
  vi.stubGlobal('fetch', fetch)
  vi.useFakeTimers()
  const result = request()
  await vi.advanceTimersByTimeAsync(2000)
  expect(await result).toMatchObject({ data })
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('两次临时失败允许沿用原范围的统计，拒绝访问或响应异常则清除', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn().mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(Response.json({ days: [] }))
  vi.stubGlobal('fetch', fetch)
  const result = request()
  await vi.advanceTimersByTimeAsync(2000)
  expect(await result).toMatchObject({ transient: true })
  expect(await request()).toMatchObject({ transient: false, error: '无权查看历史统计' })
  expect(await request()).toMatchObject({ transient: false })
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('超时中止请求，退出页面后不再重试', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const fetch = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason))
  }))
  vi.stubGlobal('fetch', fetch)
  const result = readHistory('hosts', controller.signal)
  await vi.advanceTimersByTimeAsync(15000)
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
  controller.abort()
  await vi.runAllTimersAsync()
  expect(await result).toBeUndefined()
  expect(fetch).toHaveBeenCalledTimes(1)
})

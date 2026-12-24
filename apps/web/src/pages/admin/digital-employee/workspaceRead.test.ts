import { afterEach, expect, it, vi } from 'vitest'
import { pollDirectory, workspaceRead } from './workspaceRead'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

it('网关瞬断后只重试一次，不把代理返回的 HTML 当作文件', async () => {
  vi.useFakeTimers()
  const get = vi.fn().mockResolvedValueOnce(new Response('<html>', { status: 502 })).mockResolvedValueOnce(new Response('ok'))
  vi.stubGlobal('fetch', get)
  const result = workspaceRead('/files')
  await vi.runAllTimersAsync()
  expect(await (await result).text()).toBe('ok')
  expect(get).toHaveBeenCalledTimes(2)
  get.mockRejectedValue(new TypeError('network'))
  const failed = expect(workspaceRead('/files')).rejects.toThrow(/连接/)
  await vi.runAllTimersAsync()
  await failed
  expect(get).toHaveBeenCalledTimes(4)
})

it('拒绝访问和切换目录引发的取消都不重复请求', async () => {
  const controller = new AbortController()
  const get = vi.fn().mockResolvedValueOnce(new Response('{"error":"不可访问"}', { status: 403 }))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
  vi.stubGlobal('fetch', get)
  await expect(workspaceRead('/files')).rejects.toThrow('不可访问')
  const pending = workspaceRead('/files', controller.signal)
  await Promise.resolve()
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(get).toHaveBeenCalledTimes(2)
})

it('慢目录不会被下一次刷新抢占，切换路径后取消请求并停止刷新', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('document', { hidden: false })
  const failed = vi.fn()
  let end!: () => void
  const read = vi.fn((_signal: AbortSignal) => new Promise<void>(resolve => { end = resolve }))
  const cancel = pollDirectory(read, failed)
  await vi.advanceTimersByTimeAsync(32000)
  expect(read).toHaveBeenCalledTimes(1)
  end()
  await vi.advanceTimersByTimeAsync(15000)
  expect(read).toHaveBeenCalledTimes(2)
  cancel()
  expect(read.mock.calls[1][0].aborted).toBe(true)
  end()
  await vi.advanceTimersByTimeAsync(30000)
  expect(read).toHaveBeenCalledTimes(2)
  expect(failed).not.toHaveBeenCalled()
})

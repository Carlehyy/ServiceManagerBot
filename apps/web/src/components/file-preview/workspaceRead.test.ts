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

it('升级切换时保持预览，恢复后自动打开；关闭弹窗即取消等待', async () => {
  vi.useFakeTimers()
  const waiting = () => Response.json({code:'daemon_updating'}, {status:423})
  const get = vi.fn().mockResolvedValueOnce(waiting()).mockResolvedValueOnce(waiting()).mockResolvedValueOnce(new Response('doc'))
  vi.stubGlobal('fetch', get)
  const stage = vi.fn()
  const result = workspaceRead('/files?preview=1', undefined, stage)
  await vi.runAllTimersAsync()
  expect(await (await result).text()).toBe('doc')
  expect(stage).toHaveBeenCalledWith(expect.stringContaining('自动'))
  const controller = new AbortController()
  get.mockResolvedValueOnce(waiting())
  const cancelled = expect(workspaceRead('/files',controller.signal)).rejects.toMatchObject({name:'AbortError'})
  await vi.advanceTimersByTimeAsync(500)
  controller.abort()
  await cancelled
  expect(get).toHaveBeenCalledTimes(4)
})

it('升级等待有上限，非升级锁定不会重试', async () => {
  vi.useFakeTimers()
  const get = vi.fn(async () => Response.json({code:'daemon_updating'}, {status:423}))
  vi.stubGlobal('fetch',get)
  const failed = expect(workspaceRead('/files')).rejects.toThrow('升级尚未完成')
  await vi.runAllTimersAsync()
  await failed
  expect(get).toHaveBeenCalledTimes(91)
  get.mockResolvedValueOnce(Response.json({error:'文件已锁定'}, {status:423}))
  await expect(workspaceRead('/files')).rejects.toThrow('文件已锁定')
  expect(get).toHaveBeenCalledTimes(92)
})

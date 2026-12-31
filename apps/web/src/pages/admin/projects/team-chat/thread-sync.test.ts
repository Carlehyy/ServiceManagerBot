import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import { installPageDeparture } from '@/lib/page-departure'
import { loadThread, watchReceipts } from './thread-sync'

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const fire = (event: string) => window.dispatchEvent(new Event(event))
let focused = true
let cleanup: () => void
let uninstall: () => void

beforeEach(() => {
  vi.useFakeTimers()
  focused = true
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, hasFocus: () => focused }))
  uninstall = installPageDeparture()
})

afterEach(() => {
  cleanup?.()
  uninstall()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('两个窗口同时可见时，失焦窗口不回写，重新聚焦后重新计算停留时间', async () => {
  const read = vi.fn().mockResolvedValue(false)
  const watch = watchReceipts(read)
  cleanup = watch.stop
  watch.schedule()
  await tick(250)
  focused = false
  fire('blur')
  watch.schedule()
  await tick(2500)
  expect(read).not.toHaveBeenCalled()
  focused = true
  fire('focus')
  await tick(299)
  expect(read).not.toHaveBeenCalled()
  await tick(1)
  expect(read).toHaveBeenCalledOnce()
})

it('慢回执仍在途中时新消息等它完成，再检查当前消息，不重复提交', async () => {
  let done!: () => void
  const read = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { done = resolve }))
  const watch = watchReceipts(read)
  cleanup = watch.stop
  watch.schedule()
  await tick(300)
  watch.schedule()
  watch.schedule()
  await tick(4000)
  expect(read).toHaveBeenCalledOnce()
  done()
  await tick(300)
  expect(read).toHaveBeenCalledTimes(2)
  await tick(10000)
  expect(read).toHaveBeenCalledTimes(2)
})

it('回执失败后遇到锁屏或离开，不继续计时，返回前台重新检查可见消息', async () => {
  const read = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(false)
  const watch = watchReceipts(read)
  cleanup = watch.stop
  watch.schedule()
  await tick(310)
  Object.assign(document, { hidden: true })
  document.dispatchEvent(new Event('visibilitychange'))
  fire('online')
  await tick(8000)
  expect(read).toHaveBeenCalledOnce()
  fire('pagehide')
  Object.assign(document, { hidden: false })
  fire('focus')
  await tick(8000)
  expect(read).toHaveBeenCalledOnce()
  fire('pageshow')
  await tick(300)
  expect(read).toHaveBeenCalledTimes(2)
})

it('丢失增量响应时无需新消息，退避补取，成功后不再请求', async () => {
  const read = vi.fn().mockRejectedValueOnce(new TypeError('offline'))
    .mockRejectedValueOnce(new ApiError('unavailable', 503)).mockResolvedValue(undefined)
  const failed = vi.fn()
  cleanup = loadThread(read, failed)
  await tick(1999)
  expect(read).toHaveBeenCalledOnce()
  await tick(4000)
  expect(read).toHaveBeenCalledTimes(2)
  await tick(1)
  fire('online')
  fire('focus')
  await tick(60000)
  expect(read).toHaveBeenCalledTimes(3)
  expect(failed).toHaveBeenCalledTimes(2)
})

it('重连立即补取，切后台或换人中止旧请求，迟到失败不再重试', async () => {
  const reject: ((err: Error) => void)[] = []
  const read = vi.fn((_signal: AbortSignal) => new Promise<void>((_, fail) => reject.push(fail)))
  const failed = vi.fn()
  cleanup = loadThread(read, failed)
  reject[0](new TypeError('lost'))
  await tick()
  fire('online')
  fire('focus')
  expect(read).toHaveBeenCalledTimes(2)
  Object.assign(document, { hidden: true })
  document.dispatchEvent(new Event('visibilitychange'))
  expect(read.mock.calls[1][0].aborted).toBe(true)
  await tick(20000)
  expect(read).toHaveBeenCalledTimes(2)
  Object.assign(document, { hidden: false })
  document.dispatchEvent(new Event('visibilitychange'))
  expect(read).toHaveBeenCalledTimes(3)
  reject[1](new Error('late'))
  cleanup()
  reject[2](new Error('cancelled'))
  fire('online')
  await tick(60000)
  expect(failed).toHaveBeenCalledOnce()
  expect(read).toHaveBeenCalledTimes(3)
})

it.each([401, 403, 404, 422, 429])('消息请求返回 %i 时不自动重放', async status => {
  const read = vi.fn().mockRejectedValue(new ApiError('rejected', status))
  const failed = vi.fn()
  cleanup = loadThread(read, failed)
  await tick()
  fire('focus')
  fire('online')
  await tick(60000)
  expect(read).toHaveBeenCalledOnce()
  expect(failed).toHaveBeenCalledOnce()
})

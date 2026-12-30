import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import { useLiveQuery } from './LiveList'

const update = vi.fn()
let leave: (() => void) | undefined
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useEffect: (setup: () => () => void) => { leave = setup() },
  useState: (value: unknown) => [value, update],
}))

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('document', { hidden: false })
})
afterEach(() => {
  leave?.()
  update.mockClear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('后台刷新遇到断网、网关重启时保留列表，恢复后继续轮询，重试次数重新计算', async () => {
  const read = vi.fn().mockResolvedValueOnce('原列表')
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockRejectedValueOnce(new ApiError('unavailable', 503))
    .mockResolvedValueOnce('恢复')
    .mockRejectedValueOnce(new ApiError('gateway', 502))
    .mockResolvedValue('更新')
  useLiveQuery(read, '待决策', 0)
  await vi.advanceTimersByTimeAsync(0)
  expect(update).toHaveBeenCalledWith({ key: '待决策', data: '原列表' })
  update.mockClear()
  await vi.advanceTimersByTimeAsync(8000)
  expect(read).toHaveBeenCalledTimes(2)
  expect(update).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(7000)
  expect(update).toHaveBeenCalledWith({ key: '待决策', data: '恢复' })
  await vi.advanceTimersByTimeAsync(10000)
  expect(update).toHaveBeenCalledWith({ key: '待决策', data: '更新' })
  expect(update).not.toHaveBeenCalledWith(undefined)
})

it('持续不可用最多重试两次，清空旧数据并保留手动重试的错误提示', async () => {
  const read = vi.fn().mockResolvedValueOnce('旧数据').mockRejectedValue(new ApiError('unavailable', 503))
  useLiveQuery(read, 1, 0)
  await vi.advanceTimersByTimeAsync(60000)
  expect(read).toHaveBeenCalledTimes(4)
  expect(update).toHaveBeenCalledWith(undefined)
  expect(update).toHaveBeenCalledWith('事件中枢暂时不可用，请稍后重试')
})

it.each([401, 403, 404, 429])('收到 %i 时立刻丢弃旧记录，不自动重发', async status => {
  const read = vi.fn().mockResolvedValueOnce('旧数据').mockRejectedValue(new ApiError('不可用', status))
  useLiveQuery(read, 1, 0)
  await vi.advanceTimersByTimeAsync(30000)
  expect(read).toHaveBeenCalledTimes(2)
  expect(update).toHaveBeenCalledWith(undefined)
  expect(update).toHaveBeenCalledWith('不可用')
})

it('初次读取失败可手动重试，隐藏时暂停，离开后不再请求', async () => {
  const read = vi.fn().mockRejectedValue(new TypeError('offline'))
  useLiveQuery(read, 1, 0)
  await vi.advanceTimersByTimeAsync(0)
  expect(update).toHaveBeenCalledWith('暂时无法读取，请稍后重试')
  vi.stubGlobal('document', { hidden: true })
  await vi.advanceTimersByTimeAsync(10000)
  expect(read).toHaveBeenCalledTimes(1)
  vi.stubGlobal('document', { hidden: false })
  await vi.advanceTimersByTimeAsync(8000)
  expect(read).toHaveBeenCalledTimes(2)
  leave?.()
  await vi.advanceTimersByTimeAsync(30000)
  expect(read).toHaveBeenCalledTimes(2)
})

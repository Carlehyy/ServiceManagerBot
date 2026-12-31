import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api, ApiError } from './api'
import { installPageDeparture } from './page-departure'
import { chatRequest, useChatInbox } from './team-chat'

const unread = vi.fn()
const failed = vi.fn()
const result = vi.fn()
let cleanup: (() => void) | undefined
let uninstall: () => void
vi.mock('./api', async original => ({ ...await original<typeof import('./api')>(), api: vi.fn() }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useCallback: (fn: unknown) => fn,
  useState: (initial: unknown) => [initial, initial === undefined ? result : failed],
  useEffect: (start: () => () => void) => { cleanup = start() },
}))

const request = vi.mocked(api)
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
function visibility(hidden: boolean) {
  Object.assign(document, { hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}
function fire(name: string) { window.dispatchEvent(new Event(name)) }

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }))
  uninstall = installPageDeparture()
  request.mockResolvedValue({ unread: 3, recent: [] })
})
afterEach(() => {
  cleanup?.()
  uninstall()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  vi.useRealTimers()
})

it.each([true, false])('跳转离开时不再请求，历史恢复只刷新一次，先收到 pagehide=%s', async hideFirst => {
  useChatInbox('self', unread, true)
  await tick()
  if (hideFirst) fire('pagehide')
  visibility(true)
  if (!hideFirst) fire('pagehide')
  fire('focus')
  fire('online')
  await tick(60000)
  expect(request).toHaveBeenCalledTimes(1)
  if (hideFirst) fire('pageshow')
  visibility(false)
  if (!hideFirst) fire('pageshow')
  fire('focus')
  await tick()
  expect(request).toHaveBeenCalledTimes(2)
  await tick(2000)
  expect(request).toHaveBeenCalledTimes(3)
})

it('后台标签仅保留低频在线心跳，重新可见时立即取当前会话，迟到结果不覆盖前台', async () => {
  Object.assign(document, { hidden: true })
  let resolve!: (value: unknown) => void
  request.mockReturnValueOnce(new Promise(done => { resolve = done }))
  useChatInbox('self', unread, true, 'peer')
  fire('focus')
  await tick(24999)
  expect(request).not.toHaveBeenCalled()
  await tick(1)
  expect(request.mock.calls[0]?.[2]).toEqual({ viewer: 'self', details: false })
  const signal = request.mock.calls[0]?.[3]?.signal
  visibility(false)
  fire('focus')
  await tick()
  expect(signal?.aborted).toBe(true)
  expect(request.mock.calls[1]?.[2]).toEqual({ viewer: 'self', details: true, peer: 'peer' })
  resolve({ unread: 99 })
  await tick()
  expect(unread.mock.calls).toEqual([[3]])
  expect(result).toHaveBeenCalledOnce()
  await tick(2000)
  expect(request).toHaveBeenCalledTimes(3)
})

it('页面离开会中断未完成的请求，旧失败不会覆盖恢复后的成功或启动额外计时器', async () => {
  let reject!: (error: unknown) => void
  request.mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
  useChatInbox('self', unread)
  const signal = request.mock.calls[0]?.[3]?.signal
  fire('pagehide')
  expect(signal?.aborted).toBe(true)
  fire('pageshow')
  await tick()
  reject(new TypeError('cancelled'))
  await tick(9999)
  expect(failed).not.toHaveBeenCalledWith(true)
  expect(request).toHaveBeenCalledTimes(2)
  await tick(1)
  expect(request).toHaveBeenCalledTimes(3)
})

it('会话切换时取消旧联系人请求，彻底移除旧页面的监听', async () => {
  let resolve!: (value: unknown) => void
  request.mockReturnValueOnce(new Promise(done => { resolve = done }))
  useChatInbox('self', unread, true, 'previous')
  cleanup?.()
  useChatInbox('self', unread, true, 'next')
  resolve({ unread: 10, recent: [] })
  await tick()
  expect(result.mock.calls).toEqual([[{ peer: 'next', inbox: { unread: 3, recent: [] } }]])
  cleanup?.()
  visibility(true)
  visibility(false)
  fire('pageshow')
  fire('focus')
  fire('online')
  await tick(60000)
  expect(request).toHaveBeenCalledTimes(2)
})

it('前台真实故障保留失败提示，网络恢复时立即重试，保留最后一次正确未读数', async () => {
  request.mockResolvedValueOnce({ unread: 5 }).mockRejectedValueOnce(new ApiError('unavailable', 503))
  useChatInbox('self', unread)
  await tick(10000)
  expect(failed).toHaveBeenLastCalledWith(true)
  expect(unread.mock.calls).toEqual([[5]])
  fire('online')
  await tick()
  expect(unread.mock.calls).toEqual([[5], [3]])
  expect(failed).toHaveBeenLastCalledWith(false)
})

it('账号变化时清空旧会话并停止轮询', async () => {
  const cleared = vi.fn()
  window.addEventListener('smbot:unauthorized', cleared)
  request.mockRejectedValueOnce(new ApiError('account changed', 403))
  useChatInbox('self', unread, true)
  await tick(30000)
  fire('focus')
  fire('pagehide')
  fire('pageshow')
  expect(cleared).toHaveBeenCalledOnce()
  expect(result).toHaveBeenCalledWith(undefined)
  expect(unread).toHaveBeenCalledWith(0)
  expect(request).toHaveBeenCalledOnce()
})

it('慢跳转在轮询即将到期时开始，页面仍可见也不再请求，进入历史缓存后不会自行恢复', async () => {
  useChatInbox('self', unread, true)
  await tick(1900)
  fire('beforeunload')
  await tick(4000)
  expect(request).toHaveBeenCalledOnce()
  fire('pagehide')
  await tick(60000)
  expect(request).toHaveBeenCalledOnce()
  fire('pageshow')
  await tick()
  expect(request).toHaveBeenCalledTimes(2)
})

it('取消离开后第一次交互恢复会话，后续操作不引入额外轮询', async () => {
  useChatInbox('self', unread, true)
  await tick(500)
  fire('beforeunload')
  await tick(250)
  fire('pointerdown')
  fire('keydown')
  await tick(50)
  expect(request).toHaveBeenCalledTimes(2)
  await tick(1999)
  expect(request).toHaveBeenCalledTimes(3)
})

it('离开未完成且浏览器没有触发 pageshow 时，仍会恢复同步', async () => {
  useChatInbox('self', unread)
  await tick()
  fire('beforeunload')
  await tick(15500)
  expect(request).toHaveBeenCalledTimes(2)
})

it('慢跳转中延迟加载完成的团队沟通页不能启动首个请求', async () => {
  useChatInbox('self', unread)
  await tick()
  fire('beforeunload')
  cleanup?.()
  fire('pageshow') // The original document's initial load can finish during navigation.
  useChatInbox('self', unread, true)
  await tick(2500)
  expect(request).toHaveBeenCalledOnce()
  fire('pagehide')
  fire('pageshow')
  await tick()
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1]?.[2]).toMatchObject({ details: true })
})

it.each(['search', 'directory', 'find', 'messages'])('离开后到期的 %s 只在返回后查询，过期查询不重放', async action => {
  fire('beforeunload')
  const stale = new AbortController()
  const first = chatRequest(action, 'self', { q: 'old' }, stale.signal)
  stale.abort()
  const latest = chatRequest(action, 'self', { q: 'new' }, new AbortController().signal)
  await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  fire('pagehide')
  await tick(60000)
  expect(request).not.toHaveBeenCalled()
  fire('pageshow')
  await latest
  expect(request).toHaveBeenCalledOnce()
  expect(request.mock.calls[0]?.[2]).toMatchObject({ q: 'new' })
})

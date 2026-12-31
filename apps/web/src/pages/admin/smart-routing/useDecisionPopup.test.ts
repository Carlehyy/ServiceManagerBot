import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useDecisionPopup, usePopupReceipt } from './useDecisionPopup'

const cleanups: (() => void)[] = []
function effect(start: () => (() => void) | undefined) {
  const stop = start()
  if (stop) cleanups.push(stop)
}
const { request, free } = vi.hoisted(() => ({ request: vi.fn(), free: vi.fn() }))
vi.mock('@/lib/api', () => ({ api: request }))
vi.mock('./useNoticeActivity', () => ({ freeToInterrupt: free }))
vi.mock('./smartRoutingApi', () => ({ SMART_ROUTING_PATH: '/routing' }))
vi.mock('react', () => ({
  useEffect: effect,
  useLayoutEffect: effect,
  useRef: (current: unknown) => ({ current }),
}))

const lease = { memberId: 1, revision: 2, id: 'a', lease: 'reservation', surface: 'mobile', deadline: 99999 }
function offer() {
  return {
    batch: {
      memberId: 1, preference: { autoOpen: true, revision: 2 }, popup: 'a', version: 'v', asOf: 50,
      queue: [{ id: 'a', generation: null, decision: true, opened: false, urgent: true, title: 'a', at: 40 }],
    },
    after: 0, revision: 0, active: true, allowed: true, surface: 'mobile',
    open: vi.fn(), refresh: vi.fn(), defer: vi.fn(),
  }
}
const actions = () => request.mock.calls.map(call => call[2].action)
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(100)
  const events = { addEventListener: vi.fn(), removeEventListener: vi.fn() }
  vi.stubGlobal('window', { ...events, setTimeout })
  vi.stubGlobal('document', { ...events, hasFocus: () => true, hidden: false,
    querySelector: () => ({ contains: () => true, getClientRects: () => [{}] }) })
  vi.stubGlobal('CSS', { escape: (value: string) => value })
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 16))
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  free.mockReturnValue(true)
  request.mockResolvedValue({ popup: 'a', lease: lease.lease, ttl: 8000 })
})
afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) stop()
  await vi.advanceTimersByTimeAsync(0)
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('忙碌窗口只在本窗口略过，不抢另一端的机会', async () => {
  const options = offer()
  free.mockReturnValue(false)
  useDecisionPopup(options)
  await vi.advanceTimersByTimeAsync(5000)
  expect(options.defer).toHaveBeenCalledWith(50)
  expect(request).not.toHaveBeenCalled()
})

it('申请过程中开始编辑，释放未展示的弹窗', async () => {
  const options = offer()
  request.mockImplementationOnce(async () => {
    free.mockReturnValue(false)
    return { popup: 'a', lease: lease.lease, ttl: 8000 }
  })
  useDecisionPopup(options)
  await vi.advanceTimersByTimeAsync(3000)
  expect(options.open).not.toHaveBeenCalled()
  expect(actions()).toEqual(['reserve', 'release'])
})

it('失焦时不发送已展示回执，其他窗口可接手', async () => {
  const cancel = vi.fn()
  usePopupReceipt(lease, cancel)
  document.hasFocus = () => false
  await vi.advanceTimersByTimeAsync(40)
  expect(cancel).toHaveBeenCalledOnce()
  expect(actions()).toEqual(['release'])
})

it('同一弹窗持续可见时续期，关闭后停止', async () => {
  const options = offer()
  useDecisionPopup(options)
  await vi.advanceTimersByTimeAsync(3000)
  expect(options.open).toHaveBeenCalledWith(expect.objectContaining({ id: 'a', lease: lease.lease }))
  usePopupReceipt(lease, vi.fn())
  await vi.advanceTimersByTimeAsync(13000)
  cleanups.pop()!()
  await vi.advanceTimersByTimeAsync(45000)
  expect(actions()).toEqual(['reserve', 'presented', 'presented', 'release'])
})

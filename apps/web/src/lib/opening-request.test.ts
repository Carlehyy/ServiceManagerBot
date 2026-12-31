import { describe, expect, it } from 'vitest'
import { createOpeningRequest } from './opening-request'

describe('会话打开请求', () => {
  it('选择时就开始下载，挂载时只接管一次，重试不能拿到上次结果', async () => {
    const request = createOpeningRequest<string>()
    const consumer = new AbortController()
    let started = false
    request.start('alice:1', async () => { started = true; return 'first' })
    expect(started).toBe(true)
    await expect(request.take('alice:1', consumer.signal)).resolves.toBe('first')
    expect(request.take('alice:1', consumer.signal)).toBeUndefined()
  })

  it('切换用户、会话或版本时取消未接管的请求，不交付旧消息', () => {
    const request = createOpeningRequest<string>()
    const signals: AbortSignal[] = []
    const load = async (signal: AbortSignal) => { signals.push(signal); return 'old' }
    request.start('alice:1', load)
    request.start('bob:1', load)
    expect(signals[0].aborted).toBe(true)
    expect(request.take('bob:2', new AbortController().signal)).toBeUndefined()
    expect(signals[1].aborted).toBe(true)
    request.start('alice:1', load)
    request.cancel()
    expect(signals[2].aborted).toBe(true)
    expect(request.take('alice:1', new AbortController().signal)).toBeUndefined()
  })

  it('接管后的取消只影响对应请求，提前失败仍由正常错误界面处理', async () => {
    const request = createOpeningRequest<string>()
    const consumer = new AbortController()
    let signal: AbortSignal | undefined
    request.start('1', async s => { signal = s; throw new Error('offline') })
    await Promise.resolve()
    const result = request.take('1', consumer.signal)
    request.start('2', async () => 'ok')
    expect(signal?.aborted).toBe(false)
    consumer.abort()
    expect(signal?.aborted).toBe(true)
    await expect(result).rejects.toThrow('offline')
    await expect(request.take('2', new AbortController().signal)).resolves.toBe('ok')
  })
})

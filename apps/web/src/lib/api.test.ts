import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from './api'

/** 入口 HTML 的启动脚本挂在全局上的键（见 apps/web/index.html）。 */
const KEY = '__smbotBootFetch'

function boot(url: string, pending: Promise<Response>): void {
  ;(globalThis as Record<string, unknown>)[KEY] = { [url]: pending }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

afterEach(() => {
  vi.unstubAllGlobals()
  delete (globalThis as Record<string, unknown>)[KEY]
})

describe('api 接管启动脚本预发的请求', () => {
  it('同一地址的 GET 直接用预发的响应，不再发第二次请求；接管一次后恢复原样', async () => {
    boot('/api/auth/me', Promise.resolve(json({ user: { username: 'z00999999' } })))
    vi.stubGlobal('fetch', vi.fn())
    expect(await api('GET', '/api/auth/me')).toEqual({ user: { username: 'z00999999' } })
    expect(fetch).not.toHaveBeenCalled()

    vi.stubGlobal('fetch', vi.fn(async () => json({ user: { username: 'second' } })))
    expect(await api('GET', '/api/auth/me')).toEqual({ user: { username: 'second' } })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith('/api/auth/me', expect.objectContaining({ method: 'GET', credentials: 'same-origin' }))
  })

  it('预发的响应还没回来时等它，而不是另发一次', async () => {
    let arrive!: (response: Response) => void
    boot('/api/auth/me', new Promise<Response>(resolve => { arrive = resolve }))
    vi.stubGlobal('fetch', vi.fn())
    const pending = api('GET', '/api/auth/me')
    arrive(json({ user: { username: 'slow' } }))
    expect(await pending).toEqual({ user: { username: 'slow' } })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('预发请求失败时按原参数再发一次', async () => {
    boot('/api/auth/me', Promise.reject(new TypeError('Failed to fetch')))
    vi.stubGlobal('fetch', vi.fn(async () => json({ user: { username: 'retry' } })))
    expect(await api('GET', '/api/auth/me')).toEqual({ user: { username: 'retry' } })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith('/api/auth/me', expect.objectContaining({ method: 'GET', credentials: 'same-origin' }))
  })

  it('带请求体、AbortSignal 或自定义请求头的请求不接管预发结果', async () => {
    boot('/api/x', Promise.resolve(json({ from: 'boot' })))
    vi.stubGlobal('fetch', vi.fn(async () => json({ from: 'fetch' })))
    expect(await api('POST', '/api/x', { a: 1 })).toEqual({ from: 'fetch' })
    expect(await api('GET', '/api/x', undefined, { signal: new AbortController().signal })).toEqual({ from: 'fetch' })
    expect(await api('GET', '/api/x', undefined, { clientTrace: 'trace-1' })).toEqual({ from: 'fetch' })
    expect(await api('GET', '/api/x', undefined, { requestId: 'request-1' })).toEqual({ from: 'fetch' })
    expect(fetch).toHaveBeenCalledTimes(4)
    // 上面的请求没有取走预发结果，它仍留给下一次纯粹的 GET。
    expect(await api('GET', '/api/x')).toEqual({ from: 'boot' })
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('预发响应里的 401 同样触发未授权事件并抛出 ApiError', async () => {
    const target = new EventTarget()
    vi.stubGlobal('window', target)
    const unauthorized = vi.fn()
    target.addEventListener('smbot:unauthorized', unauthorized)
    boot('/api/auth/me', Promise.resolve(json({ ok: false, error: '请先登录', code: 'login_required' }, 401)))
    vi.stubGlobal('fetch', vi.fn())
    await expect(api('GET', '/api/auth/me')).rejects.toMatchObject({ status: 401, message: '请先登录', code: 'login_required' })
    expect(unauthorized).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('地址不同时不接管', async () => {
    boot('/api/auth/me', Promise.resolve(json({ user: { username: 'boot' } })))
    vi.stubGlobal('fetch', vi.fn(async () => json({ other: true })))
    expect(await api('GET', '/api/other')).toEqual({ other: true })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('全局上的预发表形状不对时当作没有，照常发请求且不抛错', async () => {
    for (const bad of ['/api/auth/me', 42, null]) {
      ;(globalThis as Record<string, unknown>)[KEY] = bad
      vi.stubGlobal('fetch', vi.fn(async () => json({ from: 'fetch' })))
      expect(await api('GET', '/api/auth/me')).toEqual({ from: 'fetch' })
      expect(fetch).toHaveBeenCalledTimes(1)
      vi.unstubAllGlobals()
    }
  })
})

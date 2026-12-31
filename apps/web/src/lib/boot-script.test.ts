import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from './api'
import { requestTeamName } from './team-name'
// Vite 的 raw 导入：读入口 HTML 的原文，取出启动脚本原样执行。
import html from '../../index.html?raw'

/** 入口 HTML 里不带属性的内联脚本；启动脚本是其中含 __smbotBootFetch 的那一段。 */
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1] ?? '').find(code => code.includes('__smbotBootFetch'))

/** 启动脚本是给浏览器的普通内联脚本：在隔离作用域里执行，只给它 window、location、fetch 三个全局。 */
function runBootScript(pathname: string, fetch: (url: string, init?: RequestInit) => Promise<Response> = vi.fn(async () => new Response('{}'))) {
  const window: Record<string, unknown> = {}
  expect(script, 'index.html 里应有启动脚本').toBeTypeOf('string')
  new Function('window', 'location', 'fetch', `"use strict";${script}`)(window, { pathname }, fetch)
  return { window, fetch }
}

afterEach(() => {
  vi.unstubAllGlobals()
  delete (globalThis as Record<string, unknown>).__smbotBootFetch
  delete (globalThis as Record<string, unknown>).__smbotBootTeam
})

describe('入口 HTML 的启动脚本', () => {
  it('工作区与深链地址一打开就发出登录态检查，并把它交给 api() 接管', async () => {
    for (const pathname of ['/', '/todo', '/admin/users']) {
      const { window, fetch } = runBootScript(pathname)
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(fetch).toHaveBeenCalledWith('/api/auth/me', { credentials: 'same-origin' })
      const pending = (window.__smbotBootFetch as Record<string, unknown>)['/api/auth/me']
      expect(pending).toBeInstanceOf(Promise)
    }
  })

  it('宣传页不发工作区请求', () => {
    for (const pathname of ['/home', '/home/']) {
      const { window, fetch } = runBootScript(pathname)
      expect(fetch).not.toHaveBeenCalled()
      expect(window.__smbotBootFetch).toBeUndefined()
    }
  })

  it('扫码登录只加载团队名，不检查现有会话', () => {
    const { window, fetch } = runBootScript('/mobile-login')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith('/api/auth/team-name', expect.objectContaining({ cache: 'no-store' }))
    expect(window.__smbotBootFetch).toBeUndefined()
  })

  it('首屏接管可中止的名称请求，重新聚焦时不复用旧结果', async () => {
    const boot = vi.fn(async (url: string, _init?: RequestInit) => new Response(url))
    const { window } = runBootScript('/', boot)
    Object.assign(globalThis, window)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('new')))
    const first = requestTeamName()
    expect(await (await first.pending).text()).toBe('/api/auth/team-name')
    expect(fetch).not.toHaveBeenCalled()
    first.controller.abort()
    expect(boot.mock.calls.find(([url]) => url === '/api/auth/team-name')?.[1]?.signal?.aborted).toBe(true)
    const next = requestTeamName()
    expect(next.controller.signal.aborted).toBe(false)
    expect(await (await next.pending).text()).toBe('new')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('fetch 同步抛错时不抛出，不阻塞页面启动', () => {
    expect(() => runBootScript('/todo', vi.fn(() => { throw new TypeError('offline') }))).not.toThrow()
  })

  it('fetch 返回失败的 Promise 时照常交出去，由 api() 决定重发', async () => {
    const { window } = runBootScript('/todo', vi.fn(async () => { throw new TypeError('offline') }))
    const pending = (window.__smbotBootFetch as Record<string, Promise<unknown>>)['/api/auth/me']
    await expect(pending).rejects.toThrow('offline')
  })

  it('启动脚本预发的结果被 api() 接管：整页只发一次 /api/auth/me', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"user":{"username":"direct"}}')))
    const boot = vi.fn(async (_url: string) => new Response('{"user":{"username":"boot"}}'))
    const { window } = runBootScript('/todo', boot)
    Object.assign(globalThis, window)
    expect(await api<{ user: { username: string } }>('GET', '/api/auth/me')).toEqual({ user: { username: 'boot' } })
    expect(boot.mock.calls.filter(([url]) => url === '/api/auth/me')).toHaveLength(1)
    expect(fetch).not.toHaveBeenCalled()
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from './api'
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
})

describe('入口 HTML 的启动脚本', () => {
  it('工作区与深链地址一打开就发出登录态检查，并把它交给 api() 接管', async () => {
    for (const pathname of ['/', '/todo', '/admin/users']) {
      const { window, fetch } = runBootScript(pathname)
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(fetch).toHaveBeenCalledWith('/api/auth/me', { credentials: 'same-origin' })
      const pending = (window.__smbotBootFetch as Record<string, unknown>)['/api/auth/me']
      expect(pending).toBeInstanceOf(Promise)
    }
  })

  it('宣传页与手机扫码页不经过 App，不发登录态检查', () => {
    for (const pathname of ['/home', '/home/', '/mobile-login']) {
      const { window, fetch } = runBootScript(pathname)
      expect(fetch).not.toHaveBeenCalled()
      expect(window.__smbotBootFetch).toBeUndefined()
    }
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
    const boot = vi.fn(async () => new Response('{"user":{"username":"boot"}}'))
    const { window } = runBootScript('/todo', boot)
    Object.assign(globalThis, window)
    expect(await api<{ user: { username: string } }>('GET', '/api/auth/me')).toEqual({ user: { username: 'boot' } })
    expect(boot).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  })
})

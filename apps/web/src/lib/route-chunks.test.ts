import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ROUTE_PAGES, assistantWorkspaceChunk, prefetchAssistant, chunk, chunkPrefetchInFlight, prefetchRoute, prefetchWorkspaceChunks, routeChunks, sidebarChunk } from './route-chunks'
import { ROUTE_TABS } from './router'
// Vite 的 raw 导入：只读接线源码，不执行 App（它会请求登录态）。
import loginSource from '../pages/Login.tsx?raw'
import appSource from '../App.tsx?raw'
import mainSource from '../main.tsx?raw'
import sidebarSource from '../components/app-sidebar.tsx?raw'

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))

describe('分包预取', () => {
  it('预取会调用加载函数，同一分包只预取一次', async () => {
    const load = vi.fn(async () => ({ default: () => null }))
    const page = chunk(load)
    page.prefetch()
    page.prefetch()
    await tick()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('预取完成后第一帧就渲染最新属性，切换账号不复用旧页面', async () => {
    const load = vi.fn(async () => ({ default: ({ name }: { name: string }) => createElement('p', null, name) }))
    const page = chunk(load)
    page.prefetch()
    await tick()
    expect(renderToStaticMarkup(createElement(page.Component, { name: 'one' }))).toBe('<p>one</p>')
    expect(renderToStaticMarkup(createElement(page.Component, { name: 'two' }))).toBe('<p>two</p>')
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('预取进行中对外可见，成功或失败后都恢复为空闲', async () => {
    let arrive!: (value: { default: () => null }) => void
    const load = vi.fn(() => new Promise<{ default: () => null }>(resolve => { arrive = resolve }))
    const page = chunk(load)
    expect(chunkPrefetchInFlight()).toBe(false)
    page.prefetch()
    expect(chunkPrefetchInFlight()).toBe(true)
    arrive({ default: () => null })
    await tick()
    expect(chunkPrefetchInFlight()).toBe(false)

    const failing = vi.fn().mockRejectedValueOnce(new Error('offline'))
    const broken = chunk(failing)
    broken.prefetch()
    expect(chunkPrefetchInFlight()).toBe(true)
    await tick()
    expect(chunkPrefetchInFlight()).toBe(false)
  })

  it('预取失败不打扰用户，且允许下一次再试', async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ default: () => null })
    const page = chunk(load)
    expect(() => page.prefetch()).not.toThrow()
    await tick()
    page.prefetch()
    await tick()
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('路由表里的每个一级路由都有可渲染的懒加载组件', () => {
    for (const [path] of ROUTE_TABS) {
      expect(ROUTE_PAGES[path], path).toBeDefined()
      expect(typeof routeChunks[path].prefetch, path).toBe('function')
      expect((ROUTE_PAGES[path] as { $$typeof?: symbol }).$$typeof, path).toBeDefined()
    }
  })

  it('仅在网络允许时为超级助理预取代码', () => {
    const warm = vi.spyOn(assistantWorkspaceChunk, 'prefetch').mockImplementation(() => {})
    try {
      prefetchAssistant({ saveData: true })
      prefetchAssistant({ effectiveType: '2g' })
      expect(warm).not.toHaveBeenCalled()
      prefetchAssistant({ effectiveType: '4g' })
      expect(warm).toHaveBeenCalledTimes(1)
    } finally { warm.mockRestore() }
  })

  it('进入工作区前同时预取当前地址对应的页面分包和侧栏分包', () => {
    const todo = vi.spyOn(routeChunks['/todo'], 'prefetch')
    const sidebar = vi.spyOn(sidebarChunk, 'prefetch')
    const map = vi.spyOn(routeChunks['/map'], 'prefetch')
    prefetchWorkspaceChunks('/todo')
    expect(todo).toHaveBeenCalledTimes(1)
    expect(sidebar).toHaveBeenCalledTimes(1)
    expect(map).not.toHaveBeenCalled()
  })

  it('非路由地址回落到默认落地页；预取某个路由不碰其他路由', () => {
    const map = vi.spyOn(routeChunks['/map'], 'prefetch')
    const notes = vi.spyOn(routeChunks['/notes'], 'prefetch')
    prefetchWorkspaceChunks('/no-such-page')
    expect(map).toHaveBeenCalledTimes(1)
    prefetchRoute('/notes')
    expect(notes).toHaveBeenCalledTimes(1)
    expect(map).toHaveBeenCalledTimes(1)
  })

  it('登录页开始输入才预取，空闲时不下载两种角色的落地页', () => {
    expect(appSource).not.toContain('prefetchWorkspaceChunks(')
    expect(appSource).not.toContain('prefetchRoute(')
    expect(loginSource).toContain('onInput=')
    expect(loginSource).toContain('prefetchWorkspaceChunks(')
  })

  it('省流量、慢速连接和扫码入口不猜测登录后的落点', () => {
    const map = vi.spyOn(routeChunks['/map'], 'prefetch')
    const sidebar = vi.spyOn(sidebarChunk, 'prefetch')
    prefetchWorkspaceChunks('/', { saveData: true })
    prefetchWorkspaceChunks('/map', { effectiveType: '2g' })
    prefetchWorkspaceChunks('/', { effectiveType: 'slow-2g' })
    prefetchWorkspaceChunks('/mobile-login')
    expect(map).not.toHaveBeenCalled()
    expect(sidebar).not.toHaveBeenCalled()
    prefetchWorkspaceChunks('/', { effectiveType: '4g' })
    expect(map).toHaveBeenCalledTimes(1)
    expect(sidebar).toHaveBeenCalledTimes(1)
  })

  it('分包预取失败时不触发整页刷新，真正加载失败才刷新一次', () => {
    const guardAt = mainSource.indexOf('if (chunkPrefetchInFlight()) { event.preventDefault(); return }')
    const reloadAt = mainSource.indexOf('window.location.reload()')
    expect(guardAt).toBeGreaterThan(0)
    expect(reloadAt).toBeGreaterThan(guardAt)
  })

  it('侧栏入口在悬停与键盘聚焦时预取目标页面的分包', () => {
    expect(sidebarSource).toContain('onPointerEnter={() => prefetchRoute(path)}')
    expect(sidebarSource).toContain('onFocus={() => prefetchRoute(path)}')
  })
})

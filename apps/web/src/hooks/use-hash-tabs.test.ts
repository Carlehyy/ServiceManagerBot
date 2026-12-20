import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseHashTab, subscribeHashChange, tabFromHash, useHashTabs } from './use-hash-tabs'

/** 页内标签与地址栏锚点的同步：锚点解析、初次渲染取值与监听的三个来源。 */
describe('页内标签与地址栏锚点同步', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const TABS = ['hot-topics', 'best-practices', 'feedback'] as const

  it('锚点对应到登记过的标签；锚点为空或未登记时回落默认标签', () => {
    expect(parseHashTab('#feedback', TABS, 'hot-topics')).toBe('feedback')
    expect(parseHashTab('best-practices', TABS, 'hot-topics')).toBe('best-practices')
    expect(parseHashTab('', TABS, 'hot-topics')).toBe('hot-topics')
    expect(parseHashTab('#', TABS, 'hot-topics')).toBe('hot-topics')
    expect(parseHashTab('#nonsense', TABS, 'hot-topics')).toBe('hot-topics')
  })

  it('运行期的锚点变化：清空回默认标签，未登记的锚点（如「跳到主要内容」的 #admin-main）不改变当前标签', () => {
    expect(tabFromHash('', TABS, 'hot-topics')).toBe('hot-topics')
    expect(tabFromHash('#', TABS, 'hot-topics')).toBe('hot-topics')
    expect(tabFromHash('#feedback', TABS, 'hot-topics')).toBe('feedback')
    expect(tabFromHash('#admin-main', TABS, 'hot-topics')).toBeNull()
    expect(tabFromHash('#nonsense', TABS, 'hot-topics')).toBeNull()
  })

  it('标签下的页内子地址（#标签/…）仍选中这个标签：刷新、分享、前进后退都停在同一个标签里', () => {
    expect(tabFromHash('#best-practices/', TABS, 'hot-topics')).toBe('best-practices')
    expect(tabFromHash('#best-practices/mine', TABS, 'hot-topics')).toBe('best-practices')
    expect(tabFromHash('#best-practices/post/3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e/edit', TABS, 'hot-topics')).toBe('best-practices')
    // 只认整段：标签 id 后面直接跟别的字、或者只是前缀相同的另一个词，都不算。
    expect(tabFromHash('#best-practicesx', TABS, 'hot-topics')).toBeNull()
    expect(tabFromHash('#best-practices-2/mine', TABS, 'hot-topics')).toBeNull()
    expect(tabFromHash('#hot/feedback', TABS, 'hot-topics')).toBeNull()
  })

  it('初次渲染按地址栏锚点选中标签', () => {
    vi.stubGlobal('window', { location: { hash: '#best-practices' } })
    const Probe = () => {
      const [tab] = useHashTabs(TABS, 'hot-topics')
      return createElement('span', null, tab)
    }
    expect(renderToStaticMarkup(createElement(Probe))).toContain('best-practices')
  })

  it('监听锚点变化的三个来源，取消后全部移除', () => {
    const listeners = new Map<string, Set<() => void>>()
    vi.stubGlobal('window', {
      location: { hash: '#feedback' },
      addEventListener: (type: string, listener: () => void) => {
        listeners.set(type, (listeners.get(type) ?? new Set()).add(listener))
      },
      removeEventListener: (type: string, listener: () => void) => {
        listeners.get(type)?.delete(listener)
      },
    })
    const seen: string[] = []
    const stop = subscribeHashChange(hash => seen.push(hash))
    expect([...listeners.keys()].sort()).toEqual(['hashchange', 'popstate', 'smbot:page-anchor'])
    // 每个来源都把当前地址栏锚点交出来。
    for (const group of listeners.values()) for (const listener of group) listener()
    expect(seen).toEqual(['#feedback', '#feedback', '#feedback'])
    stop()
    for (const group of listeners.values()) expect(group.size).toBe(0)
  })
})

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { IslandDesk } from './IslandDesk'

const desktop = vi.hoisted(() => ({ hide: vi.fn() as (() => void) | undefined, update: vi.fn() }))
vi.mock('@/lib/island', () => ({ island: desktop }))

it('展开后外观与设置分开，收起和隐藏各有一个按钮', () => {
  const html = renderToStaticMarkup(createElement(IslandDesk, { children: null }))
  const menus = html.match(/<button[^>]*aria-haspopup="menu"[^>]*>/g)
  expect(menus).toHaveLength(2)
  expect(menus?.[0]).toContain('aria-label="切换外观"')
  expect(menus?.[1]).toContain('aria-label="设置"')
  expect(html.match(/aria-label="收起灵动岛"/g)).toHaveLength(1)
  expect(html.match(/aria-label="隐藏到托盘"/g)).toHaveLength(1)
  expect(html).not.toContain('lucide-grip-vertical')
})

it('不支持隐藏的旧客户端只提供一次收起操作', () => {
  const hide = desktop.hide
  try {
    desktop.hide = undefined
    const html = renderToStaticMarkup(createElement(IslandDesk, { children: null }))
    expect(html).toContain('aria-label="收起灵动岛"')
    expect(html).not.toMatch(/隐藏到托盘|收起旧版窗口/)
  } finally {
    desktop.hide = hide
  }
})

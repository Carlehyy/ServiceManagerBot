import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AccountMenu } from '@/components/account-menu'
import { SidebarProvider } from '@/components/ui/sidebar'
// Vite 的 raw 导入：只读接线源码，不执行 App（它会请求登录态）。
import accountMenuSource from './account-menu.tsx?raw'
import appSource from '../App.tsx?raw'

/**
 * 账户菜单的静态渲染回归：菜单内容平时在 Portal 里、只有打开时才挂载，
 * 这里只把 DropdownMenu 的原语换成直通元素，保留本项目 AccountMenu 的条目、顺序与图标。
 */
vi.mock('radix-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('radix-ui')>()
  const React = await import('react')
  const pass = (tag: string) => ({ children, ...props }: { children?: ReactNode }) => React.createElement(tag, props, children)
  return {
    ...actual,
    DropdownMenu: {
      ...actual.DropdownMenu,
      Root: ({ children }: { children?: ReactNode }) => React.createElement(React.Fragment, null, children),
      Trigger: ({ children }: { children?: ReactNode }) => React.createElement(React.Fragment, null, children),
      Portal: ({ children }: { children?: ReactNode }) => React.createElement(React.Fragment, null, children),
      // Content 的 sideOffset / align 只对 Radix 有意义，换成直通 div 时不再往下传。
      Content: ({ children }: { children?: ReactNode }) => React.createElement('div', { 'data-slot': 'dropdown-menu-content' }, children),
      Group: pass('div'),
      Label: pass('div'),
      Item: pass('div'),
      Separator: pass('div'),
    },
  }
})

describe('账户菜单', () => {
  const html = (role: 'admin' | 'user' = 'user', discovery = false) => renderToStaticMarkup(createElement(SidebarProvider, null,
    createElement(AccountMenu, {
      user: { username: 'wx100001', displayName: '张三', role, mustChangePassword: false },
      discovery,
      onProfile: () => {},
      onPassword: () => {},
      onFeedback: () => {}, onIsland: () => {}, onPortrait: () => {}, onRemote: () => {}, onAssistant: () => {},
      onLogout: () => {},
    }),
  ))

  it('仅普通成员在远程控制之后、退出登录之前看到超级助理', () => {
    expect(html('user')).toMatch(/灵动岛屿.*用户画像.*远程控制.*超级助理.*退出登录/)
    expect(html('admin')).not.toMatch(/用户画像|远程控制|超级助理/)
  })

  it('只有有新发现的普通成员能看到入口和菜单提醒', () => {
    expect(html('user', true)).toContain('账户菜单，张三，用户画像有新发现')
    expect(html('user', true)).toMatch(/用户画像<.*新发现.*远程控制/)
    expect(html()).not.toContain('新发现')
    expect(html('admin', true)).not.toContain('新发现')
  })

  it('菜单头部把角色放在姓名旁，登录账号单独一行', () => {
    const profile = html().split('data-slot="dropdown-menu-label"')[1].split('data-slot="dropdown-menu-separator"')[0]
    expect(profile).toContain('data-slot="avatar"')
    expect(profile).toMatch(/张三<.*data-slot="badge".*>平台用户<.*登录账号 wx100001/)
    expect(profile).not.toContain('平台运行')
  })

  it('意见反馈排在修改密码之后、退出登录之前，管理员与普通用户都看得到', () => {
    for (const role of ['admin', 'user'] as const) {
      const out = html(role)
      const items = ['用户信息', '修改密码', '意见反馈', '灵动岛屿', '退出登录'].map(label => out.indexOf(label))
      for (const index of items) expect(index).toBeGreaterThan(-1)
      expect(items).toEqual([...items].sort((a, b) => a - b))
      expect(out.indexOf('意见反馈')).toBeLessThan(out.indexOf('退出登录'))
    }
  })

  it('意见反馈项用 MessageSquareText 图标，与修改密码同在一个分组里', () => {
    const out = html()
    const item = out.slice(out.indexOf('意见反馈') - 400, out.indexOf('意见反馈'))
    expect(item).toContain('lucide-message-square-text')
    // 与「修改密码」共享同一个分组容器，分隔线在分组之外、退出登录之前。
    expect(out.slice(out.indexOf('修改密码'), out.indexOf('意见反馈'))).not.toContain('data-slot="dropdown-menu-separator"')
    expect(out.slice(out.indexOf('意见反馈'), out.indexOf('退出登录'))).toContain('data-slot="dropdown-menu-separator"')
  })

  it('打开反馈弹窗前先让账户菜单的焦点陷阱失效，并把账户入口交给弹窗做焦点交还', () => {
    // 点击发生在下拉菜单里，静态渲染只锁定接线：保持与修改密码一致的 suppress + trigger 传参。
    expect(accountMenuSource).toContain('onFeedback(triggerRef.current)')
    expect(accountMenuSource).toContain('suppressNextMenuFocusRef.current = true')
    // App 把反馈弹窗与账户菜单接在一起：触发按钮同一个来源，首次打开后才挂载。
    expect(appSource).toContain('onFeedback={trigger => {')
    expect(appSource).toContain('setFeedbackMounted(true)')
    expect(appSource).toContain('<FeedbackDialog')
    expect(appSource).toContain('trigger={dialogTrigger}')
  })
})

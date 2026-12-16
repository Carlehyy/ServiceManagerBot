import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { PlatformUsersPage } from './PlatformUsersPage'
import { PlatformUsersTable } from './PlatformUsersTable'
import type { PlatformAccount } from './platformUsersApi'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const admin: PlatformAccount = {
  id: 1, username: 'admin', name: '系统管理员', email: 'admin@example.com', role: 'admin', mustChangePassword: false,
}
const user: PlatformAccount = {
  id: 2, username: 'wx100001', name: '张三', email: 'zhangsan@example.com', role: 'user', mustChangePassword: true,
}
const count = (html: string, text: string) => html.split(text).length - 1

describe('平台用户静态渲染', () => {
  it('首屏提供明确的添加用户入口与加载状态，不渲染凭据', () => {
    const html = renderToStaticMarkup(createElement(PlatformUsersPage))
    expect(html).toContain('用户管理')
    expect(html).toContain('添加用户')
    expect(html).toContain('正在加载用户列表')
    expect(html).toContain('data-slot="frame"')
    expect(count(html, 'data-slot="skeleton"')).toBe(5)
    expect(html).not.toContain('初始密码</')
    expect(html).not.toContain('一次性新密码')
  })

  it('管理员行没有重置按钮，每个普通账号有可访问名称明确的重置按钮', () => {
    const other = { ...user, id: 3, username: 'wx100002', name: null, email: null }
    const html = renderToStaticMarkup(createElement(PlatformUsersTable, { users: [admin, user, other], resettingId: null, onReset: () => {} }))
    expect(html).toContain('平台登录账号列表')
    expect(html).toContain('管理员')
    expect(count(html, '普通用户')).toBe(2)
    expect(html).toContain('重置密码：张三（wx100001）')
    expect(html).toContain('重置密码：wx100002')
    expect(html).not.toContain('重置密码：系统管理员')
    expect(count(html, '>重置密码</button>')).toBe(2)
    expect(html).toContain('待修改密码')
    expect(html).toContain('正常')
  })

  it('重置进行中禁用所有重置入口，防止过渡中重复签发', () => {
    const html = renderToStaticMarkup(createElement(PlatformUsersTable, { users: [user], resettingId: user.id, onReset: () => {} }))
    expect(html).toContain('data-slot="button"')
    expect(html).toContain('disabled=""')
  })
})

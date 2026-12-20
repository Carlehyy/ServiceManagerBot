import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { PlatformUsersPage } from './PlatformUsersPage'
import { AdminAssistantSharingPanel, adminShareableProfiles } from './AdminAssistantSharing'
import { AcpWorkspaceProvider } from '../users/AcpWorkspacePanels'
import type { AcpWorkspaceView } from '../users/acpWorkspace'
import { PlatformUsersTable, accountActions } from './PlatformUsersTable'
import { PLATFORM_ROLE_LABELS } from './AddPlatformUserDialog'
import { confirmAccent, enableConfirmation } from './SetPlatformUserEnabledDialog'
import { DEFAULT_PLATFORM_ROLE } from './platformUsersValidation'
import type { PlatformAccount } from './platformUsersApi'
// Vite 的 raw 导入：只读壳层源码，不执行 App（它会请求登录态）。
import appSource from '../../../App.tsx?raw'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

const admin: PlatformAccount = {
  id: 1, username: 'admin', name: '系统管理员', email: 'admin@example.com', role: 'admin', mustChangePassword: false, enabled: true,
}
const user: PlatformAccount = {
  id: 2, username: 'wx100001', name: '张三', email: 'zhangsan@example.com', role: 'user', mustChangePassword: true, enabled: true,
}
const disabled: PlatformAccount = {
  id: 3, username: 'wx100002', name: null, email: null, role: 'user', mustChangePassword: false, enabled: false,
}
const count = (html: string, text: string) => html.split(text).length - 1

describe('平台用户静态渲染', () => {
  it('首屏提供明确的添加用户入口与加载状态，不渲染凭据', () => {
    const html = renderToStaticMarkup(createElement(PlatformUsersPage))
    expect(html).toContain('用户管理')
    expect(html).toContain('添加用户')
    expect(html).toContain('正在加载用户列表')
    expect(html).toContain('data-slot="frame"')
    expect(html).toContain('正在加载团队助手共享')
    expect(count(html, 'data-slot="skeleton"')).toBe(8)
    expect(html).not.toContain('初始密码</')
    expect(html).not.toContain('一次性新密码')
  })

  it('团队助手共享区只列出服务端标记为本人所有的助手', () => {
    const workspace: AcpWorkspaceView = {
      agents: [{ id: 'own', name: '本人助手' }, { id: 'member', name: '成员助手' }],
      agentRegistryStatus: 'ready', offlineAgentIds: [], revision: 'r1', status: 'ready',
      hosts: [], profiles: [
        { id: 'own', name: '本人助手', preset: 'zcode', hostId: 'pc', cwd: 'C:\\work', ownerId: 1, welinkConfigured: false, canShare: true },
        { id: 'member', name: '成员助手', preset: 'zcode', hostId: 'other-pc', cwd: 'C:\\work', ownerId: 2, welinkConfigured: false, canShare: false },
      ],
      sharedProfiles: [], sharingEnabled: false, presets: [], secretsStatus: 'ready',
      daemon: { enabled: true, pairingEnabled: true, serverUrl: null, release: null, disabledReason: null }, nodes: {},
    }
    const html = renderToStaticMarkup(createElement(AcpWorkspaceProvider, { workspace, disabled: false, onChange: async () => {}, children: createElement(AdminAssistantSharingPanel, { workspace }) }))
    expect(html).toContain('本人助手')
    expect(html).toContain('aria-label="开启共享 本人助手"')
    expect(html).toContain('data-slot="switch"')
    expect(adminShareableProfiles(workspace).map(profile => profile.id)).toEqual(['own'])
    expect(html).not.toContain('成员助手')
    expect(html).toContain('这不是系统级沙箱')
    expect(html).toContain('aria-label="本人可共享的助手"')
  })

  it('管理员行保留账号不出重置与停用，其它账号各有可访问名称明确的重置与停用 / 启用按钮', () => {
    const html = renderToStaticMarkup(createElement(PlatformUsersTable, {
      users: [admin, user, disabled], currentUsername: 'admin', pending: null, onReset: () => {}, onToggleEnabled: () => {},
    }))
    expect(html).toContain('平台登录账号列表')
    expect(html).toContain('管理员')
    expect(count(html, '普通成员')).toBe(2)
    expect(html).toContain('保留账号')
    expect(html).toContain('重置密码：张三（wx100001）')
    expect(html).toContain('停用：张三（wx100001）')
    expect(html).toContain('重置密码：wx100002')
    expect(html).toContain('启用：wx100002')
    expect(html).not.toContain('重置密码：系统管理员')
    expect(html).not.toContain('停用：系统管理员')
    expect(count(html, '>重置密码</button>')).toBe(2)
    expect(count(html, '>停用</button>')).toBe(1)
    expect(count(html, '>启用</button>')).toBe(1)
    expect(html).toContain('待修改密码')
    expect(html).toContain('已停用')
    expect(count(html, '已启用')).toBe(2)
  })

  it('当前登录账号不出现在本页的重置与停用入口', () => {
    const other = { ...user, id: 4, username: 'wx100009', role: 'admin' as const }
    const html = renderToStaticMarkup(createElement(PlatformUsersTable, {
      users: [admin, other], currentUsername: 'wx100009', pending: null, onReset: () => {}, onToggleEnabled: () => {},
    }))
    expect(html).toContain('当前账号')
    expect(html).not.toContain('重置密码：wx100009')
    expect(html).not.toContain('停用：wx100009')
    // 内置 admin 对其他管理员仍只是保留账号，不因角色是管理员而放开。
    expect(html).not.toContain('重置密码：系统管理员')
  })

  it('壳层把当前登录账号交给用户管理页：否则自己所在的一行会重新出现重置与停用', () => {
    // App 按路由直接渲染页面组件；不传这个参数时表格按「没有当前账号」处理，上一条的保护就落空了。
    expect(appSource).toContain('<PlatformUsersPage currentUsername={user.username} />')
  })

  it('操作进行中禁用所有行内入口，防止过渡期重复提交', () => {
    const html = renderToStaticMarkup(createElement(PlatformUsersTable, {
      users: [user, disabled], currentUsername: 'admin', pending: { kind: 'reset', id: user.id }, onReset: () => {}, onToggleEnabled: () => {},
    }))
    expect(html).toContain('data-slot="button"')
    expect(count(html, 'disabled=""')).toBe(4)
  })

  it('行内操作开放规则只认保留账号与当前登录账号', () => {
    expect(accountActions({ username: 'admin' }, 'wx100001')).toBe('reserved')
    expect(accountActions({ username: 'admin' }, 'admin')).toBe('reserved')
    expect(accountActions({ username: 'wx100001' }, 'wx100001')).toBe('self')
    expect(accountActions({ username: 'wx100001' }, 'admin')).toBe('open')
    expect(accountActions({ username: 'wx100001' }, '')).toBe('open')
  })

  it('添加用户弹窗默认普通成员，角色只有管理员与普通成员两种', () => {
    // Radix Dialog 只在客户端挂载后经 Portal 渲染，静态渲染不输出内容；这里核对驱动下拉的数据。
    expect(DEFAULT_PLATFORM_ROLE).toBe('user')
    expect(PLATFORM_ROLE_LABELS).toEqual({ admin: '管理员', user: '普通成员' })
  })

  it('停用用红色强调、启用用主色：确认按钮跟着本次操作的后果走', () => {
    expect(confirmAccent(true)).toBe('destructive')
    expect(confirmAccent(false)).toBe('default')
  })

  it('停用 / 启用确认文案按目标状态说明后果，不夹带任何凭据值', () => {
    const disable = enableConfirmation(false)
    expect(disable.title).toBe('停用')
    expect(disable.confirm).toBe('确认停用')
    expect(disable.description).toContain('立即退出登录')
    expect(disable.description).toContain('可以随时重新启用')
    const enable = enableConfirmation(true)
    expect(enable.title).toBe('启用')
    expect(enable.confirm).toBe('确认启用')
    expect(enable.description).toContain('不会恢复')
    for (const text of [disable, enable]) {
      expect(text.description).not.toContain('zhangsan@example.com')
      expect(text.description).not.toMatch(/[A-Za-z0-9_-]{20,}/)
    }
  })
})

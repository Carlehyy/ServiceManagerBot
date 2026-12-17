import { describe, expect, it } from 'vitest'
import { allowsPasswordDialogDismiss, passwordChangeOutcome } from './ChangePasswordDialog'
import { searchableTabs } from './global-search'
import { ADMIN_TABS, USER_MANAGEMENT_TABS } from '@/lib/router'

describe('修改密码弹窗门禁', () => {
  it('首次强制改密统一拒绝受控关闭、Esc 与遮罩关闭', () => {
    // 三种关闭来源都经过同一个 forced 判定，不能用「暂不修改」绕过。
    expect(allowsPasswordDialogDismiss(true)).toBe(false)
  })

  it('普通改密仍允许取消与关闭', () => {
    expect(allowsPasswordDialogDismiss(false)).toBe(true)
  })

  it('服务端要求重新登录时走退出流程，其它情况视为已改密', () => {
    expect(passwordChangeOutcome({ ok: true, reloginRequired: true })).toBe('relogin')
    expect(passwordChangeOutcome({ ok: true })).toBe('changed')
    expect(passwordChangeOutcome({ ok: true, reloginRequired: false })).toBe('changed')
    expect(passwordChangeOutcome(null)).toBe('changed')
    expect(passwordChangeOutcome(undefined)).toBe('changed')
  })
})

describe('全局搜索范围', () => {
  it('管理员搜索数据包含平台页面与管理员工作区；实际管理员工作区不挂载搜索入口', () => {
    expect(searchableTabs('admin')).toEqual([...ADMIN_TABS, ...USER_MANAGEMENT_TABS])
    expect(searchableTabs('admin').map(([path]) => path)).toContain('/admin/users')
    expect(searchableTabs('admin').map(([path]) => path)).toContain('/admin/feedback')
    expect(searchableTabs('admin').map(([path, label]) => label)).toContain('用户反馈')
  })

  it('普通成员与缺省角色都可搜索全部平台页面，但不含管理员工作区', () => {
    for (const tabs of [searchableTabs('user'), searchableTabs()]) {
      expect(tabs).toEqual(ADMIN_TABS)
      expect(tabs.map(([path]) => path)).not.toContain('/admin/users')
      expect(tabs.map(([path]) => path)).not.toContain('/admin/feedback')
    }
  })
})

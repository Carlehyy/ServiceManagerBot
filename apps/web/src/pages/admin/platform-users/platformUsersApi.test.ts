import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '@/lib/api'
import {
  accountLabel, createPlatformUser, isReservedAccount, listPlatformUsers, managedAccounts, platformUserErrorMessage,
  resetPlatformUserPassword, setPlatformUserEnabled,
  type PlatformAccount,
} from './platformUsersApi'

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, api: vi.fn() }
})

const mockedApi = vi.mocked(api)
/** 内置 admin：服务端的保留账号，不是用户管理页要列出的成员。 */
const admin: PlatformAccount = {
  id: 1, username: 'admin', name: null, email: null, role: 'admin', mustChangePassword: false, enabled: true,
}
const account: PlatformAccount = {
  id: 7, username: 'wx100001', name: '张三', email: 'zhangsan@example.com', role: 'user', mustChangePassword: true, enabled: true,
}

beforeEach(() => mockedApi.mockReset())

describe('平台账号 API', () => {
  it('列表使用固定 GET 接口', async () => {
    mockedApi.mockResolvedValue({ users: [account] })
    await expect(listPlatformUsers()).resolves.toEqual({ users: [account] })
    expect(mockedApi).toHaveBeenCalledWith('GET', '/api/admin/platform-users')
  })

  it('创建只提交工号、姓名、邮箱与角色，不在客户端生成或上送密码', async () => {
    mockedApi.mockResolvedValue({ user: account, initialPassword: 'server-generated' })
    const input = { username: 'wx100001', name: '张三', email: 'zhangsan@example.com', role: 'user' as const }
    await expect(createPlatformUser(input)).resolves.toEqual({ user: account, initialPassword: 'server-generated' })
    expect(mockedApi).toHaveBeenCalledWith('POST', '/api/admin/platform-users', input)
    expect(mockedApi.mock.calls[0][2]).not.toHaveProperty('password')
    expect(mockedApi.mock.calls[0][2]).not.toHaveProperty('initialPassword')
    expect(mockedApi.mock.calls[0][2]).not.toHaveProperty('enabled')
  })

  it('重置只提交账号 ID，不携带自定义密码', async () => {
    mockedApi.mockResolvedValue({ user: account, initialPassword: 'server-generated' })
    await resetPlatformUserPassword(7)
    expect(mockedApi).toHaveBeenCalledWith('POST', '/api/admin/platform-users/7/reset-password')
    expect(mockedApi.mock.calls[0][2]).toBeUndefined()
  })

  it('停用 / 启用只提交目标状态，ID 做编码', async () => {
    mockedApi.mockResolvedValue({ user: { ...account, enabled: false } })
    await setPlatformUserEnabled(7, false)
    expect(mockedApi).toHaveBeenCalledWith('PATCH', '/api/admin/platform-users/7', { enabled: false })
    mockedApi.mockResolvedValue({ user: account })
    await setPlatformUserEnabled(7, true)
    expect(mockedApi).toHaveBeenLastCalledWith('PATCH', '/api/admin/platform-users/7', { enabled: true })
    expect(Object.keys(mockedApi.mock.calls[1][2] as object)).toEqual(['enabled'])
  })

  it('保留账号只认内置 admin；账号名称有姓名时带工号', () => {
    expect(isReservedAccount({ username: 'admin' })).toBe(true)
    expect(isReservedAccount({ username: 'wx100001' })).toBe(false)
    expect(accountLabel({ username: 'wx100001', name: ' 张三 ' })).toBe('张三（wx100001）')
    expect(accountLabel({ username: 'wx100001', name: null })).toBe('wx100001')
    expect(accountLabel({ username: 'wx100001', name: '  ' })).toBe('wx100001')
  })

  it('用户管理页只列管理员添加的成员：保留账号 admin 即使被服务端返回也筛掉，旧数据里的管理员账号照常保留', () => {
    expect(managedAccounts([admin, account])).toEqual([account])
    expect(managedAccounts([admin])).toEqual([])
    expect(managedAccounts([])).toEqual([])
    const legacy = { ...account, id: 8, username: 'wx100009', role: 'admin' as const }
    expect(managedAccounts([admin, legacy, account])).toEqual([legacy, account])
  })

  it('断网与 5xx 使用当前操作的中文兜底，不透传英文原文', () => {
    expect(platformUserErrorMessage(new TypeError('Failed to fetch'), '无法加载账号列表，请稍后重试')).toBe('无法加载账号列表，请稍后重试')
    expect(platformUserErrorMessage(new ApiError('Internal Server Error', 500), '添加账号失败，请稍后重试')).toBe('添加账号失败，请稍后重试')
    expect(platformUserErrorMessage(new ApiError('Service Unavailable', 503), '重置密码失败，请稍后重试')).toBe('重置密码失败，请稍后重试')
  })

  it('保留 4xx ApiError 服务端提示（如最后管理员保护），缺少错误文案时才使用操作兜底', () => {
    expect(platformUserErrorMessage(new ApiError('工号已存在平台账号', 409, 'employee_id_conflict'), '添加账号失败')).toBe('工号已存在平台账号')
    expect(platformUserErrorMessage(new ApiError('至少保留一名启用的管理员', 409, 'last_admin'), '停用失败')).toBe('至少保留一名启用的管理员')
    expect(platformUserErrorMessage(new Error('邮箱格式不正确'), '添加账号失败')).toBe('邮箱格式不正确')
    expect(platformUserErrorMessage({ message: '  ' }, '添加账号失败')).toBe('添加账号失败')
    expect(platformUserErrorMessage(undefined, '重置密码失败')).toBe('重置密码失败')
  })
})

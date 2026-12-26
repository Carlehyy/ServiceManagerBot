import type { MemberAvatarRef } from '../../../../../smbot/src/admin/profile-avatar-contract'
import { api, ApiError } from '@/lib/api'

/** 平台账号角色，与服务端 AuthUser.role 一致。 */
export type PlatformRole = 'admin' | 'user'

/** 平台登录账号。与WeLink 入站策略无关，不在这里读取或修改权限策略。 */
export interface PlatformAccount {
  avatarRef?: MemberAvatarRef
  id: number
  username: string
  name: string | null
  email: string | null
  role: PlatformRole
  mustChangePassword: boolean
  enabled: boolean
}

export interface CreatePlatformUserInput {
  username: string
  name: string
  email: string
  role: PlatformRole
}

export interface PlatformUserPasswordResult {
  user: PlatformAccount
  initialPassword: string
}

/** 内置 admin 是服务端的保留账号：不在此页重置或停用（本人经「修改密码」自助维护）。 */
export const RESERVED_ACCOUNT_USERNAME = 'admin'

export function isReservedAccount(account: Pick<PlatformAccount, 'username'>): boolean {
  return account.username === RESERVED_ACCOUNT_USERNAME
}

/**
 * 用户管理页列出的账号：管理员添加的普通成员。保留账号 admin 不是被管理的对象，不占一行；
 * 服务端的列表接口同样不返回它，这里再过滤一次，旧版服务端没重启时页面也不会把它列出来。
 */
export function managedAccounts(users: readonly PlatformAccount[]): PlatformAccount[] {
  return users.filter(account => !isReservedAccount(account))
}

/** 界面上指代一个账号的名称：有姓名时「姓名（工号）」，否则只用工号。 */
export function accountLabel(account: Pick<PlatformAccount, 'username' | 'name'>): string {
  return account.name?.trim() ? `${account.name.trim()}（${account.username}）` : account.username
}

export function listPlatformUsers(): Promise<{ users: PlatformAccount[] }> {
  return api<{ users: PlatformAccount[] }>('GET', '/api/admin/platform-users')
}

export function createPlatformUser(input: CreatePlatformUserInput): Promise<PlatformUserPasswordResult> {
  return api<PlatformUserPasswordResult>('POST', '/api/admin/platform-users', input)
}

export function resetPlatformUserPassword(id: number): Promise<PlatformUserPasswordResult> {
  return api<PlatformUserPasswordResult>('POST', `/api/admin/platform-users/${encodeURIComponent(String(id))}/reset-password`)
}

/** 停用 / 启用：请求体只带 enabled，服务端校验保留账号、本人与最后管理员保护。 */
export function setPlatformUserEnabled(id: number, enabled: boolean): Promise<{ user: PlatformAccount }> {
  return api<{ user: PlatformAccount }>('PATCH', `/api/admin/platform-users/${encodeURIComponent(String(id))}`, { enabled })
}

/** 断网与 5xx 不展示浏览器或服务器英文原文；4xx ApiError 继续透传服务端提示。 */
export function platformUserErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof TypeError || (error instanceof ApiError && error.status >= 500)) return fallback
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.trim()) return message
  }
  return fallback
}

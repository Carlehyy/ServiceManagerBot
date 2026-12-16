import { api, ApiError } from '@/lib/api'

/** 平台登录账号。与消息路由人员名单无关，不在这里读取或修改权限策略。 */
export interface PlatformAccount {
  id: number
  username: string
  name: string | null
  email: string | null
  role: 'admin' | 'user'
  mustChangePassword: boolean
}

export interface CreatePlatformUserInput {
  username: string
  name: string
  email: string
}

export interface PlatformUserPasswordResult {
  user: PlatformAccount
  initialPassword: string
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

/** 断网与 5xx 不展示浏览器或服务器英文原文；4xx ApiError 继续透传服务端提示。 */
export function platformUserErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof TypeError || (error instanceof ApiError && error.status >= 500)) return fallback
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.trim()) return message
  }
  return fallback
}

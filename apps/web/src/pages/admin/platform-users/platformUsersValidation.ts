import type { CreatePlatformUserInput, PlatformRole } from './platformUsersApi'

/**
 * 与现有人员工号规则一致：去首尾空白并归一小写。
 * 这里只做提交前提示，员工是否存在、字段是否合法及工号是否重复均由平台账号接口最终验证。
 */
export const PLATFORM_USERNAME = /^(?:[a-z]00\d{6}|ew3\d{7}|6\d{7}|wx\d{6})$/

export const DEFAULT_PLATFORM_ROLE: PlatformRole = 'user'

export type PlatformUserFormErrors = Partial<Record<keyof CreatePlatformUserInput, string>>

export function normalizePlatformUsername(value: string): string {
  const username = value.trim().toLowerCase()
  return PLATFORM_USERNAME.test(username) ? username : ''
}

export function isPlatformRole(value: unknown): value is PlatformRole {
  return value === 'admin' || value === 'user'
}

export function validatePlatformUser(input: CreatePlatformUserInput): PlatformUserFormErrors {
  const errors: PlatformUserFormErrors = {}
  if (!input.username.trim()) errors.username = '请输入工号'
  else if (!normalizePlatformUsername(input.username)) errors.username = '工号格式不正确，请输入有效的 WeLink 工号'
  if (!input.name.trim()) errors.name = '请输入姓名'
  if (!input.email.trim()) errors.email = '请输入邮箱'
  else if (!/^[^\s@]+@[^\s@]+$/.test(input.email.trim())) errors.email = '请输入有效的邮箱地址'
  // 角色缺省或被篡改成未知值时按普通成员提交不安全：显式报错，由管理员重新选择。
  if (!isPlatformRole(input.role)) errors.role = '请选择账号角色'
  return errors
}

export function normalizePlatformUserInput(input: CreatePlatformUserInput): CreatePlatformUserInput {
  return {
    username: input.username.trim().toLowerCase(),
    name: input.name.trim(),
    email: input.email.trim(),
    role: input.role,
  }
}

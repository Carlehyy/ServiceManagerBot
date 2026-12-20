import type { CreatePlatformUserInput } from './platformUsersApi'

/**
 * 与现有人员工号规则一致：去首尾空白并归一小写。
 * 这里只做提交前提示，员工是否存在、字段是否合法及工号是否重复均由平台账号接口最终验证。
 */
export const PLATFORM_USERNAME = /^(?:[a-z]00\d{6}|ew3\d{7}|6\d{7}|wx\d{6})$/

export type PlatformUserFormErrors = Partial<Record<keyof CreatePlatformUserInput, string>>

export function normalizePlatformUsername(value: string): string {
  const username = value.trim().toLowerCase()
  return PLATFORM_USERNAME.test(username) ? username : ''
}

export function validatePlatformUser(input: CreatePlatformUserInput): PlatformUserFormErrors {
  const errors: PlatformUserFormErrors = {}
  if (!input.username.trim()) errors.username = '请输入工号'
  else if (!normalizePlatformUsername(input.username)) errors.username = '工号格式不正确，请输入有效的 WeLink 工号'
  if (!input.name.trim()) errors.name = '请输入姓名'
  if (!input.email.trim()) errors.email = '请输入邮箱'
  else if (!/^[^\s@]+@[^\s@]+$/.test(input.email.trim())) errors.email = '请输入有效的邮箱地址'
  return errors
}

/**
 * 提交给服务端的账号一律是普通成员：管理员只有系统保留的 admin 一个，表单里没有可选的角色，
 * 这里也不看传入的角色值（服务端对显式的 admin 另有拒绝）。
 */
export function normalizePlatformUserInput(input: CreatePlatformUserInput): CreatePlatformUserInput {
  return {
    username: input.username.trim().toLowerCase(),
    name: input.name.trim(),
    email: input.email.trim(),
    role: 'user',
  }
}

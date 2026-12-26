import type { ProfileAvatar } from '../../../smbot/src/admin/profile-avatar-contract'
import type { AuthUserView } from './api'

/** 显示名校验，与后端 checkDisplayName 同一条规则：trim 后 1~40 个 Unicode 码点，不含控制字符与行/段分隔符。 */
export function profileNameProblem(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return '请输入显示名'
  if (Array.from(trimmed).length > 40) return '显示名最多 40 个字符'
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(trimmed)) return '显示名不能包含换行或控制字符'
  return ''
}

/** 只提交变化的字段。旧账号的姓名可能长于显示名上限，单独换头像时不重写它。 */
export function profilePatch(user: AuthUserView, name: string, avatar: ProfileAvatar) {
  const savedName = user.displayName?.trim() || user.username
  const nameChanged = name.trim() !== savedName
  const avatarChanged = avatar !== (user.avatar?.value ?? null)
  if ((!nameChanged && !avatarChanged) || (nameChanged && profileNameProblem(name))) return null
  return {
    ...(nameChanged && { displayName: name.trim() }),
    ...(avatarChanged && { avatar: { value: avatar, revision: user.avatar?.revision ?? null } }),
  }
}

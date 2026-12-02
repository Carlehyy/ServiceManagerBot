import { ADMIN_PERMISSION_HASHES } from '../../../lib/router'

export const PERMISSION_SECTIONS = [
  { id: 'access', label: '接入范围', hash: ADMIN_PERMISSION_HASHES.accessLists },
  { id: 'people', label: '人员与角色', hash: ADMIN_PERMISSION_HASHES.people },
  { id: 'capabilities', label: '角色能力', hash: ADMIN_PERMISSION_HASHES.roleCapabilities },
  { id: 'push', label: '主动推送', hash: ADMIN_PERMISSION_HASHES.push },
  { id: 'bindings', label: '后台绑定', hash: ADMIN_PERMISSION_HASHES.bindings },
] as const

export type PermissionSection = (typeof PERMISSION_SECTIONS)[number]['id']

export function permissionSectionFromHash(hash: string): PermissionSection | undefined {
  // 旧命令名单已经移除，其书签仍定位到接入范围。
  if (hash === '#users-command-permits') return 'access'
  return PERMISSION_SECTIONS.find(section => section.hash === hash)?.id
}

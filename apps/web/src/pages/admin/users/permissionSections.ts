import { ADMIN_PERMISSION_HASHES } from '../../../lib/router'

/** 权限配置收敛为两个分区：角色配置（能力 + 推送范围）、用户配置（人员名单 + 归属角色 + 后台绑定 + 启用群）。 */
export const PERMISSION_SECTIONS = [
  { id: 'roles', label: '角色配置', hash: ADMIN_PERMISSION_HASHES.roles },
  { id: 'people', label: '用户配置', hash: ADMIN_PERMISSION_HASHES.people },
] as const

export type PermissionSection = (typeof PERMISSION_SECTIONS)[number]['id']

/** 旧五分区锚点全部映射到两个新分区，保留旧书签/旧链接可用。 */
const LEGACY_HASH_SECTION: Record<string, PermissionSection> = {
  [ADMIN_PERMISSION_HASHES.roles]: 'roles',
  [ADMIN_PERMISSION_HASHES.people]: 'people',
  [ADMIN_PERMISSION_HASHES.accessLists]: 'people',
  [ADMIN_PERMISSION_HASHES.roleCapabilities]: 'roles',
  [ADMIN_PERMISSION_HASHES.push]: 'roles',
  [ADMIN_PERMISSION_HASHES.bindings]: 'people',
  '#users-command-permits': 'people',
}

export function permissionSectionFromHash(hash: string): PermissionSection | undefined {
  return LEGACY_HASH_SECTION[hash]
}

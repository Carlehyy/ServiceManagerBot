import { describe, expect, it } from 'vitest'
import { permissionSectionFromHash } from './permissionSections'

describe('权限配置分区深链', () => {
  it.each([
    ['#users-roles', 'roles'],
    ['#users-people', 'people'],
  ])('正式分区锚点 %s 定位到 %s', (hash, section) => {
    expect(permissionSectionFromHash(hash)).toBe(section)
  })

  it.each([
    ['#users-access-lists', 'people'],
    ['#users-role-capabilities', 'roles'],
    ['#users-push', 'roles'],
    ['#users-bindings', 'people'],
    ['#users-command-permits', 'people'],
  ])('旧锚点 %s 兼容映射到 %s', (hash, section) => {
    expect(permissionSectionFromHash(hash)).toBe(section)
  })

  it('不将空锚点或未知锚点误判为已知分区', () => {
    expect(permissionSectionFromHash('')).toBeUndefined()
    expect(permissionSectionFromHash('#unknown')).toBeUndefined()
  })
})

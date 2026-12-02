import { describe, expect, it } from 'vitest'
import { permissionSectionFromHash } from './permissionSections'

describe('权限配置分区深链', () => {
  it.each([
    ['#users-access-lists', 'access'],
    ['#users-people', 'people'],
    ['#users-command-permits', 'access'],
    ['#users-role-capabilities', 'capabilities'],
    ['#users-push', 'push'],
    ['#users-bindings', 'bindings'],
  ])('将 %s 定位到 %s', (hash, section) => {
    expect(permissionSectionFromHash(hash)).toBe(section)
  })

  it('不将空锚点或未知锚点误判为已知分区', () => {
    expect(permissionSectionFromHash('')).toBeUndefined()
    expect(permissionSectionFromHash('#unknown')).toBeUndefined()
  })
})

import { describe, expect, it } from 'vitest'
import { ADMIN_TABS, DEFAULT_ROUTE, isManagedPath, normalizeRoute, resolveRoute } from './router'

describe('管理后台最小路由', () => {
  it('一级路由 path 与顺序与导航约定一致', () => {
    expect(ADMIN_TABS.map(([p, n]) => `${p} ${n}`)).toEqual([
      '/overview 运行总览',
      '/sessions 会话记录',
      '/push 消息推送',
      '/users 用户配置',
      '/roles 角色配置',
      '/assistants 助手配置',
      '/knowledge 知识治理',
      '/system 系统配置',
    ])
  })

  it('默认落在运行总览', () => {
    expect(DEFAULT_ROUTE).toBe('/overview')
  })

  it('现行路径原样识别（支持带查询串）', () => {
    for (const [p] of ADMIN_TABS) {
      expect(normalizeRoute(p)).toBe(p)
      expect(normalizeRoute(`${p}?x=1`)).toBe(p)
    }
  })

  it('消息推送是独立入口且支持直接打开', () => {
    expect(isManagedPath('/push')).toBe(true)
    expect(resolveRoute('/push/', '#users-push')).toBe('/push')
  })

  it('根路径、尾斜杠与未知路径统一归一到运行总览', () => {
    expect(normalizeRoute('/')).toBe('/overview')
    expect(normalizeRoute('/users/')).toBe('/users')
    expect(normalizeRoute('/config')).toBe('/overview')
    expect(normalizeRoute('/api/admin/whatever')).toBe('/overview')
  })

  it('已退役路由重定向：/schedule 回总览，/models 到助手配置（尾斜杠同样处理）', () => {
    expect(normalizeRoute('/schedule')).toBe('/overview')
    expect(normalizeRoute('/schedule/')).toBe('/overview')
    expect(normalizeRoute('/models')).toBe('/assistants')
    expect(normalizeRoute('/models/')).toBe('/assistants')
    expect(isManagedPath('/schedule')).toBe(true)
    expect(isManagedPath('/models')).toBe(true)
    expect(isManagedPath('/users')).toBe(true)
    expect(isManagedPath('/docs')).toBe(false)
    expect(isManagedPath('/api/admin/whatever')).toBe(false)
  })

  it('旧「权限配置」分区锚点映射到现行独立页面（旧书签可达）', () => {
    expect(resolveRoute('/users', '#users-roles')).toBe('/roles')
    expect(resolveRoute('/users', '#users-role-capabilities')).toBe('/roles')
    expect(resolveRoute('/users', '#users-push')).toBe('/roles')
    expect(resolveRoute('/users', '#users-people')).toBe('/users')
    expect(resolveRoute('/users', '#users-access-lists')).toBe('/users')
    expect(resolveRoute('/users', '#users-bindings')).toBe('/users')
    expect(resolveRoute('/users', '#users-command-permits')).toBe('/users')
  })

  it('/users 上的未知或缺失锚点仍落在用户配置；其他路由不受锚点影响', () => {
    expect(resolveRoute('/users')).toBe('/users')
    expect(resolveRoute('/users', '#unknown')).toBe('/users')
    expect(resolveRoute('/users/', '#users-roles')).toBe('/roles')
    expect(resolveRoute('/overview', '#users-roles')).toBe('/overview')
    expect(resolveRoute('/schedule', undefined)).toBe('/overview')
  })
})

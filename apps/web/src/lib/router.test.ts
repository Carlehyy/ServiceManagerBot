import { describe, expect, it } from 'vitest'
import { ADMIN_PERMISSION_LINKS, ADMIN_TABS, DEFAULT_ROUTE, normalizeRoute } from './router'

describe('管理后台最小路由', () => {
  it('7 条路由 path 与顺序与导航约定一致', () => {
    expect(ADMIN_TABS.map(([p, n]) => `${p} ${n}`)).toEqual([
      '/overview 运行总览',
      '/schedule 定时任务',
      '/knowledge 知识治理',
      '/users 权限配置',
      '/sessions 会话记录',
      '/models 模型配置',
      '/system 系统配置',
    ])
  })

  it('权限配置深链使用已约定的五个区块锚点', () => {
    expect(ADMIN_PERMISSION_LINKS).toEqual({
      accessLists: '/users#users-access-lists',
      people: '/users#users-people',
      roleCapabilities: '/users#users-role-capabilities',
      push: '/users#users-push',
      bindings: '/users#users-bindings',
    })
    for (const href of Object.values(ADMIN_PERMISSION_LINKS)) {
      expect(normalizeRoute(new URL(href, 'https://admin.example').pathname)).toBe('/users')
    }
  })

  it('默认落在运行总览', () => {
    expect(DEFAULT_ROUTE).toBe('/overview')
  })

  it('7 条路径原样识别（支持带查询串）', () => {
    for (const [p] of ADMIN_TABS) {
      expect(normalizeRoute(p)).toBe(p)
      expect(normalizeRoute(`${p}?x=1`)).toBe(p)
    }
  })

  it('根路径、尾斜杠与未知路径统一归一到运行总览', () => {
    expect(normalizeRoute('/')).toBe('/overview')
    expect(normalizeRoute('/models/')).toBe('/models')
    expect(normalizeRoute('/config')).toBe('/overview')
    expect(normalizeRoute('/api/admin/whatever')).toBe('/overview')
  })
})

import { describe, expect, it } from 'vitest'
import { ADMIN_TABS, ROUTE_TABS, USER_MANAGEMENT_TABS, routeLabel as routeLabelOf, type RoutePath } from './router'
import { ADMIN_WORKSPACE_PATHS, HIDDEN_ROUTES, NAV_GROUPS, PAGE_SECTIONS, ROUTE_ICONS, USER_MANAGEMENT_NAV_GROUPS, isAdminWorkspaceRoute, sectionsOf } from './nav'
import { searchableTabs } from '@/components/global-search'

describe('侧栏导航结构', () => {
  it('分组标签与各组页面顺序', () => {
    expect(NAV_GROUPS.map(group => [group.label, group.paths])).toEqual([
      ['服务', ['/map', '/digital-employee', '/todo']],
      ['共享', ['/community', '/knowledge', '/apps']],
      ['配置', ['/users', '/smart-routing', '/assistants', '/models', '/integrations']],
    ])
  })

  it('管理员工作区只有账号、反馈与知识管理三组入口，不带入平台业务导航', () => {
    expect(USER_MANAGEMENT_NAV_GROUPS).toEqual([
      { label: '账号管理', paths: ['/admin/users'] },
      { label: '反馈管理', paths: ['/admin/feedback'] },
      { label: '知识管理', paths: ['/admin/knowledge'] },
    ])
    const platformPaths = NAV_GROUPS.flatMap(group => group.paths)
    const managementPaths = USER_MANAGEMENT_NAV_GROUPS.flatMap(group => group.paths)
    expect(managementPaths).toEqual(USER_MANAGEMENT_TABS.map(([path]) => path))
    for (const path of managementPaths) expect(platformPaths).not.toContain(path)
    // 外部集成只属于平台工作区：仍在「配置」分组，且仍是平台侧栏可达的一级路由。
    expect(NAV_GROUPS.find(group => group.label === '配置')!.paths).toContain('/integrations')
    expect(ADMIN_TABS.map(([path]) => path)).toContain('/integrations')
  })

  it('管理员工作区判断覆盖全部管理页面，平台页面一律不算', () => {
    expect(ADMIN_WORKSPACE_PATHS).toEqual(['/admin/users', '/admin/feedback', '/admin/knowledge'])
    for (const [path] of USER_MANAGEMENT_TABS) expect(isAdminWorkspaceRoute(path)).toBe(true)
    for (const [path] of ADMIN_TABS) expect(isAdminWorkspaceRoute(path)).toBe(false)
  })

  it('现行页面要么在侧栏、要么在隐藏清单，两边不重复也不遗漏', () => {
    const all: readonly RoutePath[] = ADMIN_TABS.map(([path]) => path)
    const inSidebar = NAV_GROUPS.flatMap(group => group.paths)
    expect(new Set(inSidebar).size).toBe(inSidebar.length)
    for (const path of all) expect(inSidebar.includes(path) !== HIDDEN_ROUTES.includes(path)).toBe(true)
    for (const path of [...inSidebar, ...HIDDEN_ROUTES]) expect(all).toContain(path)
  })

  it('页内分区：只有待办事项保留子项，id 在页面内唯一', () => {
    expect(Object.keys(PAGE_SECTIONS)).toEqual(['/todo'])
    for (const sections of Object.values(PAGE_SECTIONS)) {
      const ids = sections!.map(item => item.id)
      expect(new Set(ids).size).toBe(ids.length)
      for (const item of sections!) expect(item.label.length).toBeGreaterThan(0)
    }
    expect(sectionsOf('/todo').map(item => [item.id, item.label])).toEqual([['projects', '项目清单'], ['calendar', '日历展示']])
    expect(sectionsOf('/digital-employee')).toEqual([])
  })

  it('开放社区不配侧栏二级菜单：三个模块在页内用标签切换', () => {
    expect(sectionsOf('/community')).toEqual([])
  })

  it('没有分区的页面返回稳定的空数组', () => {
    for (const [path] of ADMIN_TABS) {
      if (path in PAGE_SECTIONS) continue
      const first = sectionsOf(path)
      expect(first).toEqual([])
      expect(sectionsOf(path)).toBe(first)
    }
  })

  it('每个现行路由都有图标', () => {
    for (const [path] of ROUTE_TABS) expect(ROUTE_ICONS[path]).toBeTruthy()
  })

  it('平台全局搜索范围保持不变，只有 admin 增加管理员工作区的入口', () => {
    expect(searchableTabs('user')).toEqual(ADMIN_TABS)
    expect(searchableTabs()).toEqual(ADMIN_TABS)
    expect(searchableTabs('admin')).toEqual([...ADMIN_TABS, ...USER_MANAGEMENT_TABS])
    expect(searchableTabs('user').map(([path]) => path)).not.toContain('/admin/feedback')
    expect(searchableTabs('admin').map(([path]) => path)).toEqual(expect.arrayContaining(['/admin/users', '/admin/feedback', '/admin/knowledge']))
  })

  it('管理员的共享知识库与管理员工作区之外的「知识治理」是两个页面：入口名不混用', () => {
    expect(routeLabelOf('/admin/knowledge')).toBe('知识治理')
    expect(ROUTE_ICONS['/admin/knowledge']).toBeTruthy()
    expect(ROUTE_ICONS['/admin/knowledge']).not.toBe(ROUTE_ICONS['/knowledge'])
    expect(isAdminWorkspaceRoute('/admin/knowledge')).toBe(true)
    expect(isAdminWorkspaceRoute('/knowledge')).toBe(false)
    expect(NAV_GROUPS.flatMap(group => group.paths)).not.toContain('/admin/knowledge')
    expect(USER_MANAGEMENT_NAV_GROUPS.flatMap(group => group.paths)).not.toContain('/knowledge')
    expect(HIDDEN_ROUTES).not.toContain('/admin/knowledge')
  })
})

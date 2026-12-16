import { describe, expect, it } from 'vitest'
import { ADMIN_TABS, type RoutePath } from './router'
import { HIDDEN_ROUTES, NAV_GROUPS, PAGE_SECTIONS, ROUTE_ICONS, sectionsOf } from './nav'

describe('侧栏导航结构', () => {
  it('分组标签与各组页面顺序', () => {
    expect(NAV_GROUPS.map(group => [group.label, group.paths])).toEqual([
      ['服务', ['/map', '/digital-employee', '/todo']],
      ['共享', ['/community']],
      ['知识治理', ['/knowledge']],
      ['配置', ['/users', '/assistants', '/integrations']],
    ])
  })

  it('现行页面要么在侧栏、要么在隐藏清单，两边不重复也不遗漏', () => {
    const all: readonly RoutePath[] = ADMIN_TABS.map(([path]) => path)
    const inSidebar = NAV_GROUPS.flatMap(group => group.paths)
    expect(new Set(inSidebar).size).toBe(inSidebar.length)
    for (const path of all) expect(inSidebar.includes(path) !== HIDDEN_ROUTES.includes(path)).toBe(true)
    for (const path of [...inSidebar, ...HIDDEN_ROUTES]) expect(all).toContain(path)
  })

  it('页内分区：只有带子项的三个页面有分区，id 在页面内唯一', () => {
    expect(Object.keys(PAGE_SECTIONS).sort()).toEqual(['/community', '/digital-employee', '/todo'])
    for (const sections of Object.values(PAGE_SECTIONS)) {
      const ids = sections!.map(item => item.id)
      expect(new Set(ids).size).toBe(ids.length)
      for (const item of sections!) expect(item.label.length).toBeGreaterThan(0)
    }
    expect(sectionsOf('/todo').map(item => [item.id, item.label])).toEqual([['projects', '项目清单'], ['calendar', '日历展示']])
    expect(sectionsOf('/digital-employee').map(item => item.label)).toEqual(['定时任务', '资料空间'])
    expect(sectionsOf('/community').map(item => item.label)).toEqual(['热点话题速览', '优秀实践分享', '优化意见反馈'])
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
    for (const [path] of ADMIN_TABS) expect(ROUTE_ICONS[path]).toBeTruthy()
  })
})

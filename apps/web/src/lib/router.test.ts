import { describe, expect, it } from 'vitest'
import { ADMIN_TABS, DEFAULT_ROUTE, USER_MANAGEMENT_TABS, defaultRouteForRole, isManagedPath, needsAnchorNotify, normalizeRoute, resolveAuthorizedLocation, resolveNav, routeLabel } from './router'

const at = (url: string) => {
  const { pathname, search, hash } = new URL(url, 'http://127.0.0.1')
  return { pathname, search, hash }
}

describe('管理后台最小路由', () => {
  it('超级助理设置在成员工作区可直达、刷新和返回，管理员不能进入', () => {
    const settings = at('/personal-assistant')
    expect(resolveNav(settings, at('/todo'), 'user')).toMatchObject({ type: 'push', route: settings.pathname })
    expect(resolveAuthorizedLocation(settings, 'user').url).toBe(settings.pathname)
    expect(resolveNav(settings, settings, 'user').type).toBe('unchanged')
    expect(resolveAuthorizedLocation(settings, 'admin')).toMatchObject({
      url: '/admin/users', redirect: { requiredRole: 'user', requestedUrl: settings.pathname },
    })
    expect(routeLabel('/personal-assistant')).toBe('超级助理设置')
    expect(ADMIN_TABS.map(([path]) => path)).not.toContain(settings.pathname)
  })

  it('画像仅从成员账户菜单进入，刷新可恢复，管理员深链回账号管理', () => {
    expect(normalizeRoute('/user-portrait', 'user')).toBe('/user-portrait')
    expect(normalizeRoute('/user-portrait', 'admin')).toBe('/admin/users')
    expect(routeLabel('/user-portrait')).toBe('用户画像')
    expect(ADMIN_TABS.map(([path]) => path)).not.toContain('/user-portrait')
  })

  it('一级路由 path 与顺序与导航约定一致', () => {
    expect(ADMIN_TABS.map(([p, n]) => `${p} ${n}`)).toEqual([
      '/map 运营看板',
      '/digital-employee 数字员工',
      '/todo 日程管理',
      '/notes 个人笔记',
      '/community 开放社区',
      '/knowledge 知识治理',
      '/apps 轻量应用',
      '/smart-routing 事件中枢',
      '/assistants 助手管理',
      '/models 模型配置',
      '/integrations 外部集成',
      '/sessions 会话记录',
      '/push 消息推送',
    ])
  })

  it('管理员工作区有五个独立入口', () => {
    expect(USER_MANAGEMENT_TABS).toEqual([['/admin/users', '用户管理'], ['/admin/feedback', '用户反馈'], ['/admin/operations', '平台运行'], ['/admin/knowledge', '知识治理'], ['/admin/team/login', '登录页面'], ['/admin/team/map', '作战地图'], ['/admin/team/hot-topics', '热点话题'], ['/admin/team/practices', '实践话题'], ['/admin/team/materials', '实用资料'], ['/admin/team/plugins', '插件市场']])
    expect(defaultRouteForRole('admin')).toBe('/admin/users')
    expect(defaultRouteForRole('user')).toBe('/map')
  })

  it('旧团队配置书签、站内链接和历史记录都落到相应独立页面，普通成员不可进入', () => {
    for (const [old, route] of [
      ['/admin/team', '/admin/team/login'],
      ['/admin/team#login', '/admin/team/login'],
      ['/admin/team#map', '/admin/team/map'],
      ['/admin/team/#map', '/admin/team/map'],
    ]) {
      expect(isManagedPath(at(old).pathname)).toBe(true)
      for (const url of [old, route]) {
        expect(resolveAuthorizedLocation(at(url), 'admin')).toEqual({ route, url: route, section: '' })
        expect(resolveNav(at(url), at('/admin/users'), 'admin')).toEqual({ type: 'push', route, url: route, section: '' })
        const denied = { route: '/map', url: '/map', section: '', redirect: { requiredRole: 'admin', requestedUrl: url } }
        expect(resolveAuthorizedLocation(at(url), 'user')).toEqual(denied)
        expect(resolveNav(at(url), at('/todo'), 'user')).toEqual({ type: 'push', ...denied })
      }
    }
    expect(resolveAuthorizedLocation(at('/admin/team?from=old#map'), 'admin').url).toBe('/admin/team/map?from=old')
  })

  it('默认落在运营看板；已认证 admin 从根路径进入用户管理', () => {
    expect(DEFAULT_ROUTE).toBe('/map')
    expect(normalizeRoute('/')).toBe('/map')
    expect(normalizeRoute('/', 'user')).toBe('/map')
    expect(normalizeRoute('/', 'admin')).toBe('/admin/users')
  })

  it('现行路径原样识别（支持带查询串）', () => {
    for (const [p] of ADMIN_TABS) {
      expect(normalizeRoute(p)).toBe(p)
      expect(normalizeRoute(`${p}?x=1`)).toBe(p)
    }
  })

  it('管理地址在身份未知时保留；确定角色后分流：admin 五个页面都可达，普通用户的管理深链归平台', () => {
    expect(normalizeRoute('/admin')).toBe('/admin/users')
    expect(normalizeRoute('/admin/users')).toBe('/admin/users')
    expect(normalizeRoute('/admin/feedback')).toBe('/admin/feedback')
    expect(normalizeRoute('/admin/team', 'admin')).toBe('/admin/team/login')
    expect(normalizeRoute('/admin/team', 'user')).toBe('/map')
    expect(normalizeRoute('/admin/knowledge')).toBe('/admin/knowledge')
    expect(normalizeRoute('/admin', 'admin')).toBe('/admin/users')
    expect(normalizeRoute('/admin/users/', 'admin')).toBe('/admin/users')
    expect(normalizeRoute('/admin/feedback/', 'admin')).toBe('/admin/feedback')
    expect(normalizeRoute('/admin/knowledge', 'admin')).toBe('/admin/knowledge')
    expect(normalizeRoute('/admin/knowledge/', 'admin')).toBe('/admin/knowledge')
    expect(normalizeRoute('/admin', 'user')).toBe('/map')
    expect(normalizeRoute('/admin/users', 'user')).toBe('/map')
    expect(normalizeRoute('/admin/users/', 'user')).toBe('/map')
    expect(normalizeRoute('/admin/operations', 'user')).toBe('/map')
    expect(normalizeRoute('/admin/operations', 'admin')).toBe('/admin/operations')
    expect(normalizeRoute('/admin/feedback', 'user')).toBe('/map')
    expect(normalizeRoute('/admin/feedback/', 'user')).toBe('/map')
    expect(normalizeRoute('/admin/team/plugins', 'user')).toBe('/map')
    expect(normalizeRoute('/admin/team/plugins', 'admin')).toBe('/admin/team/plugins')
    expect(normalizeRoute('/admin/knowledge', 'user')).toBe('/map')
    expect(normalizeRoute('/admin/knowledge/', 'user')).toBe('/map')
  })

  it('admin 只在管理员工作区内活动：平台深链、旧地址与未知路径都回用户管理并丢弃旧锚点', () => {
    // 外部集成是平台工作区页面，管理员地址进入时同样回用户管理。
    expect(normalizeRoute('/integrations', 'admin')).toBe('/admin/users')
    expect(resolveAuthorizedLocation(at('/integrations?from=sidebar'), 'admin')).toEqual({
      route: '/admin/users', url: '/admin/users', section: '',
      redirect: { requiredRole: 'user', requestedUrl: '/integrations?from=sidebar' },
    })
    for (const p of ['/map', '/users', '/models', '/integrations', '/push', '/sessions', '/overview', '/roles', '/schedule', '/config']) {
      expect(normalizeRoute(p, 'admin')).toBe('/admin/users')
    }
    expect(resolveAuthorizedLocation(at('/users?from=bookmark#users-people'), 'admin')).toEqual({
      route: '/admin/users', url: '/admin/users', section: '',
      redirect: { requiredRole: 'user', requestedUrl: '/users?from=bookmark#users-people' },
    })
    // 管理员工作区的另一个页面原样可达，锚点保留。
    expect(resolveAuthorizedLocation(at('/admin/feedback?status=pending'), 'admin')).toEqual({
      route: '/admin/feedback', url: '/admin/feedback?status=pending', section: '',
    })
    // 共享知识库同属管理员工作区；管理员的深链停在原页，不会因为像平台页面而被送回用户管理。
    expect(normalizeRoute('/knowledge', 'admin')).toBe('/admin/users')
    expect(resolveAuthorizedLocation(at('/admin/knowledge?from=sidebar#grants'), 'admin')).toEqual({
      route: '/admin/knowledge', url: '/admin/knowledge?from=sidebar#grants', section: 'grants',
    })
  })

  it('平台用户不受影响：平台页面地址原样可达，旧地址照常映射', () => {
    for (const [p] of ADMIN_TABS) expect(normalizeRoute(p, 'user')).toBe(p)
    expect(normalizeRoute('/overview', 'user')).toBe('/map')
    expect(normalizeRoute('/roles', 'user')).toBe('/assistants')
    expect(normalizeRoute('/models', 'user')).toBe('/models')
  })

  it('根路径、尾斜杠与未知路径统一归一到运营看板', () => {
    expect(normalizeRoute('/')).toBe('/map')
    expect(normalizeRoute('/users/')).toBe('/assistants')
    expect(normalizeRoute('/config')).toBe('/map')
    expect(normalizeRoute('/api/admin/whatever')).toBe('/map')
  })

  it('已下线页面重定向：运行总览、系统配置回运营看板，角色配置到助手管理（尾斜杠同样处理）', () => {
    expect(normalizeRoute('/overview')).toBe('/map')
    expect(normalizeRoute('/system/')).toBe('/map')
    expect(normalizeRoute('/roles')).toBe('/assistants')
    expect(normalizeRoute('/roles/')).toBe('/assistants')
  })

  it('更早退役的路由：/schedule 回运营看板，/models 恢复独立页面', () => {
    expect(normalizeRoute('/schedule')).toBe('/map')
    expect(normalizeRoute('/schedule/')).toBe('/map')
    expect(normalizeRoute('/models')).toBe('/models')
    expect(normalizeRoute('/models/')).toBe('/models')
  })

  it('现行与旧路由都由壳子接管，其余路径交给浏览器', () => {
    expect(isManagedPath('/push')).toBe(true)
    expect(isManagedPath('/users')).toBe(true)
    expect(isManagedPath('/roles')).toBe(true)
    expect(isManagedPath('/schedule')).toBe(true)
    expect(isManagedPath('/models')).toBe(true)
    expect(isManagedPath('/')).toBe(true)
    expect(isManagedPath('/admin')).toBe(true)
    expect(isManagedPath('/admin/users')).toBe(true)
    expect(isManagedPath('/admin/feedback')).toBe(true)
    expect(isManagedPath('/admin/knowledge')).toBe(true)
    expect(isManagedPath('/docs')).toBe(false)
    expect(isManagedPath('/api/admin/whatever')).toBe(false)
  })

  it('routeLabel 给出路由的显示名称', () => {
    expect(routeLabel('/map')).toBe('运营看板')
    expect(routeLabel('/smart-routing')).toBe('事件中枢')
    expect(routeLabel('/admin/users')).toBe('用户管理')
    expect(routeLabel('/admin/feedback')).toBe('用户反馈')
    expect(routeLabel('/admin/knowledge')).toBe('知识治理')
    expect(routeLabel('/knowledge')).toBe('知识治理')
  })
})

describe('站内导航落点', () => {
  it('同页锚点交给浏览器原生滚动，不改写地址', () => {
    expect(resolveNav(at('/todo#calendar'), at('/todo'))).toEqual({ type: 'native' })
    expect(resolveNav(at('/todo#calendar'), at('/todo#projects'))).toEqual({ type: 'native' })
  })

  it('跨页带锚点：保留锚点并记下落点分区', () => {
    expect(resolveNav(at('/todo#calendar'), at('/map'))).toEqual({ type: 'push', url: '/todo#calendar', route: '/todo', section: 'calendar' })
  })

  it('旧通道与角色书签保留查询参数，丢弃旧锚点，直达我的通道', () => {
    for (const old of ['/users', '/users/#channels', '/users#users-people', '/roles#new']) {
      const next = { route: '/assistants', url: '/assistants#channels', section: 'channels' }
      expect(resolveAuthorizedLocation(at(old), 'user')).toEqual(next)
      expect(resolveNav(at(old), at('/assistants'), 'user')).toEqual({ type: 'push', ...next })
      expect(resolveNav(at(old), at(next.url), 'user')).toEqual({ type: 'unchanged' })
    }
    expect(resolveAuthorizedLocation(at('/users?from=bookmark#users-people'), 'user').url).toBe('/assistants?from=bookmark#channels')
  })

  it('同页再点入口：清掉分区锚点；地址不变时不新增历史记录', () => {
    expect(resolveNav(at('/todo'), at('/todo#calendar'))).toEqual({ type: 'push', url: '/todo', route: '/todo', section: '' })
    expect(resolveNav(at('/todo'), at('/todo'))).toEqual({ type: 'unchanged' })
  })

  it('只在确定角色且链接需要另一角色时说明去向，保留原链接供切换账号后打开', () => {
    const request = '/admin/feedback?status=pending#inbox'
    expect(resolveAuthorizedLocation(at(request))).toEqual({ route: '/admin/feedback', url: request, section: 'inbox' })
    expect(resolveNav(at(request), at('/map'), 'user')).toEqual({
      type: 'unchanged', redirect: { requiredRole: 'admin', requestedUrl: request },
    })
    expect(resolveAuthorizedLocation(at('/'), 'admin').redirect).toBeUndefined()
    expect(resolveAuthorizedLocation(at('/obsolete-page'), 'admin').redirect).toBeUndefined()
    expect(resolveAuthorizedLocation(at('/admin/team#map'), 'admin').redirect).toBeUndefined()
  })

  it('程序导航落点仍是当前页时要通知页面同步锚点；跨页、原生锚点与地址不变都不需要', () => {
    // 同页再点入口会清掉锚点，页面不重新挂载，只能靠锚点事件跟上（页内标签回到默认）。
    expect(needsAnchorNotify(resolveNav(at('/community'), at('/community#feedback')), at('/community#feedback'))).toBe(true)
    expect(needsAnchorNotify(resolveNav(at('/todo'), at('/todo#calendar')), at('/todo#calendar'))).toBe(true)
    // 跨页由页面挂载时读地址栏初值。
    expect(needsAnchorNotify(resolveNav(at('/todo#calendar'), at('/map')), at('/map'))).toBe(false)
    expect(needsAnchorNotify(resolveNav(at('/map'), at('/todo#calendar')), at('/todo#calendar'))).toBe(false)
    // 同页锚点交给浏览器（会触发 hashchange），地址不变则什么都不做。
    expect(needsAnchorNotify(resolveNav(at('/todo#calendar'), at('/todo')), at('/todo'))).toBe(false)
    expect(needsAnchorNotify(resolveNav(at('/todo'), at('/todo')), at('/todo'))).toBe(false)
  })

  it('跨页保留查询串', () => {
    expect(resolveNav(at('/sessions?person=x'), at('/map'))).toEqual({ type: 'push', url: '/sessions?person=x', route: '/sessions', section: '' })
  })

  it('旧地址映射到现行路由时丢弃旧锚点；落点与当前一致时不动地址', () => {
    expect(resolveNav(at('/roles'), at('/map'))).toEqual({ type: 'push', url: '/assistants#channels', route: '/assistants', section: 'channels' })
    expect(resolveNav(at('/system#runtime'), at('/todo'))).toEqual({ type: 'push', url: '/map', route: '/map', section: '' })
    expect(resolveNav(at('/system#runtime'), at('/map'))).toEqual({ type: 'unchanged' })
  })

  it('非 admin 点击或回退到管理深链时归平台，不保留管理锚点', () => {
    for (const requestedUrl of ['/admin/users#accounts', '/admin/feedback', '/admin/knowledge']) {
      const redirect = { requiredRole: 'admin', requestedUrl }
      const landing = { route: '/map', url: '/map', section: '', redirect }
      expect(resolveAuthorizedLocation(at(requestedUrl), 'user')).toEqual(landing)
      expect(resolveNav(at(requestedUrl), at('/users'), 'user')).toEqual({ type: 'push', ...landing })
      expect(resolveNav(at(requestedUrl), at('/map'), 'user')).toEqual({ type: 'unchanged', redirect })
    }
  })

  it('admin 点击或回退到平台页面链接时不离开管理员工作区；两个工作区之间正常切换', () => {
    for (const requestedUrl of ['/users#users-people', '/map', '/knowledge', '/integrations']) {
      const redirect = { requiredRole: 'user', requestedUrl }
      expect(resolveNav(at(requestedUrl), at('/admin/users'), 'admin')).toEqual({ type: 'unchanged', redirect })
      expect(resolveNav(at(requestedUrl), at('/admin/knowledge'), 'admin')).toEqual({
        type: 'push', url: '/admin/users', route: '/admin/users', section: '', redirect,
      })
    }
    expect(resolveNav(at('/admin/feedback'), at('/admin/users'), 'admin')).toEqual({ type: 'push', url: '/admin/feedback', route: '/admin/feedback', section: '' })
    expect(resolveNav(at('/admin/users'), at('/admin/feedback'), 'admin')).toEqual({ type: 'push', url: '/admin/users', route: '/admin/users', section: '' })
    // 共享知识库是管理员工作区的第三个页面；成员侧的知识治理不是管理员页面，点它回到用户管理。
    expect(resolveNav(at('/admin/knowledge'), at('/admin/users'), 'admin')).toEqual({ type: 'push', url: '/admin/knowledge', route: '/admin/knowledge', section: '' })
    expect(resolveNav(at('/admin/feedback'), at('/admin/knowledge'), 'admin')).toEqual({ type: 'push', url: '/admin/feedback', route: '/admin/feedback', section: '' })
  })

  it('认证入口按角色替换根路径落点并保留查询串', () => {
    expect(resolveAuthorizedLocation(at('/?from=login'), 'admin')).toEqual({ route: '/admin/users', url: '/admin/users?from=login', section: '' })
    expect(resolveAuthorizedLocation(at('/?from=login'), 'user')).toEqual({ route: '/map', url: '/map?from=login', section: '' })
  })
})

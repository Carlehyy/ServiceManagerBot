import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AUTH_ROLE_LABELS } from '@/lib/api'
import { AppSidebar } from '@/components/app-sidebar'
import { GlobalSearch } from '@/components/global-search'
import { AccountMenu } from '@/components/account-menu'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Item, ItemContent, ItemGroup, ItemTitle } from '@/components/ui/item'
import { Kbd } from '@/components/ui/kbd'
import { SidebarProvider } from '@/components/ui/sidebar'
import { Spinner } from '@/components/ui/spinner'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'

/** 新增 shadcn 组件的静态渲染回归：data-slot、可访问名称与折叠语义在 node 环境即可锁定。 */
describe('基础组件', () => {
  it('Spinner 提供状态语义与加载标签', () => {
    const html = renderToStaticMarkup(createElement(Spinner))
    expect(html).toContain('role="status"')
    expect(html).toContain('aria-label="加载中"')
    expect(html).toContain('animate-spin')
  })

  it('Kbd 渲染真正的 kbd 元素', () => {
    const html = renderToStaticMarkup(createElement(Kbd, null, 'Ctrl K'))
    expect(html).toContain('<kbd')
    expect(html).toContain('data-slot="kbd"')
    expect(html).toContain('Ctrl K')
  })

  it('Empty 组合：图标、标题、描述与操作区', () => {
    const html = renderToStaticMarkup(createElement(Empty, null,
      createElement(EmptyHeader, null,
        createElement(EmptyMedia, { variant: 'icon' }, createElement('span', null, 'icon')),
        createElement(EmptyTitle, null, '暂无数据'),
        createElement(EmptyDescription, null, '稍后再试'),
      ),
      createElement(EmptyContent, null, createElement('span', null, '操作')),
    ))
    for (const slot of ['empty-header', 'empty-icon', 'empty-title', 'empty-description', 'empty-content']) {
      expect(html).toContain(`data-slot="${slot}"`)
    }
    expect(html).toContain('data-variant="icon"')
    expect(html).toContain('暂无数据')
  })

  it('Breadcrumb 提供导航地标与当前页标记', () => {
    const html = renderToStaticMarkup(createElement(Breadcrumb, null,
      createElement(BreadcrumbList, null,
        createElement(BreadcrumbItem, null, '管理工作区'),
        createElement(BreadcrumbSeparator),
        createElement(BreadcrumbItem, null, createElement(BreadcrumbPage, null, '作战地图')),
      ),
    ))
    expect(html).toContain('aria-label="面包屑"')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('data-slot="breadcrumb-separator"')
  })

  it('Collapsible：关闭时内容容器隐藏且卸载子节点；展开后渲染内容', () => {
    const closed = renderToStaticMarkup(createElement(Collapsible, null,
      createElement(CollapsibleTrigger, null, '展开'),
      createElement(CollapsibleContent, null, '内容'),
    ))
    expect(closed).toContain('aria-expanded="false"')
    expect(closed).toContain('data-slot="collapsible-content"')
    expect(closed).toContain('hidden=""')
    expect(closed).not.toContain('内容</div>')
    const open = renderToStaticMarkup(createElement(Collapsible, { defaultOpen: true },
      createElement(CollapsibleTrigger, null, '收起'),
      createElement(CollapsibleContent, null, '内容'),
    ))
    expect(open).toContain('aria-expanded="true"')
    expect(open).toContain('内容')
    expect(open).not.toContain('hidden=""')
  })

  it('ToggleGroup 单选：单选组语义，选中项 aria-checked 与 on 状态', () => {
    const html = renderToStaticMarkup(createElement(ToggleGroup, { type: 'single', value: 'all' },
      createElement(ToggleGroupItem, { value: 'all' }, '全部'),
      createElement(ToggleGroupItem, { value: 'assigned' }, '非游客'),
    ))
    expect(html).toContain('role="radiogroup"')
    expect(html).toContain('data-slot="toggle-group-item"')
    expect(html).toContain('aria-checked="true"')
    expect(html).toContain('aria-checked="false"')
    expect(html).toContain('data-state="on"')
  })

  it('Field：标签关联控件，错误带 alert 语义与 invalid 标记', () => {
    const html = renderToStaticMarkup(createElement(Field, { 'data-invalid': true } as any,
      createElement(FieldLabel, { htmlFor: 'field-a' }, '名称'),
      createElement(Input, { id: 'field-a', 'aria-invalid': true }),
      createElement(FieldDescription, null, '说明'),
      createElement(FieldError, null, '必填'),
    ))
    expect(html).toContain('data-slot="field"')
    expect(html).toContain('data-invalid="true"')
    expect(html).toContain('<label')
    expect(html).toContain('for="field-a"')
    expect(html).toContain('id="field-a"')
    expect(html).toContain('role="alert"')
    expect(html).toContain('必填')
  })

  it('InputGroup：输入控件与附加物共享一个分组', () => {
    const html = renderToStaticMarkup(createElement(InputGroup, null,
      createElement(InputGroupAddon, null, createElement('span', null, '@')),
      createElement(InputGroupInput, { id: 'group-a', placeholder: '搜索' }),
    ))
    expect(html).toContain('role="group"')
    expect(html).toContain('data-slot="input-group-addon"')
    expect(html).toContain('data-slot="input-group-control"')
    expect(html).toContain('id="group-a"')
  })

  it('Avatar 没有图片时显示回退文本；Item 组保留列表语义', () => {
    const avatar = renderToStaticMarkup(createElement(Avatar, { 'aria-hidden': true },
      createElement(AvatarFallback, null, '张'),
    ))
    expect(avatar).toContain('data-slot="avatar"')
    expect(avatar).toContain('>张</span>')
    expect(avatar).toContain('aria-hidden="true"')
    const items = renderToStaticMarkup(createElement(ItemGroup, null,
      createElement(Item, null, createElement(ItemContent, null, createElement(ItemTitle, null, '条目'))),
    ))
    expect(items).toContain('role="list"')
    expect(items).toContain('role="listitem"')
  })
})

describe('应用外壳', () => {
  const sidebar = (props: Partial<Parameters<typeof AppSidebar>[0]>) => renderToStaticMarkup(createElement(SidebarProvider, null,
    createElement(AppSidebar, {
      route: '/map',
      navigate: () => {},
      ...props,
    }),
  ))

  it('侧栏：三个分组、八个页面入口与当前页 aria-current；隐藏与已下线页面不出现', () => {
    const html = sidebar({ route: '/map' })
    for (const label of ['作战地图', '数字员工', '待办事项', '开放社区', '知识治理', '消息路由', '助手管理', '外部集成']) {
      expect(html).toContain(label)
    }
    for (const group of ['服务', '共享', '配置']) expect(html).toContain(`aria-label="${group}"`)
    expect(html.match(/data-slot="sidebar-group"/g)).toHaveLength(3)
    expect(html).toContain('data-variant="inset"')
    // 会话记录、消息推送只经全局搜索进入；用户配置、角色配置、系统配置、运行总览已改名或下线。
    for (const gone of ['会话记录', '消息推送', '用户配置', '角色配置', '系统配置', '运行总览', '拓展']) {
      expect(html).not.toContain(gone)
    }
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).toContain('data-slot="sidebar-menu-button"')
    expect(html).toContain('外观主题')
    expect(html).toContain('aria-label="切换主题"')
    expect(html).not.toContain('修改密码')
    expect(html).not.toContain('退出登录')
  })

  it('两个工作区之间不设切换入口：平台侧栏没有账号管理，管理员侧栏没有返回平台入口；两边都保留主题切换', () => {
    // admin 访问平台地址会被路由送回用户管理（见 router.ts），平台侧栏只属于平台用户。
    const platformHtml = sidebar({ route: '/map' })
    expect(platformHtml).not.toContain('账号管理')
    expect(platformHtml).not.toContain('返回平台工作区')
    expect(platformHtml).not.toContain('用户管理')
    expect(platformHtml).toContain('外观主题')
    expect(sidebar({ route: '/admin/users' })).not.toContain('返回平台工作区')
    expect(sidebar({ route: '/admin/users' })).toContain('外观主题')
  })

  it('管理员工作区只有用户管理：不提供平台页面入口，账户操作统一在顶栏账户菜单', () => {
    const html = sidebar({ route: '/admin/users' })
    expect(html).toContain('aria-label="管理员工作区导航"')
    expect(html).toContain('账号管理')
    expect(html).toContain('用户管理')
    expect(html).not.toContain('返回平台工作区')
    for (const platformEntry of ['作战地图', '数字员工', '待办事项', '开放社区', '知识治理', '消息路由', '助手管理', '外部集成']) {
      expect(html).not.toContain(`>${platformEntry}</span>`)
    }
    // 修改密码、退出登录与角色说明已迁到顶栏的账户菜单，侧栏不再重复
    for (const moved of ['修改密码', '退出登录', '平台管理员']) expect(html).not.toContain(moved)
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).toContain('外观主题')
  })

  it('侧栏：只展开当前页所在父级的二级菜单，并高亮所在分区', () => {
    const html = sidebar({ route: '/todo', section: 'calendar' })
    expect(html).toContain('href="/todo#projects"')
    expect(html).toContain('href="/todo#calendar"')
    expect(html).not.toContain('定时任务')
    expect(html).not.toContain('热点话题速览')
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html.match(/aria-current="location"/g)).toHaveLength(1)
    expect(html).toContain('<a href="/todo#calendar" aria-current="location"')
    expect(html).toContain('aria-controls="nav-sub-todo"')
    expect(html).toContain('id="nav-sub-todo"')
    expect(html).toContain('aria-expanded="true"')
    expect(html.match(/<button(?=[^>]*aria-controls="nav-sub-)[^>]*aria-expanded="false"[^>]*>/g)).toHaveLength(2)
    expect(html).toContain('aria-label="收起待办事项"')
    expect(html).toContain('aria-label="展开数字员工"')
    // 地址栏没有分区时不高亮任何二级菜单
    expect(sidebar({ route: '/todo' }).match(/aria-current="location"/g)).toBeNull()
  })

  it('账户入口显示显示名，未设置时回退登录名', () => {
    const account = (displayName?: string) => renderToStaticMarkup(createElement(AccountMenu, {
      user: { username: 'admin', role: 'admin', displayName, mustChangePassword: false },
      onProfile: () => {}, onPassword: () => {}, onLogout: () => {},
    }))
    expect(account('值班同事')).toContain('aria-label="账户菜单，值班同事"')
    expect(account()).toContain('aria-label="账户菜单，admin"')
    // 头像取显示名首字；入口是 Radix 菜单触发器，菜单内容在 Portal 中、关闭时不渲染。
    expect(account('值班同事')).toContain('>值</span>')
    expect(account()).toContain('>A</span>')
    expect(account()).toContain('data-slot="dropdown-menu-trigger"')
    expect(account()).toContain('aria-haspopup="menu"')
    expect(account()).not.toContain('data-slot="dropdown-menu-content"')
  })

  it('账户菜单入口标注角色：管理员显示平台管理员，普通账号显示平台用户', () => {
    // 角色说明从侧栏底部账号卡迁到这里；菜单内容在 Portal 中，这里只锁定入口与角色常量。
    expect(AUTH_ROLE_LABELS).toEqual({ admin: '平台管理员', user: '平台用户' })
    const trigger = (role: 'admin' | 'user') => renderToStaticMarkup(createElement(AccountMenu, {
      user: { username: 'wx100001', displayName: '张三', role, mustChangePassword: false },
      onProfile: () => {}, onPassword: () => {}, onLogout: () => {},
    }))
    expect(trigger('admin')).toContain('aria-label="账户菜单，张三"')
    expect(trigger('user')).toContain('>张</span>')
  })

  it('全局搜索：顶栏搜索按钮 + Ctrl K 提示，命令面板默认关闭', () => {
    const html = renderToStaticMarkup(createElement(GlobalSearch, { navigate: () => {} }))
    expect(html).toContain('aria-label="搜索页面或功能"')
    expect(html).toContain('搜索页面或功能')
    expect(html).toContain('Ctrl')
    expect(html).toContain('data-slot="kbd"')
    // 命令输入框在 CommandDialog 内，未打开时不渲染
    expect(html).not.toContain('data-slot="command-input"')
  })
})

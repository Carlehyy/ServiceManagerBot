import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AppSidebar, navigateWorkspace } from '@/components/app-sidebar'
import { GlobalSearch } from '@/components/global-search'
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
      user: { username: 'admin', role: 'admin', mustChangePassword: false },
      onPassword: () => {},
      onLogout: () => {},
      ...props,
    }),
  ))

  it('侧栏：四个分组、八个页面入口与当前页 aria-current；隐藏与已下线页面不出现', () => {
    const html = sidebar({ route: '/map' })
    for (const label of ['作战地图', '数字员工', '待办事项', '开放社区', '服务经理知识库', '消息路由', '助手管理', '外部集成']) {
      expect(html).toContain(label)
    }
    for (const group of ['服务', '共享', '知识治理', '配置']) expect(html).toContain(group)
    // 会话记录、消息推送只经全局搜索进入；用户配置、角色配置、系统配置、运行总览已改名或下线。
    for (const gone of ['会话记录', '消息推送', '用户配置', '角色配置', '系统配置', '运行总览', '拓展']) {
      expect(html).not.toContain(gone)
    }
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).toContain('data-slot="sidebar-menu-button"')
    expect(html).toContain('admin')
    expect(html).toContain('修改密码')
    expect(html).toContain('退出登录')
  })

  it('平台工作区向 admin 提供可见账号管理入口，普通用户不显示工作区切换', () => {
    const adminHtml = sidebar({ route: '/map' })
    expect(adminHtml).toContain('账号管理')
    expect(adminHtml).not.toContain('返回平台工作区')
    expect(adminHtml).not.toContain('用户管理')
    expect(adminHtml).toContain('平台管理员')
    const userHtml = sidebar({ route: '/map', user: { username: 'worker', role: 'user', mustChangePassword: false } })
    expect(userHtml).toContain('平台用户')
    expect(userHtml).not.toContain('平台管理员')
    expect(userHtml).not.toContain('账号管理')
    expect(userHtml).not.toContain('返回平台工作区')
  })

  it('管理员工作区只有用户管理：不提供平台页面入口，保留账户操作', () => {
    const html = sidebar({ route: '/admin/users' })
    expect(html).toContain('aria-label="管理员工作区导航"')
    expect(html).toContain('账号管理')
    expect(html).toContain('用户管理')
    expect(html).not.toContain('返回平台工作区')
    expect(html).toContain('修改密码')
    expect(html).toContain('退出登录')
    for (const platformEntry of ['作战地图', '数字员工', '待办事项', '开放社区', '服务经理知识库', '消息路由', '助手管理', '外部集成']) {
      expect(html).not.toContain(`>${platformEntry}</span>`)
    }
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
  })

  it('工作区切换在窄屏关闭侧栏抽屉，桌面不改变抽屉状态', () => {
    const navigate = vi.fn()
    const setOpenMobile = vi.fn()
    navigateWorkspace('/map', navigate, true, setOpenMobile)
    expect(navigate).toHaveBeenCalledWith('/map')
    expect(setOpenMobile).toHaveBeenCalledTimes(1)
    expect(setOpenMobile).toHaveBeenCalledWith(false)

    navigateWorkspace('/admin/users', navigate, false, setOpenMobile)
    expect(navigate).toHaveBeenLastCalledWith('/admin/users')
    expect(setOpenMobile).toHaveBeenCalledTimes(1)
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
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(2)
    expect(html).toContain('aria-label="收起待办事项"')
    expect(html).toContain('aria-label="展开数字员工"')
    // 地址栏没有分区时不高亮任何二级菜单
    expect(sidebar({ route: '/todo' }).match(/aria-current="location"/g)).toBeNull()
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

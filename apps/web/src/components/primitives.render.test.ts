import { TooltipProvider } from '@/components/ui/tooltip'
/**
 * ReUI 安装产物 + 项目封装的静态渲染回归。
 * 只锁定源码中确定存在的 data-slot、可访问属性与关键类，不比较整串 className。
 * components/ui 与 components/reui 均为安装产物，不得手改；中文标签由调用方或项目封装提供。
 */
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { navigationSize } from '@/components/workspace-shell'
import { AppSidebar, WORKSPACE_TITLE } from '@/components/app-sidebar'
import { MobileNavigation } from '@/components/mobile-navigation'
import { WorkspaceHeader } from '@/components/workspace-header'
import { AccountMenu } from '@/components/account-menu'
import { ThemeToggle } from '@/components/theme-toggle'
import { Spinner } from '@/components/spinner'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import {
  Frame,
  FrameDescription,
  FrameFooter,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Kbd } from '@/components/ui/kbd'
import { SidebarProvider } from '@/components/ui/sidebar'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'

// renderToStaticMarkup 不挂载 Radix Portal；仅直通 AlertDialog Portal，保留内容组件的真实标记。
vi.mock('radix-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('radix-ui')>()
  const React = await import('react')
  return {
    ...actual,
    AlertDialog: {
      ...actual.AlertDialog,
      Portal: ({ children }: { children?: ReactNode }) => React.createElement(React.Fragment, null, children),
    },
  }
})

describe('基础组件', () => {
  it('Spinner 项目封装提供状态语义、旋转动画与可覆盖的中文标签', () => {
    const html = renderToStaticMarkup(createElement(Spinner))
    expect(html).toContain('data-slot="spinner"')
    expect(html).toContain('role="status"')
    expect(html).toContain('aria-label="加载中"')
    expect(html).toContain('animate-spin')

    const labelled = renderToStaticMarkup(createElement(Spinner, { 'aria-label': '正在保存' }))
    expect(labelled).toContain('aria-label="正在保存"')
    expect(labelled).not.toContain('aria-label="加载中"')
  })

  it('Kbd 渲染真正的 kbd 元素', () => {
    const html = renderToStaticMarkup(createElement(Kbd, null, 'Ctrl K'))
    expect(html).toContain('<kbd')
    expect(html).toContain('data-slot="kbd"')
    expect(html).toContain('Ctrl K')
  })

  it('Empty 组合保留槽位与图标变体标记', () => {
    const html = renderToStaticMarkup(createElement(Empty, null,
      createElement(EmptyHeader, null,
        createElement(EmptyMedia, { variant: 'icon' }, createElement('span', null, '图标')),
        createElement(EmptyTitle, null, '暂无数据'),
        createElement(EmptyDescription, null, '稍后再试'),
      ),
      createElement(EmptyContent, null, createElement('span', null, '操作')),
    ))
    for (const slot of ['empty', 'empty-header', 'empty-icon', 'empty-title', 'empty-description', 'empty-content']) {
      expect(html).toContain(`data-slot="${slot}"`)
    }
    expect(html).toContain('data-variant="icon"')
    expect(html).toContain('暂无数据')
  })

  it('Breadcrumb 使用调用方中文导航标签并标记当前页', () => {
    const html = renderToStaticMarkup(createElement(Breadcrumb, { 'aria-label': '面包屑' },
      createElement(BreadcrumbList, null,
        createElement(BreadcrumbItem, null, '管理工作区'),
        createElement(BreadcrumbSeparator),
        createElement(BreadcrumbItem, null, createElement(BreadcrumbPage, null, '运营看板')),
      ),
    ))
    expect(html).toMatch(/<nav\b[^>]*aria-label="面包屑"/)
    expect(html).toContain('data-slot="breadcrumb"')
    expect(html).toContain('data-slot="breadcrumb-page"')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('data-slot="breadcrumb-separator"')
    expect(html).not.toContain('aria-label="breadcrumb"')
  })

  it('Collapsible 关闭与展开时提供对应状态和可见性语义', () => {
    const closed = renderToStaticMarkup(createElement(Collapsible, null,
      createElement(CollapsibleTrigger, null, '展开'),
      createElement(CollapsibleContent, null, '折叠内容'),
    ))
    expect(closed).toContain('data-state="closed"')
    expect(closed).toContain('aria-expanded="false"')
    expect(closed).toContain('data-slot="collapsible-content"')
    expect(closed).toContain('hidden=""')
    expect(closed).not.toContain('折叠内容</div>')

    const open = renderToStaticMarkup(createElement(Collapsible, { defaultOpen: true },
      createElement(CollapsibleTrigger, null, '收起'),
      createElement(CollapsibleContent, null, '折叠内容'),
    ))
    expect(open).toContain('data-state="open"')
    expect(open).toContain('aria-expanded="true"')
    expect(open).toContain('折叠内容')
    expect(open).not.toContain('hidden=""')
  })

  it('ToggleGroup 单选提供 radiogroup、radio 与选中状态', () => {
    const html = renderToStaticMarkup(createElement(ToggleGroup, { type: 'single', value: 'all' },
      createElement(ToggleGroupItem, { value: 'all' }, '全部'),
      createElement(ToggleGroupItem, { value: 'assigned' }, '非游客'),
    ))
    expect(html).toContain('data-slot="toggle-group"')
    expect(html).toContain('role="radiogroup"')
    expect(html).toContain('data-slot="toggle-group-item"')
    expect(html).toContain('role="radio"')
    expect(html).toContain('aria-checked="true"')
    expect(html).toContain('aria-checked="false"')
    expect(html).toContain('data-state="on"')
    expect(html).toContain('data-state="off"')
  })

  it('Field 关联标签与控件，错误提供 alert 语义', () => {
    const html = renderToStaticMarkup(createElement(Field, null,
      createElement(FieldLabel, { htmlFor: 'field-a' }, '名称'),
      createElement(Input, { id: 'field-a', 'aria-invalid': true }),
      createElement(FieldDescription, null, '填写显示名称'),
      createElement(FieldError, null, '必填'),
    ))
    expect(html).toContain('data-slot="field"')
    expect(html).toContain('data-slot="field-label"')
    expect(html).toContain('<label')
    expect(html).toContain('for="field-a"')
    expect(html).toContain('id="field-a"')
    expect(html).toContain('aria-invalid="true"')
    expect(html).toContain('data-slot="field-error"')
    expect(html).toContain('role="alert"')
    expect(html).toContain('必填')
  })

  it('InputGroup 将输入控件与附加物放入 group', () => {
    const html = renderToStaticMarkup(createElement(InputGroup, null,
      createElement(InputGroupAddon, null, createElement('span', null, '@')),
      createElement(InputGroupInput, { id: 'group-a', placeholder: '搜索' }),
    ))
    expect(html).toContain('data-slot="input-group"')
    expect(html).toContain('role="group"')
    expect(html).toContain('data-slot="input-group-addon"')
    expect(html).toContain('data-slot="input-group-control"')
    expect(html).toContain('id="group-a"')
  })

  it('AvatarFallback 在无图片时渲染回退文本', () => {
    const html = renderToStaticMarkup(createElement(Avatar, null,
      createElement(AvatarFallback, null, '张'),
    ))
    expect(html).toContain('data-slot="avatar"')
    expect(html).toContain('data-slot="avatar-fallback"')
    expect(html).toContain('>张</span>')
  })

  it('Button 的 sm 与 default 尺寸保留 nova 高度和圆角类', () => {
    const small = renderToStaticMarkup(createElement(Button, { size: 'sm' }, '保存'))
    expect(small).toContain('data-slot="button"')
    expect(small).toContain('data-size="sm"')
    expect(small).toContain('h-7')
    expect(small).toContain('rounded-lg')
    expect(small).toContain('rounded-[min(var(--radius-md),12px)]')

    const normal = renderToStaticMarkup(createElement(Button, null, '保存'))
    expect(normal).toContain('data-slot="button"')
    expect(normal).toContain('data-size="default"')
    expect(normal).toContain('h-8')
    expect(normal).toContain('rounded-lg')
  })

  it('Button 的 default、outline、ghost、destructive 变体保留关键色调类', () => {
    const cases = [
      ['default', ['bg-primary', 'text-primary-foreground', 'hover:bg-primary/80']],
      ['outline', ['border-border', 'bg-background', 'hover:bg-muted']],
      ['ghost', ['hover:bg-muted', 'hover:text-foreground']],
      ['destructive', ['bg-destructive/10', 'text-destructive', 'hover:bg-destructive/20']],
    ] as const
    for (const [variant, classes] of cases) {
      const html = renderToStaticMarkup(createElement(Button, { variant }, '操作'))
      expect(html).toContain(`data-variant="${variant}"`)
      for (const className of classes) expect(html).toContain(className)
    }
  })

  it('ReUI Badge 的中性与浅色状态变体保留各自语义色调', () => {
    const cases = [
      ['outline', ['border-border', 'bg-transparent', 'dark:bg-input/32']],
      ['info-light', ['border-info/15', 'bg-info/10', 'text-info-foreground']],
      ['success-light', ['border-success/15', 'bg-success/10', 'text-success-foreground']],
      ['warning-light', ['border-warning/15', 'bg-warning/10', 'text-warning-foreground']],
      ['destructive-light', ['border-destructive/15', 'bg-destructive/10', 'text-destructive-foreground']],
      ['primary-light', ['border-primary/10', 'bg-primary/10', 'text-primary']],
    ] as const
    for (const [variant, classes] of cases) {
      const html = renderToStaticMarkup(createElement(Badge, { variant }, '状态'))
      expect(html).toContain('data-slot="badge"')
      for (const className of classes) expect(html).toContain(className)
    }
  })

  it('ReUI Badge 省略 variant 时是实色品牌底，因此调用方必须显式选择变体', () => {
    const html = renderToStaticMarkup(createElement(Badge, null, '品牌'))
    expect(html).toContain('data-slot="badge"')
    expect(html).toContain('bg-primary')
    expect(html).toContain('text-primary-foreground')
    expect(html).not.toContain('bg-primary/10')
  })

  it('ReUI Alert 提供 alert 语义及各变体的表面与边框色调', () => {
    const cases = [
      ['default', ['bg-card', 'text-card-foreground']],
      ['destructive', ['border-destructive/30', 'bg-destructive/4']],
      ['info', ['border-info/30', 'bg-info/4']],
      ['success', ['border-success/30', 'bg-success/4']],
      ['warning', ['border-warning/30', 'bg-warning/4']],
    ] as const
    for (const [variant, classes] of cases) {
      const html = renderToStaticMarkup(createElement(Alert, { variant },
        createElement(AlertTitle, null, '提示'),
        createElement(AlertDescription, null, '说明'),
      ))
      expect(html).toContain('data-slot="alert"')
      expect(html).toContain('role="alert"')
      expect(html).toContain('data-slot="alert-title"')
      expect(html).toContain('data-slot="alert-description"')
      for (const className of classes) expect(html).toContain(className)
    }
  })

  it('ReUI Frame 保留结构槽位、间距属性、inverse 类与面板 p-0 覆盖', () => {
    const html = renderToStaticMarkup(createElement(Frame, { variant: 'inverse', spacing: 'sm' },
      createElement(FrameHeader, null,
        createElement(FrameTitle, null, '助手'),
        createElement(FrameDescription, null, '可用助手列表'),
      ),
      createElement(FramePanel, { className: 'p-0' }, '内容'),
      createElement(FrameFooter, null, '页脚'),
    ))
    for (const slot of [
      'frame',
      'frame-panel-header',
      'frame-panel-title',
      'frame-panel-description',
      'frame-panel',
      'frame-panel-footer',
    ]) {
      expect(html).toContain(`data-slot="${slot}"`)
    }
    expect(html).toContain('data-spacing="sm"')
    expect(html).toContain('bg-background')
    expect(html).toContain('p-0')
  })

  it('AlertDialog size=sm 与危险确认显式按钮变体生效', () => {
    const html = renderToStaticMarkup(createElement(AlertDialog, { open: true },
      createElement(AlertDialogContent, { size: 'sm' },
        createElement(AlertDialogHeader, null,
          createElement(AlertDialogTitle, null, '确认删除'),
          createElement(AlertDialogDescription, null, '删除后无法恢复'),
        ),
        createElement(AlertDialogFooter, null,
          createElement(AlertDialogCancel, { variant: 'ghost' }, '取消'),
          createElement(AlertDialogAction, { variant: 'destructive' }, '删除'),
        ),
      ),
    ))
    expect(html).toContain('data-slot="alert-dialog-content"')
    expect(html).toContain('data-size="sm"')
    expect(html).toContain('data-slot="alert-dialog-footer"')
    expect(html).toContain('group-data-[size=sm]/alert-dialog-content:grid-cols-2')

    const cancelTag = html.match(/<button\b[^>]*data-slot="alert-dialog-cancel"[^>]*>/)?.[0] ?? ''
    const actionTag = html.match(/<button\b[^>]*data-slot="alert-dialog-action"[^>]*>/)?.[0] ?? ''
    expect(cancelTag).toContain('data-variant="ghost"')
    expect(actionTag).toContain('data-variant="destructive"')
    expect(actionTag).toContain('bg-destructive/10')
  })

  it('Card 保留 small 尺寸属性与结构槽位', () => {
    const html = renderToStaticMarkup(createElement(Card, { size: 'sm' },
      createElement(CardHeader, null,
        createElement(CardTitle, null, '概览'),
        createElement(CardDescription, null, '关键指标'),
      ),
      createElement(CardContent, null, '内容'),
      createElement(CardFooter, null, '页脚'),
    ))
    expect(html).toContain('data-slot="card"')
    expect(html).toContain('data-size="sm"')
    for (const slot of ['card-header', 'card-title', 'card-description', 'card-content', 'card-footer']) {
      expect(html).toContain(`data-slot="${slot}"`)
    }
  })

  it('Table 渲染原生表格结构与横向滚动容器', () => {
    const html = renderToStaticMarkup(createElement(Table, null,
      createElement(TableHeader, null,
        createElement(TableRow, null, createElement(TableHead, null, '名称')),
      ),
      createElement(TableBody, null,
        createElement(TableRow, null, createElement(TableCell, null, '助手')),
      ),
    ))
    expect(html).toContain('data-slot="table-container"')
    expect(html).toContain('overflow-x-auto')
    expect(html).toContain('<table')
    expect(html).toContain('data-slot="table"')
    for (const slot of ['table-header', 'table-body', 'table-row', 'table-head', 'table-cell']) {
      expect(html).toContain(`data-slot="${slot}"`)
    }
  })

  it('Tabs 提供标签列表、选中状态与内容槽位', () => {
    const html = renderToStaticMarkup(createElement(Tabs, { defaultValue: 'all' },
      createElement(TabsList, null,
        createElement(TabsTrigger, { value: 'all' }, '全部'),
        createElement(TabsTrigger, { value: 'enabled' }, '已启用'),
      ),
      createElement(TabsContent, { value: 'all' }, '全部内容'),
      createElement(TabsContent, { value: 'enabled' }, '启用内容'),
    ))
    expect(html).toContain('data-slot="tabs"')
    expect(html).toContain('data-slot="tabs-list"')
    expect(html).toContain('role="tablist"')
    expect(html).toContain('data-slot="tabs-trigger"')
    expect(html).toContain('role="tab"')
    expect(html).toContain('aria-selected="true"')
    expect(html).toContain('aria-selected="false"')
    expect(html).toContain('data-slot="tabs-content"')
  })

  it('Skeleton 与 IconTile 保留加载动画和变体尺寸标记', () => {
    const skeleton = renderToStaticMarkup(createElement(Skeleton))
    expect(skeleton).toContain('data-slot="skeleton"')
    expect(skeleton).toContain('animate-pulse')
    expect(skeleton).toContain('bg-muted')

    const tile = renderToStaticMarkup(createElement(IconTile, { variant: 'soft', size: 'sm' }, '图标'))
    expect(tile).toContain('data-slot="icon-tile"')
    expect(tile).toContain('data-variant="soft"')
    expect(tile).toContain('data-size="sm"')
    expect(tile).toContain('bg-current/10')
    expect(tile).toContain('text-primary')
  })
})

describe('应用外壳', () => {
  // 账户入口由 App 传入；只渲染侧栏时留空。
  const sidebar = (props: Partial<Parameters<typeof AppSidebar>[0]>, defaultOpen = true) => renderToStaticMarkup(createElement(TooltipProvider, null, createElement(SidebarProvider, { defaultOpen },
    createElement(AppSidebar, {
      route: '/map',
      account: null,
      navigate: () => {},
      ...props,
    }),
  )))

  it('平台导航限制过窄和过宽的偏好，并在小窗口为三栏对话保留空间', () => {
    expect(navigationSize(1440).width).toBe(256)
    expect(navigationSize(1440, 32).width).toBe(216)
    expect(navigationSize(1440, 9999).width).toBe(400)
    const saved = 380
    // 右栏出现时仍应容纳助手列表、聊天区、会话侧栏和外框。
    expect(1152 - navigationSize(1152, saved).width).toBeGreaterThanOrEqual(216 + 320 + 244 + 8)
    expect(navigationSize(1440, saved).width).toBe(saved)
  })

  it('数字员工收起导航后只有品牌按钮可以展开', () => {
    const html = sidebar({ route: '/digital-employee' }, false)
    expect(html).toContain('aria-label="展开平台导航"')
    expect(html).not.toContain('aria-label="收起平台导航"')
    expect(sidebar({ route: '/digital-employee' })).toContain('aria-label="收起平台导航"')
  })

  it('侧栏：三个业务分组与当前页 aria-current；隐藏与已下线页面不出现', () => {
    const html = sidebar({ route: '/map' })
    expect(html).not.toContain('作战地图')
    expect(html.match(/待建设/g)).toHaveLength(1)
    expect(html).toContain('运营看板</span><span data-slot="badge"')
    for (const label of ['运营看板', '数字员工', '日程管理', '开放社区', '知识治理', '轻量应用', '事件中枢', '助手管理', '外部集成']) {
      expect(html).toContain(label)
    }
    for (const group of ['服务', '共享', '配置']) expect(html).toContain(`aria-label="${group}"`)
    expect(html.match(/data-slot="sidebar-group"/g)).toHaveLength(3)
    expect(html).toContain('data-variant="inset"')
    // 会话记录、消息推送只经全局搜索进入；用户配置、角色配置、系统配置、运行总览已改名或下线。
    for (const gone of ['消息网关', '智能路由', '会话记录', '消息推送', '用户配置', '角色配置', '系统配置', '运行总览', '拓展']) {
      expect(html).not.toContain(gone)
    }
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).toContain('data-slot="sidebar-menu-button"')
    // 安装版菜单项之间没有间距，悬停与选中的底色块会贴在一起：导航里的每个菜单都留 4px。
    const navigation = html.slice(html.indexOf('<nav'), html.indexOf('</nav>'))
    const menus = [...navigation.matchAll(/<ul data-slot="sidebar-menu"[^>]*class="([^"]*)"/g)]
    expect(menus).toHaveLength(3)
    for (const menu of menus) expect(menu[1]).toContain('gap-1')
    // 主题切换在顶栏右侧，账户操作在账户菜单里：都不直接出现在侧栏的静态结构中。
    for (const elsewhere of ['外观主题', 'aria-label="切换主题"', '修改密码', '退出登录']) expect(html).not.toContain(elsewhere)
  })

  it('两个工作区之间不设切换入口：平台侧栏没有账号管理，管理员侧栏没有返回平台入口', () => {
    // admin 访问平台地址会被路由送回管理员工作区（见 router.ts），平台侧栏只属于平台用户。
    const platformHtml = sidebar({ route: '/map' })
    for (const label of ['演示页面', '工作台', '目标看板', '运营分析', '保障计划', '客户台账']) {
      expect(platformHtml).not.toContain('>' + label + '<')
    }
    const search = platformHtml.indexOf('aria-label="搜索页面或功能"')
    expect(search).toBeGreaterThan(platformHtml.indexOf(WORKSPACE_TITLE))
    expect(search).toBeLessThan(platformHtml.indexOf('<nav'))
    expect(sidebar({ route: '/admin/users' })).not.toContain('搜索页面或功能')
    expect(sidebar({ route: '/admin/users' })).not.toContain('演示页面')
    expect(sidebar({ route: '/todo', section: 'goals' }).match(/aria-current="page"/g)).toHaveLength(1)
    expect(platformHtml).not.toContain('账号管理')
    expect(platformHtml).not.toContain('返回平台工作区')
    expect(platformHtml).not.toContain('用户管理')
    expect(platformHtml).not.toContain('用户反馈')
    // 外部集成只从平台工作区进入：「配置」分组里有它，管理员侧栏里没有。
    expect(platformHtml).toContain('aria-label="配置"')
    expect(platformHtml).toContain('>外部集成</span>')
    expect(sidebar({ route: '/admin/users' })).not.toContain('返回平台工作区')
    expect(sidebar({ route: '/admin/feedback' })).not.toContain('返回平台工作区')
    expect(sidebar({ route: '/admin/knowledge' })).not.toContain('返回平台工作区')
  })

  it('侧栏左上角是工作区名：两个工作区都显示「企业智能协作平台」，不带副标题', () => {
    for (const route of ['/map', '/admin/users'] as const) {
      const html = sidebar({ route })
      expect(html).toContain(`>${WORKSPACE_TITLE}</span>`)
      expect(WORKSPACE_TITLE).toBe('企业智能协作平台')
      // 副标题去掉后只剩单行标题，图标与标题由 Brand 的 items-center 等高居中。
      expect(html).not.toContain('数字员工工作台')
      expect(html).not.toContain('服务经理智能团队')
    }
  })

  it('管理员工作区包含账号、反馈、运行、知识和团队配置：不提供平台页面入口；侧栏左下角留给账户入口', () => {
    const html = sidebar({ route: '/admin/users' })
    expect(html).toContain('aria-label="管理员工作区导航"')
    for (const group of ['账号管理', '反馈管理', '运行管理', '知识管理', '团队配置']) expect(html).toContain(`aria-label="${group}"`)
    expect(html.match(/data-slot="sidebar-group"/g)).toHaveLength(5)
    for (const entry of ['用户管理', '用户反馈', '平台运行', '知识治理', '登录页面', '作战地图']) expect(html).toContain(`>${entry}</span>`)
    expect(html).not.toContain('登录与地图')
    expect(html).not.toContain('返回平台工作区')
    for (const platformEntry of ['运营看板', '数字员工', '日程管理', '开放社区', '事件中枢', '助手管理', '外部集成']) {
      expect(html).not.toContain(`>${platformEntry}</span>`)
    }
    // 修改密码、退出登录、意见反馈与角色说明在账户菜单里（菜单内容在 Portal 中），侧栏本身不重复这些操作。
    for (const moved of ['修改密码', '退出登录', '意见反馈', '平台管理员']) expect(html).not.toContain(moved)
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).not.toContain('外观主题')
  })

  it('用户反馈页把当前页标成 aria-current，待处理计数以徽章显示，0 时不出现', () => {
    const atFeedback = sidebar({ route: '/admin/feedback' })
    expect(atFeedback).toContain('<span>用户反馈</span>')
    expect(atFeedback.match(/aria-current="page"/g)).toHaveLength(1)
    expect(atFeedback).toMatch(/aria-current="page"[^>]*>[\s\S]*?用户反馈/)
    expect(atFeedback).not.toContain('条待处理')

    // 计数徽章只标在用户反馈这一项上；超过 99 显示 99+，0 不显示。
    // 徽章自身没有角色，含义写成隐藏文字，读屏由入口名「用户反馈」接上「待处理 3 条」。
    expect(sidebar({ route: '/admin/feedback', badges: { '/admin/feedback': 3 } })).toContain('class="sr-only">待处理 3 条</span>')
    expect(sidebar({ route: '/admin/feedback', badges: { '/admin/feedback': 3 } })).toContain('<span aria-hidden="true">3</span>')
    expect(sidebar({ route: '/admin/feedback', badges: { '/admin/feedback': 120 } })).toContain('<span aria-hidden="true">99+</span>')
    expect(sidebar({ route: '/admin/feedback', badges: { '/admin/feedback': 0 } })).not.toContain('待处理')
    // 平台工作区不显示管理员计数。
    expect(sidebar({ route: '/map', badges: { '/admin/feedback': 3 } })).not.toContain('条待处理')

    // 共享知识库是管理员工作区的普通一级入口：当前页只有它标 aria-current，没有二级菜单。
    const atKnowledge = sidebar({ route: '/admin/knowledge' })
    expect(atKnowledge).toMatch(/aria-current="page"[^>]*>[\s\S]*?知识治理/)
    expect(atKnowledge.match(/aria-current="page"/g)).toHaveLength(1)
    expect(atKnowledge).not.toContain('nav-sub-admin-knowledge')
    expect(atKnowledge).not.toContain('>共享知识库</span>')
  })

  it('日程管理侧栏只有一级入口，日历深链不产生子菜单', () => {
    const html = sidebar({ route: '/todo', section: 'calendar' })
    expect(html).toContain('日程管理')
    expect(html).not.toContain('href="/todo#')
    expect(html).not.toContain('nav-sub-todo')
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).not.toContain('aria-current="location"')
  })

  it('开放社区不配侧栏二级菜单：三个模块在页内用标签切换', () => {
    const html = sidebar({ route: '/community' })
    // 开放社区是普通一级入口：没有展开 / 收起按钮，也不出现三个模块名。
    expect(html).not.toContain('nav-sub-community')
    for (const label of ['热点话题', '优秀实践', '意见反馈']) expect(html).not.toContain(label)
    expect(html).not.toContain('aria-controls="nav-sub-')
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).not.toContain('aria-current="location"')
  })

  it('账户入口显示显示名，未设置时回退登录名', () => {
    const account = (user: { username: string; displayName?: string; role: 'admin' | 'user' }) => renderToStaticMarkup(createElement(SidebarProvider, null,
      createElement(AccountMenu, { user: { mustChangePassword: false, ...user }, onProfile: () => {}, onPassword: () => {}, onFeedback: () => {}, onIsland: () => {}, onPortrait: () => {}, onRemote: () => {}, onAssistant: () => {}, onLogout: () => {} })
    ))
    expect(account({ username: 'admin', displayName: '值班同事', role: 'admin' })).toContain('aria-label="账户菜单，值班同事"')
    expect(account({ username: 'admin', role: 'admin' })).toContain('aria-label="账户菜单，admin"')
    // 头像取显示名首字；入口是侧栏左下角的大号菜单按钮，菜单内容在 Portal 中、关闭时不渲染。
    expect(account({ username: 'admin', displayName: '值班同事', role: 'admin' })).toContain('>值</span>')
    expect(account({ username: 'admin', role: 'admin' })).toContain('>A</span>')
    const html = account({ username: 'admin', role: 'admin' })
    // 入口同时是下拉菜单触发器，data-slot 被触发器占用；侧栏按钮的身份在 data-sidebar 上（悬停规则也认它）。
    expect(html).toContain('data-sidebar="menu-button"')
    expect(html).toContain('data-size="lg"')
    expect(html).toContain('data-slot="dropdown-menu-trigger"')
    expect(html).toContain('aria-haspopup="menu"')
    expect(html).not.toContain('data-slot="dropdown-menu-content"')
  })

  it('成员和管理员的账户入口只显示头像、姓名与横向三点', () => {
    const entry = (role: 'admin' | 'user') => renderToStaticMarkup(createElement(SidebarProvider, null,
      createElement(AccountMenu, {
        user: { username: 'wx100001', displayName: '张三', role, mustChangePassword: false },
        onProfile: () => {}, onPassword: () => {}, onFeedback: () => {}, onIsland: () => {}, onPortrait: () => {}, onRemote: () => {}, onAssistant: () => {}, onLogout: () => {},
      })
    ))
    for (const role of ['admin', 'user'] as const) {
      const html = entry(role)
      expect(html).toContain('aria-label="账户菜单，张三"')
      expect(html).toMatch(/>张<.*>张三<.*lucide-ellipsis/)
      expect(html).not.toMatch(/平台管理员|平台用户|lucide-chevron-down/)
    }
  })

  it('手机快捷导航仅将当前快捷入口标为本页，其它页面仍能通过更多进入完整导航', () => {
    const render = (route: '/notes' | '/models') => renderToStaticMarkup(createElement(SidebarProvider, null,
      createElement(MobileNavigation, { route, navigate: () => {} })
    ))
    const mobile = renderToStaticMarkup(createElement(SidebarProvider, null,
      createElement(MobileNavigation, { route: '/notes', navigate: () => {}, unread: 125 })
    ))
    expect(mobile).toContain('未读消息 125 条')
    expect(mobile).toContain('99+')
    const notes = render('/notes')
    expect(notes.match(/aria-current="page"/g)).toHaveLength(1)
    expect(notes).toMatch(/aria-current="page"[^>]*>[^]*?笔记<\/button>/)
    const models = render('/models')
    expect(models).not.toContain('aria-current="page"')
    expect(models).toMatch(/数字员工.*日程.*笔记.*aria-haspopup="dialog".*更多/)
  })

  it('顶栏：当前页面导航在最左，主题切换是最右侧的图文按钮', () => {
    const header = (route: '/map' | '/integrations' | '/admin/users' | '/admin/feedback' | '/admin/knowledge', tools?: ReactNode) => renderToStaticMarkup(createElement(SidebarProvider, null,
      createElement(WorkspaceHeader, { route }, tools)
    ))
    const html = header('/map', createElement(ThemeToggle, { labeled: true }))
    expect(html).toContain('切换主题</button>')
    const at = (marker: string) => html.indexOf(marker)
    expect(at('aria-label="打开导航"')).toBeLessThan(at('aria-label="面包屑"'))
    expect(html).toContain('平台工作区')
    expect(html).toContain('运营看板')
    // 面包屑不再被推到右边：窄屏导航按钮之后直接就是它，中间没有撑开的间距。
    expect(html.slice(at('aria-label="打开导航"'), at('aria-label="面包屑"'))).not.toContain('ml-auto')
    expect(html).not.toContain('搜索页面或功能')
    // 主题切换是顶栏的最后一个控件：它的右边没有任何按钮。
    const buttons = html.match(/<button[^>]*>/g) ?? []
    expect(buttons.length).toBeGreaterThan(1)
    expect(buttons.at(-1)).toContain('aria-label="切换主题"')

    // 管理员工作区没有搜索，主题切换仍是最右；面包屑换成「管理员工作区」。
    const admin = header('/admin/users', createElement(ThemeToggle))
    expect(admin).toContain('管理员工作区')
    expect(admin).not.toContain('平台工作区')
    expect(admin).not.toContain('搜索页面或功能')
    expect(admin.match(/<button[^>]*>/g)?.at(-1)).toContain('aria-label="切换主题"')

    // 管理员工作区的另一个页面同样归「管理员工作区」，页名跟着路由走。
    const feedback = header('/admin/feedback', createElement(ThemeToggle))
    expect(feedback).toContain('管理员工作区')
    expect(feedback).toContain('用户反馈')
    expect(feedback).not.toContain('平台工作区')
    // 共享知识库同样归管理员工作区：面包屑是页名，不带搜索。
    const knowledge = header('/admin/knowledge', createElement(ThemeToggle))
    expect(knowledge).toContain('管理员工作区')
    expect(knowledge).toContain('知识治理')
    expect(knowledge).not.toContain('平台工作区')
    expect(knowledge).not.toContain('搜索页面或功能')

    // 外部集成属于平台工作区：面包屑仍是「平台工作区」，搜索位于侧栏。
    const integrations = header('/integrations', createElement(ThemeToggle))
    expect(integrations).toContain('平台工作区')
    expect(integrations).not.toContain('管理员工作区')
    expect(integrations).not.toContain('搜索页面或功能')
  })

  it.each([['Win32', 'Ctrl'], ['MacIntel', '⌘']])('全局搜索：%s 提示对应快捷键且命令面板默认关闭', (platform, key) => {
    vi.stubGlobal('navigator', { platform })
    try {
      const html = sidebar({ route: '/map' })
      expect(html).toContain('aria-label="搜索页面或功能"')
      expect(html).toContain('搜索页面或功能')
      expect(html).toContain(key)
      expect(html).toContain('data-slot="kbd"')
      expect(html).not.toContain('data-slot="command-input"')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

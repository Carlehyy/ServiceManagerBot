import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { ChevronRight, GripVertical } from 'lucide-react'
import { routeLabel, type RoutePath } from '@/lib/router'
import { NAV_GROUPS, ROUTE_ICONS, USER_MANAGEMENT_NAV_GROUPS, isAdminWorkspaceRoute, sectionsOf, type NavGroup } from '@/lib/nav'
import { usePersonalAssistant } from '@/components/personal-assistant'
import { GlobalSearch, SearchTrigger } from '@/components/global-search'
import type { AuthRole } from '@/lib/api'
import { readWidth, WidthDivider } from '@/components/width-divider'
import { Button } from '@/components/ui/button'
import { Brand, PlatformMark } from '@/components/layout'
import { Badge } from '@/components/reui/badge'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarProvider,
  SidebarTrigger,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarSeparator,
  useSidebar,
} from '@/components/ui/sidebar'
import { cn } from '@/lib/utils'

function Navigation({ route, section, navigate, groups, ariaLabel, badges }: {
  route: RoutePath
  section: string
  navigate: (path: RoutePath, hash?: string) => void
  groups: NavGroup[]
  ariaLabel: string
  /** 需要显示的计数徽章：只给 > 0 的入口，超过 99 显示 99+。 */
  badges?: Readonly<Partial<Record<RoutePath, number>>>
}) {
  const { isMobile, setOpenMobile, open: navOpen } = useSidebar()
  // 手动展开/收起只对所在页面有效，切换页面后只展开当前页所在父级。
  const [manual, setManual] = useState<{ route: RoutePath; expanded: Partial<Record<RoutePath, boolean>> }>({ route, expanded: {} })
  const expanded = manual.route === route ? manual.expanded : {}
  const setExpanded = (path: RoutePath, value: boolean) => setManual({ route, expanded: { ...expanded, [path]: value } })

  return <nav aria-label={ariaLabel} className="flex flex-col">
    {groups.map(group => (
      <SidebarGroup key={group.label} role="region" aria-label={group.label} className="not-last:pb-1">
        <SidebarGroupLabel asChild><p>{group.label}</p></SidebarGroupLabel>
        <SidebarGroupContent>
          {/* 安装版菜单项之间没有间距，悬停与选中的底色块会上下贴在一起；导航菜单统一留 4px。 */}
          <SidebarMenu className="gap-1">
            {group.paths.map(path => {
              const label = routeLabel(path)
              const Icon = ROUTE_ICONS[path]
              const sections = sectionsOf(path)
              const active = route === path
              const open = (expanded[path] ?? active) && sections.length > 0
              const subId = `nav-sub-${path.slice(1).replaceAll('/', '-')}`
              const badge = badges?.[path] ?? 0
              return <SidebarMenuItem key={path}>
                <SidebarMenuButton
                  type="button"
                  aria-label={navOpen || isMobile ? undefined : label} tooltip={navOpen || isMobile ? undefined : label}
                  isActive={active}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => {
                    navigate(path)
                    if (sections.length > 0) setExpanded(path, true)
                    if (isMobile) setOpenMobile(false)
                  }}
                >
                  <Icon />
                  <span className={path === '/map' ? 'flex-1 truncate' : undefined}>{label}</span>
                  {path === '/map' && <Badge variant="outline">待建设</Badge>}
                  {/* 徽章本身没有角色，aria-label 不会被播报；数字用隐藏文字说明含义，可见的「99+」只作视觉。 */}
                  {badge > 0 && <Badge variant="outline" radius="full" className="ml-auto tabular-nums">
                    <span className="sr-only">{path === '/todo' ? '未读消息' : '待处理'} {badge} 条</span>
                    <span aria-hidden>{badge > 99 ? '99+' : badge}</span>
                  </Badge>}
                </SidebarMenuButton>
                {sections.length > 0 && <>
                  {/* 折叠按钮与导航按钮做成兄弟节点，父级点击始终进入页面并展开分区。 */}
                  <SidebarMenuAction
                    type="button"
                    aria-expanded={open}
                    aria-controls={subId}
                    aria-label={`${open ? '收起' : '展开'}${label}`}
                    onClick={() => setExpanded(path, !open)}
                  >
                    <ChevronRight className={cn('transition-transform duration-150', open && 'rotate-90')} />
                  </SidebarMenuAction>
                  {open && <SidebarMenuSub id={subId}>
                    {sections.map(item => {
                      const itemActive = active && section === item.id
                      return <SidebarMenuSubItem key={item.id}>
                        <SidebarMenuSubButton asChild size="sm" isActive={itemActive}>
                          <a
                            href={`${path}#${item.id}`}
                            aria-current={itemActive ? 'location' : undefined}
                            onClick={() => { if (isMobile) setOpenMobile(false) }}
                          >
                            <span>{item.label}</span>
                          </a>
                        </SidebarMenuSubButton>
                      </SidebarMenuSubItem>
                    })}
                  </SidebarMenuSub>}
                </>}
              </SidebarMenuItem>
            })}
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
    ))}
  </nav>
}

/** 左上角的工作区名：不带到产品名的副标题，图标与标题单行居中。 */
export { DEFAULT_NAME as WORKSPACE_TITLE } from '@/lib/team-name'

const navigationWidthKey = 'workspace.navigation.width'

export function navigationSize(viewport: number, preferred?: number) {
  const min = 216
  // Keep the default width available on tablets and leave room for multi-column pages.
  const max = Math.max(256, Math.min(400, Math.floor(viewport * 0.31)))
  return { min, max, width: Math.max(min, Math.min(preferred ?? 256, max)) }
}

export function WorkspaceShell({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(true)
  const [preferred, setPreferred] = useState(() => readWidth(navigationWidthKey))
  const [viewport, setViewport] = useState(() => window.innerWidth)
  useEffect(() => {
    const measure = () => setViewport(window.innerWidth)
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])
  const size = navigationSize(viewport, preferred)
  return <SidebarProvider open={open} onOpenChange={setOpen} className="service-shell h-dvh overflow-hidden"
    style={{ '--sidebar-width': size.width + 'px' } as CSSProperties}>
    {children}
    {open && <WidthDivider label="调整平台导航宽度" storageKey={navigationWidthKey} side="left"
      {...size} resize={setPreferred}
      className="fixed top-1/2 left-(--sidebar-width) z-20 hidden h-8 w-6 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full text-muted-foreground hover:bg-sidebar-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden active:bg-sidebar-accent active:text-foreground md:grid">
      <GripVertical aria-hidden="true" className="pointer-events-none size-4" />
    </WidthDivider>}
  </SidebarProvider>
}

export function AppSidebar({ route, section = '', navigate, account, badges, role, member }: {
  member?: { username: string; displayName?: string }
  role?: AuthRole
  route: RoutePath
  /** 当前页内分区，用于高亮二级菜单。 */
  section?: string
  navigate: (path: RoutePath, hash?: string) => void
  /** 左下角的账户入口（账户菜单），由 App 传入以便它同时持有改密与用户信息弹窗的触发元素。 */
  account: ReactNode
  /** 侧栏入口的计数徽章（如用户反馈的待处理数），由 App 拉取后传入。 */
  badges?: Readonly<Partial<Record<RoutePath, number>>>
}) {
  const adminWorkspace = isAdminWorkspaceRoute(route)
  const assistant = usePersonalAssistant(!adminWorkspace && role === 'user' ? member : undefined)
  const [searchOpen, setSearchOpen] = useState(false)
  const { isMobile, setOpenMobile, open, setOpen } = useSidebar()
  return <>
    <Sidebar role="complementary" variant="inset" collapsible="icon">
      <SidebarHeader className="shrink-0">
        <div className="flex h-12 items-center justify-between group-data-[collapsible=icon]:justify-center">
          {!isMobile && !open ? <Button type="button" variant="ghost" size="icon" aria-label="展开平台导航"
            title="展开平台导航" onClick={() => setOpen(true)}><PlatformMark className="size-7" /></Button> : <>
            <Brand compact mark={<PlatformMark />} className="service-brand [&>span>span]:truncate" />
            <SidebarTrigger className="hidden md:inline-flex group-data-[collapsible=icon]:hidden" aria-label="收起平台导航" title="收起平台导航" />
          </>}
        </div>
        {!adminWorkspace && <SearchTrigger compact={!isMobile && !open} onOpen={() => setSearchOpen(true)} />}
      </SidebarHeader>
      <SidebarContent>
        <Navigation
          route={route}
          section={section}
          navigate={navigate}
          groups={adminWorkspace ? USER_MANAGEMENT_NAV_GROUPS : NAV_GROUPS}
          ariaLabel={adminWorkspace ? '管理员工作区导航' : '平台工作区主导航'}
          badges={badges}
        />
      </SidebarContent>
      {/* 两个工作区之间不设切换入口：admin 的任何平台地址都回用户管理（规则见 router.ts）。
          页面左下角放账户入口；主题切换在顶栏右侧（App.tsx）。 */}
      <SidebarFooter>
        {assistant?.launcher}
        <SidebarSeparator />
        <SidebarMenu>
          <SidebarMenuItem>{account}</SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
    {assistant?.dialog}
    {!adminWorkspace && <GlobalSearch role={role} open={searchOpen} setOpen={setSearchOpen}
      navigate={(path, hash) => {
        navigate(path, hash)
        if (isMobile) setOpenMobile(false)
      }} />}
  </>
}

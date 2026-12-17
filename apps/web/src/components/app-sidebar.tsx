import { useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { routeLabel, type RoutePath } from '@/lib/router'
import { NAV_GROUPS, ROUTE_ICONS, USER_MANAGEMENT_NAV_GROUPS, sectionsOf, type NavGroup } from '@/lib/nav'
import { Brand } from '@/components/layout'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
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

function Navigation({ route, section, navigate, groups, ariaLabel }: {
  route: RoutePath
  section: string
  navigate: (path: RoutePath, hash?: string) => void
  groups: NavGroup[]
  ariaLabel: string
}) {
  const { isMobile, setOpenMobile } = useSidebar()
  // 手动展开/收起只对所在页面有效，切换页面后只展开当前页所在父级。
  const [manual, setManual] = useState<{ route: RoutePath; expanded: Partial<Record<RoutePath, boolean>> }>({ route, expanded: {} })
  const expanded = manual.route === route ? manual.expanded : {}
  const setExpanded = (path: RoutePath, value: boolean) => setManual({ route, expanded: { ...expanded, [path]: value } })

  return <nav aria-label={ariaLabel} className="flex flex-col gap-2">
    {groups.map(group => (
      <SidebarGroup key={group.label} role="region" aria-label={group.label}>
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
              return <SidebarMenuItem key={path}>
                <SidebarMenuButton
                  type="button"
                  isActive={active}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => {
                    navigate(path)
                    if (sections.length > 0) setExpanded(path, true)
                    if (isMobile) setOpenMobile(false)
                  }}
                >
                  <Icon />
                  <span>{label}</span>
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
                    <ChevronRight className={cn('transition-transform', open && 'rotate-90')} />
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
export const WORKSPACE_TITLE = '服务经理智能工作台'

export function AppSidebar({ route, section = '', navigate, account }: {
  route: RoutePath
  /** 当前页内分区，用于高亮二级菜单。 */
  section?: string
  navigate: (path: RoutePath, hash?: string) => void
  /** 左下角的账户入口（账户菜单），由 App 传入以便它同时持有改密与用户信息弹窗的触发元素。 */
  account: ReactNode
}) {
  const managingUsers = route === '/admin/users'
  return <Sidebar role="complementary" variant="inset">
    <SidebarHeader className="h-16 shrink-0 justify-center">
      <Brand inverse title={WORKSPACE_TITLE} compact />
    </SidebarHeader>
    <SidebarContent>
      <Navigation
        route={route}
        section={section}
        navigate={navigate}
        groups={managingUsers ? USER_MANAGEMENT_NAV_GROUPS : NAV_GROUPS}
        ariaLabel={managingUsers ? '管理员工作区导航' : '平台工作区主导航'}
      />
    </SidebarContent>
    {/* 两个工作区之间不设切换入口：admin 的任何平台地址都回用户管理（规则见 router.ts）。
        页面左下角放账户入口；主题切换在顶栏右侧（App.tsx）。 */}
    <SidebarFooter>
      <SidebarSeparator />
      <SidebarMenu>
        <SidebarMenuItem>{account}</SidebarMenuItem>
      </SidebarMenu>
    </SidebarFooter>
  </Sidebar>
}

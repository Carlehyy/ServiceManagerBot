import { useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { ThemeToggle } from '@/components/theme-toggle'
import { routeLabel, type RoutePath } from '@/lib/router'
import { NAV_GROUPS, ROUTE_ICONS, sectionsOf } from '@/lib/nav'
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

function Navigation({ route, section, navigate }: {
  route: RoutePath
  section: string
  navigate: (path: RoutePath) => void
}) {
  const { isMobile, setOpenMobile } = useSidebar()
  // 手动展开/收起只对所在页面有效，切换页面后只展开当前页所在父级。
  const [manual, setManual] = useState<{ route: RoutePath; expanded: Partial<Record<RoutePath, boolean>> }>({ route, expanded: {} })
  const expanded = manual.route === route ? manual.expanded : {}
  const setExpanded = (path: RoutePath, value: boolean) => setManual({ route, expanded: { ...expanded, [path]: value } })

  return <nav aria-label="管理后台主导航" className="flex flex-col gap-2">
    {NAV_GROUPS.map(group => (
      <SidebarGroup key={group.label} role="region" aria-label={group.label}>
        <SidebarGroupLabel asChild><p>{group.label}</p></SidebarGroupLabel>
        <SidebarGroupContent>
          <SidebarMenu>
            {group.paths.map(path => {
              const label = routeLabel(path)
              const Icon = ROUTE_ICONS[path]
              const sections = sectionsOf(path)
              const active = route === path
              const open = (expanded[path] ?? active) && sections.length > 0
              const subId = `nav-sub-${path.slice(1)}`
              return <SidebarMenuItem key={path}>
                <SidebarMenuButton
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
                        <SidebarMenuSubButton asChild isActive={itemActive}>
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

export function AppSidebar({ route, section = '', navigate }: {
  route: RoutePath
  /** 当前页内分区，用于高亮二级菜单。 */
  section?: string
  navigate: (path: RoutePath) => void
}) {
  return <Sidebar role="complementary" variant="inset">
    <SidebarHeader className="h-16 shrink-0 justify-center px-4">
      <Brand inverse />
    </SidebarHeader>
    <SidebarContent>
      <Navigation route={route} section={section} navigate={navigate} />
    </SidebarContent>
    <SidebarFooter>
      <SidebarSeparator />
      <SidebarMenu>
        <SidebarMenuItem><ThemeToggle sidebar /></SidebarMenuItem>
      </SidebarMenu>
    </SidebarFooter>
  </Sidebar>
}

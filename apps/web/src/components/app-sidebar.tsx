import { useState } from 'react'
import {
  ArrowLeft,
  ChevronRight,
  KeyRound,
  LogOut,
  ShieldCheck,
  UserRound,
  UsersRound,
} from 'lucide-react'
import type { AuthUserView } from '@/lib/api'
import { routeLabel, type RoutePath } from '@/lib/router'
import { NAV_GROUPS, ROUTE_ICONS, USER_MANAGEMENT_NAV_GROUPS, sectionsOf, type NavGroup } from '@/lib/nav'
import { Brand } from '@/components/layout'
import { Button } from '@/components/ui/button'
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

/** 工作区切换与普通导航一致：窄屏完成跳转后立即收起抽屉。 */
export function navigateWorkspace(
  path: RoutePath,
  navigate: (path: RoutePath) => void,
  isMobile: boolean,
  setOpenMobile: (open: boolean) => void,
) {
  navigate(path)
  if (isMobile) setOpenMobile(false)
}

function Navigation({ route, section, navigate, groups, ariaLabel }: {
  route: RoutePath
  section: string
  navigate: (path: RoutePath) => void
  groups: NavGroup[]
  ariaLabel: string
}) {
  const { isMobile, setOpenMobile } = useSidebar()
  // 手动展开/收起只对所在页面有效：切换页面后回到「只展开当前页所在父级」。
  const [manual, setManual] = useState<{ route: RoutePath; expanded: Partial<Record<RoutePath, boolean>> }>({ route, expanded: {} })
  const expanded = manual.route === route ? manual.expanded : {}
  const setExpanded = (path: RoutePath, value: boolean) => setManual({ route, expanded: { ...expanded, [path]: value } })

  return <nav aria-label={ariaLabel} className="flex flex-col gap-7">
    {groups.map(group => (
      <SidebarGroup key={group.label} role="region" aria-label={group.label} className="p-0">
        <SidebarGroupLabel asChild className="mb-3 h-auto px-3 text-[11px] font-medium text-sidebar-foreground/75">
          <p>{group.label}</p>
        </SidebarGroupLabel>
        <SidebarGroupContent>
          <SidebarMenu>
            {group.paths.map(path => {
              const label = routeLabel(path)
              const Icon = ROUTE_ICONS[path]
              const sections = sectionsOf(path)
              const active = route === path
              const open = (expanded[path] ?? active) && sections.length > 0
              const subId = `nav-sub-${path.slice(1).replaceAll('/', '-')}`
              return <SidebarMenuItem key={path}>
                <SidebarMenuButton
                  isActive={active}
                  aria-current={active ? 'page' : undefined}
                  className="h-[42px] gap-3 rounded-[10px] px-3"
                  onClick={() => {
                    navigate(path)
                    if (sections.length > 0) setExpanded(path, true)
                    if (isMobile) setOpenMobile(false)
                  }}
                >
                  <Icon className={cn('size-[18px]', !active && 'text-sidebar-foreground group-hover/menu-button:text-sidebar-hover-foreground')} />
                  <span>{label}</span>
                </SidebarMenuButton>
                {sections.length > 0 && <>
                  {/* 折叠按钮与导航按钮做成兄弟节点：按钮不能嵌套，父级点击始终进入页面并展开分区。 */}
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

function AccountActions({ user, onPassword, onLogout, onManageUsers, onSwitchPlatform, mobile = false }: {
  user: AuthUserView
  onPassword: () => void
  onLogout: () => void
  onManageUsers?: () => void
  onSwitchPlatform?: () => void
  mobile?: boolean
}) {
  return <div className="flex flex-col gap-2 pt-1">
    {mobile && <SidebarSeparator className="mx-0 mb-1" />}
    <div className="flex items-center gap-2.5 rounded-xl bg-sidebar-hover px-3 py-3 text-sidebar-hover-foreground">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-sidebar-hover-foreground/10 text-sidebar-hover-foreground"><UserRound className="size-4" /></span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium">{user.username}</p>
        <p className="mt-1 text-[11px] text-sidebar-foreground">{user.role === 'admin' ? '平台管理员' : '平台用户'}</p>
      </div>
      <ShieldCheck className="size-4 text-sidebar-foreground" aria-label="企业账号" />
    </div>
    {onManageUsers && <Button variant="ghost" size="sm" className="justify-start text-sidebar-foreground hover:bg-sidebar-hover hover:text-sidebar-hover-foreground" onClick={onManageUsers}>
      <UsersRound data-icon="inline-start" />账号管理
    </Button>}
    {onSwitchPlatform && <Button variant="ghost" size="sm" className="justify-start text-sidebar-foreground hover:bg-sidebar-hover hover:text-sidebar-hover-foreground" onClick={onSwitchPlatform}>
      <ArrowLeft data-icon="inline-start" />返回平台工作区
    </Button>}
    <div className="grid grid-cols-2 gap-1">
      <Button variant="ghost" size="sm" className="text-sidebar-foreground hover:bg-sidebar-hover hover:text-sidebar-hover-foreground" onClick={onPassword}><KeyRound data-icon="inline-start" />修改密码</Button>
      <Button variant="ghost" size="sm" className="text-sidebar-foreground hover:bg-sidebar-hover hover:text-sidebar-hover-foreground" onClick={onLogout}><LogOut data-icon="inline-start" />退出登录</Button>
    </div>
  </div>
}

export function AppSidebar({ route, section = '', navigate, user, onPassword, onLogout }: {
  route: RoutePath
  /** 当前页内分区（地址栏锚点去掉 #），用于高亮二级菜单。 */
  section?: string
  navigate: (path: RoutePath) => void
  user: AuthUserView
  onPassword: () => void
  onLogout: () => void
}) {
  const { isMobile, setOpenMobile } = useSidebar()
  const managingUsers = route === '/admin/users'
  const switchWorkspace = (path: RoutePath) => navigateWorkspace(path, navigate, isMobile, setOpenMobile)
  return <Sidebar role="complementary">
    <SidebarHeader className="h-[72px] shrink-0 justify-center px-5 py-0">
      <Brand inverse />
    </SidebarHeader>
    <SidebarContent className="px-3 py-6">
      <Navigation
        route={route}
        section={section}
        navigate={navigate}
        groups={managingUsers ? USER_MANAGEMENT_NAV_GROUPS : NAV_GROUPS}
        ariaLabel={managingUsers ? '管理员工作区导航' : '平台工作区主导航'}
      />
    </SidebarContent>
    <SidebarFooter className="shrink-0 p-3">
      <AccountActions
        mobile={isMobile}
        user={user}
        onPassword={onPassword}
        onLogout={onLogout}
        onManageUsers={!managingUsers && user.role === 'admin' ? () => switchWorkspace('/admin/users') : undefined}
        onSwitchPlatform={managingUsers && user.role === 'admin' ? () => switchWorkspace('/map') : undefined}
      />
    </SidebarFooter>
  </Sidebar>
}

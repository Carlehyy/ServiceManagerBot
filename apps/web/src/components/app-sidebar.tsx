import {
  Bot,
  BookOpen,
  KeyRound,
  LayoutDashboard,
  LogOut,
  MessagesSquare,
  Send,
  Settings2,
  ShieldCheck,
  UserRound,
  UsersRound,
  type LucideIcon,
} from 'lucide-react'
import type { AuthUserView } from '@/lib/api'
import { ADMIN_TABS, type RoutePath } from '@/lib/router'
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
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarSeparator,
  useSidebar,
} from '@/components/ui/sidebar'
import { cn } from '@/lib/utils'

export const ROUTE_ICONS: Record<RoutePath, LucideIcon> = {
  '/overview': LayoutDashboard,
  '/sessions': MessagesSquare,
  '/push': Send,
  '/users': UsersRound,
  '/roles': ShieldCheck,
  '/assistants': Bot,
  '/knowledge': BookOpen,
  '/system': Settings2,
}

export const NAV_GROUPS: Array<{ label: string; paths: RoutePath[] }> = [
  { label: '运行', paths: ['/overview', '/sessions', '/push'] },
  { label: '配置', paths: ['/users', '/roles', '/assistants'] },
  { label: '拓展', paths: ['/knowledge', '/system'] },
]

function Navigation({ route, navigate }: { route: RoutePath; navigate: (path: RoutePath) => void }) {
  const { isMobile, setOpenMobile } = useSidebar()
  return <nav aria-label="管理后台主导航" className="flex flex-col gap-7">
    {NAV_GROUPS.map(group => (
      <SidebarGroup key={group.label} role="region" aria-label={group.label} className="p-0">
          <SidebarGroupLabel asChild className="mb-3 h-auto px-3 text-[11px] font-medium text-sidebar-foreground/75">
            <p>{group.label}</p>
          </SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {group.paths.map(path => {
                const label = ADMIN_TABS.find(([routePath]) => routePath === path)?.[1] ?? path
                const Icon = ROUTE_ICONS[path]
                const active = route === path
                return <SidebarMenuItem key={path}>
                  <SidebarMenuButton
                    isActive={active}
                    aria-current={active ? 'page' : undefined}
                    className="h-[42px] gap-3 rounded-[10px] px-3"
                    onClick={() => {
                      navigate(path)
                      if (isMobile) setOpenMobile(false)
                    }}
                  >
                    <Icon className={cn('size-[18px]', !active && 'text-sidebar-foreground group-hover/menu-button:text-sidebar-hover-foreground')} />
                    <span>{label}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              })}
            </SidebarMenu>
          </SidebarGroupContent>
      </SidebarGroup>
    ))}
  </nav>
}

function AccountActions({ user, onPassword, onLogout, mobile = false }: {
  user: AuthUserView
  onPassword: () => void
  onLogout: () => void
  mobile?: boolean
}) {
  return <div className="flex flex-col gap-2 pt-1">
    {mobile && <SidebarSeparator className="mx-0 mb-1" />}
    <div className="flex items-center gap-2.5 rounded-xl bg-sidebar-hover px-3 py-3 text-sidebar-hover-foreground">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-sidebar-hover-foreground/10 text-sidebar-hover-foreground"><UserRound className="size-4" /></span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium">{user.username}</p>
        <p className="mt-1 text-[11px] text-sidebar-foreground">团队管理员</p>
      </div>
      <ShieldCheck className="size-4 text-sidebar-foreground" aria-label="企业账号" />
    </div>
    <div className="grid grid-cols-2 gap-1">
      <Button variant="ghost" size="sm" className="text-sidebar-foreground hover:bg-sidebar-hover hover:text-sidebar-hover-foreground" onClick={onPassword}><KeyRound data-icon="inline-start" />修改密码</Button>
      <Button variant="ghost" size="sm" className="text-sidebar-foreground hover:bg-sidebar-hover hover:text-sidebar-hover-foreground" onClick={onLogout}><LogOut data-icon="inline-start" />退出登录</Button>
    </div>
  </div>
}

export function AppSidebar({ route, navigate, user, onPassword, onLogout }: {
  route: RoutePath
  navigate: (path: RoutePath) => void
  user: AuthUserView
  onPassword: () => void
  onLogout: () => void
}) {
  const { isMobile } = useSidebar()
  return <Sidebar role="complementary">
    <SidebarHeader className="h-[72px] shrink-0 justify-center px-5 py-0">
      <Brand inverse />
    </SidebarHeader>
    <SidebarContent className="px-3 py-6">
      <Navigation route={route} navigate={navigate} />
    </SidebarContent>
    <SidebarFooter className="shrink-0 p-3">
      <AccountActions mobile={isMobile} user={user} onPassword={onPassword} onLogout={onLogout} />
    </SidebarFooter>
  </Sidebar>
}

import { useRef } from 'react'
import { AudioLines, ChevronDown, KeyRound, LogOut, MessageSquareText, UserRound } from 'lucide-react'
import { AUTH_ROLE_LABELS, type AuthUserView } from '@/lib/api'
import { Badge } from '@/components/reui/badge'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { SidebarMenuButton } from '@/components/ui/sidebar'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

/**
 * 页面左下角的账户入口：头像、显示名与角色，点开是账户菜单。
 * 触发器是侧栏菜单按钮，必须渲染在 SidebarProvider 里；菜单从按钮上方展开。
 */
export function AccountMenu({ user, onProfile, onPassword, onFeedback, onIsland, onLogout }: {
  user: AuthUserView
  onProfile: (trigger: HTMLButtonElement | null) => void
  onPassword: (trigger: HTMLButtonElement | null) => void
  onIsland: (trigger: HTMLButtonElement | null) => void
  onFeedback: (trigger: HTMLButtonElement | null) => void
  onLogout: () => void
}) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const suppressNextMenuFocusRef = useRef(false)
  const name = user.displayName?.trim() || user.username
  const initial = Array.from(name)[0]?.toUpperCase() || '管'

  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <SidebarMenuButton ref={triggerRef} type="button" size="lg" aria-label={`账户菜单，${name}`}>
        <Avatar>
          <AvatarFallback>{initial}</AvatarFallback>
        </Avatar>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 leading-tight">
          <span className="truncate font-medium">{name}</span>
          {/* 角色只作身份说明：admin 工作区现有用户管理与用户反馈两页，平台用户留在平台工作区，两者之间没有切换入口。 */}
          <span className="truncate text-xs text-sidebar-foreground/70">{AUTH_ROLE_LABELS[user.role]}</span>
        </span>
        <ChevronDown className="ml-auto" />
      </SidebarMenuButton>
    </DropdownMenuTrigger>
    <DropdownMenuContent
      align="start"
      side="top"
      sideOffset={4}
      className="w-64"
      onCloseAutoFocus={event => {
        if (!suppressNextMenuFocusRef.current) return
        event.preventDefault()
        suppressNextMenuFocusRef.current = false
      }}
    >
      <DropdownMenuLabel>
        <div className="flex items-center gap-3 py-1.5">
          <Avatar size="lg" aria-hidden><AvatarFallback>{initial}</AvatarFallback></Avatar>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex items-center gap-2 text-foreground">
              <span className="truncate text-sm font-semibold" title={name}>{name}</span>
              <Badge variant="outline">{AUTH_ROLE_LABELS[user.role]}</Badge>
            </div>
            <span className="truncate font-normal" title={user.username}>登录账号 {user.username}</span>
          </div>
        </div>
      </DropdownMenuLabel>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuItem onSelect={() => {
          suppressNextMenuFocusRef.current = true
          onProfile(triggerRef.current)
        }}><UserRound />用户信息</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => {
          suppressNextMenuFocusRef.current = true
          onPassword(triggerRef.current)
        }}><KeyRound />修改密码</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => {
          suppressNextMenuFocusRef.current = true
          onFeedback(triggerRef.current)
        }}><MessageSquareText />意见反馈</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => {
          suppressNextMenuFocusRef.current = true
          onIsland(triggerRef.current)
        }}><AudioLines />灵动岛屿</DropdownMenuItem>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuItem onSelect={onLogout}><LogOut />退出登录</DropdownMenuItem>
      </DropdownMenuGroup>
    </DropdownMenuContent>
  </DropdownMenu>
}

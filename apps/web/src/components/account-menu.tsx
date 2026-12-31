import { useRef } from 'react'
import { AudioLines, Cat, Fingerprint, Smartphone, Ellipsis, KeyRound, LogOut, MessageSquareText, UserRound } from 'lucide-react'
import { AUTH_ROLE_LABELS, type AuthUserView } from '@/lib/api'
import { Badge } from '@/components/reui/badge'
import { AccountAvatar } from './account-avatar'
import { SidebarMenuButton, useSidebar } from '@/components/ui/sidebar'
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
 * 页面左下角的账户入口：头像与显示名单行排列，角色保留在菜单内。
 * 触发器是侧栏菜单按钮，必须渲染在 SidebarProvider 里；桌面向右对齐底边，窄屏在抽屉内向上展开。
 */
export function AccountMenu({ user, discovery, onProfile, onPassword, onFeedback, onIsland, onPortrait, onRemote, onAssistant, onLogout }: {
  user: AuthUserView
  onProfile: (trigger: HTMLButtonElement | null) => void
  onPassword: (trigger: HTMLButtonElement | null) => void
  onIsland: (trigger: HTMLButtonElement | null) => void
  onFeedback: (trigger: HTMLButtonElement | null) => void
  discovery?: boolean
  onPortrait: () => void
  onRemote: (trigger: HTMLButtonElement | null) => void
  onAssistant: () => void
  onLogout: () => void
}) {
  const { isMobile, setOpenMobile } = useSidebar()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const suppressNextMenuFocusRef = useRef(false)
  const unread = discovery && user.role === 'user'
  const name = user.displayName?.trim() || user.username

  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <SidebarMenuButton ref={triggerRef} type="button" size="lg" aria-label={`账户菜单，${name}${unread ? '，用户画像有新发现' : ''}`}>
        <AccountAvatar name={name} value={user.avatar?.value} />
        <span className="min-w-0 flex-1 truncate font-medium group-data-[collapsible=icon]:hidden">{name}</span>
        {unread && <Badge variant="info-light" radius="full">新发现</Badge>}
        <Ellipsis aria-hidden className="text-muted-foreground group-data-[collapsible=icon]:hidden" />
      </SidebarMenuButton>
    </DropdownMenuTrigger>
    <DropdownMenuContent
      align={isMobile ? 'start' : 'end'}
      side={isMobile ? 'top' : 'right'}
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
          <AccountAvatar name={name} value={user.avatar?.value} size="lg" />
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
        {user.role === 'user' && <DropdownMenuItem onSelect={() => {
          if (isMobile) setOpenMobile(false)
          onPortrait()
        }}><Fingerprint />用户画像{unread && <Badge variant="info-light" radius="full">新发现</Badge>}</DropdownMenuItem>}
        {user.role === 'user' && <DropdownMenuItem onSelect={() => {
          suppressNextMenuFocusRef.current = true
          onRemote(triggerRef.current)
        }}><Smartphone />远程控制</DropdownMenuItem>}
        {user.role === 'user' && <DropdownMenuItem onSelect={() => {
          if (isMobile) setOpenMobile(false)
          onAssistant()
        }}><Cat />超级助理</DropdownMenuItem>}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuItem onSelect={onLogout}><LogOut />退出登录</DropdownMenuItem>
      </DropdownMenuGroup>
    </DropdownMenuContent>
  </DropdownMenu>
}

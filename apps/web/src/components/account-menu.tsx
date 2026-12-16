import { useRef } from 'react'
import { ChevronDown, KeyRound, LogOut, UserRound } from 'lucide-react'
import { AUTH_ROLE_LABELS, type AuthUserView } from '@/lib/api'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

export function AccountMenu({ user, onProfile, onPassword, onLogout }: {
  user: AuthUserView
  onProfile: (trigger: HTMLButtonElement | null) => void
  onPassword: (trigger: HTMLButtonElement | null) => void
  onLogout: () => void
}) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const suppressNextMenuFocusRef = useRef(false)
  const name = user.displayName?.trim() || user.username
  const initial = Array.from(name)[0]?.toUpperCase() || '管'

  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button ref={triggerRef} type="button" variant="ghost" className="min-w-0 gap-2" aria-label={`账户菜单，${name}`}>
        <Avatar size="sm">
          <AvatarFallback>{initial}</AvatarFallback>
        </Avatar>
        <span className="hidden max-w-28 truncate sm:inline">{name}</span>
        <ChevronDown data-icon="inline-end" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent
      align="start"
      className="w-60"
      onCloseAutoFocus={event => {
        if (!suppressNextMenuFocusRef.current) return
        event.preventDefault()
        suppressNextMenuFocusRef.current = false
      }}
    >
      <DropdownMenuLabel>
        <div className="flex min-w-0 flex-col gap-1">
          <span className="truncate">{name}</span>
          <span className="truncate font-normal text-muted-foreground">登录账号 {user.username}</span>
          {/* 角色只作身份说明：admin 只在用户管理，平台用户只在平台工作区，两者之间没有切换入口。 */}
          <span className="truncate font-normal text-muted-foreground">{AUTH_ROLE_LABELS[user.role]}</span>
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
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuItem onSelect={onLogout}><LogOut />退出登录</DropdownMenuItem>
      </DropdownMenuGroup>
    </DropdownMenuContent>
  </DropdownMenu>
}

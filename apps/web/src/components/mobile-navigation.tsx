import { Badge } from '@/components/reui/badge'
import { Ellipsis, MessageCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useSidebar } from '@/components/ui/sidebar'
import { ROUTE_ICONS } from '@/lib/nav'
import type { RoutePath } from '@/lib/router'

const shortcuts = [
  ['/digital-employee', '数字员工'],
  ['/todo', '日程'],
  ['/notes', '笔记'],
] as const

export function MobileNavigation({ route, navigate, unread = 0 }: { route: RoutePath; unread?: number; navigate: (path: RoutePath) => void }) {
  const { openMobile, setOpenMobile } = useSidebar()
  return <nav aria-label="手机快捷导航" className="grid shrink-0 grid-cols-4 gap-1 border-t bg-card px-2 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] md:hidden">
    {shortcuts.map(([path, label]) => {
      const Icon = ROUTE_ICONS[path]
      return <Button key={path} type="button" variant={route === path ? 'secondary' : 'ghost'}
        aria-current={route === path ? 'page' : undefined} onClick={() => navigate(path)}>
        {path === '/todo' && unread > 0 ? <>
          {label}
          <Badge variant="primary-light" radius="full">
            <MessageCircle aria-hidden className="hidden min-[380px]:inline" />
            <span className="sr-only">未读消息 {unread} 条</span>
            <span aria-hidden>{unread > 99 ? '99+' : unread}</span>
          </Badge>
        </> : <><Icon aria-hidden className="hidden min-[380px]:inline" />{label}</>}
      </Button>
    })}
    <Button type="button" variant={shortcuts.some(([path]) => route === path) ? 'ghost' : 'secondary'}
      aria-expanded={openMobile} aria-haspopup="dialog" onClick={() => setOpenMobile(true)}>
      <Ellipsis aria-hidden className="hidden min-[380px]:inline" />更多
    </Button>
  </nav>
}

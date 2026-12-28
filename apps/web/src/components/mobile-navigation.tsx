import { Ellipsis } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useSidebar } from '@/components/ui/sidebar'
import { ROUTE_ICONS } from '@/lib/nav'
import type { RoutePath } from '@/lib/router'

const shortcuts = [
  ['/digital-employee', '数字员工'],
  ['/todo', '项目'],
  ['/notes', '笔记'],
] as const

export function MobileNavigation({ route, navigate }: { route: RoutePath; navigate: (path: RoutePath) => void }) {
  const { openMobile, setOpenMobile } = useSidebar()
  return <nav aria-label="手机快捷导航" className="grid shrink-0 grid-cols-4 gap-1 border-t bg-card px-2 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] md:hidden">
    {shortcuts.map(([path, label]) => {
      const Icon = ROUTE_ICONS[path]
      return <Button key={path} type="button" variant={route === path ? 'secondary' : 'ghost'}
        aria-current={route === path ? 'page' : undefined} onClick={() => navigate(path)}>
        <Icon aria-hidden className="hidden min-[380px]:inline" />{label}
      </Button>
    })}
    <Button type="button" variant={shortcuts.some(([path]) => route === path) ? 'ghost' : 'secondary'}
      aria-expanded={openMobile} aria-haspopup="dialog" onClick={() => setOpenMobile(true)}>
      <Ellipsis aria-hidden className="hidden min-[380px]:inline" />更多
    </Button>
  </nav>
}

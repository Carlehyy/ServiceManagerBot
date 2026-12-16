import { useEffect, useState } from 'react'
import { Search } from 'lucide-react'
import type { AuthRole } from '@/lib/api'
import { ADMIN_TABS, USER_MANAGEMENT_TABS, type RoutePath, type RouteTab } from '@/lib/router'
import { HIDDEN_ROUTES, MORE_GROUP_LABEL, ROUTE_ICONS } from '@/lib/nav'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from '@/components/ui/command'
import { Kbd, KbdGroup } from '@/components/ui/kbd'

/** 平台搜索范围不变；只有 admin 额外看到用户管理，缺省按普通用户处理以避免误暴露入口。 */
export function searchableTabs(role: AuthRole = 'user'): readonly RouteTab[] {
  return role === 'admin' ? [...ADMIN_TABS, ...USER_MANAGEMENT_TABS] : ADMIN_TABS
}

/** 顶栏页面搜索：shadcn 标准的命令面板——搜索按钮 + Ctrl/Cmd+K 打开 CommandDialog，方向键选择、回车跳转。 */
export function GlobalSearch({ navigate, role = 'user' }: { navigate: (path: RoutePath) => void; role?: AuthRole }) {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setOpen(value => !value)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const go = (path: RoutePath) => {
    navigate(path)
    setOpen(false)
  }

  // 不在平台侧栏的页面（会话记录、消息推送）单独成组；管理入口仅加入 admin 的页面导航。
  const tabs = searchableTabs(role)
  const visible = tabs.filter(([path]) => !HIDDEN_ROUTES.includes(path))
  const hidden = ADMIN_TABS.filter(([path]) => HIDDEN_ROUTES.includes(path))
  const item = ([path, label]: readonly [RoutePath, string]) => {
    const Icon = ROUTE_ICONS[path]
    return <CommandItem key={path} value={label} onSelect={() => go(path)}>
      <Icon /><span>{label}</span><CommandShortcut className="font-mono">{path}</CommandShortcut>
    </CommandItem>
  }

  return <>
    <Button
      type="button"
      variant="outline"
      aria-label="搜索页面或功能"
      onClick={() => setOpen(true)}
      className="min-w-0 justify-start gap-2 sm:w-64 sm:justify-between"
    >
      <span className="flex min-w-0 items-center gap-2">
        <Search data-icon="inline-start" />
        <span className="hidden truncate sm:inline">搜索页面或功能</span>
      </span>
      <KbdGroup className="hidden shrink-0 sm:flex"><Kbd>Ctrl</Kbd><Kbd>K</Kbd></KbdGroup>
    </Button>
    <CommandDialog open={open} onOpenChange={setOpen} showCloseButton={false} title="搜索页面或功能" description="搜索并跳转到工作台页面">
      <Command>
        <CommandInput placeholder="搜索页面或功能" aria-label="搜索页面或功能" />
        <CommandList>
          <CommandEmpty>没有匹配的页面或功能</CommandEmpty>
          <CommandGroup heading="页面导航">{visible.map(item)}</CommandGroup>
          <CommandGroup heading={MORE_GROUP_LABEL}>{hidden.map(item)}</CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  </>
}

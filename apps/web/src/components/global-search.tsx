import { useEffect, useState } from 'react'
import { Search } from 'lucide-react'
import { ADMIN_TABS, type RoutePath } from '@/lib/router'
import { HIDDEN_ROUTES, MORE_GROUP_LABEL, ROUTE_ICONS } from '@/lib/nav'
import { Button } from '@/components/ui/button'
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Kbd, KbdGroup } from '@/components/ui/kbd'

/** 顶栏页面搜索：shadcn 标准的命令面板——搜索按钮 + Ctrl/Cmd+K 打开 CommandDialog，方向键选择、回车跳转。 */
export function GlobalSearch({ navigate }: { navigate: (path: RoutePath) => void }) {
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

  // 不在侧栏的页面（会话记录、消息推送）单独成组，仍可经搜索进入。
  const visible = ADMIN_TABS.filter(([path]) => !HIDDEN_ROUTES.includes(path))
  const hidden = ADMIN_TABS.filter(([path]) => HIDDEN_ROUTES.includes(path))
  const item = ([path, label]: readonly [RoutePath, string]) => {
    const Icon = ROUTE_ICONS[path]
    return <CommandItem key={path} value={`${label} ${path}`} onSelect={() => go(path)}>
      <Icon /><span>{label}</span><span className="ml-auto font-mono text-[10px] text-muted-foreground">{path}</span>
    </CommandItem>
  }

  return <>
    <Button
      type="button"
      variant="outline"
      aria-label="搜索页面或功能"
      onClick={() => setOpen(true)}
      className="hidden h-10 w-full max-w-[360px] justify-between gap-2 rounded-full border-0 bg-secondary px-4 font-normal text-muted-foreground hover:bg-secondary hover:text-muted-foreground md:flex"
    >
      <span className="flex min-w-0 items-center gap-2">
        <Search className="size-4 shrink-0" />
        <span className="truncate">搜索页面或功能</span>
      </span>
      <KbdGroup className="shrink-0"><Kbd>Ctrl</Kbd><Kbd>K</Kbd></KbdGroup>
    </Button>
    <CommandDialog open={open} onOpenChange={setOpen} showCloseButton={false}>
      <CommandInput wrapperClassName="h-12 border-b" placeholder="搜索页面或功能" aria-label="搜索页面或功能" />
      <CommandList>
        <CommandEmpty>没有匹配的页面或功能</CommandEmpty>
        <CommandGroup heading="页面导航">{visible.map(item)}</CommandGroup>
        <CommandGroup heading={MORE_GROUP_LABEL}>{hidden.map(item)}</CommandGroup>
      </CommandList>
    </CommandDialog>
  </>
}

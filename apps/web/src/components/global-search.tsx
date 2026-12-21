import { useEffect, useState } from 'react'
import { useCommandState } from 'cmdk'
import { ClipboardList, GraduationCap, Map as MapIcon, Network, Search, type LucideIcon } from 'lucide-react'
import type { AuthRole } from '@/lib/api'
import { ADMIN_TABS, USER_MANAGEMENT_TABS, type RoutePath, type RouteTab } from '@/lib/router'
import { HIDDEN_ROUTES, MORE_GROUP_LABEL, ROUTE_ICONS } from '@/lib/nav'
import type { MapSearchEntry, MapSearchKind } from '@/pages/admin/map/search'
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

const MAP_KIND_ICONS: Record<MapSearchKind, LucideIcon> = {
  section: MapIcon,
  work: ClipboardList,
  growth: GraduationCap,
  domain: Network,
}

/**
 * 作战地图分组：没输入关键词时只列五个分区，输入后才列出小类、学习主题与领域条目，
 * 免得几十条地图条目把下面的「更多页面」挤出视野。
 */
function MapSearchGroup({ entries, onPick }: { entries: MapSearchEntry[]; onPick: (hash: string) => void }) {
  const search = useCommandState(state => state.search)
  const shown = search.trim() ? entries : entries.filter(entry => entry.kind === 'section')
  if (shown.length === 0) return null
  return <CommandGroup heading="作战地图">
    {shown.map(entry => {
      const Icon = MAP_KIND_ICONS[entry.kind]
      return <CommandItem key={`${entry.kind}:${entry.hash}`} value={entry.value} onSelect={() => onPick(entry.hash)}>
        <Icon /><span>{entry.label}</span>
        <CommandShortcut>{entry.hint}</CommandShortcut>
      </CommandItem>
    })}
  </CommandGroup>
}

/** 平台搜索范围不变；admin 额外看到管理员工作区的入口（用户管理与用户反馈），缺省按普通用户处理以避免误暴露入口。 */
export function searchableTabs(role: AuthRole = 'user'): readonly RouteTab[] {
  return role === 'admin' ? [...ADMIN_TABS, ...USER_MANAGEMENT_TABS] : ADMIN_TABS
}

/** 顶栏页面搜索：shadcn 标准的命令面板——搜索按钮 + Ctrl/Cmd+K 打开 CommandDialog，方向键选择、回车跳转。 */
export function GlobalSearch({ navigate, role = 'user' }: { navigate: (path: RoutePath, hash?: string) => void; role?: AuthRole }) {
  const [open, setOpen] = useState(false)
  // 作战地图的条目随地图页按需加载，不把地图数据打进首屏包。
  const [mapEntries, setMapEntries] = useState<MapSearchEntry[]>([])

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

  useEffect(() => {
    if (!open || mapEntries.length > 0) return
    let cancelled = false
    import('@/pages/admin/map/search')
      .then(module => { if (!cancelled) setMapEntries(module.buildMapSearchEntries()) })
      .catch(() => { /* 地图条目加载失败时只保留页面导航 */ })
    return () => { cancelled = true }
  }, [open, mapEntries.length])

  const go = (path: RoutePath, hash?: string) => {
    navigate(path, hash)
    setOpen(false)
  }

  // 不在平台侧栏的页面（会话记录、消息推送）单独成组；管理入口仅加入 admin 的页面导航。
  const tabs = searchableTabs(role)
  const visible = tabs.filter(([path]) => !HIDDEN_ROUTES.includes(path))
  const hidden = ADMIN_TABS.filter(([path]) => HIDDEN_ROUTES.includes(path))
  // 匹配用标签加路径：输入 push、sessions 这样的路径词也能搜到页面。
  const item = ([path, label]: readonly [RoutePath, string]) => {
    const Icon = ROUTE_ICONS[path]
    return <CommandItem key={path} value={`${label} ${path}`} onSelect={() => go(path)}>
      <Icon /><span>{label}</span><CommandShortcut className="font-mono">{path}</CommandShortcut>
    </CommandItem>
  }

  return <>
    <Button
      type="button"
      variant="outline"
      aria-label="搜索页面或功能"
      onClick={() => setOpen(true)}
      className="absolute left-1/2 -translate-x-1/2 min-w-0 justify-start gap-2 sm:w-72 sm:justify-between"
    >
      <span className="flex min-w-0 items-center gap-2">
        <Search data-icon="inline-start" />
        <span className="hidden truncate sm:inline">搜索页面或功能</span>
      </span>
      <KbdGroup className="hidden shrink-0 sm:flex"><Kbd>{typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'}</Kbd><Kbd>K</Kbd></KbdGroup>
    </Button>
    <CommandDialog open={open} onOpenChange={setOpen} showCloseButton={false} title="搜索页面或功能" description="搜索并跳转到工作台页面">
      <Command>
        <CommandInput placeholder="搜索页面或功能" aria-label="搜索页面或功能" />
        <CommandList>
          <CommandEmpty>没有匹配的页面或功能</CommandEmpty>
          <CommandGroup heading="页面导航">{visible.map(item)}</CommandGroup>
          {mapEntries.length > 0 && <MapSearchGroup entries={mapEntries} onPick={hash => go('/map', hash)} />}
          <CommandGroup heading={MORE_GROUP_LABEL}>{hidden.map(item)}</CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  </>
}

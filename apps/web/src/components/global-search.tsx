import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'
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
  tile: MapIcon,
  work: ClipboardList,
  growth: GraduationCap,
  domain: Network,
}

/**
 * 作战地图分组：没输入关键词时只列分区，输入后才列出小类、学习主题与领域条目，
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

export function SearchTrigger({ compact, onOpen }: { compact: boolean; onOpen: () => void }) {
  return (
    <Button
      type="button"
      variant="outline"
      size={compact ? 'icon' : 'default'}
      aria-label="搜索页面或功能"
      title="搜索页面或功能"
      onClick={onOpen}
      className={compact ? undefined : 'min-w-0 w-full justify-between gap-2'}
    >
      <span className="flex min-w-0 items-center gap-2">
        <Search data-icon="inline-start" />
        {!compact && <span className="truncate">搜索页面或功能</span>}
      </span>
      {!compact && <KbdGroup className="shrink-0"><Kbd>{typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'}</Kbd><Kbd>K</Kbd></KbdGroup>}
    </Button>
  )
}

/** 命令面板独立于移动端抽屉，关闭侧栏后快捷键仍有效。 */
export function GlobalSearch({ navigate, role = 'user', open, setOpen }: {
  navigate: (path: RoutePath, hash?: string) => void
  role?: AuthRole
  open: boolean
  setOpen: Dispatch<SetStateAction<boolean>>
}) {
  // 作战地图的条目按需加载，不把地图数据打进首屏包。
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
  }, [setOpen])

  useEffect(() => {
    if (!open) return
    setMapEntries([])
    let cancelled = false
    import('@/pages/admin/map/search')
      .then(module => module.publishedSearchEntries())
      .then(entries => { if (!cancelled) setMapEntries(entries) })
      .catch(() => { /* 地图条目加载失败时只保留页面导航 */ })
    return () => { cancelled = true }
  }, [open])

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

  return <CommandDialog open={open} onOpenChange={setOpen} showCloseButton={false} title="搜索页面或功能" description="搜索并跳转到平台页面">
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
}

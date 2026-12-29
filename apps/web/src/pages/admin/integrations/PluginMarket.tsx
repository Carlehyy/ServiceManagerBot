import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  BriefcaseBusiness,
  ChartNoAxesCombined,
  Clapperboard,
  Gamepad2,
  Heart,
  LayoutGrid,
  MessageCircle,
  Newspaper,
  Search,
  Server,
  Smile,
  Sparkles,
  Store,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react'
import type { Skin } from '@/lib/theme'
import { Button } from '@/components/ui/button'
import { PluginDownload } from './PluginDownload'
import { Badge } from '@/components/reui/badge'
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { pluginGroups, type PluginGroup } from '../../../../../smbot/src/integrations/plugins/groups'
import { category, groupLabels, PluginIcon, type Summary } from './PluginDetails'

export type Entry = Summary & {
  group: PluginGroup
  versions?: string[]
  digest: string
  example?: string
  tools: string[]
}
type Installed = { source: string; id: string; manifest: Summary; enabled: boolean }
const groups = ['all', ...pluginGroups] as const
type Group = (typeof groups)[number]
const cardGrid = 'grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2'
const icons = {
  all: [LayoutGrid, 'orange'],
  lifestyle: [Heart, 'rose'],
  news: [Newspaper, 'blue'],
  finance: [ChartNoAxesCombined, 'green'],
  media: [Clapperboard, 'red'],
  fun: [Smile, 'amber'],
  games: [Gamepad2, 'violet'],
  tools: [Wrench, 'teal'],
  ops: [Server, 'slate'],
  business: [BriefcaseBusiness, 'blue'],
  skill: [Sparkles, 'violet'],
  messaging: [MessageCircle, 'teal'],
} satisfies Record<Group, [LucideIcon, Skin]>
const label = (g: Group) => (g === 'all' ? '全部分类' : groupLabels[g])

function installation(entry: Entry, items: Installed[]) {
  // A custom archive with the same identifier must not impersonate a reviewed release.
  return items.find((item) => item.manifest.id === entry.id)
}
type Filter = 'all' | 'available' | 'installed'
function fromMarket(owned?: Installed) {
  return owned?.source === 'market'
}
export function matchesEntry(entry: Entry, group: Group, query: string, filter: Filter, owned?: Installed) {
  if (group !== 'all' && entry.group !== group) return false
  if (filter === 'installed' && !fromMarket(owned)) return false
  if (filter === 'available' && owned) return false
  const fields = [entry.name, entry.id, category(entry), entry.description, entry.example, ...entry.tools]
    .join(' ')
    .toLowerCase()
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => fields.includes(word))
}

export function PluginMarket({
  entries,
  items,
  busy,
  onBack,
  onInstall,
  onManage,
}: {
  entries: Entry[]
  items: Installed[]
  busy: boolean
  onBack: () => void
  onInstall: (entry: Entry, button: HTMLButtonElement) => void
  onManage: (id: string, button: HTMLButtonElement) => void
}) {
  const [group, setGroup] = useState<Group>('all')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const back = useRef<HTMLButtonElement>(null)
  const search = useRef<HTMLInputElement>(null)
  useEffect(() => {
    back.current?.focus()
  }, [])
  const count = (g: Group) => (g === 'all' ? entries.length : entries.filter((entry) => entry.group === g).length)
  const shown = entries
    .map((entry) => ({ entry, owned: installation(entry, items) }))
    .filter(({ entry, owned }) => matchesEntry(entry, group, query, filter, owned))
  const emptyGroup = !count(group)
  function clear() {
    setQuery('')
    setFilter('all')
    setGroup('all')
  }
  return (
    <div className="@container">
      <span role="status" className="sr-only">
        {label(group)}，匹配 {shown.length} 个插件
      </span>
      <div className="grid min-w-0 gap-5 @3xl:grid-cols-[12rem_minmax(0,1fr)]">
        <nav aria-label="市场分类" className="hidden flex-col gap-1 @3xl:flex">
          {groups.map((g) => {
            const [Icon, color] = icons[g]
            return (
              <Button
                key={g}
                variant={group === g ? 'secondary' : 'ghost'}
                className="justify-start"
                aria-pressed={group === g}
                aria-label={label(g)}
                disabled={busy}
                onClick={() => setGroup(g)}
              >
                <Icon aria-hidden data-icon="inline-start" data-swatch={color} />
                {label(g)}
                <span className="ml-auto text-muted-foreground tabular-nums">{count(g)}</span>
              </Button>
            )
          })}
        </nav>
        <div className="flex min-w-0 flex-col gap-4">
          <div role="group" aria-label="插件市场" className={cardGrid}>
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
              <InputGroup>
                <InputGroupInput
                  ref={search}
                  aria-label="搜索插件"
                  placeholder="搜索名称、分类或功能"
                  value={query}
                  maxLength={100}
                  disabled={busy}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <InputGroupAddon>
                  <Search aria-hidden />
                </InputGroupAddon>
                {query && (
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton size="icon-xs" aria-label="清空搜索" disabled={busy} onClick={() => {
                      setQuery('')
                      search.current?.focus()
                    }}>
                      <X aria-hidden />
                    </InputGroupButton>
                  </InputGroupAddon>
                )}
              </InputGroup>
              <Select value={filter} disabled={busy} onValueChange={(v) => setFilter(v as Filter)}>
                <SelectTrigger aria-label="安装状态">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部状态</SelectItem>
                  <SelectItem value="available">可安装</SelectItem>
                  <SelectItem value="installed">已安装</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Select value={group} disabled={busy} onValueChange={(v) => setGroup(v as Group)}>
                <SelectTrigger aria-label="市场分类" className="@3xl:hidden">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {groups.map((g) => (
                    <SelectItem key={g} value={g}>
                      {label(g)} · {count(g)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="ml-auto flex items-center gap-2">
                <Button id="plugin-market-back" ref={back} variant="outline" disabled={busy} onClick={onBack}>
                  <ArrowLeft data-icon="inline-start" />
                  我的插件
                </Button>
              </div>
            </div>
          </div>
          {!shown.length ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">{emptyGroup ? <Store /> : <Search />}</EmptyMedia>
                <EmptyTitle>{emptyGroup ? '该分类暂无上架插件' : '没有匹配的插件'}</EmptyTitle>
                <EmptyDescription>
                  {emptyGroup ? '可切换到其他分类查看已上架插件。' : '试试其他关键词或安装状态。'}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button disabled={busy} variant="outline" onClick={clear}>
                  {emptyGroup ? '查看全部插件' : '清除筛选'}
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            <ul aria-label="市场插件" className={cardGrid}>
              {shown.map(({ entry, owned }) => {
                const installed = fromMarket(owned)
                return (
                  <li key={entry.id} className="flex min-w-0">
                    <Card className="min-w-0 flex-1">
                      <CardHeader className="flex-1">
                        <div className="flex min-w-0 items-start gap-3">
                          <PluginIcon m={entry} />
                          <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
                            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
                              <CardTitle>{entry.name}</CardTitle>
                              <Badge variant="outline">{category(entry)}</Badge>
                            </div>
                            <CardDescription>{entry.description}</CardDescription>
                          </div>
                        </div>
                      </CardHeader>
                      <CardFooter className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">
                          {entry.kind === 'octop' ? 'Octop' : '插件市场'} · v{entry.version}
                        </span>
                        <div className="flex flex-wrap items-center gap-2">
                          {installed && <Badge variant="success-light">{owned?.enabled ? '已启用' : '已安装'}</Badge>}
                          <PluginDownload source="market" plugin={entry} versions={entry.versions} disabled={busy} />
                          {owned ? (
                            installed ? (
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={busy}
                                aria-label={
                                  (owned.manifest.version === entry.version ? '管理' : '切换版本') + entry.name
                                }
                                onClick={(e) => onManage(owned.id, e.currentTarget)}
                              >
                                {owned.manifest.version === entry.version ? '管理' : '切换版本'}
                              </Button>
                            ) : (
                              <span className="text-xs text-muted-foreground">个人插件已占用此标识</span>
                            )
                          ) : (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={busy}
                              aria-label={'安装' + entry.name}
                              onClick={(e) => onInstall(entry, e.currentTarget)}
                            >
                              安装
                            </Button>
                          )}
                        </div>
                      </CardFooter>
                    </Card>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  )
}

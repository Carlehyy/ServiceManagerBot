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
  Upload,
  Wrench,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/reui/badge'
import { Card, CardAction, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { PageHead } from '@/components/layout'
import { pluginGroups } from '../../../../../smbot/src/integrations/plugins/groups'
import type { MarketManifest } from '../../../../../smbot/src/integrations/plugins/octop'
import { category, groupLabels, PluginIcon, type Summary } from './PluginDetails'

export type Entry = MarketManifest & { digest: string }
type Installed = { id: string; manifest: Summary; enabled: boolean }
const groups = ['all', ...pluginGroups] as const
type Group = (typeof groups)[number]
const icons = {
  all: LayoutGrid,
  lifestyle: Heart,
  news: Newspaper,
  finance: ChartNoAxesCombined,
  media: Clapperboard,
  fun: Smile,
  games: Gamepad2,
  tools: Wrench,
  ops: Server,
  business: BriefcaseBusiness,
  skill: Sparkles,
  messaging: MessageCircle,
}
const label = (g: Group) => (g === 'all' ? '全部分类' : groupLabels[g])

function installation(entry: Entry, items: Installed[]) {
  // A custom archive with the same identifier must not impersonate a reviewed release.
  return items.find((item) => item.manifest.id === entry.id)
}
type Filter = 'all' | 'available' | 'installed'
export function matchesEntry(entry: Entry, group: Group, query: string, filter: Filter, owned?: Installed) {
  if (group !== 'all' && entry.group !== group) return false
  if (filter === 'installed' && owned?.manifest.kind !== 'octop') return false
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
  onUpload,
  onInstall,
  onManage,
}: {
  entries: Entry[]
  items: Installed[]
  busy: boolean
  onBack: () => void
  onUpload: () => void
  onInstall: (entry: Entry, button: HTMLButtonElement) => void
  onManage: (id: string, button: HTMLButtonElement) => void
}) {
  const [group, setGroup] = useState<Group>('all')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const back = useRef<HTMLButtonElement>(null)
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
    <>
      <PageHead
        title="插件市场"
        desc="安装后仅本人可见，启用后超级助理才能调用。"
        right={
          <>
            <Button id="plugin-market-back" ref={back} variant="outline" disabled={busy} onClick={onBack}>
              <ArrowLeft data-icon="inline-start" />
              我的插件
            </Button>
            <Button disabled={busy} onClick={onUpload}>
              <Upload data-icon="inline-start" />
              上传插件
            </Button>
          </>
        }
      />
      <div className="grid min-w-0 gap-5 md:grid-cols-[12rem_minmax(0,1fr)]">
        <nav aria-label="市场分类" className="hidden flex-col gap-1 md:flex">
          {groups.map((g) => {
            const Icon = icons[g]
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
                <Icon data-icon="inline-start" />
                {label(g)}
                <span className="ml-auto text-muted-foreground tabular-nums">{count(g)}</span>
              </Button>
            )
          })}
        </nav>
        <div className="flex min-w-0 flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-full sm:min-w-0 sm:flex-1">
              <InputGroup>
                <InputGroupInput
                  type="text"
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
                    <InputGroupButton size="icon-xs" aria-label="清空搜索" disabled={busy} onClick={() => setQuery('')}>
                      <X />
                    </InputGroupButton>
                  </InputGroupAddon>
                )}
              </InputGroup>
            </div>
            <Select value={group} disabled={busy} onValueChange={(v) => setGroup(v as Group)}>
              <SelectTrigger aria-label="市场分类" className="flex-1 md:hidden">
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
          <div className="flex items-center justify-between gap-3">
            <h2 className="font-medium">{group === 'all' ? '全部插件' : label(group)}</h2>
            <span className="text-sm text-muted-foreground" role="status">
              共 {shown.length} 个插件
            </span>
          </div>
          {!shown.length ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">{emptyGroup ? <Store /> : <Search />}</EmptyMedia>
                <EmptyTitle>{emptyGroup ? '该分类暂无上架插件' : '没有匹配的插件'}</EmptyTitle>
                <EmptyDescription>
                  {emptyGroup ? '可上传自己的插件包，安装后在「我的插件」中管理。' : '试试其他关键词或安装状态。'}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button disabled={busy} variant="outline" onClick={clear}>
                  {emptyGroup ? '查看全部插件' : '清除筛选'}
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            <ul aria-label="市场插件" className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
              {shown.map(({ entry, owned }) => {
                const installed = owned?.manifest.kind === 'octop'
                return (
                  <li key={entry.id} className="flex min-w-0">
                    <Card className="min-w-0 flex-1">
                      <CardHeader className="flex-1">
                        <div className="flex min-w-0 items-start gap-3">
                          <PluginIcon m={entry} enabled={installed && owned.enabled} />
                          <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
                            <CardTitle>{entry.name}</CardTitle>
                            <CardDescription>{entry.description}</CardDescription>
                          </div>
                        </div>
                        <CardAction>
                          <Badge variant="secondary">{category(entry)}</Badge>
                        </CardAction>
                      </CardHeader>
                      <CardFooter className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">Octop · v{entry.version}</span>
                        {owned ? (
                          installed ? (
                            <div className="flex items-center gap-2">
                              <Badge variant={owned.enabled ? 'success-light' : 'outline'}>
                                {owned.enabled ? '已启用' : '已安装'}
                              </Badge>
                              <Button
                                variant="outline"
                                disabled={busy}
                                aria-label={'管理' + entry.name}
                                onClick={(e) => onManage(owned.id, e.currentTarget)}
                              >
                                管理
                              </Button>
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">个人插件已占用此标识</span>
                          )
                        ) : (
                          <Button
                            variant="outline"
                            disabled={busy}
                            aria-label={'安装' + entry.name}
                            onClick={(e) => onInstall(entry, e.currentTarget)}
                          >
                            安装
                          </Button>
                        )}
                      </CardFooter>
                    </Card>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
    </>
  )
}

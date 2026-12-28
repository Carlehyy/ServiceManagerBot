import { useContext, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Bot, ChartSpline, ChevronRight, Plus, Search, Settings2 } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertTitle, AlertDescription, AlertAction } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardTitle, CardContent, CardFooter } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Spinner } from '@/components/ui/spinner'
import { api } from '@/lib/api'
import { errorText, path, sources, type Channel, type Kind, type View } from './channelApi'
import { EmptyState } from '@/components/layout'
import { AssistantLink, OverviewPanel, RefreshButton } from '../users/WorkspaceOverview'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { channelOverview, filters, kinds } from './channelOverview'
import { OperationsTrend, useOperations, type Operations } from '../users/OperationsTrend'
import { ChannelLogo } from './ChannelLogo'
import { ChannelSheet } from './ChannelSheet'

const outcomes = { processing: '处理中', sent: '已回复', busy: '队列已满', failed: '处理失败' }

type Overview = ReturnType<typeof channelOverview>
type Receipt = Overview['recent'][number]

function sourceGrid(count: number) {
  if (count === 1) return 'grid min-w-0 grid-cols-1'
  if (count === 2 || count === 4) return 'grid min-w-0 gap-3 @min-[37rem]:grid-cols-2'
  return 'grid min-w-0 gap-3 @min-[37rem]:grid-cols-2 @min-[58rem]:grid-cols-3'
}

function Result({ outcome }: Pick<Receipt, 'outcome'>) {
  return <Badge variant={outcome === 'sent' ? 'success-light' : outcome === 'processing' ? 'info-light'
    : outcome === 'busy' ? 'warning-light' : 'destructive-light'}>{outcomes[outcome]}</Badge>
}

function Received({ time }: Pick<Receipt, 'time'>) {
  const date = new Date(time)
  return <time dateTime={date.toISOString()} title={date.toLocaleString('zh-CN')} className="text-xs text-muted-foreground tabular-nums">
    {date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}
  </time>
}

function ChannelInsights({ overview, edit, pending, operations }: {
  operations: Operations
  overview: Overview
  edit: (kind: Kind) => void
  pending?: Kind
}) {
  const { groups, recent, enabled, ready, connecting, issues } = overview
  return <section aria-label="通道概览" className="grid min-w-0 gap-3 @min-[49rem]:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
    <OperationsTrend operations={operations} />
    <OverviewPanel title="最近处理" controls={<span className="ml-auto text-xs text-muted-foreground">各来源最新一条</span>}>
      <div className="flex items-baseline gap-2">
        <span className="font-numeric text-2xl font-semibold tabular-nums">{ready} / {enabled}</span>
        <span className="text-xs text-muted-foreground">{enabled ? '已就绪 / 已启用' : '暂无启用的通道'}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={issues ? 'destructive-light' : 'outline'}>连接异常 {issues}</Badge>
        <Badge variant={connecting ? 'info-light' : 'outline'}>连接中 {connecting}</Badge>
        <Badge variant="outline">已停用 {groups.configured.length - enabled}</Badge>
      </div>
      {recent.length ? <div className="flex flex-1 flex-col divide-y">
        {recent.map(({ kind, time, outcome }) => <div key={kind} className="relative flex flex-1 items-center gap-2 py-2">
          <ChannelLogo kind={kind} />
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate font-medium">{sources[kind].name}</span>
            <Received time={time} />
          </div>
          <Result outcome={outcome} />
          <Button type="button" variant="outline" size="sm" className="after:absolute after:inset-0" aria-label={`配置 ${sources[kind].name} 通道`} disabled={!!pending} onClick={() => edit(kind)}>配置</Button>
        </div>)}
      </div> : <p className="my-auto text-sm text-muted-foreground">{enabled ? '尚无接收记录，可从已连接的来源发送一条消息。' : '启用通道后可查看消息处理结果。'}</p>}
    </OverviewPanel>
  </section>
}

export function ConnectedSource({ item, volume, analyze, pending, edit, toggle }: {
  item: Overview['groups']['configured'][number]
  volume?: number | null
  analyze: (id: string) => void
  pending?: Kind
  edit: (kind: Kind) => void
  toggle: (row: Channel) => void
}) {
  const link = useContext(AssistantLink)
  const { kind, row, agent, label, ready, problem, receipt } = item
  if (!row) return null
  const name = sources[kind].name
  const action = row.enabled && row.state === 'expired' ? '重新授权' : '配置'
  return <Card size="sm" aria-label={name + ' 通道'} className="@container/source">
    <CardContent className="flex flex-1 flex-col gap-3 @min-[42rem]/source:grid @min-[42rem]/source:grid-cols-[auto_minmax(0,1fr)_auto] @min-[42rem]/source:gap-6">
      <div className="flex flex-wrap items-center gap-2">
        <ChannelLogo kind={kind} />
        <CardTitle>{name}</CardTitle>
        <Badge variant={problem ? 'destructive-light' : ready ? 'success-light' : row.enabled ? 'info-light' : 'outline'}>
          <span className="size-1.5 rounded-full bg-current" aria-hidden />{label}
        </Badge>
        <div className="ml-auto flex items-center gap-2">
          {pending === kind && <Spinner aria-label="切换中" />}
          <Switch aria-label={'启用' + name} checked={row.enabled} disabled={!!pending} onCheckedChange={() => toggle(row)} />
        </div>
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <Bot aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        {link && agent ? link(agent.id, agent.name) : <span className="truncate" title={agent?.name}>{agent?.name ?? '请重新选择助手'}</span>}
        {row.enabled && agent && !agent.online && <Button type="button" size="xs" variant="link" asChild>
          <a href="/assistants#computers">查看电脑</a>
        </Button>}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {receipt ? <><Received time={receipt.time} /><Result outcome={receipt.outcome} /></>
          : row.enabled ? '暂无接收记录' : '已暂停接收'}
        {row.duplicates > 0 && <span>已去重 {row.duplicates}</span>}
      </div>
    </CardContent>
    <CardFooter className="justify-between gap-1">
      <Button type="button" variant="ghost" size="sm" className="min-w-0" aria-label={`查看${name}近七天趋势`}
        onClick={() => analyze(row.id)}>
        <ChartSpline data-icon="inline-start" /><span className="truncate">
          {volume == null ? '近七天趋势' : `近七天 ${volume.toLocaleString('zh-CN')} 条`}
        </span>
      </Button>
      <Button type="button" size="sm" variant="outline" aria-label={action + name} disabled={!!pending} onClick={() => edit(kind)}>
        <Settings2 data-icon="inline-start" />{action}
      </Button>
    </CardFooter>
  </Card>
}

export function ChannelsPanel({ active = true }: { active?: boolean }) {
  const [filter, setFilter] = useState<keyof typeof filters>('all')
  const [view, setView] = useState<View>()
  const [editing, setEditing] = useState<Kind>()
  const [pending, setPending] = useState<Kind>()
  const [error, setError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const seq = useRef(0)
  const resources = useMemo(() => view?.channels.flatMap(c => Object.hasOwn(sources, c.kind)
    ? [{ id: c.id, name: sources[c.kind].name }] : []) ?? [], [view])
  const operations = useOperations('channels', resources, active)
  const reload = useCallback(async () => {
    const id = ++seq.current
    setRefreshing(true)
    try {
      const result = await api<View>('GET', path, undefined, { signal: AbortSignal.timeout(15_000) })
      if (!Array.isArray(result?.agents) || !Array.isArray(result?.channels)) throw Error()
      if (id === seq.current) { setView(result); setError('') }
    } catch (err) { if (id === seq.current) setError(errorText(err)) }
    finally { if (id === seq.current) setRefreshing(false) }
  }, [])
  useEffect(() => {
    if (!active || editing || pending) return
    let timer: number
    let polling = true
    const schedule = () => {
      if (polling) timer = window.setTimeout(async () => {
        if (!document.hidden) await reload()
        schedule()
      }, 10_000)
    }
    void reload().then(schedule)
    return () => { polling = false; clearTimeout(timer); seq.current++ }
  }, [active, editing, pending, reload])
  useEffect(() => { if (!active) setEditing(undefined) }, [active])

  async function toggle(channel: Channel) {
    setPending(channel.kind)
    try {
      const next = await api<View>('PATCH', path + '/' + channel.kind, { enabled: !channel.enabled, revision: channel.revision })
      setView(next)
      toast.success(channel.enabled ? '通道已停用' : '通道已启用')
    } catch (err) { toast.error(errorText(err)) }
    finally { setPending(undefined) }
  }

  if (!active) return null
  if (error) return <Alert variant="destructive">
    <AlertTitle>无法加载消息通道</AlertTitle><AlertDescription>{error}</AlertDescription>
    <AlertAction><Button type="button" size="sm" variant="outline" disabled={refreshing} onClick={() => void reload()}>
      {refreshing && <Spinner data-icon="inline-start" />}重试
    </Button></AlertAction>
  </Alert>
  if (!view) return <div className="flex flex-col gap-3" role="status" aria-label="加载通道">
    <div className="grid gap-3 @min-[37rem]:grid-cols-2 @min-[58rem]:grid-cols-3">
      {kinds.map(k => <Skeleton key={k} className="h-40 w-full" />)}
    </div>
  </div>

  const overview = channelOverview(view)
  const { groups } = overview
  const online = view.agents.filter(a => a.online).length
  const first = !groups.configured.length
  const selected = first ? 'all' : filter
  const configured = groups[selected].filter(item => item.row)
  const available = groups[selected].filter(item => !item.row)
  return <div className="flex min-w-0 flex-col gap-4">
    {first && <Card>
      <CardContent className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <CardTitle>接入第一个消息来源</CardTitle>
          <p className="text-sm text-muted-foreground">{online
            ? `有 ${online} 个在线助手可选。选择来源并绑定助手，回复会发回原通道。`
            : view.agents.length ? '助手所在的电脑均已离线，请先检查电脑连接。' : '请先启用自己的 ACP 助手，再选择消息来源。'}</p>
        </div>
        {!online && <Button asChild variant="outline"><a href={view.agents.length ? '/assistants#computers' : '/assistants'}>
          {view.agents.length ? '查看电脑' : '前往我的助手'}<ChevronRight data-icon="inline-end" />
        </a></Button>}
      </CardContent>
    </Card>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      {!first && <ToggleGroup aria-label="筛选消息来源" type="single" value={selected}
        size="sm" variant="outline" spacing={0} onValueChange={value => { if (Object.hasOwn(filters, value)) setFilter(value as keyof typeof filters) }}>
        {(Object.keys(filters) as (keyof typeof filters)[]).map(key =>
          <ToggleGroupItem key={key} value={key}>{filters[key]} {groups[key].length}</ToggleGroupItem>)}
      </ToggleGroup>}
      {first && <h2 className="font-medium">消息来源</h2>}
      <RefreshButton label="刷新通道状态" run={reload} disabled={!!pending || !!editing} />
    </div>
    <div key={selected} className="flex min-w-0 flex-col gap-4 motion-safe:animate-in motion-safe:fade-in duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]">
      {!!configured.length && <section aria-label="通道列表" className={sourceGrid(configured.length)}>
        {configured.map(item => <ConnectedSource key={item.kind} item={item} analyze={operations.analyze}
          volume={item.row && operations.weeks?.get(item.row.id)?.totals.volume} pending={pending} edit={setEditing} toggle={toggle} />)}
      </section>}
      {!!available.length && <section aria-label="可接入来源" className="flex min-w-0 flex-col gap-3">
        {!first && <h2 className="font-medium">可接入来源</h2>}
        <div className={sourceGrid(available.length)}>
          {available.map(({ kind }) => <Card key={kind} size="sm" className="relative">
            <CardContent className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <ChannelLogo kind={kind} />
                <CardTitle>{sources[kind].name}</CardTitle>
                <Button type="button" size="sm" variant="outline" aria-label={'接入' + sources[kind].name}
                  className="ml-auto after:absolute after:inset-0" disabled={!!pending} onClick={() => setEditing(kind)}>
                  <Plus data-icon="inline-start" />接入
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">{sources[kind].description}</p>
            </CardContent>
          </Card>)}
        </div>
      </section>}
      {!groups[selected].length && <EmptyState icon={<Search />} title="没有符合条件的通道"
        action={<Button type="button" size="sm" variant="outline" onClick={() => setFilter('all')}>清除筛选</Button>} />}
    </div>
    {!first && <ChannelInsights operations={operations} overview={overview} edit={setEditing} pending={pending} />}
    {editing && <ChannelSheet kind={editing} view={view} onChange={next => {
      setView(next)
      if (next.channels.length !== view.channels.length) setFilter('all')
    }} close={() => setEditing(undefined)} />}
  </div>
}

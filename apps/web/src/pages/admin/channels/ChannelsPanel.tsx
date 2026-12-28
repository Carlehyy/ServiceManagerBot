import { useContext, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChartSpline, ChevronRight, MonitorOff, Plus, Search, Settings2 } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertTitle, AlertDescription, AlertAction } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardTitle, CardContent, CardFooter } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Spinner } from '@/components/ui/spinner'
import { api, ApiError } from '@/lib/api'
import { errorText, path, sources, type Channel, type Kind, type View } from './channelApi'
import { EmptyState } from '@/components/layout'
import { AssistantLink, RefreshButton } from '../users/WorkspaceOverview'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { channelOverview, filters, kinds } from './channelOverview'
import { OperationsTrend, useOperations } from '../users/OperationsTrend'
import { ChannelLogo } from './ChannelLogo'
import { ChannelSheet } from './ChannelSheet'
import { assistantTabHash } from '../users/assistantDeepLink'

const outcomes = { processing: '处理中', sent: '已回复', busy: '队列已满', failed: '处理失败' }

type Overview = ReturnType<typeof channelOverview>
type Receipt = NonNullable<Overview['items'][number]['receipt']>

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

export function ConnectedSource({ item, volume, analyze, pending, edit, toggle }: {
  item: Overview['groups']['configured'][number]
  volume?: number | null
  analyze: (id: string) => void
  pending?: Kind
  edit: (kind: Kind, focusBinding?: boolean) => void
  toggle: (row: Channel) => void
}) {
  const link = useContext(AssistantLink)
  const { kind, row, agent, label, ready, problem, receipt } = item
  if (!row) return null
  const name = sources[kind].name
  const reauthorize = row.enabled && row.state === 'expired'
  const missingAssistant = row.enabled && !agent
  const checkComputer = row.enabled && agent && !agent.online && !reauthorize
  const action = reauthorize ? '重新授权' : missingAssistant ? '检查助手' : '配置'
  return <Card size="sm" aria-label={name + ' 通道'}>
    <CardContent className="flex flex-1 flex-col gap-3">
      <div className="flex items-center gap-2">
        <ChannelLogo kind={kind} />
        <CardTitle>{name}</CardTitle>
        <div className="ml-auto flex items-center gap-2">
          {pending === kind && <Spinner aria-label="切换中" />}
          <Switch aria-label={'启用' + name} checked={row.enabled} disabled={!!pending} onCheckedChange={() => toggle(row)} />
        </div>
      </div>
      <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1">
        <dt className="text-xs text-muted-foreground">当前连接</dt>
        <dd><Badge variant={problem ? 'destructive-light' : ready ? 'success-light' : row.enabled ? 'info-light' : 'outline'}>{label}</Badge></dd>
        <dt className="text-xs text-muted-foreground">处理助手</dt>
        <dd className="min-w-0">
          {link && agent ? link(agent.id, agent.name) : <span className="break-words">{agent?.name ?? '无可用绑定'}</span>}
        </dd>
        <dt className="text-xs text-muted-foreground">上次处理</dt>
        <dd className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {receipt ? <><Result outcome={receipt.outcome} /><Received time={receipt.time} /></> : '暂无接收记录'}
        </dd>
      </dl>
    </CardContent>
    <CardFooter className="flex-wrap justify-between gap-1">
      <Button type="button" variant="ghost" size="sm" className="min-w-0" aria-label={`查看${name}近七天趋势`}
        onClick={() => analyze(row.id)}>
        <ChartSpline data-icon="inline-start" /><span className="truncate">
          {volume == null ? '近七天趋势' : `近七天 ${volume.toLocaleString('zh-CN')} 条`}
        </span>
      </Button>
      <div className="flex flex-wrap items-center justify-end gap-1">
        <Button type="button" size="sm" variant={checkComputer ? 'ghost' : 'outline'} aria-label={action + name}
          disabled={!!pending} onClick={() => edit(kind, missingAssistant && !reauthorize)}>
          <Settings2 data-icon="inline-start" />{action}
        </Button>
        {checkComputer && <Button asChild size="sm" variant="outline">
          <a href={'/assistants' + assistantTabHash('hosts', agent.hostId)}><MonitorOff data-icon="inline-start" />查看电脑</a>
        </Button>}
      </div>
    </CardFooter>
  </Card>
}

export function ChannelsPanel({ active = true }: { active?: boolean }) {
  const [filter, setFilter] = useState<keyof typeof filters>('configured')
  const [view, setView] = useState<View>()
  const [editing, setEditing] = useState<{ kind: Kind; focusBinding?: boolean }>()
  const [showSources, setShowSources] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const edit = (kind: Kind, focusBinding?: boolean) => setEditing({ kind, focusBinding })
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
    } catch (err) {
      if (id !== seq.current) return
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setView(undefined)
        setEditing(undefined)
      }
      setError(errorText(err))
    } finally { if (id === seq.current) setRefreshing(false) }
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
  const refreshError = error && <Alert variant={view ? 'warning' : 'destructive'} role="status">
    <AlertTitle>{view ? '刷新失败，显示上次通道状态' : '无法加载消息通道'}</AlertTitle>
    {!view && <AlertDescription>{error}</AlertDescription>}
    <AlertAction><Button type="button" size="sm" variant="outline" disabled={refreshing} onClick={() => void reload()}>
      {refreshing && <Spinner data-icon="inline-start" />}重试
    </Button></AlertAction>
  </Alert>
  if (!view && refreshError) return refreshError
  if (!view) return <div className="flex flex-col gap-3" role="status" aria-label="加载通道">
    <div className="grid gap-3 @min-[37rem]:grid-cols-2 @min-[58rem]:grid-cols-3">
      {kinds.map(k => <Skeleton key={k} className="h-40 w-full" />)}
    </div>
  </div>

  const { groups, available } = channelOverview(view)
  const online = view.agents.filter(a => a.online).length
  const first = !groups.configured.length
  return <div className="flex min-w-0 flex-col gap-4">
    {refreshError}
    {first && <Card size="sm">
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
    <Collapsible open={first || showSources} onOpenChange={setShowSources} className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-medium" ref={heading} tabIndex={-1}>{first ? '可接入来源' : '通道列表'}</h2>
          {!first && <ToggleGroup aria-label="筛选消息来源" type="single" value={filter}
            size="sm" variant="outline" spacing={0} onValueChange={value => { if (Object.hasOwn(filters, value)) setFilter(value as keyof typeof filters) }}>
            {(Object.keys(filters) as (keyof typeof filters)[]).map(key =>
              <ToggleGroupItem key={key} value={key}>{filters[key]} {groups[key].length}</ToggleGroupItem>)}
          </ToggleGroup>}
        </div>
        <div className="flex items-center gap-2">
          <RefreshButton label="刷新通道状态" run={reload} disabled={!!pending || !!editing} busy={refreshing} />
          {!first && !!available.length && <CollapsibleTrigger asChild>
            <Button type="button" variant={showSources ? 'outline' : 'default'}><Plus data-icon="inline-start" />{showSources ? '收起来源' : '添加通道'}</Button>
          </CollapsibleTrigger>}
        </div>
      </div>
      {!first && (groups[filter].length ? <section aria-label="已配置通道" className={sourceGrid(groups[filter].length)}>
        {groups[filter].map(item => <ConnectedSource key={item.kind} item={item} analyze={operations.analyze}
          volume={item.row && operations.weeks?.get(item.row.id)?.totals.volume} pending={pending} edit={edit} toggle={toggle} />)}
      </section> : <EmptyState icon={<Search />} title="暂无通道异常"
        action={<Button type="button" size="sm" variant="outline" onClick={() => setFilter('configured')}>查看已配置</Button>} />)}
      {!!available.length && <CollapsibleContent aria-label="可接入来源" className={sourceGrid(available.length)}>
        {available.map(({ kind }) => <Card key={kind} size="sm" className="relative">
          <CardContent className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <ChannelLogo kind={kind} />
              <CardTitle>{sources[kind].name}</CardTitle>
              <Button type="button" size="sm" variant="outline" aria-label={'接入' + sources[kind].name}
                className="ml-auto after:absolute after:inset-0" disabled={!!pending} onClick={() => edit(kind)}>
                <Plus data-icon="inline-start" />接入
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">{sources[kind].description}</p>
          </CardContent>
        </Card>)}
      </CollapsibleContent>}
    </Collapsible>
    {!first && <OperationsTrend operations={operations} />}
    {editing && <ChannelSheet kind={editing.kind} focusBinding={editing.focusBinding} view={view} onChange={next => {
      setView(next)
      if (next.channels.length !== view.channels.length) { setFilter('configured'); setShowSources(false) }
    }} close={() => setEditing(undefined)} returnFocusTo={() => heading.current} />}
  </div>
}

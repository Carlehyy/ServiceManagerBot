import { useContext, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChartSpline, ChevronRight, MonitorOff, Plug, Plus, Search, Settings2 } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertTitle, AlertDescription, AlertAction } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { AlertDialogContent } from '@/components/dialog-content'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Card, CardTitle, CardContent, CardFooter } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Spinner } from '@/components/ui/spinner'
import { api, ApiError } from '@/lib/api'
import { errorText, path, probeChannel, sources, type Channel, type Kind, type View } from './channelApi'
import { EmptyState } from '@/components/layout'
import { AssistantLink, RefreshButton } from '../users/WorkspaceOverview'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { channelOverview, channelTestUnavailable, filters, kinds, type ChannelRecovery } from './channelOverview'
import { OperationsTrend, useOperations } from '../users/OperationsTrend'
import { ChannelLogo } from './ChannelLogo'
import { ChannelSheet } from './ChannelSheet'
import { ChannelSourcePicker, ChannelTestDialog, type ChannelTest } from './ChannelActions'
import { assistantTabHash } from '../users/assistantDeepLink'

const outcomes = {
  processing: { label: '处理中', variant: 'info-light' },
  sent: { label: '已回复', variant: 'success-light' },
  busy: { label: '队列已满', variant: 'warning-light' },
  failed: { label: '处理失败', variant: 'destructive-light' },
  unconfirmed: { label: '结果未确认', variant: 'outline' },
} as const

type Overview = ReturnType<typeof channelOverview>
type Receipt = NonNullable<Overview['items'][number]['receipt']>

function sourceGrid(count: number) {
  if (count === 1) return 'grid min-w-0 grid-cols-1'
  if (count === 2 || count === 4) return 'grid min-w-0 gap-3 @min-[37rem]:grid-cols-2'
  return 'grid min-w-0 gap-3 @min-[37rem]:grid-cols-2 @min-[58rem]:grid-cols-3'
}

function Result({ outcome }: Pick<Receipt, 'outcome'>) {
  const { label, variant } = outcomes[outcome]
  return <Badge variant={variant}>{label}</Badge>
}

function Received({ time }: Pick<Receipt, 'time'>) {
  const date = new Date(time)
  return <time dateTime={date.toISOString()} title={date.toLocaleString('zh-CN')} className="text-xs text-muted-foreground tabular-nums">
    {date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}
  </time>
}

export function ConnectedSource({ item, volume, analyze, pending, edit, toggle, test }: {
  item: Overview['groups']['configured'][number]
  volume?: number | null
  analyze: (id: string) => void
  pending?: Kind
  edit: (kind: Kind, recovery?: ChannelRecovery, anchor?: HTMLButtonElement) => void
  toggle: (row: Channel) => void
  test: (kind: Kind) => void
}) {
  const link = useContext(AssistantLink)
  const { kind, row, agent, label, issue, receipt } = item
  if (!row) return null
  const name = sources[kind].name
  const testLabel = kind === 'webhook' ? '测试助手' : '测试连接'
  const testUnavailable = channelTestUnavailable(row, agent)
  const recovery = issue?.target
  const trend = volume == null ? '近七天趋势' : `近七天 ${volume.toLocaleString('zh-CN')} 条`
  return <Card size="sm" aria-label={name + ' 通道'}>
    <CardContent className="flex flex-1 flex-col gap-3">
      <div className="flex items-center gap-2">
        <ChannelLogo kind={kind} />
        <CardTitle>{name}</CardTitle>
        <div className="ml-auto flex items-center gap-2">
          {pending === kind && <Spinner aria-label="切换中" />}
          <Switch id={'channel-toggle-' + kind} aria-label={'启用' + name} checked={row.enabled} disabled={!!pending} onCheckedChange={() => toggle(row)} />
        </div>
      </div>
      <dl className="flex min-w-0 flex-col gap-1 border-b pb-3">
        <dt className="text-xs font-medium text-muted-foreground">最近处理</dt>
        <dd className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          {receipt ? <><Result outcome={receipt.outcome} /><Received time={receipt.time} /></>
            : <span className="text-sm text-muted-foreground">{volume != null && volume > 0 ? '暂无处理明细' : '暂无处理记录'}</span>}
        </dd>
      </dl>
      <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1">
        <dt className="text-xs text-muted-foreground">运行状态</dt>
        <dd><Badge variant={issue ? 'destructive-light' : 'outline'}>{label}</Badge></dd>
        <dt className="text-xs text-muted-foreground">处理助手</dt>
        <dd className="min-w-0">
          {link && agent ? link(agent.id, agent.name) : <span className="wrap-anywhere">{agent?.name ?? '无可用绑定'}</span>}
        </dd>
      </dl>
      {issue && <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 basis-44 text-xs text-muted-foreground">{issue.detail}</p>
        {recovery === 'computer' ? <Button asChild size="sm" variant="outline">
          <a href={'/assistants' + assistantTabHash('hosts', agent?.hostId)}><MonitorOff data-icon="inline-start" />{issue.action}</a>
        </Button> : <Button type="button" size="sm" variant="outline" disabled={!!pending}
          onClick={event => edit(kind, recovery, event.currentTarget)}>
          {issue.action}<ChevronRight data-icon="inline-end" />
        </Button>}
      </div>}
      {!issue && testUnavailable && <p className="text-xs text-muted-foreground">{testUnavailable}</p>}
    </CardContent>
    <CardFooter className="flex-wrap justify-between gap-1">
      <Button type="button" variant="link" size="sm" className="min-w-0 text-muted-foreground hover:text-foreground"
        aria-label={volume == null ? `查看${name}近七天趋势` : `${trend}，查看${name}近七天趋势`}
        onClick={() => analyze(row.id)}>
        <ChartSpline data-icon="inline-start" /><span className="truncate tabular-nums">{trend}</span>
      </Button>
      <div className="flex flex-wrap items-center justify-end gap-1">
        <Button type="button" size="sm" variant="ghost" aria-label={'配置' + name}
          disabled={!!pending} onClick={event => edit(kind, undefined, event.currentTarget)}>
          <Settings2 data-icon="inline-start" />配置
        </Button>
        <Button id={'channel-test-' + kind} type="button" size="sm" variant="ghost" aria-label={testLabel + ' · ' + name}
          title={testUnavailable} disabled={!!pending || !!testUnavailable} onClick={() => test(kind)}>
          <Plug data-icon="inline-start" />{testLabel}
        </Button>
      </div>
    </CardFooter>
  </Card>
}

export function ChannelsPanel({ active = true }: { active?: boolean }) {
  const [filter, setFilter] = useState<keyof typeof filters>('configured')
  const [view, setView] = useState<View>()
  const [editing, setEditing] = useState<{ kind: Kind; recovery?: ChannelRecovery }>()
  const [picking, setPicking] = useState(false)
  const [disableTarget, setDisableTarget] = useState<Channel>()
  const [test, setTest] = useState<ChannelTest>()
  const picked = useRef<Kind | undefined>(undefined)
  const probe = useRef<AbortController | undefined>(undefined)
  const add = useRef<HTMLButtonElement>(null)
  const configurationTrigger = useRef<HTMLButtonElement | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const edit = (kind: Kind, recovery?: ChannelRecovery, anchor?: HTMLButtonElement) => {
    configurationTrigger.current = anchor ?? add.current
    setEditing({ kind, recovery })
  }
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
    if (!active || editing || picking || pending || disableTarget || test) return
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
  }, [active, editing, picking, pending, disableTarget, test, reload])
  useEffect(() => {
    if (!active) {
      picked.current = undefined
      setPicking(false)
      setEditing(undefined)
      setDisableTarget(undefined)
      setTest(undefined)
    }
    return () => probe.current?.abort()
  }, [active])

  async function changeEnabled(channel: Channel, enabled: boolean) {
    setPending(channel.kind)
    try {
      const next = await api<View>('PATCH', path + '/' + channel.kind, { enabled, revision: channel.revision })
      setView(next)
      toast.success(enabled ? '通道已启用' : '通道已停用')
    } catch (err) { toast.error(errorText(err)) }
    finally { setPending(undefined); setDisableTarget(undefined) }
  }

  async function testSaved(kind: Kind) {
    const row = view?.channels.find(channel => channel.kind === kind)
    const agent = view?.agents.find(item => item.id === row?.agentId)
    if (!row || channelTestUnavailable(row, agent)) return
    probe.current?.abort()
    const controller = probe.current = new AbortController()
    setTest({ kind })
    try {
      const message = await probeChannel(kind, { revision: row.revision, agentId: row.agentId,
        model: row.model, enabled: row.enabled, config: kind === 'wechat' ? {} : row.config }, controller.signal)
      if (!controller.signal.aborted) setTest({ kind, result: { ok: true, message } })
    } catch (err) {
      if (!controller.signal.aborted) setTest({ kind, result: { ok: false, message: errorText(err) } })
    }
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
  const refreshControl = <RefreshButton label="刷新通道状态" run={reload} disabled={!!pending || !!editing} busy={refreshing} />
  const addControl = available.length > 0 && <Button ref={add} type="button" size="sm" aria-haspopup="dialog"
    disabled={!!pending} onClick={() => setPicking(true)}>
    <Plus data-icon="inline-start" aria-hidden />添加通道
  </Button>
  return <div className="flex min-w-0 flex-col gap-4">
    {refreshError}
    <h2 className="sr-only" ref={heading} tabIndex={-1}>通道列表</h2>
    {first && <Card size="sm">
      <CardContent className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-60 flex-col gap-1">
          <CardTitle>接入第一个消息来源</CardTitle>
          <p className="text-sm text-muted-foreground">{online
            ? `有 ${online} 个在线助手可选。选择来源并绑定助手，回复会发回原通道。`
            : view.agents.length ? '助手所在的电脑均已离线，请先检查电脑连接。' : '请先启用自己的 ACP 助手，再选择消息来源。'}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {refreshControl}
          {!online && <Button asChild size="sm" variant="outline"><a href={view.agents.length ? '/assistants#computers' : '/assistants'}>
            {view.agents.length ? '查看电脑' : '前往我的助手'}<ChevronRight data-icon="inline-end" aria-hidden />
          </a></Button>}
          {addControl}
        </div>
      </CardContent>
    </Card>}
    {!first && <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <ToggleGroup aria-label="筛选消息来源" type="single" value={filter}
          size="sm" variant="outline" spacing={0} onValueChange={value => { if (Object.hasOwn(filters, value)) setFilter(value as keyof typeof filters) }}>
          {(Object.keys(filters) as (keyof typeof filters)[]).map(key =>
            <ToggleGroupItem key={key} value={key}>{filters[key]} {groups[key].length}</ToggleGroupItem>)}
        </ToggleGroup>
        {refreshControl}
      </div>
      {addControl}
    </div>}
    {!first && (groups[filter].length ? <section aria-label="已配置通道" className={sourceGrid(groups.configured.length)}>
      {groups[filter].map(item => <ConnectedSource key={item.kind} item={item} analyze={operations.analyze}
        volume={item.row && operations.weeks?.get(item.row.id)?.totals.volume} pending={pending} edit={edit} test={testSaved}
        toggle={row => row.enabled ? setDisableTarget(row) : void changeEnabled(row, true)} />)}
    </section> : <EmptyState icon={<Search />} title="暂无通道异常"
      action={<Button type="button" size="sm" variant="outline" onClick={() => setFilter('configured')}>查看已配置</Button>} />)}
    {!first && <OperationsTrend operations={operations} />}
    <ChannelSourcePicker open={picking} kinds={available.map(({ kind }) => kind)} onOpenChange={setPicking}
      select={kind => { picked.current = kind; setPicking(false) }} afterClose={() => {
        const kind = picked.current
        picked.current = undefined
        const focusTarget = add.current ?? heading.current
        focusTarget?.focus({ preventScroll: true })
        if (active && kind) edit(kind)
      }} />
    {editing && <ChannelSheet kind={editing.kind} recovery={editing.recovery} view={view} onChange={next => {
      setView(next)
      if (next.channels.length !== view.channels.length) setFilter('configured')
    }} close={() => setEditing(undefined)} returnFocusTo={() => {
      const anchor = configurationTrigger.current
      return anchor?.isConnected ? anchor : add.current ?? heading.current
    }} />}
    {test && <ChannelTestDialog state={test}
      close={() => { probe.current?.abort(); setTest(undefined) }} retry={() => void testSaved(test.kind)}
      returnFocusTo={() => document.getElementById('channel-test-' + test.kind) ?? heading.current} />}
    <AlertDialog open={!!disableTarget} onOpenChange={open => { if (!open && !pending) setDisableTarget(undefined) }}>
      {disableTarget && <AlertDialogContent size="sm"
        returnFocusTo={() => document.getElementById('channel-toggle-' + disableTarget.kind) ?? heading.current}>
        <AlertDialogHeader>
          <AlertDialogTitle>停用{sources[disableTarget.kind].name}通道？</AlertDialogTitle>
          <AlertDialogDescription>停用后将暂停接收该来源的消息，正在处理的消息可能中断。接入配置会保留。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost" disabled={!!pending}>取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={!!pending}
            onClick={event => { event.preventDefault(); void changeEnabled(disableTarget, false) }}>
            {pending && <Spinner data-icon="inline-start" />}确认停用
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>}
    </AlertDialog>
  </div>
}

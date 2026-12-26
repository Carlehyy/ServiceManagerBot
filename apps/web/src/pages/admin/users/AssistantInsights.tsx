import { EmployeeAvatar } from '../digital-employee/EmployeeAvatar'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FrameTitle, FramePanel } from '@/components/reui/frame'
import { MessageCircle, Monitor, Cpu, BotMessageSquare } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChartNoAxesColumn, Bot, Timer, MessagesSquare, CircleCheck, ChevronDown, ChevronRight, CircleAlert, MessageCircleQuestion, MonitorOff } from 'lucide-react'
import { Pie, PieChart, Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts'
import { botApi } from '@/lib/botApi'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { CheckRow, RefreshButton, OverviewPanel, Stat, Stripe } from './WorkspaceOverview'
import { Button } from '@/components/ui/button'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetFooter, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Skeleton } from '@/components/ui/skeleton'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { activityRates, activitySummary, metrics, validActivity, type Activity, type ActivitySummary, type AgentActivity, type AssistantRow, type Attention, type Period } from './assistantActivity'

export function useAssistantActivity(active: boolean, workspaceKey: string, assistants: AssistantRow[]) {
  const [period, setPeriod] = useState<Period>(7)
  const [snapshot, setSnapshot] = useState<{ key: string; data: Activity }>()
  const data = snapshot?.key === workspaceKey ? snapshot.data : undefined
  const [error, setError] = useState(false)
  const [loading, setLoading] = useState(false)
  const [version, setVersion] = useState(0)
  useEffect(() => {
    if (!active) return
    let cancelled = false
    setLoading(true)
    setError(false)
    void botApi<Activity>('GET', '/digital-employee/activity').then(next => {
      if (!validActivity(next)) throw Error()
      if (!cancelled) setSnapshot({ key: workspaceKey, data: next })
    }).catch(() => { if (!cancelled) { setError(true); setSnapshot(undefined) } })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [active, workspaceKey, version])
  const summary = useMemo(() => data && activitySummary(data, period, assistants), [data, period, assistants])
  return { summary, period, setPeriod, error, loading, retry: useCallback(() => setVersion(v => v + 1), []) }
}

const chart = {
  complete: { label: '已完成', color: 'var(--success)' },
  failed: { label: '失败', color: 'var(--destructive)' },
  interrupted: { label: '中断', color: 'var(--muted-foreground)' },
}

function TrendLegend({ counts }: { counts: ActivitySummary['totals'] }) {
  return <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground tabular-nums">
        {(['complete', 'failed', 'interrupted'] as const).map(key => <span key={key} className="inline-flex items-center gap-1.5">
          <span className="size-2 rounded-full" style={{ backgroundColor: chart[key].color }} aria-hidden />
          {chart[key].label} {counts[key]}
        </span>)}
      </div>
}

function Metrics({ counts }: { counts: Parameters<typeof metrics>[0] }) {
  return <dl className="grid grid-cols-3 gap-2">
    {metrics(counts).map(([label, value]) => <div key={label} className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-numeric text-lg font-semibold tracking-tight tabular-nums sm:text-2xl">{value}</dd>
    </div>)}
  </dl>
}

function Trend({ series }: { series: Pick<ActivitySummary['series'][number], 'label' | 'complete' | 'failed' | 'interrupted'>[] }) {
  const pattern = useId()
  return <ChartContainer config={chart} className="aspect-auto h-44 w-full" aria-label={`近 ${series.length} 天每天完成、失败和中断的对话轮次`}>
    <BarChart accessibilityLayer data={series}>
      <defs>
        <Stripe id={pattern} color="var(--color-complete)" />
      </defs>
      <CartesianGrid vertical={false} strokeDasharray="3 3" />
      <XAxis dataKey="label" axisLine={false} tickLine={false} minTickGap={12} />
      <YAxis allowDecimals={false} axisLine={false} tickLine={false} width={34} tickCount={4} />
      <ChartTooltip isAnimationActive={false} content={<ChartTooltipContent />} />
      {Object.keys(chart).map(key => <Bar key={key} dataKey={key} stackId="turns" fill={key === 'complete' ? `url(#${pattern})` : `var(--color-${key})`}
        background={key === 'complete' ? { fill: 'var(--muted)', radius: 5 } : false}
        radius={4} maxBarSize={36} isAnimationActive={false} />)}
    </BarChart>
  </ChartContainer>
}

const attentionRows = [
  { key: 'connection', label: '连接异常', icon: MonitorOff },
  { key: 'failed', label: '有失败记录', icon: CircleAlert },
  { key: 'waiting', label: '等我回答', icon: MessageCircleQuestion },
] as const

export function ActivityPeriod({ activity }: { activity: ReturnType<typeof useAssistantActivity> }) {
  const { period, setPeriod } = activity
  return (
    <ToggleGroup  type="single" value={String(period)} size="sm" spacing={0} variant="outline" aria-label="统计周期"
      onValueChange={v => { if (v === '7' || v === '30') setPeriod(v === '7' ? 7 : 30) }}>
      <ToggleGroupItem value="7">近 7 天</ToggleGroupItem><ToggleGroupItem value="30">近 30 天</ToggleGroupItem>
    </ToggleGroup>
  )
}

export function AssistantStats({ activity, enabled, total }: {
  activity: ReturnType<typeof useAssistantActivity>; enabled: number; total: number
}) {
  const { summary, period, error } = activity
  const totals = summary?.totals
  const rates = summary?.series.map(activityRates)
  const results = totals && metrics(totals)
  const history = { period, loading: !summary && !error }
  const missing = error ? '加载失败' : '暂无数据'
  return <section aria-label="助手概览" className="grid grid-cols-2 gap-3 @min-[45rem]:grid-cols-4">
    <Stat icon={Bot} label="已启用助手" value={enabled} total={total} tone="success"
      segments={[['success', enabled], ['muted', total - enabled]]} hint={`已停用 ${total - enabled} 个`} />
    <Stat {...history} icon={MessagesSquare} label="已结束轮次" value={results?.[0][1]} tone="info" bars
      values={rates?.map(d => d.total)} hint={totals ? `已完成 ${totals.complete} 轮` : missing} />
    <Stat {...history} icon={CircleCheck} label="回复完成率" value={results?.[1][1]} tone="success"
      values={rates?.map(d => d.completion)} hint={totals ? `失败 ${totals.failed} 轮` : missing} />
    <Stat {...history} icon={Timer} label="平均耗时" value={results?.[2][1]} tone="warning"
      values={rates?.map(d => d.seconds)} hint={totals ? `已计时 ${totals.timed} 轮` : missing} />
  </section>
}

// 中断不参与完成率。未使用、仅有中断和全部失败是三个不同的状态。
export function ReplyPerformance({ usage }: { usage?: AgentActivity }) {
  if (!usage) return <span className="text-muted-foreground">—</span>
  const { complete, failed, total } = usage
  const rate = activityRates(usage).completion
  return <div className="flex items-center gap-2 tabular-nums">
    <ChartContainer aria-hidden config={chart} className="aspect-square w-10 shrink-0">
      <PieChart accessibilityLayer={false}>
        <Pie data={rate === null ? [{ value: 1, fill: 'var(--muted)' }] : [
          { value: complete, fill: chart.complete.color }, { value: failed, fill: chart.failed.color },
        ]} dataKey="value" startAngle={90} endAngle={-270} innerRadius="76%" outerRadius="100%"
          stroke="none" isAnimationActive={false} />
      </PieChart>
    </ChartContainer>
    <div className="flex flex-col gap-0.5">
      <span className="font-medium">{rate === null ? total ? '仅有中断' : '暂无对话' : metrics(usage)[1][1]}</span>
      <span className="text-xs whitespace-nowrap text-muted-foreground">{total} 轮{failed > 0 && ` · 失败 ${failed}`}</span>
    </div>
  </div>
}

export function AssistantInsights({ activity, counts, selected, filter, mobile, refresh }: {
  activity: ReturnType<typeof useAssistantActivity>
  counts: Record<Attention, number>
  selected: Attention | null
  filter: (value: Attention) => void
  mobile: boolean
  refresh: () => void
}) {
  const { summary, period, error, retry } = activity
  const [expand, setExpand] = useState(false)
  const details = summary && <div key={period} className="flex min-w-0 flex-col gap-2 max-md:pt-2 motion-safe:animate-in motion-safe:fade-in duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]">
    {summary.totals.total ? <>
      <Trend series={summary.series} />
      <TrendLegend counts={summary.totals} />
    </> : <p className="text-sm text-muted-foreground">近 {period} 天还没有结束的对话</p>}
  </div>
  const trend = <OverviewPanel title="我的对话 · 数字员工" controls={
    <span className="ml-auto text-xs text-muted-foreground">近 {period} 天</span>
  }>
    {error ? <Alert variant="destructive"><AlertTitle>对话统计加载失败</AlertTitle>
      <AlertAction><Button type="button" size="sm" variant="outline" onClick={retry}>重试</Button></AlertAction>
    </Alert> : !summary ? <div role="status" aria-label="加载对话统计" className="flex flex-col gap-3"><Skeleton className="h-8 w-full md:h-44" /></div>
      : summary.totals.total ? <>
        {mobile ? <Collapsible open={expand} onOpenChange={setExpand}>
          <CollapsibleTrigger asChild><Button size="sm" className="w-full" variant="outline" type="button">{expand ? '收起趋势' : '查看趋势'}<ChevronDown data-icon="inline-end" /></Button></CollapsibleTrigger>
          <CollapsibleContent>{details}</CollapsibleContent>
        </Collapsible> : details}
      </> : <div className="flex flex-1 flex-col items-start justify-center gap-3">
        {details}
        <Button asChild size="sm" variant="outline"><a href="/digital-employee">前往数字员工<ChevronRight data-icon="inline-end" /></a></Button>
      </div>}
  </OverviewPanel>
  return <div className="grid min-w-0 gap-3 @min-[49rem]:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
    {trend}
    <OverviewPanel title="需要关注" controls={
      <div className="ml-auto"><RefreshButton label="刷新助手和统计" run={refresh} busy={activity.loading} /></div>
    }>
      <div className="flex flex-1 flex-col divide-y">
        {attentionRows.map(({ key, label, icon }) => <CheckRow key={key} icon={icon} unit="个"
          label={key === 'failed' ? `近 ${period} 天有失败记录` : label}
          count={key === 'connection' || summary ? counts[key] : undefined}
          selected={selected === key} onClick={() => filter(key)}
          tone={key === 'connection' ? 'destructive' : key === 'failed' ? 'warning' : 'info'} />)}
      </div>
    </OverviewPanel>
  </div>
}

type DetailProps = {
  actions?: ReactNode
  canChat: boolean
  error: boolean
  retry: () => void
  mobile: boolean
  row: AssistantRow
  series?: ActivitySummary['series']
  usage?: AgentActivity
  period: Period
  issue?: string
  children?: ReactNode
  onHosts?: () => void
}

export function AssistantDetail({ mobile, ...props }: DetailProps) {
  const { row } = props
  return <Sheet>
    <Tooltip>
      <TooltipTrigger asChild>
        <SheetTrigger asChild>
          <Button type="button" size={mobile ? 'sm' : 'icon-sm'} variant="outline" aria-label={`查看 ${row.name} 详情`}>
            {mobile ? '详情' : <ChartNoAxesColumn />}
          </Button>
        </SheetTrigger>
      </TooltipTrigger>
      <TooltipContent>对话统计与详情</TooltipContent>
    </Tooltip>
    <AssistantSheet>
      <AssistantContent {...props} />
    </AssistantSheet>
  </Sheet>
}

export function AssistantSheet({ children }: { children: ReactNode }) {
  const body = useRef<HTMLDivElement>(null)
  return <SheetContent tabIndex={-1} ref={body}
    onOpenAutoFocus={event => { event.preventDefault(); body.current?.focus() }}
    className="overflow-hidden outline-none data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
    {children}
  </SheetContent>
}

export function AssistantContent({ row, usage, period, series, issue, children, onHosts, actions, canChat, error, retry }: Omit<DetailProps, 'mobile'>) {
  return <>
      <SheetHeader className="shrink-0 border-b">
        <div className="flex items-center gap-3 pe-7">
          <EmployeeAvatar agent={{ id: row.id, name: row.name, enabled: !row.offline }} mood={usage?.waiting.length ? 'waiting' : 'idle'} />
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <SheetTitle className="wrap-anywhere">{row.name}</SheetTitle>
              <Badge variant={row.offline ? 'outline' : 'success-light'}>{row.offline ? '已停用' : '已启用'}</Badge>
              {row.shared && <Badge variant="info-light">{row.sharedProfile ? '同事共享' : '我共享的'}</Badge>}
            </div>
            <SheetDescription className="truncate" title={row.id}>{row.id}</SheetDescription>
          </div>
        </div>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 py-1">
        {issue && <Alert variant="warning"><MonitorOff /><AlertTitle>{issue}</AlertTitle>
          <AlertDescription>{issue === '配对已撤销' ? '请重新配对这台电脑。' : issue === '电脑离线' ? '检查这台电脑上的 Daemon 是否正在运行。' : row.location}</AlertDescription>
          {onHosts && <AlertAction><Button type="button" variant="outline" size="sm" onClick={onHosts}>查看电脑<ChevronRight data-icon="inline-end" /></Button></AlertAction>}
        </Alert>}
        {usage && (usage.waiting.length > 0 || usage.failedConversation) && <div className="flex flex-col divide-y">
          {usage.waiting.map((id, i) => <div key={id} className="flex items-center gap-2 py-2">
            <MessageCircleQuestion aria-hidden className="size-4 text-muted-foreground" />
            <span>等我回答{usage.waiting.length > 1 && ' ' + (i + 1)}</span>
            <Button asChild size="sm" variant="outline" className="ml-auto"><a href={'/digital-employee?c=' + encodeURIComponent(id)}>继续待答会话<ChevronRight data-icon="inline-end" /></a></Button>
          </div>)}
          {usage.failedConversation && <div className="flex items-center gap-2 py-2">
            <CircleAlert aria-hidden className="size-4 text-destructive" />
            <span>失败 {usage.failed} 轮</span>
            <Button asChild size="sm" variant="ghost" className="ml-auto"><a href={'/digital-employee?c=' + encodeURIComponent(usage.failedConversation)}>查看最近失败的会话<ChevronRight data-icon="inline-end" /></a></Button>
          </div>}
        </div>}
        {usage ? <Frame spacing="sm" aria-label="助手对话统计">
          <FrameHeader><FrameTitle>我的对话 · 近 {period} 天</FrameTitle></FrameHeader>
          <FramePanel className="flex min-w-0 flex-col gap-3">
            {usage.total ? <>
              <Metrics counts={usage} />
              {series && <Trend series={series.map(day => {
                const values = usage.days.get(day.date)
                return { label: day.label, complete: values?.complete ?? 0, failed: values?.failed ?? 0, interrupted: values?.interrupted ?? 0 }
              })} />}
              <TrendLegend counts={usage} />
              <Collapsible>
                <CollapsibleTrigger asChild><Button type="button" size="sm" variant="ghost">统计口径<ChevronDown data-icon="inline-end" /></Button></CollapsibleTrigger>
                <CollapsibleContent><p className="text-xs text-muted-foreground">按北京时间发起日统计。完成率只计完成与失败的回复，平均耗时只计记录了时长的已完成回复，包含等待输入的时间。</p></CollapsibleContent>
              </Collapsible>
            </> : <p className="text-muted-foreground">这段时间还没有结束的对话。</p>}
          </FramePanel>
        </Frame> : error ? <Alert variant="destructive"><AlertTitle>对话统计加载失败</AlertTitle>
          <AlertAction><Button type="button" size="sm" variant="outline" onClick={retry}>重试</Button></AlertAction>
        </Alert> : <Skeleton className="h-24" role="status" aria-label="加载对话统计" />}
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-3 wrap-anywhere">
          <dt className="flex items-center gap-2 text-muted-foreground"><Monitor aria-hidden className="size-4" />电脑</dt><dd>{onHosts && !issue && (row.profile || row.bot)
            ? <Button size="sm" variant="link" type="button" onClick={onHosts} className="max-w-full"><span className="truncate">{row.location}</span><ChevronRight data-icon="inline-end" /></Button>
            : row.location}</dd>
          <dt className="flex items-center gap-2 text-muted-foreground"><BotMessageSquare aria-hidden className="size-4" />Agent</dt><dd>{row.preset}</dd>
          {!row.bot && <><dt className="flex items-center gap-2 text-muted-foreground"><Cpu aria-hidden className="size-4" />模型</dt><dd>{row.model || '跟随 Agent'}</dd></>}
        </dl>
        {row.sharedProfile && <p className="text-xs text-muted-foreground">同事共享，配置仅所有者可改</p>}
        {children}
      </div>
      {(actions || canChat) && <SheetFooter className="shrink-0 border-t bg-muted/30">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {actions}
          {canChat && <Button asChild className="ml-auto"><a href={'/digital-employee?agent=' + encodeURIComponent(row.id)}><MessageCircle data-icon="inline-start" />前往对话</a></Button>}
        </div>
      </SheetFooter>}
  </>
}

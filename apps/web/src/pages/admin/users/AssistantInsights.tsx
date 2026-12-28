import { EmployeeAvatar } from '../digital-employee/EmployeeAvatar'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FrameTitle, FramePanel } from '@/components/reui/frame'
import { MessageCircle, Monitor, Cpu, BotMessageSquare } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { CalendarDays, Copy, ChevronDown, ChevronRight, CircleAlert, MessageCircleQuestion, MonitorOff } from 'lucide-react'
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { copyText } from '@/lib/clipboard'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { OverviewPanel, Stripe } from './WorkspaceOverview'
import { Button } from '@/components/ui/button'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetFooter, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { ACTIVITY_RANGE_MAX_DAYS, parseActivityRange } from '../../../../../smbot/src/admin/employee-activity-range'
import { activityBounds, activityPeriodLabel, activitySummary, metrics, validActivity, type assistantAvailability, type Activity, type ActivitySummary, type AgentActivity, type AssistantRow, type Period } from './assistantActivity'

export function useAssistantActivity(active: boolean, workspaceKey: string, assistants: AssistantRow[]) {
  const [period, setPeriod] = useState<Period>(7)
  const { from, to } = typeof period === 'number' ? {} : period
  const path = '/digital-employee/activity' + (from && to ? `?from=${from}&to=${to}` : '')
  const [snapshot, setSnapshot] = useState<{ key: string; path: string; data: Activity }>()
  const latest = snapshot?.key === workspaceKey ? snapshot : undefined
  const data = latest?.path === path ? latest.data : undefined
  const [errorPath, setErrorPath] = useState('')
  const [loading, setLoading] = useState(false)
  const [version, setVersion] = useState(0)
  useEffect(() => {
    if (!active) return
    let cancelled = false
    setLoading(true)
    setErrorPath('')
    void botApi<Activity>('GET', path).then(next => {
      if (!validActivity(next)) throw Error()
      if (from && (next.range?.from !== from || next.range.to !== to)) throw Error()
      if (!cancelled) setSnapshot({ key: workspaceKey, path, data: next })
    }).catch(() => { if (!cancelled) setErrorPath(path) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
    // 两个快捷周期共用默认 30 天响应，切换时只重算当前统计。
  }, [active, workspaceKey, path, from, to, version])
  const summary = useMemo(() => data && activitySummary(data, period, assistants), [data, period, assistants])
  const waiting = useMemo(() => {
    const result = new Map<string, string[]>()
    for (const { agentId, conversationId } of latest?.data.waiting ?? []) {
      const list = result.get(agentId)
      if (list) list.push(conversationId)
      else result.set(agentId, [conversationId])
    }
    return result
  }, [latest])
  const conversations = useMemo(() => latest?.data.conversations &&
    new Map(latest.data.conversations.map(({ agentId, total }) => [agentId, total])), [latest])
  const modelCounts = useMemo(() => new Map(latest?.data.modelCounts?.map(({ agentId, total }) => [agentId, total])), [latest])
  return { summary, period, setPeriod, waiting, conversations, modelCounts, today: latest?.data.today, error: errorPath === path, loading, retry: useCallback(() => setVersion(v => v + 1), []) }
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

export function AssistantMetrics({ counts }: { counts: Parameters<typeof metrics>[0] }) {
  const samples = counts.complete + counts.failed
  return <dl className="grid grid-cols-3 gap-2">
    {metrics(counts).map(([label, value], index) => <div key={label} className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-numeric text-lg font-semibold tracking-tight tabular-nums sm:text-2xl">{index === 1 && !samples ? '暂无样本' : value}</dd>
      {index === 1 && samples > 0 && <dd className="text-xs text-muted-foreground">样本 {samples} 轮</dd>}
    </div>)}
  </dl>
}

function Trend({ series }: { series: Pick<ActivitySummary['series'][number], 'label' | 'complete' | 'failed' | 'interrupted'>[] }) {
  const pattern = useId()
  return <ChartContainer config={chart} className="aspect-auto h-44 w-full" aria-label="所选日期内每天完成、失败和中断的对话轮次">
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

function ActivityPeriod({ activity }: { activity: ReturnType<typeof useAssistantActivity> }) {
  const { period, setPeriod, today } = activity
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState({ from: '', to: '' })
  const [error, setError] = useState('')
  const id = useId()
  const custom = typeof period !== 'number'
  const changeOpen = (next: boolean) => {
    if (next && today) { setDraft(activityBounds(today, period)); setError('') }
    setOpen(next)
  }
  return <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
    <ToggleGroup type="single" value={custom ? '' : String(period)} size="sm" spacing={0} variant="outline" aria-label="统计周期"
      onValueChange={v => { if (v === '7' || v === '30') setPeriod(v === '7' ? 7 : 30) }}>
      <ToggleGroupItem value="7">近 7 天</ToggleGroupItem><ToggleGroupItem value="30">近 30 天</ToggleGroupItem>
    </ToggleGroup>
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <Button type="button" size="sm" variant={custom ? 'secondary' : 'outline'} aria-label="自定义日期范围" disabled={!today}>
          <CalendarDays data-icon="inline-start" />{custom ? activityPeriodLabel(period) : '自定义'}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label="自定义日期范围">
        <form className="flex flex-col gap-3" onSubmit={event => {
          event.preventDefault()
          const range = parseActivityRange(draft.from, draft.to)
          if (!range) return setError(`请选择有效的日期，范围最多 ${ACTIVITY_RANGE_MAX_DAYS} 天。`)
          if (today && range.to > today) return setError('结束日期不能晚于今天。')
          setPeriod(range)
          setOpen(false)
        }} noValidate>
          <Field><FieldLabel htmlFor={id + '-from'}>开始日期</FieldLabel>
            <Input id={id + '-from'} type="date" value={draft.from} max={today} onChange={e => { setDraft({ ...draft, from: e.target.value }); setError('') }} />
          </Field>
          <Field><FieldLabel htmlFor={id + '-to'}>结束日期</FieldLabel>
            <Input id={id + '-to'} type="date" value={draft.to} max={today} onChange={e => { setDraft({ ...draft, to: e.target.value }); setError('') }} />
          </Field>
          {error && <FieldError>{error}</FieldError>}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>取消</Button>
            <Button type="submit" size="sm">应用</Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  </div>
}

export function AssistantInsights({ activity, mobile }: {
  activity: ReturnType<typeof useAssistantActivity>
  mobile: boolean
}) {
  const { summary, period, error, retry, loading } = activity
  const [expand, setExpand] = useState(false)
  const details = summary && <div key={activityPeriodLabel(period)} className="flex min-w-0 flex-col gap-2 max-md:pt-2 motion-safe:animate-in motion-safe:fade-in duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]">
    {summary.totals.total ? <>
      <Trend series={summary.series} />
      <TrendLegend counts={summary.totals} />
    </> : <p className="text-sm text-muted-foreground">所选日期内还没有结束的对话</p>}
  </div>
  return <OverviewPanel title="对话统计" controls={<div className="ml-auto"><ActivityPeriod activity={activity} /></div>}>
    {error && <Alert variant={summary ? 'warning' : 'destructive'} role="status"><AlertTitle>{summary ? '统计刷新失败，显示上次结果' : '对话统计加载失败'}</AlertTitle>
      <AlertAction><Button type="button" size="sm" variant="outline" onClick={retry} disabled={loading}>重试</Button></AlertAction>
    </Alert>}
    {!summary && !error && <div role="status" aria-label="加载对话统计" className="flex flex-col gap-3"><Skeleton className="h-8 w-full md:h-44" /></div>}
    {summary && <>
      <AssistantMetrics counts={summary.totals} />
      {summary.totals.total ? <>
        {mobile ? <Collapsible open={expand} onOpenChange={setExpand}>
          <CollapsibleTrigger asChild><Button size="sm" className="w-full" variant="outline" type="button">{expand ? '收起趋势' : '查看趋势'}<ChevronDown data-icon="inline-end" /></Button></CollapsibleTrigger>
          <CollapsibleContent>{details}</CollapsibleContent>
        </Collapsible> : details}
      </> : <div className="flex flex-1 flex-col items-start justify-center gap-3">
        {details}
        <Button asChild size="sm" variant="outline"><a href="/digital-employee">前往数字员工<ChevronRight data-icon="inline-end" /></a></Button>
      </div>}
    </>}
  </OverviewPanel>
}

type DetailProps = {
  actions?: ReactNode
  availability: ReturnType<typeof assistantAvailability>
  error: boolean
  retry: () => void
  row: AssistantRow
  series?: ActivitySummary['series']
  usage?: AgentActivity
  period: Period
  issue?: string
  children?: ReactNode
  onHosts?: () => void
}

export function AssistantDetail(props: DetailProps) {
  const { row } = props
  const [open, setOpen] = useState(false)
  return <Sheet open={open} onOpenChange={setOpen}>
    <SheetTrigger asChild>
      <Button id={`assistant-detail-${row.id}`} type="button" size="sm" variant="link"
        aria-label={`查看 ${row.name} 详情`} className="min-w-0 max-w-full justify-start self-start whitespace-normal break-all text-left text-foreground">
        {row.name}
      </Button>
    </SheetTrigger>
    <AssistantSheet>
      <AssistantContent {...props} onHosts={props.onHosts && (() => { setOpen(false); props.onHosts?.() })} />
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

export function AssistantContent({ row, usage, period, series, issue, children, onHosts, actions, availability, error, retry }: DetailProps) {
  const { canChat, label, variant } = availability
  return <>
      <SheetHeader className="shrink-0 border-b">
        <div className="flex items-center gap-3 pe-7">
          <EmployeeAvatar agent={{ id: row.id, name: row.name, enabled: !row.offline }} mood={usage?.waiting.length ? 'waiting' : 'idle'} />
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <SheetTitle className="wrap-anywhere">{row.name}</SheetTitle>
              <Badge variant={variant}>{label}</Badge>
              {row.profile?.shared && <Badge variant="info-light">我共享的</Badge>}
            </div>
            <SheetDescription className="sr-only">助手状态、运行信息和对话统计</SheetDescription>
          </div>
        </div>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 py-1">
        {row.profile?.description && <p className="text-sm wrap-anywhere">{row.profile.description}</p>}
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
        {children}
        {usage ? <Frame spacing="sm" aria-label="助手对话统计">
          <FrameHeader><FrameTitle>我的对话 · {activityPeriodLabel(period)}</FrameTitle></FrameHeader>
          <FramePanel className="flex min-w-0 flex-col gap-3">
            <AssistantMetrics counts={usage} />
            {usage.total ? <>
              {series && <Trend series={series.map(day => {
                const values = usage.days.get(day.date)
                return { label: day.label, complete: values?.complete ?? 0, failed: values?.failed ?? 0, interrupted: values?.interrupted ?? 0 }
              })} />}
              <TrendLegend counts={usage} />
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
          <dt className="text-muted-foreground">助手 ID</dt><dd className="flex min-w-0 items-center gap-1">
            <span className="min-w-0 break-all font-mono text-xs">{row.id}</span>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="复制助手 ID" title="复制助手 ID" onClick={async () => {
              if (await copyText(row.id)) toast.success('已复制助手 ID')
              else toast.error('复制失败，请选中 ID 后手动复制')
            }}><Copy aria-hidden /></Button>
          </dd>
        </dl>
        {row.sharedProfile && <p className="text-xs text-muted-foreground">同事共享，配置仅所有者可改</p>}
      </div>
      {(actions || canChat) && <SheetFooter className="shrink-0 border-t bg-muted/30">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {actions}
          {canChat && <Button asChild className="ml-auto"><a href={'/digital-employee?agent=' + encodeURIComponent(row.id)}><MessageCircle data-icon="inline-start" />前往对话</a></Button>}
        </div>
      </SheetFooter>}
  </>
}

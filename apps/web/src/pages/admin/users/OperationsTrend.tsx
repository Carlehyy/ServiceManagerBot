import { useEffect, useId, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Info } from 'lucide-react'
import { Area, Bar, CartesianGrid, ComposedChart, XAxis, YAxis } from 'recharts'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { MetricValue, RefreshButton, OverviewPanel, Stripe, useResultList } from './WorkspaceOverview'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { useIsMobile } from '@/hooks/use-mobile'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { readHistory } from './historyRequest'
import {
  previousPeriods, periodChange, historySummary, resourceWeeks, metricValue, type HistoryData, type HistoryKind, type HistoryMetric, type HistoryPeriod, type Resource,
} from './operationsHistory'

const chart = {
  uptime: { label: '在线率', color: 'var(--success)' },
  success: { label: '回复成功率', color: 'var(--success)' },
  avgSeconds: { label: '平均处理耗时', color: 'var(--warning)' },
  volume: { label: '受理消息', color: 'var(--ring)' },
  sent: { label: '回复成功', color: 'var(--success)' },
  failed: { label: '失败', color: 'var(--destructive)' },
  pending: { label: '结果未确认', color: 'var(--muted-foreground)' },
}


function useHistory(kind: HistoryKind, scope: string, active: boolean) {
  const key = kind + scope
  const [snapshot, setSnapshot] = useState<{ key: string; data?: HistoryData; updated?: string; error?: string }>()
  const [busy, setBusy] = useState(false)
  const [version, setVersion] = useState(0)
  useEffect(() => {
    if (!scope) { setBusy(false); setSnapshot(undefined); return }
    if (!active) { setBusy(false); return }
    const controller = new AbortController()
    const { signal } = controller
    let loading = false
    const load = async () => {
      if (loading) return
      loading = true
      setBusy(true)
      const result = await readHistory(kind, signal)
      loading = false
      if (!result || signal.aborted) return
      setSnapshot(prev => {
        if (result.data) return { key, data: result.data, updated: result.updated }
        if (result.transient && prev?.key === key) return { ...prev, error: result.error }
        return { key, error: result.error }
      })
      setBusy(false)
    }
    void load()
    const timer = window.setInterval(() => { if (!document.hidden) void load() }, 60_000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [active, kind, scope, key, version])
  const current = snapshot?.key === key ? snapshot : undefined
  return { data: current?.data, updated: current?.updated, error: current?.error, busy, reload: () => setVersion(n => n + 1) }
}

type Summary = ReturnType<typeof historySummary>
export function TrendChart({ metric, series }: { metric: HistoryMetric; series: Summary['series'] }) {
  const pattern = useId()
  const gradient = useId()
  const percent = metric === 'uptime' || metric === 'success'
  return <ChartContainer config={chart} className="aspect-auto h-44 w-full" aria-label={`近 ${series.length} 天${chart[metric].label}趋势`}>
    <ComposedChart accessibilityLayer data={series} margin={{ top: 6, right: 12, left: 0, bottom: 0 }}>
      <defs>
        <Stripe id={pattern} color="var(--color-sent)" />
        <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={chart[metric].color} stopOpacity={0.24} />
          <stop offset="100%" stopColor={chart[metric].color} stopOpacity={0.01} />
        </linearGradient>
      </defs>
      <CartesianGrid vertical={false} strokeDasharray="3 3" />
      <XAxis dataKey="label" stroke="var(--muted-foreground)" axisLine={false} tickLine={false} minTickGap={16} />
      <YAxis stroke="var(--muted-foreground)" interval={0} domain={percent ? [0, 100] : [0, 'auto']} allowDecimals={metric === 'avgSeconds'}
        ticks={percent ? [0, 25, 50, 75, 100] : undefined} tickCount={4} width={46}
        axisLine={false} tickLine={false} unit={percent ? '%' : metric === 'avgSeconds' ? 's' : ''} />
      <ChartTooltip isAnimationActive={false} content={<ChartTooltipContent labelFormatter={(_, payload) => {
        const day = payload[0]?.payload as Summary['series'][number]
        return day && <span>{day.date} · {metric === 'uptime' ? `${day.online} / ${day.samples} 次在线，离线 ${day.samples - day.online} 次`
          : metric === 'volume' ? `受理 ${day.accepted} 条 · 繁忙 ${day.busy} 条` : `成功 ${day.sent} / 已结束 ${day.ended}`}</span>
      }} formatter={(value, key) => <div className="flex flex-1 justify-between gap-4 tabular-nums">
        <span>{chart[key as keyof typeof chart].label}</span>
        <span>{metric === 'volume' ? String(value) : metricValue(metric, Number(value))}</span>
      </div>} />} />
      {metric === 'volume' ? (['sent', 'failed', 'pending'] as const).map(key =>
        <Bar key={key} name={key} dataKey={(d: Summary['series'][number]) => d.observed ? d[key] : null} stackId="messages"
          fill={key === 'sent' ? `url(#${pattern})` : `var(--color-${key})`} radius={3} maxBarSize={36} isAnimationActive={false} />)
        : <Area dataKey={metric} fill={`url(#${gradient})`} type="monotone" stroke={`var(--color-${metric})`} strokeWidth={2}
            dot={{ r: series.length > 30 ? 1.5 : 3, strokeWidth: 1, fill: 'var(--card)' }} connectNulls={false} isAnimationActive={false} />}
    </ComposedChart>
  </ChartContainer>
}

type ChannelMetric = Exclude<HistoryMetric, 'uptime'>

function HistoryBody({ report, hosts, select, expanded, setExpanded, comparison, channelMetric, setChannelMetric }: {
  comparison: Operations['comparison']
  report: Summary; hosts: boolean; select?: (id: string) => void
  expanded: boolean; setExpanded: (value: boolean) => void
  channelMetric: ChannelMetric; setChannelMetric: (value: ChannelMetric) => void
}) {
  const mobile = useIsMobile()
  const metric = hosts ? 'uptime' : channelMetric
  const { totals: t, series, observed, most } = report
  const change = comparison && periodChange(comparison, metric)
  const issue = hosts ? most?.offline : most?.failed
  const details = <div className="flex min-w-0 flex-col gap-3 max-md:pt-2">
    {!hosts && <ToggleGroup type="single" value={channelMetric} aria-label="趋势指标" size="sm" variant="outline" spacing={0}
      onValueChange={value => { if (value === 'volume' || value === 'success' || value === 'avgSeconds') setChannelMetric(value) }}>
      <ToggleGroupItem value="volume">消息量</ToggleGroupItem>
      <ToggleGroupItem value="success">成功率</ToggleGroupItem>
      <ToggleGroupItem value="avgSeconds">耗时</ToggleGroupItem>
    </ToggleGroup>}
    <div key={metric + series.length} className="min-w-0 motion-safe:animate-in motion-safe:fade-in duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]">
      {t[metric] === null ? <p className="text-sm text-muted-foreground">暂无已结束的消息，无法计算{chart[metric].label}。</p>
        : <TrendChart metric={metric} series={series} />}
    </div>
    {change && comparison && <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs tabular-nums">
      <span className="text-muted-foreground">截至昨日 · 近 {series.length} 天较前 {series.length} 天</span>
      <span>{chart[metric].label}{change}</span>
      <span className="text-muted-foreground">{metricValue(metric, comparison.previous[metric])} → {metricValue(metric, comparison.current[metric])}</span>
    </div>}
    {!hosts && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
      {(['sent', 'failed', 'pending'] as const).map(key => <span key={key} className="inline-flex items-center gap-1.5">
        <span aria-hidden className="size-2 rounded-full" style={{ backgroundColor: chart[key].color }} />
        {chart[key].label} {t[key]}
      </span>)}
      <span>繁忙拒绝 {t.busy}</span><span>去重 {t.duplicates}</span>{t.rejected > 0 && <span>其他拒绝 {t.rejected}</span>}
    </div>}
  </div>
  return <>
    {mobile ? <Collapsible open={expanded} onOpenChange={setExpanded}>
      <CollapsibleTrigger asChild>
        <Button type="button" size="sm" variant="outline" className="w-full">{expanded ? '收起趋势' : '查看逐日趋势'}<ChevronDown data-icon="inline-end" /></Button>
      </CollapsibleTrigger>
      <CollapsibleContent>{details}</CollapsibleContent>
    </Collapsible> : details}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-xs text-muted-foreground">已观测 {observed} / {series.length} 天 · 北京时间{hosts && ` · 有效采样 ${t.samples.toLocaleString('zh-CN')}`}</p>
      {select && !!issue && <Button type="button" size="sm" variant="ghost" className="min-w-0 max-w-full" onClick={() => select(most.id)}>
        {hosts ? '离线采样最多' : '失败最多'}<span className="truncate">{most.name}</span> · {issue.toLocaleString('zh-CN')} 次<ChevronRight data-icon="inline-end" />
      </Button>}
    </div>
  </>
}

export function useOperations(kind: HistoryKind, resources: Resource[], active = true) {
  const [period, setPeriod] = useState<HistoryPeriod>(7)
  const [id, setId] = useState('')
  const target = useResultList()
  const [expanded, setExpanded] = useState(false)
  const [channelMetric, setChannelMetric] = useState<ChannelMetric>('volume')
  const selected = resources.some(r => r.id === id) ? id : ''
  const scope = resources.length ? JSON.stringify(resources.map(r => r.id)) : ''
  const { data, updated, error, busy, reload } = useHistory(kind, scope, active)
  const weeks = useMemo(() => data && resourceWeeks(data, resources), [data, resources])
  const comparison = useMemo(() => data && previousPeriods(data, period, resources, selected), [data, period, resources, selected])
  const report = data && historySummary(data, period, resources, selected)
  function analyze(id: string) {
    setId(id)
    setPeriod(7)
    setChannelMetric('volume')
    setExpanded(true)
    target.reveal()
  }
  return { kind, resources, period, setPeriod, selected, setId, weeks, report, comparison, busy, updated, error, reload,
    target: target.target, analyze, expanded, setExpanded, channelMetric, setChannelMetric }
}

export type Operations = ReturnType<typeof useOperations>

export function OperationsTrend({ operations }: { operations: Operations }) {
  const { kind, resources, period, setPeriod, selected, setId, report, error, reload } = operations
  const hosts = kind === 'hosts'
  const title = hosts ? '在线率趋势' : '消息趋势'
  const controls = <>
    <div className="flex min-w-0 items-center gap-1">
      <Popover>
        <PopoverTrigger asChild><Button type="button" size="icon-sm" variant="ghost" aria-label="查看统计口径"><Info /></Button></PopoverTrigger>
        <PopoverContent align="start">
          <PopoverTitle>统计口径</PopoverTitle>
          {hosts ? <p>每分钟检查一次已配对电脑。在线率为在线采样次数除以有效采样次数。多台电脑按采样次数合计，撤销配对和平台停机期间不采样。</p>
            : <>
              <p>消息量按去重后的受理日期统计。回复成功率为回复成功数除以已结束数，平均耗时包含排队、助手处理和发送时间。</p>
              <p>重复、繁忙和其他拒绝不计入受理量。处理中或结果未确认的消息不计入成功率和平均耗时。</p>
            </>}
          <p className="text-xs text-muted-foreground">按北京时间统计，包含今天。未采集的日期留空，保留最近 90 天。</p>
        </PopoverContent>
      </Popover>
      <Select value={selected ? 'id:' + selected : 'all'} onValueChange={v => setId(v === 'all' ? '' : v.slice(3))}>
        <SelectTrigger size="sm" aria-label={hosts ? '分析电脑' : '分析通道'} className="max-w-40"><SelectValue /></SelectTrigger>
        <SelectContent position="popper" className="max-w-72"><SelectGroup>
          <SelectItem value="all">{hosts ? '全部电脑' : '全部通道'}</SelectItem>
          {resources.map(r => <SelectItem key={r.id} value={'id:' + r.id}>{r.name}</SelectItem>)}
        </SelectGroup></SelectContent>
      </Select>
    </div>
    <div className="ml-auto flex items-center gap-1">
      <ToggleGroup type="single" value={String(period)} aria-label="历史周期" size="sm" spacing={0} variant="outline"
        onValueChange={v => { if (v === '7' || v === '30' || v === '90') setPeriod(Number(v) as HistoryPeriod) }}>
        {[7, 30, 90].map(d => <ToggleGroupItem key={d} value={String(d)}>{d} 天</ToggleGroupItem>)}
      </ToggleGroup>
      <RefreshButton label="刷新历史" run={reload} busy={operations.busy} />
    </div>
  </>
  const totals = report?.observed ? report.totals : undefined
  const metrics = hosts ? [
    ['在线率', metricValue('uptime', totals?.uptime ?? null)],
    ['在线采样', totals?.online.toLocaleString('zh-CN')],
    ['离线采样', totals && (totals.samples - totals.online).toLocaleString('zh-CN')],
  ] : (['volume', 'success', 'avgSeconds'] as const).map(key => [chart[key].label, metricValue(key, totals?.[key] ?? null)])
  return <div ref={operations.target} tabIndex={-1} aria-label={title} className="grid min-w-0">
    <OverviewPanel title={title} controls={controls}>
      {error && <Alert variant={report ? 'warning' : 'destructive'}>
        <AlertTitle>{error}</AlertTitle>
        {report && <AlertDescription>刷新失败，显示上次统计（{operations.updated}）</AlertDescription>}
        <AlertAction><Button size="sm" type="button" variant="outline" disabled={operations.busy} onClick={reload}>重试</Button></AlertAction>
      </Alert>}
      {(!error || report) && <dl className="grid grid-cols-3 divide-x">
        {metrics.map(([name, value]) => <div key={name} className="flex min-w-0 flex-col gap-1 px-3 first:pl-0 last:pr-0">
          <dt className="text-xs text-muted-foreground">{name}</dt>
          <dd className="font-numeric text-lg font-semibold tabular-nums wrap-anywhere sm:text-2xl"><MetricValue value={value} /></dd>
        </div>)}
      </dl>}
      {!report ? !error && <div role="status" aria-label="加载历史统计" className="flex flex-col gap-3">
        <Skeleton className="h-44 w-full" />
      </div> : !report.observed ? <div className="flex flex-1 flex-col justify-center gap-2">
        <p className="text-sm">近 {period} 天暂无{hosts ? '在线采样' : '通道记录'}</p>
        <p className="text-xs text-muted-foreground">{hosts ? '已配对的电脑每分钟采样一次，撤销配对或平台停机期间留空。' : '通道启用后开始记录，未采集的日期留空。'}</p>
      </div> : <HistoryBody comparison={operations.comparison} hosts={hosts} report={report} expanded={operations.expanded} setExpanded={operations.setExpanded}
        channelMetric={operations.channelMetric} setChannelMetric={operations.setChannelMetric}
        select={!selected && resources.length > 1 ? setId : undefined} />}
    </OverviewPanel>
  </div>
}

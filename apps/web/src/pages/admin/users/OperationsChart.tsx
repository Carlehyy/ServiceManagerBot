import { useId } from 'react'
import type { TrendChartProps, OperationsChartConfig } from './OperationsTrend'
import { metricValue } from './operationsHistory'
import { Stripe } from './WorkspaceOverview'
import { Area, Bar, CartesianGrid, ComposedChart, XAxis, YAxis } from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'

export default function OperationsChart({ metric, series, chart }: TrendChartProps & { chart: OperationsChartConfig }) {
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
        const day = payload[0]?.payload as TrendChartProps['series'][number]
        return day && <span>{day.date} · {metric === 'uptime' ? `${day.online} / ${day.samples} 次在线，离线 ${day.samples - day.online} 次`
          : metric === 'volume' ? `受理 ${day.accepted} 条 · 繁忙 ${day.busy} 条` : `成功 ${day.sent} / 已结束 ${day.ended}`}</span>
      }} formatter={(value, key) => <div className="flex flex-1 justify-between gap-4 tabular-nums">
        <span>{chart[key as keyof typeof chart].label}</span>
        <span>{metric === 'volume' ? String(value) : metricValue(metric, Number(value))}</span>
      </div>} />} />
      {metric === 'volume' ? (['sent', 'failed', 'pending'] as const).map(key =>
        <Bar key={key} name={key} dataKey={(d: TrendChartProps['series'][number]) => d.observed ? d[key] : null} stackId="messages"
          fill={key === 'sent' ? `url(#${pattern})` : `var(--color-${key})`} radius={3} maxBarSize={36} isAnimationActive={false} />)
        : <Area dataKey={metric} fill={`url(#${gradient})`} type="monotone" stroke={`var(--color-${metric})`} strokeWidth={2}
            dot={{ r: series.length > 30 ? 1.5 : 3, strokeWidth: 1, fill: 'var(--card)' }} connectNulls={false} isAnimationActive={false} />}
    </ComposedChart>
  </ChartContainer>
}

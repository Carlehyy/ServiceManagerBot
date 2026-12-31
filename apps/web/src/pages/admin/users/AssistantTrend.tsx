import { useId } from 'react'
import type { ChartConfig } from '@/components/ui/chart'
import type { ActivitySummary } from './assistantActivity'
import { Stripe } from './WorkspaceOverview'
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'

export type TrendPoint = Pick<ActivitySummary['series'][number], 'label' | 'complete' | 'failed' | 'interrupted'>

export default function AssistantTrend({ series, chart }: { series: TrendPoint[]; chart: ChartConfig }) {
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

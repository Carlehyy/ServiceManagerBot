import { CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import type { Row } from './model'
import { taskProgressSeries } from './overviewTasks'

const series = {
  total: { label: '总任务', color: 'var(--ring)' },
  completed: { label: '已完成', color: 'var(--success)' },
  open: { label: '未完成', color: 'var(--info)' },
  overdue: { label: '已逾期', color: 'var(--destructive)' },
} as const
const axisTick = { fill: 'var(--muted-foreground)' }
const keys = ['total', 'completed', 'open', 'overdue'] as const

export function Overview({ rows, today }: { rows: Row[]; today: string }) {
  const points = taskProgressSeries(rows, today)
  const latest = points[points.length - 1]
  return (
    <Card size="sm" className="min-w-0">
      <CardHeader><CardTitle>任务总体进度</CardTitle></CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-2">
        <ul className="grid grid-cols-2 gap-1.5 text-xs tabular-nums">
          {keys.map((key) => (
            <li key={key} className="flex items-center gap-1.5">
              <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: series[key].color }} />
              {series[key].label} {latest[key]}
            </li>
          ))}
        </ul>
        {rows.length ? (
          <ChartContainer className="aspect-auto h-34 w-full" config={series} aria-label="近 7 天任务总体进度">
            <LineChart data={points} margin={{ left: 4, right: 8, top: 5, bottom: 0 }}>
              <CartesianGrid vertical={false} strokeDasharray="3 3" />
              <XAxis tick={axisTick} dataKey="label" axisLine={false} tickLine={false} minTickGap={8} interval="preserveStartEnd" />
              <YAxis tick={axisTick} allowDecimals={false} axisLine={false} tickLine={false} width="auto" />
              <ChartTooltip content={<ChartTooltipContent />} />
              {keys.map((key, index) => (
                <Line key={key} dataKey={key} type="linear" stroke={series[key].color} strokeWidth={2}
                  strokeDasharray={['', '6 3', '3 3', '1 3'][index]} dot={false} isAnimationActive={false} />
              ))}
            </LineChart>
          </ChartContainer>
        ) : <p className="py-8 text-center text-sm text-muted-foreground">暂无任务</p>}
      </CardContent>
    </Card>
  )
}

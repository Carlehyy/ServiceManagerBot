import { useState } from 'react'
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts'
import { Button } from '@/components/ui/button'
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
const strokePatterns = { total: undefined, completed: '6 3', open: '3 3', overdue: '1 3' }

export function Overview({ rows, today }: { rows: Row[]; today: string }) {
  const [visible, setVisible] = useState<readonly (typeof keys)[number][]>(keys)
  const points = taskProgressSeries(rows, today)
  const latest = points[points.length - 1]
  return (
    <Card size="sm" className="min-w-0">
      <CardHeader className="flex flex-wrap items-start justify-between gap-2">
        <CardTitle>任务总体进度</CardTitle>
        <div role="group" aria-label="任务状态折线" className="ms-auto grid grid-cols-2 gap-1 tabular-nums @min-[28rem]/card-header:grid-cols-4">
          {keys.map((key) => {
            const shown = visible.includes(key)
            const last = shown && visible.length === 1
            return (
              <Button key={key} type="button" size="xs" variant={shown ? 'outline' : 'ghost'}
                aria-pressed={shown} aria-disabled={last}
                title={last ? '至少保留一条折线' : (shown ? '隐藏' : '显示') + series[key].label}
                onClick={() => setVisible((current) => {
                  if (!current.includes(key)) return [...current, key]
                  return current.length > 1 ? current.filter((item) => item !== key) : current
                })}>
                <span aria-hidden style={{ color: series[key].color }}>{shown ? '●' : '○'}</span>
                <span className={shown ? undefined : 'text-muted-foreground line-through'}>{series[key].label} {latest[key]}</span>
              </Button>
            )
          })}
        </div>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {rows.length ? (
          <ChartContainer className="aspect-auto min-h-0 w-full flex-1" config={series} aria-label="近 7 天任务总体进度">
            <LineChart data={points} margin={{ left: 4, right: 8, top: 5, bottom: 0 }}>
              <CartesianGrid vertical={false} strokeDasharray="3 3" />
              <XAxis tick={axisTick} dataKey="label" axisLine={false} tickLine={false} height={22} minTickGap={8} interval="preserveStartEnd" />
              <YAxis tick={axisTick} tickCount={3} allowDecimals={false} axisLine={false} tickLine={false} width="auto" />
              <ChartTooltip content={<ChartTooltipContent />} />
              {keys.filter((key) => visible.includes(key)).map((key) => (
                <Line key={key} dataKey={key} type="linear" stroke={series[key].color} strokeWidth={2}
                  strokeDasharray={strokePatterns[key]} dot={false} isAnimationActive={false} />
              ))}
            </LineChart>
          </ChartContainer>
        ) : <p className="grid flex-1 place-items-center text-center text-sm text-muted-foreground">暂无任务</p>}
      </CardContent>
    </Card>
  )
}

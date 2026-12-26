import { useId } from 'react'
import { ChevronRight, Diamond } from 'lucide-react'
import { Bar, BarChart, type BarRectangleItem, CartesianGrid, LabelList, XAxis, YAxis } from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import { Button } from '@/components/ui/button'
import type { agenda } from './agenda'

const series = {
  ordinary: { label: '普通任务', color: 'var(--muted-foreground)' },
  milestones: { label: '里程碑', color: 'var(--ring)' },
}

export function DeliveryWeek({
  week,
  selected,
  choose,
}: {
  week: ReturnType<typeof agenda>
  selected?: string
  choose: (date: string) => void
}) {
  const pattern = useId().replace(/:/g, '')
  const { days, total, milestones, busiest } = week
  // Recharts omits zero-height bars, so each series can have a different visible index for the same day.
  const chooseBar = ({ originalDataIndex }: BarRectangleItem) => choose(days[originalDataIndex].date)
  return (
    <div className="@container flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-baseline gap-1.5">
          <span className="text-2xl font-semibold tracking-tight tabular-nums">{total}</span>
          <span className="text-sm">项待交付</span>
        </div>
        <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
          {Object.entries(series).map(([key, item]) => (
            <span key={key} className="flex items-center gap-1.5 tabular-nums">
              {key === 'milestones' ? (
                <Diamond aria-hidden className="size-3" fill={item.color} stroke="none" />
              ) : (
                <span aria-hidden className="size-2 rounded-full" style={{ backgroundColor: item.color }} />
              )}
              {item.label} {key === 'ordinary' ? total - milestones : milestones}
            </span>
          ))}
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <ChartContainer aria-hidden config={series} className="aspect-auto h-32 w-full">
          <BarChart
            data={days}
            margin={{ top: 22, right: 0, left: 0, bottom: 0 }}
            accessibilityLayer={false}
          >
            <defs>
              <pattern id={pattern} width={5} height={5} patternUnits="userSpaceOnUse">
                <rect width={5} height={5} fill="var(--muted)" />
                <path d="M-1 1L1 -1M0 5L5 0M4 6L6 4" stroke="var(--color-ordinary)" strokeWidth={1.5} />
              </pattern>
            </defs>
            <CartesianGrid vertical={false} strokeDasharray="3 3" />
            <XAxis hide dataKey="label" />
            <YAxis hide allowDecimals={false} domain={[0, 'dataMax']} />
            <ChartTooltip cursor={{ fill: 'var(--muted)' }} content={<ChartTooltipContent />} />
            <Bar
              dataKey="ordinary"
              stackId="day"
              fill={`url(#${pattern})`}
              maxBarSize={40}
              isAnimationActive={false}
              className="cursor-pointer"
              onClick={chooseBar}
            >
              <LabelList
                dataKey={(d: (typeof days)[number]) => (d.milestones || !d.ordinary ? '' : d.ordinary)}
                position="top"
                fill="var(--foreground)"
              />
            </Bar>
            <Bar
              dataKey="milestones"
              stackId="day"
              fill="var(--color-milestones)"
              radius={[4, 4, 0, 0]}
              maxBarSize={40}
              isAnimationActive={false}
              className="cursor-pointer"
              onClick={chooseBar}
            >
              <LabelList dataKey={(d: (typeof days)[number]) => (d.milestones ? d.count : '')} position="top" fill="var(--foreground)" formatter={(value) => value || ''} />
            </Bar>
          </BarChart>
        </ChartContainer>
        <div className="grid grid-cols-7 items-center" role="group" aria-label="按截止日期查看任务">
          {days.map((day) => {
            const label = (
              <>
                <span className="@sm:hidden">{day.short}</span>
                <span className="hidden @sm:inline">{day.label}</span>
              </>
            )
            return day.count ? (
              <Button
                key={day.date}
                type="button"
                size="xs"
                variant={day.date === selected ? 'default' : 'ghost'}
                className="min-w-0 justify-self-center tabular-nums"
                aria-pressed={day.date === selected}
                aria-label={day.date + ' 截止 ' + day.count + ' 项，含 ' + day.milestones + ' 个里程碑'}
                onClick={() => choose(day.date)}
              >
                {label}
              </Button>
            ) : (
              <span key={day.date} className="text-center text-xs text-muted-foreground tabular-nums">
                {label}
              </span>
            )
          })}
        </div>
      </div>
      {busiest && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="self-start"
          aria-pressed={selected === busiest.date}
          onClick={() => choose(busiest.date)}
        >
          {busiest.label} 最集中 · {busiest.count} 项<ChevronRight />
        </Button>
      )}
    </div>
  )
}

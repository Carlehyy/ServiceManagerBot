import { useState } from "react"
import { Frame, FramePanel } from "../../../components/reui/frame"
import { cn } from "cn"
import {
  Bar,
  BarChart,
  getNiceTickValues,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from "recharts"

import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "../../../components/ui/chart"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "../../../components/ui/empty"
import { ToggleGroup, ToggleGroupItem } from "../../../components/ui/toggle-group"
import { CHART_REVEAL, useChartReveal } from "../../../lib/chart-reveal"

import {
  CATEGORIES,
  CATEGORY_ORDER,
  categoryOf,
  formatClock,
  formatCompact,
  HOUR_MS,
  HOURS,
  plural,
  REFERENCE_MS,
  type Connection,
  type IntegrationCategory,
} from "./data"
import {
  CARD_ORIGIN,
  DockedCard,
  FirstPaintColumns,
  HOUR_CHART,
  HOUR_SHAPES,
  HOUR_TRACK,
  HourColumns,
  HourHatches,
  HourLegend,
} from "./hour-columns"
import { SectionHeader } from "./section-header"

type Mode = "runs" | "rows"
type Outcome = "succeeded" | "partial" | "failed"
type Series = Outcome | "volume"

const MODES: { value: Mode; label: string }[] = [
  { value: "runs", label: "运行次数" },
  { value: "rows", label: "数据行" },
]

/** Stack order, bottom to top. */
const SERIES: Record<Mode, Series[]> = {
  runs: ["succeeded", "partial", "failed"],
  rows: ["volume"],
}

// State tokens, never --chart-N: theme presets grey those out or flip their hue.
const ACTIVITY_CONFIG = {
  succeeded: { label: "成功", color: "var(--success)" },
  partial: { label: "缓慢", color: "var(--warning)" },
  failed: { label: "失败", color: "var(--destructive)" },
  volume: { label: "同步行数", color: "var(--info)" },
} satisfies ChartConfig

const LEGEND_TONE: Record<Series, string> = {
  succeeded: "bg-success",
  partial: "bg-warning",
  failed: "bg-destructive",
  volume: "bg-info",
}

const Y_TICK_COUNT = 4

type HourBucket = Record<Series, number> & {
  label: string
  start: number
  runs: number
  /** Rows by source category, for the Rows card. */
  sources: Record<IntegrationCategory, number>
  /** Connections with failed runs in the hour, worst first. */
  failedBy: { name: string; failed: number }[]
  /** The connection that moved the most rows in the hour. */
  busiest: { name: string; rows: number } | null
}

function bucketsOf(connections: Connection[]): HourBucket[] {
  return Array.from({ length: HOURS }, (_, index) => {
    const bucket: HourBucket = {
      label: "",
      start: 0,
      runs: 0,
      volume: 0,
      succeeded: 0,
      partial: 0,
      failed: 0,
      sources: { database: 0, warehouse: 0, app: 0, files: 0 },
      failedBy: [],
      busiest: null,
    }
    for (const connection of connections) {
      const cell = connection.hours[index]
      if (!cell) continue
      bucket.start = cell.start
      const landed = cell.runs - cell.failed
      if (cell.outcome === "partial") bucket.partial += landed
      else bucket.succeeded += landed
      bucket.failed += cell.failed
      bucket.sources[categoryOf(connection)] += cell.rows
      bucket.volume += cell.rows
      if (cell.failed > 0)
        bucket.failedBy.push({ name: connection.name, failed: cell.failed })
      if (cell.rows > (bucket.busiest?.rows ?? 0))
        bucket.busiest = { name: connection.name, rows: cell.rows }
    }
    bucket.label = formatClock(bucket.start)
    bucket.runs = bucket.succeeded + bucket.partial + bucket.failed
    bucket.failedBy.sort((a, b) => b.failed - a.failed)
    return bucket
  })
}

const rangeOf = (bucket: HourBucket) =>
  `${formatClock(bucket.start)} 至 ${bucket.start + HOUR_MS > REFERENCE_MS ? "现在" : formatClock(bucket.start + HOUR_MS)}`

const isBucket = (value: unknown): value is HourBucket =>
  typeof value === "object" && value !== null && "failedBy" in value

/** The read hour's outcomes, or its rows by source. A stable component, so
 *  the card stays mounted between hours and only pops on entry. */
function ActivityCard({
  buckets,
  mode,
  active,
  payload,
}: {
  buckets: HourBucket[]
  mode: Mode
} & Partial<Pick<TooltipContentProps, "active" | "payload">>) {
  const bucket: unknown = payload?.[0]?.payload
  const items = payload?.filter((item) => Number(item.value) > 0) ?? []
  if (!active || !payload || !isBucket(bucket)) return null
  const series = SERIES[mode]
  return (
    <DockedCard
      index={buckets.findIndex((item) => item.label === bucket.label)}
      count={buckets.length}
    >
      <ChartTooltipContent
        active
        // A quiet hour keeps one row to carry the card, so it never remounts.
        payload={items.length > 0 ? items : payload.slice(0, 1)}
        className="w-56"
        labelFormatter={() => (
          <span className="flex items-center justify-between gap-3">
            {rangeOf(bucket)}
            <span className="font-normal text-muted-foreground tabular-nums">
              {mode === "runs"
                ? plural(bucket.runs, "run")
                : `${formatCompact(bucket.volume)} 行`}
            </span>
          </span>
        )}
        formatter={(value, name, _item, index) => {
          if (items.length === 0)
            return (
              <span className="text-muted-foreground">
                {mode === "runs" ? "暂无运行" : "未同步数据"}
              </span>
            )
          const key = series.find((entry) => entry === name)
          if (!key) return null
          const last = index === items.length - 1
          return (
            <div className="flex flex-1 flex-col gap-1.5">
              <div className="flex items-center justify-between gap-4">
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <span
                    aria-hidden="true"
                    className={cn("size-2 rounded-full", LEGEND_TONE[key])}
                  />
                  {ACTIVITY_CONFIG[key].label}
                </span>
                <span className="font-mono font-medium tabular-nums">
                  {mode === "runs"
                    ? Number(value)
                    : formatCompact(Number(value))}
                </span>
              </div>
              {last && mode === "runs" && bucket.failedBy.length > 0 ? (
                <div className="flex flex-col gap-1 border-t border-border/50 pt-1.5">
                  {bucket.failedBy.map((entry) => (
                    <span
                      key={entry.name}
                      className="flex items-center justify-between gap-3"
                    >
                      <span className="truncate">{entry.name}</span>
                      <span className="shrink-0 font-medium text-destructive tabular-nums">
                        {entry.failed} 次失败
                      </span>
                    </span>
                  ))}
                </div>
              ) : null}
              {last && mode === "rows" ? (
                <div className="flex flex-col gap-1 border-t border-border/50 pt-1.5">
                  {CATEGORY_ORDER.filter(
                    (category) => bucket.sources[category] > 0
                  ).map((category) => (
                    <span
                      key={category}
                      className="flex items-center justify-between gap-3"
                    >
                      <span className="inline-flex items-center gap-1.5 text-muted-foreground [&_svg:not([class*=size-])]:size-3">
                        {CATEGORIES[category].icon}
                        {CATEGORIES[category].plural}
                      </span>
                      <span className="font-mono tabular-nums">
                        {formatCompact(bucket.sources[category])}
                      </span>
                    </span>
                  ))}
                  {bucket.busiest ? (
                    <span className="flex items-center justify-between gap-3">
                      <span className="truncate">
                        主要来自 {bucket.busiest.name}
                      </span>
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          )
        }}
      />
    </DockedCard>
  )
}

export function SyncActivity({
  connections,
  className,
}: {
  connections: Connection[]
  className?: string
}) {
  const [mode, setMode] = useState<Mode>("runs")
  const reveal = useChartReveal()
  const buckets = bucketsOf(connections)
  const series = SERIES[mode]
  const runs = buckets.reduce((sum, bucket) => sum + bucket.runs, 0)
  const failed = buckets.reduce((sum, bucket) => sum + bucket.failed, 0)
  const rows = buckets.reduce((sum, bucket) => sum + bucket.volume, 0)
  const landed = runs === 0 ? 1 : (runs - failed) / runs
  const ticks = buckets
    .filter((_, index) => index % 4 === 3)
    .map((bucket) => bucket.label)
  const xLabel = (label: string) =>
    label === buckets[buckets.length - 1].label ? "现在" : label
  // The scale Recharts works out for its axis, so the first paint agrees with it.
  const yTicks = getNiceTickValues(
    [
      0,
      Math.max(
        1,
        ...buckets.map((bucket) =>
          series.reduce((sum, key) => sum + bucket[key], 0)
        )
      ),
    ],
    Y_TICK_COUNT,
    false
  )

  return (
    <Frame dense spacing="default" className={cn("min-w-0", className)}>
      <SectionHeader
        title="同步活动"
        description={
          mode === "runs"
            ? `过去 24 小时运行 ${formatCompact(runs)} 次，成功率 ${(landed * 100).toFixed(1)}%`
            : `过去 24 小时同步 ${formatCompact(rows)} 行，按来源统计`
        }
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <HourLegend
            items={series.map((key) => ({
              key,
              label: ACTIVITY_CONFIG[key].label,
              tone: LEGEND_TONE[key],
            }))}
          />
          <ToggleGroup
            multiple={false}
            value={[mode]}
            onValueChange={(value: string[]) => {
              const next = MODES.find((item) => item.value === value[0])
              if (next) setMode(next.value)
            }}
            variant="outline"
            size="sm"
            spacing={0}
            aria-label="显示的活动"
          >
            {MODES.map((item) => (
              <ToggleGroupItem
                key={item.value}
                value={item.value}
                className="text-muted-foreground data-pressed:text-foreground"
              >
                {item.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
      </SectionHeader>
      {/* Beside a taller Needs Attention, the spare height goes above the chart. */}
      <FramePanel
        className={cn("flex flex-col justify-end", CHART_REVEAL)}
        {...reveal}
      >
        {connections.length === 0 ? (
          <Empty className="py-6">
            <EmptyHeader>
              <EmptyTitle>暂无运行记录</EmptyTitle>
              <EmptyDescription>
                此环境中尚未连接任何数据源。
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="relative">
            <FirstPaintColumns
              // The chart's top margin, and its x axis under the plot.
              className="pt-1 pb-[26px]"
              data={buckets}
              stack={series}
              config={ACTIVITY_CONFIG}
              yTicks={yTicks}
              xTicks={ticks}
              formatY={formatCompact}
              formatX={xLabel}
            />
            <ChartContainer
              config={ACTIVITY_CONFIG}
              className={cn(HOUR_CHART, "aspect-auto h-56 w-full min-w-0")}
              initialDimension={{ width: 720, height: 224 }}
            >
              <HourColumns stack={series}>
                <BarChart
                  data={buckets}
                  accessibilityLayer
                  barCategoryGap="20%"
                  margin={{ top: 4, right: 0, bottom: 0, left: 0 }}
                >
                  <HourHatches />
                  <XAxis
                    dataKey="label"
                    ticks={ticks}
                    tickFormatter={xLabel}
                    tickLine={false}
                    axisLine={false}
                    tickMargin={8}
                    height={26}
                  />
                  <YAxis
                    allowDecimals={false}
                    tickCount={Y_TICK_COUNT}
                    tickFormatter={(value: number) => formatCompact(value)}
                    tickLine={false}
                    axisLine={false}
                    tickMargin={4}
                    width="auto"
                  />
                  <ChartTooltip
                    cursor={false}
                    position={CARD_ORIGIN}
                    isAnimationActive={false}
                    content={<ActivityCard buckets={buckets} mode={mode} />}
                  />
                  {series.map((key, index) => (
                    <Bar
                      key={`${mode}-${key}`}
                      dataKey={key}
                      stackId={mode}
                      fill={`var(--color-${key})`}
                      maxBarSize={28}
                      isAnimationActive={false}
                      // The first series lays the full-height track behind each column.
                      background={index === 0 ? HOUR_TRACK : undefined}
                      shape={HOUR_SHAPES[key]}
                    />
                  ))}
                </BarChart>
              </HourColumns>
            </ChartContainer>
          </div>
        )}
      </FramePanel>
    </Frame>
  )
}

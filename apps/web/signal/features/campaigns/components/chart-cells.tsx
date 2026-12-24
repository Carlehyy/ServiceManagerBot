import { memo, useMemo } from "react"
import { cn } from "cn"
import { Area, AreaChart, ReferenceDot, XAxis, YAxis } from "recharts"

import { ChartContainer, type ChartConfig } from "../../../components/ui/chart"
import { CHART_REVEAL, useChartReveal } from "../../../lib/chart-reveal"

import {
  changeOf,
  dailyConversionsOf,
  formatPercent,
  formatRoas,
  formatWholePercent,
  roasOf,
} from "./campaign-metrics"
import { type Campaign } from "./data"
import { MiniBar, ShareBar } from "./value-faces"

/** Applied once on the grid root; the in-cell sparkline reads it. */
export const CHART_TOKENS = "[--color-conversions:var(--color-blue-500)]"

const TREND_CONFIG = {
  conversions: { label: "转化次数" },
} satisfies ChartConfig

/** Bar, then its value on the cell's end padding, under an end-aligned title.
 *  The value box fits the widest label, so every row's bar starts on one x. */
const FIGURE_BAR = "flex min-w-0 items-center justify-end gap-2"
const FIGURE =
  "text-muted-foreground w-9 shrink-0 text-end text-xs tabular-nums"

/** 30 daily points; the end dot marks today, so a pause reads as a drop. */
export const TrendSparkline = memo(function TrendSparkline({
  campaign,
}: {
  campaign: Campaign
}) {
  const points = useMemo(
    () => dailyConversionsOf(campaign).map((value, day) => ({ day, value })),
    [campaign]
  )
  const last = points[points.length - 1]
  const change = changeOf(campaign.conversions, campaign.prevConversions)
  const label =
    change === null
      ? "过去 30 天的每日转化，本期上线"
      : `过去 30 天的每日转化， ${change >= 0 ? "上升" : "下降"} ${formatPercent(Math.abs(change))}`
  const reveal = useChartReveal()

  return (
    <div
      role="img"
      aria-label={label}
      className={cn("flex items-center", CHART_REVEAL)}
      {...reveal}
    >
      <ChartContainer
        config={TREND_CONFIG}
        aria-hidden="true"
        initialDimension={{ width: 96, height: 28 }}
        className="aspect-auto h-7 w-24 shrink-0"
      >
        <AreaChart
          data={points}
          accessibilityLayer={false}
          margin={{ top: 3, right: 3, bottom: 1, left: 1 }}
        >
          <XAxis
            dataKey="day"
            type="number"
            domain={["dataMin", "dataMax"]}
            hide
          />
          <YAxis domain={[0, "dataMax"]} hide />
          <Area
            dataKey="value"
            type="monotone"
            stroke="var(--color-conversions)"
            strokeWidth={1.5}
            fill="var(--color-conversions)"
            fillOpacity={0.12}
            dot={false}
            activeDot={false}
            isAnimationActive={false}
          />
          <ReferenceDot
            x={last.day}
            y={last.value}
            r={2}
            fill="var(--color-conversions)"
            stroke="none"
          />
        </AreaChart>
      </ChartContainer>
    </div>
  )
})

/** Values past the shared axis fill the bar; the label keeps the real value. */
const ROAS_AXIS_MAX = 12
/** The bar's fixed width (w-14), so the target tick lands on a whole pixel. */
const ROAS_BAR_PX = 56

/** Bullet on one axis for every row: the bar is ROAS, the tick its target. */
export const RoasBullet = memo(function RoasBullet({
  campaign,
}: {
  campaign: Campaign
}) {
  const roas = roasOf(campaign)
  const onTarget = roas >= campaign.targetRoas
  // The 2px tick centres on the target's whole pixel, clamped inside the bar.
  const tick = Math.min(
    Math.max(
      Math.round((campaign.targetRoas / ROAS_AXIS_MAX) * ROAS_BAR_PX) - 1,
      0
    ),
    ROAS_BAR_PX - 2
  )

  return (
    <div
      role="img"
      aria-label={`ROAS ${formatRoas(roas)}，目标为 ${formatRoas(campaign.targetRoas)}`}
      className={FIGURE_BAR}
    >
      <div className="relative flex h-3.5 w-14 shrink-0 items-center">
        <MiniBar
          value={(Math.min(roas, ROAS_AXIS_MAX) / ROAS_AXIS_MAX) * 100}
          tone={onTarget ? "accent" : "muted"}
          className="w-full"
        />
        <span
          aria-hidden="true"
          className="absolute inset-y-0 w-0.5 bg-foreground"
          style={{ insetInlineStart: tick }}
        />
      </div>
      <span className={FIGURE}>{formatRoas(roas)}</span>
    </div>
  )
})

/** Part of whole: new buyers in the accent, returning buyers as the remainder,
 *  the same share bar as the sheet's buyer mix. */
export const NewBuyersBar = memo(function NewBuyersBar({
  campaign,
}: {
  campaign: Campaign
}) {
  const share = campaign.newBuyerShare

  return (
    <div
      role="img"
      aria-label={`新买家占 ${formatWholePercent(share)}，回头客占 ${formatWholePercent(1 - share)}`}
      className={FIGURE_BAR}
    >
      <ShareBar
        aria-hidden="true"
        parts={[
          { key: "new", share, tone: "accent" },
          { key: "returning", share: 1 - share, tone: "track" },
        ]}
        className="w-14 shrink-0"
      />
      <span className={FIGURE}>{formatWholePercent(share)}</span>
    </div>
  )
})

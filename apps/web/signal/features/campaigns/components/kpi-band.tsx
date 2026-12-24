import { memo, type ReactNode } from "react"

import {
  formatCompactCurrency,
  formatCompactInteger,
  formatCurrency,
  formatInteger,
  formatPercent,
  formatRoas,
  formatWholePercent,
} from "./campaign-metrics"
import { type CampaignSummary } from "./campaign-query"
import { DeltaFace } from "./value-faces"

// Rolls up the rows in view, so it follows search and filters. Deltas compare
// only campaigns that also ran in the prior 30 days.
export const KpiBand = memo(function KpiBand({
  summary,
}: {
  summary: CampaignSummary
}) {
  const tiles: {
    key: string
    label: string
    value: string
    meta: ReactNode
  }[] = [
    {
      key: "spend",
      label: "花费",
      value: formatCompactCurrency(summary.spend),
      meta: `${formatWholePercent(summary.budget > 0 ? summary.spend / summary.budget : 0)} · 预算 ${formatCompactCurrency(summary.budget)}`,
    },
    {
      key: "impressions",
      label: "展示次数",
      value: formatCompactInteger(summary.impressions),
      meta: `${formatPercent(summary.impressions > 0 ? summary.clicks / summary.impressions : 0)} 点击率`,
    },
    {
      key: "conversions",
      label: "转化次数",
      value: formatCompactInteger(summary.conversions),
      meta: <DeltaFace change={summary.conversionsChange} />,
    },
    {
      key: "cpa",
      label: "综合 CPA",
      value: summary.cpa === null ? "无" : formatCurrency(summary.cpa),
      meta: <DeltaFace change={summary.cpaChange} lowerIsBetter />,
    },
    {
      key: "roas",
      label: "综合 ROAS",
      value: formatRoas(summary.roas),
      meta: `目标 ${formatRoas(summary.targetRoas)}`,
    },
    {
      key: "below",
      label: "低于目标",
      value: formatInteger(summary.belowTarget),
      meta: `共 ${formatInteger(summary.count)} 个广告活动`,
    },
  ]

  return (
    // Container queries break the band on the block's own width; gap-px over
    // the border colour draws the dividers in every wrap.
    <div className="@container/kpis border-b">
      <dl className="grid grid-cols-2 gap-px bg-border @xl/kpis:grid-cols-3 @5xl/kpis:grid-cols-6">
        {tiles.map((tile) => (
          <div
            key={tile.key}
            className="flex min-w-0 flex-col gap-1 bg-card px-(--frame-panel-header-px) py-3"
          >
            <dt className="text-xs text-muted-foreground">{tile.label}</dt>
            <dd className="text-xl font-semibold tracking-tight text-foreground tabular-nums">
              {tile.value}
            </dd>
            <dd className="flex min-w-0 items-center truncate text-xs text-muted-foreground tabular-nums">
              {tile.meta}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  )
})

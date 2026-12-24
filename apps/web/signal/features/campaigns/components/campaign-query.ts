import type { FilterQuery } from "../../../components/reui/filters/filters-types"
import { type SortingState } from "@tanstack/react-table"

import { matchesCampaignFilters } from "./campaign-filters"
import { changeOf, cpaOf, ctrOf, roasOf } from "./campaign-metrics"
import { OWNER_BY_ID, STATUS_ORDER, type Campaign } from "./data"

const SORT_ACCESSORS: Record<string, (campaign: Campaign) => string | number> =
  {
    campaign: (campaign) => campaign.name,
    status: (campaign) => STATUS_ORDER.indexOf(campaign.status),
    market: (campaign) => campaign.market,
    owner: (campaign) => OWNER_BY_ID.get(campaign.ownerId)?.name ?? "",
    spend: (campaign) => campaign.spend,
    conversions: (campaign) => campaign.conversions,
    // New campaigns have no prior period, so they sort below every decline.
    trend: (campaign) =>
      changeOf(campaign.conversions, campaign.prevConversions) ??
      Number.NEGATIVE_INFINITY,
    cpa: (campaign) => cpaOf(campaign) ?? Number.POSITIVE_INFINITY,
    roas: (campaign) => roasOf(campaign),
    newBuyers: (campaign) => campaign.newBuyerShare,
    ctr: (campaign) => ctrOf(campaign),
    impressions: (campaign) => campaign.impressions,
  }

function sortCampaigns(rows: Campaign[], sorting: SortingState) {
  const sort = sorting[0]
  const accessor = sort ? SORT_ACCESSORS[sort.id] : undefined
  if (!sort || !accessor) return rows

  return [...rows].sort((a, b) => {
    const left = accessor(a)
    const right = accessor(b)
    const result =
      typeof left === "number" && typeof right === "number"
        ? left === right
          ? 0
          : left < right
            ? -1
            : 1
        : String(left).localeCompare(String(right))
    return sort.desc ? -result : result
  })
}

export function getCampaignQueryResult({
  rows,
  filterQuery,
  searchQuery,
  sorting,
}: {
  rows: Campaign[]
  filterQuery: FilterQuery
  searchQuery: string
  sorting: SortingState
}) {
  // Every word must match somewhere, so "summit japan" finds Summit in Japan.
  const terms = searchQuery.toLowerCase().split(/\s+/).filter(Boolean)
  const matched = rows.filter(
    (campaign) =>
      terms.every((term) => campaign.searchText.includes(term)) &&
      matchesCampaignFilters(campaign, filterQuery)
  )
  return sortCampaigns(matched, sorting)
}

// ── KPI rollup ──

export interface CampaignSummary {
  count: number
  impressions: number
  clicks: number
  live: number
  spend: number
  budget: number
  conversions: number
  revenue: number
  belowTarget: number
  conversionsChange: number | null
  cpa: number | null
  cpaChange: number | null
  roas: number
  targetRoas: number
}

/** One pass over the visible rows; totals always derive from line items. */
export function summarize(rows: Campaign[]): CampaignSummary {
  let live = 0
  let spend = 0
  let budget = 0
  let impressions = 0
  let clicks = 0
  let conversions = 0
  let revenue = 0
  let belowTarget = 0
  let weightedTarget = 0
  let comparableConversions = 0
  let prevConversions = 0
  let comparableSpend = 0
  let prevSpend = 0

  for (const campaign of rows) {
    if (campaign.status === "Live") live += 1
    spend += campaign.spend
    budget += campaign.budget
    impressions += campaign.impressions
    clicks += campaign.clicks
    conversions += campaign.conversions
    revenue += campaign.revenue
    weightedTarget += campaign.targetRoas * campaign.spend
    if (campaign.spend > 0 && roasOf(campaign) < campaign.targetRoas) {
      belowTarget += 1
    }
    // Period-over-period compares only campaigns that ran in both periods.
    if (campaign.prevConversions > 0) {
      comparableConversions += campaign.conversions
      prevConversions += campaign.prevConversions
      comparableSpend += campaign.spend
      prevSpend += campaign.prevSpend
    }
  }

  const cpa = conversions > 0 ? spend / conversions : null
  const comparableCpa =
    comparableConversions > 0 ? comparableSpend / comparableConversions : null
  const prevCpa = prevConversions > 0 ? prevSpend / prevConversions : null

  return {
    count: rows.length,
    impressions,
    clicks,
    live,
    spend,
    budget,
    conversions,
    revenue,
    belowTarget,
    conversionsChange: changeOf(comparableConversions, prevConversions),
    cpa,
    cpaChange: changeOf(comparableCpa, prevCpa),
    roas: spend > 0 ? revenue / spend : 0,
    targetRoas: spend > 0 ? weightedTarget / spend : 0,
  }
}

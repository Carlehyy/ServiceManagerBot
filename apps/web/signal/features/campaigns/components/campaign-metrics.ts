import { createRandom, WINDOW_DAYS, WINDOW_END_MS, type Campaign } from "./data"

const DAY_MS = 86_400_000

export const cpaOf = (campaign: Campaign) =>
  campaign.conversions > 0 ? campaign.spend / campaign.conversions : null

export const prevCpaOf = (campaign: Campaign) =>
  campaign.prevConversions > 0
    ? campaign.prevSpend / campaign.prevConversions
    : null

export const roasOf = (campaign: Campaign) =>
  campaign.spend > 0 ? campaign.revenue / campaign.spend : 0

export const ctrOf = (campaign: Campaign) =>
  campaign.impressions > 0 ? campaign.clicks / campaign.impressions : 0

export const pacingOf = (campaign: Campaign) =>
  campaign.budget > 0 ? campaign.spend / campaign.budget : 0

/** Relative change; null when there is no prior period to compare. */
export function changeOf(current: number | null, previous: number | null) {
  if (current === null || previous === null || previous === 0) return null
  return (current - previous) / previous
}

// ── Formatters ──

const compactCurrency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 1,
})
const preciseCurrency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})
const wholeCurrency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
})
const integer = new Intl.NumberFormat("en-US")
const compactInteger = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
})
const percent = new Intl.NumberFormat("en-US", {
  style: "percent",
  maximumFractionDigits: 1,
})
const wholePercent = new Intl.NumberFormat("en-US", {
  style: "percent",
  maximumFractionDigits: 0,
})
const dayLabel = new Intl.DateTimeFormat("zh-CN", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
})

export const formatCompactCurrency = (value: number) =>
  compactCurrency.format(value)
export const formatCurrency = (value: number) => preciseCurrency.format(value)
export const formatWholeCurrency = (value: number) =>
  wholeCurrency.format(value)
export const formatInteger = (value: number) => integer.format(value)
export const formatCompactInteger = (value: number) =>
  compactInteger.format(value)
export const formatPercent = (value: number) => percent.format(value)
export const formatWholePercent = (value: number) => wholePercent.format(value)
export const formatRoas = (value: number) => `${value.toFixed(1)}x`
export const formatDay = (dayIndex: number) =>
  dayLabel.format(WINDOW_END_MS - (WINDOW_DAYS - 1 - dayIndex) * DAY_MS)

// ── Daily series ──

/**
 * Spreads `total` over the delivering days in proportion to `weights`, with
 * running rounding so whole units still add up to the period total.
 */
function distribute(weights: number[], total: number, step: number) {
  const sum = weights.reduce((acc, weight) => acc + weight, 0)
  if (sum === 0 || total === 0) return weights.map(() => 0)
  let running = 0
  let placed = 0
  return weights.map((weight) => {
    running += (weight / sum) * total
    const next = Math.round(running / step) * step
    const value = next - placed
    placed = next
    return value
  })
}

/** Day weights: launch ramp, period trend, a weekly rhythm and daily noise. */
function deliveryWeights(campaign: Campaign, salt: number, trend: number) {
  const random = createRandom(campaign.seed + salt)
  const phase = Math.floor(random() * 7)
  const middle = (campaign.activeFrom + campaign.activeTo) / 2

  return Array.from({ length: WINDOW_DAYS }, (_, day) => {
    if (day < campaign.activeFrom || day > campaign.activeTo) return 0
    const ramp = Math.min(1, (day - campaign.activeFrom + 1) / 5)
    const slope = 1 + (trend * (day - middle)) / WINDOW_DAYS
    const weekly = 1 + 0.14 * Math.sin(((day + phase) / 7) * Math.PI * 2)
    const noise = 0.72 + random() * 0.56
    return Math.max(0, ramp * slope * weekly * noise)
  })
}

export function dailyConversionsOf(campaign: Campaign) {
  const growth = changeOf(campaign.conversions, campaign.prevConversions) ?? 0
  const trend = Math.max(-0.9, Math.min(0.9, growth * 1.4))
  return distribute(
    deliveryWeights(campaign, 11, trend),
    campaign.conversions,
    1
  )
}

export function dailySpendOf(campaign: Campaign) {
  return distribute(deliveryWeights(campaign, 23, 0), campaign.spend, 1)
}

// Four whole weeks and the window's last two days; buckets sum to the totals.
const WEEK_BUCKETS: [number, number][] = [
  [0, 6],
  [7, 13],
  [14, 20],
  [21, 27],
  [28, 29],
]

const sumRange = (values: number[], from: number, to: number) =>
  values.slice(from, to + 1).reduce((total, value) => total + value, 0)

export function weeklyOf(campaign: Campaign) {
  const conversions = dailyConversionsOf(campaign)
  const spend = dailySpendOf(campaign)
  return WEEK_BUCKETS.map(([from, to]) => {
    const weekConversions = sumRange(conversions, from, to)
    const weekSpend = sumRange(spend, from, to)
    return {
      key: from,
      label: `${formatDay(from)} 至 ${formatDay(to)}`,
      spend: weekSpend,
      conversions: weekConversions,
      cpa: weekConversions > 0 ? weekSpend / weekConversions : null,
    }
  })
}

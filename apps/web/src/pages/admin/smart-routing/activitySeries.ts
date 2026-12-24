import type { ActivityCounts, ItemOverview } from './smartRoutingApi'

export const periods = {
  week: { label: '近 7 天', slots: 28, hours: 6 },
  twoDays: { label: '近 48 小时', slots: 24, hours: 2 },
  day: { label: '近 24 小时', slots: 24, hours: 1 },
}
export type Period = keyof typeof periods
export const series = [
  { key: 'completed', label: '已完成', color: 'teal' },
  { key: 'following', label: '跟进中', color: 'violet' },
  { key: 'decision', label: '待决策', color: 'amber' },
  { key: 'blocked', label: '受阻', color: 'rose' },
  { key: 'closed', label: '已关闭', color: 'slate' },
] as const

function emptyCounts() {
  return { completed: 0, following: 0, decision: 0, blocked: 0, closed: 0, total: 0 }
}

function add(to: ReturnType<typeof emptyCounts>, counts: ActivityCounts) {
  for (const { key } of series) {
    to[key] += counts[key]
    to.total += counts[key]
  }
}

export function activity(overview: Pick<ItemOverview, 'hours' | 'asOf'>, period: Period) {
  const { slots, hours } = periods[period]
  const width = hours * 3_600_000
  const buckets = Array.from({ length: slots }, (_, index) => ({
    start: overview.asOf - (slots - index) * width, end: overview.asOf - (slots - index - 1) * width, ...emptyCounts(),
  }))
  const totals = emptyCounts()
  for (const row of overview.hours) {
    const bucket = buckets[slots - 1 - Math.floor(row.age / hours)]
    if (!bucket) continue
    add(bucket, row)
    add(totals, row)
  }
  return { buckets, totals, peak: Math.max(1, ...buckets.map(row => row.total)) }
}

export function percentage(value: number, total: number) {
  if (!total) return '—'
  const n = value * 100 / total
  return n > 0 && n < 1 ? '<1%' : n < 100 && n > 99 ? '>99%' : Math.round(n) + '%'
}

export function itemCounts(overview: ItemOverview) {
  return { ...overview.counts, all: overview.all, following: overview.following }
}

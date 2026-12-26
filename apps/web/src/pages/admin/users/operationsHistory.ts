export type HistoryKind = 'hosts' | 'channels'
export type HistoryPeriod = 7 | 30 | 90
export type HistoryMetric = 'uptime' | 'volume' | 'success' | 'avgSeconds'
export type Resource = { id: string; name: string }
type HostCounts = { samples: number; online: number }
type MessageCounts = { accepted: number; sent: number; failed: number; busy: number; rejected: number; duplicates: number; elapsedMs: number }
type HistoryRow = { id: string; date: string } & (HostCounts | MessageCounts)
export type HistoryData = { today: string; days: HistoryRow[] }

function validDate(value: string) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().startsWith(value)
}

export function validHistory(kind: HistoryKind, data: HistoryData) {
  const valid = (n: number) => Number.isSafeInteger(n) && n >= 0
  return data && validDate(data.today) && Array.isArray(data.days) && data.days.every(day => {
    if (!day || typeof day.id !== 'string' || !validDate(day.date)) return false
    if (kind === 'hosts') return 'samples' in day && valid(day.samples) && valid(day.online)
      && day.samples > 0 && day.samples <= 1440 && day.online <= day.samples
    return 'accepted' in day && [day.accepted, day.sent, day.failed, day.busy, day.rejected, day.duplicates, day.elapsedMs].every(valid)
      && day.sent + day.failed <= day.accepted
  })
}

function counts() {
  return { samples: 0, online: 0, accepted: 0, sent: 0, failed: 0, busy: 0, rejected: 0, duplicates: 0, elapsedMs: 0, observed: false }
}

type Counts = ReturnType<typeof counts>
function add(target: Counts, day: HistoryRow) {
  target.observed = true
  if ('samples' in day) {
    target.samples += day.samples
    target.online += day.online
  } else {
    target.accepted += day.accepted
    target.sent += day.sent
    target.failed += day.failed
    target.busy += day.busy
    target.rejected += day.rejected
    target.duplicates += day.duplicates
    target.elapsedMs += day.elapsedMs
  }
}

function metrics(c: Counts) {
  const ended = c.sent + c.failed
  return {
    ...c, ended, pending: c.accepted - ended,
    uptime: c.samples ? 100 * c.online / c.samples : null,
    volume: c.observed ? c.accepted : null,
    success: ended ? 100 * c.sent / ended : null,
    avgSeconds: ended ? c.elapsedMs / ended / 1000 : null,
  }
}

// 总计按原始样本数和任务数加权，日期由服务端给定，浏览器时区不参与分桶。
export function historySummary(data: HistoryData, period: HistoryPeriod, resources: Resource[], selected?: string) {
  const end = Date.parse(data.today)
  const days = new Map(Array.from({ length: period }, (_, i) => {
    const date = new Date(end - (period - 1 - i) * 86_400_000).toISOString().slice(0, 10)
    return [date, counts()] as const
  }))
  const total = counts()
  const byResource = new Map(resources.map(item => [item.id, counts()]))
  for (const row of data.days) {
    const day = days.get(row.date)
    const resource = byResource.get(row.id)
    if (!day || !resource || (selected && selected !== row.id)) continue
    add(day, row)
    add(total, row)
    add(resource, row)
  }
  const series = Array.from(days, ([date, c]) => ({ date, label: date.slice(5).replace('-', '/'), ...metrics(c) }))
  const most = resources.map(resource => {
    const c = byResource.get(resource.id)!
    return { ...resource, offline: c.samples - c.online, failed: c.failed }
  }).sort((a, b) => b.offline - a.offline || b.failed - a.failed)[0]
  return { series, totals: metrics(total), observed: series.filter(d => d.observed).length, most }
}

export function metricValue(key: HistoryMetric, value: number | null) {
  if (value === null) return '—'
  if (key === 'volume') return value.toLocaleString('zh-CN')
  if (key === 'avgSeconds') return value < 1 ? Math.round(value * 1000) + ' ms' : value.toFixed(1) + ' 秒'
  if (value > 99.95 && value < 100) return '>99.9%'
  if (value > 0 && value < 0.05) return '<0.1%'
  return value.toFixed(1) + '%'
}

// 一次按资源分组，列表内的七天窗口独立于下钻图表的周期和当前选择。
export function resourceWeeks(data: HistoryData, resources: Resource[]) {
  const groups = new Map(resources.map(r => [r.id, [] as HistoryRow[]]))
  for (const day of data.days) groups.get(day.id)?.push(day)
  return new Map(resources.map(r => [r.id, historySummary({ today: data.today, days: groups.get(r.id)! }, 7, [r])]))
}

// 避免将今天未结束的一天与完整日期比较。当前选择的每个资源都必须逐日有记录。
export function previousPeriods(data: HistoryData, period: HistoryPeriod, resources: Resource[], selected: string) {
  if (period === 90) return
  const ids = new Set(resources.filter(r => !selected || selected === r.id).map(r => r.id))
  if (!ids.size) return
  const end = Date.parse(data.today)
  const seen = new Map<string, Set<number>>()
  const current = counts()
  const previous = counts()
  for (const row of data.days) {
    if (!ids.has(row.id)) continue
    const age = (end - Date.parse(row.date)) / 86_400_000
    if (age < 1 || age > 2 * period) continue
    const days = seen.get(row.id) ?? new Set<number>()
    if (days.has(age)) return
    days.add(age)
    seen.set(row.id, days)
    add(age <= period ? current : previous, row)
  }
  if (seen.size !== ids.size || [...seen.values()].some(days => days.size !== 2 * period)) return
  return { current: metrics(current), previous: metrics(previous) }
}

export function periodChange(pair: NonNullable<ReturnType<typeof previousPeriods>>, key: HistoryMetric) {
  const next = pair.current[key]
  const prior = pair.previous[key]
  if (next === null || prior === null) return
  const diff = next - prior
  if (diff === 0) return '持平'
  const amount = Math.abs(diff)
  const value = key === 'volume' ? amount.toLocaleString('zh-CN') + ' 条'
    : key === 'avgSeconds' ? amount < 0.001 ? '不足 1 ms' : metricValue(key, amount)
    : (amount < 0.1 ? '不足 0.1' : amount.toFixed(1)) + ' 个百分点'
  return (diff > 0 ? '增加 ' : '减少 ') + value
}

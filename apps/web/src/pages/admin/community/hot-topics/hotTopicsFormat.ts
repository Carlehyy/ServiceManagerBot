import { ApiError } from '@/lib/api'
import type { HotTopicItem, HotTopicsResult } from './hotTopicsApi'

const pad = (value: number) => String(value).padStart(2, '0')

export function formatHotTopicScore(score: number | null): string {
  return score !== null && Number.isFinite(score) ? String(score) : '—'
}

export interface HotTopicDayEntry {
  item: HotTopicItem
  /** 有效时间原文；两项时间都无效时为空字符串。 */
  time: string
  /** 本地 HH:mm；日期未知时为占位符。 */
  clock: string
}

export interface HotTopicDayGroup {
  /** 本地 YYYY-MM-DD；日期未知时为空字符串。 */
  day: string
  /** 当年为「12月17日」，跨年补年份；日期未知时为「日期未知」。 */
  label: string
  entries: HotTopicDayEntry[]
}

/** 取第一个非空且能解析的时间，返回原文和本地 Date；两个字段都无效时返回 null。 */
function resolveHotTopicTime(item: Pick<HotTopicItem, 'discoveredAt' | 'publishedAt'>): { time: string; date: Date | null } {
  for (const candidate of [item.discoveredAt, item.publishedAt]) {
    if (!candidate || !candidate.trim()) continue
    const date = new Date(candidate)
    if (!Number.isNaN(date.getTime())) return { time: candidate, date }
  }
  return { time: '', date: null }
}

function hotTopicDayLabel(date: Date, now: Date): string {
  const monthDay = `${date.getMonth() + 1}月${date.getDate()}日`
  return date.getFullYear() === now.getFullYear()
    ? monthDay
    : `${String(date.getFullYear()).padStart(4, '0')}年${monthDay}`
}

/** 按本地日期分组，日期从新到旧；组内保留上游顺序，未知日期排在末尾。 */
export function groupHotTopicsByDay(items: HotTopicItem[], now = new Date()): HotTopicDayGroup[] {
  const groups = new Map<string, HotTopicDayGroup>()
  for (const item of items) {
    const { time, date } = resolveHotTopicTime(item)
    const day = date
      ? `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
      : ''
    let group = groups.get(day)
    if (!group) {
      group = { day, label: date ? hotTopicDayLabel(date, now) : '日期未知', entries: [] }
      groups.set(day, group)
    }
    group.entries.push({
      item,
      time,
      clock: date ? `${pad(date.getHours())}:${pad(date.getMinutes())}` : '—',
    })
  }
  return [...groups.values()].sort((left, right) => {
    if (!left.day) return right.day ? 1 : 0
    if (!right.day) return -1
    return right.day.localeCompare(left.day)
  })
}

export interface HotTopicBadge {
  key: string
  label: string
}

/** 精选在前、分类在后；未精选或分类为空时不生成对应徽章。 */
export function hotTopicBadges(item: Pick<HotTopicItem, 'selected' | 'category'>): HotTopicBadge[] {
  const badges: HotTopicBadge[] = []
  if (item.selected) badges.push({ key: 'selected', label: '精选' })
  const category = item.category?.trim()
  if (category) badges.push({ key: `category:${category}`, label: category })
  return badges
}

/** 页脚说明按行返回，估算总数不展示条数，缓存数据说明另起一行。 */
export function hotTopicsPageNotes(result: Pick<HotTopicsResult, 'page' | 'pageCount' | 'total' | 'totalExact' | 'stale'>): string[] {
  const page = Math.max(1, Math.floor(result.page) || 1)
  const pageCount = Math.max(1, Math.floor(result.pageCount) || 1)
  const total = Math.max(0, Math.floor(result.total) || 0)
  const notes = [result.totalExact
    ? `第 ${page} / ${pageCount} 页，共 ${total} 条`
    : `第 ${page} 页，更早的内容翻页时加载`]
  if (result.stale) notes.push('显示的是上次取到的数据')
  return notes
}

/** 接口自带的说明写清了「发生了什么、接下来做什么」，原样显示；浏览器抛出的网络异常是英文原文，换成固定回退。 */
export function hotTopicsErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.message.trim()) return error.message
  return '热点话题暂时取不到，请稍后重试'
}

/** 读屏播报文案：加载与到达都说清页码；错误交给 Alert 播报，这里保持安静避免重复。 */
export function hotTopicsAnnouncement(state: {
  list: Pick<HotTopicsResult, 'page' | 'items' | 'stale'> | null
  loading: boolean
  error: string | null
  page: number
}): string {
  const { list, loading, error, page } = state
  if (loading) return list ? `正在加载热点话题第 ${page} 页` : '正在加载热点话题'
  if (error || !list) return ''
  if (list.items.length === 0) return list.page > 1 ? `第 ${list.page} 页暂无内容` : '暂无热点话题'
  return `热点话题已加载第 ${list.page} 页，本页 ${list.items.length} 条${list.stale ? '，显示的是上次取到的数据' : ''}`
}

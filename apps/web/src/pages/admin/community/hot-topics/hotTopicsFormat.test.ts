import { describe, expect, it } from 'vitest'
import { ApiError } from '@/lib/api'
import { DEFAULT_HOT_TOPICS_PAGE_SIZE, HOT_TOPICS_PAGE_SIZES, type HotTopicItem } from './hotTopicsApi'
import {
  formatHotTopicScore,
  groupHotTopicsByDay,
  hotTopicBadges,
  hotTopicsAnnouncement,
  hotTopicsErrorMessage,
  hotTopicsPageNotes,
} from './hotTopicsFormat'

/** 月份按 1 起算，便于和界面文案对齐；返回本地时区下的 ISO 原文。 */
const localTime = (year: number, month: number, day: number, hour = 0, minute = 0) =>
  new Date(year, month - 1, day, hour, minute).toISOString()

const hotTopicItem = (overrides: Partial<HotTopicItem> = {}): HotTopicItem => ({
  id: 'topic-1',
  url: 'https://example.com/topic-1',
  originalUrl: null,
  sourceName: '示例来源',
  publishedAt: null,
  discoveredAt: null,
  score: null,
  title: '示例话题',
  summary: null,
  selected: false,
  category: null,
  attribution: null,
  ...overrides,
})

describe('热点话题纯展示逻辑', () => {
  it('评分保留有效零值，空值使用占位符', () => {
    expect(formatHotTopicScore(0)).toBe('0')
    expect(formatHotTopicScore(92.5)).toBe('92.5')
    expect(formatHotTopicScore(null)).toBe('—')
    expect(formatHotTopicScore(Number.NaN)).toBe('—')
  })

  it('精选徽章在分类前，未精选或分类为空时不生成对应徽章', () => {
    expect(hotTopicBadges({ selected: true, category: ' 产品动态 ' }).map(badge => badge.label)).toEqual(['精选', '产品动态'])
    expect(hotTopicBadges({ selected: false, category: '服务管理' }).map(badge => badge.label)).toEqual(['服务管理'])
    expect(hotTopicBadges({ selected: true, category: ' ' }).map(badge => badge.label)).toEqual(['精选'])
    expect(hotTopicBadges({ selected: false, category: null })).toEqual([])
  })

  it('总数准确时展示页数与准确条数', () => {
    expect(hotTopicsPageNotes({ page: 1, pageCount: 100, total: 2000, totalExact: true, stale: false })).toEqual([
      '第 1 / 100 页，共 2000 条',
    ])
    expect(hotTopicsPageNotes({ page: 0, pageCount: 0, total: 0, totalExact: true, stale: false })).toEqual(['第 1 / 1 页，共 0 条'])
  })

  it('总数为估算值时只展示当前页，不展示估计条数', () => {
    expect(hotTopicsPageNotes({ page: 2, pageCount: 100, total: 2000, totalExact: false, stale: false })).toEqual([
      '第 2 页，更早的内容翻页时加载',
    ])
  })

  it('缓存数据说明另起一行', () => {
    expect(hotTopicsPageNotes({ page: 1, pageCount: 100, total: 2000, totalExact: true, stale: true })).toEqual([
      '第 1 / 100 页，共 2000 条',
      '显示的是上次取到的数据',
    ])
  })

  it('读屏播报按状态说清页码：加载、到达、空态与缓存数据；错误交给 Alert 不重复播报', () => {
    const loaded = { page: 2, items: new Array(20).fill(null), stale: false }
    expect(hotTopicsAnnouncement({ list: null, loading: true, error: null, page: 1 })).toBe('正在加载热点话题')
    expect(hotTopicsAnnouncement({ list: null, loading: false, error: '热点话题暂时取不到，请稍后重试', page: 1 })).toBe('')
    expect(hotTopicsAnnouncement({ list: loaded, loading: false, error: '热点话题暂时取不到，请稍后重试', page: 2 })).toBe('')
    expect(hotTopicsAnnouncement({ list: loaded, loading: true, error: '热点话题暂时取不到，请稍后重试', page: 3 })).toBe('正在加载热点话题第 3 页')
    expect(hotTopicsAnnouncement({ list: { page: 1, items: [], stale: false }, loading: false, error: null, page: 1 })).toBe('暂无热点话题')
    expect(hotTopicsAnnouncement({ list: { page: 2, items: [], stale: false }, loading: false, error: null, page: 2 })).toBe('第 2 页暂无内容')
    expect(hotTopicsAnnouncement({ list: loaded, loading: true, error: null, page: 3 })).toBe('正在加载热点话题第 3 页')
    expect(hotTopicsAnnouncement({ list: loaded, loading: false, error: null, page: 2 })).toBe('热点话题已加载第 2 页，本页 20 条')
    expect(hotTopicsAnnouncement({ list: { ...loaded, stale: true }, loading: false, error: null, page: 2 })).toBe('热点话题已加载第 2 页，本页 20 条，显示的是上次取到的数据')
  })

  it('每页条数只提供 10、20、40，默认 20', () => {
    expect(HOT_TOPICS_PAGE_SIZES).toEqual([10, 20, 40])
    expect(DEFAULT_HOT_TOPICS_PAGE_SIZE).toBe(20)
  })

  it('错误优先采用接口文案，网络异常等浏览器英文报错换成固定回退', () => {
    expect(hotTopicsErrorMessage(new ApiError('热点话题暂时取不到，请稍后重试', 503, 'hot_topics_unavailable'))).toBe('热点话题暂时取不到，请稍后重试')
    expect(hotTopicsErrorMessage(new ApiError('分页参数无效', 400, 'invalid_pagination'))).toBe('分页参数无效')
    expect(hotTopicsErrorMessage(new TypeError('Failed to fetch'))).toBe('热点话题暂时取不到，请稍后重试')
    expect(hotTopicsErrorMessage(new ApiError(' ', 503))).toBe('热点话题暂时取不到，请稍后重试')
    expect(hotTopicsErrorMessage(undefined)).toBe('热点话题暂时取不到，请稍后重试')
  })
})

describe('热点话题按天分组', () => {
  it('按本地日期合组并从新到旧排列，组内保持上游顺序', () => {
    const morning = hotTopicItem({ id: 'morning', discoveredAt: localTime(2026, 12, 17, 9, 5) })
    const previous = hotTopicItem({ id: 'previous', discoveredAt: localTime(2026, 12, 16, 23, 59) })
    const midnight = hotTopicItem({ id: 'midnight', discoveredAt: localTime(2026, 12, 17, 0, 0) })
    const groups = groupHotTopicsByDay([morning, previous, midnight], new Date(2026, 11, 17, 12, 0))

    expect(groups.map(group => group.day)).toEqual(['2026-12-17', '2026-12-16'])
    expect(groups.map(group => group.label)).toEqual(['12月17日', '12月16日'])
    expect(groups[0].entries.map(entry => entry.item.id)).toEqual(['morning', 'midnight'])
    expect(groups[0].entries[0]).toMatchObject({ time: morning.discoveredAt, clock: '09:05' })
    expect(groups[0].entries[0].item).toBe(morning)
    expect(groups[0].entries[1].clock).toBe('00:00')
    expect(groups[1].entries[0].clock).toBe('23:59')
  })

  it('本地午夜按当天分组，不因 UTC 偏移落到前一天', () => {
    const item = hotTopicItem({ id: 'midnight', discoveredAt: localTime(2026, 12, 17, 0, 0) })
    const [group] = groupHotTopicsByDay([item], new Date(2026, 11, 17, 23, 59))

    expect(group.day).toBe('2026-12-17')
    expect(group.entries[0]).toMatchObject({ time: item.discoveredAt, clock: '00:00' })
  })

  it('跨年的时间补全年份，月日不补零', () => {
    const crossYear = hotTopicItem({ discoveredAt: localTime(2025, 12, 17, 9, 5) })
    const crossYearGroups = groupHotTopicsByDay([crossYear], new Date(2026, 0, 1, 0, 0))
    expect(crossYearGroups[0]).toMatchObject({ day: '2025-12-17', label: '2025年12月17日' })
    expect(crossYearGroups[0].entries[0].clock).toBe('09:05')

    const sameYear = hotTopicItem({ discoveredAt: localTime(2026, 1, 5, 7, 3) })
    const sameYearGroups = groupHotTopicsByDay([sameYear], new Date(2026, 11, 31, 23, 59))
    expect(sameYearGroups[0]).toMatchObject({ day: '2026-01-05', label: '1月5日' })
    expect(sameYearGroups[0].entries[0].clock).toBe('07:03')
  })

  it('有效收录时间优先，空或无效时回退发布时间', () => {
    const published = localTime(2026, 12, 16, 8, 0)
    const discovered = localTime(2026, 12, 17, 9, 5)
    const [fromDiscovered] = groupHotTopicsByDay(
      [hotTopicItem({ discoveredAt: discovered, publishedAt: published })],
      new Date(2026, 11, 17),
    )
    expect(fromDiscovered.day).toBe('2026-12-17')
    expect(fromDiscovered.entries[0]).toMatchObject({ time: discovered, clock: '09:05' })

    const [fromFallback] = groupHotTopicsByDay([hotTopicItem({ discoveredAt: null, publishedAt: published })], new Date(2026, 11, 17))
    expect(fromFallback.entries[0]).toMatchObject({ time: published, clock: '08:00' })

    for (const discoveredAt of ['', '   ', '无法解析']) {
      const [group] = groupHotTopicsByDay([hotTopicItem({ discoveredAt, publishedAt: published })], new Date(2026, 11, 17))
      expect(group.entries[0]).toMatchObject({ time: published, clock: '08:00' })
    }
  })

  it('两个时间都无效时归入「日期未知」并排在末尾，同为未知的合为一组', () => {
    const unknown = hotTopicItem({ id: 'unknown', discoveredAt: null, publishedAt: null })
    const broken = hotTopicItem({ id: 'broken', discoveredAt: '无法解析', publishedAt: '  ' })
    const known = hotTopicItem({ id: 'known', discoveredAt: localTime(2026, 12, 17, 9, 5) })
    const groups = groupHotTopicsByDay([unknown, known, broken], new Date(2026, 11, 17))

    expect(groups.map(group => group.label)).toEqual(['12月17日', '日期未知'])
    expect(groups[1].day).toBe('')
    expect(groups[1].entries.map(entry => entry.item.id)).toEqual(['unknown', 'broken'])
    expect(groups[1].entries[0]).toMatchObject({ time: '', clock: '—' })
    expect(groups[1].entries[1]).toMatchObject({ time: '', clock: '—' })
  })

  it('上游日期乱序时分组仍从新到旧，回退发布时间的条目按发布日归组', () => {
    const older = hotTopicItem({ id: 'older', discoveredAt: localTime(2026, 12, 10, 8, 0) })
    const newer = hotTopicItem({ id: 'newer', discoveredAt: localTime(2026, 12, 17, 9, 5) })
    const middle = hotTopicItem({ id: 'middle', discoveredAt: localTime(2026, 12, 16, 23, 59) })
    const fallback = hotTopicItem({ id: 'fallback', discoveredAt: null, publishedAt: localTime(2026, 12, 16, 8, 0) })
    const groups = groupHotTopicsByDay([older, newer, fallback, middle], new Date(2026, 11, 17))

    expect(groups.map(group => group.day)).toEqual(['2026-12-17', '2026-12-16', '2026-12-10'])
    expect(groups[1].entries.map(entry => entry.item.id)).toEqual(['fallback', 'middle'])
  })

  it('不改变传入数据，条目引用原对象', () => {
    const items = [hotTopicItem({ discoveredAt: localTime(2026, 12, 17, 9, 5) })]
    const snapshot = JSON.stringify(items)
    const groups = groupHotTopicsByDay(items)

    expect(JSON.stringify(items)).toBe(snapshot)
    expect(items).toHaveLength(1)
    expect(groups[0].entries[0].item).toBe(items[0])
  })

  it('空列表返回空数组', () => {
    expect(groupHotTopicsByDay([], new Date(2026, 11, 17))).toEqual([])
  })
})

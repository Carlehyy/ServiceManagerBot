import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { EventCalendar } from '@/components/reui/event-calendar/event-calendar'
import { DayItems } from './ProjectMonth'
import { monthLayout } from './monthLayout'

it('为月底密集的两周腾出空间，同时容纳整月、日期和更多入口', () => {
  const { limit, minimums } = monthLayout([0, 0, 0, 7, 30], 46, false)
  expect(limit).toBeGreaterThan(4)
  expect(minimums[4]).toBeGreaterThan(minimums[0])
  expect(minimums[4]).toBeGreaterThanOrEqual(2.25 + limit * 1.75)
  expect(minimums.reduce((a, b) => a + b)).toBeLessThanOrEqual(46)
})

it('六周全满时仍为每周留下一行任务和日期，窄格另留完整的更多入口', () => {
  const weeks = Array(6).fill(30)
  expect(monthLayout(weeks, 24, false).limit).toBe(1)
  const narrow = monthLayout(weeks, 33, true)
  expect(narrow.limit).toBe(1)
  expect(narrow.minimums).toEqual(Array(6).fill(5.5))
  expect(monthLayout(weeks, 0, true).minimums).toEqual(narrow.minimums)
})

it('筛选后没有溢出就收回更多入口的空间，空月等高', () => {
  expect(monthLayout([0, 0, 0, 0], 40, false).minimums).toEqual([4, 4, 4, 4])
  expect(monthLayout([1, 2, 1, 1], 18, true).minimums).toEqual([4, 5.75, 4, 4])
})

it('当天清单包含已展示的跨日项与隐藏项，不重复、不计入昨天截止和明天开始的任务', () => {
  const day = new Date(2026, 11, 29)
  const item = (title: string, start: number, end: number) => ({
    title,
    id: title,
    allDay: true,
    start: new Date(2026, 11, start),
    end: new Date(2026, 11, end),
  })
  const events = [
    item('昨天截止', 28, 29),
    item('跨周交付', 25, 31),
    ...Array.from({ length: 29 }, (_, i) => item('跟进事项-' + i, 29, 30)),
    item('明天开始', 30, 31),
  ]
  const html = renderToStaticMarkup(
    createElement(
      EventCalendar,
      { defaultDate: day, events, maxEventsPerCell: 8 },
      createElement(DayItems, { day, close: () => {}, open: () => {} }),
    ),
  )
  expect(html).toContain('共 30 项')
  expect(html.match(/<button /g)).toHaveLength(30)
  expect(html).toContain('跨周交付')
  expect(html).toContain('跟进事项-28')
  expect(html).not.toMatch(/昨天截止|明天开始/)
})

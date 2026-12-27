import { addDays } from 'date-fns'
import { getDayKey, type EventCalendarIndex } from '@/components/reui/event-calendar/event-calendar-lib'
import type { EventCalendarSegment } from '@/components/reui/event-calendar/event-calendar-types'
import { late, priorities, status, type Row } from './model'

const priorityOrder = Object.keys(priorities)
const stageOrder = { 进行中: 2, 待开始: 3, 受阻: 1, 已完成: 5 }

function rank(task: Row | undefined, today: string) {
  if (!task) return 4 // 项目目标日保留在未完成任务之后
  return late(task, today) ? 0 : stageOrder[status(task)]
}

function compare(a: Row | undefined, b: Row | undefined, today: string) {
  const stage = rank(a, today) - rank(b, today)
  if (stage || !a || !b) return stage
  return (
    Number(!!b.milestone) - Number(!!a.milestone) ||
    priorityOrder.indexOf(b.priority) - priorityOrder.indexOf(a.priority) ||
    a.due.localeCompare(b.due)
  )
}

type Segment = EventCalendarSegment<Row>

// ReUI 会按起始列和跨度重新排列周条带。月历用每日排序结果生成周条带，
// 顺位不变的连续日期合并。只改显示段，不修改源索引、任务时间或拖动范围。
export function monthIndex(source: EventCalendarIndex<Row>, today: string, timeZone: string): EventCalendarIndex<Row> {
  const byDay = new Map(source.byDay)
  const weekRows = source.weekRows.map((week) => {
    const bars: Segment[] = []
    let previous: Segment[] = []
    for (let col = 0; col < 7; col++) {
      const key = getDayKey(addDays(week.rowStart, col), timeZone)
      const bucket = source.byDay.get(key)
      if (!bucket) {
        previous = []
        continue
      }
      const ordered = [...bucket.allDay].sort((a, b) => compare(a.occurrence.event.data, b.occurrence.event.data, today))
      const current = ordered.map((segment, lane) => {
        const prior = previous[lane]
        const { occurrence } = segment
        if (prior && prior.occurrence.eventId === occurrence.eventId) {
          prior.colSpan = (prior.colSpan ?? 1) + 1
          prior.isEnd = segment.isEnd
          prior.continuesAfter = segment.continuesAfter
          return prior
        }
        const { event } = occurrence
        const bar = {
          ...segment,
          occurrence: {
            ...occurrence,
            // 同一周内换行时需要唯一的显示键。隐藏项计数也按此键与当天清单对应。
            key: col && !segment.isStart ? occurrence.key + '/' + key : occurrence.key,
            event: event.data?.progress === 100 ? { ...event, color: 'var(--muted-foreground)' } : event,
          },
          rowIndex: week.rowIndex,
          colStart: col,
          colSpan: 1,
          lane,
        }
        bars.push(bar)
        return bar
      })
      const allDay = ordered.map((segment, lane) => ({ ...segment, occurrence: current[lane].occurrence }))
      byDay.set(key, { ...bucket, allDay })
      previous = current
    }
    return { ...week, bars }
  })
  return { ...source, byDay, weekRows }
}

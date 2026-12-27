import { expect, it } from 'vitest'
import { buildEventIndex } from '@/components/reui/event-calendar/event-calendar-lib'
import { schedule, type Row } from './model'
import { monthIndex } from './monthOrder'

const member = { name: '成员', username: 'member' }
const project = { id: 'p', name: '测试', revision: 1, owned: true, owner: member, tasks: [] }
function task(id: string, patch: Partial<Row> = {}) {
  const row: Row = {
    id, title: id, project, revision: 1, assignee: member, mine: true, priority: 'normal',
    createdAt: 1, description: '', completedAt: null, progress: 0, start: '2026-12-21', due: '2026-12-28',
    ...patch,
  }
  return schedule(row, 'var(--primary)')
}

const today = '2026-12-27'
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
const range = { start: new Date(2026, 11, 21), end: new Date(2027, 0, 4) }
const options = { timeZone, weekStartsOn: 1 as const }

it('月历和当天清单同序，逾期优先，已完成的紧急里程碑仍在最后', () => {
  const events = [
    task('完成', { progress: 100, due: '2026-12-25', priority: 'urgent', milestone: true }),
    task('普通'), task('紧急', { priority: 'urgent' }), task('高', { priority: 'high' }),
    task('晚截止', { due: '2026-12-31', priority: 'high' }),
    task('低优先级里程碑', { milestone: true, priority: 'low' }),
    task('进行中', { progress: 10 }), task('已启动', { ongoing: true, priority: 'high' }),
    task('受阻', { blockedAt: 1, progress: 50 }),
    task('逾期', { due: '2026-12-25', start: '2026-12-25' }),
    task('逾期且受阻', { blockedAt: 2, due: '2026-12-26' }),
  ]
  const index = buildEventIndex<Row>([...events, { ...task('目标日'), data: undefined }], range, options)
  const original = index.byDay.get('2026-12-25')!.allDay.map(s => s.occurrence.key)
  const month = monthIndex(index, today, timeZone)
  const expected = ['逾期', '逾期且受阻', '受阻', '已启动', '进行中', '低优先级里程碑', '紧急', '高', '晚截止', '普通', '目标日', '完成']
  const day = month.byDay.get('2026-12-25')!.allDay
  expect(day.map(s => s.occurrence.eventId)).toEqual(expected)
  const bars = month.weekRows[0].bars.filter(b => b.colStart! <= 4 && b.colStart! + b.colSpan! > 4)
    .sort((a, b) => a.lane! - b.lane!)
  expect(bars.map(s => s.occurrence.key)).toEqual(day.map(s => s.occurrence.key))
  expect(bars.map(s => s.lane)).toEqual(expected.map((_, i) => i))
  expect(day.at(-1)!.occurrence.event.color).not.toBe(events[0].color)
  expect(index.byDay.get('2026-12-25')!.allDay.map(s => s.occurrence.key)).toEqual(original)
  expect(events[0].color).toBe('var(--primary)')
})

it('跨天任务在顺位改变处换行，保留实际起止日期、连续段和首尾拖动柄', () => {
  const long = task('跨周', { due: '2026-12-29' })
  const index = buildEventIndex([long, task('插入', { start: '2026-12-23', due: '2026-12-24' })], range, options)
  const month = monthIndex(index, today, timeZone)
  const bars = month.weekRows.flatMap(w => w.bars).filter(b => b.occurrence.eventId === '跨周')
  expect(bars.map(b => [b.lane, b.colSpan, b.isStart, b.isEnd])).toEqual([
    [0, 2, true, false], [1, 2, false, false], [0, 3, false, false], [0, 2, false, true],
  ])
  expect(new Set(bars.slice(0, 3).map(b => b.occurrence.key)).size).toBe(3)
  for (const bar of bars) {
    expect(bar.occurrence.start).toEqual(long.start)
    expect(bar.occurrence.end).toEqual(long.end)
  }
  expect(month.byDay.get('2026-12-24')!.allDay[1].occurrence.key).toBe(bars[1].occurrence.key)
  expect(month.byDay.get('2026-12-25')!.allDay[0].occurrence.key).toBe(bars[2].occurrence.key)
})

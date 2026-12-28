import { addDays, format, isSameDay, isSameMonth, isSameYear, parseISO, subMilliseconds } from 'date-fns'
import { dateKey, dueOrder, editable, late, projectDay, scheduleRows, type Project, type Row } from './model'

export function dueOn(rows: Row[], day: string) {
  return rows.filter((row) => row.progress < 100 && row.due === day).sort(dueOrder)
}

export function agenda(projects: Project[], today = projectDay()) {
  const active = projects.filter(editable)
  const rows = scheduleRows(active)
  const open = rows.filter((t) => t.progress < 100).sort(dueOrder)
  const anchor = parseISO(today)
  const days = Array.from({ length: 7 }, (_, index) => {
    const day = addDays(anchor, index)
    const date = dateKey(day)
    const rows = dueOn(open, date)
    const milestones = rows.filter((t) => t.milestone).length
    return {
      date,
      label: index ? format(day, 'M/d') : '今天',
      short: index && day.getDate() !== 1 ? format(day, 'd日') : index ? format(day, 'M/d') : '今天',
      rows,
      count: rows.length,
      ordinary: rows.length - milestones,
      milestones,
    }
  })
  const scheduled = days.filter((d) => d.count)
  const max = Math.max(...days.map((d) => d.count))
  const peak = scheduled.filter((d) => d.count === max)
  const needsHelp = (t: Row) => !!t.blockedAt || late(t, today)
  return {
    projects: active,
    rows,
    busiest: scheduled.length > 1 && peak.length === 1 ? peak[0] : undefined,
    days,
    total: days.reduce((sum, d) => sum + d.count, 0),
    milestones: days.reduce((sum, d) => sum + d.milestones, 0),
    mine: open.filter((t) => t.mine),
    issues: open.filter((t) => t.project.owned && !t.mine && needsHelp(t)),
  }
}

export function calendarRows(projects: Project[], who: string) {
  const rows = scheduleRows(projects)
  // A parent milestone has a deadline, but its pre-split assignee no longer owns it.
  const people = new Map(
    rows.filter((t) => !t.group && t.assignee.username).map((t) => [t.assignee.username, t.assignee]),
  )
  const person = people.has(who) ? who : ''
  return { people, person, rows: person ? rows.filter((t) => !t.group && person === t.assignee.username) : rows }
}

export function rangeTitle({ start, end }: { start: Date; end: Date }) {
  const last = subMilliseconds(end, 1)
  if (end <= start || isSameDay(start, last)) return format(start, 'yyyy年M月d日')
  const pattern = isSameMonth(start, last) ? 'd日' : isSameYear(start, last) ? 'M月d日' : 'yyyy年M月d日'
  return format(start, 'yyyy年M月d日') + ' – ' + format(last, pattern)
}

export function scheduleHeading(
  view: string,
  { date, activeRange }: { date: Date; activeRange: { start: Date; end: Date } },
) {
  switch (view) {
    case 'year':
      return format(date, 'yyyy年')
    case 'quarter':
      return format(date, 'yyyy年第Q季度')
    case 'month':
      return format(date, 'yyyy年M月')
    case 'day':
      return format(date, 'yyyy年M月d日')
    default:
      return rangeTitle(activeRange)
  }
}

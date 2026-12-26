import { addDays, format, parseISO } from 'date-fns'
import { dateKey, dueOrder, editable, late, projectDay, taskRows, type Project, type Row } from './model'

export function dueOn(rows: Row[], day: string) {
  return rows.filter((row) => row.progress < 100 && row.due === day).sort(dueOrder)
}

export function agenda(projects: Project[], today = projectDay()) {
  const active = projects.filter(editable)
  const rows = taskRows(active)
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
    single: scheduled.length === 1 ? scheduled[0] : undefined,
    busiest: scheduled.length > 1 && peak.length === 1 ? peak[0] : undefined,
    days,
    total: days.reduce((sum, d) => sum + d.count, 0),
    milestones: days.reduce((sum, d) => sum + d.milestones, 0),
    mine: open.filter((t) => t.mine),
    issues: open.filter((t) => t.project.owned && !t.mine && needsHelp(t)),
  }
}

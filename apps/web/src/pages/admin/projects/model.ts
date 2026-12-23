import { addDays, format, parseISO } from 'date-fns'
import type { Project, ProjectTask } from '../../../../../smbot/src/admin/project-contract'

export type { Project, ProjectMember, ProjectTask, ProjectWorkspace, ProjectTaskInput } from '../../../../../smbot/src/admin/project-contract'
export const root = '/api/admin/projects'
export const priorities = { low: '低', normal: '普通', high: '高', urgent: '紧急' }
export const tabs = ['overview', 'mine', 'projects', 'calendar'] as const
export type Tab = typeof tabs[number]
export type Row = ProjectTask & { project: Project }
export type Editor =
  | { type: 'project'; project?: Project }
  | { type: 'task'; project?: Project; task?: Row; day?: string }
  | { type: 'detail'; task: Row }

export function taskRows(projects: Project[], mine = false): Row[] {
  return projects.flatMap(project => project.tasks.filter(task => !mine || task.mine).map(task => ({ ...task, project })))
}

export const dateKey = (date: Date | number) => format(date, 'yyyy-MM-dd')
export const status = (task: ProjectTask) => task.progress === 100 ? '已完成' : task.progress ? '进行中' : '待开始'
export const late = (task: ProjectTask, today: string) => task.progress < 100 && task.due < today

// The calendar and Gantt use exclusive ends. Dates entered by members include the due day.
export function schedule(row: Row, color: string) {
  return { id: row.id, title: row.title, start: parseISO(row.start), end: addDays(parseISO(row.due), 1),
    allDay: true, resourceId: row.id, progress: row.progress, color, data: row }
}

export type Period = 'week' | 'month' | 'year'
export function performance(rows: Row[], period: Period, now: Date) {
  const today = dateKey(now)
  const year = period === 'year'
  const count = year ? 12 : period === 'month' ? 30 : 7
  const points = Array.from({ length: count }, (_, i) => {
    const day = year ? new Date(now.getFullYear(), now.getMonth() + i - 11, 1) : addDays(now, i - count + 1)
    return { key: dateKey(day).slice(0, year ? 7 : 10), label: format(day, year ? 'M月' : 'M/d'),
      done: 0, added: 0, late: 0, active: 0, onTime: 0, rate: 0, due: 0, work: [0, 0, 0], byProject: new Map<string, number>() }
  })
  const index = new Map(points.map(p => [p.key, p]))
  const point = (date: string) => index.get(date.slice(0, year ? 7 : 10))
  const counts = new Map<Project, number>()
  for (const row of rows) {
    const added = point(dateKey(row.createdAt))
    if (added) {
      added.added++
      added.byProject.set(row.project.id, (added.byProject.get(row.project.id) ?? 0) + 1)
      counts.set(row.project, (counts.get(row.project) ?? 0) + 1)
    }
    const due = point(row.due)
    if (due && row.due <= today) due.due++
    if (late(row, today) && due) due.late++
    if (row.progress > 0 && row.progress < 100 && added) added.active++
    if (row.completedAt !== null) {
      const day = dateKey(row.completedAt)
      const completed = point(day)
      if (completed) {
        completed.done++
        if (day <= row.due) completed.onTime++
        completed.rate = Math.round(completed.onTime * 100 / completed.done)
      }
    }
  }
  const projects = [...counts.keys()].sort((a,b) => counts.get(b)! - counts.get(a)!)
  for (const row of rows) {
    const bucket = point(dateKey(row.createdAt))
    if (bucket) bucket.work[row.project === projects[0] ? 0 : row.project === projects[1] ? 1 : 2]++
  }
  const sum = (key: 'added' | 'done' | 'onTime' | 'due') => points.reduce((n, p) => n + p[key], 0)
  return { points, projects, done: sum('done'), added: sum('added'), onTime: sum('onTime'), due: sum('due'),
    active: rows.filter(t => t.progress > 0 && t.progress < 100).length, late: rows.filter(t => late(t, today)).length }
}

// The schedule controls return half-open, local-day intervals. Only the owner
// can send a task edit. A drop must never move a task onto another row.
export function scheduleChange(row: Row, change: { start: Date; end: Date; resourceId?: string; allDay: boolean }) {
  if (!row.project.owned || !row.assignee.username || !change.allDay ||
      (change.resourceId !== undefined && change.resourceId !== row.id) ||
      !(change.end > change.start)) return null
  const start = dateKey(change.start)
  const due = dateKey(addDays(change.end, -1))
  if (start > due || start < '1900-01-01' || due.length !== 10 || (start === row.start && due === row.due)) return null
  return { start, due, title: row.title, description: row.description, priority: row.priority,
    assignee: row.assignee.username, revision: row.revision }
}

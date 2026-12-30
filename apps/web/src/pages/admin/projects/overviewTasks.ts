import { addDays, format, parseISO } from 'date-fns'
import { dateKey, dueOrder, editable, late, projectDay, projectTasks, summarize, taskMatches, type Project, type Row } from './model'

export const overviewLabels = { today: '今日待办', late: '逾期任务', all: '项目总览', milestones: '关键里程碑' }
export type OverviewFilter = keyof typeof overviewLabels

export function overviewFilter(key: string): OverviewFilter {
  if (key === 'today' || key === 'late' || key === 'milestones') return key
  return 'all'
}

type Counts = { completed: number; open: number; overdue: number }
export type OverviewTask = {
  task: Row
  projectProgress: number | null
  nextMilestone?: Row
  children?: Counts
}

export function overviewTasks(projects: Project[], today: string) {
  const all = projects.flatMap((project) => {
    const tasks = projectTasks(project).filter((task) => !task.cancelled)
    const stats = project.summary ?? summarize(tasks, today)
    const milestone = tasks.find((task) => task.id === stats.nextMilestone)
    const nextMilestone = milestone && { ...milestone, project }
    const children = new Map<string, Counts & { due: string }>()
    for (const task of tasks) {
      if (!task.parent || task.group) continue
      const count = children.get(task.parent) ?? { completed: 0, open: 0, overdue: 0, due: '' }
      if (task.progress === 100) count.completed++
      else count.open++
      if (late(task, today)) count.overdue++
      if (task.due > count.due) count.due = task.due
      children.set(task.parent, count)
    }
    return tasks.map((task): OverviewTask => {
      const childCounts = task.group ? children.get(task.id) ?? { completed: 0, open: 0, overdue: 0, due: '' } : undefined
      const due = childCounts && !task.milestone ? childCounts.due : task.due
      return { task: { ...task, due, project }, projectProgress: stats.progress, nextMilestone, children: childCounts }
    })
  }).sort((a, b) => dueOrder(a.task, b.task))
  // Split parents remain visible in the table and milestone filter without doubling the workload.
  const workload = all.filter(({ task }) => !task.group)
  const current = workload.filter(({ task }) => editable(task.project))
  const milestones = all.filter(({ task }) => task.milestone)
  return {
    groups: {
      all,
      today: current.filter(({ task }) => taskMatches(task, '今天截止', today)),
      late: current.filter(({ task }) => late(task, today)),
      milestones,
    },
    tasks: workload.map(({ task }) => task),
    completedMilestones: milestones.filter(({ task }) => task.progress === 100).length,
  }
}

export function taskProgressSeries(rows: Row[], today: string) {
  const tasks = rows.map((task) => ({
    created: projectDay(new Date(task.createdAt)),
    // Older completed tasks may lack a timestamp. Count them in today's snapshot.
    completed: task.progress === 100 ? (task.completedAt ? projectDay(new Date(task.completedAt)) : today) : '',
    due: task.due,
    actionable: editable(task.project),
  }))
  const anchor = parseISO(today)
  return Array.from({ length: 7 }, (_, index) => {
    const date = addDays(anchor, index - 6)
    const day = dateKey(date)
    let total = 0
    let completed = 0
    let overdue = 0
    for (const task of tasks) {
      if (task.created > day) continue
      total++
      if (task.completed && task.completed <= day) completed++
      else if (task.actionable && task.due && task.due < day) overdue++
    }
    return { label: day === today ? '今天' : format(date, 'M/d'), total, completed, open: total - completed, overdue }
  })
}

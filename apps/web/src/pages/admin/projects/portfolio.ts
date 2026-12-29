import { conflicts } from './coordination'
import { dueOrder, editable, late, projectDay, summarize, scheduleRows, type Project, type Row } from './model'

export const labels = { all: '项目总数', active: '进行中', risk: '风险项目', late: '有逾期', follow: '需我介入' }
export type Filter = keyof typeof labels
export type Action = { task?: Row; project: Project; overdue: boolean; beyond: boolean; delay?: number; milestone?: string }

export function selection(filter: Filter) {
  return filter === 'all' ? '' : filter
}

function snapshot(project: Project, today: string) {
  const current = editable(project)
  const stats = summarize(project.tasks, today)
  const pastTarget = !!(current && project.target && project.target < today && !stats.ready)
  const issues: Action[] = []
  if (current) {
    const delays = conflicts(project)
    for (const task of scheduleRows([project]).sort(dueOrder)) {
      if (task.progress === 100) continue
      const overdue = late(task, today)
      const beyond = !!project.target && task.due > project.target
      const issue = delays.get(task.id)
      if (overdue || task.blockedAt || beyond || issue)
        issues.push({ task, project, overdue, beyond, delay: issue?.days, milestone: issue?.parent.title })
    }
    // A missed project target is still actionable even without dated tasks.
    if (pastTarget && !issues.some((i) => i.overdue || i.beyond)) issues.unshift({ project, overdue: true, beyond: false })
  }
  const overdue = pastTarget || issues.some((i) => i.overdue)
  const actions = issues.filter((i) => project.owned || (i.task?.mine && (i.overdue || i.task.blockedAt)))
  const rank = overdue ? 0 : issues.length ? 1 : current ? 2 : project.phase === 'paused' ? 3 : 4
  return { project, stats, actions, overdue, pastTarget, issues, rank }
}

export function scopeFromKey(key: string) {
  // Older overview and calendar links may still include the retired owner-only scope.
  const mode = key.startsWith('owned-') ? key.slice(6) : key
  const filter: Filter = Object.hasOwn(labels, mode) ? (mode as Filter) : 'all'
  return { filter, title: labels[filter] }
}

export function portfolio(projects: Project[], key = '', today = projectDay()) {
  const { filter } = scopeFromKey(key)
  const all = projects
    .map((p) => snapshot(p, today))
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        Number(!!b.actions.length) - Number(!!a.actions.length) ||
        (a.stats.nextDue || '9999').localeCompare(b.stats.nextDue || '9999'),
    )
  const groups = {
    all,
    active: all.filter((p) => p.project.phase === 'active' && !p.stats.ready),
    risk: all.filter((p) => p.issues.length),
    late: all.filter((p) => p.overdue),
    follow: all.filter((p) => p.actions.length),
  }
  return { filter, groups, items: groups[filter] }
}

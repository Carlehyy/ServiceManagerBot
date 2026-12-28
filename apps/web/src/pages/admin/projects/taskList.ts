import { editable, parentTitle, priorities, status, taskMatches, type Project, type Row } from './model'
import type { TaskView } from './TaskView'

export function creationProject(projects: Project[], selected: string) {
  const available = projects.filter((p) => p.owned && editable(p))
  if (selected) return available.find((p) => p.id === selected)
  return available.length === 1 ? available[0] : undefined
}

function field(row: Row, id: string) {
  switch (id) {
    case 'assignee':
      return row.assignee.name
    case 'project':
      return row.project.name
    case 'state':
      return status(row)
    case 'priority':
      return Object.keys(priorities).indexOf(row.priority)
    case 'progress':
      return row.progress
    case 'createdAt':
      return row.createdAt
    case 'due':
      return row.due
    default:
      return row.title
  }
}

export function taskOrder(a: Row, b: Row, sorting: TaskView['sorting']) {
  for (const { id, desc } of sorting) {
    const x = field(a, id),
      y = field(b, id)
    const diff = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'zh-CN')
    if (diff) return desc ? -diff : diff
  }
  return (
    (b.completedAt ?? 0) - (a.completedAt ?? 0) ||
    a.due.localeCompare(b.due) ||
    Number(!!b.blockedAt) - Number(!!a.blockedAt) ||
    Number(field(b, 'priority')) - Number(field(a, 'priority')) ||
    Number(!!b.milestone) - Number(!!a.milestone) ||
    a.title.localeCompare(b.title, 'zh-CN') ||
    a.id.localeCompare(b.id)
  )
}

// An overdue milestone can also be blocked. Its deadline alone determines the group.
export function taskList(rows: Row[], view: TaskView, query: string, projectId: string, today: string) {
  const scoped = scopeTasks(rows, view, query, projectId)
  const finished = scoped.filter((t) => t.progress === 100).length
  const groups: { label: string; rows: Row[] }[] = ['已逾期', '今天截止', '接下来', '待排期', '已完成'].map(
    (label) => ({
      label,
      rows: [],
    }),
  )
  for (const task of scoped) {
    if (!taskMatches(task, view.filter, today)) continue
    const index = task.progress === 100 ? 4 : !task.due ? 3 : task.due < today ? 0 : task.due === today ? 1 : 2
    groups[index].rows.push(task)
  }
  for (const group of groups) group.rows.sort((a, b) => taskOrder(a, b, view.sorting))
  return {
    open: scoped.length - finished,
    finished,
    groups: groups.filter((g) => g.rows.length),
    visible: groups.flatMap((g) => g.rows),
  }
}

export function scopeTasks(rows: Row[], view: TaskView, query: string, projectId: string) {
  const needle = query.trim().toLowerCase()
  return rows.filter(
    (t) =>
      (!projectId || t.project.id === projectId) &&
      (view.priority === 'all' || t.priority === view.priority) &&
      (!needle ||
        [
          t.title,
          parentTitle(t),
          t.project.name,
          t.group ? undefined : t.assignee.name,
          t.group ? undefined : t.assignee.username,
        ].some((v) => v?.toLowerCase().includes(needle))),
  )
}

import { scopeTasks, taskOrder } from './taskList'
import type { TaskView } from './TaskView'
import {
  editable,
  projectTasks,
  taskMatches,
  taskRows,
  scheduleRows,
  summarize,
  type Project,
  type ProjectWorkspace,
  type Row,
} from './model'

const key = (username: string) => 'projects.selection.v1.' + username

export function lastSelection({ me, projects }: ProjectWorkspace, storage?: Pick<Storage, 'getItem'>) {
  try {
    const id = (storage ?? localStorage).getItem(key(me.username))
    if (id && (id === 'all' || projects.some((p) => p.id === id))) return id
  } catch {
    // Bookmarks and navigation still work when browser storage is disabled.
  }
  return 'mine'
}

export function rememberSelection(username: string, selection: string) {
  try {
    localStorage.setItem(key(username), selection)
  } catch {
    // The hash remains the source of truth for this visit.
  }
}

export function directoryGroups(projects: Project[], search: string) {
  const needle = search.trim().toLowerCase()
  const owned: Project[] = [],
    shared: Project[] = [],
    ended: Project[] = []
  for (const p of projects) {
    if (!p.name.toLowerCase().includes(needle)) continue
    const list = p.phase === 'closed' || p.phase === 'terminated' ? ended : p.owned ? owned : shared
    list.push(p)
  }
  return [
    { label: '我创建的', items: owned },
    { label: '我参与的', items: shared },
    { label: '已结束项目', items: ended, archived: true },
  ].filter((group) => group.items.length)
}

export function pendingCount(project: Project) {
  const stats = project.summary ?? summarize(project.tasks)
  return editable(project) ? stats.total - stats.completed : 0
}

export type TaskNode = Row & {
  children?: TaskNode[]
  totals?: { completed: number; total: number }
}

// Keep parent totals and dates independent of filters, just like the Gantt view.
export function taskTree(projects: Project[], visible: Row[], filtered: boolean): TaskNode[] {
  const parents = new Map<string, TaskNode>()
  const roots: TaskNode[] = []
  for (const project of projects) {
    for (const t of projectTasks(project)) {
      if (!t.cancelled && t.group) {
        parents.set(t.id, {
          ...t,
          project,
          children: [],
          totals: { completed: 0, total: 0 },
          due: t.milestone ? t.due : '',
        })
      }
    }
    for (const t of project.tasks) {
      if (t.cancelled || t.group || !t.parent) continue
      const parent = parents.get(t.parent)
      if (!parent?.totals) continue
      parent.totals.total++
      if (t.progress === 100) parent.totals.completed++
      if (!parent.milestone && t.due > parent.due) parent.due = t.due
    }
  }
  const added = new Set<string>()
  for (const task of visible) {
    if (task.group) {
      const group = parents.get(task.id)
      if (group && !added.has(group.id)) roots.push(group)
      added.add(task.id)
      continue
    }
    const parent = task.parent ? parents.get(task.parent) : undefined
    if (!parent?.children) roots.push(task)
    else {
      if (!added.has(parent.id)) roots.push(parent)
      added.add(parent.id)
      parent.children.push(task)
    }
  }
  if (!filtered) {
    for (const parent of parents.values()) if (!added.has(parent.id)) roots.push(parent)
  }
  return roots
}

// A parent without children has no execution row to match its title.
export function tableRows(projects: Project[], view: TaskView, query: string, today: string, assignee = '') {
  const searching = !!query.trim()
  const rows = view.filter === '里程碑' ? scheduleRows(projects) : taskRows(projects)
  const filtered = !!assignee || searching || view.filter !== '全部' || view.priority !== 'all'
  if (filtered && (view.filter === '全部' || view.filter === '待办')) {
    const parents = new Set(rows.map((t) => t.parent))
    for (const project of projects) {
      for (const task of projectTasks(project)) {
        if (task.group && !task.cancelled && !parents.has(task.id)) rows.push({ ...task, project })
      }
    }
  }
  const visible = scopeTasks(rows, view, query, '').filter((t) =>
    (!assignee || (!t.group && t.assignee.username === assignee)) && taskMatches(t, view.filter, today))
  if (view.sorting.length) visible.sort((a, b) => taskOrder(a, b, view.sorting))
  const tree = taskTree(projects, visible, filtered)
  // New work first, but keep the entered order within a split task.
  if (!view.sorting.length) for (const root of tree) root.children?.reverse()
  return tree
}

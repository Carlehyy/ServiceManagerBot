import { createContext } from 'react'
import { type Row, projectTasks, scheduleTitle, summarize, taskRows, type Project, type ProjectTask } from './model'

// Filter rows, never the projects behind them. Unscheduled leaves have no bar
// but still count towards both their parent's and their project's completion.
export function timelineData(projects: Project[], visible?: Set<string>) {
  const rates = new Map<string, number | null>()
  const rows = taskRows(projects).filter((t) => !visible || visible.has(t.id))
  const parents = new Map<string, Row>()
  const scheduled = rows.filter(t => t.due)
  const index = new Map(rows.map((t) => [t.id, t]))
  const item = (t: ProjectTask) => ({ id: t.id, title: scheduleTitle(t) })
  const resources = projects
    .map((p) => {
      rates.set(p.id, (p.summary ?? summarize(p.tasks)).progress)
      const children = new Map<string, ProjectTask[]>()
      const tasks = projectTasks(p)
      for (const task of tasks) {
        if (!task.parent || task.cancelled || task.group) continue
        const list = children.get(task.parent) ?? []
        list.push(task)
        children.set(task.parent, list)
      }
      const roots: { id: string; title: string; children?: ReturnType<typeof item>[] }[] = []
      for (const task of tasks) {
        if (task.parent || task.cancelled) continue
        if (!task.group) {
          if (index.has(task.id)) roots.push(item(task))
          continue
        }
        const leaves = children.get(task.id) ?? []
        rates.set(task.id, leaves.length ? task.progress : null)
        const shown = leaves.filter((t) => index.has(t.id)).map(item)
        if (!visible || visible.has(task.id) || shown.length) {
          roots.push({ ...item(task), children: shown })
          const parent = { ...task, project: p }
          parents.set(task.id, parent)
          if (parent.milestone && parent.due) scheduled.push(parent)
        }
      }
      return { id: p.id, title: p.name, children: roots }
    })
    .filter((p) => !visible || p.children.length)
  return { rows, scheduled, index, parents, resources, rates }
}

// Use the whole workspace before applying task, assignee or project filters.
export const WorkspaceProjectIds = createContext<string[]>([])

export function colorSlots(ids: string[], capacity: number) {
  if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('Empty color palette')
  const available = new Set<number>()
  const slots = new Map<string, number>()
  for (const id of [...ids].sort()) {
    if (!available.size) for (let i = 0; i < capacity; i++) available.add(i)
    let slot = (parseInt(id.slice(0, 4), 16) || 0) % capacity
    while (!available.has(slot)) slot = (slot + 1) % capacity
    available.delete(slot)
    slots.set(id, slot)
  }
  return slots
}

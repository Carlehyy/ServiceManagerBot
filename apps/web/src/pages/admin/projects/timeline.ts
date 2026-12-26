import { createContext } from 'react'
import { summarize, taskRows, type Project, type ProjectTask } from './model'

// An unfinished project must never appear ready to close after rounding.
export function completionRate({ completed, total }: { completed: number; total: number }) {
  if (!total) return null
  return completed === total ? 100 : Math.min(99, Math.round((completed * 100) / total))
}

// Filter rows, never the projects behind them. Unscheduled leaves have no bar
// but still count towards both their parent's and their project's completion.
export function timelineData(projects: Project[], visible?: Set<string>) {
  const rates = new Map<string, number | null>()
  const rows = taskRows(projects).filter((t) => !visible || visible.has(t.id))
  const index = new Map(rows.map((t) => [t.id, t]))
  const item = (t: ProjectTask) => ({ id: t.id, title: (t.milestone ? '◆ ' : '') + t.title })
  const resources = projects
    .map((p) => {
      rates.set(p.id, completionRate(p.summary ?? summarize(p.tasks)))
      const children = new Map<string, ProjectTask[]>()
      for (const task of p.tasks) {
        if (!task.parent || task.cancelled || task.group) continue
        const list = children.get(task.parent) ?? []
        list.push(task)
        children.set(task.parent, list)
      }
      const roots: { id: string; title: string; children?: ReturnType<typeof item>[] }[] = []
      for (const task of p.tasks) {
        if (task.parent || task.cancelled) continue
        if (!task.group) {
          if (index.has(task.id)) roots.push(item(task))
          continue
        }
        const leaves = children.get(task.id) ?? []
        rates.set(task.id, completionRate(summarize(leaves)))
        const shown = leaves.filter((t) => index.has(t.id)).map(item)
        if (!visible || shown.length) roots.push({ ...item(task), children: shown })
      }
      return { id: p.id, title: p.name, children: roots }
    })
    .filter((p) => !visible || p.children.length)
  return { rows, index, resources, rates }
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

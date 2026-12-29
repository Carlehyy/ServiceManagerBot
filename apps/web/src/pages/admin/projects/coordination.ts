import { differenceInCalendarDays, parseISO } from 'date-fns'
import { editable, type Project, type ProjectTask, type ProjectEvent, type ProjectFile } from './model'

export function milestoneDelay(due: string, deadline?: string) {
  return deadline && due > deadline ? differenceInCalendarDays(parseISO(due), parseISO(deadline)) : 0
}

// A planned conflict is independent of today's date and of the project's target.
export function conflicts(project: Project, override?: { id: string; due: string; mark?: boolean }) {
  const result = new Map<string, { parent: ProjectTask; days: number }>()
  if (!editable(project)) return result
  const parents = new Map<string, ProjectTask>()
  for (const t of project.tasks) {
    if (t.cancelled || !t.group) continue
    const current = override?.id === t.id ? { ...t, due: override.due, milestone: override.mark ?? t.milestone } : t
    if (current.milestone) parents.set(t.id, current)
  }
  for (const t of project.tasks) {
    if (!t.parent || t.cancelled || t.progress === 100) continue
    const parent = parents.get(t.parent)
    const days = milestoneDelay(t.id === override?.id ? override.due : t.due, parent?.due)
    if (parent && days) result.set(t.id, { parent, days })
  }
  return result
}

export function dateWarning(project: Project, task: ProjectTask, due: string, mark = task.milestone) {
  if (!due || (!task.parent && !task.group)) return ''
  const issues = conflicts(project, { id: task.id, due, mark })
  const issue = issues.get(task.id)
  if (issue) return '比里程碑「' + issue.parent.title + '」晚 ' + issue.days + ' 天'
  const count = [...issues.values()].filter((v) => v.parent.id === task.id).length
  return count ? count + ' 项子任务晚于此里程碑' : ''
}

export function groupEvents(items: ProjectEvent[], audit: boolean) {
  const groups: { event: ProjectEvent; children: ProjectEvent[] }[] = []
  for (const event of items) {
    const last = groups.at(-1)
    const head = last?.event
    // The split transaction appends its summary after the children. History is newest first.
    if (!audit && last && head?.action === '添加子任务' && event.action === '创建子任务' &&
      head.id - last.children.length === event.id + 1 && head.actor === event.actor &&
      head.source === event.source && head.title === event.detail) {
      last.children.push(event)
    } else groups.push({ event, children: [] })
  }
  // A page may end halfway through a split. Keep all entries until the next page arrives.
  return groups.flatMap(({ event, children }) => {
    const ordered = [...children].reverse()
    if (ordered.length && ordered.map(child => child.title).join('、') !== event.detail)
      return [event, ...children].map(event => ({ event, children: [] as ProjectEvent[] }))
    return [{ event, children: ordered }]
  })
}

export function searchFiles(items: ProjectFile[], project: Project, query: string) {
  const term = query.trim().toLowerCase()
  const titles = new Map(project.tasks.map(t => [t.id, t.title]))
  return items.filter(f => !term || [f.name, titles.get(f.task), f.author].some(v => v?.toLowerCase().includes(term)))
    .sort((a, b) => Number(b.adopted) - Number(a.adopted) || b.at - a.at)
}

export type ProjectView = 'list' | 'history' | 'files' | 'timeline'

export function projectRoute(hash: string) {
  const [, selected = '', segment, task] = hash.split('/')
  const view = hash.startsWith('#projects/') && (segment === 'history' || segment === 'files' || segment === 'timeline')
    ? segment : 'list'
  return { selected, view, linkedTask: view === 'list' ? segment : task } as const
}

export function projectAddress(id: string, view: string) {
  return '#projects/' + id + (view === 'list' ? '' : '/' + view)
}

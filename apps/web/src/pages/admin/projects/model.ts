import { addDays, format, parseISO } from 'date-fns'
import { editable, projectDay, rollup, type Project, type ProjectTask, type ProjectMember } from '../../../../../smbot/src/admin/project-contract'

export type {
  Project,
  ProjectMember,
  ProjectTask,
  ProjectWorkspace,
  ProjectTaskInput,
} from '../../../../../smbot/src/admin/project-contract'
export const root = '/api/admin/projects'
export const priorities = { low: '低', normal: '普通', high: '高', urgent: '紧急' }
export const tabs = ['overview', 'mine', 'projects', 'calendar', 'members'] as const
export type Tab = (typeof tabs)[number]
export type Row = ProjectTask & { project: Project }
export type Editor =
  | { type: 'project'; project?: Project }
  | { type: 'task'; project?: Project; task?: Row; day?: string; milestone?: boolean; fromMessage?: string; suggested?: ProjectMember; fromCalendar?: boolean }
  | { type: 'detail'; task: Row; parentScroll?: number }

export function taskRows(projects: Project[], mine = false): Row[] {
  return projects.flatMap((project) =>
    project.tasks.filter((task) => !task.group && !task.cancelled && (!mine || task.mine)).map((task) => ({ ...task, project })),
  )
}

// API snapshots already carry the rollup. Locally composed views may only have raw tasks.
export function projectTasks(project: Project) {
  return project.summary ? project.tasks : rollup(project.tasks).rows
}

// Milestone parents have a deadline but never enter personal or workload counts.
export function scheduleRows(projects: Project[]): Row[] {
  return projects.flatMap((project) =>
    projectTasks(project).filter((t) => !t.cancelled && (!t.group || t.milestone)).map((t) => ({ ...t, project })),
  )
}

// Browser history can emit both popstate and hashchange for the same task.
// Resolve it from the latest authorized workspace even if the editor was reset.
export function detailTask(projects: Project[], editor: Editor | undefined, projectId: string, taskId?: string) {
  if (editor && editor.type !== 'detail') return
  if (editor) {
    projectId = editor.task.project.id
    taskId = editor.task.id
  }
  const project = projects.find(p => p.id === projectId)
  if (!project || !taskId) return
  const task = projectTasks(project).find(t => t.id === taskId && !t.cancelled)
  if (!task) return
  if (!task.group || task.milestone) return { ...task, project }
  // A split task can still store its pre-split deadline. Match the list for non-milestone parents.
  const due = project.tasks.reduce((last, child) =>
    child.parent === task.id && !child.cancelled && child.due > last ? child.due : last, '')
  return { ...task, project, due, originalDue: undefined }
}

export function taskMatches(row: Row, filter: string, today: string) {
  switch (filter) {
    case '全部':
      return true
    case '待办':
      return row.progress < 100
    case '今天截止':
      return row.progress < 100 && row.due === today
    case '待排期':
      return row.progress < 100 && !row.due
    case '里程碑':
      return row.progress < 100 && !!row.milestone
    case '已逾期':
      return late(row, today)
    default:
      return status(row) === filter
  }
}
export const taskDate = (row: ProjectTask) => row.due || (row.progress === 100 ? '未设截止日' : '待排期')
export const parentTitle = (row: Row) => (row.parent ? row.project.tasks.find((t) => t.id === row.parent)?.title : undefined)
export const dateKey = (date: Date | number) => format(date, 'yyyy-MM-dd')
export const status = (task: ProjectTask) =>
  task.progress === 100 ? '已完成' : task.blockedAt ? '受阻' : task.ongoing || task.progress ? '进行中' : '待开始'
export const late = (task: ProjectTask, today: string) => task.progress < 100 && !!task.due && task.due < today

export const scheduleTitle = (task: ProjectTask) => (task.milestone ? '里程碑 · ' : '') + task.title

// The calendar and Gantt use exclusive ends. Dates entered by members include the due day.
export function schedule(row: Row, color: string) {
  return {
    id: row.id,
    title: scheduleTitle(row),
    start: parseISO(row.start || row.due),
    end: addDays(parseISO(row.due), 1),
    allDay: true,
    resourceId: row.id,
    progress: row.progress,
    color,
    data: row,
  }
}

// The schedule controls return half-open, local-day intervals. Only the owner
// can send a task edit. A drop must never move a task onto another row.
export function scheduleChange(row: Row, change: { start: Date; end: Date; resourceId?: string; allDay: boolean }) {
  if (
    (row.group && (!row.milestone || change.end.getTime() !== addDays(change.start, 1).getTime())) ||
    !editable(row.project) ||
    !row.project.owned ||
    !row.assignee.username ||
    !change.allDay ||
    (change.resourceId !== undefined && change.resourceId !== row.id) ||
    !(change.end > change.start)
  )
    return null
  const start = dateKey(change.start)
  const due = dateKey(addDays(change.end, -1))
  if (start > due || start < '1900-01-01' || due.length !== 10 || (start === (row.start || row.due) && due === row.due))
    return null
  return {
    start: !row.start && start === due ? '' : start,
    due,
    title: row.title,
    description: row.description,
    priority: row.priority,
    assignee: row.assignee.username,
    revision: row.revision,
  }
}

export { editable, projectDay }
export { phaseNames, summarize } from '../../../../../smbot/src/admin/project-contract'
export type { ProjectEvent, ProjectFile } from '../../../../../smbot/src/admin/project-contract'
export const dueOrder = (a: Row, b: Row) =>
  Number(!a.due) - Number(!b.due) || a.due.localeCompare(b.due) || a.title.localeCompare(b.title)

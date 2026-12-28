import type { MemberAvatarRef } from "./profile-avatar-contract.js"

export interface ProjectMember {
  avatarRef?: MemberAvatarRef
  username: string
  name: string
}

export interface ProjectTaskInput {
  title: string
  description: string
  assignee: string
  start: string
  due: string
  priority: "low" | "normal" | "high" | "urgent"
}

export interface ProjectTask extends Omit<ProjectTaskInput, "assignee"> {
  id: string
  revision: number
  assignee: ProjectMember
  parent?: string | null
  group?: boolean
  milestone?: boolean
  originalDue?: string
  cancelled?: boolean
  ongoing?: boolean
  startedAt?: number | null
  blockedAt?: number | null
  reason?: string
  undoable?: boolean
  mine: boolean
  progress: number
  completedAt: number | null
  createdAt: number
}

export interface Project {
  eventInbox?: boolean
  id: string
  name: string
  owner: ProjectMember
  activity?: number
  phase?: ProjectPhase
  goal?: string
  target?: string
  criteria?: string
  summary?: ReturnType<typeof summarize>
  owned: boolean
  revision: number
  tasks: ProjectTask[]
}

export interface ProjectWorkspace {
  me: ProjectMember
  projects: Project[]
}

export type ProjectPhase = "planning" | "active" | "completed" | "paused" | "closed" | "terminated"
export interface ProjectEvent {
  id: number
  task: string | null
  title: string
  actor: string
  avatarRef?: MemberAvatarRef
  source: string
  action: string
  attachments?: string[]
  detail: string
  at: number
}
export interface ProjectFile {
  id: string
  task: string
  scope: string
  version: number
  name: string
  bytes: number
  author: string
  at: number
  adopted: boolean
  event: number | null
  url: string
}
export const phaseNames = { planning: "筹备中", active: "进行中", completed: "已完成", paused: "已暂停", closed: "已结项", terminated: "已终止" }
const dayFormat = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" })
export function projectDay(time = new Date()) {
  return dayFormat.format(time)
}
export function editable(p: Project) {
  return !p.phase || p.phase === "planning" || p.phase === "active" || p.phase === "completed"
}
// Only execution tasks store progress. Derive both levels from the same snapshot,
// retaining fractional parent averages until the final percentage is displayed.
function percentage(value: number, done: boolean) {
  return done ? 100 : Math.min(99, Math.round(value))
}

export function rollup(tasks: ProjectTask[], today = projectDay()) {
  const leaves = tasks.filter((t) => !t.group && !t.cancelled)
  const children = new Map<string, ProjectTask[]>()
  for (const t of leaves) {
    if (!t.parent) continue
    const list = children.get(t.parent) ?? []
    list.push(t)
    children.set(t.parent, list)
  }
  let sum = 0
  let rootTotal = 0
  let rootCompleted = 0
  const rows = tasks.map((t) => {
    if (t.cancelled || t.parent) return t
    rootTotal++
    if (!t.group) {
      sum += t.progress
      if (t.progress === 100) rootCompleted++
      return t
    }
    const list = children.get(t.id) ?? []
    const done = list.length > 0 && list.every((child) => child.progress === 100)
    const average = list.length ? list.reduce((n, child) => n + child.progress, 0) / list.length : 0
    sum += average
    if (done) rootCompleted++
    return {
      ...t,
      mine: false,
      progress: percentage(average, done),
      ongoing: list.some((child) => child.ongoing || child.progress > 0),
      completedAt: done ? list.reduce((at, child) => Math.max(at, child.completedAt ?? 0), 0) || null : null,
    }
  })
  const ready = rootTotal > 0 && rootCompleted === rootTotal
  const open = leaves.filter((t) => t.progress < 100)
  const marked = rows.filter((t) => t.milestone && !t.cancelled)
  const scheduled = rows.filter((t) => !t.cancelled && (!t.group || t.milestone) && t.progress < 100 && t.due)
    .sort((a, b) => a.due.localeCompare(b.due))
  const summary = {
    total: leaves.length,
    completed: leaves.length - open.length,
    rootTotal,
    rootCompleted,
    progress: rootTotal ? percentage(sum / rootTotal, ready) : null,
    overdue: scheduled.filter((t) => t.due < today).length,
    blocked: open.filter((t) => t.blockedAt).length,
    mineOpen: open.filter((t) => t.mine).length,
    nextDue: scheduled[0]?.due || null,
    nextMilestone: scheduled.find((t) => t.milestone)?.id || null,
    milestones: marked.length,
    achieved: marked.filter((t) => t.progress === 100).length,
    ready,
  }
  return { rows, summary }
}

export function summarize(tasks: ProjectTask[], today = projectDay()) {
  return rollup(tasks, today).summary
}

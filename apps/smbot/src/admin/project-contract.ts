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

export type ProjectPhase = "planning" | "active" | "paused" | "closed" | "terminated"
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
export const phaseNames = { planning: "筹备中", active: "进行中", paused: "已暂停", closed: "已结项", terminated: "已终止" }
const dayFormat = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" })
export function projectDay(time = new Date()) {
  return dayFormat.format(time)
}
export function editable(p: Project) {
  return !p.phase || p.phase === "planning" || p.phase === "active"
}
export function summarize(tasks: ProjectTask[], today = projectDay()) {
  const leaves = tasks.filter((t) => !t.group && !t.cancelled)
  const open = leaves.filter((t) => t.progress < 100)
  const scheduled = open.filter((t) => t.due).sort((a, b) => a.due.localeCompare(b.due))
  const marked = leaves.filter((t) => t.milestone)
  return {
    total: leaves.length,
    completed: leaves.length - open.length,
    overdue: scheduled.filter((t) => t.due < today).length,
    blocked: open.filter((t) => t.blockedAt).length,
    mineOpen: open.filter((t) => t.mine).length,
    nextDue: scheduled[0]?.due || null,
    nextMilestone: scheduled.find((t) => t.milestone)?.id || null,
    milestones: marked.length,
    achieved: marked.filter((t) => t.progress === 100).length,
    ready: leaves.length > 0 && !open.length,
  }
}

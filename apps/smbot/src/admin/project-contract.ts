export interface ProjectMember {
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
  mine: boolean
  progress: number
  completedAt: number | null
  createdAt: number
}

export interface Project {
  id: string
  name: string
  owner: ProjectMember
  owned: boolean
  revision: number
  tasks: ProjectTask[]
}

export interface ProjectWorkspace {
  me: ProjectMember
  projects: Project[]
}

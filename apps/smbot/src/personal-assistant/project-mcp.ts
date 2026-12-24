import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { ProjectError, projectName, taskInput, type Projects } from "../admin/projects.js"
import type { Project, ProjectWorkspace } from "../admin/project-contract.js"
import { estimate } from "./context.js"

const id = z.uuid()
const revision = z.int().positive()
const query = z.string().trim().min(1).max(80)
const page = { offset: z.int().min(0).optional(), limit: z.int().min(1).max(30).optional() }
const progress = z.int().min(0).max(100)
const projectFields = { projectId: id, revision }
const taskFields = { taskId: id, revision }
const changes = taskInput.partial().extend(taskFields)
const inputs = {
  list_projects: z.strictObject({ q: query.optional(), owned: z.boolean().optional(), ...page }),
  get_project: z.strictObject({ projectId: id }),
  list_tasks: z.strictObject({
    projectId: id.optional(), q: query.optional(), mine: z.boolean().optional(), assignee: query.optional(),
    status: z.enum(["open", "not_started", "in_progress", "completed", "overdue"]).optional(),
    dueFrom: z.iso.date().optional(), dueTo: z.iso.date().optional(), priority: taskInput.shape.priority.optional(), ...page,
  }),
  get_task: z.strictObject({ taskId: id }),
  search_project_members: z.strictObject({ q: query }),
  create_project: z.strictObject({ name: projectName }),
  update_project: z.strictObject({ ...projectFields, name: projectName }),
  create_task: taskInput.extend({
    projectId: id, projectRevision: revision, assignee: taskInput.shape.assignee.optional(),
    priority: taskInput.shape.priority.optional(), description: taskInput.shape.description.optional(),
  }),
  update_task: changes,
  update_task_progress: z.strictObject({ ...taskFields, progress }),
}
type Name = keyof typeof inputs
const descriptions: Record<Name, string> = {
  list_projects: "列出当前成员可见项目、本人身份、项目版本、进度与逾期统计。可按名称 q、是否自己创建 owned 筛选。",
  get_project: "查询项目的负责人、进度、任务数与排期摘要。任务明细请用 list_tasks。",
  list_tasks: "按截止日期升序列出任务与版本。mine=true 查本人，open 指未完成，overdue 指已逾期未完成。dueFrom 和 dueTo 包含当天。q 搜索标题与说明。",
  get_task: "查询可见任务详情、说明、负责人、进度、日期和版本。",
  search_project_members: "按姓名或账号搜索可分派的普通成员，不含本人。重名需向用户澄清，不猜测账号。",
  create_project: "创建本人管理的新项目。先查重名，仅在用户明确要求创建时使用。",
  update_project: "重命名本人创建的项目。用 list_projects 返回的 projectId 和 revision。",
  create_task: "在本人创建的项目中新增任务。projectRevision 用项目 revision，assignee 为账号，默认本人。优先级默认 normal。日期为 YYYY-MM-DD。",
  update_task: "按任务 revision 局部修改本人项目的任务，可改标题、说明、起止日期、优先级或负责人账号。只传要改的字段。",
  update_task_progress: "仅更新本人负责的任务进度，使用任务 revision。100 表示完成，低于 100 会重新打开。",
}
const reads = new Set<Name>(["list_projects", "get_project", "list_tasks", "get_task", "search_project_members"])
const names = Object.keys(inputs) as Name[]
export const projectToolTokens = estimate(JSON.stringify(names.map(name => ({
  name, description: descriptions[name], parameters: z.toJSONSchema(inputs[name], { target: "draft-7", io: "input" }),
}))))

export const projectToday = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date())

function findProject(space: ProjectWorkspace, projectId: string) {
  const project = space.projects.find(p => p.id === projectId)
  if (!project) throw new ProjectError(404, "项目或任务不存在，或无权访问")
  return project
}

function findTask(space: ProjectWorkspace, taskId: string) {
  for (const project of space.projects) {
    const task = project.tasks.find(t => t.id === taskId)
    if (task) return { project, task }
  }
  throw new ProjectError(404, "项目或任务不存在，或无权访问")
}

function summary({ id, tasks, ...project }: Project, today: string) {
  const completed = tasks.filter(t => t.progress === 100).length
  const open = tasks.filter(t => t.progress < 100)
  return {
    ...project, projectId: id, total: tasks.length, completed, overdue: open.filter(t => t.due < today).length,
    mineOpen: open.filter(t => t.mine).length, nextDue: open.map(t => t.due).sort()[0] ?? null,
    averageProgress: tasks.length ? Math.round(tasks.reduce((n, t) => n + t.progress, 0) / tasks.length) : null,
  }
}

function paginate<T>(items: T[], { offset = 0, limit = 15 }: { offset?: number; limit?: number }) {
  const next = offset + limit
  return { total: items.length, items: items.slice(offset, next), nextOffset: next < items.length ? next : null }
}

function readProject(store: Projects, name: Name, args: unknown) {
  if (name === "search_project_members") return store.search(args)
  const space = store.workspace(), today = projectToday()
  if (name === "list_projects") {
    const filter = inputs.list_projects.parse(args)
    const matches = space.projects.filter(p => (!filter.q || p.name.toLowerCase().includes(filter.q.toLowerCase())) &&
      (filter.owned === undefined || p.owned === filter.owned))
    return { me: space.me, today, ...paginate(matches.map(p => summary(p, today)), filter) }
  }
  if (name === "get_project") return summary(findProject(space, inputs.get_project.parse(args).projectId), today)
  if (name === "get_task") {
    const { project, task } = findTask(space, inputs.get_task.parse(args).taskId)
    const { id, ...fields } = task
    return { projectId: project.id, project: project.name, owned: project.owned, taskId: id, ...fields }
  }
  const f = inputs.list_tasks.parse(args)
  if (f.dueFrom && f.dueTo && f.dueFrom > f.dueTo) throw new ProjectError(400, "请检查截止日期范围")
  const projects = f.projectId ? [findProject(space, f.projectId)] : space.projects
  const rows = projects.flatMap(p => p.tasks.filter(t =>
    (f.mine === undefined || t.mine === f.mine) && (!f.assignee || t.assignee.username === f.assignee) &&
    (!f.q || (t.title + " " + t.description).toLowerCase().includes(f.q.toLowerCase())) &&
    (!f.priority || t.priority === f.priority) && (!f.dueFrom || t.due >= f.dueFrom) && (!f.dueTo || t.due <= f.dueTo) &&
    (!f.status || { open: t.progress < 100, overdue: t.progress < 100 && t.due < today, completed: t.progress === 100,
      not_started: t.progress === 0, in_progress: t.progress > 0 && t.progress < 100 }[f.status])
  ).map(({ id, title, assignee, mine, start, due, progress, priority, revision }) => ({
    projectId: p.id, project: p.name, owned: p.owned, taskId: id, title, assignee, mine, start, due, progress, priority, revision,
  }))).sort((a, b) => a.due.localeCompare(b.due) || a.taskId.localeCompare(b.taskId))
  return { today, ...paginate(rows, f) }
}

export const assignment = z.strictObject({
  projectId: id, projectRevision: revision, task: taskInput,
  taskId: id.optional(), taskRevision: revision.optional(), recipientId: revision, recipientName: z.string(),
})
type Assignment = z.infer<typeof assignment>
export type ProjectResult = { text: string; pending?: Assignment; changed?: boolean }

export function saveAssignment(store: Projects, plan: Assignment, confirmed: boolean): ProjectResult {
  const { projectId, projectRevision, taskId, taskRevision, task, recipientId, recipientName } = plan
  const p = findProject(store.workspace(), projectId)
  const recipient = store.recipient(task.assignee)
  if (!p.owned || p.revision !== projectRevision || recipient.id !== recipientId || recipient.name !== recipientName)
    throw new ProjectError(409, "项目或成员已变化，请重新查询")
  const priority = { low: "低", normal: "普通", high: "高", urgent: "紧急" }[task.priority]
  const detail = `「${p.name}」的任务「${task.title}」，负责人 ${recipientName}（${task.assignee}），${task.start} 至 ${task.due}`
  const newMember = task.assignee !== p.owner.username && !p.tasks.some(t => t.assignee.username === task.assignee)
  if (!confirmed && newMember) {
    return { pending: plan, text: `准备${taskId ? "修改" : "创建"}${detail}，优先级${priority}。${task.description ? "\n说明：" + task.description : ""}\n分派后，该成员将能查看项目中的全部任务。确认前不会写入。在此对话发送新消息会取消本次分派。` }
  }
  const expected = { projectId, projectRevision, recipientId, allowNewMember: confirmed }
  if (taskId) store.saveTask("PUT", taskId, { ...task, revision: taskRevision }, expected)
  else store.saveTask("POST", projectId, task, expected)
  return { changed: true, text: `已${taskId ? "修改" : "创建"}${detail}，优先级${priority}。` }
}

function modify(store: Projects, name: Name, args: unknown): ProjectResult {
  if (name === "create_project") {
    const input = inputs.create_project.parse(args)
    store.create(input)
    return { changed: true, text: `已创建项目「${input.name}」。` }
  }
  const space = store.workspace()
  if (name === "update_project") {
    const { projectId, ...input } = inputs.update_project.parse(args)
    const project = findProject(space, projectId)
    store.edit(projectId, input)
    return { changed: true, text: `已将项目「${project.name}」改名为「${input.name}」。` }
  }
  if (name === "update_task_progress") {
    const { taskId, ...input } = inputs.update_task_progress.parse(args)
    const { project, task } = findTask(space, taskId)
    store.progress(taskId, input)
    return { changed: true, text: `「${project.name}」的任务「${task.title}」进度已更新为 ${input.progress}%。` }
  }
  let plan: Omit<Assignment, "recipientId" | "recipientName">
  if (name === "create_task") {
    const { projectId, projectRevision, ...fields } = inputs.create_task.parse(args)
    plan = { projectId, projectRevision, task: { assignee: space.me.username, description: "", priority: "normal", ...fields } }
  } else {
    const { taskId, revision, ...patch } = inputs.update_task.parse(args)
    const { project, task } = findTask(space, taskId)
    if (task.revision !== revision) throw new ProjectError(409, "任务已变化，请重新查询")
    if (!Object.keys(patch).length) throw new ProjectError(400, "请指定修改字段")
    const { title, description, start, due, priority, assignee } = task
    plan = { projectId: project.id, projectRevision: project.revision, taskId, taskRevision: revision,
      task: { title, description, start, due, priority, assignee: assignee.username, ...patch } }
  }
  if (!findProject(space, plan.projectId).owned) throw new ProjectError(403, "只有项目创建人可以管理任务")
  if (plan.task.start < "1900-01-01" || plan.task.start > plan.task.due) throw new ProjectError(400, "请检查任务起止日期")
  const recipient = store.recipient(plan.task.assignee)
  return saveAssignment(store, { ...plan, recipientId: recipient.id, recipientName: recipient.name }, false)
}

export function projectFailure(error: unknown) {
  return error instanceof ProjectError ? error.message : "项目操作未完成，请到项目管理核对结果"
}

// The transports and callbacks live only for this authenticated turn. No user-supplied
// server, URL, credential, owner ID or confirmation flag crosses the tool boundary.
export async function connectProjects(store: Projects, check: () => void, reserve: () => void, signal: AbortSignal) {
  const server = new McpServer({ name: "smbot-projects", version: "1.0.0" })
  const client = new Client({ name: "super-assistant", version: "1.0.0" })
  const [clientPort, serverPort] = InMemoryTransport.createLinkedPair()
  const close = () => Promise.allSettled([client.close(), server.close()])
  let result: ProjectResult | undefined
  for (const name of names) {
    const readOnlyHint = reads.has(name)
    server.registerTool(name, {
      description: descriptions[name], inputSchema: inputs[name], annotations: { readOnlyHint, destructiveHint: false, openWorldHint: false },
    }, async (args: unknown) => {
      try {
        check()
        if (result) throw new ProjectError(409, "本轮操作已结束")
        if (!readOnlyHint) {
          reserve()
          result = modify(store, name, args)
          return { content: [{ type: "text" as const, text: result.text }] }
        }
        const data = readProject(store, name, args)
        return { content: [{ type: "text" as const, text: JSON.stringify(data) }] }
      } catch (error) {
        const text = projectFailure(error)
        if (!readOnlyHint && !result) result = { text }
        return { isError: true, content: [{ type: "text" as const, text }] }
      }
    })
  }
  try {
    await server.connect(serverPort)
    await client.connect(clientPort)
    const { tools } = await client.listTools()
    return {
      close, result: () => result,
      tools: tools.map(({ name, description, inputSchema, annotations }) => ({
        name, label: name, description: description!, parameters: inputSchema,
        async execute(_call: string, args: unknown) {
          check()
          if (result) throw Error("project_turn_ended")
          const response = await client.callTool({ name, arguments: args as Record<string, unknown> }, undefined, { signal })
          check()
          const content = response.content as { type: string; text?: string }[]
          const text = content[0]?.text
          if (!text || (response.isError && !result)) throw Error("project_tool_failed")
          return { content: [{ type: "text" as const, text }], details: {}, terminate: !annotations?.readOnlyHint }
        },
      })),
    }
  } catch (e) { await close(); throw e }
}

export type ProjectConnection = Awaited<ReturnType<typeof connectProjects>>

import { createHash, randomUUID } from "node:crypto"
import type { Provider, Tool, Plan, Step } from "./registry.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { ProjectError, projectName, taskInput, taskPlan, type Projects } from "../admin/projects.js"
import { editable, projectDay, summarize, type Project, type ProjectWorkspace } from "../admin/project-contract.js"
import { estimate } from "./context.js"

const id = z.uuid()
const revision = z.int().positive()
const query = z.string().trim().min(1).max(80)
const page = { offset: z.int().min(0).optional(), limit: z.int().min(1).max(30).optional() }
const progress = z.int().min(0).max(100)
const projectFields = { projectId: id, revision }
const taskFields = { taskId: id, revision }
const changes = taskInput.partial().extend(taskFields)
const planTask = taskInput.extend({
  start: taskInput.shape.start.default(""),
  due: taskInput.shape.due.default(""),
  assignee: taskInput.shape.assignee.optional(),
  priority: taskInput.shape.priority.optional(),
  description: taskInput.shape.description.max(400).optional(),
})
const tasks = z.array(planTask).min(1).max(20)
const inputs = {
  list_projects: z.strictObject({ q: query.optional(), owned: z.boolean().optional(), ...page }),
  get_project: z.strictObject({ projectId: id }),
  list_tasks: z.strictObject({
    projectId: id.optional(),
    q: query.optional(),
    mine: z.boolean().optional(),
    assignee: query.optional(),
    status: z.enum(["open", "not_started", "in_progress", "completed", "overdue"]).optional(),
    dueFrom: z.iso.date().optional(),
    dueTo: z.iso.date().optional(),
    priority: taskInput.shape.priority.optional(),
    ...page,
  }),
  get_task: z.strictObject({ taskId: id }),
  search_project_members: z.strictObject({ q: query }),
  create_project: z.strictObject({ name: projectName, tasks: tasks.optional() }),
  create_tasks: z.strictObject({ projectId: id, projectRevision: revision, tasks }),
  update_project: z.strictObject({ ...projectFields, name: projectName }),
  create_task: taskInput.extend({
    start: taskInput.shape.start.default(""),
    due: taskInput.shape.due.default(""),
    projectId: id,
    projectRevision: revision,
    assignee: taskInput.shape.assignee.optional(),
    priority: taskInput.shape.priority.optional(),
    description: taskInput.shape.description.optional(),
  }),
  update_task: changes,
  update_task_progress: z.strictObject({ ...taskFields, progress }),
}
type Name = keyof typeof inputs
const descriptions: Record<Name, string> = {
  list_projects: "列出当前成员可见项目、本人身份、项目版本、进度与逾期统计。可按名称 q、是否自己创建 owned 筛选。",
  get_project: "查询项目负责人、任务数和排期。progress 为逐层等权进度，rootCompleted/rootTotal 为一级任务完成数与总数，completed/total 为执行项计数。任务明细请用 list_tasks。",
  list_tasks:
    "默认查询可推进项目，传 projectId 可查历史项目。按截止日期升序列出任务与版本。mine=true 查本人，open 指未完成，overdue 指已逾期未完成。dueFrom 和 dueTo 包含当天。q 搜索标题与说明。group=true 是汇总里程碑，进度由子任务决定，不可直接更新。",
  get_task: "查询可见任务详情、说明、负责人、进度、日期和版本。",
  search_project_members: "按姓名或账号搜索可分派的普通成员，不含本人。重名需向用户澄清，不猜测账号。",
  create_project: "创建本人项目，可附 tasks 一起排期，返回预览 ID 和版本。负责人默认本人。",
  create_tasks: "用已有项目的 projectId 和 projectRevision 追加最多 20 项任务，负责人默认本人。",
  update_project: "重命名本人创建的项目。用 list_projects 返回的 projectId 和 revision。",
  create_task:
    "在本人创建的项目中新增任务。projectRevision 用项目 revision，assignee 为账号，默认本人。优先级默认 normal。日期为 YYYY-MM-DD。",
  update_task: "按任务 revision 局部修改本人项目的任务，可改标题、说明、起止日期、优先级或负责人账号。只传要改的字段。",
  update_task_progress: "仅更新本人负责的任务进度，使用任务 revision。100 表示完成，低于 100 会重新打开。",
}
const reads = new Set<Name>(["list_projects", "get_project", "list_tasks", "get_task", "search_project_members"])
const names = Object.keys(inputs) as Name[]
export const projectToolTokens = estimate(
  JSON.stringify(
    names.map((name) => ({
      name,
      description: descriptions[name],
      parameters: z.toJSONSchema(inputs[name], { target: "draft-7", io: "input" }),
    })),
  ),
)

export const projectToday = () => projectDay()

function findProject(space: ProjectWorkspace, projectId: string) {
  const project = space.projects.find((p) => p.id === projectId)
  if (!project) throw new ProjectError(404, "项目或任务不存在，或无权访问")
  return project
}

function findTask(space: ProjectWorkspace, taskId: string) {
  for (const project of space.projects) {
    const task = project.tasks.find((t) => t.id === taskId)
    if (task) return { project, task }
  }
  throw new ProjectError(404, "项目或任务不存在，或无权访问")
}

function summary({ id, tasks, name, phase, owned, revision, owner, target }: Project, today: string) {
  const stats = summarize(tasks, today)
  return {
    name,
    phase,
    owned,
    revision,
    owner,
    target,
    projectId: id,
    ...stats,
    averageProgress: stats.progress,
  }
}

function paginate<T>(items: T[], { offset = 0, limit = 15 }: { offset?: number; limit?: number }) {
  const next = offset + limit
  return { total: items.length, items: items.slice(offset, next), nextOffset: next < items.length ? next : null }
}

function readProject(store: Projects, name: Name, args: unknown) {
  if (name === "search_project_members") return store.search(args)
  const space = store.workspace(),
    today = projectToday()
  if (name === "list_projects") {
    const filter = inputs.list_projects.parse(args)
    const matches = space.projects.filter(
      (p) =>
        (!filter.q || p.name.toLowerCase().includes(filter.q.toLowerCase())) &&
        (filter.owned === undefined || p.owned === filter.owned),
    )
    return {
      me: space.me,
      today,
      ...paginate(
        matches.map((p) => summary(p, today)),
        filter,
      ),
    }
  }
  if (name === "get_project") return summary(findProject(space, inputs.get_project.parse(args).projectId), today)
  if (name === "get_task") {
    const { project, task } = findTask(space, inputs.get_task.parse(args).taskId)
    const { id, ...fields } = task
    return { projectId: project.id, project: project.name, owned: project.owned, taskId: id, ...fields }
  }
  const f = inputs.list_tasks.parse(args)
  if (f.dueFrom && f.dueTo && f.dueFrom > f.dueTo) throw new ProjectError(400, "请检查截止日期范围")
  const projects = f.projectId ? [findProject(space, f.projectId)] : space.projects.filter(editable)
  const rows = projects
    .flatMap((p) =>
      p.tasks
        .filter((t) => !t.cancelled && (!t.group || t.milestone))
        .filter(
          (t) =>
            (f.mine === undefined || t.mine === f.mine) &&
            (!f.assignee || (!t.group && t.assignee.username === f.assignee)) &&
            (!f.q || (t.title + " " + t.description).toLowerCase().includes(f.q.toLowerCase())) &&
            (!f.priority || t.priority === f.priority) &&
            (!f.dueFrom || t.due >= f.dueFrom) &&
            (!f.dueTo || (t.due && t.due <= f.dueTo)) &&
            (!f.status ||
              {
                open: t.progress < 100,
                overdue: t.progress < 100 && !!t.due && t.due < today,
                completed: t.progress === 100,
                not_started: !t.ongoing && t.progress === 0,
                in_progress: t.ongoing && t.progress < 100,
              }[f.status]),
        )
        .map(
          ({
            id,
            title,
            assignee,
            mine,
            start,
            due,
            progress,
            priority,
            revision,
            milestone,
            group,
            originalDue,
            blockedAt,
            parent,
            ongoing,
          }) => ({
            projectId: p.id,
            project: p.name,
            owned: p.owned,
            taskId: id,
            title,
            assignee: group ? undefined : assignee,
            mine,
            start,
            due,
            progress,
            priority,
            milestone,
            group,
            originalDue,
            blockedAt,
            parent,
            ongoing,
            revision,
          }),
        ),
    )
    .sort((a, b) => (a.due || "~").localeCompare(b.due || "~") || a.taskId.localeCompare(b.taskId))
  return { today, ...paginate(rows, f) }
}

const singleAssignment = z.strictObject({
  projectId: id,
  projectRevision: revision,
  task: taskInput,
  taskId: id.optional(),
  taskRevision: revision.optional(),
  recipientId: revision,
  recipientName: z.string(),
})
export const assignment = z.union([singleAssignment, taskPlan])
type Assignment = z.infer<typeof singleAssignment>
type TaskPlan = z.infer<typeof taskPlan>
const priorities = { low: "低", normal: "普通", high: "高", urgent: "紧急" }
export type ProjectResult = {
  text: string
  binding?: string
  projectId?: string
  taskId?: string
  revision?: number
  tasks?: { taskId: string; title: string; revision: number }[]
}

function savePlan(store: Projects, plan: TaskPlan, legacy = false): ProjectResult {
  const { target, items } = plan
  const space = store.workspace()
  const existing = "projectId" in target ? findProject(space, target.projectId) : undefined
  if ("projectId" in target && (!existing?.owned || existing.revision !== target.projectRevision))
    throw new ProjectError(409, "项目已变化或无权管理，请重新查询")
  const name = "name" in target ? target.name : existing!.name
  const grant = items.some(
    ({ task }) =>
      task.assignee !== space.me.username &&
      !existing?.tasks.some((t) => !t.group && !t.cancelled && t.assignee.username === task.assignee),
  )
  const pending = !legacy
  const lines = items.map(({ task, recipientName }, i) => {
    const who = task.assignee === space.me.username ? "本人" : recipientName + "（" + task.assignee + "）"
    return (
      i +
      1 +
      ". " +
      task.title +
      " · " +
      who +
      " · " +
      ([task.start, task.due].filter(Boolean).join(" 至 ") || "待排期") +
      " · " +
      priorities[task.priority] +
      (pending && task.description ? "\n说明：" + task.description : "")
    )
  })
  const text =
    (pending ? "" : "已") +
    (existing ? "为项目「" + name + "」补充" : "创建项目「" + name + "」及") +
    " " +
    items.length +
    " 项任务。\n" +
    lines.join("\n")
  if (text.length > 15800) throw new ProjectError(400, "任务清单过长，请精简说明或分批添加，本次未写入")
  if (pending)
    return {
      binding: JSON.stringify(items.map((x) => x.recipientId)),
      text: text + (grant ? "\n分派后，新成员将能查看项目中的全部任务、动态和共享资料。" : ""),
      ...store.createPlan(plan, true),
    }
  return { text, ...store.createPlan(plan, true) }
}

function applyAssignment(store: Projects, plan: Assignment | TaskPlan, legacy = false): ProjectResult {
  if ("items" in plan) return savePlan(store, plan, legacy)
  const { projectId, projectRevision, taskId, taskRevision, task, recipientId, recipientName } = plan
  const p = findProject(store.workspace(), projectId)
  const recipient = store.recipient(task.assignee)
  if (!p.owned || p.revision !== projectRevision || recipient.id !== recipientId || recipient.name !== recipientName)
    throw new ProjectError(409, "项目或成员已变化，请重新查询")
  const priority = priorities[task.priority]
  const detail = `「${p.name}」的任务「${task.title}」，负责人 ${recipientName}（${task.assignee}），${[task.start, task.due].filter(Boolean).join(" 至 ") || "待排期"}`
  const newMember =
    task.assignee !== p.owner.username &&
    !p.tasks.some((t) => !t.group && !t.cancelled && t.assignee.username === task.assignee)
  const expected = { projectId, projectRevision, recipientId, allowNewMember: true }
  const saved = taskId
    ? store.saveTask("PUT", taskId, { ...task, revision: taskRevision }, expected)
    : store.saveTask("POST", projectId, task, expected)
  const text = (legacy ? "已" : "") + (taskId ? "修改" : "创建") + detail + "，优先级" + priority + "。"
  return {
    projectId,
    taskId: saved.id,
    revision: (taskRevision ?? 0) + 1,
    binding: JSON.stringify([recipientId, projectRevision]),
    text:
      text +
      (!legacy && task.description ? "\n说明：" + task.description : "") +
      (!legacy && newMember ? "\n分派后，该成员将能查看项目中的全部任务、动态和共享资料。" : ""),
  }
}

// Only pending assignments persisted by the previous release use this path.
export function saveAssignment(store: Projects, plan: Assignment | TaskPlan) {
  return applyAssignment(store, plan, true)
}

function modify(store: Projects, name: Name, args: unknown): ProjectResult {
  const space = store.workspace()
  if (name === "create_project" || name === "create_tasks") {
    const { tasks, ...target } = inputs[name].parse(args)
    if (!tasks) {
      if (!("name" in target)) throw new ProjectError(400, "请提供任务清单")
      if (space.projects.some((p) => p.owned && p.name.toLowerCase() === target.name.toLowerCase()))
        throw new ProjectError(409, "已有同名项目，请查找该项目后补充任务")
      const { id } = store.create(target)
      return { text: `创建项目「${target.name}」。`, projectId: id, revision: 1 }
    }
    const items = tasks.map((fields) => {
      const task = { assignee: space.me.username, description: "", priority: "normal" as const, ...fields }
      const recipient = store.recipient(task.assignee)
      return { task, recipientId: recipient.id, recipientName: recipient.name }
    })
    return savePlan(store, { target, items }, false)
  }
  if (name === "update_project") {
    const { projectId, ...input } = inputs.update_project.parse(args)
    const project = findProject(space, projectId)
    store.edit(projectId, input)
    return { projectId, revision: input.revision + 1, text: `项目「${project.name}」改名为「${input.name}」。` }
  }
  if (name === "update_task_progress") {
    const { taskId, ...input } = inputs.update_task_progress.parse(args)
    const { project, task } = findTask(space, taskId)
    if (task.revision !== input.revision) throw new ProjectError(409, "任务已变化，请重新查询")
    const result = store.progress(taskId, input)
    return {
      projectId: project.id,
      taskId,
      revision: result.eventId ? input.revision + 1 : input.revision,
      text:
        `「${project.name}」的任务「${task.title}」进度 ${task.progress}% → ${input.progress}%。` +
        (task.milestone
          ? input.progress === 100
            ? "同步达成里程碑。"
            : task.progress === 100
              ? "重新打开里程碑。"
              : ""
          : ""),
    }
  }
  let plan: Omit<Assignment, "recipientId" | "recipientName">
  if (name === "create_task") {
    const { projectId, projectRevision, ...fields } = inputs.create_task.parse(args)
    plan = {
      projectId,
      projectRevision,
      task: { assignee: space.me.username, description: "", priority: "normal", ...fields },
    }
  } else {
    const { taskId, revision, ...patch } = inputs.update_task.parse(args)
    const { project, task } = findTask(space, taskId)
    if (task.revision !== revision) throw new ProjectError(409, "任务已变化，请重新查询")
    if (!Object.keys(patch).length) throw new ProjectError(400, "请指定修改字段")
    const { title, description, start, due, priority, assignee } = task
    plan = {
      projectId: project.id,
      projectRevision: project.revision,
      taskId,
      taskRevision: revision,
      task: { title, description, start, due, priority, assignee: assignee.username, ...patch },
    }
  }
  if (!findProject(space, plan.projectId).owned) throw new ProjectError(403, "只有项目创建人可以管理任务")
  if (plan.task.start > plan.task.due) throw new ProjectError(400, "请检查任务起止日期")
  const recipient = store.recipient(plan.task.assignee)
  return applyAssignment(store, { ...plan, recipientId: recipient.id, recipientName: recipient.name }, false)
}

// The model can use IDs from a draft for later reads and edits. Only the
// platform allocates them. The same IDs are replayed on confirmation.
function applyStep(store: Projects, name: Name, args: Step["args"], original?: Step) {
  const count =
    Number(name === "create_project" || name === "create_task") + (Array.isArray(args.tasks) ? args.tasks.length : 0)
  const ids = original
    ? z.array(z.uuid()).max(21).parse(JSON.parse(original.binding).ids)
    : Array.from({ length: Math.min(count, 21) }, () => randomUUID())
  const { text, binding, ...result } = store.withIds(ids, () => modify(store, name, args))
  const key = JSON.stringify({ ids, binding, projectId: result.projectId })
  if (original && (original.preview !== text || original.binding !== key))
    throw new ProjectError(409, "项目或成员已变化，整组变更未执行。")
  return { preview: text, binding: key, result }
}
function replay(store: Projects, steps: readonly Step[]) {
  return steps.map((s) => applyStep(store, s.tool as Name, s.args, s).preview)
}

const digest = (p: Plan) => createHash("sha256").update(JSON.stringify(p.steps)).digest("hex")

export function projectReceipt(store: Projects, plan: Plan) {
  return store.receipt(plan.id, digest(plan))
}

export async function projectProvider(store: Projects, check: () => void, signal: AbortSignal, capture?: (data: unknown) => void): Promise<Provider> {
  const server = new McpServer({ name: "smbot-projects", version: "2.0.0" })
  const client = new Client({ name: "super-assistant", version: "2.0.0" })
  const [clientPort, serverPort] = InMemoryTransport.createLinkedPair()
  const close = () => Promise.allSettled([client.close(), server.close()])
  // The in-memory MCP has no commit endpoint. Even a direct MCP request can
  // only read or prepare a change. Commit requires the stored platform plan.
  let prior: readonly Step[] = []
  for (const name of names) {
    server.registerTool(
      name,
      {
        description: descriptions[name],
        inputSchema: inputs[name],
        annotations: { readOnlyHint: reads.has(name) },
      },
      async (args: unknown) => {
        check()
        if (!reads.has(name)) throw Error("preview_only")
        const read = () => readProject(store, name, args)
        const data = prior.length
          ? store.preview(() => {
              replay(store, prior)
              return read()
            })
          : read()
        return { content: [{ type: "text" as const, text: JSON.stringify(data) }] }
      },
    )
  }
  try {
    await server.connect(serverPort)
    await client.connect(clientPort)
    const catalog = await client.listTools()
    const tools: Tool[] = catalog.tools.map((item) => {
      const name = item.name as Name
      const spec = { name, description: descriptions[name], parameters: item.inputSchema }
      if (reads.has(name))
        return {
          ...spec,
          effect: "read",
          async execute(args, steps) {
            prior = steps
            const result = await client.callTool({ name, arguments: args }, undefined, { signal })
            const first = (result.content as { text?: string }[])[0]
            if (!first?.text || result.isError) throw new ProjectError(400, "无法读取项目，请核对条件和权限。")
            if (!steps.length && capture && name !== "search_project_members") capture(JSON.parse(first.text))
            return first.text
          },
        }
      return {
        ...spec,
        effect: "write",
        propose(args, steps, original) {
          return store.preview(() => {
            replay(store, steps)
            const { preview, binding, result } = applyStep(store, name, args, original)
            const target =
              name === "create_project"
                ? String(args.name).toLowerCase()
                : name === "create_task"
                  ? args.projectId + "/" + String(args.title)
                  : name === "create_tasks"
                    ? result.tasks![0]!.taskId
                    : (args.taskId ?? args.projectId) + "/" + String(args.revision)
            return {
              preview,
              binding,
              target,
              feedback: JSON.stringify({
                ok: true,
                preview: true,
                ...result,
                text: "已加入预览，尚未执行。可以继续用返回的 ID 和版本查询或修改，完成后停止调用。",
              }),
            }
          })
        },
      }
    })
    return {
      id: "projects",
      version: "2",
      tools,
      instructions:
        "北京时间今天是" +
        projectToday() +
        "。「日程管理」中的项目、任务和排期使用项目工具，先查目标、本人权限、ID 和版本。按目标拆分任务和排期，尊重空项目要求。可根据预览结果继续查询和修改，重名或目标不明确先询问。",
      allowed: (key) => names.includes(key as Name),
      close,
      receipt: (plan) => projectReceipt(store, plan),
      commit(plan) {
        check()
        return store.batch(plan.id, digest(plan), () => {
          const lines = replay(store, plan.steps)
          return "已完成 " + lines.length + "/" + lines.length + " 项变更。\n" + lines.join("\n")
        })
      },
    }
  } catch (e) {
    await close()
    throw e
  }
}

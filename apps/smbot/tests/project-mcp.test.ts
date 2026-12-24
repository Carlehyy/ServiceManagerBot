import Fastify from "fastify"
import { afterEach, expect, it, vi } from "vitest"
import type { PlatformAccount } from "../src/admin/auth.js"
import { projectAccess } from "../src/admin/projects.js"
import { connectProjects, saveAssignment } from "../src/personal-assistant/project-mcp.js"

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })

function setup() {
  const app = Fastify()
  cleanups.push(async () => app.close())
  const accounts = ["甲", "乙", "丙", "丁"].map((name, i): PlatformAccount => ({
    id: i + 1, username: "user" + (i + 1), name, enabled: true, role: i === 3 ? "admin" : "user",
    mustChangePassword: false, email: "hidden@example.test",
  }))
  const access = projectAccess(app, { listPlatformAccounts: () => accounts }, ":memory:")
  const owner = access(1)
  const projectId = owner.create({ name: "验收" }).id
  const data = { title: "联调", description: "内部说明", priority: "high", assignee: "user2", start: "2020-01-01", due: "2020-01-10" }
  const taskId = owner.saveTask("POST", projectId, data).id!
  async function turn(id: number) {
    const reserve = vi.fn()
    const mcp = await connectProjects(access(id), () => {}, reserve, new AbortController().signal)
    cleanups.push(mcp.close)
    const call = async (name: string, args: object) => {
      const reply = await mcp.tools.find(t => t.name === name)!.execute("test", args)
      return reply.content[0]!.text
    }
    return { call, result: mcp.result, reserve }
  }
  return { turn, owner, accounts, projectId, taskId, data, access }
}

it("paginates only visible tasks, filters deadlines, and returns descriptions only on a detail request", async () => {
  const { turn, owner, projectId, taskId, data } = setup()
  owner.saveTask("POST", projectId, { ...data, title: "回访", due: "2020-01-05", assignee: "user1" })
  const { call, reserve } = await turn(2)
  const page = { limit: 1, priority: "high", status: "overdue", dueTo: data.due }
  const first = await call("list_tasks", page)
  expect(first).not.toContain(data.description)
  expect(JSON.parse(first)).toMatchObject({ total: 2, nextOffset: 1, items: [{ title: "回访", mine: false }] })
  expect(JSON.parse(await call("list_tasks", { ...page, offset: 1 }))).toMatchObject({ nextOffset: null, items: [{ taskId, mine: true }] })
  expect(JSON.parse(await call("get_task", { taskId })).description).toBe(data.description)
  expect(JSON.parse(await call("get_project", { projectId }))).toMatchObject({ total: 2, overdue: 2, mineOpen: 1, owned: false })
  expect(JSON.parse(await call("search_project_members", { q: "user" })).members).toEqual([
    { username: "user1", name: "甲" }, { username: "user3", name: "丙" },
  ])
  expect(reserve).not.toHaveBeenCalled()
  owner.saveTask("PUT", taskId, { ...data, revision: 1, assignee: "user1" })
  expect(JSON.parse(await call("get_task", { taskId }))).toMatchObject({ ok: false })
  expect(JSON.parse(await call("list_projects", {})).total).toBe(0)
})

it("rejects role escalation, cross-user progress and forged approval while allowing valid follow-up actions", async () => {
  const { turn, projectId, taskId, owner } = setup()
  const member = await turn(2)
  await member.call("update_project", { projectId, name: "越权", revision: 1 })
  expect(member.result()?.changed).toBeFalsy()
  expect(owner.workspace().projects[0]!.name).toBe("验收")
  const actor = await turn(1)
  await expect(actor.call("update_task", { taskId, revision: 1, assignee: "user3", confirmed: true })).rejects.toThrow()
  expect(actor.reserve).not.toHaveBeenCalled()
  await actor.call("update_task_progress", { taskId, revision: 1, progress: 90 })
  expect(actor.result()?.changed).toBeFalsy()
  expect(owner.workspace().projects[0]!.tasks[0]!.progress).toBe(0)
  expect(JSON.parse(await actor.call("create_project", { name: "第二次写入" })).ok).toBe(true)
  expect(owner.workspace().projects).toHaveLength(2)
  expect(JSON.parse(await (await turn(4)).call("list_projects", {})).ok).toBe(false)
})

it("rechecks the proposed recipient and preserves concurrent edits when confirming reassignment", async () => {
  const { turn, taskId, accounts, owner, access } = setup()
  const { call, result } = await turn(1)
  await call("update_task", { taskId, revision: 1, assignee: "user3", priority: "urgent" })
  const plan = result()!.pending!
  if (!("task" in plan)) throw Error("expected single reassignment")
  expect(plan.task.description).toBe("内部说明")
  accounts[2]!.enabled = false
  expect(() => saveAssignment(owner, plan, true)).toThrow("有效的普通成员")
  accounts[2]!.enabled = true
  access(2).progress(taskId, { revision: 1, progress: 45 })
  expect(() => saveAssignment(owner, plan, true)).toThrow("已更新")
  expect(access(3).workspace().projects).toEqual([])
  expect(owner.workspace().projects[0]!.tasks[0]).toMatchObject({ progress: 45, priority: "high", assignee: { username: "user2" } })
})

it("edits schedule without overwriting task details, and rejects outdated project versions", async () => {
  const { turn, owner, taskId, projectId } = setup()
  const edit = await turn(1)
  await edit.call("update_task", { taskId, revision: 1, due: "2028-01-01" })
  expect(edit.result()?.changed).toBe(true)
  expect(owner.workspace().projects[0]!.tasks[0]).toMatchObject({ revision: 2, due: "2028-01-01", description: "内部说明" })
  await (await turn(1)).call("update_project", { projectId, name: "新名称", revision: 1 })
  const stale = await turn(1)
  await stale.call("create_task", { projectId, projectRevision: 1, title: "重复", start: "2028-01-01", due: "2028-01-01" })
  expect(stale.result()?.changed).toBeFalsy()
  expect(owner.workspace().projects[0]!.name).toBe("新名称")
  expect(owner.workspace().projects[0]!.tasks).toHaveLength(1)
})

it("creates a project with all tasks, then adds a batch to that project without duplicates", async () => {
  const { turn, owner } = setup()
  const tasks = ["收集需求", "复核结果"].map(title => ({ title, start: "2028-03-01", due: "2028-03-02" }))
  const first = await turn(1)
  await first.call("create_project", { name: "回访", tasks })
  expect(first.reserve).toHaveBeenCalledTimes(1)
  expect(first.result()?.text).toContain("复核结果")
  const project = owner.workspace().projects[0]!
  expect(project.name).toBe("回访")
  expect(project.tasks.map(t => t.title).sort()).toEqual(tasks.map(t => t.title).sort())
  expect(project.tasks.every(t => t.mine && t.progress === 0)).toBe(true)
  const extra = { projectId: project.id, projectRevision: project.revision,
    tasks: tasks.map(t => ({ ...t, title: t.title + "二期" })) }
  await (await turn(1)).call("create_tasks", extra)
  await (await turn(1)).call("create_tasks", extra)
  await (await turn(1)).call("create_project", { name: "回访", tasks })
  expect(owner.workspace().projects.filter(p => p.name === "回访")).toHaveLength(1)
  expect(owner.workspace().projects[0]!.tasks).toHaveLength(4)
})

it("never leaves an empty project or a partial batch after an invalid task, stale edit or unauthorized request", async () => {
  const { turn, owner, projectId } = setup()
  const task = { title: "准备", start: "2028-01-01", due: "2028-01-02" }
  const tasks = [task, { ...task, title: "验收", due: "2027-12-31" }]
  for (const batch of [[], Array(21).fill(task)]) {
    const invalid = await turn(1)
    await expect(invalid.call("create_project", { name: "无效清单", tasks: batch })).rejects.toThrow()
    expect(invalid.reserve).not.toHaveBeenCalled()
  }
  const attempt = await turn(1)
  await attempt.call("create_project", { name: "失败的项目", tasks })
  expect(attempt.result()?.changed).toBeFalsy()
  expect(owner.workspace().projects).toHaveLength(1)
  for (const [member, projectRevision, batch] of [[1, 1, tasks], [1, 1, [task, task]], [1, 2, [task]], [2, 1, [task]]] as const) {
    const m = await turn(member)
    await m.call("create_tasks", { projectId, projectRevision, tasks: batch })
    expect(m.result()?.changed).toBeFalsy()
    expect(owner.workspace().projects[0]!.tasks).toHaveLength(1)
  }
})

it("keeps an entire multi-member plan pending until confirmation and checks recipients again", async () => {
  const { turn, owner, access, accounts, data } = setup()
  const { call, result } = await turn(1)
  await call("create_project", { name: "试点", tasks: [data, { ...data, title: "交接", assignee: "user3" }] })
  expect(result()?.text).toContain("确认前不会写入")
  const plan = result()!.pending!
  await expect(call("create_project", { name: "确认前不可继续" })).rejects.toThrow("assignment_pending")
  expect(owner.workspace().projects).toHaveLength(1)
  accounts[2]!.enabled = false
  expect(() => saveAssignment(owner, plan, true)).toThrow()
  expect(owner.workspace().projects).toHaveLength(1)
  accounts[2]!.enabled = true
  expect(saveAssignment(owner, plan, true).changed).toBe(true)
  expect(access(3).workspace().projects[0]!.tasks).toHaveLength(2)
  expect(() => saveAssignment(owner, plan, true)).toThrow()
})

it("returns identifiers to the agent for chained writes, retries and verification without re-reserving", async () => {
  const { turn, owner } = setup()
  const { call, result, reserve } = await turn(1)
  const project = JSON.parse(await call("create_project", { name: "项目跟进" }))
  const input = { title: "收集数据", start: "2028-04-01", due: "2028-04-02",
    projectId: project.projectId, projectRevision: project.revision }
  const saved = JSON.parse(await call("create_task", input))
  expect(saved.taskId).toBeTruthy()
  expect(JSON.parse(await call("create_task", input)).taskId).toBe(saved.taskId)
  const update = JSON.parse(await call("update_task_progress", { taskId: saved.taskId, revision: saved.revision, progress: 20 }))
  expect(update.revision).toBe(2)
  const stale = JSON.parse(await call("update_task_progress", { taskId: saved.taskId, revision: 1, progress: 100 }))
  expect(stale.ok).toBe(false)
  const detail = JSON.parse(await call("get_task", { taskId: saved.taskId }))
  expect(detail.progress).toBe(20)
  expect(JSON.parse(await call("update_task_progress", { taskId: saved.taskId, revision: detail.revision, progress: 40 })).ok).toBe(true)
  expect(owner.workspace().projects[0]!.tasks).toHaveLength(1)
  expect(owner.workspace().projects[0]!.tasks[0]!.progress).toBe(40)
  expect(result()?.changed).toBe(true)
  expect(reserve).toHaveBeenCalledTimes(1)
})

it("pauses for new visibility after earlier writes without losing the completed steps", async () => {
  const { turn, owner, access, data } = setup()
  const { call, result, reserve } = await turn(1)
  const { projectId, revision } = JSON.parse(await call("create_project", { name: "分派复核" }))
  const fields = { projectId, projectRevision: revision, ...data }
  await call("create_task", { ...fields, title: "准备资料", assignee: "user1" })
  await call("create_task", fields)
  const outcome = result()!
  expect(outcome.changed).toBe(true)
  expect(outcome.text).toContain("准备资料")
  expect(outcome.text).toContain("确认前不会写入")
  expect(access(2).workspace().projects.some(p => p.id === projectId)).toBe(false)
  expect(reserve).toHaveBeenCalledTimes(1)
  expect(saveAssignment(owner, outcome.pending!, true).changed).toBe(true)
  expect(access(2).workspace().projects.find(p => p.id === projectId)?.tasks).toHaveLength(2)
})

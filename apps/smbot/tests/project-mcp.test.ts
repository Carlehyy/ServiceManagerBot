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
  await expect(call("get_task", { taskId })).rejects.toThrow("project_tool_failed")
  expect(JSON.parse(await call("list_projects", {})).total).toBe(0)
})

it("rejects role escalation, cross-user progress, forged approval and additional writes", async () => {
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
  await expect(actor.call("create_project", { name: "第二次写入" })).rejects.toThrow()
  expect(owner.workspace().projects).toHaveLength(1)
  expect(owner.workspace().projects[0]!.tasks[0]!.progress).toBe(0)
  await expect((await turn(4)).call("list_projects", {})).rejects.toThrow()
})

it("rechecks the proposed recipient and preserves concurrent edits when confirming reassignment", async () => {
  const { turn, taskId, accounts, owner, access } = setup()
  const { call, result } = await turn(1)
  await call("update_task", { taskId, revision: 1, assignee: "user3", priority: "urgent" })
  const plan = result()!.pending!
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

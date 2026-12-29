import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ReplySources } from "../src/personal-assistant/references.js"
import Fastify from "fastify"
import { afterEach, expect, it } from "vitest"
import type { PlatformAccount } from "../src/admin/auth.js"
import { projectAccess } from "../src/admin/projects.js"
import { Registry } from "../src/personal-assistant/registry.js"
import { projectProvider } from "../src/personal-assistant/project-mcp.js"

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
})

function setup() {
  const app = Fastify()
  cleanups.push(async () => app.close())
  const accounts = ["甲", "乙", "丙", "丁"].map(
    (name, i): PlatformAccount => ({
      id: i + 1,
      username: "user" + (i + 1),
      name,
      enabled: true,
      role: i === 3 ? "admin" : "user",
      mustChangePassword: false,
      email: "hidden@example.test",
    }),
  )
  const access = projectAccess(app, { listPlatformAccounts: () => accounts }, ":memory:")
  const owner = access(1)
  const projectId = owner.create({ name: "验收" }).id
  const data = {
    title: "联调",
    description: "内部说明",
    priority: "high",
    assignee: "user2",
    start: "2020-01-01",
    due: "2020-01-10",
  }
  const taskId = owner.saveTask("POST", projectId, data).id!
  async function turn(id: number) {
    const signal = new AbortController().signal
    const provider = await projectProvider(access(id), () => {}, signal)
    cleanups.push(provider.close!)
    const registry = new Registry([provider], () => {}, signal)
    return {
      call: registry.invoke.bind(registry),
      result: () => registry.plan(),
      submit: () => registry.commit(registry.plan()!),
    }
  }
  return { turn, owner, accounts, projectId, taskId, data, access }
}

it("rechecks membership for linked cards and never reuses a reference across rooms, owners or forgotten chats", async () => {
  const { access, projectId, taskId } = setup()
  const root = mkdtempSync(join(tmpdir(), "reply-sources-"))
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }))
  const request = randomUUID(), room = randomUUID()
  const sources = new ReplySources(root, 2, "member")
  sources.capture({ items: [{ projectId, taskId, title: "不可信名称" }, { projectId: "other" }] })
  sources.commit(room, request)
  const read = (member: number, owner = "member") => new ReplySources(root, 2, owner).reader(() => access(member).workspace())
  const result = read(2)(room, request)
  expect(result?.rows).toMatchObject([{ title: "联调", project: "验收", overdue: 1 }])
  expect(JSON.stringify(result)).not.toContain("内部说明")
  expect(read(2)(randomUUID(), request)).toBeUndefined()
  expect(read(2, "other")(room, request)).toBeUndefined()
  expect(read(3)(room, request)).toBeUndefined()
  expect(sources.reader(() => { throw Error("unavailable") })(room, request)).toBeUndefined()
  sources.commit(room)
  expect(read(2)(room, request)).toBeUndefined()
})

it("paginates only visible tasks, filters deadlines, and returns descriptions only on a detail request", async () => {
  const { turn, owner, projectId, taskId, data } = setup()
  owner.saveTask("POST", projectId, { ...data, title: "回访", due: "2020-01-05", assignee: "user1" })
  const { call, result } = await turn(2)
  const page = { limit: 1, priority: "high", status: "overdue", dueTo: data.due }
  const first = await call("list_tasks", page)
  expect(first).not.toContain(data.description)
  expect(JSON.parse(first)).toMatchObject({ total: 2, nextOffset: 1, items: [{ title: "回访", mine: false }] })
  expect(JSON.parse(await call("list_tasks", { ...page, offset: 1 }))).toMatchObject({
    nextOffset: null,
    items: [{ taskId, mine: true }],
  })
  expect(JSON.parse(await call("get_task", { taskId })).description).toBe(data.description)
  expect(JSON.parse(await call("get_project", { projectId }))).toMatchObject({
    total: 2,
    overdue: 2,
    mineOpen: 1,
    owned: false,
  })
  expect(JSON.parse(await call("search_project_members", { q: "user" })).members).toEqual([
    { username: "user1", name: "甲" },
    { username: "user3", name: "丙" },
  ])
  expect(result()).toBeUndefined()
  owner.saveTask("PUT", taskId, { ...data, revision: 1, assignee: "user1" })
  await expect(call("get_task", { taskId })).rejects.toThrow("无法读取项目")
  expect(JSON.parse(await call("list_projects", {})).total).toBe(0)
})

it("rejects role escalation, cross-user progress, forged approval and unauthorized writes", async () => {
  const { turn, projectId, taskId, owner } = setup()
  const member = await turn(2)
  await expect(member.call("update_project", { projectId, name: "越权", revision: 1 })).rejects.toThrow()
  expect(member.result()).toBeFalsy()
  expect(owner.workspace().projects[0]!.name).toBe("验收")
  const actor = await turn(1)
  await expect(actor.call("update_task", { taskId, revision: 1, assignee: "user3", confirmed: true })).rejects.toThrow()
  expect(actor.result()).toBeUndefined()
  await expect(actor.call("update_task_progress", { taskId, revision: 1, progress: 90 })).rejects.toThrow()
  expect(actor.result()).toBeFalsy()
  await actor.call("create_project", { name: "未确认" })
  expect(owner.workspace().projects).toHaveLength(1)
  expect(owner.workspace().projects[0]!.tasks[0]!.progress).toBe(0)
  await expect((await turn(4)).call("list_projects", {})).rejects.toThrow()
})

it("rechecks the proposed recipient and preserves concurrent edits when confirming reassignment", async () => {
  const { turn, taskId, accounts, owner, access } = setup()
  const { call, result, submit } = await turn(1)
  await call("update_task", { taskId, revision: 1, assignee: "user3", priority: "urgent" })
  const plan = result()!
  expect(plan.steps[0]!.preview).toContain("内部说明")
  accounts[2]!.enabled = false
  await expect(submit()).rejects.toThrow("有效的普通成员")
  accounts[2]!.enabled = true
  access(2).progress(taskId, { revision: 1, progress: 45 })
  await expect(submit()).rejects.toThrow("已变化")
  expect(access(3).workspace().projects).toEqual([])
  expect(owner.workspace().projects[0]!.tasks[0]).toMatchObject({
    progress: 45,
    priority: "high",
    assignee: { username: "user2" },
  })
})

it("edits schedule without overwriting task details, and rejects outdated project versions", async () => {
  const { turn, owner, taskId, projectId } = setup()
  const edit = await turn(1)
  await edit.call("update_task", { taskId, revision: 1, due: "2028-01-01" })
  await edit.submit()
  expect(owner.workspace().projects[0]!.tasks[0]).toMatchObject({
    revision: 2,
    due: "2028-01-01",
    description: "内部说明",
  })
  const rename = await turn(1)
  await rename.call("update_project", { projectId, name: "新名称", revision: 1 })
  await rename.submit()
  const stale = await turn(1)
  await expect(
    stale.call("create_task", { projectId, projectRevision: 1, title: "重复", start: "2028-01-01", due: "2028-01-01" }),
  ).rejects.toThrow()
  expect(stale.result()).toBeFalsy()
  expect(owner.workspace().projects[0]!.name).toBe("新名称")
  expect(owner.workspace().projects[0]!.tasks).toHaveLength(1)
})

it("keeps dependent changes private and binds the draft IDs and recipients at commit", async () => {
  const { turn, owner, accounts, data, access } = setup()
  const { call, submit, result } = await turn(1)
  const { projectId, revision, tasks } = JSON.parse(
    await call("create_project", { name: "试点", tasks: [data, { ...data, title: "交接", assignee: "user1" }] }),
  )
  expect(result()!.steps[0]!.preview).toContain("查看项目中的全部任务")
  await call("update_task_progress", { taskId: tasks[1].taskId, revision: 1, progress: 40 })
  await call("create_tasks", {
    projectId,
    projectRevision: revision,
    tasks: [{ ...data, title: "追加", assignee: "user3" }],
  })
  expect(JSON.parse(await call("get_task", { taskId: tasks[1].taskId })).progress).toBe(40)
  expect(owner.workspace().projects).toHaveLength(1)
  accounts[2]!.enabled = false
  await expect(submit()).rejects.toThrow()
  expect(owner.workspace().projects).toHaveLength(1)
  accounts[2]!.enabled = true
  await submit()
  await submit()
  const saved = access(3)
    .workspace()
    .projects.find((p) => p.id === projectId)!
  expect(saved.tasks).toHaveLength(3)
  expect(saved.tasks.find((t) => t.id === tasks[1].taskId)?.progress).toBe(40)
})

it("rolls back invalid schedules, duplicate titles, unauthorized batches and stale edits", async () => {
  const { turn, owner, projectId, data } = setup()
  const task = { ...data, title: "准备" }
  for (const tasks of [[], Array(21).fill(task), [task, task], [task, { ...task, title: "验收", due: "2019-12-31" }]]) {
    await expect((await turn(1)).call("create_project", { name: "失败的项目", tasks })).rejects.toThrow()
  }
  for (const [actor, projectRevision] of [
    [1, 2],
    [2, 1],
  ] as const) {
    await expect((await turn(actor)).call("create_tasks", { projectId, projectRevision, tasks: [task] })).rejects.toThrow()
  }
  expect(owner.workspace().projects).toHaveLength(1)
  expect(owner.workspace().projects[0]!.tasks).toHaveLength(1)
})

it("助理的未排期、受阻、里程碑统计与成员页一致，预览不写入项目动态", async () => {
  const { turn, owner, projectId, taskId } = setup()
  owner.taskAction(taskId, { revision: 1, action: "mark", marked: true })
  const session = await turn(1)
  const before = owner.history(projectId, {}).length
  await session.call("create_task", { projectId, projectRevision: 1, title: "待排期" })
  expect(owner.history(projectId, {})).toHaveLength(before)
  await session.submit()
  await session.submit()
  expect(owner.history(projectId, {})).toHaveLength(before + 1)
  const next = await turn(1)
  const summary = JSON.parse(await next.call("get_project", { projectId }))
  expect(summary).toMatchObject({ total: 2, overdue: 1, milestones: 1, nextMilestone: taskId })
  expect(JSON.parse(await next.call("list_tasks", { dueTo: "2021-01-01" })).total).toBe(1)
  expect(JSON.parse(await next.call("list_tasks", { status: "overdue" })).total).toBe(1)
})

it("助理查到一级里程碑与逐层等权进度，父任务不进入执行人清单", async () => {
  const { turn, owner, access, projectId, taskId, data } = setup()
  owner.taskAction(taskId, { revision: 1, action: "mark", marked: true })
  owner.taskAction(taskId, { revision: 2, action: "split", titles: ["甲", "乙", "丙"] })
  const first = access(2).workspace().projects[0]!.tasks.find((t) => t.mine)!
  access(2).progress(first.id, { revision: 1, progress: 100 })
  const other = owner.saveTask("POST", projectId, { ...data, title: "准备" }).id!
  access(2).progress(other, { revision: 1, progress: 100 })
  const session = await turn(2)
  expect(JSON.parse(await session.call("get_project", { projectId }))).toMatchObject({
    averageProgress: 67, rootCompleted: 1, rootTotal: 2, nextMilestone: taskId,
  })
  expect(JSON.parse(await session.call("list_tasks", { q: "联调" })).items[0]).toMatchObject({
    taskId, group: true, milestone: true, progress: 33,
  })
  expect(JSON.parse(await session.call("list_tasks", { mine: true })).total).toBe(2)
})

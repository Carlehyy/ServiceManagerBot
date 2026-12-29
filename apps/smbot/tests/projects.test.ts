import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import Fastify from "fastify"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { registerProjectRoutes } from "../src/admin/projects.js"
import type { PlatformAccount } from "../src/admin/auth.js"

const root = "/api/admin/projects"
const sample = {
  title: "联调",
  description: "核对清单",
  start: "2028-02-10",
  due: "2028-02-29",
  priority: "high",
  assignee: "user2",
}
const directory = () =>
  ["甲", "乙", "丙", "乙（已停用）", "乙（管理员）"].map(
    (name, i): PlatformAccount => ({
      id: i + 1,
      name,
      username: "user" + (i + 1),
      role: i === 4 ? "admin" : "user",
      mustChangePassword: false,
      enabled: i !== 3,
      email: "private@example.test",
    }),
  )
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "project-test-"))
  const file = join(dir, "projects.db")
  const members = directory()
  function start() {
    const app = Fastify()
    app.addHook("onRequest", async (req) => {
      const account = members[Number(req.headers.member) - 1]
      req.authUser = account ? { ...account, displayName: account.name! } : null
    })
    registerProjectRoutes(app, { listPlatformAccounts: () => members }, file)
    return app
  }
  let app = start()
  cleanups.push(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = (member: number, method: string, path = "", payload?: object, origin?: string, key?: string) =>
    app.inject({
      method,
      url: root + path,
      payload,
      headers: { member: String(member), ...(origin && { origin }), ...(key && { "idempotency-key": key }) },
    })
  const list = async (id: number) => (await send(id, "GET")).json().projects
  const create = async () => "/" + (await send(1, "POST", "", { name: "验收" })).json().id
  return {
    members,
    send,
    create,
    list,
    file,
    restart: async () => {
      await app.close()
      app = start()
    },
  }
}

it("仅启用的普通成员可搜索，姓名和工号命中，不返回邮箱、自己或管理账号", async () => {
  const { send, members } = setup()
  for (const id of [0, 4, 5]) {
    expect((await send(id, "GET")).statusCode).toBe(403)
    expect((await send(id, "GET", "/members?q=2")).statusCode).toBe(403)
  }
  expect((await send(1, "POST", "", { name: "跨站" }, "https://invalid.example")).statusCode).toBe(403)
  expect((await send(1, "GET", "/members?q=%20")).statusCode).toBe(400)
  for (const q of ["乙", "USER2"]) {
    const res = await send(1, "GET", "/members?q=" + encodeURIComponent(q))
    expect(res.json()).toEqual({ members: [{ username: "user2", name: "乙" }] })
    expect(res.headers["cache-control"]).toBe("no-store")
  }
  expect((await send(1, "GET", "/members?q=user1")).json().members).toEqual([])
  members[0]!.mustChangePassword = true
  expect((await send(1, "GET")).statusCode).toBe(403)
})

it("委派开放同项目全部任务，只有负责人能写进度，只有创建者可改派，最后一项移走即撤权", async () => {
  const { send, create, list, restart } = setup()
  const project = await create()
  await create()
  const url = project + "/tasks"
  const task = "/tasks/" + (await send(1, "POST", url, sample)).json().id
  const own = "/tasks/" + (await send(1, "POST", url, { ...sample, title: "内部确认", assignee: "user1" })).json().id
  expect(await list(3)).toEqual([])
  expect(await list(2)).toMatchObject([{ owned: false, tasks: [{ mine: false }, { mine: true }] }])
  expect((await send(2, "POST", url, sample)).statusCode).toBe(404)
  expect((await send(2, "DELETE", task, { revision: 1 })).statusCode).toBe(404)
  const advance = { revision: 1, progress: 100 }
  expect((await send(2, "PATCH", own + "/progress", advance)).statusCode).toBe(404)
  expect((await send(1, "PATCH", task + "/progress", advance)).statusCode).toBe(404)
  expect((await send(2, "PATCH", task + "/progress", { ...advance, assignee: "user3" })).statusCode).toBe(400)
  const writes = await Promise.all([1, 2].map(() => send(2, "PATCH", task + "/progress", advance)))
  expect(writes.map((w) => w.statusCode).sort()).toEqual([200, 409])
  await restart()
  expect((await list(1))[1].tasks[1]).toMatchObject({ progress: 100, completedAt: expect.any(Number), revision: 2 })
  const edit = { ...sample, assignee: "user3", revision: 2 }
  expect((await send(2, "PUT", task, edit)).statusCode).toBe(404)
  expect((await send(1, "PUT", task, { ...edit, revision: 1 })).statusCode).toBe(409)
  expect((await send(1, "PUT", task, edit)).statusCode).toBe(200)
  expect(await list(2)).toEqual([])
  expect((await send(2, "PATCH", task + "/progress", { progress: 1, revision: 3 })).statusCode).toBe(404)
  expect((await send(3, "PATCH", task + "/progress", { progress: 25, revision: 3 })).statusCode).toBe(200)
  expect((await list(3))[0].tasks[1].completedAt).toBeNull()
  expect((await send(1, "DELETE", project, { revision: 1 })).statusCode).toBe(409)
  expect((await send(1, "DELETE", task, { revision: 4 })).statusCode).toBe(200)
  expect(await list(3)).toEqual([])
})

it("拒绝伪造、畸形输入和已停用的委派对象，空项目可改名或删除", async () => {
  const { send, create, members, list } = setup()
  const project = await create()
  members[1]!.enabled = false
  for (const change of [
    { assignee: "user5" },
    { assignee: "user2" },
    { due: "2028-02-01" },
    { due: "2028-02-30" },
    { title: " " },
    { owner: 3 },
  ]) {
    expect((await send(1, "POST", project + "/tasks", { ...sample, assignee: "user3", ...change })).statusCode).toBe(400)
  }
  expect((await send(1, "PUT", project, { name: "新名称", revision: 1 })).statusCode).toBe(200)
  expect((await send(1, "DELETE", project, { revision: 1 })).statusCode).toBe(409)
  expect((await send(1, "DELETE", project, { revision: 2 })).statusCode).toBe(200)
  expect(await list(1)).toEqual([])
})

it("数据库损坏时拒绝读写且不暴露路径", async () => {
  const { file, send } = setup()
  writeFileSync(file, "bad database file")
  for (const res of [await send(1, "GET"), await send(1, "POST", "", { name: "项目" })]) {
    expect(res.statusCode).toBe(503)
    expect(res.body).not.toContain(file)
  }
})

it("未排期、受阻、里程碑、撤销和结项共用执行状态", async () => {
  const { send, create, list, restart } = setup()
  const project = await create()
  const task = "/tasks/" + (await send(1, "POST", project + "/tasks", { ...sample, start: "", due: "" })).json().id
  const action = (body: object) => send(1, "POST", task + "/actions", body)
  const update = (body: object) => send(2, "PATCH", task + "/progress", body)
  const state = async () => (await list(1))[0]
  expect((await state()).summary).toMatchObject({ total: 1, overdue: 0, nextDue: null, ready: false })
  expect((await action({ action: "mark", marked: true, revision: 1 })).statusCode).toBe(400)
  await action({ action: "mark", marked: true, revision: 1, due: "2028-01-01" })
  await action({ action: "schedule", revision: 2, start: "", due: "2028-01-04" })
  const stale = (await state()).activity
  await update({ revision: 3, note: "已发送", progress: 60 })
  await update({ revision: 4, note: "等待回复", action: "block" })
  expect(
    (await send(1, "POST", project + "/actions", { revision: 1, activity: stale, action: "terminate" })).statusCode,
  ).toBe(409)
  await update({ revision: 5, progress: 100 })
  expect((await state()).summary).toMatchObject({ ready: true, achieved: 1, blocked: 0 })
  await restart()
  await update({ revision: 6, action: "undo" })
  expect(await state()).toMatchObject({
    phase: "active",
    summary: { ready: false, achieved: 0, blocked: 1 },
    tasks: [{ originalDue: "2028-01-01", due: "2028-01-04", progress: 60, reason: "等待回复" }],
  })
  const move = (action: string, revision: number) => send(1, "POST", project + "/actions", { action, revision })
  expect((await move("close", 1)).statusCode).toBe(409)
  await move("pause", 1)
  expect((await update({ revision: 7, progress: 100 })).statusCode).toBe(409)
  await move("resume", 2)
  await update({ revision: 7, progress: 100 })
  await move("close", 3)
  expect((await state()).phase).toBe("closed")
  expect((await update({ revision: 8, action: "reopen" })).statusCode).toBe(409)
  await move("reopen", 4)
  await update({ revision: 8, action: "reopen" })
  expect((await state()).tasks[0]).toMatchObject({ progress: 60, blockedAt: null })
  expect((await send(2, "GET", project + "/history")).body).toContain("已发送")
  expect((await send(3, "GET", project + "/history")).statusCode).toBe(404)
})

it("三项子任务只统计一次，禁止嵌套和越权拆分", async () => {
  const { create, list, send } = setup(),
    p = await create()
  const id = (await send(1, "POST", p + "/tasks", sample)).json().id
  const split = (member: number, task: string) =>
    send(member, "POST", "/tasks/" + task + "/actions", { action: "split", titles: ["一", "二", "三"], revision: 1 })
  expect((await split(2, id)).statusCode).toBe(404)
  await split(1, id)
  const item = (await list(2))[0]
  expect(item.summary.total).toBe(3)
  const child = item.tasks.find((t: { mine: boolean }) => t.mine)
  expect(child).toMatchObject({ parent: id, title: "一", due: sample.due })
  expect((await split(1, child.id)).statusCode).toBe(400)
  expect((await send(2, "PATCH", "/tasks/" + id + "/progress", { progress: 100, revision: 2 })).statusCode).toBe(404)
  await send(1, "DELETE", "/tasks/" + child.id, { revision: 1 })
  expect(await list(2)).toEqual([])
  expect((await list(1))[0].summary.total).toBe(2)
})

it("文件引用、版本与采纳独立，改派立即撤销历史链接与文件权限", async () => {
  const { create, send, list } = setup(),
    p = await create(),
    other = await create()
  const task = (await send(1, "POST", p + "/tasks", sample)).json().id
  const upload = { action: "upload", task, name: "资料.csv", data: Buffer.from("a,b").toString("base64") }
  const change = (member: number, body: object) => send(member, "POST", p + "/files", body)
  expect((await change(3, upload)).statusCode).toBe(404)
  expect((await change(2, { ...upload, name: "../bad" })).statusCode).toBe(400)
  const ref = (await change(2, upload)).json()
  expect(ref.version).toBe(1)
  expect((await send(1, "POST", other + "/files", { action: "link", task: "", ...ref })).statusCode).toBe(404)
  await change(1, { action: "link", task: "", ...ref })
  await change(2, { action: "adopt", task, ...ref })
  expect((await change(2, { ...upload, previous: ref, data: "Yg==" })).json().version).toBe(2)
  expect((await change(2, { ...upload, previous: ref })).statusCode).toBe(409)
  expect((await change(2, { action: "remove", task, id: ref.id, version: 2 })).statusCode).toBe(200)
  expect((await change(2, { ...upload, previous: ref })).json().version).toBe(3)
  expect((await change(2, { action: "upload", task, name: "示例", url: "https://example.org/docs" })).statusCode).toBe(200)
  expect((await change(2, { action: "upload", task, name: "无效", url: "file:///example" })).statusCode).toBe(400)
  const path = p + "/content?task=" + task + "&mode=download&id=" + ref.id + "&version=1"
  expect((await send(2, "GET", path)).json().data).toBe(upload.data)
  expect((await send(2, "GET", p + "/files")).json()).toEqual(
    expect.arrayContaining([expect.objectContaining({ adopted: true, version: 1 })]),
  )
  expect((await list(2))[0].summary.completed).toBe(0)
  await send(1, "PUT", "/tasks/" + task, { ...sample, assignee: "user3", revision: 1 })
  expect((await send(2, "GET", path)).statusCode).toBe(404)
  expect((await send(2, "GET", p + "/history")).statusCode).toBe(404)
})

it("真实旧表升级及重启保留数据，不推断原定日，重复请求不重复创建", async () => {
  const { list, send, file, restart } = setup()
  const db = new DatabaseSync(file)
  const project = randomUUID(),
    task = randomUUID()
  db.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT NOT NULL,owner INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 1) STRICT;
 CREATE TABLE tasks(id TEXT PRIMARY KEY,project TEXT NOT NULL REFERENCES projects(id),title TEXT NOT NULL,description TEXT NOT NULL,
 start TEXT NOT NULL,assignee INTEGER NOT NULL,due TEXT NOT NULL,priority TEXT NOT NULL,progress INTEGER NOT NULL DEFAULT 0,
 createdAt INTEGER NOT NULL,completedAt INTEGER,revision INTEGER NOT NULL DEFAULT 1) STRICT;`)
  db.prepare("INSERT INTO projects VALUES(?,'旧项目',1,3)").run(project)
  db.prepare("INSERT INTO tasks VALUES(?,?,'旧任务','','2025-01-10',2,'2025-01-11','normal',100,10,20,4)").run(task, project)
  db.close()
  for (const n of [1, 2]) {
    const migrated = (await list(n))[0]
    expect(migrated).toMatchObject({
      id: project,
      revision: 3,
      phase: "completed",
      tasks: [{ id: task, completedAt: 20, revision: 4, originalDue: "", startedAt: null }],
    })
    await restart()
  }
  const key = randomUUID()
  const add = (name: string) => send(1, "POST", "", { name }, undefined, key)
  const a = await add("名称")
  expect((await add("名称")).json()).toEqual(a.json())
  expect((await add("其他")).statusCode).toBe(409)
  expect(await list(1)).toHaveLength(2)
})

it("填写进度并说明困难只提交一次，撤销完成可还原，两种相反的指令不生效", async () => {
  const { create, send, list } = setup()
  const project = await create()
  const id = (await send(1, "POST", project + "/tasks", sample)).json().id
  const update = (body: object) => send(2, "PATCH", "/tasks/" + id + "/progress", body)
  expect((await update({ revision: 1, action: "block", note: "等待客户", progress: 60 })).statusCode).toBe(200)
  expect((await list(1))[0]).toMatchObject({
    phase: "active",
    summary: { blocked: 1, completed: 0 },
    tasks: [{ progress: 60, ongoing: true, reason: "等待客户", revision: 2 }],
  })
  const events = (await send(1, "GET", project + "/history")).json()
  expect(events.filter((e: { action: string }) => e.action === "遇到困难")).toEqual([
    expect.objectContaining({ detail: "0% → 60% · 等待客户" }),
  ])
  expect((await update({ revision: 2, action: "block", progress: 100 })).statusCode).toBe(400)
  await update({ revision: 2, progress: 100 })
  await update({ revision: 3, action: "undo" })
  expect((await list(1))[0].tasks[0]).toMatchObject({ progress: 60, reason: "等待客户" })
  await update({ revision: 4, action: "resolve", progress: 80 })
  expect((await list(1))[0].tasks[0]).toMatchObject({ progress: 80, blockedAt: null })
})

it("先上传再提交进展时固定附件版本，错选其他任务或重复引用时整次回滚", async () => {
  const { send, list, create } = setup()
  const p = await create()
  const task = (await send(1, "POST", p + "/tasks", sample)).json().id
  const other = (await send(1, "POST", p + "/tasks", { ...sample, title: "另一项" })).json().id
  const file = (task: string, name: string) => send(2, "POST", p + "/files", { task, action: "upload", name, data: "YQ==" })
  const first = (await file(task, "第一版.csv")).json()
  const second = (await file(other, "另一份.csv")).json()
  const save = (revision: number, attachments: unknown[]) =>
    send(2, "PATCH", "/tasks/" + task + "/progress", { revision, attachments, note: "请核对清单" })
  expect((await save(1, [first, second])).statusCode).toBe(409)
  expect((await list(1))[0].tasks.find((t: { id: string }) => t.id === task).revision).toBe(1)
  expect((await save(1, [first])).statusCode).toBe(200)
  expect((await save(2, [first])).statusCode).toBe(409)
  const history = (await send(1, "GET", p + "/history?task=" + task)).json()
  expect(history.filter((e: { action: string }) => e.action === "记录进展")).toEqual([
    expect.objectContaining({ attachments: ["第一版.csv · v1"] }),
  ])
  expect((await send(1, "POST", p + "/files", { task, action: "link", ...second, event: history[0].id })).statusCode).toBe(
    404,
  )
})

it("一级任务等权汇总，父里程碑随最后一个子任务完成和返工，已完成仍可增加任务", async () => {
  const { create, send, list, restart } = setup()
  const p = await create()
  const state = async () => (await list(1))[0]
  const add = async (title: string) => (await send(1, "POST", p + "/tasks", { ...sample, title })).json().id
  const mark = (id: string, revision: number, marked = true) =>
    send(1, "POST", "/tasks/" + id + "/actions", { revision, action: "mark", marked, due: sample.due })
  const progress = (owner: number, id: string, revision: number, value: number) =>
    send(owner, "PATCH", "/tasks/" + id + "/progress", { revision, progress: value })
  expect((await state()).summary).toMatchObject({ ready: false, progress: null })
  const a = await add("准备")
  const b = await add("验收")
  await progress(2, a, 1, 100)
  await send(1, "POST", "/tasks/" + b + "/actions", { revision: 1, action: "split", titles: ["甲", "乙", "丙"] })
  const child = async (title: string) => (await state()).tasks.find((t: { title: string }) => t.title === title)
  const first = (await child("甲")).id
  expect((await mark(first, 1)).statusCode).toBe(400)
  expect((await send(1, "PUT", "/tasks/" + first, { ...sample, revision: 1, milestone: true })).statusCode).toBe(400)
  expect((await mark(b, 2)).statusCode).toBe(200)
  expect((await mark(b, 2, false)).statusCode).toBe(409)
  await progress(2, first, 1, 100)
  expect(await child("验收")).toMatchObject({ progress: 33, milestone: true, mine: false })
  expect((await state()).summary).toMatchObject({ progress: 67, nextMilestone: b, achieved: 0, ready: false })
  await progress(1, (await child("乙")).id, 1, 100)
  const last = (await child("丙")).id
  await progress(1, last, 1, 99)
  expect((await state()).summary).toMatchObject({ progress: 99, ready: false })
  await progress(1, last, 2, 100)
  await restart()
  expect(await child("验收")).toMatchObject({ progress: 100, completedAt: expect.any(Number) })
  expect(await state()).toMatchObject({ phase: "completed", summary: { progress: 100, ready: true, achieved: 1 } })
  await send(1, "PATCH", "/tasks/" + last + "/progress", { revision: 3, action: "reopen" })
  expect(await child("验收")).toMatchObject({ progress: 99, completedAt: null })
  expect(await state()).toMatchObject({ phase: "active", summary: { ready: false, achieved: 0 } })
  await progress(1, last, 4, 100)
  await add("回访")
  expect(await state()).toMatchObject({ phase: "active", summary: { progress: 67, ready: false, achieved: 1 } })
})

it("拆分保留一级里程碑，旧子任务标记只能取消，空父任务不能达成或结项", async () => {
  const { create, send, list, file } = setup()
  const p = await create()
  const state = async () => (await list(1))[0]
  const id = (await send(1, "POST", p + "/tasks", { ...sample, milestone: true })).json().id
  const split = (revision: number) => send(1, "POST", "/tasks/" + id + "/actions", { revision, action: "split", titles: ["复测"] })
  expect((await split(1)).statusCode).toBe(200)
  const child = (await state()).tasks.find((t: { parent: string }) => t.parent === id)
  expect(child.milestone).toBe(false)
  const db = new DatabaseSync(file)
  try {
    db.prepare("UPDATE tasks SET milestone=1,originalDue=due WHERE id=?").run(child.id)
  } finally {
    db.close()
  }
  const path = "/tasks/" + child.id
  await send(1, "PUT", path, { ...sample, revision: 1, milestone: true })
  expect((await state()).summary.milestones).toBe(2)
  await send(1, "POST", path + "/actions", { action: "mark", marked: false, revision: 2 })
  expect((await send(1, "POST", path + "/actions", { action: "mark", marked: true, revision: 3 })).statusCode).toBe(400)
  await send(1, "DELETE", path, { revision: 3 })
  const other = (await send(1, "POST", p + "/tasks", sample)).json().id
  await send(2, "PATCH", "/tasks/" + other + "/progress", { revision: 1, progress: 100 })
  const project = await state()
  expect(project.summary).toMatchObject({ ready: false, progress: 50, milestones: 1, achieved: 0 })
  expect((await send(1, "POST", p + "/actions", { revision: project.revision, action: "close" })).statusCode).toBe(409)
  expect((await split(2)).statusCode).toBe(200)
})

it("项目和父任务记录进展不改计算进度，父任务资料仅创建人可维护，添加子任务不丢资料", async () => {
  const { create, send, list } = setup()
  const p = await create()
  const id = (await send(1, "POST", p + "/tasks", sample)).json().id
  const path = "/tasks/" + id + "/actions"
  const split = (revision: number) => send(1, "POST", path, { action: "split", revision, titles: ["初稿"] })
  const note = { action: "note", revision: 2, text: "交付范围确认" }
  expect((await send(1, "POST", path, { ...note, revision: 1 })).statusCode).toBe(400)
  await split(1)
  const project = (await list(1))[0]
  expect((await send(1, "POST", p + "/actions", { ...note, revision: project.revision, text: "排期已定" })).statusCode).toBe(200)
  expect((await send(1, "GET", p + "/history")).json()[0]).toMatchObject({ action: "记录进展", task: null, detail: "排期已定" })
  expect((await send(2, "POST", path, note)).statusCode).toBe(404)
  expect((await send(1, "POST", path, { ...note, text: " " })).statusCode).toBe(400)
  expect((await send(1, "POST", path, { ...note, progress: 100 })).statusCode).toBe(400)
  expect((await send(1, "POST", path, note)).statusCode).toBe(200)
  expect((await send(1, "POST", path, note)).statusCode).toBe(409)
  expect((await send(2, "GET", p + "/history?task=" + id)).json()[0]).toMatchObject({ action: "记录进展", detail: note.text })
  const file = { task: id, action: "upload", name: "范围.txt", data: "YQ==" }
  expect((await send(2, "POST", p + "/files", file)).statusCode).toBe(404)
  expect((await send(1, "POST", p + "/files", file)).statusCode).toBe(200)
  expect((await split(3)).statusCode).toBe(200)
  expect((await send(2, "GET", p + "/files")).body).toContain(file.name)
  expect((await list(1))[0].summary).toMatchObject({ progress: 0, total: 2 })
})

it("仅创建人能处理空父任务，恢复不重新授权旧负责人，取消后可结项，结项后锁定", async () => {
  const { create, send, list } = setup()
  const p = await create()
  const state = async () => (await list(1))[0]
  const add = async () => (await send(1, "POST", p + "/tasks", { ...sample, milestone: true })).json().id
  const id = await add()
  const action = (task: string, action: string, revision = 2, member = 1) =>
    send(member, "POST", "/tasks/" + task + "/actions", { action, revision })
  const split = (task: string) => send(1, "POST", "/tasks/" + task + "/actions", { action: "split", revision: 1, titles: ["复核"] })
  const empty = async (task: string) => {
    const child = (await state()).tasks.find((t: { parent: string }) => t.parent === task)
    await send(1, "DELETE", "/tasks/" + child.id, { revision: 1 })
  }
  await split(id)
  for (const name of ["restore", "cancel"]) {
    expect((await action(id, name)).statusCode).toBe(400)
    expect((await action(id, name, 2, 2)).statusCode).toBe(404)
  }
  await empty(id)
  expect((await action(id, "restore", 1)).statusCode).toBe(409)
  expect((await action(id, "restore")).statusCode).toBe(200)
  expect(await list(2)).toEqual([])
  expect((await state()).tasks.find((t: { id: string }) => t.id === id)).toMatchObject({ group: false, progress: 0, milestone: true, mine: true })
  expect((await action(id, "cancel", 3)).statusCode).toBe(400)
  await send(1, "PATCH", "/tasks/" + id + "/progress", { revision: 3, progress: 100 })
  const next = await add()
  await split(next)
  await empty(next)
  expect((await action(next, "cancel")).statusCode).toBe(200)
  const done = await state()
  expect(done.summary).toMatchObject({ ready: true, progress: 100, milestones: 1 })
  expect((await send(1, "POST", p + "/actions", { revision: done.revision, action: "close" })).statusCode).toBe(200)
  expect((await send(1, "POST", p + "/actions", { revision: done.revision + 1, action: "note", text: "补充" })).statusCode).toBe(409)
})

it("逐项排期只允许创建人操作，错误日期和错位批次不留下部分子任务", async () => {
  const { create, send, list } = setup()
  const p = await create()
  const id = (await send(1, "POST", p + "/tasks", sample)).json().id
  const split = (dates: string[], who = 1, revision = 1) => send(who, "POST", "/tasks/" + id + "/actions",
    { action: "split", titles: ["清单", "复核"], dates, revision })
  const valid = [sample.due, "2028-03-01"]
  expect((await split(valid, 2)).statusCode).toBe(404)
  for (const dates of [[sample.due], ["", sample.due], [sample.due, "2028-02-30"]]) {
    expect((await split(dates)).statusCode).toBe(400)
  }
  expect((await list(1))[0].tasks).toHaveLength(1)
  expect((await split(valid)).statusCode).toBe(200)
  expect((await split(valid)).statusCode).toBe(409)
  const children = (await list(1))[0].tasks.filter((t: { parent: string }) => t.parent === id)
  expect(children).toHaveLength(2)
  expect(children).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: "清单", due: sample.due, mine: false }),
    expect.objectContaining({ title: "复核", due: "2028-03-01", mine: true }),
  ]))
})

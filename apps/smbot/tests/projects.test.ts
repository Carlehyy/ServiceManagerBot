import Fastify from "fastify"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { registerProjectRoutes } from "../src/admin/projects.js"
import type { PlatformAccount } from "../src/admin/auth.js"

const root = "/api/admin/projects"
const sample = { title: "联调", description: "核对清单", start: "2028-02-10", due: "2028-02-29", priority: "high", assignee: "user2" }
const directory = () => ["甲", "乙", "丙", "乙（已停用）", "乙（管理员）"].map((name, i): PlatformAccount => ({
  id: i + 1, name, username: "user" + (i + 1), role: i === 4 ? "admin" : "user",
  mustChangePassword: false, enabled: i !== 3, email: "private@example.test",
}))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "project-test-"))
  const file = join(dir, "projects.db")
  const members = directory()
  function start() {
    const app = Fastify()
    app.addHook("onRequest", async req => {
      const account = members[Number(req.headers.member) - 1]
      req.authUser = account ? { ...account, displayName: account.name! } : null
    })
    registerProjectRoutes(app, { listPlatformAccounts: () => members }, file)
    return app
  }
  let app = start()
  cleanups.push(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }) })
  const send = (member: number, method: string, path = "", payload?: object, origin?: string) =>
    app.inject({ method, url: root + path, payload, headers: { member: String(member), ...(origin && { origin }) } })
  const list = async (id: number) => (await send(id, "GET")).json().projects
  const create = async () => "/" + (await send(1, "POST", "", { name: "验收" })).json().id
  return { members, send, create, list, file, restart: async () => { await app.close(); app = start() } }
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
  expect(writes.map(w => w.statusCode).sort()).toEqual([200, 409])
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
  for (const change of [{ assignee: "user5" }, { assignee: "user2" }, { due: "2028-02-01" }, { due: "2028-02-30" }, { title: " " }, { owner: 3 }]) {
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

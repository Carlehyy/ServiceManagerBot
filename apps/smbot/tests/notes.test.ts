import Fastify from "fastify"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { registerNoteRoutes } from "../src/admin/notes.js"

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "notes-test-"))
  const file = join(dir, "notes.db")
  function start() {
    const app = Fastify()
    app.addHook("onRequest", async (req) => {
      const id = Number(req.headers.member)
      req.authUser = id
        ? { id, username: "member" + id, displayName: "成员", role: id === 3 ? "admin" : "user", mustChangePassword: id === 4 }
        : null
    })
    registerNoteRoutes(app, file)
    return app
  }
  let app = start()
  cleanup.push(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = (member: number, path = "", payload?: object, origin?: string) =>
    app.inject({
      method: payload ? "PUT" : "GET",
      url: "/api/notes" + path,
      payload,
      headers: { member: String(member), ...(origin && { origin }) },
    })
  return {
    send,
    file,
    restart: async () => {
      await app.close()
      app = start()
    },
  }
}

const doc = {
  template: "blank-doc",
  title: "交付",
  username: "member1",
  revision: 0,
  content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "第二轮回退演练" }] }] },
}
const element = {
  type: "text",
  id: "a",
  text: "确定计划",
  x: 10,
  y: 8,
  width: 80,
  height: 20,
  angle: 0,
  isDeleted: false,
  strokeColor: "#111111",
  backgroundColor: "transparent",
  fontSize: 18,
  version: 1,
  groupIds: [],
}
const board = { ...doc, template: "flowchart", title: "流程", content: [element] }

it("重启后保留文档和画布，正文及白板文字可搜，列表只有摘要与图形预览", async () => {
  const { send, restart } = setup()
  const id = "/" + randomUUID()
  expect((await send(1, id, doc)).statusCode).toBe(200)
  const other = "/" + randomUUID()
  expect((await send(1, other, board)).statusCode).toBe(200)
  await restart()
  expect((await send(1, id)).json().content).toEqual(doc.content)
  expect((await send(1, other)).json().content).toEqual(board.content)
  expect((await send(1, "?q=回退")).json().notes).toMatchObject([{ excerpt: "第二轮回退演练" }])
  expect((await send(1, "?q=确定&kind=doc")).json().notes).toHaveLength(0)
  const list = (await send(1, "?q=确定&kind=board")).json()
  expect(list.notes).toMatchObject([{ title: "流程", preview: [{ x: 10 }] }])
  expect(list.notes[0]).not.toHaveProperty("content")
  expect(list.notes[0].preview[0]).not.toHaveProperty("text")
})

it("只有所有者会话可查可改，禁止跨站、账号切换和管理员", async () => {
  const { send } = setup()
  const id = "/" + randomUUID()
  await send(1, id, doc)
  for (const user of [0, 3, 4]) {
    expect((await send(user)).statusCode).toBe(403)
    expect((await send(user, id)).statusCode).toBe(403)
    expect((await send(user, id, doc)).statusCode).toBe(403)
  }
  expect((await send(2)).json().notes).toEqual([])
  expect((await send(2, id)).body).toEqual((await send(2, "/" + randomUUID())).body)
  expect((await send(2, id, { ...doc, username: "member2", revision: 1 })).statusCode).toBe(404)
  expect((await send(2, id, doc)).statusCode).toBe(403)
  expect((await send(1, id, doc, "https://other.example")).statusCode).toBe(403)
  expect((await send(1, id)).headers["cache-control"]).toBe("no-store")
})

it("创建和更新响应丢失后可重放，不覆盖并发保存", async () => {
  const { send } = setup()
  const path = "/" + randomUUID()
  for (const draft of [doc, { ...doc, revision: 1, title: "第二版" }]) {
    const result = await Promise.all([send(1, path, draft), send(1, path, draft)])
    for (const r of result) expect(r.json().revision).toBe(draft.revision + 1)
  }
  expect((await send(1, path, { ...doc, revision: 1, title: "冲突" })).statusCode).toBe(409)
  expect((await send(1, path, { ...board, revision: 2 })).statusCode).toBe(409)
  expect((await send(1)).json().notes).toMatchObject([{ title: "第二版" }])
})

it("拒绝超限、跨类型、危险链接、嵌入网页和重复图元，损坏数据库不回显路径", async () => {
  const { send, file } = setup()
  for (const bad of [
    { ...doc, content: { type: "doc", content: [{ type: "bogus" }] } },
    { ...doc, title: "长".repeat(121) },
    { ...doc, content: board.content },
    {
      ...doc,
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "长".repeat(210000) }] }] },
    },
    { ...board, content: [element, element] },
    { ...board, content: [{ ...element, type: "iframe" }] },
    { ...board, content: [{ ...element, link: "javascript:alert(1)" }] },
  ])
    expect((await send(1, "/" + randomUUID(), bad)).statusCode).toBe(400)
  expect((await send(1)).json().notes).toEqual([])
  const broken = setup()
  writeFileSync(broken.file, "invalid database")
  const result = await broken.send(1)
  expect(result.statusCode).toBe(503)
  expect(result.body).not.toContain(file)
  expect(result.body).not.toContain(broken.file)
})

it("按最近更新翻页时保留完整目录，越界参数不返回数据", async () => {
  const { send } = setup()
  for (let i = 0; i < 31; i++) await send(1, "/" + randomUUID(), { ...doc, title: "记录" + i })
  const first = (await send(1)).json()
  const next = (await send(1, "?offset=30")).json()
  expect(first.more).toBe(true)
  expect(next.more).toBe(false)
  expect(new Set([...first.notes, ...next.notes].map((n) => n.id)).size).toBe(31)
  expect((await send(1, "?offset=-1")).statusCode).toBe(400)
  expect((await send(1, "?kind=invalid")).statusCode).toBe(400)
})

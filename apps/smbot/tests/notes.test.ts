import Fastify from "fastify"
import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { registerNoteRoutes } from "../src/admin/notes.js"

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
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
        ? {
            id,
            username: "member" + id,
            displayName: "成员",
            role: id === 3 ? "admin" : "user",
            mustChangePassword: id === 4,
          }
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
  const send = (member: number, path = "", payload?: object, origin?: string, method?: "PATCH" | "DELETE") =>
    app.inject({
      method: method ?? (payload ? "PUT" : "GET"),
      url: "/api/notes" + path,
      payload,
      headers: { member: String(member), ...(origin && { origin }) },
    })
  return {
    send,
    file,
    app,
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
      content: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "长".repeat(210000) }] }],
      },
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

const info = {
  username: doc.username,
  revision: 1,
  title: "  试点方案  ",
  description: "  门店验收  ",
  archived: false,
}

it.each([doc, board])("在目录维护 $template 的基本信息、归档与恢复，不修改正文或画布", async (draft) => {
  const { send, restart } = setup()
  const path = "/" + randomUUID()
  await send(1, path, draft)
  expect((await send(1, path, info, undefined, "PATCH")).statusCode).toBe(200)
  expect((await send(1, "?q=门店")).json().notes).toMatchObject([
    { title: "试点方案", description: "门店验收", revision: 2 },
  ])
  expect((await send(1, path, { ...draft, revision: 1, title: "试点方案" })).statusCode).toBe(409)
  const archive = { ...info, revision: 2, archived: true }
  expect((await send(1, path, archive, undefined, "PATCH")).statusCode).toBe(200)
  await restart()
  expect((await send(1)).json().notes).toEqual([])
  expect((await send(1, "?archived=true&q=门店")).json().notes).toMatchObject([{ revision: 3, id: path.slice(1) }])
  expect((await send(2, "?archived=true")).json().notes).toEqual([])
  expect((await send(1, path)).json()).toMatchObject({ archived: true, content: draft.content, revision: 3 })
  for (const revision of [2, 3])
    expect((await send(1, path, { ...draft, title: "试点方案", revision })).statusCode).toBe(409)
  expect((await send(1, path, { ...info, revision: 3 }, undefined, "PATCH")).statusCode).toBe(200)
  expect((await send(1, "?archived=true")).json().notes).toEqual([])
  expect((await send(1, path)).json()).toMatchObject({ archived: false, content: draft.content, revision: 4 })
  expect((await send(1, path, { ...draft, revision: 4 })).statusCode).toBe(200)
  expect((await send(1)).json().notes).toMatchObject([{ description: "门店验收", revision: 5 }])
})

it("修改和删除校验归属、账号、来源与版本，删除后重放首次保存不会复活", async () => {
  const { send, restart } = setup()
  const path = "/" + randomUUID()
  await send(1, path, doc)
  const remove = { username: doc.username, revision: 1 }
  for (const method of ["PATCH", "DELETE"] as const) {
    const body = method === "PATCH" ? info : remove
    for (const member of [0, 3, 4]) expect((await send(member, path, body, undefined, method)).statusCode).toBe(403)
    expect((await send(2, path, body, undefined, method)).statusCode).toBe(403)
    expect((await send(2, path, { ...body, username: "member2" }, undefined, method)).statusCode).toBe(404)
    expect((await send(1, path, body, "https://other.example", method)).statusCode).toBe(403)
    expect((await send(1, path, { ...body, revision: 2 }, undefined, method)).statusCode).toBe(409)
    expect((await send(1, path, { ...body, revision: 0 }, undefined, method)).statusCode).toBe(400)
  }
  for (const bad of [
    { title: "  " },
    { title: "长".repeat(121) },
    { description: "字".repeat(301) },
    { archived: "false" },
    { content: [] },
  ])
    expect((await send(1, path, { ...info, ...bad }, undefined, "PATCH")).statusCode).toBe(400)
  expect((await send(1, "?archived=invalid")).statusCode).toBe(400)
  await send(1, path, { ...info, archived: true }, undefined, "PATCH")
  expect((await send(1, path, remove, undefined, "DELETE")).statusCode).toBe(409)
  expect((await send(1, path, { ...remove, revision: 2 }, undefined, "DELETE")).statusCode).toBe(200)
  await restart()
  expect((await send(1, path)).statusCode).toBe(404)
  expect((await send(1, path, doc)).statusCode).toBe(404)
  expect((await send(1, "?archived=true")).json().notes).toEqual([])
  expect((await send(1)).json().notes).toEqual([])
  expect((await send(2, path, { ...doc, username: "member2" })).statusCode).toBe(200)
})

it("升级旧库时保留原版本、标题和内容，默认在未归档目录", async () => {
  const { send, file, restart } = setup()
  const id = randomUUID()
  const old = new DatabaseSync(file)
  old.exec(`CREATE TABLE notes (owner INTEGER NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, updated INTEGER NOT NULL,
    title TEXT NOT NULL, template TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
    plain TEXT NOT NULL, preview TEXT NOT NULL, PRIMARY KEY (owner,id))`)
  old
    .prepare("INSERT INTO notes VALUES(1,?,7,1,?,?,'doc',?,'演练','[]')")
    .run(id, doc.title, doc.template, JSON.stringify(doc.content))
  old.close()
  expect((await send(1)).json().notes).toMatchObject([{ id, revision: 7, description: "", title: doc.title }])
  await restart()
  expect((await send(1, "/" + id)).json()).toMatchObject({ revision: 7, archived: false, content: doc.content })
})

it("区分数据库初始化失败、目录预览损坏和版本冲突，只输出可关联的安全字段", async () => {
  const output = vi.spyOn(console, "log").mockImplementation(() => {})
  const trace = "abcdef0123456789"
  const headers = { member: "1", "x-client-trace": trace + ".2" }
  const broken = setup()
  writeFileSync(broken.file, "invalid database")
  expect((await broken.app.inject({ url: "/api/notes?archived=true&q=private-search", headers })).statusCode).toBe(503)
  const { file, send, app } = setup()
  const path = "/" + randomUUID()
  await send(1, path, doc)
  expect(output).toHaveBeenCalledTimes(1)
  await send(1, path, { ...doc, revision: 42 })
  const db = new DatabaseSync(file)
  db.exec("UPDATE notes SET preview='private-preview'")
  db.close()
  const result = await app.inject({ url: "/api/notes", headers: { ...headers, "x-client-trace": "private-value" } })
  expect(result.statusCode).toBe(503)
  const lines = output.mock.calls.map(([line]) => String(line))
  const events = lines.map((line) => JSON.parse(line.split("[notes] ")[1]!))
  expect(events).toMatchObject([
    { source: "server", trace, attempt: 2, operation: "archive", status: 503, stage: "database_init", sqliteCode: 26 },
    { operation: "save", status: 409, cause: "revision_conflict" },
    { operation: "catalog", status: 503, cause: "invalid_preview", row: 0 },
  ])
  expect(lines.join("")).not.toMatch(/private-|member1|notes-test-|交付|回退演练/)
  expect(result.body).not.toMatch(/preview|private-/)
})

it("浏览器报告仅允许同源普通成员提交固定字段，按成员限流，数据库损坏也能记录", async () => {
  const { app, file } = setup()
  writeFileSync(file, "invalid database")
  const output = vi.spyOn(console, "log").mockImplementation(() => {})
  const report = {
    trace: "abcdef0123456789",
    operation: "detail",
    online: true,
    attempts: [{ result: "timeout", ms: 8000 }],
  }
  const post = (payload: object, member = "1", origin?: string) =>
    app.inject({
      method: "POST",
      url: "/api/notes/diagnostics",
      headers: { member, ...(origin && { origin }) },
      payload,
    })
  for (const member of ["0", "3", "4"]) expect((await post(report, member)).statusCode).toBe(403)
  expect((await post(report, "1", "https://other.invalid")).statusCode).toBe(403)
  for (const bad of [
    { q: "private-query" },
    { trace: "private-text" },
    { attempts: [{ result: "network", ms: 1, body: "private" }] },
  ])
    expect((await post({ ...report, ...bad })).statusCode).toBe(400)
  expect(output).not.toHaveBeenCalled()
  for (let i = 0; i < 20; i++) expect((await post(report)).statusCode).toBe(204)
  expect((await post(report)).statusCode).toBe(429)
  expect((await post(report, "2")).statusCode).toBe(204)
  expect(output.mock.calls[0]![0]).toContain('"source":"browser"')
  expect(output.mock.calls[0]![0]).toContain('"result":"timeout"')
})

it("文档支持一级标题、勾选状态、表格与目录，跨重启可搜索，拒绝非法结构和嵌套媒体", async () => {
  const { send, restart } = setup()
  const path = "/" + randomUUID()
  const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] })
  const tasks = { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [p("交接人")] }] }
  const row = { type: "tableRow", content: [{ type: "tableCell", content: [p("表格指标")] }] }
  const table = { type: "table", content: [row] }
  const content = {
    type: "doc",
    content: [{ ...p("事项"), type: "heading", attrs: { level: 1 } }, { type: "noteContents" }, tasks, table],
  }
  expect((await send(1, path, { ...doc, content })).statusCode).toBe(200)
  await restart()
  expect((await send(1, path)).json().content).toEqual(content)
  for (const word of ["交接人", "表格指标"]) expect((await send(1, "?q=" + word)).json().notes).toHaveLength(1)
  for (const invalid of [
    { ...tasks, content: [{ ...tasks.content[0], attrs: { checked: "true" } }] },
    { ...table, content: [row, { ...row, content: [...row.content, ...row.content] }] },
    {
      ...table,
      content: [
        {
          ...row,
          content: [
            { type: "tableCell", content: [{ type: "image", attrs: { src: "https://invalid.test/img.png" } }] },
          ],
        },
      ],
    },
    { type: "noteContents", attrs: { html: "unexpected" } },
  ])
    expect(
      (await send(1, path, { ...doc, revision: 1, content: { type: "doc", content: [invalid] } })).statusCode,
    ).toBe(400)
})

it("笔记保存对齐、标记色和链接，拒绝未知颜色、任意 CSS 与无效链接", async () => {
  const { send, restart } = setup()
  const path = "/" + randomUUID()
  const data = (textAlign: string, color: string, href = "https://example.org/") => ({
    ...doc, content: { type: "doc", content: [
      { type: "heading", attrs: { level: 2, textAlign } },
      { type: "paragraph", attrs: { textAlign }, content: [{ type: "text", text: "复盘", marks: [
        { type: "link", attrs: { href } }, { type: "highlight", attrs: { color } },
      ] }] },
    ] },
  })
  for (const invalid of [data("right", "url(x)"), data("right;color:red", "blue"), data("justify", "yellow", "javascript:x")])
    expect((await send(1, path, invalid)).statusCode).toBe(400)
  const valid = data("center", "violet")
  expect((await send(1, path, valid)).statusCode).toBe(200)
  await restart()
  expect((await send(1, path)).json().content).toEqual(valid.content)
})

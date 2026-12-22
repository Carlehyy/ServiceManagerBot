import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DigitalEmployeeStore } from "../src/admin/digital-employee-store.js"
import { once } from "node:events"
import Fastify from "fastify"
import { WebSocket } from "ws"
import { expect, it } from "vitest"
import { registerIsland } from "../src/http/island.js"

it("灵动岛逐帧检查原路由权限，撤权后不再返回事件，拒绝非法游标和跨站连接", async () => {
  const app = Fastify()
  const store = new DigitalEmployeeStore()
  registerIsland(app, "missing", token => token === "preview" ? 1 : undefined, store)
  let allowed = true
  app.get("/api/admin/digital-employee/conversations/:id/events", (req, reply) => {
    if (req.headers.cookie !== "smbot_session=preview" || !allowed) return reply.code(404).send({ error: "denied" })
    return { events: [req.query] }
  })
  const origin = await app.listen({ host: "127.0.0.1", port: 0 })
  const connect = (source: string) => new WebSocket(origin.replace("http", "ws") + "/api/island/events", {
    origin: source, headers: { cookie: "smbot_session=preview" },
  })
  try {
    const foreign = connect("https://other.example")
    await expect(once(foreign, "open")).rejects.toThrow()
    const ws = connect(origin)
    await once(ws, "open")
    const request = { seq: 1, id: "01234567-89ab-cdef-0123-456789abcdef", after: "10" }
    const receive = async () => {
      ws.send(JSON.stringify(request))
      return JSON.parse(String((await once(ws, "message"))[0]))
    }
    expect(await receive()).toEqual({ seq: 1, status: 200, body: { events: [{ after: "10" }] } })
    allowed = false
    expect(await receive()).toEqual({ seq: 1, status: 404, body: { error: "denied" } })
    ws.send(JSON.stringify({ ...request, after: "1&after=0" }))
    expect((await once(ws, "close"))[0]).toBe(1008)
    expect((await app.inject("/api/island/darwin-arm64/private.key")).statusCode).toBe(404)
  } finally { await app.close(); store.close() }
})

it("多端仅收到本账号已提交的变更提示，撤销一端不影响另一端", async () => {
  const app = Fastify()
  const store = new DigitalEmployeeStore()
  const sessions = new Map([["a", 1], ["b", 1], ["c", 2]])
  registerIsland(app, "missing", token => sessions.get(token), store)
  const origin = await app.listen({ host: "127.0.0.1", port: 0 })
  const watch = async (token: string) => {
    const ws = new WebSocket(origin.replace("http", "ws") + "/api/island/events", {
      origin, headers: { cookie: "smbot_session=" + token },
    })
    await once(ws, "open")
    ws.send('{"watch":true}')
    await once(ws, "message")
    return ws
  }
  try {
    const [a, b, c] = await Promise.all([watch("a"), watch("b"), watch("c")])
    const foreign: unknown[] = []
    c.on("message", data => foreign.push(data))
    const receive = async (ws: WebSocket) => JSON.parse(String((await once(ws, "message"))[0]))
    const both = Promise.all([receive(a), receive(b)])
    const { id } = store.create(1, "agent")
    store.rename(id, 1, "不应进入推送")
    expect(await both).toEqual([{ changed: "workspace" }, { changed: "workspace" }])
    sessions.delete("b")
    const result = Promise.all([receive(a), once(b, "close")])
    store.startTurn(id, "输入", "test-1234")
    expect((await result)[0]).toEqual({ changed: "workspace" })
    expect(foreign).toEqual([])
  } finally { await app.close(); store.close() }
})

it("安装包在下载前提供准确的字节总数，终端可以显示百分比", async () => {
  const dir = mkdtempSync(join(tmpdir(), "smbot-download-"))
  const app = Fastify()
  const store = new DigitalEmployeeStore()
  try {
    const target = "darwin-arm64"
    const bytes = Buffer.from([0, 128, 255, 32])
    mkdirSync(join(dir, target))
    writeFileSync(join(dir, target, "runtime.zip"), bytes)
    registerIsland(app, dir, () => undefined, store)
    const origin = await app.listen({ host: "127.0.0.1", port: 0 })
    const url = origin + "/api/island/" + target + "/runtime.zip"
    const response = await fetch(url)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)
    expect(response.headers.get("content-length")).toBe(String(bytes.length))
    expect((await fetch(url, { method: "HEAD" })).headers.get("content-length")).toBe(String(bytes.length))
    expect((await fetch(origin + "/api/island/linux-x64/runtime.zip")).status).toBe(404)
  } finally {
    await app.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

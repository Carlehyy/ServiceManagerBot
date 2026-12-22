import { once } from "node:events"
import Fastify from "fastify"
import { WebSocket } from "ws"
import { expect, it } from "vitest"
import { registerIsland } from "../src/http/island.js"

it("灵动岛逐帧检查原路由权限，撤权后不再返回事件，拒绝非法游标和跨站连接", async () => {
  const app = Fastify()
  registerIsland(app, "missing", token => token === "preview")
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
  } finally { await app.close() }
})

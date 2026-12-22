import { parseCookies, SESSION_COOKIE } from "../admin/auth.js"
import type { FastifyInstance } from "fastify"
import { WebSocketServer, WebSocket } from "ws"
import { createReadStream, existsSync } from "node:fs"
import { join } from "node:path"

export function registerIsland(app: FastifyInstance, dir: string, canConnect: (token: string) => boolean) {
  app.get<{ Params: { target: string; file: string } }>("/api/island/:target/:file", (req, reply) => {
    const { target, file } = req.params
    if (!/^(win32-x64|darwin-arm64|darwin-x64|linux-x64)$/.test(target)
      || !["release.json", "runtime.zip", "main.cjs", "install.ps1", "install.sh"].includes(file)) {
      return reply.code(404).send()
    }
    const path = join(dir, target, file)
    if (!existsSync(path)) return reply.code(404).send()
    return reply.header("cache-control", "no-store").type(file === "release.json" ? "application/json" : "application/octet-stream").send(createReadStream(path))
  })

  const server = new WebSocketServer({ noServer: true, maxPayload: 512 })
  app.server.on("upgrade", (req, socket, head) => {
    const { origin, host, cookie } = req.headers
    if (req.url !== "/api/island/events" || !cookie || !host ||
      (origin !== "http://" + host && origin !== "https://" + host)) return socket.destroy()
    try {
      const token = parseCookies(cookie)[SESSION_COOKIE]
      if (!token || !canConnect(token)) return socket.destroy()
    } catch { return socket.destroy() }
    server.handleUpgrade(req, socket, head, ws => {
      ws.on("error", () => ws.terminate())
      const idle = setTimeout(() => ws.terminate(), 120_000)
      ws.once("close", () => clearTimeout(idle))
      let pending = 0
      // 只允许读取事件。每帧走原路由，重新校验会话、角色及共享权限。
      ws.on("message", async data => {
        try {
          idle.refresh()
          const { seq, id, after } = JSON.parse(data.toString())
          if (++pending > 4 || !Number.isSafeInteger(seq) || typeof id !== "string" ||
            !/^[a-f0-9-]{36}$/.test(id) || typeof after !== "string" || !/^(latest|\d{1,16})$/.test(after)) {
            return ws.close(1008)
          }
          const res = await app.inject({
            method: "GET", url: "/api/admin/digital-employee/conversations/" + id + "/events?after=" + after,
            headers: { cookie, host, origin }, remoteAddress: req.socket.remoteAddress,
          })
          if (ws.readyState !== WebSocket.OPEN) return
          if (ws.bufferedAmount > 1024 * 1024) return ws.terminate()
          ws.send(JSON.stringify({ seq, status: res.statusCode, body: res.json() }))
          if (res.statusCode === 401 || res.statusCode === 403) ws.close(1008)
        } catch { ws.close(1008) }
        finally { pending-- }
      })
    })
  })
  app.addHook("preClose", async () => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
}

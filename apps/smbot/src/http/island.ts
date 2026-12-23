import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import type { DigitalEmployeeStore } from "../admin/digital-employee-store.js"
import { parseCookies, SESSION_COOKIE } from "../admin/auth.js"
import type { FastifyInstance } from "fastify"
import { WebSocketServer, WebSocket } from "ws"
import { createReadStream, statSync } from "node:fs"
import { join } from "node:path"

export function registerIsland(app: FastifyInstance, dir: string, owner: (token: string) => number | undefined, store: DigitalEmployeeStore, otherUpgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void) {
  app.get<{ Params: { target: string; file: string } }>("/api/island/:target/:file", (req, reply) => {
    const { target, file } = req.params
    if (!/^(win32-x64|darwin-arm64|darwin-x64|linux-x64)$/.test(target)
      || !["release.json", "runtime.zip", "main.cjs", "install.ps1", "install.sh"].includes(file)) {
      return reply.code(404).send()
    }
    const path = join(dir, target, file)
    const fileInfo = statSync(path, { throwIfNoEntry: false })
    if (!fileInfo?.isFile()) return reply.code(404).send()
    return reply.header("cache-control", "no-store")
      .header("content-length", fileInfo.size)
      .type(file === "release.json" ? "application/json" : "application/octet-stream")
      .send(createReadStream(path))
  })

  const server = new WebSocketServer({ noServer: true, maxPayload: 512 })
  // Coalesce bursts per account. Only invalidate caches, never broadcast message bodies or IDs.
  const watchers = new Map<WebSocket, { user: number; token: string }>()
  const changes = new Map<number, boolean>()
  let timer: NodeJS.Timeout | undefined
  const unsubscribe = store.subscribe((user, stream) => {
    if (!watchers.size) return
    changes.set(user, stream && (changes.get(user) ?? true))
    timer ??= setTimeout(() => {
      timer = undefined
      for (const [ws, session] of watchers) {
        const partial = changes.get(session.user)
        if (partial === undefined || ws.readyState !== WebSocket.OPEN) continue
        try {
          if (owner(session.token) !== session.user || ws.bufferedAmount > 1024 * 1024) ws.terminate()
          else ws.send(JSON.stringify({ changed: partial ? "stream" : "workspace" }))
        } catch { ws.terminate() }
      }
      changes.clear()
    }, 80)
  })
  app.server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/api/island/events" && otherUpgrade) return otherUpgrade(req, socket, head)
    const { origin, host, cookie } = req.headers
    if (req.url !== "/api/island/events" || !cookie || !host ||
      (origin !== "http://" + host && origin !== "https://" + host)) return socket.destroy()
    let token: string
    let user: number
    try {
      token = parseCookies(cookie)[SESSION_COOKIE] ?? ""
      const id = token && owner(token)
      if (!id) return socket.destroy()
      user = id
    } catch { return socket.destroy() }
    server.handleUpgrade(req, socket, head, ws => {
      ws.on("error", () => ws.terminate())
      const idle = setTimeout(() => ws.terminate(), 120_000)
      ws.once("close", () => { clearTimeout(idle); watchers.delete(ws) })
      let pending = 0
      // 只允许读取事件。每帧走原路由，重新校验会话、角色及共享权限。
      ws.on("message", async data => {
        if (pending >= 4 || ws.bufferedAmount > 1024 * 1024) return ws.close(1008)
        pending++
        try {
          idle.refresh()
          const { seq, id, after, watch } = JSON.parse(data.toString())
          if (watch === true) {
            if (owner(token) !== user) return ws.close(1008)
            watchers.set(ws, { user, token })
            return ws.send('{"watch":true}')
          }
          if (!Number.isSafeInteger(seq) || typeof id !== "string" ||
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
    unsubscribe()
    clearTimeout(timer)
    for (const client of server.clients) client.terminate()
    server.close()
  })
}

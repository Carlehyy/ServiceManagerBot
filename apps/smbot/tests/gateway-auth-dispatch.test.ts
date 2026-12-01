/**
 * 假网关校验（专用测试）：GatewayClient 的认证确认帧与未认证报文一律不向下游分发。
 * 仅用本地 127.0.0.1 临时端口的假 WS 网关（ws 包），绝不连接现网网关。
 */
import { afterAll, describe, expect, it } from "vitest"
import { WebSocketServer, type WebSocket as WsSocket } from "ws"
import { GatewayClient } from "../src/gateway/client.js"

const srv = new WebSocketServer({ host: "127.0.0.1", port: 0 })
await new Promise<void>((r) => srv.once("listening", r))
const url = `ws://127.0.0.1:${(srv.address() as { port: number }).port}`
const sockets: WsSocket[] = []

srv.on("connection", (ws) => {
  sockets.push(ws)
})

afterAll(() => {
  for (const s of sockets) try { s.close() } catch { /* 忽略 */ }
  try { srv.close() } catch { /* 忽略 */ }
})

function latest(): WsSocket {
  const s = sockets[sockets.length - 1]
  if (!s) throw new Error("假网关尚未收到连接")
  return s
}

function sendServerFrame(frame: unknown): void {
  latest().send(JSON.stringify(frame))
}

describe("GatewayClient 认证分发（假网关）", () => {
  it("认证确认帧与未认证报文都不分发给监听方；认证后才分发业务报文", async () => {
    const client = new GatewayClient({ url, secret: "s3cret", connect: true })
    const seen: unknown[] = []
    client.on("message", (m) => seen.push(m))

    // 服务端在认证确认之前先塞进一条「业务报文」——未认证，一律不分发
    const connected = client.connect()
    await new Promise<void>((r) => {
      const t = setInterval(() => { if (sockets.length) { clearInterval(t); r() } }, 5)
    })
    sendServerFrame({ type: "weLinkMessage", func: "receiveIMMessage", data: { showText: "未认证先到" } })
    // 认证确认帧：只用于握手，绝不向下游分发
    sendServerFrame({ type: "auth" })
    await connected
    expect(client.authenticated).toBe(true)
    expect(seen).toEqual([])

    // 认证后的业务报文正常分发
    sendServerFrame({ type: "weLinkMessage", func: "receiveIMMessage", data: { showText: "认证后到" } })
    await new Promise<void>((r) => {
      const t = setInterval(() => { if (seen.length) { clearInterval(t); r() } }, 5)
    })
    expect(seen).toHaveLength(1)
    expect((seen[0] as { data?: { showText?: string } }).data?.showText).toBe("认证后到")

    // 重复的认证确认帧同样不分发
    sendServerFrame({ type: "auth" })
    await new Promise((r) => setTimeout(r, 50))
    expect(seen).toHaveLength(1)
    client.close()
  })

  it("connect=false 时不连接，保持未认证（不连现网）", async () => {
    const client = new GatewayClient({ url: "ws://127.0.0.1:4080", secret: "", connect: false })
    await client.connect()
    expect(client.authenticated).toBe(false)
    expect(client.connected).toBe(false)
  })
})

import { createConnection } from "node:net"
import WebSocket from "ws"
import { AcpError, ACP_MAX_FRAME_BYTES } from "../../smbot/src/agent/acp/stdio.js"
import type { DesktopClient } from "./codex-desktop.js"

// The app-server control socket speaks WebSocket over a local Unix socket.
// A private stdio reader cannot change a thread loaded by another process.
export async function sharedCodexClient(socket: string): Promise<DesktopClient> {
  const failed = () => new AcpError("codex_desktop_unavailable")
  const ws = new WebSocket("ws://localhost/rpc", {
    createConnection: () => createConnection(socket),
    handshakeTimeout: 3000, maxPayload: 4 * ACP_MAX_FRAME_BYTES, perMessageDeflate: false,
  })
  let notify: Parameters<NonNullable<DesktopClient["listen"]>>[0] | undefined
  let id = 0
  let pending: { resolve: (value: unknown) => void; reject: () => void } | undefined
  function disconnected() {
    pending?.reject()
    pending = undefined
  }
  function close() {
    disconnected()
    if (ws.readyState !== WebSocket.OPEN) return
    ws.close()
    const timer = setTimeout(() => ws.terminate(), 1500)
    timer.unref()
    ws.once("close", () => clearTimeout(timer))
  }
  ws.on("error", disconnected).on("close", disconnected)
  ws.on("message", data => {
    try {
      const msg = JSON.parse(data.toString())
      if (msg.method) {
        if (typeof msg.method === "string" && msg.id === undefined) notify?.(msg.method,msg.params)
        return
      }
      if (!pending || msg.id !== id) return
      if (msg.error || !("result" in msg)) pending.reject()
      else pending.resolve(msg.result)
      pending = undefined
    } catch { close() }
  })
  const call: DesktopClient["call"] = (method, params) => new Promise((resolve, reject) => {
    if (pending || ws.readyState !== WebSocket.OPEN) return reject(failed())
    const timer = setTimeout(close, 5000)
    pending = {
      resolve: result => { clearTimeout(timer); resolve(result) },
      reject: () => { clearTimeout(timer); reject(failed()) },
    }
    ws.send(JSON.stringify({ id: ++id, method, params }))
  })
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve).once("error", () => reject(failed())).once("close", () => reject(failed()))
    })
    await call("initialize", { clientInfo: { name: "smbot", version: "1" }, capabilities: { experimentalApi: true } })
    ws.send(JSON.stringify({ method: "initialized" }))
    return { shared: true, call, close, listen(handler) { notify = handler } }
  } catch (error) { close(); throw error }
}

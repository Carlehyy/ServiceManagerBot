import { once } from "node:events"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WebSocketServer } from "ws"
import { expect, it } from "vitest"
import { sharedCodexClient } from "../src/codex-shared.js"

it.skipIf(process.platform !== "darwin")("本机共享服务只采纳对应请求的回复，断线不重试提交", async () => {
  const dir = mkdtempSync(join(tmpdir(), "smb-"))
  const socket = join(dir, "codex.sock")
  const server = createServer()
  const wss = new WebSocketServer({ server, path: "/rpc" })
  const methods: string[] = []
  wss.on("connection", ws => {
    ws.on("message", raw => {
      const { id, method } = JSON.parse(raw.toString())
      methods.push(method)
      if (method === "initialized") return
      if (method === "thread/queue/add") return ws.close()
      ws.send(JSON.stringify({ id, method: "thread/started", params: {} }))
      ws.send(JSON.stringify({ id: id - 1, result: "previous" }))
      ws.send(JSON.stringify({ id, result: method === "initialize" ? {} : "current" }))
    })
  })
  try {
    server.listen(socket)
    await once(server, "listening")
    const client = await sharedCodexClient(socket)
    try {
      expect(await client.call("thread/read", {})).toBe("current")
      await expect(client.call("thread/queue/add", {})).rejects.toMatchObject({ code: "codex_desktop_unavailable" })
      expect(methods).toEqual(["initialize", "initialized", "thread/read", "thread/queue/add"])
    } finally { client.close() }
  } finally {
    wss.close()
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

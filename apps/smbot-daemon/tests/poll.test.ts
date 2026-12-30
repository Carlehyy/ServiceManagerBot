import "./fixtures/private-env.js"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { it, expect, vi } from "vitest"
import { startDaemonHarness } from "../../smbot/tests/fixtures/daemon-harness.js"
import { DAEMON_MAX_FRAME_BYTES } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { DAEMON_POLL_PATH, FrameBuffer, splitBatch } from "../../smbot/src/agent/acp/poll-protocol.js"
import { DaemonClient } from "../src/client.js"
import { silentLogger } from "../src/log.js"
import { parseServerAddress } from "../src/transport.js"
import { DAEMON_VERSION } from "../src/version.js"

it("封锁 Upgrade 后经固定证书配对、收发 RPC 和有序流，撤销立即生效", async () => {
  const dir = mkdtempSync(join(tmpdir(), "smbot-poll-"))
  const h = await startDaemonHarness({ secure: true, configDir: join(dir, "config") })
  const hub = h.service.hub!
  const phases: string[] = []
  const server = createServer({ key: h.tls!.key, cert: h.tls!.cert }, (req, res) => {
    phases.push(String(req.headers["x-smbot-phase"]))
    if (req.url !== DAEMON_POLL_PATH) return res.writeHead(404).end()
    void h.service.httpPoll(req, res, true)
  })
  let blocked = true
  server.on("upgrade", (req, socket, head) => {
    phases.push("ws")
    if (!blocked) return hub.acceptUpgrade(req, socket, head, "127.0.0.1")
    socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n")
  })
  let client: DaemonClient | undefined
  try {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const addr = server.address()
    if (!addr || typeof addr === "string") throw Error()
    const pairing = h.service.createPairing(1, { name: "合成节点" })
    const options = {
      platform: "linux" as const, log: silentLogger, computerName: "fixture", version: DAEMON_VERSION,
      endpoint: parseServerAddress("wss://127.0.0.1:" + addr.port), pin: pairing.pin!,
      runner: async () => { throw Error("unexpected command") },
      reconnect: { initialDelayMs: 20, maxDelayMs: 100, jitter: 0 },
      launch: async (preset: string) => ({ file: process.execPath, args: preset === "codex" ? ["-e", `
        const fs = require("fs")
        require("readline").createInterface({input:process.stdin}).on("line", line => {
          const {id,method,params} = JSON.parse(line)
          if (id == null) return
          const send = data => console.log(JSON.stringify({jsonrpc:"2.0",...data}))
          if (method==="session/prompt") {
            fs.appendFileSync("calls","1")
            const timer=setInterval(()=>{
              if(!fs.existsSync("release")) return
              clearInterval(timer)
              send({method:"session/update",params:{sessionId:params.sessionId,
                update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"done"}}}})
              send({id,result:{stopReason:"end_turn"}})
            },50)
            return
          }
          send({id,result:method==="initialize"?{protocolVersion:1,agentCapabilities:{loadSession:true}}:{sessionId:"native"}})
        })`] : [fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url))], env: {} }),
    }
    let nodeId = "", token = ""
    client = new DaemonClient({ ...options, singleShot: true, authorization: "Pair " + pairing.pairingCode,
      onPaired: value => { nodeId = value.nodeId; token = value.token } })
    expect(await client.run()).toBe("stopped")
    expect(phases).toEqual(["ws", "open"])
    client = new DaemonClient({ ...options, authorization: "Bearer " + token, turns: { home: dir, nodeId } })
    const running = client.run()
    await vi.waitFor(() => expect(client?.isOnline).toBe(true), { timeout: 3000 })
    expect(hub.nodeStatus(nodeId)).toMatchObject({ online: true, transport: "http", hello: { activityTurns: true, commandMonitoring: true } })
    expect(phases.slice(2,4)).toEqual(["ws", "open"])
    expect(await hub.rpc(nodeId, "inspect", {}, 3000)).toHaveProperty("installed")
    expect(await hub.rpc(nodeId, "refreshTelemetry", {}, 3000)).toMatchObject({ t: "telemetry", completed: 1 })
    expect(hub.overview(nodeId, 1)).toMatchObject({ state: "fresh", commands: [
      { method: "refreshTelemetry", state: "succeeded", acceptedMs: expect.any(Number) },
      { method: "inspect", state: "succeeded", acceptedMs: expect.any(Number) },
    ] })
    const lines: string[] = []
    const stream = hub.openStream(nodeId, { preset: "codeagent", cwd: dir }, {
      data: line => lines.push(line), end: vi.fn(), writeFailed: vi.fn(), exit: vi.fn(), spawnFailed: vi.fn(), frameTooLarge: vi.fn(),
    })!
    const inputs = Array.from({ length: 100 }, (_, i) => "合成-" + i)
    for (const line of inputs) expect(stream.write(line + "\n")).toBe(true)
    await vi.waitFor(() => expect(lines).toEqual(inputs.map(s => "echo:" + s + "\n")), { timeout: 4000 })
    stream.endInput()
    expect(phases).toContain("send")
    const start = { t: "turn.start", id: randomUUID(), scope: "a".repeat(64), deadline: Date.now()+30000,
      cwd: dir, preset:"codex", text:"synthetic", history:"", required:false } as const
    const finished = vi.fn()
    hub.onTurn = (_, frame) => { if (frame.status !== "running") finished(frame) }
    expect(hub.sendTurn(nodeId, start)).toBe(true)
    await vi.waitFor(() => expect(existsSync(join(dir,"calls"))).toBe(true), { timeout: 3500 })
    blocked = false
    hub.disconnect(nodeId, 4003, "restart")
    await vi.waitFor(() => expect(hub.nodeStatus(nodeId)).toMatchObject({ online:true, transport:"websocket" }), { timeout:3500 })
    expect(hub.sendTurn(nodeId, start)).toBe(true)
    await vi.waitFor(() => expect(hub.overview(nodeId, 1)).toMatchObject({
      state: "fresh", sample: { reconnects: 1, running: 1 }, commands: expect.arrayContaining([expect.objectContaining({ method: "inspect" })]),
    }))
    writeFileSync(join(dir,"release"),"")
    await vi.waitFor(() => expect(finished).toHaveBeenCalledWith(expect.objectContaining({
      id: start.id, status: "complete", text:"done",
    })), { timeout:3500 })
    expect(readFileSync(join(dir,"calls"),"utf8")).toBe("1")
    h.service.revoke(pairing.hostId)
    expect(await running).toBe("unauthorized")
    expect(hub.isOnline(nodeId)).toBe(false)
  } finally {
    client?.stop()
    server.close()
    server.closeAllConnections()
    await h.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 15000)

it("每次轮询重新鉴权，拒绝浏览器来源、重放、乱序、跨节点和替换后的旧会话", async () => {
  const dir = mkdtempSync(join(tmpdir(), "smbot-poll-"))
  const h = await startDaemonHarness({ configDir: join(dir, "config") })
  const hello = JSON.stringify({ t: "hello", protocol: 1, daemonVersion: DAEMON_VERSION, computerName: "fixture",
    os: { name: "linux", arch: "x64", release: "1" }, turns: true })
  const post = (authorization: string, body: string, headers: Record<string, string> = {}) =>
    fetch("http://127.0.0.1:" + h.port + DAEMON_POLL_PATH, { method: "POST", body,
      headers: { authorization, "content-type": "application/x-ndjson", "x-smbot-os": "linux", "x-smbot-phase": "open", "x-smbot-seq":"0", ...headers } })
  try {
    const pair = "Pair " + h.service.createPairing(1, { name: "甲" }).pairingCode
    const blocked: Record<string, string>[] = [{ origin: "https://example.test" }, { cookie: "a=b" }]
    for (const extra of blocked)
      expect((await post(pair, hello, extra)).status).toBe(403)
    expect((await post(pair, "{")).status).toBe(400)
    expect((await post(pair, hello, { "x-smbot-seq":"1" })).status).toBe(400)
    const connect = async (auth: string) => {
      const res = await post(auth, hello)
      expect(res.status).toBe(200)
      const frames = splitBatch(await res.text())
      return { sid: res.headers.get("x-smbot-session")!, auth: "Bearer " + JSON.parse(frames[0]!).token }
    }
    const a = await connect(pair)
    const b = await connect("Pair " + h.service.createPairing(1, { name: "乙" }).pairingCode)
    const active = await connect(a.auth)
    const send = (auth: string, sid: string, seq: number, data = "{}") => post(auth, data, {
      "x-smbot-session": sid, "x-smbot-phase": "send", "x-smbot-seq": String(seq),
    })
    expect((await send(b.auth, active.sid, 1)).status).toBe(409)
    expect((await send(a.auth, a.sid, 1)).status).toBe(409)
    expect((await send(a.auth, active.sid, 2)).status).toBe(409)
    const frame = JSON.stringify({ t: "turn.state", id: randomUUID(), scope: "a".repeat(64), seq: 1, text: "", status: "running" })
    const seen = h.service.hub!.onTurn = vi.fn()
    expect((await send(a.auth, active.sid, 1, frame)).status).toBe(204)
    expect((await send(a.auth, active.sid, 1, frame)).status).toBe(409)
    expect(seen).toHaveBeenCalledOnce()
    expect((await send(a.auth, active.sid, 2, "{")).status).toBe(410)
    expect((await send(a.auth, active.sid, 3, frame)).status).toBe(409)
    expect(seen).toHaveBeenCalledOnce()
    const first = await connect(a.auth)
    await connect(a.auth)
    const old = await send(a.auth, first.sid, 1, frame)
    expect([old.status,old.headers.get("x-smbot-close")]).toEqual([410,"4002"])
    expect((await send(b.auth, first.sid, 1, frame)).status).toBe(409)
    expect(seen).toHaveBeenCalledOnce()
  } finally {
    await h.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
it("队列同时限制帧数与 UTF-8 字节数，拒绝伪装成回环域名的明文接入", () => {
  const queue = new FrameBuffer()
  expect(() => queue.push("例".repeat(DAEMON_MAX_FRAME_BYTES / 2))).toThrow()
  for (let i = 0; i < 512; i++) queue.push(String(i))
  expect(() => queue.push("overflow")).toThrow()
  expect(splitBatch(queue.take())).toEqual(Array.from({ length: 64 }, (_, i) => String(i)))
  expect(() => splitBatch("{}\n".repeat(65))).toThrow()
  expect(() => parseServerAddress("ws://127.example.test")).toThrow()
})

it("控制帧优先于积压数据，同一任务先启动后取消，持续同步不饿死正常帧", () => {
  const buffer = new FrameBuffer()
  const push = (t: string, index: number) => buffer.push(JSON.stringify({t, index}))
  for (let i=0; i<100; i++) push("stream.stdin",i)
  push("turn.start",1)
  push("turn.cancel",1)
  for (let i=0; i<100; i++) push("turn.sync",i)
  const out: { t:string; index:number }[] = []
  while(buffer.bytes) out.push(...splitBatch(buffer.take()).map(s=>JSON.parse(s)))
  expect(out.slice(0,2).map(x=>x.t)).toEqual(["turn.start","turn.cancel"])
  expect(out[8]?.t).toBe("stream.stdin")
  for(const t of ["turn.sync","stream.stdin"])
    expect(out.filter(x=>x.t===t).map(x=>x.index)).toEqual(Array.from({length:100},(_,i)=>i))
})

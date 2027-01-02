/**
 * Daemon 接入层（DaemonHub）测试：真实 http/ws 监听 + 真实节点登记，客户端用裸 ws / FakeDaemon。
 * 只连 127.0.0.1 的空闲端口，临时目录由本文件创建并清理。
 *
 * 与 service 层分开测试：这里直接构造 DaemonHub，以便注入握手/升级超时并观察 onOffline。
 */
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto"
import http from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { WebSocket } from "ws"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  DAEMON_CLOSE, DAEMON_MAX_FRAME_BYTES, DAEMON_MAX_STREAMS, DAEMON_PROTOCOL_VERSION, DAEMON_RPC_ERROR,
  DAEMON_WS_PATH, daemonUpdatePayload,
  type DaemonFrame, type DaemonHelloFrame, type DaemonWelcomeFrame, type PlatformFrame,
} from "../src/agent/acp/daemon-protocol.js"
import { DaemonAuthFailures, DaemonHub, DaemonHubError } from "../src/agent/acp/daemon-hub.js"
import { ACP_NODES_FILE, AcpNodeStore, AcpPairings, type AcpPairing } from "../src/agent/acp/nodes.js"
import type { AcpTransport, AcpTransportSink } from "../src/agent/acp/stdio.js"
import { plainProtector } from "./fixtures/daemon-harness.js"
import { FakeDaemon, fakeHello, type FakeDaemonOptions } from "./fixtures/fake-daemon.js"

type RawFrame = Record<string, any>

interface HubFixtureOptions {
  automatic?: () => boolean
  release?: { version: string; bytes: Buffer } | null
  helloTimeoutMs?: number
  pingIntervalMs?: number
  updateAcceptTimeoutMs?: number
  updateChunkTimeoutMs?: number
  updateApplyTimeoutMs?: number
  updateConfirmTimeoutMs?: number
  now?: () => number
  onOffline?: (nodeId: string) => void
  onHello?: (nodeId: string, hello: DaemonHelloFrame) => void
}

interface HubFixture {
  hub: DaemonHub
  url: string
  port: number
  dir: string
  nodes: AcpNodeStore
  pairings: AcpPairings
  release: { version: string; sha256: string; size: number } | null
  releaseBytes: Buffer | null
  offline: string[]
  close(): Promise<void>
}

async function startHub(options: HubFixtureOptions = {}): Promise<HubFixture> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "acp-daemon-hub-"))
  const nodes = new AcpNodeStore(path.join(dir, ACP_NODES_FILE), {
    protector: plainProtector, ...(options.now ? { now: () => new Date(options.now!()) } : {}),
  })
  const pairings = new AcpPairings(options.now ? { now: options.now } : {})
  const pack = options.release === undefined ? { version: "0.2.0", bytes: randomBytes(600 * 1024) } : options.release
  const release = pack === null ? null : {
    version: pack.version, sha256: createHash("sha256").update(pack.bytes).digest("hex"), size: pack.bytes.length,
  }
  const offline: string[] = []
  const hub = new DaemonHub({
    pair: (code) => {
      const pairing = pairings.claim(code)
      if (pairing === null) return null
      try {
        const existing = nodes.byHost(pairing.hostId)
        const record = existing === undefined
          ? nodes.create({ ownerId: pairing.ownerId, hostId: pairing.hostId })
          : nodes.repair(existing)
        pairings.finish(code)
        return { nodeId: record.node.nodeId, token: record.token, generation: record.node.generation }
      } catch {
        pairings.fail(code)
        return null
      }
    },
    nodes: {
      byId: (nodeId) => nodes.list().find((node) => node.nodeId === nodeId) ?? null,
      byToken: (token) => nodes.byToken(token),
      signing: () => nodes.signing(),
    },
    posixRelease: () => ({ version: "0.3.0", size: 5, sha256: createHash("sha256").update("posix").digest("hex") }),
    posixReleaseBytes: () => Buffer.from("posix"),
    release: () => release,
    ...(options.automatic ? { automatic: options.automatic } : {}),
    releaseBytes: () => pack?.bytes ?? null,
    ...(options.now ? { now: options.now } : {}),
    ...(options.helloTimeoutMs === undefined ? {} : { helloTimeoutMs: options.helloTimeoutMs }),
    ...(options.pingIntervalMs === undefined ? {} : { pingIntervalMs: options.pingIntervalMs }),
    ...(options.updateAcceptTimeoutMs === undefined ? {} : { updateAcceptTimeoutMs: options.updateAcceptTimeoutMs }),
    ...(options.updateChunkTimeoutMs === undefined ? {} : { updateChunkTimeoutMs: options.updateChunkTimeoutMs }),
    ...(options.updateApplyTimeoutMs === undefined ? {} : { updateApplyTimeoutMs: options.updateApplyTimeoutMs }),
    ...(options.updateConfirmTimeoutMs === undefined ? {} : { updateConfirmTimeoutMs: options.updateConfirmTimeoutMs }),
    onOffline: options.onOffline ?? ((nodeId) => { offline.push(nodeId) }),
    ...(options.onHello === undefined ? {} : { onHello: options.onHello }),
  })
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end("Not Found") })
  hub.attach(server)
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve() })
  })
  const port = (server.address() as AddressInfo).port
  return {
    hub, url: `ws://127.0.0.1:${port}${DAEMON_WS_PATH}`, port, dir, nodes, pairings, release,
    releaseBytes: pack?.bytes ?? null, offline,
    async close() {
      await hub.close()
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

interface RawClient {  ws: WebSocket
  frames: RawFrame[]
  opened: Promise<void>
  closed: Promise<{ code: number; reason: string }>
  close(): void
}

function raw(url: string, authorization?: string): RawClient {
  const ws = new WebSocket(url, {
    ...(authorization === undefined ? {} : { headers: { Authorization: authorization } }),
    handshakeTimeout: 5_000, perMessageDeflate: false,
  })
  const frames: RawFrame[] = []
  ws.on("message", (data) => { frames.push(JSON.parse(data.toString()) as RawFrame) })
  ws.on("error", () => { /* 关闭码经 closed 观察；先挂上监听避免未处理错误 */ })
  return {
    ws, frames,
    opened: new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve())
      ws.once("error", reject)
    }),
    closed: new Promise((resolve) => { ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })) }),
    close: () => ws.close(),
  }
}

function send(ws: WebSocket, frame: unknown): void {
  ws.send(typeof frame === "string" ? frame : JSON.stringify(frame))
}

async function waitUntil(check: () => boolean, ms = 5_000, label = "条件"): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待${label}超时`)
}

async function waitFrame(client: RawClient, predicate: (frame: RawFrame) => boolean, ms = 5_000): Promise<RawFrame> {
  await waitUntil(() => client.frames.some(predicate), ms, "期望的帧")
  return client.frames.find(predicate)!
}

interface PairedDaemon {
  daemon: FakeDaemon
  pairing: AcpPairing
  nodeId: string
  token: string
}

async function pairDaemon(h: HubFixture, options: Partial<FakeDaemonOptions> = {}): Promise<PairedDaemon> {
  const pairing = h.pairings.create(101, { name: "HUB-PC" })
  const daemon = await FakeDaemon.connect({
    url: h.url, pairCode: pairing.code, computerName: "HUB-PC", ...options,
  })
  const welcome = await daemon.waitFor<DaemonWelcomeFrame>((frame) => frame.t === "welcome")
  return { daemon, pairing, nodeId: welcome.nodeId, token: daemon.paired!.token }
}

interface RecordingSink {
  sink: AcpTransportSink
  events: string[]
  lines: string[]
  exits: Array<{ code: number | null; signal: string | null }>
}

function recordingSink(): RecordingSink {
  const events: string[] = []
  const lines: string[] = []
  const exits: Array<{ code: number | null; signal: string | null }> = []
  return {
    events, lines, exits,
    sink: {
      data: (chunk) => { lines.push(chunk) },
      end: () => { events.push("end") },
      exit: (code, signal) => { events.push("exit"); exits.push({ code, signal }) },
      writeFailed: () => { events.push("writeFailed") },
      spawnFailed: () => { events.push("spawnFailed") },
      frameTooLarge: () => { events.push("frameTooLarge") },
    },
  }
}

function streamOpenFrames(daemon: FakeDaemon): Array<Extract<PlatformFrame, { t: "stream.open" }>> {
  return daemon.frames.filter((frame): frame is Extract<PlatformFrame, { t: "stream.open" }> => frame.t === "stream.open")
}

function chunkFrames(daemon: FakeDaemon): Array<Extract<PlatformFrame, { t: "update.chunk" }>> {
  return daemon.frames.filter((frame): frame is Extract<PlatformFrame, { t: "update.chunk" }> => frame.t === "update.chunk")
}

describe("鉴权只在升级请求头", () => {
  let h: HubFixture
  let clock = 1_000_000

  beforeAll(async () => {
    clock = 1_000_000
    h = await startHub({ now: () => clock })
  })
  afterAll(async () => { await h?.close() })

  it("无 Authorization / scheme 错误 / 配对码格式非法 / 未知码 / 过期码 / 错误令牌都以 4000 关闭", { timeout: 30_000 }, async () => {
    const cases: Array<string | undefined> = [
      undefined,
      "Basic abc",
      "Pair abcdef-ghijkl",
      "Pair ZZZZZZ-ZZZZZZ",
      `Bearer ${"A".repeat(20)}`,
      "Bearer short",
    ]
    for (const auth of cases) {
      const client = raw(h.url, auth)
      const info = await client.closed
      expect(info.code, `auth=${auth ?? "(none)"}`).toBe(DAEMON_CLOSE.UNAUTHORIZED)
    }

    // 过期配对码：创建后把时钟推过 15 分钟再连接。
    const pairing = h.pairings.create(1, { name: "过期电脑" })
    clock += 15 * 60_000 + 1
    const expired = raw(h.url, `Pair ${pairing.code}`)
    expect((await expired.closed).code).toBe(DAEMON_CLOSE.UNAUTHORIZED)
    expect(h.pairings.get(pairing.code)?.state).toBe("expired")
  })
})

describe("同一来源的鉴权失败限速", () => {
  let h: HubFixture

  beforeAll(async () => { h = await startHub() })
  afterAll(async () => { await h?.close() })

  it("60 秒内失败 10 次后，新连接在升级前被直接断开", { timeout: 30_000 }, async () => {
    for (let index = 0; index < 10; index += 1) {
      const client = raw(h.url, "Pair ZZZZZZ-ZZZZZZ")
      expect((await client.closed).code).toBe(DAEMON_CLOSE.UNAUTHORIZED)
    }
    const blocked = raw(h.url, "Pair ZZZZZZ-ZZZZZZ")
    await expect(blocked.opened).rejects.toThrow()
    expect(blocked.ws.readyState).not.toBe(WebSocket.OPEN)
  })
})

describe("握手", () => {
  let h: HubFixture

  beforeAll(async () => { h = await startHub({ helloTimeoutMs: 150 }) })
  afterAll(async () => { await h?.close() })

  it("配对成功帧含节点、令牌、代次与协议版本；hello 后上线并回 welcome", { timeout: 30_000 }, async () => {
    const { daemon, nodeId, token, pairing } = await pairDaemon(h)
    expect(daemon.paired).toMatchObject({ t: "paired", nodeId, token, generation: 1, protocol: DAEMON_PROTOCOL_VERSION })
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(h.nodes.byHost(pairing.hostId)?.nodeId).toBe(nodeId)
    expect(daemon.welcome).toMatchObject({
      t: "welcome", protocol: DAEMON_PROTOCOL_VERSION, nodeId, generation: 1,
      release: { version: "0.2.0" },
    })
    expect(typeof daemon.welcome?.serverTime).toBe("number")
    expect(typeof daemon.welcome?.updateKey).toBe("string")
    const status = h.hub.nodeStatus(nodeId)
    expect(status).toMatchObject({ online: true, hello: { computerName: "HUB-PC", os: { name: "windows", release: "10.0.22631" } } })
    expect(status.connectedAt).toBeTypeOf("number")
    expect(h.hub.isOnline(nodeId)).toBe(true)
    daemon.close()
  })

  it("同一令牌重连：旧连接以 4002 关闭，节点 ID 不变", { timeout: 30_000 }, async () => {
    const { daemon, nodeId, token } = await pairDaemon(h)
    const second = await FakeDaemon.connect({ url: h.url, token })
    const welcome = await second.waitFor<DaemonWelcomeFrame>((frame) => frame.t === "welcome")
    expect(welcome.nodeId).toBe(nodeId)
    expect((await daemon.waitClosed()).code).toBe(DAEMON_CLOSE.REPLACED)
    expect(h.hub.isOnline(nodeId)).toBe(true)
    second.close()
  })

  it("hello 协议版本不符以 4001 关闭，旧连接保持在线", { timeout: 30_000 }, async () => {
    const { daemon, nodeId, token } = await pairDaemon(h)
    const client = raw(h.url, `Bearer ${token}`)
    await client.opened
    send(client.ws, { ...fakeHello(), protocol: DAEMON_PROTOCOL_VERSION + 1 })
    expect((await client.closed).code).toBe(DAEMON_CLOSE.PROTOCOL_MISMATCH)
    expect(h.hub.isOnline(nodeId)).toBe(true)
    daemon.close()
  })

  it("hello 字段非法、重复 hello、首帧不是 hello 都以 4004 关闭", { timeout: 30_000 }, async () => {
    const { daemon, token } = await pairDaemon(h)

    const invalid = raw(h.url, `Bearer ${token}`)
    await invalid.opened
    send(invalid.ws, { ...fakeHello(), computerName: "" })
    expect((await invalid.closed).code).toBe(DAEMON_CLOSE.BAD_FRAME)

    const notHello = raw(h.url, `Bearer ${token}`)
    await notHello.opened
    send(notHello.ws, { t: "rpc.result", id: "1", ok: true })
    expect((await notHello.closed).code).toBe(DAEMON_CLOSE.BAD_FRAME)

    const duplicate = raw(h.url, `Bearer ${token}`)
    await duplicate.opened
    send(duplicate.ws, fakeHello())
    await waitFrame(duplicate, (frame) => frame.t === "welcome")
    send(duplicate.ws, fakeHello())
    expect((await duplicate.closed).code).toBe(DAEMON_CLOSE.BAD_FRAME)

    daemon.close()
  })

  it("配对或令牌校验通过后迟迟不发 hello 会被超时断开", { timeout: 30_000 }, async () => {
    const { daemon, token } = await pairDaemon(h)
    const client = raw(h.url, `Bearer ${token}`)
    await client.opened
    const info = await client.closed
    expect(info.code).toBe(DAEMON_CLOSE.BAD_FRAME)
    expect(info.reason).toBe("hello timeout")
    daemon.close()
  })

  it("hello 期间节点被撤销则拒绝接入（4000）", { timeout: 30_000 }, async () => {
    const { daemon, nodeId, token } = await pairDaemon(h)
    const client = raw(h.url, `Bearer ${token}`)
    await client.opened
    h.nodes.revoke(nodeId)
    send(client.ws, fakeHello())
    expect((await client.closed).code).toBe(DAEMON_CLOSE.UNAUTHORIZED)
    daemon.close()
  })

  it("nodeStatus 反映最近活动时间，断开时触发一次 onOffline", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h)
    const before = h.hub.nodeStatus(nodeId).lastSeenAt
    expect(before).toBeTypeOf("number")
    await new Promise((resolve) => setTimeout(resolve, 20))
    daemon.send({ t: "stream.stdout", streamId: "unknown", data: "x" })
    await waitUntil(() => (h.hub.nodeStatus(nodeId).lastSeenAt ?? 0) > (before ?? 0), 2_000, "lastSeenAt 更新")
    expect(h.offline).not.toContain(nodeId)

    daemon.close()
    await waitUntil(() => h.offline.includes(nodeId), 5_000, "onOffline")
    expect(h.hub.isOnline(nodeId)).toBe(false)
    expect(h.hub.nodeStatus(nodeId)).toEqual({ online: false, hello: null, connectedAt: null, lastSeenAt: null, update: null })
    // 重复关闭不会重复通知。
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.offline.filter((id) => id === nodeId)).toHaveLength(1)
  })

  it("非接入路径的升级请求直接断开", { timeout: 30_000 }, async () => {
    const client = raw(`ws://127.0.0.1:${h.port}/other`, "Pair ZZZZZZ-ZZZZZZ")
    await expect(client.opened).rejects.toThrow()
  })

  it("disconnect 按给定关闭码断开节点并触发离线回调", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h)
    h.hub.disconnect(nodeId, DAEMON_CLOSE.UNAUTHORIZED, "revoked")
    expect((await daemon.waitClosed()).code).toBe(DAEMON_CLOSE.UNAUTHORIZED)
    await waitUntil(() => h.offline.includes(nodeId), 2_000, "onOffline")
  })
})

describe("上线回调", () => {
  it("onHello 在 welcome 之后被调用，拿到解析后的 hello", { timeout: 30_000 }, async () => {
    const calls: Array<{ nodeId: string; hello: DaemonHelloFrame; online: boolean }> = []
    let hubRef: DaemonHub | null = null
    const h = await startHub({
      onHello: (nodeId, hello) => { calls.push({ nodeId, hello, online: hubRef?.isOnline(nodeId) ?? false }) },
    })
    hubRef = h.hub
    try {
      const pairing = h.pairings.create(101, { name: "HELLO-PC" })
      const daemon = await FakeDaemon.connect({
        url: h.url, pairCode: pairing.code, computerName: "HELLO-PC", daemonVersion: "0.2.0",
      })
      const welcome = await daemon.waitFor<DaemonWelcomeFrame>((frame) => frame.t === "welcome")
      await waitUntil(() => calls.length === 1, 5_000, "onHello")
      expect(calls[0]?.nodeId).toBe(welcome.nodeId)
      expect(calls[0]?.hello).toMatchObject({
        t: "hello", computerName: "HELLO-PC", daemonVersion: "0.2.0",
        os: { name: "windows", release: "10.0.22631", arch: "x64" },
      })
      // 回调发生在 welcome 已写出、会话已在线之后。
      expect(calls[0]?.online).toBe(true)
      expect(h.hub.nodeStatus(welcome.nodeId)).toMatchObject({ online: true, hello: calls[0]?.hello })
      daemon.close()
    } finally {
      await h.close()
    }
  })

  it("回调抛错只记日志：节点仍在线，后续帧照常处理", { timeout: 30_000 }, async () => {
    const h = await startHub({
      onHello: () => {
        const error = new Error("synthetic EPERM") as NodeJS.ErrnoException
        error.code = "EPERM"
        throw error
      },
    })
    try {
      const { daemon, nodeId } = await pairDaemon(h)
      expect(h.hub.isOnline(nodeId)).toBe(true)
      daemon.send({ t: "stream.stdout", streamId: "unknown", data: "x" })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(h.hub.isOnline(nodeId)).toBe(true)
      expect(daemon.ws.readyState).toBe(WebSocket.OPEN)
      daemon.close()
    } finally {
      await h.close()
    }
  })
})

describe("入站帧校验", () => {
  let h: HubFixture

  beforeAll(async () => { h = await startHub() })
  afterAll(async () => { await h?.close() })

  it("非 JSON 与二进制帧以 4004 关闭", { timeout: 30_000 }, async () => {
    const { daemon, token } = await pairDaemon(h)

    const text = raw(h.url, `Bearer ${token}`)
    await text.opened
    send(text.ws, "not json")
    expect((await text.closed).code).toBe(DAEMON_CLOSE.BAD_FRAME)

    const binary = raw(h.url, `Bearer ${token}`)
    await binary.opened
    binary.ws.send(Buffer.from("hello"), { binary: true })
    expect((await binary.closed).code).toBe(DAEMON_CLOSE.BAD_FRAME)

    daemon.close()
  })

  it("未知的顶层帧类型与未知流的迟到帧按向前兼容忽略", { timeout: 30_000 }, async () => {
    const { daemon, token } = await pairDaemon(h)
    const client = raw(h.url, `Bearer ${token}`)
    await client.opened
    send(client.ws, fakeHello())
    await waitFrame(client, (frame) => frame.t === "welcome")
    send(client.ws, { t: "mystery", value: 1 })
    send(client.ws, { t: "rpc.result", id: "unknown", ok: true })
    // 已知类型但流 ID 不存在：连接已失步也按迟到帧丢弃，不断开。
    send(client.ws, { t: "stream.stdout", streamId: "unknown", data: "late" })
    send(client.ws, { t: "stream.weird", streamId: "unknown" })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(client.ws.readyState).toBe(WebSocket.OPEN)
    expect(h.hub.isOnline(daemon.welcome!.nodeId)).toBe(true)
    client.close()
  })

  it("未知 stream.* 子类型（流存在）与字段类型错误都以 4004 关闭", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h, { streamMode: "hold" })
    const progress = recordingSink()
    expect(h.hub.openStream(nodeId, { preset: "zcode", cwd: h.dir }, progress.sink)).not.toBeNull()
    await waitUntil(() => streamOpenFrames(daemon).length === 1, 2_000, "stream.open")
    const streamId = streamOpenFrames(daemon)[0]!.streamId
    daemon.send({ t: "stream.weird", streamId } as unknown as DaemonFrame)
    expect((await daemon.waitClosed()).code).toBe(DAEMON_CLOSE.BAD_FRAME)
    expect(progress.events).toContain("exit")

    const second = await pairDaemon(h, { streamMode: "hold" })
    const secondProgress = recordingSink()
    expect(h.hub.openStream(second.nodeId, { preset: "zcode", cwd: h.dir }, secondProgress.sink)).not.toBeNull()
    await waitUntil(() => streamOpenFrames(second.daemon).length === 1, 2_000, "第二次 stream.open")
    const secondStreamId = streamOpenFrames(second.daemon)[0]!.streamId
    second.daemon.send({ t: "stream.stdout", streamId: secondStreamId, data: 123 as unknown as string })
    expect((await second.daemon.waitClosed()).code).toBe(DAEMON_CLOSE.BAD_FRAME)
    expect(secondProgress.events).toContain("exit")
  })

  it("超过 4 MiB 上限的帧由 ws 以 1009 关闭", { timeout: 30_000 }, async () => {
    const { daemon, token } = await pairDaemon(h)
    const client = raw(h.url, `Bearer ${token}`)
    await client.opened
    send(client.ws, fakeHello())
    await waitFrame(client, (frame) => frame.t === "welcome")
    client.ws.send("x".repeat(DAEMON_MAX_FRAME_BYTES + 1_024))
    const info = await client.closed
    expect(info.code).toBe(1009)
    daemon.close()
  })
})

describe("RPC", () => {
  let h: HubFixture

  beforeAll(async () => { h = await startHub() })
  afterAll(async () => { await h?.close() })

  it("应答原样返回；Daemon 拒绝时错误码透传", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h, {
      onRpc: (method, params) => method === "inspect"
        ? { ok: true, result: { home: "C:\\Users\\Test", installed: ["zcode"], missing: [], params } }
        : { ok: false, code: DAEMON_RPC_ERROR.NOT_ALLOWED, message: "denied" },
    })
    expect(await h.hub.rpc(nodeId, "inspect", {}, 2_000)).toEqual({
      home: "C:\\Users\\Test", installed: ["zcode"], missing: [], params: {},
    })
    await expect(h.hub.rpc(nodeId, "install", { preset: "deepseek" }, 2_000)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.NOT_ALLOWED })
    daemon.close()
  })

  it("未应答方法默认回 daemon_not_supported", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h)
    const error = await h.hub.rpc(nodeId, "inspect", {}, 2_000).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DaemonHubError)
    expect((error as DaemonHubError).code).toBe(DAEMON_RPC_ERROR.NOT_SUPPORTED)
    daemon.close()
  })

  it("同一节点并发第二个 RPC 返回 daemon_busy，超时返回 daemon_timeout", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h, { onRpc: () => new Promise(() => { /* 永不应答 */ }) })
    const first = h.hub.rpc(nodeId, "inspect", {}, 5_000)
    void first.catch(() => { /* 关闭连接时以 daemon_offline 结束 */ })
    await waitUntil(() => daemon.frames.some((frame) => frame.t === "rpc"), 2_000, "rpc 请求")
    await expect(h.hub.rpc(nodeId, "inspect", {}, 1_000)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.BUSY })
    daemon.close()
    await expect(first).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.OFFLINE })

    const { daemon: secondDaemon, nodeId: secondNode } = await pairDaemon(h, { onRpc: () => new Promise(() => { /* 永不应答 */ }) })
    const start = Date.now()
    await expect(h.hub.rpc(secondNode, "inspect", {}, 80)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.TIMEOUT })
    expect(Date.now() - start).toBeLessThan(2_000)
    secondDaemon.close()
  })

  it("节点不在线返回 daemon_offline", async () => {
    await expect(h.hub.rpc("missing", "inspect", {}, 100)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.OFFLINE })
  })

  it("超时后迟到的应答被忽略，连接与在途请求都不受影响", { timeout: 30_000 }, async () => {
    const pairing = h.pairings.create(10, { name: "迟到电脑" })
    const client = raw(h.url, `Pair ${pairing.code}`)
    await client.opened
    await waitFrame(client, (frame) => frame.t === "paired")
    send(client.ws, fakeHello())
    const welcome = await waitFrame(client, (frame) => frame.t === "welcome")

    // 第一个请求超时：id 记入已放弃集合。
    await expect(h.hub.rpc(welcome.nodeId, "inspect", {}, 80)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.TIMEOUT })
    const first = await waitFrame(client, (frame) => frame.t === "rpc")

    // 第二个请求在途时，旧请求的应答迟到：忽略，不断开连接，也不影响在途请求。
    const pending = h.hub.rpc(welcome.nodeId, "install", { preset: "zcode" }, 5_000)
    void pending.catch(() => { /* 失败在下面断言；先挂处理器避免未处理拒绝 */ })
    const second = await waitFrame(client, (frame) => frame.t === "rpc" && frame.id !== first.id)
    send(client.ws, { t: "rpc.result", id: first.id, ok: true, result: { late: true } })
    send(client.ws, { t: "rpc.result", id: first.id, ok: true, result: { late: true } })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(client.ws.readyState).toBe(WebSocket.OPEN)
    send(client.ws, { t: "rpc.result", id: second.id, ok: true, result: { tail: "ok" } })
    await expect(pending).resolves.toEqual({ tail: "ok" })
    client.close()
  })

  it("应答 id 既不是在途也不是已放弃时以 4004 断开，并让在途 RPC 以 daemon_offline 失败", { timeout: 30_000 }, async () => {
    const pairing = h.pairings.create(11, { name: "ID 电脑" })
    const client = raw(h.url, `Pair ${pairing.code}`)
    await client.opened
    await waitFrame(client, (frame) => frame.t === "paired")
    send(client.ws, fakeHello())
    const welcome = await waitFrame(client, (frame) => frame.t === "welcome")
    const pending = h.hub.rpc(welcome.nodeId, "inspect", {}, 5_000)
    void pending.catch(() => { /* 失败在下面断言；先挂处理器避免未处理拒绝 */ })
    const rpc = await waitFrame(client, (frame) => frame.t === "rpc")
    send(client.ws, { t: "rpc.result", id: `${rpc.id}-other`, ok: true, result: {} })
    expect((await client.closed).code).toBe(DAEMON_CLOSE.BAD_FRAME)
    await expect(pending).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.OFFLINE })
  })
})

describe("流", () => {
  let h: HubFixture

  beforeAll(async () => { h = await startHub() })
  afterAll(async () => { await h?.close() })

  it("正常流：spawned → stdout → exit，换行由接入层补回", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h, {
      agent: { command: process.execPath, args: ["-e", "process.stdout.write('hello-line\\n')"] },
    })
    const progress = recordingSink()
    const transport = h.hub.openStream(nodeId, { preset: "deepseek", cwd: h.dir }, progress.sink)
    expect(transport).not.toBeNull()
    await waitUntil(() => progress.events.includes("exit"), 10_000, "agent 退出")
    expect(progress.lines.join("")).toBe("hello-line\n")
    expect(progress.exits).toEqual([{ code: 0, signal: null }])
    expect(streamOpenFrames(daemon)).toEqual([expect.objectContaining({ preset: "deepseek", cwd: h.dir })])
    expect(transport!.write("after-exit\n")).toBe(false)
    daemon.close()
  })

  it.each([false, true])("探测占满时只给声明任务优先的节点预留一个真实任务，协商 %s", async supported => {
    const pair = h.pairings.create(10, { name: "队列测试" })
    const client = raw(h.url, `Pair ${pair.code}`)
    await client.opened
    await waitFrame(client, frame => frame.t === "paired")
    send(client.ws, { ...fakeHello({ maxStreams: 1 }), ...(supported ? { taskPriority: true } : {}) })
    const { nodeId } = await waitFrame(client, frame => frame.t === "welcome")
    const open = (probe?: true) => h.hub.openStream(nodeId, { preset: "codex", cwd: h.dir, probe }, recordingSink().sink)
    expect(open(true)).not.toBeNull()
    expect(() => open(true)).toThrow(DAEMON_RPC_ERROR.HOST_BUSY)
    if (supported) expect(open()).not.toBeNull()
    expect(() => open()).toThrow(DAEMON_RPC_ERROR.HOST_BUSY)
    client.ws.close()
  })

  it("尊重本机并发上限，运行时过载回答 host_busy，释放名额后可以重试", async () => {
    const { daemon, nodeId } = await pairDaemon(h, { streamMode: "hold", maxStreams: 1 })
    const errors: Array<string | undefined> = []
    const open = () => h.hub.openStream(nodeId, { preset: "zcode", cwd: h.dir },
      { ...recordingSink().sink, spawnFailed: code => { errors.push(code) } })
    expect(open()).not.toBeNull()
    expect(h.hub.isFull(nodeId)).toBe(true)
    expect(open).toThrow(DAEMON_RPC_ERROR.HOST_BUSY)
    const frame = await daemon.waitFor(f => f.t === "stream.open")
    if (frame.t !== "stream.open") throw Error("unexpected frame")
    daemon.send({ t: "stream.failed", streamId: frame.streamId, error: { code: "too_many_streams" } })
    await waitUntil(() => !h.hub.isFull(nodeId))
    expect(errors).toEqual(["acp_host_busy"])
    expect(open()).not.toBeNull()
    daemon.close()
  })

  it("stream.failed(spawn_failed) 让连接以 spawnFailed 结束", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h, { streamMode: "fail" })
    const progress = recordingSink()
    const transport = h.hub.openStream(nodeId, { preset: "zcode", cwd: h.dir }, progress.sink)!
    await waitUntil(() => progress.events.includes("spawnFailed"), 5_000, "spawnFailed")
    expect(progress.events).not.toContain("exit")
    expect(transport.write("x")).toBe(false)
    daemon.close()
  })

  it("stream.failed(frame_too_large) 让连接以 frameTooLarge 结束", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h, { streamMode: "frame-too-large" })
    const progress = recordingSink()
    h.hub.openStream(nodeId, { preset: "codeagent", cwd: h.dir }, progress.sink)
    await waitUntil(() => progress.events.includes("frameTooLarge"), 5_000, "frameTooLarge")
    daemon.close()
  })

  it("四台电脑并行承载 128 条 Codex 流，单机满载后取消并补位，其他节点不受影响", { timeout: 30_000 }, async () => {
    const nodes: PairedDaemon[] = []
    try {
      for (let i = 0; i < 4; i++) nodes.push(await pairDaemon(h, { streamMode: "hold" }))
      const exited = recordingSink()
      const open = (id: string) => h.hub.openStream(id, { preset: "codex", cwd: h.dir }, exited.sink)!
      const streams = nodes.map(({ nodeId }) => Array.from({ length: DAEMON_MAX_STREAMS }, () => open(nodeId)))
      await Promise.all(nodes.map(({ daemon }) => waitUntil(() => streamOpenFrames(daemon).length === DAEMON_MAX_STREAMS)))
      for (const { nodeId, daemon } of nodes) {
        expect(streamOpenFrames(daemon).every(f => f.preset === "codex")).toBe(true)
        expect(() => open(nodeId)).toThrow(DAEMON_RPC_ERROR.HOST_BUSY)
      }
      streams[0]![0]!.kill()
      const first = nodes[0]!
      await waitUntil(() => !h.hub.isFull(first.nodeId))
      expect(nodes.slice(1).every(n => h.hub.isFull(n.nodeId))).toBe(true)
      streams[0]![0] = open(first.nodeId)
      expect(h.hub.isFull(first.nodeId)).toBe(true)
      for (const stream of streams.flat()) stream.kill()
      await waitUntil(() => exited.exits.length === nodes.length * DAEMON_MAX_STREAMS + 1)
      for (const { nodeId } of nodes) {
        for (let i = 0; i < DAEMON_MAX_STREAMS; i++) expect(open(nodeId)).toBeTruthy()
      }
    } finally { for (const { daemon } of nodes) daemon.close() }
  })

  it("单节点最多 32 条流，第 33 条给出可区分的 daemon_host_busy", { timeout: 60_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h, { streamMode: "hold" })
    const transports: AcpTransport[] = []
    for (let index = 0; index < DAEMON_MAX_STREAMS; index += 1) {
      const transport = h.hub.openStream(nodeId, { preset: "zcode", cwd: h.dir }, recordingSink().sink)
      expect(transport).not.toBeNull()
      transports.push(transport!)
    }
    expect(h.hub.isFull(nodeId)).toBe(true)
    expect(() => h.hub.openStream(nodeId, { preset: "zcode", cwd: h.dir }, recordingSink().sink)).toThrow(DAEMON_RPC_ERROR.HOST_BUSY)
    await waitUntil(() => streamOpenFrames(daemon).length === DAEMON_MAX_STREAMS, 5_000, "32 条 stream.open")
    expect(streamOpenFrames(daemon)).toHaveLength(DAEMON_MAX_STREAMS)

    // stdin 原样转发；大块写入不截断。
    const payload = `${"a".repeat(512 * 1024)}\n`
    expect(transports[0]!.write(payload)).toBe(true)
    await waitUntil(() => daemon.frames.some((frame) => frame.t === "stream.stdin" && frame.data === payload), 5_000, "stdin 帧")
    daemon.close()
  })

  it("endInput / terminate / kill 分别发出 stdin.end 与 force=false/true 的 kill", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h, { streamMode: "hold" })
    const first = h.hub.openStream(nodeId, { preset: "zcode", cwd: h.dir }, recordingSink().sink)!
    const second = h.hub.openStream(nodeId, { preset: "zcode", cwd: h.dir }, recordingSink().sink)!
    first.endInput()
    first.terminate()
    second.kill()
    await waitUntil(() => daemon.frames.some((frame) => frame.t === "stream.kill" && frame.force === false), 2_000, "force=false")
    await waitUntil(() => daemon.frames.some((frame) => frame.t === "stream.kill" && frame.force === true), 2_000, "force=true")
    await waitUntil(() => daemon.frames.some((frame) => frame.t === "stream.stdin.end"), 2_000, "stdin.end")
    daemon.close()
  })

  it("节点断开时结束全部流（exit null/null）", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h, { streamMode: "hold" })
    const progress = recordingSink()
    const transport = h.hub.openStream(nodeId, { preset: "zcode", cwd: h.dir }, progress.sink)!
    daemon.close()
    await waitUntil(() => progress.events.includes("exit"), 5_000, "流结束")
    expect(progress.exits).toEqual([{ code: null, signal: null }])
    expect(transport.write("x")).toBe(false)
  })

  it("离线节点开流返回 null", async () => {
    expect(h.hub.openStream("missing", { preset: "zcode", cwd: h.dir }, recordingSink().sink)).toBeNull()
  })
})

it.each(["macos", "linux"] as const)("%s 只向声明支持升级的节点推送对应的脚本包", async name => {
  const h = await startHub({ automatic: () => true })
  try {
    const os = { name, release: "1", arch: "arm64" }
    const old = await pairDaemon(h, { os })
    const next = await pairDaemon(h, { os, posixUpdate: true })
    h.hub.checkUpdates()
    expect(h.hub.nodeStatus(old.nodeId).update).toBeNull()
    expect(() => h.hub.startUpdate(old.nodeId)).toThrow("daemon_release_unavailable")
    const offer = await next.daemon.waitFor(frame => frame.t === "update.offer")
    expect(offer).toMatchObject({ version: "0.3.0", size: 5 })
    next.daemon.send({ t: "update.accept", version: "0.3.0" })
    await next.daemon.waitFor(frame => frame.t === "update.done")
    expect(chunkFrames(next.daemon)[0]?.data).toBe(Buffer.from("posix").toString("base64"))
    old.daemon.close()
    next.daemon.close()
  } finally { await h.close() }
})

it("自动升级尊重开关、延后忙碌电脑且不降级", async () => {
  let enabled = false
  let now = Date.now()
  const h = await startHub({ automatic: () => enabled, now: () => now })
  try {
    const old = await pairDaemon(h, { streamMode: "hold" })
    const newer = await pairDaemon(h, { daemonVersion: "0.10.0" })
    h.hub.openStream(old.nodeId, { preset: "codex", cwd: h.dir }, recordingSink().sink)!
    enabled = true
    h.hub.checkUpdates()
    expect(h.hub.nodeStatus(old.nodeId).update).toBeNull()
    const open = await old.daemon.waitFor<Extract<PlatformFrame, { t: "stream.open" }>>(frame => frame.t === "stream.open")
    old.daemon.send({ t: "stream.exit", streamId: open.streamId, code: 0, signal: null })
    now += 300_000
    await waitUntil(() => { h.hub.checkUpdates(); return !!h.hub.nodeStatus(old.nodeId).update }, 2000, "自动升级")
    expect(h.hub.nodeStatus(newer.nodeId).update).toBeNull()
    expect(() => h.hub.startUpdate(newer.nodeId)).toThrow("daemon_up_to_date")
    old.daemon.close()
    newer.daemon.close()
  } finally { await h.close() }
})

describe("升级推送", () => {
  let h: HubFixture

  beforeAll(async () => { h = await startHub() })
  afterAll(async () => { await h?.close() })

  it("offer → accept → 分块 → done → applied：签名与分块一致；新连接上报同一版本后才算成功", { timeout: 30_000 }, async () => {
    const { daemon, nodeId, token } = await pairDaemon(h)
    h.hub.startUpdate(nodeId)
    expect(h.hub.nodeStatus(nodeId).update).toMatchObject({ state: "offering", version: "0.2.0" })
    expect(h.hub.upgradeOutcome(nodeId)).toBeNull()
    const offer = await daemon.waitFor<Extract<PlatformFrame, { t: "update.offer" }>>((frame) => frame.t === "update.offer")
    expect(offer).toMatchObject({ version: "0.2.0", size: h.release!.size, sha256: h.release!.sha256, chunkSize: 256 * 1024 })
    const publicKey = createPublicKey({ key: Buffer.from(h.nodes.signing().publicKey, "base64"), format: "der", type: "spki" })
    expect(verify(null, daemonUpdatePayload(offer.version, offer.sha256, offer.size), publicKey, Buffer.from(offer.signature, "hex"))).toBe(true)

    daemon.send({ t: "update.accept", version: offer.version })
    const done = await daemon.waitFor<Extract<PlatformFrame, { t: "update.done" }>>((frame) => frame.t === "update.done")
    const chunks = chunkFrames(daemon)
    expect(chunks).toHaveLength(Math.ceil(h.releaseBytes!.length / (256 * 1024)))
    expect(chunks.map((chunk) => chunk.seq)).toEqual(chunks.map((_, index) => index))
    const received = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.data, "base64")))
    expect(received.equals(h.releaseBytes!)).toBe(true)
    expect(createHash("sha256").update(received).digest("hex")).toBe(h.release!.sha256)

    // 进度帧不影响协商。update.applied 只表示文件已替换：状态停在 applying，等新版本进程连上来确认。
    daemon.send({ t: "update.progress", transferId: done.transferId, received: 1 })
    daemon.send({ t: "update.applied", version: offer.version })
    await waitUntil(() => h.hub.upgradeOutcome(nodeId)?.state === "applying", 5_000, "等待新连接确认")
    expect(h.hub.upgradeOutcome(nodeId)).toMatchObject({ state: "applying", version: "0.2.0", reason: null })
    expect(h.hub.nodeStatus(nodeId).update).toMatchObject({ state: "applying", version: "0.2.0" })

    // 新版本进程连上来上报版本：以这条连接为准记为成功。
    const upgraded = await FakeDaemon.connect({ url: h.url, token, daemonVersion: "0.2.0" })
    await upgraded.waitFor((frame) => frame.t === "welcome")
    await waitUntil(() => h.hub.upgradeOutcome(nodeId)?.state === "succeeded", 5_000, "升级完成")
    expect(h.hub.upgradeOutcome(nodeId)).toMatchObject({ state: "succeeded", version: "0.2.0", reason: null })
    upgraded.close()
    daemon.close()
  })

  it("Daemon 拒绝后状态为 failed 并带原因", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h)
    h.hub.startUpdate(nodeId)
    const offer = await daemon.waitFor<Extract<PlatformFrame, { t: "update.offer" }>>((frame) => frame.t === "update.offer")
    daemon.send({ t: "update.decline", version: offer.version, reason: "busy" })
    await waitUntil(() => h.hub.nodeStatus(nodeId).update?.state === "failed", 5_000, "升级失败")
    expect(h.hub.nodeStatus(nodeId).update).toMatchObject({ state: "failed", version: "0.2.0", reason: "busy" })
    // 协议约定的机器码原样进视图，页面据此给出「正在执行其他任务」的说明。
    expect(h.hub.upgradeOutcome(nodeId)).toMatchObject({ state: "failed", version: "0.2.0", reason: "busy" })
    daemon.close()
  })

  it("Daemon 应用失败后状态为 failed 并带原因", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h)
    h.hub.startUpdate(nodeId)
    const offer = await daemon.waitFor<Extract<PlatformFrame, { t: "update.offer" }>>((frame) => frame.t === "update.offer")
    daemon.send({ t: "update.accept", version: offer.version })
    await daemon.waitFor((frame) => frame.t === "update.done")
    daemon.send({ t: "update.failed", version: offer.version, reason: "hash mismatch" })
    await waitUntil(() => h.hub.nodeStatus(nodeId).update?.state === "failed", 5_000, "升级失败")
    expect(h.hub.nodeStatus(nodeId).update).toMatchObject({ state: "failed", reason: "hash mismatch" })
    // 不是约定机器码的文本只进日志，视图里归到 failed。
    expect(h.hub.upgradeOutcome(nodeId)).toMatchObject({ state: "failed", version: "0.2.0", reason: "failed" })
    daemon.close()
  })

  it("Daemon 送回约定机器码（如 apply_failed）时视图里保留该码", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h)
    h.hub.startUpdate(nodeId)
    const offer = await daemon.waitFor<Extract<PlatformFrame, { t: "update.offer" }>>((frame) => frame.t === "update.offer")
    daemon.send({ t: "update.accept", version: offer.version })
    await daemon.waitFor((frame) => frame.t === "update.done")
    daemon.send({ t: "update.failed", version: offer.version, reason: "apply_failed" })
    await waitUntil(() => h.hub.upgradeOutcome(nodeId)?.state === "failed", 5_000, "升级失败")
    expect(h.hub.upgradeOutcome(nodeId)).toMatchObject({ state: "failed", version: "0.2.0", reason: "apply_failed" })
    daemon.close()
  })

  it("Daemon 送回的拒绝原因含控制字符时日志与视图都只保留干净文本", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h)
    h.hub.startUpdate(nodeId)
    const offer = await daemon.waitFor<Extract<PlatformFrame, { t: "update.offer" }>>((frame) => frame.t === "update.offer")
    daemon.send({ t: "update.decline", version: offer.version, reason: "bad\u0001\nreason" })
    await waitUntil(() => h.hub.nodeStatus(nodeId).update?.state === "failed", 5_000, "升级失败")
    expect(h.hub.nodeStatus(nodeId).update).toMatchObject({ state: "failed", reason: "declined" })
    expect(h.hub.upgradeOutcome(nodeId)).toMatchObject({ state: "failed", reason: "declined" })
    daemon.close()
  })

  it("Daemon 送回的拒绝原因不是约定机器码时，视图里只保留大类码", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h)
    h.hub.startUpdate(nodeId)
    const offer = await daemon.waitFor<Extract<PlatformFrame, { t: "update.offer" }>>((frame) => frame.t === "update.offer")
    daemon.send({ t: "update.decline", version: offer.version, reason: "C:\\Users\\somebody\\secret" })
    await waitUntil(() => h.hub.upgradeOutcome(nodeId)?.state === "failed", 5_000, "升级失败")
    // 日志层面的 update.reason 保留原文便于排查；节点视图里不出现 Daemon 送回的自由文本。
    expect(h.hub.nodeStatus(nodeId).update).toMatchObject({ state: "failed", reason: "C:\\Users\\somebody\\secret" })
    expect(h.hub.upgradeOutcome(nodeId)).toMatchObject({ state: "failed", reason: "declined" })
    daemon.close()
  })

  it("有活动流时拒绝升级（daemon_busy），流结束后可以再发起", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h, { streamMode: "hold" })
    expect(h.hub.openStream(nodeId, { preset: "zcode", cwd: h.dir }, recordingSink().sink)).not.toBeNull()
    const open = await daemon.waitFor<Extract<PlatformFrame, { t: "stream.open" }>>((frame) => frame.t === "stream.open")
    expect(() => h.hub.startUpdate(nodeId)).toThrow(DAEMON_RPC_ERROR.BUSY)
    expect(h.hub.upgradeOutcome(nodeId)).toBeNull()

    // 流结束后不再拦截。
    daemon.send({ t: "stream.exit", streamId: open.streamId, code: 0, signal: null })
    await waitUntil(() => !h.hub.isFull(nodeId) && h.hub.nodeStatus(nodeId).online, 2_000, "流结束")
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(() => h.hub.startUpdate(nodeId)).not.toThrow()
    daemon.close()
  })

  it("重复发起返回 daemon_busy；已是最新版本返回 daemon_up_to_date", { timeout: 30_000 }, async () => {
    const { daemon, nodeId } = await pairDaemon(h)
    h.hub.startUpdate(nodeId)
    expect(() => h.hub.startUpdate(nodeId)).toThrow("daemon_busy")
    await daemon.waitFor((frame) => frame.t === "update.offer")

    const { daemon: current, nodeId: currentNode } = await pairDaemon(h, { daemonVersion: "0.2.0" })
    expect(() => h.hub.startUpdate(currentNode)).toThrow("daemon_up_to_date")
    current.close()
    daemon.close()
  })

  it("节点不在线返回 daemon_offline", async () => {
    expect(() => h.hub.startUpdate("missing")).toThrow("daemon_offline")
  })
})

describe("升级条件与超时", () => {
  it("没有安装包时 startUpdate 报 daemon_release_unavailable", { timeout: 30_000 }, async () => {
    const h = await startHub({ release: null })
    try {
      const { daemon, nodeId } = await pairDaemon(h)
      expect(() => h.hub.startUpdate(nodeId)).toThrow("daemon_release_unavailable")
      expect(daemon.welcome?.release).toBeNull()
      daemon.close()
    } finally {
      await h.close()
    }
  })

  it("Daemon 不应答 accept 时按注入超时失败并标记 failed", { timeout: 30_000 }, async () => {
    const h = await startHub({ updateAcceptTimeoutMs: 80 })
    try {
      const { daemon, nodeId } = await pairDaemon(h)
      h.hub.startUpdate(nodeId)
      await daemon.waitFor((frame) => frame.t === "update.offer")
      await waitUntil(() => h.hub.nodeStatus(nodeId).update?.state === "failed", 5_000, "升级协商超时")
      expect(h.hub.nodeStatus(nodeId).update).toMatchObject({ state: "failed", reason: "timeout" })
      expect(h.hub.upgradeOutcome(nodeId)).toMatchObject({ state: "failed", version: "0.2.0", reason: "timeout" })
      daemon.close()
    } finally {
      await h.close()
    }
  })

  it("Daemon 接收分块后不应答 applied 时按注入超时失败", { timeout: 30_000 }, async () => {
    const h = await startHub({ updateApplyTimeoutMs: 80 })
    try {
      const { daemon, nodeId } = await pairDaemon(h)
      h.hub.startUpdate(nodeId)
      const offer = await daemon.waitFor<Extract<PlatformFrame, { t: "update.offer" }>>((frame) => frame.t === "update.offer")
      daemon.send({ t: "update.accept", version: offer.version })
      await daemon.waitFor((frame) => frame.t === "update.done")
      await waitUntil(() => h.hub.nodeStatus(nodeId).update?.state === "failed", 5_000, "升级应用超时")
      expect(h.hub.nodeStatus(nodeId).update).toMatchObject({ state: "failed", reason: "timeout" })
      daemon.close()
    } finally {
      await h.close()
    }
  })

  it("applied 后等不到目标版本的连接：确认超时记为 failed(confirm_timeout)", { timeout: 30_000 }, async () => {
    const h = await startHub({ updateConfirmTimeoutMs: 80 })
    try {
      const { daemon, nodeId } = await pairDaemon(h)
      h.hub.startUpdate(nodeId)
      const offer = await daemon.waitFor<Extract<PlatformFrame, { t: "update.offer" }>>((frame) => frame.t === "update.offer")
      daemon.send({ t: "update.accept", version: offer.version })
      await daemon.waitFor((frame) => frame.t === "update.done")
      daemon.send({ t: "update.applied", version: offer.version })
      await waitUntil(() => h.hub.upgradeOutcome(nodeId)?.state === "failed", 5_000, "确认超时")
      expect(h.hub.upgradeOutcome(nodeId)).toMatchObject({ state: "failed", version: "0.2.0", reason: "confirm_timeout" })
      daemon.close()
    } finally {
      await h.close()
    }
  })

  it("applied 后旧版本重连不误判失败，目标版本连上才成功", { timeout: 30_000 }, async () => {
    const h = await startHub({ updateConfirmTimeoutMs: 1_000 })
    try {
      const { daemon, nodeId, token } = await pairDaemon(h)
      h.hub.startUpdate(nodeId)
      const offer = await daemon.waitFor<Extract<PlatformFrame, { t: "update.offer" }>>((frame) => frame.t === "update.offer")
      daemon.send({ t: "update.accept", version: offer.version })
      await daemon.waitFor((frame) => frame.t === "update.done")
      daemon.send({ t: "update.applied", version: offer.version })
      await waitUntil(() => h.hub.upgradeOutcome(nodeId)?.state === "applying", 5_000, "等待确认")

      // 旧进程因网络抖动重连：版本不同，继续等待，不立刻判失败。
      const stale = await FakeDaemon.connect({ url: h.url, token, daemonVersion: "0.1.0" })
      await stale.waitFor((frame) => frame.t === "welcome")
      expect(h.hub.upgradeOutcome(nodeId)?.state).toBe("applying")

      // 新版本进程连上：记为成功。
      const upgraded = await FakeDaemon.connect({ url: h.url, token, daemonVersion: "0.2.0" })
      await upgraded.waitFor((frame) => frame.t === "welcome")
      await waitUntil(() => h.hub.upgradeOutcome(nodeId)?.state === "succeeded", 6_000, "升级完成")
      expect(h.hub.upgradeOutcome(nodeId)).toMatchObject({ state: "succeeded", version: "0.2.0" })
      upgraded.close()
      stale.close()
    } finally {
      await h.close()
    }
  })

  it("新版本连上后又退出、旧进程回滚重连并告知 rolledBack：已记成功的升级改为 failed(rolled_back)", { timeout: 30_000 }, async () => {
    const h = await startHub({ updateConfirmTimeoutMs: 1_000 })
    try {
      const { daemon, nodeId, token } = await pairDaemon(h)
      h.hub.startUpdate(nodeId)
      const offer = await daemon.waitFor<Extract<PlatformFrame, { t: "update.offer" }>>((frame) => frame.t === "update.offer")
      daemon.send({ t: "update.accept", version: offer.version })
      await daemon.waitFor((frame) => frame.t === "update.done")
      daemon.send({ t: "update.applied", version: offer.version })
      const upgraded = await FakeDaemon.connect({ url: h.url, token, daemonVersion: "0.2.0" })
      await upgraded.waitFor((frame) => frame.t === "welcome")
      await waitUntil(() => h.hub.upgradeOutcome(nodeId)?.state === "succeeded", 6_000, "升级完成")
      upgraded.close()

      // 新版本没活过健康窗口：旧进程把文件回滚后用旧版本重连，hello 告知被回滚的版本。
      const rolledBack = raw(h.url, `Bearer ${token}`)
      await rolledBack.opened
      send(rolledBack.ws, { ...fakeHello(), rolledBack: { version: "0.2.0", reason: "replacement_exited" } })
      await waitFrame(rolledBack, (frame) => frame.t === "welcome")
      expect(h.hub.upgradeOutcome(nodeId)).toMatchObject({ state: "failed", version: "0.2.0", reason: "rolled_back" })
      rolledBack.ws.close()

      // 版本对不上的告知不碰记录（之后又发起过别的升级时，旧进程迟到的告知不能改写它）。
      const unrelated = raw(h.url, `Bearer ${token}`)
      await unrelated.opened
      send(unrelated.ws, { ...fakeHello(), rolledBack: { version: "9.9.9", reason: "replacement_exited" } })
      await waitFrame(unrelated, (frame) => frame.t === "welcome")
      expect(h.hub.upgradeOutcome(nodeId)).toMatchObject({ state: "failed", version: "0.2.0", reason: "rolled_back" })
      unrelated.ws.close()
    } finally {
      await h.close()
    }
  })

  it("hello 的 rolledBack 字段非法时以 4004 关闭", { timeout: 30_000 }, async () => {
    const h = await startHub()
    try {
      const { daemon, token } = await pairDaemon(h)
      for (const rolledBack of ["0.2.0", { version: "0.2.0" }, { version: "0.2.0", reason: "bad\nreason" }]) {
        const bad = raw(h.url, `Bearer ${token}`)
        await bad.opened
        send(bad.ws, { ...fakeHello(), rolledBack })
        expect((await bad.closed).code).toBe(DAEMON_CLOSE.BAD_FRAME)
      }
      daemon.close()
    } finally {
      await h.close()
    }
  })
})

describe("鉴权失败计数", () => {
  it("窗口外的来源被清理；来源数超限时淘汰最旧的来源", () => {
    const failures = new DaemonAuthFailures(1, 60_000, 8)
    failures.record("a", 0)
    expect(failures.blocked("a", 0)).toBe(true)
    failures.sweep(60_001)
    expect(failures.blocked("a", 60_001)).toBe(false)

    for (let index = 0; index < 10; index += 1) failures.record(`s${index}`, 0)
    expect(failures.blocked("s0", 0)).toBe(false)
    expect(failures.blocked("s9", 0)).toBe(true)
  })

  it("窗口过后同一来源可以重新握手", { timeout: 30_000 }, async () => {
    let clock = 1_000_000
    const h = await startHub({ now: () => clock, pingIntervalMs: 20 })
    try {
      for (let index = 0; index < 10; index += 1) {
        const client = raw(h.url, "Pair ZZZZZZ-ZZZZZZ")
        expect((await client.closed).code).toBe(DAEMON_CLOSE.UNAUTHORIZED)
      }
      const blocked = raw(h.url, "Pair ZZZZZZ-ZZZZZZ")
      await expect(blocked.opened).rejects.toThrow()

      // 时间窗过去后 sweep 清掉失败记录：新连接重新走完握手，再按未知配对码拒绝。
      clock += 60_001
      await new Promise((resolve) => setTimeout(resolve, 100))
      const allowed = raw(h.url, "Pair ZZZZZZ-ZZZZZZ")
      void allowed.opened.catch(() => { /* 关闭码由 closed 断言 */ })
      expect((await allowed.closed).code).toBe(DAEMON_CLOSE.UNAUTHORIZED)
    } finally {
      await h.close()
    }
  })
})

describe("离线回调与关闭", () => {
  it("onOffline 抛错时连接仍能正常退役，进程不抛出", { timeout: 30_000 }, async () => {
    const h = await startHub({
      onOffline: () => {
        // 模拟 Windows 上杀软 / 索引器占用文件时 rename 抛出的 EPERM。
        const error = new Error("synthetic EPERM") as NodeJS.ErrnoException
        error.code = "EPERM"
        throw error
      },
    })
    try {
      const { daemon, nodeId } = await pairDaemon(h)
      daemon.close()
      await waitUntil(() => !h.hub.isOnline(nodeId), 5_000, "节点退役")
      expect(h.hub.nodeStatus(nodeId)).toEqual({ online: false, hello: null, connectedAt: null, lastSeenAt: null, update: null })
    } finally {
      await h.close()
    }
  })

  it("无响应的 Daemon 在 2 秒宽限后被强制断开，停机不被拖住", { timeout: 15_000 }, async () => {
    const h = await startHub()
    try {
      const { daemon } = await pairDaemon(h)
      // 暂停客户端套接字：关闭帧永远不读，模拟无响应的 Daemon。
      ;(daemon.ws as unknown as { _socket: { pause(): void } })._socket.pause()
      const started = Date.now()
      await h.hub.close()
      const elapsed = Date.now() - started
      expect(elapsed).toBeGreaterThanOrEqual(1_500)
      expect(elapsed).toBeLessThan(10_000)
    } finally {
      await h.close()
    }
  })
})

it("模型变化仅使对应节点和预设的目录失效，重连时重新取基准", async () => {
  const h = await startHub()
  try {
    const { daemon, nodeId } = await pairDaemon(h, { modelChanges: true })
    expect(daemon.welcome?.modelChanges).toBe(true)
    const initial = h.hub.modelRevision(nodeId, "codex")
    daemon.send({ t: "models.changed", preset: "codex" })
    await waitUntil(() => h.hub.modelRevision(nodeId, "codex") !== initial)
    expect(h.hub.modelRevision(nodeId, "zcode")).toBe(initial)
    daemon.close()
    await waitUntil(() => !h.hub.isOnline(nodeId))
    expect(h.hub.modelRevision(nodeId, "codex")).toBeUndefined()
  } finally { await h.close() }
})

it.each(["windows","macos","linux"] as const)("%s 传输等待对应分块确认，慢连接仍可读取文件", async name => {
  const h = await startHub({ automatic: () => true })
  try {
    const {daemon,nodeId} = await pairDaemon(h, {
      os: { name, release:"1", arch:"x64" }, posixUpdate:true, autoPong:false,
      onRpc: () => ({ok:true, result:{size:3,data:"YWJj"}}),
    })
    const markers: Buffer[] = []
    daemon.ws.on("ping", data => { if (data.length) markers.push(data) })
    h.hub.checkUpdates()
    const offer = await daemon.waitFor<Extract<PlatformFrame, {t:"update.offer"}>>(frame => frame.t === "update.offer")
    daemon.send({t:"update.accept",version:offer.version})
    await daemon.waitFor(frame => frame.t === "update.chunk")
    const status = () => h.hub.nodeStatus(nodeId).update
    expect(status()).toMatchObject({state:"transferring",received:0,total:offer.size})
    await waitUntil(() => markers.length === 1, 1000, "首块已发送")
    daemon.ws.pong("unrelated")
    const read = () => h.hub.rpc(nodeId,"workspace",{action:"read",root:h.dir,path:"report.txt",offset:0},1500)
    expect(await read()).toMatchObject({size:3})
    expect(chunkFrames(daemon)).toHaveLength(1)
    expect(status()?.received).toBe(0)
    daemon.ws.pong(markers[0]!)
    if (name === "windows") {
      await waitUntil(() => markers.length === 2, 1000, "第二块")
      expect(status()).toMatchObject({state:"transferring",received:262144})
      daemon.ws.pong(markers[1]!)
      await waitUntil(() => markers.length === 3, 1000, "尾块")
      daemon.ws.pong(markers[2]!)
    }
    await daemon.waitFor(frame => frame.t === "update.done")
    expect(status()?.state).toBe("applying")
    await expect(read()).rejects.toThrow(DAEMON_RPC_ERROR.BUSY)
    daemon.close()
  } finally { await h.close() }
})

it("分块确认超时会中止传输，保留原版本连接和工作空间访问", async () => {
  const h = await startHub({updateChunkTimeoutMs:100})
  try {
    const {daemon,nodeId} = await pairDaemon(h, {
      autoPong:false, onRpc:()=>({ok:true,result:{entries:[]}}),
    })
    h.hub.startUpdate(nodeId)
    await daemon.waitFor(frame => frame.t === "update.offer")
    daemon.send({t:"update.accept",version:"0.2.0"})
    await daemon.waitFor(frame => frame.t === "update.abort")
    expect(h.hub.upgradeOutcome(nodeId)).toMatchObject({state:"failed",reason:"timeout"})
    expect(daemon.frames.some(frame => frame.t === "update.done")).toBe(false)
    await expect(h.hub.rpc(nodeId,"workspace",{action:"list",root:h.dir,path:"",offset:0},1000))
      .resolves.toMatchObject({entries:[]})
    daemon.close()
  } finally { await h.close() }
})

it.each(["windows", "macos", "linux"] as const)("%s 低速连接切换到 HTTP，只有本轮确认后才可安装", async (name) => {
  const h = await startHub({ automatic: () => true })
  try {
    const { daemon, nodeId } = await pairDaemon(h, {
      os: { name, release: "1", arch: "x64" },
      posixUpdate: true,
      autoPong: false,
    })
    h.hub.checkUpdates()
    const offer = await daemon.waitFor<Extract<PlatformFrame, { t: "update.offer" }>>((f) => f.t === "update.offer")
    daemon.send({ t: "update.accept", version: offer.version, http: true })
    const first = await daemon.waitFor<Extract<PlatformFrame, { t: "update.chunk" }>>((f) => f.t === "update.chunk")
    expect(Buffer.from(first.data, "base64").length).toBeLessThanOrEqual(32768)
    const pull = await daemon.waitFor<Extract<PlatformFrame, { t: "update.pull" }>>((f) => f.t === "update.pull")
    expect(pull.transferId).toBe(first.transferId)
    daemon.send({ t: "update.ready", transferId: "stale" })
    daemon.send({ t: "update.progress", transferId: pull.transferId, received: offer.size - 1 })
    await waitUntil(() => h.hub.nodeStatus(nodeId).update?.received === offer.size - 1)
    expect(daemon.frames.some((f) => f.t === "update.done")).toBe(false)
    daemon.send({ t: "update.ready", transferId: pull.transferId })
    await daemon.waitFor((f) => f.t === "update.done")
    expect(chunkFrames(daemon)).toHaveLength(1)
    daemon.close()
  } finally {
    await h.close()
  }
})

it("HTTPS 失败后沿用同一轮 WebSocket 前缀，后续分块无重复或缺漏", async () => {
  const h = await startHub({ automatic: () => true })
  try {
    const { daemon } = await pairDaemon(h, { autoPong: false })
    let first = true
    daemon.ws.on("ping", (data) => {
      if (!data.length) return
      if (!first) daemon.ws.pong(data)
      first = false
    })
    h.hub.checkUpdates()
    const offer = await daemon.waitFor<Extract<PlatformFrame, { t: "update.offer" }>>((f) => f.t === "update.offer")
    daemon.send({ t: "update.accept", version: offer.version, http: true })
    const pull = await daemon.waitFor<Extract<PlatformFrame, { t: "update.pull" }>>((f) => f.t === "update.pull")
    daemon.send({ t: "update.resume", transferId: pull.transferId })
    await daemon.waitFor((f) => f.t === "update.done")
    const received = Buffer.concat(chunkFrames(daemon).map((f) => Buffer.from(f.data, "base64")))
    expect(received.equals(h.releaseBytes!)).toBe(true)
    daemon.close()
  } finally {
    await h.close()
  }
})

it("isolates ownership probes across scopes, deadlines and socket generations", async () => {
  let now = Date.now()
  const h = await startHub({ now: () => now })
  try {
    const { daemon, nodeId, token } = await pairDaemon(h)
    const q = { conversationId: randomUUID(), ownerId: 101, agentId: "test", hostId: "demo",
      preset: "zcode" as const, cwd: "/fixture", scope: "a".repeat(64) }
    const read = () => h.hub.sessionOwnership(nodeId, q)
    expect(read()).toBeUndefined()
    const connect = async () => {
      const client = raw(h.url, `Bearer ${token}`)
      await client.opened
      send(client.ws, { ...fakeHello(), turns: true, sessionOwnership: true })
      expect(await waitFrame(client, f => f.t === "welcome")).toMatchObject({ sessionOwnership: true })
      return client
    }
    const c = await connect()
    await daemon.waitClosed()
    for (let i = 0; i < 100; i++) expect(read()).toBe("checking")
    const probe = await waitFrame(c, f => f.t === "session.check")
    const reply = { t: "session.state", id: probe.id, scope: q.scope, state: "changed" }
    send(c.ws, { ...reply, scope: "b".repeat(64), state: "ready" })
    send(c.ws, { ...reply, state: "ready", text: "invalid" })
    send(c.ws, reply)
    send(c.ws, { ...reply, state: "ready" })
    await waitUntil(() => read() === "changed")
    expect(c.frames.filter(f => f.t === "session.check")).toHaveLength(1)
    now += 7000
    expect(read()).toBe("checking")
    const late = await waitFrame(c, f => f.t === "session.check" && f.id !== probe.id)
    now += 5100
    send(c.ws, { ...reply, id: late.id, state: "ready" })
    expect(read()).toBe("checking")
    const fresh = await waitFrame(c, f => f.t === "session.check" && f.id !== probe.id && f.id !== late.id)
    send(c.ws, { ...reply, id: fresh.id })
    await waitUntil(() => read() === "changed")
    const other = await connect()
    expect(read()).toBe("checking")
    send(other.ws, { ...reply, id: fresh.id, state: "ready" })
    const current = await waitFrame(other, f => f.t === "session.check")
    send(other.ws, { ...reply, id: current.id, state: "desktop" })
    await waitUntil(() => read() === "desktop")
    other.close()
  } finally { await h.close() }
})

it("遥测按连接递增，拒绝越界、时钟异常、计数器倒退和额外字段，旧读数不能续期", async () => {
  let now = Date.now()
  const h = await startHub({ now: () => now })
  try {
    const { token, nodeId } = await pairDaemon(h)
    const c = raw(h.url, `Bearer ${token}`)
    await c.opened
    send(c.ws, { ...fakeHello(), turns: true, telemetry: true, controlV1: true })
    const { controlV1: session, generation } = await waitFrame(c, f => f.t === "welcome")
    const read = () => h.hub.overview(nodeId, generation)
    const sample = { t: "telemetry", session, seq: 1, sampledAt: now, running: 1, queued: 0, streams: 0,
      maxStreams: 3, rpcBusy: false, rssMiB: 87, uptimeSec: 100, completed: 2, failed: 0, rejected: 0, reconnects: 1, suppressed: 0 }
    expect(read().state).toBe("waiting")
    send(c.ws, sample)
    for (const fault of [{ session: randomUUID() }, { seq: 1 }, { seq: Number.MAX_SAFE_INTEGER },
      { health: {effectiveSlots:2, pressure:"ok", recovering:0, open:0, rejoined:0, faults:0, suspect:0, isolated:0} },
      { running: -1 }, { queued: 1.5 }, { streams: 33 }, { secret: "never" }, { rpcBusy: 0 },
      { completed: 1 }, { sampledAt: now + 6000 }, { sampledAt: now - 61000 }])
      send(c.ws, { ...sample, seq: 2, ...fault })
    send(c.ws, { ...sample, seq: 3, queued: 2 })
    await waitUntil(() => read().sample?.seq === 3)
    expect(read()).toMatchObject({ state: "fresh", gaps: 1 })
    expect(JSON.stringify(read())).not.toContain(session)
    expect(h.hub.nodeStatus(nodeId).load).toEqual({ running: 1, queued: 2 })
    now += 61_000
    send(c.ws, { ...sample, seq: 4 })
    send(c.ws, { t: "turn.load", running: 2, queued: 0 })
    const check = h.hub.rpc(nodeId, "inspect", {}, 2000)
    const rpc = await waitFrame(c, f => f.t === "rpc")
    send(c.ws, { t: "rpc.result", id: rpc.id, ok: false, error: { code: "daemon_host_busy" },
      receipt: { session, seq: 1 } })
    await expect(check).rejects.toMatchObject({ code: "daemon_host_busy" })
    expect(read()).toMatchObject({ state: "stale", sample: { seq: 3 }, commands: [{ state: "rejected" }] })
    expect(h.hub.nodeStatus(nodeId).load).toBeUndefined()
    expect(h.hub.overview(nodeId, generation + 1)).toEqual({ state: "offline", gaps: 0, commands: [] })
    c.close()
  } finally { await h.close() }
})

it("指令结果必须关联当前连接、序号及接收回执；断线后未知结果不自动重发", async () => {
  const h = await startHub()
  try {
    const { token, nodeId } = await pairDaemon(h)
    const connect = async () => {
      const c = raw(h.url, `Bearer ${token}`)
      await c.opened
      send(c.ws, { ...fakeHello(), turns: true, telemetry: true, controlV1: true })
      const welcome = await waitFrame(c, f => f.t === "welcome")
      return { c, session: welcome.controlV1, generation: welcome.generation }
    }
    const { c, session, generation } = await connect()
    const view = () => h.hub.overview(nodeId, generation)
    const result = h.hub.rpc(nodeId, "install", { preset: "zcode" }, 5000)
    const { id } = await waitFrame(c, f => f.t === "rpc")
    const ack = { t: "rpc.accepted", id, receipt: { session, seq: 1 } }
    const reply = { ...ack, t: "rpc.result", ok: true, result: "wrong" }
    send(c.ws, reply)
    send(c.ws, { ...ack, id: randomUUID() })
    send(c.ws, ack)
    send(c.ws, ack)
    for (const receipt of [null, { session, seq: 2 }, { session: randomUUID(), seq: 1 }]) send(c.ws, { ...reply, receipt })
    await waitUntil(() => view().commands[0]?.state === "accepted")
    send(c.ws, { ...reply, result: "private" })
    await expect(result).resolves.toBe("private")
    expect(view().commands[0]).toMatchObject({ state: "succeeded", acceptedMs: expect.any(Number), elapsedMs: expect.any(Number) })
    expect(JSON.stringify(view())).not.toMatch(/private|zcode/)
    const next = h.hub.rpc(nodeId, "refreshTelemetry", {}, 1000)
    const current = await waitFrame(c, f => f.t === "rpc" && f.id !== id)
    send(c.ws, reply)
    send(c.ws, { ...ack, id: current.id, receipt: { session, seq: 2 } })
    send(c.ws, { ...reply, id: current.id, receipt: { session, seq: 2 } })
    await expect(next).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.FAILED })
    await expect(h.hub.rpc(nodeId, "refreshTelemetry", {}, 1000)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.BUSY })
    const lost = expect(h.hub.rpc(nodeId, "inspect", {}, 2000)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.OFFLINE })
    const checking = await waitFrame(c, f => f.method === "inspect")
    send(c.ws, { ...ack, id: checking.id, receipt: { session, seq: 3 } })
    await waitUntil(() => view().commands[0]?.state === "accepted")
    const replacement = await connect()
    await lost
    expect(view()).toMatchObject({ state: "waiting", commands: [{ state: "unknown" }, { state: "failed" }, { state: "succeeded" }] })
    expect(replacement.c.frames.some(f => f.t === "rpc")).toBe(false)
    replacement.c.close()
  } finally { await h.close() }
})

it("重新配对凭据生效时立即停止给上一代下发，未握手的旧连接也不能恢复", async () => {
  const h = await startHub()
  try {
    const { pairing, token, nodeId } = await pairDaemon(h)
    const pending = raw(h.url, `Bearer ${token}`)
    await pending.opened
    const code = h.pairings.create(101, { hostId: pairing.hostId }).code
    const fresh = raw(h.url, `Pair ${code}`)
    await fresh.opened
    const paired = await waitFrame(fresh, f => f.t === "paired")
    expect(paired.nodeId).toBe(nodeId)
    expect(h.hub.isOnline(nodeId)).toBe(false)
    await expect(h.hub.rpc(nodeId, "inspect", {}, 500)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.OFFLINE })
    send(fresh.ws, fakeHello())
    await waitFrame(fresh, f => f.t === "welcome")
    send(pending.ws, { ...fakeHello(), turns: true, telemetry: true, controlV1: true })
    expect((await pending.closed).code).toBe(DAEMON_CLOSE.UNAUTHORIZED)
    expect(h.hub.nodeStatus(nodeId).hello?.controlV1).toBeUndefined()
    fresh.close()
  } finally { await h.close() }
})

it("V2 安装期间可以查询状态，回执按 ID 匹配，旧代次和错序应答无效", async () => {
  const h = await startHub()
  try {
    const { token, nodeId } = await pairDaemon(h)
    const c = raw(h.url, `Bearer ${token}`)
    await c.opened
    send(c.ws, { ...fakeHello(), turns: true, telemetry: true, controlV1: true, controlV2: true, healthV1: true })
    const welcome = await waitFrame(c, f => f.t === "welcome")
    expect(welcome.controlV2).toBe(true)
    expect(welcome.healthV1).toBe(true)
    const session = welcome.controlV1, generation = welcome.generation
    const install = h.hub.rpc(nodeId, "install", { preset: "zcode" }, 5000)
    void install.catch(() => {})
    const first = await waitFrame(c, f => f.method === "install")
    const ack = { t: "rpc.accepted", id: first.id, receipt: { session, generation, seq: 1 } }
    send(c.ws, ack)
    await expect(h.hub.rpc(nodeId, "install", { preset: "deepseek" }, 1000)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.BUSY })
    const sample = h.hub.rpc(nodeId, "refreshTelemetry", {}, 3000)
    void sample.catch(() => {})
    const next = await waitFrame(c, f => f.method === "refreshTelemetry")
    expect(next.command).toMatchObject({ session, generation, seq: 2 })
    const receipt = { session, generation, seq: 2 }
    send(c.ws, { ...ack, id: next.id, receipt })
    send(c.ws, { ...ack, t: "rpc.result", ok: true, receipt: { ...ack.receipt, generation: generation + 1 } })
    send(c.ws, { ...ack, t: "rpc.result", ok: true, receipt })
    send(c.ws, { t: "rpc.result", id: next.id, receipt, ok: true, result: {
      t: "telemetry", session, seq: 1, sampledAt: Date.now(), running: 0, queued: 0, streams: 0, maxStreams: 3,
      health: {effectiveSlots:0,pressure:"disk",recovering:1,open:2,rejoined:0, faults:3,suspect:1,isolated:0},
      rpcBusy: true, rssMiB: 85, uptimeSec: 42, completed: 0, failed: 0, rejected: 0, reconnects: 0, suppressed: 0,
    } })
    expect(await sample).toMatchObject({ rpcBusy: true, health: {effectiveSlots:0,pressure:"disk",open:2} })
    expect(h.hub.overview(nodeId, generation).commands.find(x => x.method === "install")?.state).toBe("accepted")
    send(c.ws, { ...ack, t: "rpc.result", ok: true, result: "done" })
    expect(await install).toBe("done")
    // BUSY is reserved for pre-dispatch failures. The peer cannot ask the
    // service layer to silently submit another write under a fresh ID.
    const write = h.hub.rpc(nodeId, "openbot", {
      op: "create", connectionId: "test", botId: "test", requestId: randomUUID(),
    }, 3000)
    const outgoing = await waitFrame(c, f => f.method === "openbot")
    const proof = { id: outgoing.id, receipt: { session, generation, seq: outgoing.command.seq } }
    send(c.ws, { t: "rpc.accepted", ...proof })
    send(c.ws, { t: "rpc.result", ...proof, ok: false, error: { code: DAEMON_RPC_ERROR.BUSY } })
    await expect(write).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.FAILED })
    c.close()
  } finally { await h.close() }
})

it("只采纳本连接主动查询的原指令，拒绝伪造、重复、超期和串代的对账结果", async () => {
  let now = Date.now()
  const h = await startHub({ now: () => now, pingIntervalMs: 100 })
  try {
    const { token, nodeId } = await pairDaemon(h)
    const connect = async () => {
      const c = raw(h.url, `Bearer ${token}`)
      await c.opened
      send(c.ws, { ...fakeHello(), turns: true, telemetry: true, controlV1: true, controlV2: true })
      const welcome = await waitFrame(c, f => f.t === "welcome")
      return { c, welcome }
    }
    const { c, welcome } = await connect()
    const view = () => h.hub.overview(nodeId, welcome.generation)
    const lost = expect(h.hub.rpc(nodeId, "install", { preset: "deepseek" }, 5000))
      .rejects.toMatchObject({ code: DAEMON_RPC_ERROR.OFFLINE })
    const first = await waitFrame(c, f => f.method === "install")
    send(c.ws, { t: "rpc.accepted", id: first.id, receipt: {
      session: first.command.session, generation: first.command.generation, seq: first.command.seq,
    } })
    await waitUntil(() => view().commands[0]?.state === "accepted")
    c.close()
    await lost
    const { c: next } = await connect()
    const query = await waitFrame(next, f => f.t === "rpc.query")
    expect(query.ids).toEqual([first.id])
    expect(next.frames.some(f => f.t === "rpc")).toBe(false)
    const { session, generation, queryId } = query
    const report = { t: "rpc.status", session, generation, queryId, results: [{ id: first.id, state: "failed" }] }
    for (const invalid of [{ session: welcome.controlV1 }, { generation: generation + 1 }, { queryId: randomUUID() },
      { extra: true }, { results: [{ id: randomUUID(), state: "failed" }] }, { results: [...report.results, ...report.results] }])
      send(next.ws, { ...report, ...invalid })
    now += 11000
    const retry = await waitFrame(next, f => f.t === "rpc.query" && f.queryId !== queryId)
    send(next.ws, report)
    send(next.ws, { ...report, queryId: retry.queryId, results: [{ id: first.id, state: "succeeded" }] })
    send(next.ws, { ...report, queryId: retry.queryId })
    // A second command acts as a barrier: even duplicate reports cannot change the settled row.
    const check = h.hub.rpc(nodeId, "inspect", {}, 3000)
    const rpc = await waitFrame(next, f => f.method === "inspect")
    send(next.ws, { t: "rpc.result", id: rpc.id, receipt: { session, generation, seq: rpc.command.seq },
      ok: false, error: { code: DAEMON_RPC_ERROR.HOST_BUSY } })
    await expect(check).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.HOST_BUSY })
    expect(view().commands).toMatchObject([{ state: "rejected" }, { state: "succeeded", reconciledAt: now }])
    next.close()
  } finally { await h.close() }
})

it("正文必须匹配当前连接的单次授权请求，历史回执与空闲许可不能跨游标复用", async () => {
  let now = Date.now()
  const h = await startHub({now:()=>now})
  try {
    const {daemon,nodeId,token}=await pairDaemon(h)
    const q={conversationId:randomUUID(),ownerId:101,agentId:"agent",hostId:"host",preset:"deepseek" as const,
      cwd:"/workspace",scope:"a".repeat(64)}
    const c=raw(h.url,`Bearer ${token}`)
    await c.opened
    send(c.ws,{...fakeHello(),turns:true,sessionOwnership:true,sessionSync:true})
    expect(await waitFrame(c,f=>f.t==="welcome")).toMatchObject({sessionSync:true})
    await daemon.waitClosed()
    const accepted:string[]=[],ready:string[]=[]
    h.hub.onDesktopPair=(_node,_scope,cur,pair)=>accepted.push(cur.revision+pair.id)
    h.hub.onSessionReady=(_node,_scope,cur)=>ready.push(cur.revision)
    const check=(mirror?:{revision:string;ack?:string})=>h.hub.sessionOwnership(nodeId,{...q,mirror})
    const ids=new Set<unknown>()
    const probe=async()=>{
      const req=await waitFrame(c,f=>f.t==="session.check"&&!ids.has(f.id))
      ids.add(req.id)
      return {t:"session.state",scope:q.scope,state:"changed",id:req.id}
    }
    const pair={id:randomUUID(),question:"private",answer:"answer"}
    const payload={reason:"syncing",pair}
    expect(check()).toBe("checking")
    const disabled=await probe()
    send(c.ws,{...disabled,...payload})
    const cursor={revision:randomUUID()}
    expect(check(cursor)).toBe("checking")
    const stale=await probe()
    now+=5500
    send(c.ws,{...stale,...payload})
    check(cursor)
    const fresh=await probe()
    send(c.ws,{...fresh,...payload,pair:{...pair,command:"run"}})
    send(c.ws,{...fresh,...payload})
    send(c.ws,{...fresh,...payload})
    await waitUntil(()=>accepted.length>0)
    const next={...cursor,ack:pair.id}
    expect(check(next)).toBe("checking")
    const current=await probe()
    send(c.ws,{...fresh,state:"ready"})
    send(c.ws,{...current,state:"ready"})
    await waitUntil(()=>ready.length>0)
    expect(accepted).toEqual([cursor.revision+pair.id])
    expect(ready).toEqual([cursor.revision])
    expect(h.hub.sessionDetail(nodeId,q.scope)).toEqual({reason:undefined,since:now})
    expect(check()).toBe("checking")
    expect(h.hub.sessionDetail(nodeId,q.scope)).toBeUndefined()
    c.close()
  } finally {await h.close()}
})

it("Codex 实时正文只能由匹配的机主同步游标读取，审批状态禁止追加", async () => {
  const h = await startHub()
  try {
    const { daemon, nodeId, token } = await pairDaemon(h)
    const c = raw(h.url, `Bearer ${token}`)
    await c.opened
    send(c.ws, {
      ...fakeHello(),
      turns: true,
      sessionOwnership: true,
      sessionSync: true,
      codexLive: true,
      codexSettings: true,
      personalSettings: true,
    })
    expect(await waitFrame(c, (f) => f.t === "welcome")).toMatchObject({ codexLive: true })
    await daemon.waitClosed()
    const mirror = { revision: randomUUID() }
    const q = {
      conversationId: randomUUID(),
      ownerId: 101,
      agentId: "agent",
      hostId: "host",
      preset: "codex" as const,
      cwd: "/workspace",
      scope: "a".repeat(64),
    }
    h.hub.sessionOwnership(nodeId, { ...q, mirror })
    const req = await waitFrame(c, (f) => f.t === "session.check")
    expect(req.live).toBe(true)
    const live = { turn: "e".repeat(64), steer: true, inputs: [{ key: "d".repeat(64), text: "private" }] }
    const response = { t: "session.state", scope: q.scope, id: req.id, state: "desktop", live }
    send(c.ws, { ...response, reason: "approval" })
    send(c.ws, { ...response, reason: "running" })
    await waitUntil(() => h.hub.sessionDetail(nodeId, q.scope, mirror)?.reason === "running")
    expect(h.hub.sessionDetail(nodeId, q.scope, mirror)?.live).toEqual(live)
    expect(h.hub.sessionDetail(nodeId, q.scope)?.live).toBeUndefined()
    expect(h.hub.sessionDetail(nodeId, q.scope, { ...mirror, ack: randomUUID() })?.live).toBeUndefined()
    h.hub.sessionOwnership(nodeId, q)
    expect(h.hub.sessionDetail(nodeId, q.scope, mirror)).toBeUndefined()
    c.close()
  } finally {
    await h.close()
  }
})

it("仅采纳本次自动核验的对齐标记，不允许在核验阶段夹带正文", async () => {
  const h = await startHub()
  try {
    const { daemon, nodeId, token } = await pairDaemon(h)
    const c = raw(h.url, `Bearer ${token}`)
    await c.opened
    send(c.ws, { ...fakeHello(), os: {name:"macos",arch:"arm64",release:"test"}, turns: true, sessionOwnership: true, sessionSync: true, codexLive: true,
      codexAutoSync: true, codexSettings: true, personalSettings: true })
    await waitFrame(c, f => f.t === "welcome")
    await daemon.waitClosed()
    const q = { conversationId: randomUUID(), ownerId: 101, agentId: "a", hostId: "host",
      preset: "codex" as const, cwd: "/workspace", scope: "a".repeat(64) }
    const events: string[] = []
    h.hub.onCodexAligned = (_, scope) => events.push(scope)
    h.hub.onDesktopPair = () => events.push("unexpected")
    h.hub.sessionOwnership(nodeId, q)
    const old = await waitFrame(c, f => f.t === "session.check")
    h.hub.sessionOwnership(nodeId, { ...q, align: true })
    const req = await waitFrame(c, f => f.t === "session.check" && f.id !== old.id)
    expect(req).toMatchObject({ align: true, detail: true })
    expect(req).not.toHaveProperty("mirror")
    const reply = { t: "session.state", scope: q.scope, state: "ready", aligned: true, id: req.id }
    send(c.ws, { ...reply, id: old.id })
    send(c.ws, { ...reply, state: "changed", reason: "syncing", pair: { id: randomUUID(), question: "secret", answer: "reply" } })
    send(c.ws, reply)
    send(c.ws, reply)
    await waitUntil(() => events.length > 0)
    expect(events).toEqual([q.scope])
    c.close()
  } finally { await h.close() }
})

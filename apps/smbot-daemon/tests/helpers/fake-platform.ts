/**
 * 假平台：只在本机回环地址上跑 WebSocket（可选 TLS），用来验证 Daemon 的连接、鉴权、流与升级。
 * 不连任何真实平台，也不读写真实用户数据。
 */
import { readFileSync } from "node:fs"
import { createServer as createHttpServer, type Server as HttpServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import net, { type AddressInfo } from "node:net"
import { fileURLToPath } from "node:url"
import { WebSocket, WebSocketServer } from "ws"

export const TLS_CERT_PATH = fileURLToPath(new URL("../fixtures/tls/server-cert.pem", import.meta.url))
export const TLS_KEY_PATH = fileURLToPath(new URL("../fixtures/tls/server-key.pem", import.meta.url))
/** 与 `server-key.pem` 同一把密钥续期的第二张证书：序列号与有效期不同，公钥相同。 */
export const TLS_RENEWED_CERT_PATH = fileURLToPath(new URL("../fixtures/tls/server-cert-renewed.pem", import.meta.url))
/** 另一把密钥签发的自签证书：模拟探测通过之后被中间人替换。 */
export const TLS_IMPOSTOR_CERT_PATH = fileURLToPath(new URL("../fixtures/tls/server-cert-impostor.pem", import.meta.url))
export const TLS_IMPOSTOR_KEY_PATH = fileURLToPath(new URL("../fixtures/tls/server-key-impostor.pem", import.meta.url))

export type Frame = Record<string, unknown>
export type Headers = Record<string, string | string[] | undefined>

interface Waiter {
  predicate: (frame: Frame) => boolean
  resolve: (frame: Frame) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

/** 一条已接入的 Daemon 连接；帧按到达顺序排队，等待方按谓词取。 */
export class FakePeer {
  readonly frames: Frame[] = []
  consumed = false
  closed = false
  private readonly waiters = new Set<Waiter>()

  constructor(readonly socket: WebSocket, readonly headers: Headers) {}

  send(frame: unknown): void {
    this.socket.send(JSON.stringify(frame))
  }

  waitForWhere(predicate: (frame: Frame) => boolean, timeoutMs = 5000): Promise<Frame> {
    const existing = this.frames.findIndex(predicate)
    if (existing >= 0) return Promise.resolve(this.frames.splice(existing, 1)[0]!)
    return new Promise<Frame>((resolve, reject) => {
      const waiter: Waiter = {
        predicate,
        timer: setTimeout(() => {
          this.waiters.delete(waiter)
          reject(new Error(`等待帧超时；已收到：${this.frames.map((frame) => String(frame.t)).join(",") || "（无）"}`))
        }, timeoutMs),
        resolve: (frame) => {
          clearTimeout(waiter.timer)
          resolve(frame)
        },
        reject,
      }
      this.waiters.add(waiter)
    })
  }

  waitFor(type: string, timeoutMs = 5000): Promise<Frame> {
    return this.waitForWhere((frame) => frame.t === type, timeoutMs)
  }

  /** 等待连接被任一端关闭。 */
  waitClosed(timeoutMs = 5000): Promise<{ code: number }> {
    if (this.closed) return Promise.resolve({ code: 1006 })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("等待连接关闭超时")), timeoutMs)
      this.socket.once("close", (code: number) => {
        clearTimeout(timer)
        resolve({ code })
      })
    })
  }

  /** 关闭连接并带上平台的关闭码。 */
  closeWith(code: number, reason = ""): void {
    this.socket.close(code, reason)
  }

  push(frame: Frame): void {
    for (const waiter of this.waiters) {
      if (!waiter.predicate(frame)) continue
      this.waiters.delete(waiter)
      waiter.resolve(frame)
      return
    }
    this.frames.push(frame)
  }

  /** 连接关闭时让所有等待方立刻失败，避免测试挂到超时。 */
  failWaiters(): void {
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error("连接已关闭"))
    }
    this.waiters.clear()
  }
}

export interface FakePlatformOptions {
  /** 传入 `true` 使用 `tests/fixtures/tls` 里的自签证书；也可以直接给 key/cert 字符串。 */
  tls?: { key: string; cert: string } | boolean
}

export interface FakePlatform {
  /** `ws://127.0.0.1:<port>`；TLS 时是 `wss://127.0.0.1:<port>`。 */
  url: string
  port: number
  /** 平台收到的升级请求头（含 Authorization）；指纹不符时这里必须为空。 */
  readonly upgradeHeaders: Headers[]
  readonly peers: FakePeer[]
  /** 等待下一条新连接。 */
  nextPeer(timeoutMs?: number): Promise<FakePeer>
  close(): Promise<void>
}

const CERT = (): { key: string; cert: string } => ({
  key: readFileSync(TLS_KEY_PATH, "utf8"),
  cert: readFileSync(TLS_CERT_PATH, "utf8"),
})

export async function startFakePlatform(options: FakePlatformOptions = {}): Promise<FakePlatform> {
  const upgradeHeaders: Headers[] = []
  const peers: FakePeer[] = []
  const pendingPeers: FakePeer[] = []
  const peerWaiters: { resolve: (peer: FakePeer) => void; timer: NodeJS.Timeout }[] = []
  const tlsConfig: { key: string; cert: string } | null = options.tls === true
    ? CERT()
    : options.tls === undefined || options.tls === false ? null : options.tls
  const useTls = tlsConfig !== null
  const server: HttpServer = tlsConfig === null ? createHttpServer() : createHttpsServer(tlsConfig)
  const wss = new WebSocketServer({ server, maxPayload: 8 * 1024 * 1024 })

  server.on("upgrade", (request) => {
    upgradeHeaders.push(request.headers as Headers)
  })
  wss.on("connection", (socket: WebSocket, request) => {
    const peer = new FakePeer(socket, request.headers as Headers)
    peers.push(peer)
    socket.on("message", (data: Buffer) => {
      try {
        peer.push(JSON.parse(data.toString()) as Frame)
      } catch {
        peer.push({ t: "__invalid__" })
      }
    })
    socket.on("close", () => {
      peer.closed = true
      peer.failWaiters()
    })
    const waiter = peerWaiters.shift()
    if (waiter === undefined) pendingPeers.push(peer)
    else {
      clearTimeout(waiter.timer)
      waiter.resolve(peer)
    }
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const { port } = server.address() as AddressInfo

  return {
    url: `${useTls ? "wss" : "ws"}://127.0.0.1:${port}`,
    port,
    upgradeHeaders,
    peers,
    nextPeer(timeoutMs = 5000) {
      const ready = pendingPeers.shift()
      if (ready !== undefined) return Promise.resolve(ready)
      return new Promise<FakePeer>((resolve, reject) => {
        const waiter = {
          timer: setTimeout(() => {
            const index = peerWaiters.indexOf(waiter)
            if (index >= 0) peerWaiters.splice(index, 1)
            reject(new Error("等待新连接超时"))
          }, timeoutMs),
          resolve,
        }
        peerWaiters.push(waiter)
      })
    },
    async close() {
      for (const peer of peers) {
        try {
          peer.socket.terminate()
        } catch {
          // 已关闭。
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        // wss.close() 已摘掉 ws 的 upgrade 监听：之后才被处理的升级请求只交给上面记录鉴权头的监听，
        // 没人接管；对端接着关掉发送侧就成了一条半开连接，没有超时监听，server.close() 会一直等它。
        // 所以关掉监听后显式断开全部连接。
        server.closeAllConnections()
      })
    },
  }
}

export interface SwappingPlatform {
  /** 指向前置 TCP 代理的 `wss://127.0.0.1:<port>`。 */
  url: string
  /** 探测连接（第 1 条 TCP 连接）上收到的升级请求头。 */
  readonly probeUpgradeHeaders: Headers[]
  /** 数据连接（之后的连接）上收到的升级请求头。 */
  readonly dataUpgradeHeaders: Headers[]
  close(): Promise<void>
}

/**
 * 探测与数据连接出示不同证书的假平台：第 1 条 TCP 连接（探测）交给 `probe`，之后的连接交给 `data`。
 * 用来验证「探测通过」不能代替数据连接的证书校验：真正的 WSS 换一把密钥的证书必须握手失败。
 */
export async function startSwappingPlatform(probe: { key: string; cert: string }, data: { key: string; cert: string }): Promise<SwappingPlatform> {
  const probePlatform = await startFakePlatform({ tls: probe })
  const dataPlatform = await startFakePlatform({ tls: data })
  const sockets = new Set<net.Socket>()
  const upstreams = new Set<net.Socket>()
  let connections = 0
  const relay = net.createServer((socket: net.Socket) => {
    connections += 1
    const upstream = net.connect(connections === 1 ? probePlatform.port : dataPlatform.port, "127.0.0.1")
    sockets.add(socket)
    upstreams.add(upstream)
    // 两侧都要吞掉 error：对端在握手中途断开是这里的预期结果，不能变成未捕获异常。
    socket.on("error", () => upstream.destroy())
    upstream.on("error", () => socket.destroy())
    socket.on("close", () => {
      sockets.delete(socket)
      upstream.destroy()
    })
    upstream.on("close", () => {
      upstreams.delete(upstream)
      socket.destroy()
    })
    socket.pipe(upstream)
    upstream.pipe(socket)
  })
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", () => resolve()))
  const { port } = relay.address() as AddressInfo
  return {
    url: `wss://127.0.0.1:${port}`,
    probeUpgradeHeaders: probePlatform.upgradeHeaders,
    dataUpgradeHeaders: dataPlatform.upgradeHeaders,
    async close() {
      // `net.Server` 没有 `closeAllConnections`：自己记的 socket 全断开，`close()` 才不会等它们。
      for (const socket of sockets) socket.destroy()
      for (const upstream of upstreams) upstream.destroy()
      sockets.clear()
      upstreams.clear()
      relay.close()
      await probePlatform.close()
      await dataPlatform.close()
    },
  }
}

/** 等条件成立；用于「进程确实退出」这类需要轮询的断言。 */
export async function waitForCondition(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("等待条件成立超时")
}

/** 进程是否仍然存在（Windows 上 kill(pid, 0) 对已退出进程抛 ESRCH）。 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

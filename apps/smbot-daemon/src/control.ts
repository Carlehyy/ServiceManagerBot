/**
 * 本机控制管道：`stop` / `status` 通过命名管道与常驻进程通信。
 *
 * 管道名字按用户名散列，同机其它账号也连得上（Windows 命名管道默认对本机所有账号开放），
 * 所以首个行必须是控制令牌，用 `timingSafeEqual` 比较；令牌受 DPAPI 保护保存，
 * 只有同一 Windows 账号能读到。
 *
 * 管道本身也是单实例锁：同一个名字第二次 listen 会失败，`run` 据此提示「已在运行」。
 */
import { randomBytes, timingSafeEqual } from "node:crypto"
import { lstatSync, unlinkSync } from "node:fs"
import net from "node:net"
import type { Logger } from "./log.js"

const MAX_REQUEST_BYTES = 4096
const DEFAULT_TIMEOUT_MS = 5000
const CONTROL_COMMANDS = new Set(["stop", "status", "ping"])

export type ControlCommand = "stop" | "status" | "ping"

export interface ControlResult {
  ok: boolean
  error?: string
  data?: unknown
}

/** 32 字节随机令牌，十六进制；只在首行传输。 */
export function createControlToken(): string {
  return randomBytes(32).toString("hex")
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8")
  const b = Buffer.from(right, "utf8")
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export interface ControlServerOptions {
  pipeName: string
  token: string
  log: Logger
  /** 返回 `status` 指令的载荷。 */
  status: () => Record<string, unknown>
  /** 收到 `stop`：先回响应，再触发退出（响应要能发出去）。 */
  onStop: () => void
  platform?: NodeJS.Platform
}

export class ControlServer {
  private server: net.Server | null = null

  constructor(private readonly options: ControlServerOptions) {}

  /**
   * 开始监听。名字已被占用（另一个实例在跑）时抛错，错误码 `eaddrinuse`。
   */
  async listen(): Promise<void> {
    if ((this.options.platform ?? process.platform) !== "win32") {
      const file = this.options.pipeName
      if (Buffer.byteLength(file) > 103) throw new Error("控制套接字路径过长，请缩短 SMBOT_DAEMON_HOME")
      const existing = lstatSync(file, { throwIfNoEntry: false })
      if (existing?.isSocket() && existing.uid === process.getuid?.()) {
        // A live listener owns its socket. Only reclaim a refused, unchanged socket.
        const stale = await new Promise<boolean>(resolve => {
          const probe = net.connect(file)
          probe.once("connect", () => { probe.destroy(); resolve(false) })
          probe.once("error", error => resolve((error as NodeJS.ErrnoException).code === "ECONNREFUSED"))
          probe.setTimeout(1000, () => { probe.destroy(); resolve(false) })
        })
        if (stale && lstatSync(file, { throwIfNoEntry: false })?.ino === existing.ino) unlinkSync(file)
      }
    }
    const server = net.createServer((socket) => this.onConnection(socket))
    server.on("error", (error) => {
      this.options.log.error("control", `控制管道错误：${error.message}`)
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error)
      server.once("error", onError)
      server.listen(this.options.pipeName, () => {
        server.off("error", onError)
        resolve()
      })
    })
    this.server = server
    this.options.log.info("control", "控制管道已就绪")
  }

  private onConnection(socket: net.Socket): void {
    let buffer = Buffer.alloc(0)
    let handled = false
    const timer = setTimeout(() => socket.destroy(), DEFAULT_TIMEOUT_MS)
    timer.unref()
    const finish = (result: ControlResult, action: (() => void) | null = null): void => {
      if (handled) return
      handled = true
      clearTimeout(timer)
      try {
        socket.end(`${JSON.stringify(result)}\n`, () => action?.())
      } catch {
        action?.()
      }
    }
    socket.on("error", () => {
      handled = true
      clearTimeout(timer)
    })
    socket.on("data", (chunk: Buffer) => {
      if (handled) return
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > MAX_REQUEST_BYTES) {
        finish({ ok: false, error: "请求过大" })
        return
      }
      const text = buffer.toString("utf8")
      const first = text.indexOf("\n")
      if (first < 0) return
      const second = text.indexOf("\n", first + 1)
      if (second < 0) return
      const token = text.slice(0, first)
      const command = text.slice(first + 1, second).trim()
      if (!safeEqual(token, this.options.token)) {
        this.options.log.warn("control", "控制令牌不匹配，已拒绝")
        finish({ ok: false, error: "控制令牌无效" })
        return
      }
      if (!CONTROL_COMMANDS.has(command)) {
        finish({ ok: false, error: "未知指令" })
        return
      }
      if (command === "stop") {
        finish({ ok: true }, () => this.options.onStop())
        return
      }
      finish({ ok: true, data: command === "ping" ? { pong: true } : this.options.status() })
    })
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = null
    if (server === null) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

/** 客户端：发一行令牌 + 一行指令，读一行 JSON。 */
export function requestControl(pipeName: string, token: string, command: ControlCommand, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ControlResult> {
  return new Promise((resolve) => {
    const socket = net.connect(pipeName)
    let buffer = ""
    let settled = false
    const done = (result: ControlResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(result)
    }
    const timer = setTimeout(() => done({ ok: false, error: "控制管道响应超时" }), timeoutMs)
    timer.unref()
    socket.on("connect", () => {
      socket.write(`${token}\n${command}\n`)
    })
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8")
      const newline = buffer.indexOf("\n")
      if (newline < 0) return
      try {
        const parsed: unknown = JSON.parse(buffer.slice(0, newline))
        if (parsed !== null && typeof parsed === "object") {
          const record = parsed as ControlResult
          done({ ok: record.ok === true, ...(record.error === undefined ? {} : { error: record.error }), ...(record.data === undefined ? {} : { data: record.data }) })
          return
        }
        done({ ok: false, error: "控制管道返回格式无效" })
      } catch {
        done({ ok: false, error: "控制管道返回格式无效" })
      }
    })
    socket.on("error", (error: NodeJS.ErrnoException) => {
      done({ ok: false, error: error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "daemon_not_running" : error.message })
    })
  })
}

/** 判断「未运行」而不是「出错了」，CLI 据此决定提示文案。 */
export function isNotRunning(result: ControlResult): boolean {
  return result.ok === false && result.error === "daemon_not_running"
}

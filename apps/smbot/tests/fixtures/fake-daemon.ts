/**
 * 测试用的假 Daemon：像真实 Daemon 一样主动连平台的接入监听（真实回环 WebSocket），
 * 按 daemon-protocol.ts 完成配对或令牌握手，并把每条 stream.open 变成一个本机假 ACP agent 子进程，输出按行回传。
 * 只连 127.0.0.1，不读取真实数据；除假 agent 自己的记录文件外不写任何文件。
 */
import { spawn, type ChildProcess } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { WebSocket } from "ws"
import {
  DAEMON_PROTOCOL_VERSION, DAEMON_STREAM_ERROR,
  type DaemonFrame, type DaemonHelloFrame, type DaemonOsName, type DaemonWelcomeFrame, type PlatformFrame,
} from "../../src/agent/acp/daemon-protocol.js"

const FIXTURES = path.dirname(fileURLToPath(import.meta.url))
/** 缺省的假 agent：托管路由测试用的合成 ACP agent（stdio JSONL，回显「标签|pid|会话id|prompt 原文」）。 */
export const FAKE_AGENT_SCRIPT = path.join(FIXTURES, "acp-managed.mjs")

export type FakeRpcAnswer = { ok: true; result: unknown } | { ok: false; code: string; message?: string }

export interface FakeDaemonOptions {
  /** 接入地址，形如 ws://127.0.0.1:端口/api/daemon/ws。 */
  url: string
  proxyHeaders?: Record<string, string>
  /** 节点令牌（与 pairCode 二选一）：走 Bearer 握手。 */
  token?: string
  /** 配对码：走 Pair 握手，收到 paired 后保存令牌并继续 hello。 */
  pairCode?: string
  computerName?: string
  daemonVersion?: string
  maxStreams?: number
  os?: { name: DaemonOsName; release: string; arch: string }
  /** 是否自动发 hello；缺省 true。 */
  hello?: boolean
  posixUpdate?: true
  autoPong?: boolean
  modelChanges?: true
  /**
   * stream.open 的处理：
   * - start（缺省）：启动本机假 agent；
   * - hold：什么都不回（测试稍后自己决定）；
   * - fail：回 stream.failed（spawn_failed）；
   * - frame-too-large：回 stream.failed（frame_too_large）。
   */
  streamMode?: "start" | "hold" | "fail" | "frame-too-large"
  /** 假 agent 的启动命令；缺省 node + acp-managed.mjs。 */
  agent?: { command: string; args: readonly string[]; env?: Record<string, string> }
  /** RPC 的应答；缺省回 daemon_not_supported。 */
  onRpc?: (method: string, params: unknown) => FakeRpcAnswer | Promise<FakeRpcAnswer>
  /** wss 连接时的 TLS 校验参数（ca 传测试证书即可信任自签证书）。 */
  tls?: { ca?: string | Buffer; rejectUnauthorized?: boolean; servername?: string }
}

export interface FakeStream {
  streamId: string
  preset: string
  cwd: string
  child: ChildProcess | null
  /** 进程启动前收到的 stdin：启动后一次写入（与真实 Daemon 一致）。 */
  buffered: string[]
  endAfterSpawn: boolean
  done: boolean
}

/** Windows fixtures can run their synthetic child in the corresponding POSIX temp directory. */
export function windowsFixturePath(dir: string): string {
  return process.platform === "win32" ? dir : "C:/smbot-test" + dir
}

export function fakeHello(options: Pick<FakeDaemonOptions, "computerName" | "daemonVersion" | "os" | "maxStreams" | "modelChanges" | "posixUpdate"> = {}): DaemonHelloFrame {
  return {
    ...(options.posixUpdate ? { posixUpdate: true } : {}),
    ...(options.modelChanges ? { modelChanges: true } : {}),
    ...(options.maxStreams !== undefined ? { maxStreams: options.maxStreams } : {}),
    t: "hello", protocol: DAEMON_PROTOCOL_VERSION, daemonVersion: options.daemonVersion ?? "0.1.0",
    computerName: options.computerName ?? "FAKE-PC",
    os: options.os ?? { name: "windows", release: "10.0.22631", arch: "x64" },
  }
}

interface Waiter { match: (frame: PlatformFrame) => boolean; resolve: (frame: PlatformFrame) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }

export class FakeDaemon {
  readonly ws: WebSocket
  /** 收到的全部平台帧（按顺序）。 */
  readonly frames: PlatformFrame[] = []
  readonly streams = new Map<string, FakeStream>()
  paired: Extract<PlatformFrame, { t: "paired" }> | null = null
  welcome: DaemonWelcomeFrame | null = null
  private readonly waiters: Waiter[] = []
  private closed: { code: number; reason: string } | null = null
  private readonly closeWaiters: ((info: { code: number; reason: string }) => void)[] = []
  private readonly options: FakeDaemonOptions

  private constructor(ws: WebSocket, options: FakeDaemonOptions) {
    this.ws = ws
    this.options = options
  }

  /** 连上接入监听；配对码与令牌都不合法时平台会在握手后立刻关闭，这里仍然返回实例供测试断言关闭码。 */
  static connect(options: FakeDaemonOptions): Promise<FakeDaemon> {
    if (options.pairCode === undefined && options.token === undefined) throw new Error("FakeDaemon 需要 pairCode 或 token")
    const auth = options.pairCode !== undefined ? `Pair ${options.pairCode}` : `Bearer ${options.token ?? ""}`
    // 显式给出校验开关：测试机可能设置了 NODE_TLS_REJECT_UNAUTHORIZED=0，不能让“不信任证书”的负例被环境悄悄放行。
    // （ws:// 连接不会用到这些 TLS 参数。）
    const tlsOptions = {
      rejectUnauthorized: options.tls?.rejectUnauthorized ?? true,
      ...(options.tls?.ca === undefined ? {} : { ca: options.tls.ca }),
      ...(options.tls?.servername === undefined ? {} : { servername: options.tls.servername }),
    }
    const ws = new WebSocket(options.url, {
      autoPong: options.autoPong ?? true,
      headers: { ...options.proxyHeaders, Authorization: auth, ...(options.os ? { "X-Smbot-OS": options.os.name } : {}) }, handshakeTimeout: 5_000, perMessageDeflate: false, ...tlsOptions,
    })
    return new Promise((resolve, reject) => {
      ws.once("error", reject)
      ws.once("open", () => {
        ws.off("error", reject)
        const daemon = new FakeDaemon(ws, options)
        ws.on("error", () => { /* 关闭码经 waitClosed 观察 */ })
        ws.on("message", (raw, isBinary) => daemon.onMessage(raw.toString(), isBinary))
        ws.on("close", (code, reason) => daemon.onClose(code, reason.toString()))
        if (options.pairCode === undefined && options.hello !== false) daemon.send(fakeHello(options))
        resolve(daemon)
      })
    })
  }

  send(frame: DaemonFrame): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame))
  }

  /** 等到第一帧满足条件的平台帧（含已收到的）。 */
  waitFor<T extends PlatformFrame>(predicate: (frame: PlatformFrame) => boolean, timeoutMs = 5_000): Promise<T> {
    const past = this.frames.find(predicate)
    if (past) return Promise.resolve(past as T)
    return new Promise<T>((resolve, reject) => {
      const waiter: Waiter = {
        match: predicate,
        resolve: (frame) => resolve(frame as T),
        reject,
        timer: setTimeout(() => {
          this.waiters.splice(this.waiters.indexOf(waiter), 1)
          reject(new Error(`等待平台帧超时（已收到 ${this.frames.length} 帧）`))
        }, timeoutMs),
      }
      this.waiters.push(waiter)
    })
  }

  /** 平台关闭连接时解决；返回关闭码与原因。 */
  waitClosed(timeoutMs = 5_000): Promise<{ code: number; reason: string }> {
    if (this.closed) return Promise.resolve(this.closed)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("等待连接关闭超时")), timeoutMs)
      this.closeWaiters.push((info) => { clearTimeout(timer); resolve(info) })
    })
  }

  get closeInfo(): { code: number; reason: string } | null { return this.closed }

  /** 结束全部假 agent 并断开；幂等。 */
  close(): void {
    for (const stream of this.streams.values()) stream.child?.kill("SIGKILL")
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close(1000, "test done")
    else if (this.ws.readyState === WebSocket.CONNECTING) this.ws.terminate()
  }

  private onClose(code: number, reason: string): void {
    this.closed = { code, reason }
    for (const resolve of this.closeWaiters.splice(0)) resolve(this.closed)
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(`连接已关闭（${code} ${reason}），未等到预期的平台帧`))
    }
    for (const stream of this.streams.values()) stream.child?.kill("SIGKILL")
  }

  private onMessage(raw: string, isBinary: boolean): void {
    if (isBinary) throw new Error("平台不应发送二进制帧")
    const frame = JSON.parse(raw) as PlatformFrame
    this.frames.push(frame)
    for (const waiter of [...this.waiters]) {
      if (waiter.match(frame)) {
        clearTimeout(waiter.timer)
        this.waiters.splice(this.waiters.indexOf(waiter), 1)
        waiter.resolve(frame)
      }
    }
    switch (frame.t) {
      case "paired":
        this.paired = frame
        if (this.options.hello !== false) this.send(fakeHello(this.options))
        return
      case "welcome":
        this.welcome = frame
        return
      case "rpc":
        void this.onRpc(frame)
        return
      case "stream.open":
        return this.onStreamOpen(frame)
      case "stream.stdin": {
        const stream = this.streams.get(frame.streamId)
        if (!stream || stream.done) return
        if (stream.child?.stdin && stream.child.stdin.writable) stream.child.stdin.write(frame.data)
        else stream.buffered.push(frame.data)
        return
      }
      case "stream.stdin.end": {
        const stream = this.streams.get(frame.streamId)
        if (!stream || stream.done) return
        if (stream.child?.stdin && stream.child.stdin.writable) stream.child.stdin.end()
        else stream.endAfterSpawn = true
        return
      }
      case "stream.kill": {
        const stream = this.streams.get(frame.streamId)
        if (!stream || stream.done) return
        if (stream.child === null) {
          // 尚未启动的流被取消：不启动进程，直接结束。
          stream.done = true
          this.send({ t: "stream.exit", streamId: frame.streamId, code: null, signal: frame.force ? "SIGKILL" : "SIGTERM" })
        } else stream.child.kill(frame.force ? "SIGKILL" : "SIGTERM")
        return
      }
      default:
        // update.* 等连接级帧只记录，由测试决定如何应答。
    }
  }

  private async onRpc(frame: Extract<PlatformFrame, { t: "rpc" }>): Promise<void> {
    const answer = await (this.options.onRpc?.(frame.method, frame.params) ?? { ok: false, code: "daemon_not_supported" as const })
    this.send(answer.ok
      ? { t: "rpc.result", id: frame.id, ok: true, result: answer.result }
      : { t: "rpc.result", id: frame.id, ok: false, error: { code: answer.code, ...(answer.message ? { message: answer.message } : {}) } })
  }

  private onStreamOpen(frame: Extract<PlatformFrame, { t: "stream.open" }>): void {
    const stream: FakeStream = { streamId: frame.streamId, preset: frame.preset, cwd: frame.cwd, child: null, buffered: [], endAfterSpawn: false, done: false }
    this.streams.set(frame.streamId, stream)
    const mode = this.options.streamMode ?? "start"
    if (mode === "hold") return
    if (mode === "fail" || mode === "frame-too-large") {
      stream.done = true
      this.send({
        t: "stream.failed", streamId: frame.streamId,
        error: { code: mode === "fail" ? DAEMON_STREAM_ERROR.SPAWN_FAILED : DAEMON_STREAM_ERROR.FRAME_TOO_LARGE },
      })
      return
    }
    const agent = this.options.agent ?? { command: process.execPath, args: [FAKE_AGENT_SCRIPT] }
    let child: ChildProcess
    try {
      child = spawn(agent.command, [...agent.args], {
        cwd: process.platform !== "win32" && frame.cwd.startsWith("C:/smbot-test/") ? frame.cwd.slice("C:/smbot-test".length) : frame.cwd,
        env: { ...(process.env as Record<string, string>), ...(agent.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true,
      })
    } catch {
      stream.done = true
      this.send({ t: "stream.failed", streamId: frame.streamId, error: { code: DAEMON_STREAM_ERROR.SPAWN_FAILED } })
      return
    }
    stream.child = child
    const finish = (frameOut: DaemonFrame) => {
      if (stream.done) return
      stream.done = true
      this.send(frameOut)
    }
    child.on("spawn", () => {
      this.send({ t: "stream.spawned", streamId: frame.streamId, pid: child.pid ?? 0 })
      for (const data of stream.buffered) child.stdin?.write(data)
      stream.buffered = []
      if (stream.endAfterSpawn) child.stdin?.end()
    })
    child.on("error", () => finish({ t: "stream.failed", streamId: frame.streamId, error: { code: DAEMON_STREAM_ERROR.SPAWN_FAILED } }))
    child.stdin?.on("error", () => { /* 平台不再写入时的 EPIPE 不算错误 */ })
    let pending = ""
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      pending += chunk
      for (let index = pending.indexOf("\n"); index !== -1; index = pending.indexOf("\n")) {
        this.send({ t: "stream.stdout", streamId: frame.streamId, data: pending.slice(0, index).replace(/\r$/, "") })
        pending = pending.slice(index + 1)
      }
    })
    let stderr = 0
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.length
      this.send({ t: "stream.stderr", streamId: frame.streamId, bytes: stderr })
    })
    child.on("exit", (code, signal) => finish({ t: "stream.exit", streamId: frame.streamId, code, signal: signal ?? null }))
  }
}

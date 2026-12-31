import {reapNestedGroups} from "./task-groups.js"
/**
 * ACP 流：一个流对应一个 ACP Agent 进程，Daemon 只做字节/行级搬运，绝不解析或改写帧内容。
 *
 * 时序上有一条硬要求：平台发出 `stream.open` 后会立刻送出首批 `stream.stdin`（ACP initialize），
 * 不会等 `stream.spawned`。因此流在「定位运行时 + 启动进程」期间必须缓存随后的 stdin 数据，
 * 等进程起来后按到达顺序写入；启动失败则丢弃缓存，不回放。同一个窗口期内的 `stream.kill` 与
 * `stream.stdin.end` 同样必须生效：kill 不再启动进程、直接按被信号结束上报；end 记下来，进程起来后
 * 立刻关闭 stdin。
 *
 * 流的生命周期只由 `stream.exit` / `stream.failed` 收尾（协议里没有 release），Daemon 上报后自行回收。
 *
 * 单行上限与 ACP 一致（1 MiB）：超限说明对端没有按行分帧，继续转发只会把 WebSocket 撑断，
 * 所以直接回 `stream.failed frame_too_large` 并结束整棵进程树。
 */
import { guardedChild } from "./turn-guard.js"
import { ensureWorkspace } from "./background.js"
import { DAEMON_RPC_ERROR } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { prepareLaunch, type NativeHarnessMode } from "./session-guards.js"
import { posixLaunch } from "./posix.js"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs"
import { macDesktop } from "./mac-adapters.js"
import { macBackground } from "./mac-background.js"
import path from "node:path"
import { constants, setPriority } from "node:os"
import { setTimeout as delay } from "node:timers/promises"
import type { WindowsRuntimeId } from "./agent-scripts.js"
import { isWindowsRuntimeId } from "./agent-scripts.js"
import type { Logger } from "./log.js"
import { electronShimPath } from "./paths.js"
import { ELECTRON_CONSOLE_SHIM, buildLaunch, locateRuntime, RpcError, type CommandRunner, type RuntimeFacts } from "./rpc.js"

/** 与 `ACP_MAX_FRAME_BYTES` 同一个值：Daemon 不 import 平台模块，避免把 logger 之类带进 EXE。 */
export const STREAM_MAX_LINE_BYTES = 1024 * 1024
/** 定位运行时最多几秒，但平台可能已经塞了不少 ACP 请求；超出这个量说明对端行为异常。 */
const MAX_BUFFERED_INPUT_BYTES = 16 * 1024 * 1024
/** stderr 只累计字节数，按固定间隔上报，避免逐块发帧。 */
const STDERR_REPORT_INTERVAL_MS = 5000
/**
 * `exit` 可能早于 stdout 中尚未读出的数据（Node 的 stdio 管道与进程退出的竞态），
 * 所以退出后先给一小段排空窗口再定案；`close`（stdio 全部关闭）先到则立即定案。
 */
const DRAIN_GRACE_MS = 250

const EMPTY = Buffer.alloc(0)

export interface StreamLaunch {
  /** Set only by the local Mac runtime resolver, never by a wire request. */
  macHome?: string
  harnessRunner?: string
  codexShell?: boolean
  modelProvider?: string
  dshDesktopCli?: string
  /** Local ZCode application bundle only. Never taken from the ACP request. */
  zcodePackages?: string
  file: string
  args: string[]
  env: Record<string, string>
}

export type StreamLauncher = (preset: WindowsRuntimeId, request?: { probe: boolean; native: boolean; signal: AbortSignal }) => Promise<StreamLaunch>

export interface StreamSink {
  spawned(streamId: string, pid: number, modelProvider?: string): void
  stdout(streamId: string, data: string): void
  stderr(streamId: string, bytes: number): void
  exit(streamId: string, code: number | null, signal: string | null): void
  failed(streamId: string, code: string, message?: string): void
}

export interface StreamManagerOptions {
  launch: StreamLauncher
  sink: StreamSink
  log: Logger
  guardArgs?: string[]
  maxStreams?: number
  daemonHome?: string
  onZcodeClosed?: (root: string) => void
  /** 注入目录判定，测试用合成目录。 */
  isDirectory?: (dir: string) => boolean
  /** 注入结束进程树，测试里换成可观测的假实现。 */
  killTree?: (pid: number, force: boolean, child: ChildProcess) => void
  stderrReportIntervalMs?: number
  drainGraceMs?: number
}

/**
 * Windows 上必须先 `taskkill /T` 再兜底 kill：ACP agent 常派生 node/electron 子进程，
 * 只结束直接子进程会留下失控的孤儿进程。
 */
export function killProcessTree(pid: number, child: ChildProcess, platform: NodeJS.Platform = process.platform, onTreeSignal?: () => void): void {
  if (child.exitCode !== null || child.signalCode !== null || pid <= 1 || child.pid !== pid) return
  if (platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", shell: false })
      // Do not kill the root before taskkill has enumerated its children.
      const fallback = () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      }
      const timer = setTimeout(fallback, 3000).unref()
      killer.on("error", fallback)
      killer.once("close", code => {
        clearTimeout(timer)
        if (code !== 0) fallback()
        else onTreeSignal?.()
      })
      return
    } catch {
      // 同上。
    }
  }
  if (platform !== "win32" && pid > 1) {
    try { process.kill(-pid, "SIGKILL"); onTreeSignal?.(); return } catch { /* already exited */ }
  }
  try {
    child.kill("SIGKILL")
  } catch {
    // 进程可能已经退出：结束进程树是尽力而为。
  }
}

class AcpStream {
  private child: ChildProcess | null = null
  private pid: number | null = null
  /** 已收到 `stream.open`，但进程还没起来：此时 stdin 数据按到达顺序缓存。 */
  private readonly buffered: string[] = []
  private bufferedBytes = 0
  private pending: Buffer = EMPTY
  private stderrBytes = 0
  private stderrReported = 0
  private stderrTimer: NodeJS.Timeout | null = null
  private drainTimer: NodeJS.Timeout | null = null
  private exitCode: number | null = null
  private exitSignal: string | null = null
  private finished = false
  private exited = false
  private yielding = false
  /** `stream.stdin.end` 已经到达：进程起来后要立刻关闭它的 stdin。 */
  private inputEnded = false

  constructor(
    readonly streamId: string,
    readonly preset: WindowsRuntimeId,
    readonly probe: boolean,
    private readonly cwd: string,
    private readonly options: StreamManagerOptions,
    private readonly onDone: (streamId: string) => void,
  ) {}

  /** 不与调用方竞争：定位与启动都在后台完成，期间的 stdin 先进缓存。 */
  private readonly pendingLaunch = new AbortController()

  start(storage?: string, codexActive?: () => boolean, owner = false, nativeMode?: NativeHarnessMode): void {
    const probe = this.probe
    const personal = owner && !probe
    const { signal } = this.pendingLaunch
    void this.options.launch(this.preset, { probe, native: storage !== undefined, signal }).then(
      async (launch) => {
        if (this.finished) return
        try {
          const prepared = await prepareLaunch(this.preset, launch, signal, probe, storage, this.options.daemonHome, personal, nativeMode)
          let isolated: Awaited<ReturnType<typeof macBackground>> | undefined
          const release = () => {
            isolated?.release()
            prepared.release()
            if (this.preset === "zcode" && !probe && storage && storage !== "desktop")
              this.options.onZcodeClosed?.(storage)
          }
          try {
            if (launch.macHome && this.preset !== "codeagent" && (probe || storage !== "desktop")) {
              if (!prepared.home) throw Error("缺少隔离目录")
              isolated = await macBackground(prepared.launch, {
                daemon: launch.macHome, home: prepared.home, cwd: this.cwd, probe, codexActive, personal,
              })
            }
            this.spawn(isolated?.launch ?? prepared.launch, !!isolated, prepared.launch.modelProvider)
          } finally {
            if (this.child) this.child.once("close", release)
            else release()
          }
        } catch {
          this.fail("spawn_failed", "无法安全初始化助手环境")
        }
      },
      // 本机限流与运行时定位失败分开上报。
      (error: unknown) => this.fail(error instanceof RpcError && error.code === DAEMON_RPC_ERROR.HOST_BUSY
        ? "too_many_streams" : "spawn_failed", error instanceof Error ? error.message : "运行时定位失败"),
    )
  }

  private spawn(launch: StreamLaunch, isolated: boolean, modelProvider?: string): void {
    if (this.finished) return
    let child: ChildProcess
    try {
      const env = isolated ? launch.env : { ...process.env, ...launch.env }
      child = this.options.guardArgs ? guardedChild(this.options.guardArgs,launch,this.cwd,env) : spawn(launch.file, [...launch.args], {
        cwd: this.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
      })
    } catch (error) {
      this.fail("spawn_failed", error instanceof Error ? error.message : "进程无法启动")
      return
    }
    this.child = child
    let spawned = false
    child.on("spawn", () => {
      spawned = true
      if (this.finished) {
        this.killTree()
        return
      }
      this.pid = child.pid ?? null
      if (this.pid !== null) {
        // Only lower the priority of our own child, never a discovered desktop PID.
        try { setPriority(this.pid, constants.priority.PRIORITY_BELOW_NORMAL) } catch { /* Unsupported or already exited. */ }
        this.options.sink.spawned(this.streamId, this.pid, modelProvider)
      }
      this.options.log.info("stream", `进程已启动 streamId=${this.streamId} preset=${this.preset} pid=${this.pid ?? "-"}`)
      this.startStderrTimer()
      this.flush()
    })
    child.stdin?.on("error", () => {
      // 写失败只影响后续输入；进程退出会经 exit/close 收尾。
    })
    child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk))
    child.stdout?.on("error", () => {
      if (!this.finished && !this.exited) this.killTree()
      this.finishExit(null, null)
    })
    // stderr 可能含环境信息与提示文案：只累计字节数，不保留内容，必须消费否则子进程会阻塞。
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrBytes += chunk.length
    })
    child.stderr?.on("error", () => {
      // 诊断流读取失败不影响协议。
    })
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (spawned) {
        this.options.log.warn("stream", `进程操作失败 streamId=${this.streamId} code=${typeof error.code === "string" ? error.code : "ERR"}`)
        return
      }
      this.fail("spawn_failed", `进程无法启动：${typeof error.code === "string" ? error.code : error.message}`)
    })
    child.on("exit", (code, signal) => {
      if (this.exited) return
      this.exited = true
      // On POSIX spawn(detached) made this child its own process-group leader.
      // An adapter can exit before its workers, leaving our pipes and home lock
      // open forever. Reap only this group, before reporting the stream exit.
      if (process.platform !== "win32" && this.pid !== null && this.pid > 1) {
        try { process.kill(-this.pid, "SIGKILL") } catch { /* no group members left */ }
      }
      if (this.finished) return
      this.scheduleDrain(code, signal)
    })
    child.on("close", (code, signal) => {
      this.finishExit(code, signal)
    })
  }

  /** `exit` 先到时给 stdout 一小段排空窗口；`close` 先到就直接收尾。 */
  private scheduleDrain(code: number | null, signal: string | null): void {
    const grace = this.options.drainGraceMs ?? DRAIN_GRACE_MS
    this.exitCode = code
    this.exitSignal = signal
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null
      this.finishExit(code, signal)
    }, grace)
    this.drainTimer.unref()
  }

  private finishExit(code: number | null, signal: string | null): void {
    if (this.finished) return
    this.finished = true
    this.stopPendingWork()
    const finalCode = code ?? this.exitCode
    const finalSignal = signal ?? this.exitSignal
    // 协议只允许送完整行：流结束时没有换行的残行直接丢弃（与 agent 直接接管道时的行为一致）。
    this.pending = EMPTY
    this.reportStderr(true)
    if (this.yielding) this.options.sink.failed(this.streamId, "too_many_streams")
    else this.options.sink.exit(this.streamId, finalCode, finalSignal)
    this.options.log.info("stream", `进程退出 streamId=${this.streamId} code=${finalCode ?? "-"} signal=${finalSignal ?? "-"} stderr=${this.stderrBytes}B`)
    this.onDone(this.streamId)
  }

  private onStdout(chunk: Buffer): void {
    if (this.finished) return
    const data = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk])
    let start = 0
    for (let index = 0; index < data.length; index += 1) {
      if (data[index] !== 0x0a) continue
      const line = data.subarray(start, index)
      start = index + 1
      if (this.finished) return
      // 完整行同样受 1 MiB 限制：平台侧的 ACP 连接按这个上限分帧，超长行只能在 Daemon 这一端断路。
      if (line.length > STREAM_MAX_LINE_BYTES) {
        this.fail("frame_too_large", "单行超过 1 MiB，已结束该进程")
        return
      }
      this.options.sink.stdout(this.streamId, stripCr(line.toString("utf8")))
    }
    // subarray 共享底层内存，必须复制；否则下一次 concat 会把已发出的内容再带出来。
    const rest = data.subarray(start)
    this.pending = rest.length === 0 ? EMPTY : Buffer.from(rest)
    if (this.pending.length > STREAM_MAX_LINE_BYTES) this.fail("frame_too_large", "单行超过 1 MiB，已结束该进程")
  }

  private startStderrTimer(): void {
    const interval = this.options.stderrReportIntervalMs ?? STDERR_REPORT_INTERVAL_MS
    if (interval <= 0) return
    this.stderrTimer = setInterval(() => this.reportStderr(false), interval)
    this.stderrTimer.unref()
  }

  private reportStderr(force: boolean): void {
    if (this.stderrBytes === this.stderrReported && !(force && this.stderrBytes > 0)) return
    this.stderrReported = this.stderrBytes
    this.options.sink.stderr(this.streamId, this.stderrBytes)
  }

  private stopPendingWork(): void {
    this.pendingLaunch.abort()
    if (this.stderrTimer !== null) clearInterval(this.stderrTimer)
    if (this.drainTimer !== null) clearTimeout(this.drainTimer)
    this.stderrTimer = null
    this.drainTimer = null
  }

  /**
   * 启动完成：按到达顺序回放缓存（直接写管道，不能用 `write()`——`stdin.end` 早到时它会拒绝），
   * 再按需关闭 stdin。
   */
  private flush(): void {
    if (this.finished || this.child === null) return
    const pending = this.buffered.splice(0, this.buffered.length)
    this.bufferedBytes = 0
    for (const data of pending) {
      if (this.finished) return
      try {
        this.child.stdin?.write(data)
      } catch {
        // 写失败由 exit/close 收尾。
      }
    }
    if (this.finished || !this.inputEnded) return
    try {
      this.child.stdin?.end()
    } catch {
      // 同上。
    }
  }

  write(data: string): void {
    if (this.finished || this.inputEnded) return
    if (this.child === null) {
      this.bufferedBytes += Buffer.byteLength(data, "utf8")
      if (this.bufferedBytes > MAX_BUFFERED_INPUT_BYTES) {
        this.fail("frame_too_large", "启动前的输入缓存超出上限，已结束该进程")
        return
      }
      this.buffered.push(data)
      return
    }
    try {
      this.child.stdin?.write(data)
    } catch {
      // 写失败由 stdin 的 error 事件与进程退出体现。
    }
  }

  /** 进程还没起来时也要记下来：起来后立刻关闭 stdin，行为与直接写管道一致。 */
  endInput(): void {
    if (this.finished || this.inputEnded) return
    this.inputEnded = true
    this.child?.stdin?.end()
  }

  /** force=false 只结束直接子进程；force=true 结束整棵树（见 killProcessTree）。 */
  kill(force: boolean): void {
    if (this.finished) return
    const child = this.child
    if (child === null) {
      // 进程还没起来：不启动它，直接按「被信号结束」上报，缓存全部丢弃。
      this.finishBeforeSpawn()
      return
    }
    if (force) {
      this.killTree()
      return
    }
    try {
      child.kill()
    } catch {
      // 进程可能已经退出。
    }
  }

  // 只有被正式任务回收的探测才上报忙。已启动的进程必须等实际退出后才能释放名额。
  yieldForTask(): void {
    if (!this.probe || this.finished || this.exited || this.yielding) return
    if (!this.child) return this.fail("too_many_streams")
    this.yielding = true
    this.killTree()
  }

  /** 断线/停止时忘记该流；进程仍在则结束整棵树。 */
  dispose(): void {
    if (this.finished) {
      this.onDone(this.streamId)
      return
    }
    this.killTree()
    this.finished = true
    this.stopPendingWork()
    this.onDone(this.streamId)
  }

  private killTree(): void {
    const child = this.child
    if (child === null) return
    const pid = this.pid ?? child.pid ?? null
    if (pid === null) {
      try {
        child.kill("SIGKILL")
      } catch {
        // 尽力而为。
      }
      return
    }
    const killer = this.options.killTree
    if (killer !== undefined) {
      killer(pid, true, child)
      return
    }
    if (this.options.guardArgs && child.exitCode===null && child.signalCode===null) reapNestedGroups(pid)
    killProcessTree(pid, child)
  }

  /** 未启动就被 kill：回 `exit{code:null, signal:"SIGKILL"}`，与真的被强杀一致。 */
  private finishBeforeSpawn(): void {
    if (this.finished) return
    this.finished = true
    this.exitSignal = "SIGKILL"
    this.stopPendingWork()
    this.buffered.length = 0
    this.bufferedBytes = 0
    this.pending = EMPTY
    this.options.sink.exit(this.streamId, null, "SIGKILL")
    this.options.log.info("stream", `流在启动前被结束 streamId=${this.streamId}`)
    this.onDone(this.streamId)
  }

  private fail(code: string, message?: string): void {
    if (this.finished) return
    this.finished = true
    this.stopPendingWork()
    this.buffered.length = 0
    this.bufferedBytes = 0
    this.pending = EMPTY
    this.killTree()
    this.options.sink.failed(this.streamId, code, message)
    this.options.log.warn("stream", `流失败 streamId=${this.streamId} code=${code}`)
    this.onDone(this.streamId)
  }
}

/** 平台写回的是 `data + "\n"`；行尾的 `\r` 去掉，与 `apps/smbot` 的 ACP 分帧一致。 */
function stripCr(value: string): string {
  return value.endsWith("\r") ? value.slice(0, -1) : value
}

export class StreamManager {
  private readonly streams = new Map<string, AcpStream>()
  private readonly maxStreams: number
  private readonly isDirectory: (dir: string) => boolean

  constructor(private readonly options: StreamManagerOptions) {
    this.maxStreams = options.maxStreams ?? 16
    this.isDirectory = options.isDirectory ?? defaultIsDirectory
  }

  get size(): number {
    return this.streams.size
  }

  get tasks(): number {
    let n = 0
    for (const stream of this.streams.values()) if (!stream.probe) n++
    return n
  }

  get probes(): number {
    return this.size - this.tasks
  }

  // Older platforms omit the flag for ephemeral Codex catalogs. Only a
  // native turn may wait on these streams. They must never be killed.
  get unmarkedCodex(): number {
    let n = 0
    for (const stream of this.streams.values()) if (!stream.probe && stream.preset === "codex") n++
    return n
  }

  // Give an in-flight catalog request time to finish. Only retire surplus
  // probes, and wait for their actual exit before spawning a replacement.
  async yieldProbes(keep: number, signal: AbortSignal, native = false, graceMs = 10_000): Promise<boolean> {
    const deadline = performance.now() + graceMs
    let retired = false
    while (this.probes + (native ? this.unmarkedCodex : 0) > keep) {
      signal.throwIfAborted()
      if (performance.now() >= deadline) {
        if (performance.now() >= deadline + 2000) return false
        if (!retired) {
          retired = true
          const probes = [...this.streams.values()].filter(s => s.probe)
          for (const stream of probes.slice(keep)) stream.yieldForTask()
        }
      }
      await delay(50, undefined, { signal })
    }
    return true
  }

  has(streamId: string): boolean {
    return this.streams.has(streamId)
  }

  /**
   * 校验并登记流。**不等待进程启动**：平台紧接着就会送 `stream.stdin`，
   * 这里一 await，那些帧就会在进程起来之前被丢掉。
   */
  open(frame: { streamId: string; preset: string; cwd: string; probe?: boolean }, storage?: string, codexActive?: () => boolean, owner = false, nativeMode?: NativeHarnessMode): void {
    const { streamId, preset, cwd } = frame
    if (typeof streamId !== "string" || streamId.length === 0 || streamId.length > 200) {
      this.options.sink.failed(String(streamId), "invalid_params", "streamId 无效")
      return
    }
    if (this.streams.has(streamId)) {
      this.options.sink.failed(streamId, "invalid_params", "streamId 重复")
      return
    }
    if (!isWindowsRuntimeId(preset)) {
      this.options.sink.failed(streamId, "invalid_params", "未知的 ACP 预设")
      return
    }
    if (typeof cwd !== "string" || !path.isAbsolute(cwd) || !this.isDirectory(cwd)) {
      this.options.sink.failed(streamId, "invalid_params", "工作目录不存在或不是绝对路径")
      return
    }
    if (this.streams.size >= this.maxStreams) {
      this.options.sink.failed(streamId, "too_many_streams", `同时最多 ${this.maxStreams} 个 ACP 流`)
      return
    }
    const stream = new AcpStream(streamId, preset, frame.probe === true, cwd, this.options, (id) => {
      this.streams.delete(id)
    })
    this.streams.set(streamId, stream)
    stream.start(storage, codexActive, owner, nativeMode)
  }

  write(streamId: string, data: string): void {
    const stream = this.streams.get(streamId)
    if (stream === undefined || typeof data !== "string") return
    stream.write(data)
  }

  endInput(streamId: string): void {
    this.streams.get(streamId)?.endInput()
  }

  kill(streamId: string, force: boolean): void {
    this.streams.get(streamId)?.kill(force === true)
  }

  /** 断线时必须结束所有进程树：否则重连后旧 agent 仍在跑，没人认领。 */
  closeAll(reason: string): void {
    const ids = [...this.streams.keys()]
    for (const streamId of ids) {
      const stream = this.streams.get(streamId)
      if (stream === undefined) continue
      this.options.log.warn("stream", `结束残留流 streamId=${streamId} 原因=${reason}`)
      stream.dispose()
    }
    this.streams.clear()
  }
}

function defaultIsDirectory(dir: string): boolean {
  try {
    ensureWorkspace(dir)
    return existsSync(dir) && statSync(dir).isDirectory()
  } catch {
    return false
  }
}

export interface RuntimeLauncherOptions {
  runner: CommandRunner
  home: string
  log: Logger
  platform?: NodeJS.Platform
}

/** 默认启动器：PowerShell 定位运行时 → 按原 `CMD_WRITER` 语义生成参数与环境变量。 */
export function createRuntimeLauncher(options: RuntimeLauncherOptions): StreamLauncher {
  // 同一 Daemon 同时冷启动同一预设时只启动一份 PowerShell。仅共享定位结果，
  // 不共享会话或子进程，成功与失败都即时清理，安装或升级后下一次重新定位。
  const locating = new Map<WindowsRuntimeId, Promise<RuntimeFacts>>()
  return async (preset) => {
    const platform = options.platform ?? process.platform
    if (platform === "linux") return posixLaunch(preset)
    if (platform === "darwin") {
      const launch = posixLaunch(preset, process.env, macDesktop(() => {
        ensureElectronShim(options.home)
        return electronShimPath(options.home)
      }, options.home))
      return { ...launch, macHome: options.home }
    }
    if (platform !== "win32") {
      throw new RpcError("daemon_not_supported", "当前平台不支持启动 ACP 运行时")
    }
    let lookup = locating.get(preset)
    if (!lookup) {
      lookup = locateRuntime(options.runner, preset).finally(() => locating.delete(preset))
      locating.set(preset, lookup)
    }
    const facts = await lookup
    if (facts.electron === true) ensureElectronShim(options.home)
    return buildLaunch(facts, electronShimPath(options.home))
  }
}

/** Electron 桌面端的 console shim 是固定内容，不存在时才写；内容变化时覆盖。 */
function ensureElectronShim(home: string): void {
  const file = electronShimPath(home)
  try {
    if (existsSync(file)) return
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, ELECTRON_CONSOLE_SHIM, { encoding: "utf8", mode: 0o600 })
  } catch {
    // 写不出 shim 时 Electron 仍能启动，只是 console 输出可能污染 ACP 流。
  }
}

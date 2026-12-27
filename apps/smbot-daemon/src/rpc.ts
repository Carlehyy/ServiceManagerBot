/**
 * RPC：环境检测、npm 安装，以及单个预设的运行时定位。
 *
 * 解析函数是纯函数，便于用固定样例断言；执行层统一走 `CommandRunner`，测试可以注入假输出，
 * 不必真的启动 PowerShell。Daemon 只回报原始事实（home / 已安装 id / 缺失原因码），
 * 文案映射留在平台侧，避免同一句话在两个地方各写一遍。
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process"
import { existsSync } from "node:fs"
import { DAEMON_RPC_ERROR, type DaemonInspectResult, type DaemonInstallResult, type DaemonRpcErrorCode } from "../../smbot/src/agent/acp/daemon-protocol.js"
import {
  ELECTRON_CONSOLE_SHIM,
  WINDOWS_INSPECT_MARKER,
  WINDOWS_NPM_MISSING_MARKER,
  WINDOWS_RESOLVE_MARKER,
  WINDOWS_RUNTIME_IDS,
  powerShellInvocation,
  windowsInspectCommand,
  windowsNpmInstallCommand,
  windowsResolveCommand,
  type WindowsRuntimeId,
} from "./agent-scripts.js"

/**
 * 检测含 PowerShell 冷启动，60s 足够；安装走网络，给 9.5 分钟。
 * 平台侧等 10 分钟，这里先超时才能把确定的原因回给平台，并在超时时结束整棵进程树。
 */
export const INSPECT_TIMEOUT_MS = 60_000
export const INSTALL_TIMEOUT_MS = 570_000
const INSPECT_MAX_BYTES = 64 * 1024
const INSTALL_MAX_BYTES = 256 * 1024
/** 安装输出只回末尾若干字符，供管理员排查。 */
export const INSTALL_TAIL_MAX = 4000

const CONTROL = /[\u0000-\u001f\u007f]/
const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/
const WINDOWS_UNC_ABSOLUTE = /^\\\\[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/
const WINDOWS_INVALID_PATH = /[<>"|?*]/
const WINDOWS_MISSING_CODES = new Set(["node", "package", "app", "desktop"])

/** 与平台 `launch.ts` 同一判定：必须带盘符或是明确的 UNC 共享路径。 */
export function isWindowsAbsolute(value: string): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && !CONTROL.test(value)
    && !WINDOWS_INVALID_PATH.test(value)
    && (WINDOWS_DRIVE_ABSOLUTE.test(value) || WINDOWS_UNC_ABSOLUTE.test(value))
}

function markedBody(stdout: string, marker: string): string[] | null {
  const lines = stdout.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
  const start = lines.indexOf(marker)
  const end = start === -1 ? -1 : lines.indexOf(marker, start + 1)
  return end === -1 ? null : lines.slice(start + 1, end)
}

/**
 * Windows 输出带预设 ID；合法的新缺失码可向前兼容，但不映射成未知说明。
 * 与平台 `parseWindowsInspect` 行为一致，只是结果直接是协议里的 `DaemonInspectResult`。
 */
export function parseWindowsInspect(stdout: string): DaemonInspectResult | null {
  const body = markedBody(stdout, WINDOWS_INSPECT_MARKER)
  if (body === null || body.length !== WINDOWS_RUNTIME_IDS.length + 1) return null
  const runtimes: NonNullable<DaemonInspectResult["runtimes"]> = {}
  const installed: string[] = []
  const missing: { id: string; code: string | null }[] = []
  for (const [index, id] of WINDOWS_RUNTIME_IDS.entries()) {
    const line = body[index + 1] ?? ""
    const source = new RegExp(`^${id}:ok:(adapter|mixed|cli)$`).exec(line)?.[1]
    if (source === "adapter" || source === "mixed" || source === "cli") runtimes[id] = { source, desktop: "off" }
    if (line === `${id}:ok` || runtimes[id]) {
      installed.push(id)
      continue
    }
    const match = new RegExp(`^${id}:missing(?::([a-z0-9_]{1,16}))?$`).exec(line)
    if (match === null) return null
    const code = match[1]
    missing.push({ id, code: code !== undefined && WINDOWS_MISSING_CODES.has(code) ? code : null })
  }
  const home = body[0] ?? ""
  return { home: isWindowsAbsolute(home) ? home : null, installed, missing, ...(Object.keys(runtimes).length ? { runtimes } : {}) }
}

/** PowerShell 解析出的运行时事实；可选的键用来区分「空值」与「该预设不适用」。 */
export interface RuntimeFacts {
  file: string
  args: string[]
  /** zcode：`ZCODE_BIN` 的值，空串表示显式清空。 */
  zcodeBin?: string
  /** codeagent：`CLI_INSTALL_DIR` 与可选的自签证书。 */
  installDir?: string
  certFile?: string
  /** deepseek：Electron 桌面端，需要 `ELECTRON_RUN_AS_NODE` 与 console shim。 */
  electron?: boolean
}

export type RuntimeResolution = { missing: string | null } | { runtime: RuntimeFacts }

export function parseRuntimeFacts(stdout: string): RuntimeResolution | null {
  const body = markedBody(stdout, WINDOWS_RESOLVE_MARKER)
  if (body === null) return null
  let file: string | null = null
  const args: string[] = []
  const facts: RuntimeFacts = { file: "", args }
  let missing: string | null = null
  let hasZcodeBin = false
  let hasInstallDir = false
  for (const line of body) {
    const at = line.indexOf("=")
    if (at < 0) return null
    const key = line.slice(0, at)
    const value = line.slice(at + 1)
    if (key === "missing") {
      missing = value === "" ? null : value
      continue
    }
    if (key === "file") {
      if (!isWindowsAbsolute(value)) return null
      file = value
      continue
    }
    if (key === "arg") {
      args.push(value)
      continue
    }
    if (key === "zcodebin") {
      hasZcodeBin = true
      facts.zcodeBin = value
      continue
    }
    if (key === "installdir") {
      if (!isWindowsAbsolute(value)) return null
      hasInstallDir = true
      facts.installDir = value
      continue
    }
    if (key === "certfile") {
      if (!isWindowsAbsolute(value)) return null
      facts.certFile = value
      continue
    }
    if (key === "electron") {
      facts.electron = value === "1"
      continue
    }
    return null
  }
  if (file === null) {
    // 只有 missing 行是合法的「找不到」；两者都没有说明输出被截断或污染。
    if (missing === null && body.length === 0) return null
    return { missing }
  }
  if (!hasZcodeBin) delete facts.zcodeBin
  if (!hasInstallDir) {
    delete facts.installDir
    delete facts.certFile
  }
  facts.file = file
  return { runtime: facts }
}

export interface CommandRequest {
  file: string
  args: string[]
  env: NodeJS.Dict<string>
  cwd?: string
  timeoutMs: number
  maxBytes: number
}

export interface CommandResult {
  /** 进程退出码；超时或输出超限时为 null。 */
  code: number | null
  stdout: string
  stderrBytes: number
  timedOut: boolean
  /** 输出超过上限：结果是半截的，调用方必须按失败处理。 */
  overflowed: boolean
}

export type CommandRunner = (request: CommandRequest) => Promise<CommandResult>

export type SpawnProcess = (file: string, args: string[], options: SpawnOptions) => ChildProcess

export interface SpawnRunnerOptions {
  /** 注入进程创建：测试用来断言超时时是否结束了整棵进程树。 */
  createProcess?: SpawnProcess
  platform?: NodeJS.Platform
}

/** taskkill 自己卡住时也不能把 PowerShell 留在后台。 */
const TASKKILL_WAIT_MS = 5000

/**
 * 超时必须结束整棵进程树：PowerShell 只是个壳，真正在跑的是它派生的 `node npm-cli.js`。
 * 只杀壳会留下后台安装进程，用户重试后就是两个 npm 并发安装。
 * 必须先让 `taskkill /T` 做完再结束 PowerShell：先杀壳会让 npm 失去父子关系，`/T` 就找不到了。
 * `taskkill /T` 对「父进程已退出、已被重新挂到别处的孙进程」无效，这是已知的残余风险。
 */
function killProcessTree(child: ChildProcess, createProcess: SpawnProcess, platform: NodeJS.Platform): void {
  const pid = child.pid
  if (platform !== "win32" || typeof pid !== "number") {
    killChild(child)
    return
  }
  let killer: ChildProcess
  try {
    killer = createProcess("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", shell: false })
  } catch {
    // taskkill 起不来：只剩结束直接子进程这一条路。
    killChild(child)
    return
  }
  let done = false
  const finish = (): void => {
    if (done) return
    done = true
    killChild(child)
  }
  killer.on("close", finish)
  killer.on("error", finish)
  setTimeout(finish, TASKKILL_WAIT_MS).unref()
}

function killChild(child: ChildProcess): void {
  try {
    child.kill("SIGKILL")
  } catch {
    // 进程可能已经退出：结束进程树是尽力而为。
  }
}

/**
 * 默认执行器：`shell:false`、隐藏窗口、stdin 立即关闭。
 * stderr 只计字节数（可能含路径等环境信息），不保留内容。
 */
export function createSpawnRunner(options: SpawnRunnerOptions = {}): CommandRunner {
  const createProcess = options.createProcess ?? ((file, args, spawnOptions) => spawn(file, args, spawnOptions))
  const platform = options.platform ?? process.platform
  return (request) => new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child = createProcess(request.file, [...request.args], {
        cwd: request.cwd,
        env: { ...request.env },
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      })
    } catch {
      reject(new Error("进程无法启动"))
      return
    }
    const chunks: Buffer[] = []
    let bytes = 0
    let stderrBytes = 0
    let settled = false
    let timedOut = false
    let overflowed = false
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(chunks).toString("utf8"), stderrBytes, timedOut, overflowed })
    }
    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child, createProcess, platform)
      finish(null)
    }, request.timeoutMs)
    timer.unref()
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return
      bytes += chunk.length
      if (bytes > request.maxBytes) {
        overflowed = true
        killProcessTree(child, createProcess, platform)
        finish(null)
        return
      }
      chunks.push(chunk)
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length
    })
    child.on("error", () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new Error("进程无法启动"))
      }
    })
    child.on("close", (code) => finish(code))
  })
}

export const spawnRunner: CommandRunner = createSpawnRunner()

/** 只用协议里定义的错误码：平台按码映射中文说明，未知码只会得到通用提示。 */
export class RpcError extends Error {
  readonly code: DaemonRpcErrorCode | string
  constructor(code: DaemonRpcErrorCode | string, message: string) {
    super(message)
    this.name = "RpcError"
    this.code = code
  }
}

async function runPowerShell(runner: CommandRunner, script: string, timeoutMs: number, maxBytes: number): Promise<string> {
  const invocation = powerShellInvocation(script)
  const result = await runner({ ...invocation, timeoutMs, maxBytes })
  if (result.timedOut) throw new RpcError(DAEMON_RPC_ERROR.TIMEOUT, "PowerShell 执行超时，已终止")
  if (result.overflowed) throw new RpcError(DAEMON_RPC_ERROR.FAILED, "PowerShell 输出超出上限，已终止")
  if (result.code !== 0) throw new RpcError(DAEMON_RPC_ERROR.FAILED, `PowerShell 退出码 ${result.code ?? "-"}`)
  return result.stdout
}

/** `inspect` RPC：只回报原始事实，解析不出固定 marker 就是检测失败。 */
export async function inspectEnvironment(runner: CommandRunner): Promise<DaemonInspectResult> {
  const stdout = await runPowerShell(runner, windowsInspectCommand(), INSPECT_TIMEOUT_MS, INSPECT_MAX_BYTES)
  const parsed = parseWindowsInspect(stdout)
  if (parsed === null) throw new RpcError(DAEMON_RPC_ERROR.FAILED, "环境检测输出无法解析")
  return parsed
}

/** `stream.open` 前的运行时定位；找不到时带中文原因，直接回给平台。 */
export async function locateRuntime(runner: CommandRunner, preset: WindowsRuntimeId): Promise<RuntimeFacts> {
  const stdout = await runPowerShell(runner, windowsResolveCommand(preset), INSPECT_TIMEOUT_MS, INSPECT_MAX_BYTES)
  const parsed = parseRuntimeFacts(stdout)
  if (parsed === null) throw new RpcError(DAEMON_RPC_ERROR.SPAWN_FAILED, "运行时定位输出无法解析")
  if ("missing" in parsed) {
    throw new RpcError(DAEMON_RPC_ERROR.SPAWN_FAILED, `未找到运行 ${preset} 所需的组件${parsed.missing === null ? "" : `（${parsed.missing}）`}`)
  }
  return parsed.runtime
}

export interface RuntimeLaunch {
  file: string
  args: string[]
  env: Record<string, string>
}

/**
 * 按原 `CMD_WRITER` 的语义把运行时事实翻成启动参数：zcode 设 `ZCODE_BIN`；
 * codeagent 设 `CLI_INSTALL_DIR`、证书存在时补 `NODE_EXTRA_CA_CERTS`/`SSL_CERT_FILE` 并清空四个代理变量；
 * deepseek 用 `ELECTRON_RUN_AS_NODE=1` + `--require` 注入 console shim（放在其它参数之前）。
 */
export function buildLaunch(facts: RuntimeFacts, shimFile: string, exists: (file: string) => boolean = existsSync): RuntimeLaunch {
  const env: Record<string, string> = {}
  const args = [...facts.args]
  if (facts.zcodeBin !== undefined) env.ZCODE_BIN = facts.zcodeBin
  if (facts.installDir !== undefined) {
    env.CLI_INSTALL_DIR = facts.installDir
    if (facts.certFile !== undefined && exists(facts.certFile)) {
      env.NODE_EXTRA_CA_CERTS = facts.certFile
      env.SSL_CERT_FILE = facts.certFile
    }
    env.HTTP_PROXY = ""
    env.HTTPS_PROXY = ""
    env.http_proxy = ""
    env.https_proxy = ""
  }
  if (facts.electron === true) {
    env.ELECTRON_RUN_AS_NODE = "1"
    args.unshift("--require", shimFile)
  }
  return { file: facts.file, args, env }
}

/** 安装输出末尾若干字符；按字符（不是字节）截断，避免切碎多字节字符。 */
export function tailOf(text: string, max = INSTALL_TAIL_MAX): string {
  return text.length <= max ? text : text.slice(text.length - max)
}

/**
 * `install` RPC：只执行固定清单里的 npm 包。调用方已经按预设白名单过滤，
 * 这里再确认包名非空，避免空参数被当成「安装全部」。
 */
export async function installPackages(runner: CommandRunner, packages: readonly string[]): Promise<DaemonInstallResult> {
  if (packages.length === 0) throw new RpcError(DAEMON_RPC_ERROR.NOT_ALLOWED, "该预设没有可自动安装的 npm 包")
  const script = windowsNpmInstallCommand(packages)
  const invocation = powerShellInvocation(script)
  const result = await runner({ ...invocation, timeoutMs: INSTALL_TIMEOUT_MS, maxBytes: INSTALL_MAX_BYTES })
  const output = result.stdout
  if (output.includes(WINDOWS_NPM_MISSING_MARKER)) throw new RpcError(DAEMON_RPC_ERROR.FAILED, "未找到 npm，请先安装 Node.js")
  if (result.timedOut) throw new RpcError(DAEMON_RPC_ERROR.TIMEOUT, "npm 安装超时，已终止")
  if (result.overflowed) throw new RpcError(DAEMON_RPC_ERROR.FAILED, "npm 安装输出超出上限，已终止")
  if (result.code !== 0) {
    const tail = tailOf(output.trim())
    throw new RpcError(DAEMON_RPC_ERROR.FAILED, tail === "" ? `npm 安装未成功完成（退出码 ${result.code ?? "-"}）` : tail)
  }
  return { tail: tailOf(output.trim()) }
}

export { ELECTRON_CONSOLE_SHIM }

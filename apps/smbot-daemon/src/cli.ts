/**
 * 控制台命令：`install` / `run` / `start` / `stop` / `status` / `autostart` / `uninstall` / `doctor` / `version`。
 *
 * 参数解析保持为纯函数（`parseArgs`），命令实现集中在这里，`main.ts` 只负责设置退出码。
 * 所有面向用户的提示都是中文；失败时给出可执行的下一步，而不是栈。
 */
import { watchTerminal, linkTerminal } from "./live/zcode-install.js"
import { harnessOptions, reconcileHarness, watchHarness } from "./live/install.js"
import { spawn } from "node:child_process"
import { ACP_PRESET_IDS } from "../../smbot/src/agent/acp/presets.js"
import { inspectPosix } from "./posix.js"
import { existsSync, mkdirSync, renameSync, rmdirSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { DAEMON_PAIRING_CODE_RE } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { desktopIntegration, installedMac, macLoginEnabled, setMacLogin } from "./mac-login.js"
import { isAutostartEnabled, setAutostart } from "./autostart.js"
import { DaemonClient, type StopReason } from "./client.js"
import { ConfigError, ConfigStore } from "./config.js"
import { ControlServer, createControlToken, isNotRunning, requestControl } from "./control.js"
import { createGuiCopy } from "./gui.js"
import { createFileLogger, type Logger } from "./log.js"
import {
  DAEMON_EXE_NAME,
  configPath,
  consoleExePath,
  controlPipeName,
  daemonHome,
  electronShimPath,
  guiExePath,
  logPath,
} from "./paths.js"
import { inspectEnvironment, spawnRunner, type CommandRunner } from "./rpc.js"
import { readFileSync as readPairing } from "node:fs"
import { TurnRunner } from "./turns.js"
import { hostInput, startHost, daemonArgs } from "./turn-host.js"
import { createRuntimeLauncher } from "./streams.js"
import { monitorResources } from "./resource-health.js"
import { PUBLIC_TLS, normalizePin, parseServerAddress, probePinnedCertificate, TransportError, type ServerEndpoint } from "./transport.js"
import { DAEMON_TAKEOVER_ENV } from "./update.js"
import { DAEMON_VERSION } from "./version.js"

/** 回环 ws:// 没有证书可固定：配置里的公钥指纹字段只是占位，连接时不会使用。 */
const NO_TLS_PIN = "0".repeat(64)

/** 退出码：0 成功，1 失败，2 尚未配对，3 参数错误。 */
export const EXIT = { OK: 0, FAILED: 1, NOT_PAIRED: 2, USAGE: 3 } as const

export class UsageError extends Error {
  readonly code = "usage"
  constructor(message: string) {
    super(message)
    this.name = "UsageError"
  }
}

export type InstallCommand = { name: "install"; server: string; pair: string; pin: string; noAutostart: boolean; yes: boolean }

export type CliCommand =
  | InstallCommand
  | { name: "run" }
  | { name: "start" }
  | { name: "stop" }
  | { name: "status"; json: boolean }
  | { name: "autostart"; enabled: boolean }
  | { name: "uninstall"; yes: boolean }
  | { name: "doctor" }
  | { name: "version" }
  | { name: "help" }

export const USAGE = `SMBot Daemon ${DAEMON_VERSION}

用法：
  smbot-daemon.exe install --server <wss://主机:端口> --pair <配对码> [--pin <平台公钥指纹> | --public-tls] [--no-autostart] [--yes]
      在本机完成配对并注册为登录后自启动（wss:// 必须带平台公钥指纹；回环 ws:// 仅用于自测）
  smbot-daemon.exe run
      前台常驻（后台启动与自启动用的就是它）
  smbot-daemon.exe start
      在后台启动常驻进程
  smbot-daemon.exe stop
      停止常驻进程
  smbot-daemon.exe status [--json]
      查看配对与运行状态
  smbot-daemon.exe autostart on|off
      开关「登录后自启动」
  smbot-daemon.exe uninstall [--yes]
      停止运行并删除本机配置与程序文件
  smbot-daemon.exe doctor
      检查本机 Node.js、npm 与各 ACP 运行时的定位结果
  smbot-daemon.exe version
      打印版本号
`

function takeValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1]
  if (value === undefined || value.startsWith("--")) throw new UsageError(`${flag} 缺少参数值`)
  return value
}

/** 纯函数：只做语法与格式校验，不碰文件系统与网络。 */
export function parseArgs(argv: readonly string[]): CliCommand {
  const args = [...argv]
  const command = args.shift()
  switch (command) {
    case undefined:
    case "":
    case "help":
    case "--help":
    case "-h":
      return { name: "help" }
    case "version":
    case "--version":
    case "-v":
      return { name: "version" }
    case "run":
      if (args.length > 0) throw new UsageError(`run 不接受参数：${args.join(" ")}`)
      return { name: "run" }
    case "start":
      if (args.length > 0) throw new UsageError(`start 不接受参数：${args.join(" ")}`)
      return { name: "start" }
    case "stop":
      if (args.length > 0) throw new UsageError(`stop 不接受参数：${args.join(" ")}`)
      return { name: "stop" }
    case "doctor":
      if (args.length > 0) throw new UsageError(`doctor 不接受参数：${args.join(" ")}`)
      return { name: "doctor" }
    case "status": {
      let json = false
      for (const arg of args) {
        if (arg === "--json") json = true
        else throw new UsageError(`status 不认识参数：${arg}`)
      }
      return { name: "status", json }
    }
    case "autostart": {
      const value = args[0]
      if (args.length !== 1 || (value !== "on" && value !== "off")) throw new UsageError("autostart 需要 on 或 off")
      return { name: "autostart", enabled: value === "on" }
    }
    case "uninstall": {
      let yes = false
      for (const arg of args) {
        if (arg === "--yes" || arg === "-y") yes = true
        else throw new UsageError(`uninstall 不认识参数：${arg}`)
      }
      return { name: "uninstall", yes }
    }
    case "install":
      return parseInstall(args)
    default:
      throw new UsageError(`未知命令：${command}`)
  }
}

function parseInstall(args: readonly string[]): InstallCommand {
  let server: string | null = null
  let pair: string | null = null
  let pin: string | null = null
  let publicTls = false
  let noAutostart = false
  let yes = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    switch (arg) {
      case "--server":
        server = takeValue(args, index, arg)
        index += 1
        break
      case "--pair":
        pair = takeValue(args, index, arg)
        index += 1
        break
      case "--public-tls":
        publicTls = true
        break
      case "--pin":
        pin = takeValue(args, index, arg)
        index += 1
        break
      case "--no-autostart":
        noAutostart = true
        break
      case "--yes":
      case "-y":
        yes = true
        break
      default:
        throw new UsageError(`install 不认识参数：${arg}`)
    }
  }
  if (server === null) throw new UsageError("缺少 --server（形如 wss://platform.example.com:443）")
  if (pair === null) throw new UsageError("缺少 --pair（平台生成的配对码）")
  let endpoint: ServerEndpoint
  try {
    endpoint = parseServerAddress(server)
  } catch (error) {
    throw new UsageError(error instanceof TransportError ? error.message : "服务器地址无效")
  }
  if (publicTls && (!endpoint.secure || pin !== null)) throw new UsageError("--public-tls 只适用于 wss://，且不能同时指定 --pin")
  if (pin === null && endpoint.secure && !publicTls) throw new UsageError("缺少 --pin（平台公钥指纹）")
  if (pin === null) pin = NO_TLS_PIN
  const code = pair.trim().toUpperCase()
  if (!DAEMON_PAIRING_CODE_RE.test(code)) throw new UsageError("配对码格式无效，应形如 ABCDEF-GHJKLM")
  let normalizedPin: string
  try {
    normalizedPin = publicTls ? PUBLIC_TLS : normalizePin(pin)
  } catch (error) {
    throw new UsageError(error instanceof TransportError ? error.message : "平台公钥指纹无效")
  }
  return { name: "install", server: endpoint.url, pair: code, pin: normalizedPin, noAutostart, yes }
}

export interface CliOptions {
  env?: NodeJS.Dict<string>
  platform?: NodeJS.Platform
  homedir?: string
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  /** 注入 PowerShell 执行器（doctor / 流定位）。 */
  runner?: CommandRunner
  /** 注入后台启动常驻进程。 */
  spawnRun?: (exePath: string) => boolean
  /** 注入自启项写入，测试不真的改注册表。 */
  writeAutostart?: (enabled: boolean, exePath: string) => void
}

interface Resolved {
  env: NodeJS.Dict<string>
  platform: NodeJS.Platform
  log: ReturnType<typeof createFileLogger>
  out: (text: string) => void
  err: (text: string) => void
  home: string
  runner: CommandRunner
  configStore: ConfigStore
}

function resolve(options: CliOptions): Resolved {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const out = options.stdout ?? ((text: string) => { process.stdout.write(`${text}\n`) })
  const err = options.stderr ?? ((text: string) => { process.stderr.write(`${text}\n`) })
  const home = daemonHome(env, options.homedir ?? os.homedir())
  return {
    env,
    platform,
    out,
    err,
    home,
    runner: options.runner ?? spawnRunner,
    log: createFileLogger({ file: logPath(home), echo: true }),
    configStore: new ConfigStore({ file: configPath(home), platform }),
  }
}

/** 只有打包后的 `smbot-daemon.exe` 才有「生成 GUI 副本 / 后台启动」的意义。 */
function isPackaged(platform: NodeJS.Platform): boolean {
  return platform === "win32" && path.basename(process.execPath).toLowerCase() === DAEMON_EXE_NAME
}

function spawnDetached(exePath: string): boolean {
  try {
    const child = spawn(exePath, ["run"], { detached: true, windowsHide: true, stdio: "ignore", shell: false })
    child.unref()
    return true
  } catch {
    return false
  }
}

function ensureHome(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(path.dirname(logPath(home)), { recursive: true })
}

export async function runCli(argv: readonly string[], options: CliOptions = {}): Promise<number> {
  let command: CliCommand
  try {
    command = parseArgs(argv)
  } catch (error) {
    const context = resolve(options)
    context.err(error instanceof Error ? error.message : String(error))
    context.err("")
    context.err(USAGE)
    return EXIT.USAGE
  }
  const context = resolve(options)
  try {
    switch (command.name) {
      case "help":
        context.out(USAGE)
        return EXIT.OK
      case "version":
        context.out(DAEMON_VERSION)
        return EXIT.OK
      case "install":
        return await runInstall(command, context, options)
      case "run":
        return await runDaemon(context)
      case "start":
        return runStart(context, options)
      case "stop":
        return await runStop(context)
      case "status":
        return await runStatus(command.json, context)
      case "autostart":
        return runAutostart(command.enabled, context, options)
      case "uninstall":
        return await runUninstall(command.yes, context, options)
      case "doctor":
        return await runDoctor(context)
      default:
        context.out(USAGE)
        return EXIT.OK
    }
  } catch (error) {
    context.err(error instanceof ConfigError ? error.message : `执行失败：${error instanceof Error ? error.message : String(error)}`)
    return EXIT.FAILED
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function runInstall(command: InstallCommand, context: Resolved, options: CliOptions): Promise<number> {
  ensureHome(context.home)
  const endpoint = parseServerAddress(command.server)
  context.out(`正在配对：${endpoint.url}`)
  // 先探测并比对公钥指纹：这一步还没有发送任何应用数据，配对码不会泄露。
  if (command.pin === PUBLIC_TLS) {
    context.out("使用公网 TLS 证书链和主机名校验")
  } else if (endpoint.secure) {
    try {
      await probePinnedCertificate(endpoint, command.pin)
    } catch (error) {
      context.err(messageOf(error))
      return EXIT.FAILED
    }
    context.out("平台公钥指纹校验通过")
  } else {
    context.err("警告：回环地址使用未加密的 ws://，仅用于本机测试")
  }

  const computerName = os.hostname()
  const controlToken = createControlToken()
  let paired: { nodeId: string; token: string } | null = null
  const client = new DaemonClient({
    endpoint,
    authorization: `Pair ${command.pair}`,
    pin: command.pin,
    version: DAEMON_VERSION,
    computerName,
    log: context.log,
    runner: context.runner,
    launch: createRuntimeLauncher({ runner: context.runner, home: context.home, log: context.log }),
    singleShot: true,
    onPaired: (frame) => {
      // 只有真的收到 paired 才落盘：配对失败不留半成品配置。
      context.configStore.save({
        server: endpoint.url,
        nodeId: frame.nodeId,
        token: frame.token,
        pin: command.pin,
        controlToken,
        pairedAt: new Date().toISOString(),
        computerName,
      })
      paired = { nodeId: frame.nodeId, token: frame.token }
    },
  })
  const reason = await client.run()
  if (paired === null) {
    context.err(client.failure ?? "配对失败，请检查配对码是否仍然有效")
    return EXIT.FAILED
  }
  if (reason !== "stopped") {
    context.err(client.failure ?? `配对未完成（${reason}）`)
    return EXIT.FAILED
  }
  context.out(`配对成功：电脑「${computerName}」已加入平台`)

  if (installedMac(context.home) && !command.noAutostart) {
    try {
      setMacLogin(context.home, true, context.env)
      context.out("Daemon 已交给 macOS 后台运行，登录时自动启动。")
      return EXIT.OK
    } catch {
      context.err("无法设置登录项，改为前台运行。请保持终端打开。")
      return runDaemon(context)
    }
  }
  if (context.platform === "darwin" || context.platform === "linux") {
    context.out("运行 node smbot-daemon.cjs run 可保持连接，按 Ctrl+C 停止。")
    return EXIT.OK
  }

  // GUI 副本：让后台启动与自启动不弹控制台窗口。
  if (isPackaged(context.platform)) {
    try {
      createGuiCopy(process.execPath, guiExePath(context.home))
      context.out(`已生成后台程序：${guiExePath(context.home)}`)
    } catch (error) {
      context.err(`生成 GUI 副本失败（后台启动将回退到控制台程序）：${messageOf(error)}`)
    }
  } else {
    context.err("提示：当前不是打包后的 EXE，跳过 GUI 副本生成")
  }

  if (!command.noAutostart) {
    try {
      const write = options.writeAutostart ?? ((enabled: boolean, exe: string) => setAutostart(enabled, exe, { platform: context.platform }))
      write(true, guiExePath(context.home))
      context.out("已设置「登录后自启动」")
    } catch (error) {
      context.err(`设置自启动失败（可以稍后执行 autostart on 重试）：${messageOf(error)}`)
    }
  }

  const runExe = guiExePath(context.home)
  if (!existsSync(runExe)) {
    context.err("未找到后台程序，请手动执行 smbot-daemon.exe run")
    return EXIT.OK
  }
  const spawner = options.spawnRun ?? spawnDetached
  if (!spawner(runExe)) {
    context.err("后台启动失败，请手动执行 smbot-daemon-run.exe run")
    return EXIT.FAILED
  }
  context.out("已在后台启动常驻进程")
  return EXIT.OK
}

export async function runTaskHost() {
  const input = await hostInput()
  const context = resolve({})
  const { home, runner, log } = context
  const file = configPath(home)
  // Compare the protected envelope. Avoid periodic DPAPI subprocesses and
  // stop if credentials are deleted, replaced or unreadable.
  const original = readPairing(file)
  const config = context.configStore.load()
  if (!config) return
  const turns = new TurnRunner({
    home, nodeId: config.nodeId, log, capacity: () => 1,
    worker: {
      guardArgs: daemonArgs(),
      paired: () => {
        try { return readPairing(file).equals(original) } catch { return false }
      },
    },
    pairingGeneration: () => input.frame.generation!, turnControl: () => true,
    mode: () => "off", send: () => {},
    launch: createRuntimeLauncher({ runner,home,log }),
  })
  try { await turns.runHosted(input) } finally { turns.close() }
}

async function runDaemon(context: Resolved): Promise<number> {
  const config = context.configStore.load()
  if (config === null) {
    context.err("尚未配对，请先执行 install")
    return EXIT.NOT_PAIRED
  }
  if (!["win32", "darwin", "linux"].includes(context.platform)) {
    context.err("不支持的操作系统")
    return EXIT.FAILED
  }
  ensureHome(context.home)
  // onStop 通过回调绑定，避免在 client 构造前引用它。
  let stopClient: (() => void) | null = null
  const control = new ControlServer({
    pipeName: controlPipeName(context.env, context.platform),
    token: config.controlToken,
    log: context.log,
    platform: context.platform,
    status: () => ({
      paired: true,
      running: true,
      updateTransportReady: client.updateTransportReady,
      server: config.server,
      computerName: config.computerName,
      version: DAEMON_VERSION,
      autostart: installedMac(context.home) ? macLoginEnabled(context.home) : isAutostartEnabled({ platform: context.platform }),
    }),
    onStop: () => stopClient?.(),
  })
  const endpoint = parseServerAddress(config.server)
  const monitor = monitorResources(context.home,context.platform==="darwin")
  const client = new DaemonClient({
    endpoint,
    authorization: `Bearer ${config.token}`,
    turns: { home: context.home, nodeId: config.nodeId, startHost },
    maxStreams:monitor.maxStreams, loadLimit:monitor.loadLimit, resources:monitor.resources,
    pin: config.pin,
    version: DAEMON_VERSION,
    computerName: config.computerName,
    log: context.log,
    runner: context.runner,
    launch: createRuntimeLauncher({ runner: context.runner, home: context.home, log: context.log }),
    // 升级交接：管道兼作单实例锁，拉起新进程前必须让出，回滚后再拿回来。
    replacementReady: async version => {
      const status = await requestControl(controlPipeName(context.env, context.platform), config.controlToken, "status")
      const data = status.data as { version?: unknown; updateTransportReady?: unknown } | undefined
      return status.ok && data?.version === version && data.updateTransportReady === true
    },
    beforeSpawn: async () => {
      await control.close()
      context.log.info("daemon", "升级交接：已让出控制管道")
    },
    afterRollback: async (reason) => {
      try {
        await control.listen()
        context.log.info("daemon", `升级回滚后已重新监听控制管道 reason=${reason}`)
      } catch (error) {
        // 管道仍被占用说明新进程还活着；其它错误同样不影响回滚，只是 stop / status 暂时不可用。
        context.log.error("daemon", `升级回滚后无法重新监听控制管道：${messageOf(error)}`)
      }
    },
  })
  stopClient = () => client.stop("stopped")
  const signals: NodeJS.Signals[] = context.platform === "win32" ? [] : ["SIGINT", "SIGTERM", "SIGHUP"]
  for (const signal of signals) process.once(signal, stopClient)
  let stopTerminal: (() => void) | undefined
  let stopHarness: (() => void) | undefined
  return runDaemonCore({
    control,
    connect: () => client.run(),
    takeover: context.env[DAEMON_TAKEOVER_ENV] === "1",
    onListening: () => {
      context.log.info("daemon", `启动 Daemon ${DAEMON_VERSION} nodeId=${config.nodeId} server=${config.server}`)
      if (!installedMac(context.home)) return
      try {
        stopTerminal = watchTerminal(context.home, context.env, context.log)
      } catch { context.log.warn("daemon", "ZCode 独立终端接入不可用") }
      try {
        stopHarness = watchHarness(context.home, context.env, context.log)
      } catch { context.log.warn("daemon", "DeepSeek 桌面接入不可用") }
    },
    failure: () => client.failure,
    log: context.log,
    out: context.out,
    err: context.err,
  }).finally(() => {
    monitor.close()
    stopTerminal?.()
    stopHarness?.()
    for (const signal of signals) process.off(signal, stopClient!)
  })
}

/** 接管模式下重试控制管道的间隔与总等待：旧进程最多这么久就该让出管道或退出。 */
export const TAKEOVER_RETRY_INTERVAL_MS = 250
export const TAKEOVER_WAIT_MS = 10_000

export interface DaemonRunOptions {
  /** 控制管道：兼作单实例锁。 */
  control: { listen: () => Promise<void>; close: () => Promise<void> }
  /** 连接平台直到结束，返回停止原因。 */
  connect: () => Promise<StopReason>
  /** 升级拉起的新进程：管道被占时先重试而不是立即退出。 */
  takeover: boolean
  /** 注入等待，测试不必真的等满 10 秒。 */
  sleep?: (ms: number) => Promise<void>
  /** 拿到管道后、连接平台前调用（记录启动日志）。 */
  onListening?: () => void
  /** 认证 / 协议类失败的原文，交回给用户。 */
  failure?: () => string | null
  log: Logger
  out: (text: string) => void
  err: (text: string) => void
}

/**
 * `run` 的启动流程：先抢控制管道（单实例锁），再连接平台。
 *
 * 普通启动遇到管道被占就是「已在运行」，立即退出。升级交接时新旧进程会短暂共存，
 * 旧进程（包括没有先让出管道的旧版本）还占着管道，所以接管模式下重试最多 10 秒。
 */
export async function runDaemonCore(options: DaemonRunOptions): Promise<number> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const maxAttempts = options.takeover ? 1 + Math.ceil(TAKEOVER_WAIT_MS / TAKEOVER_RETRY_INTERVAL_MS) : 1
  let acquired = false
  for (let attempt = 1; attempt <= maxAttempts && !acquired; attempt += 1) {
    try {
      await options.control.listen()
      acquired = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EADDRINUSE") {
        options.err(`无法建立控制管道：${messageOf(error)}`)
        return EXIT.FAILED
      }
      if (attempt >= maxAttempts) break
      options.log.info("daemon", `控制管道仍被占用，${TAKEOVER_RETRY_INTERVAL_MS}ms 后重试（第 ${attempt} 次）`)
      await sleep(TAKEOVER_RETRY_INTERVAL_MS)
    }
  }
  if (!acquired) {
    options.out("SMBot Daemon 已在运行")
    return EXIT.OK
  }
  options.onListening?.()
  let reason: StopReason
  try {
    reason = await options.connect()
  } finally {
    await options.control.close()
  }
  if (reason === "replaced") {
    options.log.info("daemon", "本机已有新连接接管，退出")
    return EXIT.OK
  }
  if (reason === "unauthorized" || reason === "protocol_mismatch" || reason === "fatal") {
    options.err(options.failure?.() ?? "Daemon 无法继续运行")
    return EXIT.FAILED
  }
  options.log.info("daemon", "已停止")
  return EXIT.OK
}

function runStart(context: Resolved, options: CliOptions): number {
  if (context.configStore.load() === null) {
    context.err("尚未配对，请先执行 install")
    return EXIT.NOT_PAIRED
  }
  if (!isPackaged(context.platform)) {
    context.err("请使用前台命令 run 启动 Daemon")
    return EXIT.FAILED
  }
  const runExe = guiExePath(context.home)
  if (!existsSync(runExe)) {
    context.err(`找不到后台程序：${runExe}`)
    return EXIT.FAILED
  }
  const spawner = options.spawnRun ?? spawnDetached
  if (!spawner(runExe)) {
    context.err("后台启动失败")
    return EXIT.FAILED
  }
  context.out("已在后台启动 SMBot Daemon")
  return EXIT.OK
}

async function runStop(context: Resolved): Promise<number> {
  const config = context.configStore.load()
  if (config === null) {
    context.out("尚未配对，无需停止")
    return EXIT.OK
  }
  const result = await requestControl(controlPipeName(context.env, context.platform), config.controlToken, "stop")
  if (result.ok) {
    context.out("已请求停止 SMBot Daemon")
    return EXIT.OK
  }
  if (isNotRunning(result)) {
    context.out("SMBot Daemon 未在运行")
    return EXIT.OK
  }
  context.err(`停止失败：${result.error ?? "未知原因"}`)
  return EXIT.FAILED
}

async function runStatus(json: boolean, context: Resolved): Promise<number> {
  const config = context.configStore.load()
  const control = config === null
    ? { ok: false, error: "daemon_not_running" }
    : await requestControl(controlPipeName(context.env, context.platform), config.controlToken, "status")
  const status = {
    paired: config !== null,
    running: control.ok === true,
    server: config?.server ?? null,
    computerName: config?.computerName ?? null,
    nodeId: config?.nodeId ?? null,
    version: DAEMON_VERSION,
    autostart: config === null ? false : installedMac(context.home) ? macLoginEnabled(context.home) : isAutostartEnabled({ platform: context.platform }),
  }
  if (json) {
    context.out(JSON.stringify(status))
    return EXIT.OK
  }
  const lines = [
    `已配对：${status.paired ? "是" : "否"}`,
    `运行中：${status.running ? "是" : "否"}`,
    `服务器：${status.server ?? "-"}`,
    `电脑名：${status.computerName ?? "-"}`,
    `节点 ID：${status.nodeId ?? "-"}`,
    `版本：${status.version}`,
    `登录后自启动：${status.autostart ? "已开启" : "已关闭"}`,
  ]
  if (!status.paired) lines.push("", "尚未配对，请先执行 install")
  context.out(lines.join("\n"))
  return EXIT.OK
}

function runAutostart(enabled: boolean, context: Resolved, options: CliOptions): number {
  if (installedMac(context.home)) {
    if (enabled && !context.configStore.load()) return EXIT.NOT_PAIRED
    setMacLogin(context.home, enabled, context.env)
    context.out(enabled ? "已开启登录后自启动" : "已关闭登录后自启动")
    return EXIT.OK
  }
  const exe = guiExePath(context.home)
  try {
    const write = options.writeAutostart ?? ((value: boolean, target: string) => setAutostart(value, target, { platform: context.platform }))
    write(enabled, exe)
  } catch (error) {
    context.err(messageOf(error))
    return EXIT.FAILED
  }
  context.out(enabled ? `已开启「登录后自启动」：\"${exe}\" run` : "已关闭「登录后自启动」")
  return EXIT.OK
}

async function runUninstall(yes: boolean, context: Resolved, options: CliOptions): Promise<number> {
  const config = context.configStore.load()
  const consoleExe = consoleExePath(context.home)
  const guiExe = guiExePath(context.home)
  const targets = [
    configPath(context.home),
    logPath(context.home),
    `${logPath(context.home)}.1`,
    `${logPath(context.home)}.2`,
    `${logPath(context.home)}.3`,
    guiExe,
    consoleExe,
    // 升级过程中的备份 / 暂存文件与 Electron shim：不删掉它们，数据目录就永远非空。
    `${consoleExe}.old`,
    `${consoleExe}.new`,
    `${guiExe}.old`,
    `${guiExe}.new`,
    electronShimPath(context.home),
    ...(installedMac(context.home) ? [path.join(context.home, "run/smbot-codex-acp.mjs")] : []),
  ].filter((file) => existsSync(file))
  context.out("将要删除以下文件：")
  for (const file of targets) context.out(`  ${file}`)
  if (!yes) {
    context.out("这是不可撤销的操作，请加 --yes 确认执行")
    return EXIT.USAGE
  }
  if (installedMac(context.home)) {
    setMacLogin(context.home, false, context.env)
    desktopIntegration(context.home, false)
    if (existsSync(path.join(context.home, "live", "zcode"))) {
      try { linkTerminal(path.join(context.home, "live"), os.homedir(), "remove") }
      catch { context.err("保留已有 ZCode 命令") }
    }
  }
  if (config !== null) {
    await requestControl(controlPipeName(context.env, context.platform), config.controlToken, "stop")
  }
  if (installedMac(context.home) && existsSync(path.join(context.home, "live/deepseek-installed"))) {
    try {
      const opts = harnessOptions(context.home, context.env)
      if (opts && await reconcileHarness(opts, "remove") === "waiting")
        context.out("退出 DeepSeek Harness 后可运行 desktop-sync remove 移除插件")
    } catch { context.err("未能移除 DeepSeek 桌面插件，保留本地组件") }
  }
  try {
    const write = options.writeAutostart ?? ((value: boolean, target: string) => setAutostart(value, target, { platform: context.platform }))
    write(false, guiExePath(context.home))
  } catch {
    // 自启项不存在或当前平台不支持：继续删除文件。
  }
  for (const file of targets) {
    // 正在运行的 exe 不能直接删：先改名，再由分离的 cmd 在进程退出后清理。
    if (file === process.execPath) {
      if (scheduleDeleteOnExit(file)) context.out(`已安排在退出后删除 ${file}`)
      continue
    }
    try {
      rmSync(file, { force: true })
      context.out(`已删除 ${file}`)
    } catch (error) {
      context.err(`删除失败 ${file}：${messageOf(error)}`)
    }
  }
  // 已知文件删完后清理空目录：非递归删除遇到非空目录会失败，未知文件因此原样保留。
  for (const dir of [path.dirname(electronShimPath(context.home)), path.dirname(logPath(context.home)), context.home]) {
    if (removeEmptyDir(dir)) context.out(`已删除空目录 ${dir}`)
  }
  context.out("卸载完成")
  return EXIT.OK
}

/** 只删空目录：`rmdirSync` 遇到非空目录会抛错，未知文件因此原样保留。 */
function removeEmptyDir(dir: string): boolean {
  if (!existsSync(dir)) return false
  try {
    rmdirSync(dir)
    return true
  } catch {
    return false
  }
}

function scheduleDeleteOnExit(file: string): boolean {
  const renamed = `${file}.delete`
  try {
    rmSync(renamed, { force: true })
    renameSync(file, renamed)
  } catch {
    return false
  }
  try {
    const child = spawn("cmd.exe", ["/D", "/V:OFF", "/S", "/C", `ping -n 3 127.0.0.1 >nul & del /f /q "${renamed}"`], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      shell: false,
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

async function runDoctor(context: Resolved): Promise<number> {
  context.out(`Daemon 版本：${DAEMON_VERSION}`)
  context.out(`Node.js：${process.version}（${process.execPath}）`)
  context.out(`数据目录：${context.home}`)
  const result = context.platform === "win32" ? await inspectEnvironment(context.runner) : inspectPosix()
  context.out(`用户目录：${result.home ?? "-"}`)
  const installed = new Set(result.installed)
  for (const id of ACP_PRESET_IDS) {
    if (installed.has(id)) {
      context.out(`  ${id}: 已安装`)
      continue
    }
    const missing = result.missing.find((entry) => entry.id === id)
    context.out(`  ${id}: 未安装${missing?.code == null ? "" : `（${missing.code}）`}`)
  }
  return EXIT.OK
}

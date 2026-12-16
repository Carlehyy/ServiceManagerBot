/**
 * SSH 远端 ACP 环境检测与固定包安装。
 * 本机/WSL 入口已移除；Linux 使用 POSIX 登录 shell，Windows 使用与真实启动相同的三种运行时解析器。
 * 检测输出只解析固定 marker 对，失败只暴露固定错误码；runner 恒 shell:false、限时限量并消费 stderr。
 */
import { spawn, type ChildProcess } from "node:child_process"
import os from "node:os"
import {
  acpPreset,
  acpPresetSpecs,
  isHostAbsolute,
  isLocalAbsolute,
  isWindowsAbsolute,
  locateExecutable,
  remoteExecScript,
  remoteTransportEnv,
  shQuote,
  sshCommandArgs,
  validateLaunchContext,
  validateTarget,
  type AcpHost,
  type AcpLaunchContext,
  type AcpPresetSpec,
} from "./launch.js"
import { WINDOWS_INSPECT_MARKER, WINDOWS_RUNTIME_IDS, windowsInspectCommand } from "./windows.js"

export type AcpEnvironment = { id: string; name: string; installed: boolean; command: string; installPackages: readonly string[]; instructions: string; missing?: string }

export interface AcpEnvironments {
  /** host 省略时拒绝；identity 由共享 SSH 材料模块按 host 解析。 */
  inspect(host?: AcpHost, identity?: AcpLaunchContext): Promise<{ environments: AcpEnvironment[]; defaultCwd?: string }>
  /** 仅 Linux 的固定 npm 包可安装；Windows 三种运行时按说明手动安装。 */
  install(id: string, host?: AcpHost, identity?: AcpLaunchContext): Promise<void>
}

export const ACP_ENV_ERROR = {
  UNKNOWN: "acp_env_unknown",
  NOT_INSTALLABLE: "acp_env_not_installable",
  HOST_INVALID: "acp_env_host_invalid",
  NOT_REMOTE_CAPABLE: "acp_env_not_remote_capable",
  TRANSPORT_MISSING: "acp_env_transport_missing",
  NPM_MISSING: "acp_env_npm_missing",
  SPAWN_FAILED: "acp_env_spawn_failed",
  IO_FAILED: "acp_env_io_failed",
  TIMEOUT: "acp_env_timeout",
  OUTPUT_TOO_LARGE: "acp_env_output_too_large",
  INSPECT_FAILED: "acp_env_inspect_failed",
  INSTALL_FAILED: "acp_env_install_failed",
} as const

const ERROR_TEXT: Record<string, string> = {
  [ACP_ENV_ERROR.UNKNOWN]: "未知或不受支持的 ACP 预设",
  [ACP_ENV_ERROR.NOT_INSTALLABLE]: "该预设没有可自动安装的 npm 包清单",
  [ACP_ENV_ERROR.HOST_INVALID]: "必须选择合规的 SSH 主机",
  [ACP_ENV_ERROR.NOT_REMOTE_CAPABLE]: "该预设不支持安装到该主机",
  [ACP_ENV_ERROR.TRANSPORT_MISSING]: "找不到 ssh 传输程序",
  [ACP_ENV_ERROR.NPM_MISSING]: "找不到 npm",
  [ACP_ENV_ERROR.SPAWN_FAILED]: "检测或安装进程无法启动",
  [ACP_ENV_ERROR.IO_FAILED]: "检测或安装进程读写失败",
  [ACP_ENV_ERROR.TIMEOUT]: "检测或安装超时，已终止",
  [ACP_ENV_ERROR.OUTPUT_TOO_LARGE]: "检测或安装输出超出上限，已终止",
  [ACP_ENV_ERROR.INSPECT_FAILED]: "主机环境检测失败",
  [ACP_ENV_ERROR.INSTALL_FAILED]: "npm 安装未成功完成",
}

export class AcpEnvironmentError extends Error {
  readonly code: string
  constructor(code: string) {
    super(ERROR_TEXT[code] === undefined ? code : `${code}: ${ERROR_TEXT[code]}`)
    this.name = "AcpEnvironmentError"
    this.code = code
  }
}

const INSTALL_SPECS: Readonly<Record<string, { packages: readonly string[]; instructions: string }>> = {
  zcode: {
    packages: [],
    instructions: "在目标主机安装 Node.js 22+、ZCode 与 zcode-acp-server。Windows 会从 PATH、默认目录和 npm 全局根定位；自选安装目录还可通过安装程序的卸载登记、开始菜单快捷方式和运行中进程识别。无头 ACP 使用 zcode-acp server，由适配器启动 zcode app-server --stdio。",
  },
  codeagent: {
    packages: [],
    instructions: "在目标主机用安装程序安装 CodeAgent 3.x。Windows 会检查 PATH 上的 codeagent.bat、CLI_INSTALL_DIR、默认目录，以及卸载登记、开始菜单快捷方式和运行中进程，再校验 bin\\codeagentcli.exe（或 codeagent-launcher.exe）；直接运行该 exe --acp，证书与 CLI_INSTALL_DIR 自动补齐。",
  },
  deepseek: {
    packages: ["@openma/deepseek-harness-acp"],
    instructions: "安装 @openma/deepseek-harness-acp 与 DeepSeek Harness 桌面端。适配包从 npm 全局根定位（含 zcode-acp-server 的嵌套依赖）；桌面端可安装到任意目录，通过默认目录、卸载登记、开始菜单快捷方式或运行中进程定位，并校验 resources\\app.asar。适配器以 ELECTRON_RUN_AS_NODE=1 运行。",
  },
}

const WINDOWS_MISSING_CODES = new Set(["node", "package", "app", "desktop"])
const WINDOWS_MISSING_TEXT: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  zcode: {
    node: "未找到 Node.js。请安装 Node.js 22 或更高版本，并确认安装目录在 PATH 中。",
    package: "未找到 ACP 适配包 zcode-acp-server。请在该主机执行 npm install -g zcode-acp-server。",
  },
  codeagent: {
    app: "未找到 CodeAgent 程序文件（安装目录下的 bin\\codeagentcli.exe）。请确认已安装 CodeAgent 3.x；解压即用的版本请改为使用安装程序安装。",
  },
  deepseek: {
    package: "未找到 ACP 适配包 @openma/deepseek-harness-acp。请在该主机执行 npm install -g @openma/deepseek-harness-acp（随 zcode-acp-server 一并安装时也会带上）。",
    desktop: "已找到 ACP 适配包，但未找到 DeepSeek Harness 桌面端。桌面端可以安装在任意目录；解压即用的版本请改为使用安装程序安装后重新检测。",
  },
}

export const ACP_ENV_INSPECT_TIMEOUT_MS = 25_000
export const ACP_ENV_INSPECT_MAX_BYTES = 64 * 1024
export const ACP_ENV_INSTALL_TIMEOUT_MS = 600_000
export const ACP_ENV_INSTALL_MAX_BYTES = 256 * 1024

const INSPECT_MARKER = "__SMBOT_ACP_ENV__"
const REMOTE_HOME = /^\/[A-Za-z0-9._@/+-]{0,254}$/

/** Linux：固定 home + 每命令 ok/missing，不读取凭据、不执行版本命令。 */
export function remoteInspectScript(commands: readonly string[]): string {
  const inner = [
    `printf '%s\\n' ${INSPECT_MARKER}`,
    `cd "$HOME" 2>/dev/null && pwd || printf '%s\\n' HOME-UNAVAILABLE`,
    ...commands.map(name => `command -v ${shQuote(name)} >/dev/null 2>&1 && printf 'ok\\n' || printf 'missing\\n'`),
    `printf '%s\\n' ${INSPECT_MARKER}`,
  ].join("\n")
  return `"$SHELL" -lic ${shQuote(inner)}`
}

function markedBody(stdout: string, marker: string): string[] | null {
  const lines = stdout.split("\n").map(line => line.endsWith("\r") ? line.slice(0, -1) : line)
  const start = lines.indexOf(marker)
  const end = start === -1 ? -1 : lines.indexOf(marker, start + 1)
  return end === -1 ? null : lines.slice(start + 1, end)
}

export function parseRemoteInspect(stdout: string, commands: readonly string[]): { home: string | null; installed: readonly boolean[] } | null {
  const body = markedBody(stdout, INSPECT_MARKER)
  if (body === null || body.length !== commands.length + 1) return null
  const installed: boolean[] = []
  for (const line of body.slice(1)) {
    if (line === "ok") installed.push(true)
    else if (line === "missing") installed.push(false)
    else return null
  }
  const home = body[0] ?? ""
  return { home: REMOTE_HOME.test(home) ? home : null, installed }
}

/** Windows 输出带预设 ID；合法的新缺失码可向前兼容，但不映射成未知说明。 */
export function parseWindowsInspect(stdout: string): { home: string | null; installed: readonly boolean[]; missing: readonly (string | null)[] } | null {
  const body = markedBody(stdout, WINDOWS_INSPECT_MARKER)
  if (body === null || body.length !== WINDOWS_RUNTIME_IDS.length + 1) return null
  const installed: boolean[] = []
  const missing: (string | null)[] = []
  for (const [index, id] of WINDOWS_RUNTIME_IDS.entries()) {
    const line = body[index + 1] ?? ""
    if (line === `${id}:ok`) {
      installed.push(true)
      missing.push(null)
      continue
    }
    const match = new RegExp(`^${id}:missing(?::([a-z0-9_]{1,16}))?$`).exec(line)
    if (match === null) return null
    installed.push(false)
    const code = match[1]
    missing.push(code !== undefined && WINDOWS_MISSING_CODES.has(code) ? code : null)
  }
  const home = body[0] ?? ""
  return { home: isWindowsAbsolute(home) ? home : null, installed, missing }
}

export interface AcpEnvCommand {
  command: string
  args: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  timeoutMs: number
  maxBytes: number
}
export interface AcpEnvCommandResult { code: number | null; stdout: string }
export type AcpEnvRunner = (command: AcpEnvCommand) => Promise<AcpEnvCommandResult>

const spawnRunner: AcpEnvRunner = (request) => new Promise((resolve, reject) => {
  let child: ChildProcess
  try {
    child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: { ...request.env },
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    })
  } catch {
    reject(new AcpEnvironmentError(ACP_ENV_ERROR.SPAWN_FAILED))
    return
  }
  let settled = false
  let spawned = false
  let bytes = 0
  const chunks: Buffer[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  const finish = (error: AcpEnvironmentError | null, code: number | null = null): void => {
    if (settled) return
    settled = true
    if (timer !== null) clearTimeout(timer)
    if (error !== null) {
      try { child.kill("SIGKILL") } catch { /* 尽力而为 */ }
      reject(error)
      return
    }
    resolve({ code, stdout: Buffer.concat(chunks).toString("utf8") })
  }
  timer = setTimeout(() => finish(new AcpEnvironmentError(ACP_ENV_ERROR.TIMEOUT)), request.timeoutMs)
  timer.unref()
  child.stdin?.on("error", () => { /* 无输入 */ })
  try { child.stdin?.end() } catch { /* 尽力而为 */ }
  child.stdout?.on("data", (chunk: Buffer) => {
    if (settled) return
    bytes += chunk.length
    if (bytes > request.maxBytes) return finish(new AcpEnvironmentError(ACP_ENV_ERROR.OUTPUT_TOO_LARGE))
    chunks.push(chunk)
  })
  child.stdout?.on("error", () => finish(new AcpEnvironmentError(ACP_ENV_ERROR.IO_FAILED)))
  child.stderr?.on("data", () => { /* 防阻塞，不保留潜在敏感内容 */ })
  child.stderr?.on("error", () => { /* 同上 */ })
  child.on("spawn", () => { spawned = true })
  child.on("error", () => { if (!spawned) finish(new AcpEnvironmentError(ACP_ENV_ERROR.SPAWN_FAILED)) })
  child.on("close", code => finish(null, code))
})

function safeHomedir(): string | null { try { return os.homedir() } catch { return null } }
function installSpec(id: string) { return INSTALL_SPECS[id] }

export function toEnvironment(preset: AcpPresetSpec, installed: boolean, missingCode?: string | null): AcpEnvironment {
  const spec = installSpec(preset.id)
  const missing = installed || missingCode == null ? undefined : WINDOWS_MISSING_TEXT[preset.id]?.[missingCode]
  return {
    id: preset.id,
    name: preset.name,
    installed,
    command: preset.command,
    installPackages: spec?.packages ?? [],
    instructions: spec?.instructions ?? "",
    ...(missing === undefined ? {} : { missing }),
  }
}

function localHome(): string {
  const home = safeHomedir()
  if (home === null || !isLocalAbsolute(home)) throw new AcpEnvironmentError(ACP_ENV_ERROR.SPAWN_FAILED)
  return home
}

function sshTransport(): string {
  const command = locateExecutable("ssh", process.env)
  if (command === null) throw new AcpEnvironmentError(ACP_ENV_ERROR.TRANSPORT_MISSING)
  return command
}

function validateRequest(host?: AcpHost, identity?: AcpLaunchContext): asserts host is AcpHost {
  if (host === undefined || identity === undefined || !validateTarget(host) || !validateLaunchContext(identity)) {
    throw new AcpEnvironmentError(ACP_ENV_ERROR.HOST_INVALID)
  }
}

export function createAcpEnvironments(runner: AcpEnvRunner = spawnRunner): AcpEnvironments {
  return {
    async inspect(host?: AcpHost, identity?: AcpLaunchContext) {
      validateRequest(host, identity)
      const command = sshTransport()
      const cwd = localHome()
      const hostOs = host.os ?? "linux"
      const presets = acpPresetSpecs(true)
      const commands = presets.map(preset => preset.command)
      const script = hostOs === "windows" ? windowsInspectCommand() : remoteInspectScript(commands)
      const result = await runner({
        command,
        args: sshCommandArgs(host.target, host.port, script, identity),
        cwd,
        env: remoteTransportEnv(process.env),
        timeoutMs: ACP_ENV_INSPECT_TIMEOUT_MS,
        maxBytes: ACP_ENV_INSPECT_MAX_BYTES,
      })
      if (result.code !== 0) throw new AcpEnvironmentError(ACP_ENV_ERROR.INSPECT_FAILED)
      const parsed: { home: string | null; installed: readonly boolean[]; missing?: readonly (string | null)[] } | null = hostOs === "windows"
        ? parseWindowsInspect(result.stdout) : parseRemoteInspect(result.stdout, commands)
      if (parsed === null) throw new AcpEnvironmentError(ACP_ENV_ERROR.INSPECT_FAILED)
      const missing = parsed.missing ?? []
      const environments = presets.map((preset, index) => toEnvironment(preset, parsed.installed[index] ?? false, missing[index]))
      if (parsed.home === null || !isHostAbsolute(parsed.home, hostOs)) return { environments }
      return { environments, defaultCwd: parsed.home }
    },

    async install(id: string, host?: AcpHost, identity?: AcpLaunchContext): Promise<void> {
      const preset = acpPreset(id)
      const spec = installSpec(id)
      if (preset === null || spec === undefined) throw new AcpEnvironmentError(ACP_ENV_ERROR.UNKNOWN)
      if (spec.packages.length === 0) throw new AcpEnvironmentError(ACP_ENV_ERROR.NOT_INSTALLABLE)
      validateRequest(host, identity)
      if ((host.os ?? "linux") === "windows") throw new AcpEnvironmentError(ACP_ENV_ERROR.NOT_REMOTE_CAPABLE)
      const result = await runner({
        command: sshTransport(),
        args: sshCommandArgs(host.target, host.port, remoteExecScript("npm", ["install", "-g", ...spec.packages]), identity),
        cwd: localHome(),
        env: remoteTransportEnv(process.env),
        timeoutMs: ACP_ENV_INSTALL_TIMEOUT_MS,
        maxBytes: ACP_ENV_INSTALL_MAX_BYTES,
      })
      if (result.code !== 0) throw new AcpEnvironmentError(ACP_ENV_ERROR.INSTALL_FAILED)
    },
  }
}

export const acpEnvironments: AcpEnvironments = createAcpEnvironments()

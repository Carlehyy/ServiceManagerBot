/**
 * ACP 环境按主机检测/安装（对标 ../WeLink-Bridge 的主机管理；npm 包清单来自其 backend/src/agents/catalog.ts）。
 *
 * - inspect：本机复用 launch 的 preset 解析（只查文件存在，不运行任何 CLI）；ssh/WSL 只对 validateTarget
 *   通过的目标，用与启动完全相同的传输程序/固定参数/白名单 env 与登录 shell 固定脚本（纯常量，无任何
 *   调用方数据）检测受支持远端预设的命令是否在 PATH，并取远端绝对 home 作默认工作目录；stdout 只在固定
 *   标记对之间解析，格式对不上就整体按固定错误码失败，不向调用方泄露原始输出。
 * - install：只允许内置固定 npm 包清单做 `npm install -g`——本机解析出 npm 的 js 入口、用启动器自己的
 *   node 直跑（不运行 .cmd/.bat 包装器）；远端经同一 ssh/wsl 传输与登录 shell 执行同一固定命令。恒
 *   shell:false、env 只带 launch 的白名单（无密钥/代理/registry 来源）、无提权、不跳过 TLS 校验、不接受
 *   外部命令与参数；限时限量，超时或超量即终止。没有可靠 npm 安装方式的预设（ZCode、CodeAgent 3.x / 2.x、
 *   Hermes）只给手动 instructions，不给 installPackages。
 * - 模块无状态：并发互斥与审计由注入它的路由负责，安装完成后由调用方重新 inspect 复核。
 */
import { spawn, type ChildProcess } from "node:child_process"
import os from "node:os"
import {
  acpPreset,
  acpPresetSpecs,
  presetInstalled,
  isLocalAbsolute,
  localAgentEnv,
  locateExecutable,
  remoteExecScript,
  remoteTransportEnv,
  resolveCommandFile,
  shQuote,
  sshCommandArgs,
  validateTarget,
  wslCommandArgs,
  type AcpHost,
  type AcpPresetSpec,
} from "./launch.js"

export type AcpEnvironment = { id: string; name: string; installed: boolean; command: string; installPackages: readonly string[]; instructions: string }

export interface AcpEnvironments {
  /** 省略 host 是本机（返回全部预设）；给出 host 时只返回支持该 ssh/WSL 主机的预设与远端 home。 */
  inspect(host?: AcpHost): Promise<{ environments: AcpEnvironment[]; defaultCwd?: string }>
  /** 只用固定 npm 包清单安装；完成后由调用方重新 inspect 复核。 */
  install(id: string, host?: AcpHost): Promise<void>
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
  [ACP_ENV_ERROR.HOST_INVALID]: "主机目标不合规",
  [ACP_ENV_ERROR.NOT_REMOTE_CAPABLE]: "该预设不支持安装到该主机",
  [ACP_ENV_ERROR.TRANSPORT_MISSING]: "找不到 ssh 或 wsl.exe 传输程序",
  [ACP_ENV_ERROR.NPM_MISSING]: "本机 PATH 上找不到 npm",
  [ACP_ENV_ERROR.SPAWN_FAILED]: "检测或安装进程无法启动",
  [ACP_ENV_ERROR.IO_FAILED]: "检测或安装进程读写失败",
  [ACP_ENV_ERROR.TIMEOUT]: "检测或安装超时，已终止",
  [ACP_ENV_ERROR.OUTPUT_TOO_LARGE]: "检测或安装输出超出上限，已终止",
  [ACP_ENV_ERROR.INSPECT_FAILED]: "主机环境检测失败",
  [ACP_ENV_ERROR.INSTALL_FAILED]: "npm 安装未成功完成",
}

/** 检测/安装失败的错误：消息只由 code 决定，不含子进程或远端的任何原始输出。 */
export class AcpEnvironmentError extends Error {
  readonly code: string

  constructor(code: string) {
    super(ERROR_TEXT[code] === undefined ? code : `${code}: ${ERROR_TEXT[code]}`)
    this.name = "AcpEnvironmentError"
    this.code = code
  }
}

/** 各预设的安装来源与手动说明（与 WeLink-Bridge/backend/src/agents/catalog.ts 对齐，2026-12）。 */
const INSTALL_SPECS: Readonly<Record<string, { packages: readonly string[]; instructions: string }>> = {
  claude: {
    packages: ["@anthropic-ai/claude-code", "@agentclientprotocol/claude-agent-acp"],
    instructions: "安装 Claude Code 与 ACP 适配器。请在目标主机完成 Claude Code 登录，再到助手列表测试连接。",
  },
  codex: {
    packages: ["@openai/codex", "@agentclientprotocol/codex-acp"],
    instructions: "安装 Codex 与 ACP 适配器。请在目标主机完成 Codex 登录，再到助手列表测试连接。",
  },
  opencode: {
    packages: ["@opencode/cli"],
    instructions: "npm 安装 @opencode/cli（2.x）；官方脚本安装的用 opencode upgrade 自更新",
  },
  zcode: {
    packages: [],
    instructions: "ZCode 本体是桌面版、由它自行更新；适配器包 zcode-acp-server 需配合桌面版本体手动安装",
  },
  deepseek: {
    packages: ["@openma/deepseek-harness-acp"],
    instructions: "使用第三方 ACP 适配器 @openma/deepseek-harness-acp。请确认来源可信，安装后在目标主机完成所需授权。",
  },
  codeagent: {
    packages: [],
    instructions: "CodeAgent 3.x 由官方安装器安装（Windows 为 Cli3.0-Setup.exe），下载页 https://his.huawei.com/csop/index.html#/ToolInfo?samType=his&toolId=2033742101810335745；装完用 codeagent update -f 自更新",
  },
  nga: {
    packages: [],
    instructions: "CodeAgent 2.x（命令 nga）由官方安装程序安装到 %USERPROFILE%\\OCHOME，无 npm 包；安装器会把安装目录加进 PATH，装完需重启服务进程才能检测到；未登录或登录过期时检测与连接测试照常通过，但提问会一直等到超时，需在终端运行 nga 重新登录",
  },
  pi: {
    packages: ["@earendil-works/pi-coding-agent", "pi-acp"],
    instructions: "安装 Pi 本体与第三方 ACP 适配器 pi-acp。请确认来源可信，安装后在目标主机完成所需授权。",
  },
  omp: {
    packages: ["@oh-my-pi/pi-coding-agent"],
    instructions: "npm 安装 @oh-my-pi/pi-coding-agent；官方脚本安装的用 omp update 自更新",
  },
  hermes: {
    packages: [],
    instructions: "由官方安装脚本（git 装法）安装到 %LOCALAPPDATA%\\hermes，装完用 hermes update 自更新，无 npm 包",
  },
}

/** 限时限量：检测要快失败，安装给足 npm 全局安装的时间；超时或超量立即强杀。 */
export const ACP_ENV_INSPECT_TIMEOUT_MS = 25_000
export const ACP_ENV_INSPECT_MAX_BYTES = 64 * 1024
export const ACP_ENV_INSTALL_TIMEOUT_MS = 600_000
export const ACP_ENV_INSTALL_MAX_BYTES = 256 * 1024

/** 远端检测输出的固定标记（标记对之间的内容才参与解析）。 */
const INSPECT_MARKER = "__SMBOT_ACP_ENV__"
/** 远端 home 只作默认工作目录建议：绝对 POSIX 路径、受限字符集，不合规就不给。 */
const REMOTE_HOME = /^\/[A-Za-z0-9._@/+-]{0,254}$/

/**
 * 远端检测脚本：与 remoteExecScript 一样经远端用户的交互登录 shell 执行（nvm 等只在 rc 里加载的 PATH
 * 才找得到）。内容只有常量：标记对之间先输出 home（cd 失败给占位行），再逐个 command -v 预设命令；
 * 不用 shell 变量与循环（POSIX shell 与 fish 都能执行），不含任何调用方数据。
 */
export function remoteInspectScript(commands: readonly string[]): string {
  const inner = [
    `printf '%s\\n' ${INSPECT_MARKER}`,
    `cd "$HOME" 2>/dev/null && pwd || printf '%s\\n' HOME-UNAVAILABLE`,
    ...commands.map((name) => `command -v ${shQuote(name)} >/dev/null 2>&1 && printf 'ok\\n' || printf 'missing\\n'`),
    `printf '%s\\n' ${INSPECT_MARKER}`,
  ].join("\n")
  return `"$SHELL" -lic ${shQuote(inner)}`
}

/** 解析远端检测输出：标记对之间必须是 home 一行 + 每命令 ok/missing 一行；其他任何内容都判失败。 */
export function parseRemoteInspect(stdout: string, commands: readonly string[]): { home: string | null; installed: readonly boolean[] } | null {
  const lines = stdout.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
  const start = lines.indexOf(INSPECT_MARKER)
  const end = start === -1 ? -1 : lines.indexOf(INSPECT_MARKER, start + 1)
  if (end === -1) return null
  const body = lines.slice(start + 1, end)
  if (body.length !== commands.length + 1) return null
  const homeLine = body[0] ?? ""
  const installed: boolean[] = []
  for (const line of body.slice(1)) {
    if (line === "ok") installed.push(true)
    else if (line === "missing") installed.push(false)
    else return null
  }
  return { home: REMOTE_HOME.test(homeLine) ? homeLine : null, installed }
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

/**
 * 默认执行器：恒 shell:false、原样私有 env（不合并 process.env）、stdio 全管道；stdin 立即关闭（检测/
 * 安装都不喂输入），stderr 只消费不保留（可能含敏感内容），stdout 累计并限量；超时或超量立即强杀并按
 * 固定错误码失败。
 */
const spawnRunner: AcpEnvRunner = (request) =>
  new Promise((resolve, reject) => {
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
        try {
          child.kill("SIGKILL")
        } catch {
          /* 尽力而为 */
        }
        reject(error)
        return
      }
      resolve({ code, stdout: Buffer.concat(chunks).toString("utf8") })
    }
    timer = setTimeout(() => finish(new AcpEnvironmentError(ACP_ENV_ERROR.TIMEOUT)), request.timeoutMs)
    timer.unref()
    child.stdin?.on("error", () => {
      /* 远端不需要输入 */
    })
    try {
      child.stdin?.end()
    } catch {
      /* 尽力而为 */
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return
      bytes += chunk.length
      if (bytes > request.maxBytes) return finish(new AcpEnvironmentError(ACP_ENV_ERROR.OUTPUT_TOO_LARGE))
      chunks.push(chunk)
    })
    child.stdout?.on("error", () => finish(new AcpEnvironmentError(ACP_ENV_ERROR.IO_FAILED)))
    child.stderr?.on("data", () => {
      /* 只消费防阻塞，内容不保留 */
    })
    child.stderr?.on("error", () => {
      /* 同上 */
    })
    child.on("spawn", () => {
      spawned = true
    })
    child.on("error", () => {
      // 启动失败（找不到程序等）；已启动后的终止失败不影响结果
      if (!spawned) finish(new AcpEnvironmentError(ACP_ENV_ERROR.SPAWN_FAILED))
    })
    // exit 时 stdout 的最后一段可能还未到达，等管道关闭后再解析检测结果。
    child.on("close", (code) => finish(null, code))
  })

function safeHomedir(): string | null {
  try {
    return os.homedir()
  } catch {
    return null
  }
}

function installSpec(id: string): { packages: readonly string[]; instructions: string } | null {
  const spec = INSTALL_SPECS[id]
  return spec === undefined ? null : spec
}

export function toEnvironment(preset: AcpPresetSpec, installed: boolean): AcpEnvironment {
  const spec = installSpec(preset.id)
  return {
    id: preset.id,
    name: preset.name,
    installed,
    command: preset.command,
    installPackages: spec?.packages ?? [],
    instructions: spec?.instructions ?? "",
  }
}

function transportFor(host: AcpHost): { command: string; wsl: boolean } | null {
  const wsl = host.kind === "wsl"
  const command = locateExecutable(wsl ? "wsl" : "ssh", process.env)
  return command === null ? null : { command, wsl }
}

function transportArgs(host: AcpHost, wsl: boolean, script: string): string[] {
  return wsl ? wslCommandArgs(host.target, script) : sshCommandArgs(host.target, host.port, script)
}

/** 检测/安装实现；runner 可注入（测试用模拟，默认是上面的真实 spawn 执行器）。 */
export function createAcpEnvironments(runner: AcpEnvRunner = spawnRunner): AcpEnvironments {
  return {
    async inspect(host?: AcpHost): Promise<{ environments: AcpEnvironment[]; defaultCwd?: string }> {
      if (host === undefined) {
        const environments = acpPresetSpecs(false).map(preset => toEnvironment(preset, presetInstalled(preset.id)))
        const home = safeHomedir()
        return home !== null && isLocalAbsolute(home) ? { environments, defaultCwd: home } : { environments }
      }
      if (!validateTarget(host)) throw new AcpEnvironmentError(ACP_ENV_ERROR.HOST_INVALID)
      const transport = transportFor(host)
      if (transport === null) throw new AcpEnvironmentError(ACP_ENV_ERROR.TRANSPORT_MISSING)
      const home = safeHomedir()
      if (home === null) throw new AcpEnvironmentError(ACP_ENV_ERROR.SPAWN_FAILED)
      const presets = acpPresetSpecs(true)
      const commands = presets.map((preset) => preset.command)
      const result = await runner({
        command: transport.command,
        args: transportArgs(host, transport.wsl, remoteInspectScript(commands)),
        cwd: home,
        env: remoteTransportEnv(process.env, process.platform, transport.wsl),
        timeoutMs: ACP_ENV_INSPECT_TIMEOUT_MS,
        maxBytes: ACP_ENV_INSPECT_MAX_BYTES,
      })
      if (result.code !== 0) throw new AcpEnvironmentError(ACP_ENV_ERROR.INSPECT_FAILED)
      const parsed = parseRemoteInspect(result.stdout, commands)
      if (parsed === null) throw new AcpEnvironmentError(ACP_ENV_ERROR.INSPECT_FAILED)
      const environments = presets.map((preset, index) => toEnvironment(preset, parsed.installed[index] ?? false))
      return parsed.home === null ? { environments } : { environments, defaultCwd: parsed.home }
    },

    async install(id: string, host?: AcpHost): Promise<void> {
      const preset = acpPreset(id)
      const spec = installSpec(id)
      if (preset === null || spec === null) throw new AcpEnvironmentError(ACP_ENV_ERROR.UNKNOWN)
      if (spec.packages.length === 0) throw new AcpEnvironmentError(ACP_ENV_ERROR.NOT_INSTALLABLE)
      const home = safeHomedir()
      if (home === null || !isLocalAbsolute(home)) throw new AcpEnvironmentError(ACP_ENV_ERROR.SPAWN_FAILED)
      const npmArgs = ["install", "-g", ...spec.packages]
      if (host === undefined) {
        // npm 的 .cmd/.ps1/无扩展名包装器照 resolveCommandFile 的规则解析出 js 入口，用启动器的 node 直跑
        const npm = resolveCommandFile("npm", process.env, process.platform)
        if (npm === null) throw new AcpEnvironmentError(ACP_ENV_ERROR.NPM_MISSING)
        const result = await runner({
          command: npm.kind === "node" ? process.execPath : npm.file,
          args: npm.kind === "node" ? [npm.js, ...npmArgs] : npmArgs,
          cwd: home,
          env: localAgentEnv(preset.id, process.env),
          timeoutMs: ACP_ENV_INSTALL_TIMEOUT_MS,
          maxBytes: ACP_ENV_INSTALL_MAX_BYTES,
        })
        if (result.code !== 0) throw new AcpEnvironmentError(ACP_ENV_ERROR.INSTALL_FAILED)
        return
      }
      if (!validateTarget(host)) throw new AcpEnvironmentError(ACP_ENV_ERROR.HOST_INVALID)
      if (!preset.remote) throw new AcpEnvironmentError(ACP_ENV_ERROR.NOT_REMOTE_CAPABLE)
      const transport = transportFor(host)
      if (transport === null) throw new AcpEnvironmentError(ACP_ENV_ERROR.TRANSPORT_MISSING)
      const result = await runner({
        command: transport.command,
        args: transportArgs(host, transport.wsl, remoteExecScript("npm", npmArgs)),
        cwd: home,
        env: remoteTransportEnv(process.env, process.platform, transport.wsl),
        timeoutMs: ACP_ENV_INSTALL_TIMEOUT_MS,
        maxBytes: ACP_ENV_INSTALL_MAX_BYTES,
      })
      if (result.code !== 0) throw new AcpEnvironmentError(ACP_ENV_ERROR.INSTALL_FAILED)
    },
  }
}

/** 默认实现（真实执行）。路由可换成自己的实现注入；并发、审计与装后复核在调用方。 */
export const acpEnvironments: AcpEnvironments = createAcpEnvironments()

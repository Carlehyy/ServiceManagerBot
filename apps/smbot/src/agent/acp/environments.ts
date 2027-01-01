/**
 * 远端 ACP 环境检测与固定包安装：检测与安装都经 Daemon 的 RPC 在目标机上执行，平台不直接连主机。
 * Daemon 只返回原始事实（装了哪些预设、各自缺什么）；文案在这里映射，失败只暴露固定错误码。
 */
import { ACP_PRESETS, ACP_PRESET_IDS, isAcpPresetId, type AcpPresetId } from "./presets.js"
import { acpPreset, type AcpHostOs, isHostAbsolute, isWindowsAbsolute, type AcpPresetSpec } from "./launch.js"
import { DAEMON_RPC_ERROR, type DaemonInspectResult, type AgentRuntime } from "./daemon-protocol.js"

export type AcpEnvironment = { runtime?: AgentRuntime; id: string; name: string; installed: boolean; command: string; installPackages: readonly string[]; instructions: string; missing?: string }

/** 环境操作的最小依赖：由 Daemon 通道（AcpDaemonService）提供，测试注入假实现。 */
export interface AcpEnvironmentChannel {
  inspect(hostId: string): Promise<DaemonInspectResult>
  install(hostId: string, preset: string): Promise<unknown>
}

export interface AcpEnvironments {
  /** 返回全部预设在这台电脑上的安装状态；取不到用户目录时省略 defaultCwd。 */
  inspect(hostId: string, os?: AcpHostOs): Promise<{ environments: AcpEnvironment[]; defaultCwd?: string }>
  /** 仅共享清单里有 npm 包的预设可安装；其余预设按说明在电脑上手动安装。 */
  install(hostId: string, preset: string): Promise<void>
}

export const ACP_ENV_ERROR = {
  UNKNOWN: "acp_env_unknown",
  NOT_INSTALLABLE: "acp_env_not_installable",
  HOST_OFFLINE: "acp_env_host_offline",
  BUSY: "acp_env_busy",
  NOT_ALLOWED: "acp_env_not_allowed",
  SPAWN_FAILED: "acp_env_spawn_failed",
  TIMEOUT: "acp_env_timeout",
  INSPECT_FAILED: "acp_env_inspect_failed",
  INSTALL_FAILED: "acp_env_install_failed",
} as const

const ERROR_TEXT: Record<string, string> = {
  [ACP_ENV_ERROR.UNKNOWN]: "未知或不受支持的 ACP 预设",
  [ACP_ENV_ERROR.NOT_INSTALLABLE]: "该 Agent 需要手动安装，请按说明在这台电脑上安装",
  [ACP_ENV_ERROR.HOST_OFFLINE]: "这台电脑未连接，请确认 Daemon 正在运行",
  [ACP_ENV_ERROR.BUSY]: "这台电脑正在处理其它请求（例如浏览目录），请稍后重试。",
  [ACP_ENV_ERROR.NOT_ALLOWED]: "这台电脑上的 Daemon 不支持该操作，请先升级 Daemon",
  [ACP_ENV_ERROR.SPAWN_FAILED]: "检测或安装进程无法启动，请检查这台电脑上的 Node.js 与 npm",
  [ACP_ENV_ERROR.TIMEOUT]: "检测或安装超时，请确认这台电脑没有休眠后重试",
  [ACP_ENV_ERROR.INSPECT_FAILED]: "电脑环境检测失败，请查看这台电脑上的 Daemon 日志后重试",
  [ACP_ENV_ERROR.INSTALL_FAILED]: "npm 安装未成功完成，请检查这台电脑的网络与 npm 配置后重试",
}

export class AcpEnvironmentError extends Error {
  readonly code: string
  constructor(code: string) {
    super(ERROR_TEXT[code] === undefined ? code : ERROR_TEXT[code]!)
    this.name = "AcpEnvironmentError"
    this.code = code
  }
}

/** 每种预设的可自动安装包与手动安装说明；启动命令由目标机上的 Daemon 按预设解析，平台不保存。 */
const INSTALL_SPECS: Record<AcpPresetId, { instructions: string; command: string; posixSetup: string }> = {
  zcode: {
    posixSetup: "Node.js 24+、ZCode 和 zcode-acp-server",
    command: "zcode-acp",
    instructions: "在这台电脑安装 Node.js 22+、ZCode 与 zcode-acp-server。Daemon 会从 PATH、默认目录和 npm 全局根定位；自选安装目录还可通过安装程序的卸载登记、开始菜单快捷方式和运行中进程识别。无头 ACP 使用 zcode-acp server，由适配器启动 zcode app-server --stdio。",
  },
  codeagent: {
    posixSetup: "CodeAgent 3.x",
    command: "codeagent",
    instructions: "在这台电脑用安装程序安装 CodeAgent 3.x。Daemon 会检查 PATH 上的 codeagent.bat、CLI_INSTALL_DIR、默认目录，以及卸载登记、开始菜单快捷方式和运行中进程，再校验 bin\\codeagentcli.exe（或 codeagent-launcher.exe）；直接运行该 exe --acp，证书与 CLI_INSTALL_DIR 自动补齐。",
  },
  deepseek: {
    posixSetup: "DeepSeek Harness 和 @openma/deepseek-harness-acp",
    command: "dsh-acp",
    instructions: "安装 @openma/deepseek-harness-acp 与 DeepSeek Harness 桌面端。适配包从 npm 全局根定位（含 zcode-acp-server 的嵌套依赖）；桌面端可安装到任意目录，通过默认目录、卸载登记、开始菜单快捷方式或运行中进程定位，并校验 resources\\app.asar。适配器以 ELECTRON_RUN_AS_NODE=1 运行。",
  },
  codex: {
    command: "codex-acp",
    posixSetup: `Node.js 22+，执行 npm install -g ${ACP_PRESETS.codex.packages[0]}，再用 codex-acp cli login 登录`,
    instructions: "请先安装 Node.js 22+。安装适配器后，用运行 Daemon 的账号在目标电脑执行 codex-acp cli login 完成登录。",
  },
}

const MISSING_CODES = new Set(["node", "package", "app", "desktop"])
const MISSING_TEXT: Record<AcpPresetId, Readonly<Record<string, string>>> = {
  codex: {
    node: "请先在目标电脑安装 Node.js 22 或更高版本，再重新检测。",
    package: "未找到 @agentclientprotocol/codex-acp 适配器。",
  },
  zcode: {
    node: "未找到 Node.js。请安装 Node.js 22 或更高版本，并确认安装目录在 PATH 中。",
    app: "未找到 ZCode 命令或桌面内置运行程序。",
    package: "未找到 ACP 适配包 zcode-acp-server。请在这台电脑执行 npm install -g zcode-acp-server。",
  },
  codeagent: {
    app: "未找到 CodeAgent 程序文件（安装目录下的 bin\\codeagentcli.exe）。请确认已安装 CodeAgent 3.x；解压即用的版本请改为使用安装程序安装。",
  },
  deepseek: {
    package: "未找到 ACP 适配包 @openma/deepseek-harness-acp。请在这台电脑执行 npm install -g @openma/deepseek-harness-acp（随 zcode-acp-server 一并安装时也会带上）。",
    desktop: "已找到 ACP 适配包，但未找到 DeepSeek Harness 桌面端。桌面端可以安装在任意目录；解压即用的版本请改为使用安装程序安装后重新检测。",
  },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * 校验 Daemon 的检测结果：只保留已知预设，其余条目丢弃（新预设向后兼容，不映射成未知说明）。
 * 形状不对按检测失败处理。
 */
export function parseInspectResult(value: unknown): DaemonInspectResult {
  if (!isRecord(value) || !Array.isArray(value.installed) || !Array.isArray(value.missing) || value.missing.length > 32) {
    throw new AcpEnvironmentError(ACP_ENV_ERROR.INSPECT_FAILED)
  }
  const installed = value.installed.filter(isAcpPresetId)
  const missing = value.missing.flatMap((item) => {
    if (!isRecord(item) || !isAcpPresetId(item.id)) return []
    const code = typeof item.code === "string" && MISSING_CODES.has(item.code) ? item.code : null
    return [{ id: item.id, code }]
  })
  const home = typeof value.home === "string" && (isWindowsAbsolute(value.home) || isHostAbsolute(value.home, "linux")) ? value.home : null
  const runtimes: Record<string, AgentRuntime> = {}
  if (isRecord(value.runtimes)) for (const id of installed) {
    const runtime = value.runtimes[id]
    if (id === "codeagent" || !isRecord(runtime)) continue
    const { source, desktop } = runtime
    if ((source === "adapter" || source === "desktop" || source === "cli" || source === "mixed" || source === "custom") &&
        (desktop === "off" || desktop === "sync" || (id === "codex" && desktop === "collaborate")))
      runtimes[id] = { source, desktop, ...(desktop !== "off" && typeof runtime.connected === "boolean" ? { connected: runtime.connected } : {}) }
  }
  return { home, installed, missing, ...(Object.keys(runtimes).length ? { runtimes } : {}) }
}

export function toEnvironment(preset: AcpPresetSpec, installed: boolean, missingCode?: string | null): AcpEnvironment {
  const id = isAcpPresetId(preset.id) ? preset.id : null
  const spec = id && INSTALL_SPECS[id]
  const missing = installed || missingCode == null || !id ? undefined : MISSING_TEXT[id][missingCode]
  return {
    id: preset.id,
    name: preset.name,
    installed,
    command: spec?.command ?? preset.id,
    installPackages: id && missingCode !== "node" ? ACP_PRESETS[id].packages : [],
    instructions: spec?.instructions ?? "",
    ...(missing === undefined ? {} : { missing }),
  }
}

/** Daemon 通道的错误换成环境操作的固定错误码；未知原因按操作类型归为检测或安装失败。 */
function envError(error: unknown, operation: "inspect" | "install"): AcpEnvironmentError {
  const code = isRecord(error) && typeof error.code === "string" ? error.code : ""
  if (code === DAEMON_RPC_ERROR.OFFLINE || code === "daemon_host_offline" || code === "daemon_host_revoked") {
    return new AcpEnvironmentError(ACP_ENV_ERROR.HOST_OFFLINE)
  }
  if (code === DAEMON_RPC_ERROR.TIMEOUT) return new AcpEnvironmentError(ACP_ENV_ERROR.TIMEOUT)
  if (code === DAEMON_RPC_ERROR.SPAWN_FAILED) return new AcpEnvironmentError(ACP_ENV_ERROR.SPAWN_FAILED)
  // 同一节点只有一个 RPC 槽位：目录浏览等请求在途时是「正忙」，不是检测或安装本身失败。
  if (code === DAEMON_RPC_ERROR.BUSY) return new AcpEnvironmentError(ACP_ENV_ERROR.BUSY)
  if (code === DAEMON_RPC_ERROR.NOT_ALLOWED || code === DAEMON_RPC_ERROR.NOT_SUPPORTED) return new AcpEnvironmentError(ACP_ENV_ERROR.NOT_ALLOWED)
  return new AcpEnvironmentError(operation === "install" ? ACP_ENV_ERROR.INSTALL_FAILED : ACP_ENV_ERROR.INSPECT_FAILED)
}

export function createAcpEnvironments(channel: AcpEnvironmentChannel): AcpEnvironments {
  return {
    async inspect(hostId, os) {
      let result: DaemonInspectResult
      try {
        result = parseInspectResult(await channel.inspect(hostId))
      } catch (error) {
        throw error instanceof AcpEnvironmentError ? error : envError(error, "inspect")
      }
      const posix = os ? os !== "windows" : result.home?.startsWith("/")
      const environments = ACP_PRESET_IDS.map(id => {
        const installed = result.installed.includes(id)
        const missing = result.missing.find(item => item.id === id)
        const entry = toEnvironment(acpPreset(id)!, installed, missing?.code)
        if (result.runtimes?.[id]) entry.runtime = result.runtimes[id]
        const command = posix ? ACP_PRESETS[id].posix : entry.command
        // 旧 Daemon 对新增预设既不报已安装也不报缺失，不可据此发起安装。
        if (!installed && !missing) {
          const upgrade = `这台电脑的 Daemon 未上报 ${entry.name}，请升级 Daemon 后重新检测。`
          return { ...entry, command, installPackages: [], missing: upgrade, instructions: "" }
        }
        if (!posix) return entry
        if (os === "macos" && (id === "zcode" || id === "deepseek")) {
          const app = id === "zcode" ? "ZCode.app" : "DeepSeek Harness.app"
          return { ...entry, command, installPackages: [],
            instructions: `请将 ${app} 安装到 /Applications 或 ~/Applications，打开并完成登录后重新检测。Daemon 0.17.0 起内置适配器。旧版请升级，或将 ${command} 加入 PATH 后重启 Daemon。` }
        }
        return { ...entry, command, installPackages: [],
          instructions: "在目标电脑安装 " + INSTALL_SPECS[id].posixSetup + "，将 " + command + " 加入 PATH，或设置 SMBOT_ACP_" + id.toUpperCase() + " 为可执行文件绝对路径，然后重启 Daemon。" }
      })
      return {
        environments,
        ...(result.home === null ? {} : { defaultCwd: result.home }),
      }
    },

    async install(hostId, preset) {
      if (!isAcpPresetId(preset)) throw new AcpEnvironmentError(ACP_ENV_ERROR.UNKNOWN)
      if (!ACP_PRESETS[preset].packages.length) throw new AcpEnvironmentError(ACP_ENV_ERROR.NOT_INSTALLABLE)
      try {
        await channel.install(hostId, preset)
      } catch (error) {
        throw envError(error, "install")
      }
    },
  }
}

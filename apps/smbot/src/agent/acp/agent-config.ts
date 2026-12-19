/**
 * 读取某个 Agent 运行时在目标电脑上的用户级 MCP 与 Skill 配置，经 Daemon 的 agentConfig RPC 完成。
 *
 * 只读：请求只能指定预设，不能指定路径，候选文件由 Daemon 按预设自己决定。
 * Daemon 的响应一律按不可信输入严格校验——形状不符、预设回显不一致、
 * 或「声明不读本机 MCP 却返回了条目」都按读取失败处理，页面拿不到未经校验的配置。
 * Daemon 的原始错误文本不外传，只映射成平台自己的固定文案与机器码。
 */
import {
  DAEMON_AGENT_CONFIG_MAX_DESCRIPTION,
  DAEMON_AGENT_CONFIG_MAX_MCP,
  DAEMON_AGENT_CONFIG_MAX_NAME,
  DAEMON_AGENT_CONFIG_MAX_SKILLS,
  DAEMON_RPC_ERROR,
  type DaemonAgentConfigResult,
  type DaemonAgentMcpServer,
  type DaemonAgentSkill,
} from "./daemon-protocol.js"
import type { AcpDaemonService } from "./daemon-service.js"

export type AgentMcpServer = DaemonAgentMcpServer
export type AgentSkill = DaemonAgentSkill
/** 一份已按协议严格校验过的 Agent 配置。 */
export type AgentConfig = DaemonAgentConfigResult

export interface AcpAgentConfig {
  /** 读取这台电脑上某个预设的用户级 MCP 与 Skill 配置。 */
  read(hostId: string, preset: string): Promise<AgentConfig>
}

export const ACP_AGENT_CONFIG_ERROR = {
  UNKNOWN_PRESET: "agent_config_unknown_preset",
  OFFLINE: "daemon_host_offline",
  UPGRADE: "daemon_upgrade_required",
  BUSY: "daemon_busy",
  TIMEOUT: "daemon_timeout",
  DENIED: "agent_config_denied",
  TOO_LARGE: "agent_config_too_large",
  FAILED: "agent_config_failed",
} as const
export type AcpAgentConfigErrorCode = (typeof ACP_AGENT_CONFIG_ERROR)[keyof typeof ACP_AGENT_CONFIG_ERROR]

type AgentConfigStatus = 400 | 403 | 409 | 429 | 502

const ERROR_STATUS: Readonly<Record<string, AgentConfigStatus>> = {
  [ACP_AGENT_CONFIG_ERROR.UNKNOWN_PRESET]: 400,
  [ACP_AGENT_CONFIG_ERROR.OFFLINE]: 409,
  [ACP_AGENT_CONFIG_ERROR.UPGRADE]: 409,
  [ACP_AGENT_CONFIG_ERROR.BUSY]: 429,
  [ACP_AGENT_CONFIG_ERROR.TIMEOUT]: 502,
  [ACP_AGENT_CONFIG_ERROR.DENIED]: 403,
  [ACP_AGENT_CONFIG_ERROR.TOO_LARGE]: 400,
  [ACP_AGENT_CONFIG_ERROR.FAILED]: 502,
}

const ERROR_TEXT: Readonly<Record<string, string>> = {
  [ACP_AGENT_CONFIG_ERROR.UNKNOWN_PRESET]: "所选 Agent 预设无效。",
  [ACP_AGENT_CONFIG_ERROR.OFFLINE]: "这台电脑未连接，请确认 Daemon 正在运行",
  [ACP_AGENT_CONFIG_ERROR.UPGRADE]: "这台电脑上的 Daemon 版本较旧，暂不支持查看配置，请先升级 Daemon。",
  [ACP_AGENT_CONFIG_ERROR.BUSY]: "这台电脑正在处理其它请求，请稍后重试。",
  [ACP_AGENT_CONFIG_ERROR.TIMEOUT]: "读取配置超时，请确认这台电脑没有休眠后重试。",
  [ACP_AGENT_CONFIG_ERROR.DENIED]: "Daemon 的运行账号无权读取这个 Agent 的配置文件。",
  [ACP_AGENT_CONFIG_ERROR.TOO_LARGE]: "这个 Agent 的配置文件过大，无法在平台上查看。",
  [ACP_AGENT_CONFIG_ERROR.FAILED]: "无法读取这个 Agent 的配置，请查看这台电脑上的 Daemon 日志后重试。",
}

/** 路由层可直接回给页面的错误：status 是 HTTP 状态码，code 是机器可读的固定码。 */
export class AcpAgentConfigError extends Error {
  constructor(readonly status: AgentConfigStatus, readonly code: string, message: string) {
    super(message)
    this.name = "AcpAgentConfigError"
  }
}

/** 按固定码构造错误；未知码归到「读取失败」，不给调用方透出内部原因。 */
export function agentConfigError(code: string): AcpAgentConfigError {
  // 只认表自己的键：`constructor`、`toString` 这类原型链上的名字不能被当成已知码。
  const known = Object.prototype.hasOwnProperty.call(ERROR_STATUS, code) ? code : ACP_AGENT_CONFIG_ERROR.FAILED
  return new AcpAgentConfigError(ERROR_STATUS[known]!, known, ERROR_TEXT[known]!)
}

const CONTROL = /[\u0000-\u001f\u007f]/
/** 配置来源说明的长度上限；Daemon 给的是固定文案，这里只是防住异常长的返回。 */
const MAX_SOURCE_LENGTH = 200

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function malformed(): never {
  throw agentConfigError(ACP_AGENT_CONFIG_ERROR.FAILED)
}

/** 有限长、无控制字符的文本；null 单独判。 */
function text(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || CONTROL.test(value)) malformed()
  return value
}

function nullableText(value: unknown, max: number): string | null {
  return value === null ? null : text(value, max)
}

function flag(value: unknown): boolean {
  if (typeof value !== "boolean") malformed()
  return value
}

function parseServer(item: unknown): DaemonAgentMcpServer {
  if (!isRecord(item)) malformed()
  return {
    name: text(item.name, DAEMON_AGENT_CONFIG_MAX_NAME),
    transport: nullableText(item.transport, DAEMON_AGENT_CONFIG_MAX_NAME),
    enabled: flag(item.enabled),
    target: nullableText(item.target, DAEMON_AGENT_CONFIG_MAX_NAME),
    hasSecrets: flag(item.hasSecrets),
  }
}

function parseSkill(item: unknown): DaemonAgentSkill {
  if (!isRecord(item)) malformed()
  return {
    name: text(item.name, DAEMON_AGENT_CONFIG_MAX_NAME),
    description: nullableText(item.description, DAEMON_AGENT_CONFIG_MAX_DESCRIPTION),
    modelInvocable: flag(item.modelInvocable),
    userInvocable: flag(item.userInvocable),
  }
}

function parseList<T>(value: unknown, max: number, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > max) malformed()
  return value.map(parse)
}

/**
 * 严格校验 Daemon 的配置结果。任何一项不符合协议都按读取失败处理；
 * `preset` 必须与请求一致，防止被攻陷的 Daemon 把另一个运行时的配置冒充过来。
 */
export function parseAgentConfig(value: unknown, preset: string): AgentConfig {
  if (!isRecord(value)) malformed()
  if (value.preset !== preset) malformed()
  const mcpSupported = flag(value.mcpSupported)
  const mcpFound = flag(value.mcpFound)
  const mcp = parseList(value.mcp, DAEMON_AGENT_CONFIG_MAX_MCP, parseServer)
  const mcpSource = nullableText(value.mcpSource, MAX_SOURCE_LENGTH)
  // 声明「不读本机 MCP」的运行时不得带出任何条目或来源说明：两者必须自洽。
  if (!mcpSupported && (mcp.length > 0 || mcpFound || mcpSource !== null)) malformed()
  return {
    preset,
    mcpSupported,
    mcpFound,
    mcpSource,
    mcp,
    skillFound: flag(value.skillFound),
    skillSource: text(value.skillSource, MAX_SOURCE_LENGTH),
    skills: parseList(value.skills, DAEMON_AGENT_CONFIG_MAX_SKILLS, parseSkill),
  }
}

/** Daemon 通道的错误换成固定错误码；未知原因一律按读取失败处理。 */
function mapDaemonError(error: unknown): AcpAgentConfigError {
  if (error instanceof AcpAgentConfigError) return error
  const code = isRecord(error) && typeof error.code === "string" ? error.code : ""
  if (code === DAEMON_RPC_ERROR.OFFLINE || code === "daemon_host_offline" || code === "daemon_host_revoked") {
    return agentConfigError(ACP_AGENT_CONFIG_ERROR.OFFLINE)
  }
  // 旧 Daemon 不认识这个方法：必须说成「请先升级」，不能误报成「没有配置」。
  if (code === DAEMON_RPC_ERROR.NOT_SUPPORTED) return agentConfigError(ACP_AGENT_CONFIG_ERROR.UPGRADE)
  if (code === DAEMON_RPC_ERROR.NOT_ALLOWED || code === "invalid_preset") {
    return agentConfigError(ACP_AGENT_CONFIG_ERROR.UNKNOWN_PRESET)
  }
  if (code === DAEMON_RPC_ERROR.ACCESS_DENIED) return agentConfigError(ACP_AGENT_CONFIG_ERROR.DENIED)
  if (code === DAEMON_RPC_ERROR.TOO_LARGE) return agentConfigError(ACP_AGENT_CONFIG_ERROR.TOO_LARGE)
  if (code === DAEMON_RPC_ERROR.TIMEOUT) return agentConfigError(ACP_AGENT_CONFIG_ERROR.TIMEOUT)
  if (code === DAEMON_RPC_ERROR.BUSY || code === DAEMON_RPC_ERROR.HOST_BUSY) return agentConfigError(ACP_AGENT_CONFIG_ERROR.BUSY)
  return agentConfigError(ACP_AGENT_CONFIG_ERROR.FAILED)
}

export function createAcpAgentConfig(daemon: AcpDaemonService): AcpAgentConfig {
  return {
    async read(hostId, preset) {
      let result: unknown
      try {
        result = await daemon.agentConfig(hostId, preset)
      } catch (error) {
        throw mapDaemonError(error)
      }
      return parseAgentConfig(result, preset)
    },
  }
}

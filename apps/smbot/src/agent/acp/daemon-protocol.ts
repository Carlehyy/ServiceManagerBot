import type { Command, Receipt, Telemetry } from "./daemon-telemetry.js"
/**
 * 平台与目标机 Daemon 之间的帧协议（v1）。
 *
 * 平台与 Daemon 都只从这里取常量与类型，各自校验入站帧、不信任对端。
 * 本文件不得引入 Node 模块：Daemon 会把它打进单文件 EXE。
 *
 * 通道：Daemon 主动出站，优先 WebSocket，升级受阻时使用同源 HTTP 长轮询，一条连接承载三类流量——
 *   连接级：hello / welcome、升级协商；
 *   RPC：按方法名分发的请求-应答，旧版单请求，协商 V2 后按类别限制并发；
 *   流：每个 ACP Agent 进程一条双向流，ACP 帧按行原样搬运、不改写。
 *
 * RPC 的方法是封闭的登记表：平台下发的只有「方法名 + 参数」，绝不是命令或脚本。
 * 新增一个能力 = 在这里登记方法与参数/结果类型 + Daemon 登记处理函数 + 平台加一个固定语义的接口；
 * 通道、超时、配对与并发控制不用再动。不认识的方法 Daemon 回 daemon_not_supported。
 *
 * 鉴权只在请求头里：首次配对 `Authorization: Pair <code>`，
 * 之后每次 `Authorization: Bearer <token>`。仅在 paired 响应中下发节点令牌。
 */

export const DAEMON_PROTOCOL_VERSION = 1

/** 平台一侧的接入路径；Daemon 的服务器地址只填到主机与端口。 */
export const DAEMON_WS_PATH = "/api/daemon/ws"

/**
 * 单个 WebSocket 帧的上限。ACP 单帧上限 1 MiB，这里再留出封装与转义余量。
 * 两端的 maxPayload 必须一致，超出即断开。
 */
export const DAEMON_MAX_FRAME_BYTES = 4 * 1024 * 1024

/** 配对码有效期与格式：15 分钟内有效、只能用一次。 */
export const DAEMON_PAIRING_TTL_MS = 15 * 60_000
export const DAEMON_PAIRING_CODE_RE = /^[A-Z2-9]{6}-[A-Z2-9]{6}$/

/**
 * 单节点同时承载的 Agent 流上限。
 * 路由层会保留最多 24 条空闲连接，这里必须高于它，否则空闲会话就能占满节点、让新请求一律不可用。
 */
export const DAEMON_MAX_STREAMS = 32

/** Keep the same POSIX directory grammar on both ends of listDirs. */
export function posixDirectory(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/") || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) return null
  if (value === "/") return value
  const dir = value.endsWith("/") ? value.slice(0, -1) : value
  return dir.slice(1).split("/").every(part => part && part !== "." && part !== ".." && part.length <= 255) ? dir : null
}

export type DaemonOsName = "windows" | "linux" | "macos"

/** 平台主动关闭连接时使用的关闭码；Daemon 据此决定是否重连。 */
export const DAEMON_CLOSE = {
  /** 配对码或节点令牌无效：不重连，等用户重新配对 */
  UNAUTHORIZED: 4000,
  /** 协议版本不兼容：不重连，等 Daemon 升级 */
  PROTOCOL_MISMATCH: 4001,
  /** 同一节点的更新连接已接入：旧连接退出 */
  REPLACED: 4002,
  /** 平台正在停机：可以重连 */
  SERVER_SHUTDOWN: 4003,
  /** 收到无法解析的帧：断开，可以重连 */
  BAD_FRAME: 4004,
} as const

export const DAEMON_RPC_ERROR = {
  OFFLINE: "daemon_offline",
  BUSY: "daemon_busy",
  /** 节点流数已满：与「正忙（升级中 / 在途 RPC）」区分开，服务层据此给出 acp_host_busy。 */
  HOST_BUSY: "daemon_host_busy",
  NOT_SUPPORTED: "daemon_not_supported",
  NOT_ALLOWED: "daemon_task_not_allowed",
  SPAWN_FAILED: "daemon_spawn_failed",
  TIMEOUT: "daemon_timeout",
  FAILED: "daemon_failed",
  /** 列目录：请求的路径不是带盘符的规范化绝对路径（相对路径、`..`、UNC、设备命名空间等）。 */
  INVALID_PATH: "daemon_invalid_path",
  /** 列目录：目录不存在。 */
  NOT_FOUND: "daemon_not_found",
  /** 列目录：Daemon 的运行账号无权读取该目录。 */
  ACCESS_DENIED: "daemon_access_denied",
  /** 列目录：目录条目过多，超出单次可列出的上限。 */
  TOO_LARGE: "daemon_too_large",
} as const
export type DaemonRpcErrorCode = (typeof DAEMON_RPC_ERROR)[keyof typeof DAEMON_RPC_ERROR]

export interface DaemonRpcError {
  code: DaemonRpcErrorCode | string
  message?: string
}

/** Daemon 只返回原始事实；文案由平台映射。 */
export interface AgentRuntime {
  connected?: boolean
  source: "adapter" | "desktop" | "mixed" | "cli" | "custom"
  desktop: "off" | "sync" | "collaborate"
}

export interface DaemonInspectResult {
  runtimes?: Record<string, AgentRuntime>
  /** 当前用户的用户目录；取不到为 null */
  home: string | null
  installed: string[]
  missing: { id: string; code: string | null }[]
}

export interface DaemonInstallResult {
  /** 安装输出末尾若干字符，仅供管理员排查 */
  tail: string
}

/** 列目录：每页默认与上限条数。上限同时约束单帧大小。 */
export const DAEMON_LIST_DIRS_PAGE = 200
/** 列目录：目录内的条目总数超过这个数就不再列出（daemon_too_large），避免超大目录占用目标机资源。 */
export const DAEMON_LIST_DIRS_MAX_ENTRIES = 50_000

/**
 * 列出某个目录的下一级文件夹，供使用者在平台上逐级选择工作目录。
 * 只读：只返回文件夹的名称与完整路径，不涉及文件、不读取内容。
 * path 为 null 时列出这台电脑的盘符根目录，并附带当前用户目录（home）供界面做快捷起点。
 * 结果按名称排序后分页：total 是过滤后的总数，nextOffset 为 null 表示已到末尾。
 */
export interface DaemonListDirsParams {
  path: string | null
  /** 偏移量；省略或 0 为第一页 */
  offset?: number
  /** 本页条数；省略取默认值，超过上限按上限 */
  limit?: number
}

export interface DaemonDirEntry {
  /** 文件夹名；盘符是 `C:` 这样的形式 */
  name: string
  /** 规范化的完整路径；盘符是 `C:\` */
  path: string
}

export interface DaemonListDirsResult {
  /** 规范化的完整路径；列盘符时为 null */
  path: string | null
  /** 当前用户的用户目录；只在列盘符时返回，取不到为 null */
  home: string | null
  entries: DaemonDirEntry[]
  /** 过滤与排序后的子目录总数 */
  total: number
  /** 下一页的偏移量；null 表示后面没有了 */
  nextOffset: number | null
}

/**
 * 读取某个 Agent 运行时的本机配置：MCP server 与 Skill。
 *
 * 只读、只看用户级：请求只能指定预设，不能指定路径——候选文件由 Daemon 按预设自己决定，
 * 平台因此无法借这个方法读取目标机上的任意文件。结果里只有「有哪些条目、是否启用」这类事实，
 * 凭据（env / headers / token 等）一律不返回值，只报「这个条目带凭据字段」。
 * `sources` 是 Daemon 按预设给出的固定说明，不含绝对路径。
 */
export interface DaemonAgentConfigParams {
  preset: string
}

/** 单个预设可返回的 MCP server 与 Skill 条数上限；超出部分直接丢弃，保证单帧不会顶到上限。 */
export const DAEMON_AGENT_CONFIG_MAX_MCP = 100
export const DAEMON_AGENT_CONFIG_MAX_SKILLS = 200
/** 单个配置文件的体积上限；超过按 daemon_too_large 处理，不读进内存。 */
export const DAEMON_AGENT_CONFIG_MAX_FILE_BYTES = 8 * 1024 * 1024
/** server 名与 Skill 描述的长度上限（UTF-16 码元）。 */
export const DAEMON_AGENT_CONFIG_MAX_NAME = 100
export const DAEMON_AGENT_CONFIG_MAX_DESCRIPTION = 200

export interface DaemonAgentMcpServer {
  /** 配置里的 server 名。 */
  name: string
  /** 传输类型（配置里的 type）；识别不出为 null。 */
  transport: string | null
  /** 配置里的启用标记；缺省视为启用。false 表示条目存在但当前不生效。 */
  enabled: boolean
  /** 命令名或 URL 的主机部分；识别不出为 null。不含参数、路径、查询串与凭据。 */
  target: string | null
  /** 配置里是否带凭据类字段（env / headers / token 等）；只报有无，不报值。 */
  hasSecrets: boolean
}

export interface DaemonAgentSkill {
  /** frontmatter 的 name；缺省用目录名。 */
  name: string
  /** frontmatter 的 description 首行；缺省为 null。 */
  description: string | null
  /** 模型能否自动调用；frontmatter 里 disable-model-invocation 为 true 时为 false。 */
  modelInvocable: boolean
  /** 是否出现在用户的斜杠命令里；frontmatter 里 user-invocable 为 false 时为 false。 */
  userInvocable: boolean
}

export interface DaemonAgentConfigResult {
  /** 回显请求里的预设；平台据此校验，防止错配。 */
  preset: string
  /**
   * 该运行时是否读取本机 MCP 配置。false 时 mcp 恒为空——界面要说明「这个运行时不加载本机 MCP」，
   * 而不是显示「未配置」，两者是不同的事实。
   */
  mcpSupported: boolean
  /** 是否找到了 MCP 配置文件。 */
  mcpFound: boolean
  /** MCP 配置来源的固定说明；不读本机 MCP 的运行时为 null。 */
  mcpSource: string | null
  mcp: DaemonAgentMcpServer[]
  /** 是否找到了 Skill 目录。 */
  skillFound: boolean
  /** Skill 目录来源的固定说明。 */
  skillSource: string
  skills: DaemonAgentSkill[]
}

export interface WorkspaceRequest {
  skipGit?: boolean
  root: string
  action: "list" | "read" | "upload" | "save"
  expectedHash?: string
  transferId?: string
  total?: number
  path: string
  offset: number
  data?: string
}
export interface WorkspaceResult {
  canEdit?: boolean
  savedName?: string
  missing?: boolean
  entries?: { name: string; directory: boolean; git?: string; deleted?: boolean }[]
  more?: boolean
  data?: string
  size?: number
}
export type OpenBotRequest =
  | { op: "probe" | "list" }
  | { op: "connect"; port: number; key: string; organization: string }
  | { op: "create"; connectionId: string; botId: string; requestId: string }
  | { op: "send"; connectionId: string; botId: string; conversationId: string; requestId: string; text: string }
  | { op: "poll"; connectionId: string; conversationId: string; requestId: string; botId?: string }
  | { op: "stop"; connectionId: string; conversationId: string }
  | { op: "answer"; connectionId: string; conversationId: string; questionId: string; text: string }

export interface OpenBotResult {
  detected?: boolean
  port?: number
  connectionId?: string
  bots?: { id: string; name: string }[]
  conversationId?: string
  text?: string
  done?: boolean
  question?: { id: string; text: string }
  error?: string
}

export interface CodexSettingsRequest {
  scope: string
  preset: "codex"
  cwd: string
  personal?: { ownerId: number; agentId: string; hostId: string }
  codexOwner: { conversationId: string; agentName: string }
  at: number
  model?: string
  thought?: string
}
export type CodexSettingsResult =
  | { state: "ready"; at: number; model: string; thought: string }
  | { state: "pending" | "unavailable" }

export interface DesktopSettingsRequest {
  scope: string
  preset: "zcode" | "deepseek"
  cwd: string
  conversationId: string
  personal: NonNullable<CodexSettingsRequest["personal"]>
  at: number
  model?: string
  thought?: string
}

export type DaemonRpcMethod = "codexSteer" | "computer" | "refreshTelemetry" | "desktopSettings" | "codexSettings" | "openbot" | "workspace" | "inspect" | "install" | "listDirs" | "agentConfig"
export type DaemonRpcParams = {
  refreshTelemetry: Record<string, never>
  desktopSettings: DesktopSettingsRequest
  codexSteer: import("./turn-protocol.js").CodexSteer
  codexSettings: CodexSettingsRequest
  openbot: OpenBotRequest
  inspect: Record<string, never>
  install: { preset: string }
  computer: import("./computer.js").ComputerRequest
  workspace: WorkspaceRequest
  listDirs: DaemonListDirsParams
  agentConfig: DaemonAgentConfigParams
}
export type DaemonRpcResults = {
  refreshTelemetry: Telemetry
  desktopSettings: CodexSettingsResult
  codexSteer: { state: "accepted" | "unavailable" | "unknown" }
  codexSettings: CodexSettingsResult
  openbot: OpenBotResult
  inspect: DaemonInspectResult
  install: DaemonInstallResult
  computer: import("./computer.js").ComputerResult
  workspace: WorkspaceResult
  listDirs: DaemonListDirsResult
  agentConfig: DaemonAgentConfigResult
}

export const DAEMON_STREAM_ERROR = {
  INVALID_PARAMS: "invalid_params",
  SPAWN_FAILED: "spawn_failed",
  /** agent 输出了超过单帧上限的一行：Daemon 已结束该进程树。 */
  FRAME_TOO_LARGE: "frame_too_large",
  TOO_MANY_STREAMS: "too_many_streams",
} as const

export type DaemonStreamErrorCode = (typeof DAEMON_STREAM_ERROR)[keyof typeof DAEMON_STREAM_ERROR]

// ---------------------------------------------------------------------------
// Daemon → 平台
// ---------------------------------------------------------------------------

export interface DaemonHelloFrame {
  controlV1?: true
  computersV1?: true
  controlV2?: true
  turnControl?: true
  turnRecovery?: true
  healthV1?: true
  telemetry?: true
  modelChanges?: true
  /** 目标机的本地并发上限，缺省使用协议上限。 */
  maxStreams?: number
  /** 节点能让正式任务等待探测退出，且仍会限制实际并发。 */
  taskPriority?: true
  personalSettings?: true
  isolatedZcodeProbe?: true
  posixUpdate?: true
  isolatedSelection?: true
  sessionGuards?: true
  ownerTurns?: true
  employeeTurns?: true
  employeeChecks?: true
  activityTurns?: true
  commandMonitoring?: true
  sessionControls?: true
  sessionOwnership?: true
  sessionSync?: true
  desktopLive?: ("deepseek" | "zcode")[]
  codexLive?: true
  codexAutoSync?: true
  desktopSettings?: true
  codexSettings?: true
  turns?: true
  t: "hello"
  protocol: number
  daemonVersion: string
  os: { name: DaemonOsName; release: string; arch: string }
  computerName: string
  /**
   * 旧进程重连时告知：它发起的升级里，新进程连上平台后又退出、文件已经回滚。
   * 平台此前按新进程连上把升级记成了成功，收到后改为失败。只在回滚后的连接上出现。
   */
  rolledBack?: { version: string; reason: string }
}

export interface DaemonRpcResultFrame {
  receipt?: Receipt
  t: "rpc.result"
  id: string
  ok: boolean
  result?: unknown
  error?: DaemonRpcError
}

export type DaemonFrame =
  | import("./command-protocol.js").ReportReceipts
  | Telemetry
  | { t: "rpc.accepted"; id: string; receipt: Receipt }
  | import("./turn-protocol.js").SessionState
  | { t: "turn.load"; running: number; queued: number }
  | { t: "models.changed"; preset: "codex" | "zcode" | "deepseek" }
  | { t: "desktop.changed"; scope: string }
  | { t: "codex.changed"; scope: string }
  | import("./turn-protocol.js").TurnState
  | DaemonHelloFrame
  | DaemonRpcResultFrame
  | { t: "stream.spawned"; streamId: string; pid: number; modelProvider?: string }
  /**
   * agent stdout 的一行（不含换行符）。只送完整行：流结束时没有换行的残行直接丢弃，
   * 与 agent 直接接管道时的行为一致（半行不构成 ACP 帧）。
   */
  | { t: "stream.stdout"; streamId: string; data: string }
  | { t: "stream.stderr"; streamId: string; bytes: number }
  | { t: "stream.exit"; streamId: string; code: number | null; signal: string | null }
  | { t: "stream.failed"; streamId: string; error: DaemonRpcError }
  | { t: "update.accept"; version: string; http?: true }
  | { t: "update.ready" | "update.resume"; transferId: string }
  | { t: "update.decline"; version: string; reason: string }
  | { t: "update.progress"; transferId: string; received: number }
  | { t: "update.applied"; version: string }
  | { t: "update.failed"; version: string; reason: string }

// ---------------------------------------------------------------------------
// 平台 → Daemon
// ---------------------------------------------------------------------------

/** 配对成功后平台首先送出的一帧；令牌只在这里出现一次，之后走请求头。 */
export interface DaemonPairedFrame {
  t: "paired"
  nodeId: string
  token: string
  generation: number
  protocol: number
}

export interface DaemonWelcomeFrame {
  controlV1?: string
  controlV2?: true
  turnControl?: true
  turnRecovery?: true
  healthV1?: true
  telemetry?: true
  modelChanges?: true
  sessionOwnership?: true
  sessionSync?: true
  desktopLive?: ("deepseek" | "zcode")[]
  codexLive?: true
  desktopSettings?: true
  codexSettings?: true
  turns?: true
  t: "welcome"
  protocol: number
  nodeId: string
  generation: number
  serverTime: number
  /** 平台升级包签名公钥（SPKI DER 的 base64），用于校验 update.offer */
  updateKey: string
  /** 平台当前的 Daemon 版本；与 hello.daemonVersion 不同时平台会发起升级 */
  release: { version: string; size: number; sha256: string } | null
}

export type PlatformFrame =
  | import("./command-protocol.js").QueryReceipts
  | import("./turn-protocol.js").SessionCheck
  | import("./turn-protocol.js").TurnCommand
  | DaemonPairedFrame
  | DaemonWelcomeFrame
  | { t: "rpc"; command?: Command; id: string; method: DaemonRpcMethod; params: unknown }
  | { t: "stream.open"; streamId: string; preset: string; cwd: string; probe?: true }
  /**
   * 写入 agent stdin 的原文（含行尾）。平台在发出 stream.open 后紧接着就会送出首批请求，
   * 所以 stream.spawned 之前到达的 stdin 帧必须由 Daemon 缓存，等进程启动后再写入。
   */
  | { t: "stream.stdin"; streamId: string; data: string }
  | { t: "stream.stdin.end"; streamId: string }
  /** 结束 agent：force=false 请求退出，force=true 连同子进程树强制结束。对尚未 spawned 的流同样生效（取消启动）。 */
  | { t: "stream.kill"; streamId: string; force: boolean }
  | {
      t: "update.offer"
      version: string
      size: number
      sha256: string
      /** Ed25519 签名，对 `${version}\n${sha256}\n${size}` 的 UTF-8 字节签名，hex */
      signature: string
      chunkSize: number
    }
  | { t: "update.pull"; transferId: string }
  | { t: "update.chunk"; transferId: string; seq: number; data: string }
  | { t: "update.done"; transferId: string }
  | { t: "update.abort"; transferId: string }

export function daemonUpdatePayload(version: string, sha256: string, size: number): Buffer {
  return Buffer.from(`${version}\n${sha256}\n${size}`, "utf8")
}

export const DAEMON_UPDATE_PATH = "/api/daemon/update"

// Only stable numeric releases participate. Never replace a newer local build.
export function newerRelease(target: string, current: string): boolean {
  const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/
  if (!stable.test(target) || !stable.test(current)) return false
  const before = current.split(".").map(Number)
  for (const [i, n] of target.split(".").map(Number).entries())
    if (n !== before[i]) return n > before[i]!
  return false
}

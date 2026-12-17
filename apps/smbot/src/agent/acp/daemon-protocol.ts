/**
 * 平台与目标机 Daemon 之间的帧协议（v1）。
 *
 * 平台与 Daemon 都只从这里取常量与类型，各自校验入站帧、不信任对端。
 * 本文件不得引入 Node 模块：Daemon 会把它打进单文件 EXE。
 *
 * 通道：Daemon 主动出站连接一个 WebSocket，一条连接承载三类流量——
 *   连接级：hello / welcome、升级协商；
 *   RPC：环境检测与安装，请求-应答；
 *   流：每个 ACP Agent 进程一条双向流，ACP 帧按行原样搬运、不改写。
 *
 * 鉴权只在升级请求头里：首次配对 `Authorization: Pair <code>`，
 * 之后每次 `Authorization: Bearer <token>`。令牌不出现在任何帧里。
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
} as const
export type DaemonRpcErrorCode = (typeof DAEMON_RPC_ERROR)[keyof typeof DAEMON_RPC_ERROR]

export interface DaemonRpcError {
  code: DaemonRpcErrorCode | string
  message?: string
}

/** Daemon 只返回原始事实；文案由平台映射。 */
export interface DaemonInspectResult {
  /** 当前用户的用户目录；取不到为 null */
  home: string | null
  installed: string[]
  missing: { id: string; code: string | null }[]
}

export interface DaemonInstallResult {
  /** 安装输出末尾若干字符，仅供管理员排查 */
  tail: string
}

export type DaemonRpcMethod = "inspect" | "install"
export type DaemonRpcParams = { inspect: Record<string, never>; install: { preset: string } }
export type DaemonRpcResults = { inspect: DaemonInspectResult; install: DaemonInstallResult }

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
  t: "rpc.result"
  id: string
  ok: boolean
  result?: unknown
  error?: DaemonRpcError
}

export type DaemonFrame =
  | DaemonHelloFrame
  | DaemonRpcResultFrame
  | { t: "stream.spawned"; streamId: string; pid: number }
  /**
   * agent stdout 的一行（不含换行符）。只送完整行：流结束时没有换行的残行直接丢弃，
   * 与 agent 直接接管道时的行为一致（半行不构成 ACP 帧）。
   */
  | { t: "stream.stdout"; streamId: string; data: string }
  | { t: "stream.stderr"; streamId: string; bytes: number }
  | { t: "stream.exit"; streamId: string; code: number | null; signal: string | null }
  | { t: "stream.failed"; streamId: string; error: DaemonRpcError }
  | { t: "update.accept"; version: string }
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
  | DaemonPairedFrame
  | DaemonWelcomeFrame
  | { t: "rpc"; id: string; method: DaemonRpcMethod; params: unknown }
  | { t: "stream.open"; streamId: string; preset: string; cwd: string }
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
  | { t: "update.chunk"; transferId: string; seq: number; data: string }
  | { t: "update.done"; transferId: string }
  | { t: "update.abort"; transferId: string }

export function daemonUpdatePayload(version: string, sha256: string, size: number): Buffer {
  return Buffer.from(`${version}\n${sha256}\n${size}`, "utf8")
}

/**
 * 远端目录浏览：经 Daemon 的 listDirs RPC 列出目标电脑上的下一级文件夹，供界面逐级选择工作目录。
 *
 * 只列文件夹名与路径，不涉及文件、不读取内容。Daemon 的响应一律按不可信输入严格校验：
 * 条目的完整路径必须由「请求路径 + 名称」拼出，形状不符按失败处理；Daemon 的原始错误文本不外传，
 * 只映射成平台自己的固定文案与机器码。
 */
import {
  DAEMON_LIST_DIRS_PAGE, DAEMON_RPC_ERROR, posixDirectory,
  type DaemonDirEntry, type DaemonListDirsResult,
} from "./daemon-protocol.js"
import type { AcpDaemonService } from "./daemon-service.js"

export type DirectoryEntry = DaemonDirEntry
/** 一页目录内容：形状与 Daemon 的结果一致，但已按协议严格校验过。 */
export type DirectoryPage = DaemonListDirsResult

export interface AcpDirectories {
  /** 列出这台电脑上一个目录的下一级文件夹；path 为 null 时列盘符。 */
  list(hostId: string, params: { path: string | null; offset: number; posix?: boolean }): Promise<DirectoryPage>
}

export const ACP_DIRECTORY_ERROR = {
  INVALID_PATH: "directory_invalid",
  NOT_FOUND: "directory_not_found",
  DENIED: "directory_denied",
  TOO_LARGE: "directory_too_large",
  OFFLINE: "daemon_host_offline",
  UPGRADE: "daemon_upgrade_required",
  BUSY: "daemon_busy",
  TIMEOUT: "daemon_timeout",
  FAILED: "daemon_failed",
} as const
export type AcpDirectoryErrorCode = (typeof ACP_DIRECTORY_ERROR)[keyof typeof ACP_DIRECTORY_ERROR]

type DirectoryStatus = 400 | 403 | 404 | 409 | 429 | 502

const ERROR_STATUS: Readonly<Record<string, DirectoryStatus>> = {
  [ACP_DIRECTORY_ERROR.INVALID_PATH]: 400,
  [ACP_DIRECTORY_ERROR.NOT_FOUND]: 404,
  [ACP_DIRECTORY_ERROR.DENIED]: 403,
  [ACP_DIRECTORY_ERROR.TOO_LARGE]: 400,
  [ACP_DIRECTORY_ERROR.OFFLINE]: 409,
  [ACP_DIRECTORY_ERROR.UPGRADE]: 409,
  [ACP_DIRECTORY_ERROR.BUSY]: 429,
  [ACP_DIRECTORY_ERROR.TIMEOUT]: 502,
  [ACP_DIRECTORY_ERROR.FAILED]: 502,
}

const ERROR_TEXT: Readonly<Record<string, string>> = {
  [ACP_DIRECTORY_ERROR.INVALID_PATH]: "这个目录路径无效，请返回上一级重新选择。",
  [ACP_DIRECTORY_ERROR.NOT_FOUND]: "这个目录不存在，可能已被移动或删除。",
  [ACP_DIRECTORY_ERROR.DENIED]: "Daemon 的运行账号无权读取这个目录。",
  [ACP_DIRECTORY_ERROR.TOO_LARGE]: "这个目录太大，无法在平台上浏览，请选择其它目录。",
  [ACP_DIRECTORY_ERROR.OFFLINE]: "这台电脑未连接，请确认 Daemon 正在运行",
  [ACP_DIRECTORY_ERROR.UPGRADE]: "这台电脑上的 Daemon 版本较旧，暂不支持浏览目录，请先升级 Daemon。",
  [ACP_DIRECTORY_ERROR.BUSY]: "这台电脑正在处理其它请求，请稍后重试。",
  [ACP_DIRECTORY_ERROR.TIMEOUT]: "列目录超时，请确认这台电脑没有休眠后重试。",
  [ACP_DIRECTORY_ERROR.FAILED]: "无法读取这个目录，请查看这台电脑上的 Daemon 日志后重试。",
}

/** 路由层可直接回给页面的错误：status 是 HTTP 状态码，code 是机器可读的固定码。 */
export class AcpDirectoryError extends Error {
  constructor(readonly status: DirectoryStatus, readonly code: string, message: string) {
    super(message)
    this.name = "AcpDirectoryError"
  }
}

/** 按固定码构造错误；未知码归到「读取失败」，不给调用方透出内部原因。 */
export function directoryError(code: string): AcpDirectoryError {
  const known = ERROR_STATUS[code] === undefined ? ACP_DIRECTORY_ERROR.FAILED : code
  return new AcpDirectoryError(ERROR_STATUS[known]!, known, ERROR_TEXT[known]!)
}

/** 全路径上限，与 `launch.ts` 的 `isWindowsAbsolute`、Daemon 的 `normalizeDirPath` 一致。 */
const MAX_PATH_LENGTH = 4096
/** 条目名上限（UTF-16 码元），与 Daemon 的 `isListableName` 一致。 */
const MAX_ENTRY_NAME_LENGTH = 255
const CONTROL = /[\u0000-\u001f\u007f]/
/** 路径里不允许出现的字符：Windows 通配/保留字符；冒号只允许出现在盘符处。 */
const INVALID_PATH_CHARS = /[<>|"?*]/
/** 条目名里另外不允许分隔符与冒号：出现了说明它不该被选成工作目录。 */
const INVALID_NAME_CHARS = /[<>|"?*:\\/]/
/**
 * 与 Daemon 的 dirs.ts 同一判定：Win32 解析路径时会剥掉段末的空格与点，
 * `.. ` 实际等价于 `..`，`a. ` 等价于 `a`；这样的段写进路径后与真实目录对不上。
 */
const DISTORTED_SEGMENT = /[ .]$/
/** Windows 保留设备名：`NUL`、`NUL.txt`、`COM1` 这类段会被解析成设备而不是目录。 */
const RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/** 条目名过滤：与 Daemon 的 `isListableName` 同一套判定（Daemon 不会列出这些名字）。 */
function validEntryName(name: string): boolean {
  return name.length > 0
    && name.length <= MAX_ENTRY_NAME_LENGTH
    && !CONTROL.test(name)
    && !INVALID_NAME_CHARS.test(name)
    && !DISTORTED_SEGMENT.test(name)
    && !RESERVED_DEVICE.test(name)
}

/**
 * 平台侧的路径规则，与 Daemon 的 `normalizeDirPath` 保持同一判定（仓库惯例：平台与 Daemon 各留一份，
 * 例如 `launch.ts` 的 `isWindowsAbsolute`）：只接受带盘符的绝对路径，拒绝 UNC、设备路径、相对路径、
 * `.`/`..`、空段、段末空格或点与 Windows 保留设备名，这样不合法的路径在平台就被拦下，不白跑一趟 Daemon。
 * 正斜杠按分隔符处理，返回规范化形式（盘符大写、统一反斜杠、除根目录外不带尾随反斜杠）；不合法返回 null。
 */
export function normalizeDirectoryPath(value: string): string | null {
  if (value.length === 0 || value.length > MAX_PATH_LENGTH) return null
  if (CONTROL.test(value) || INVALID_PATH_CHARS.test(value)) return null
  if (!/^[A-Za-z]:[\\/]/.test(value)) return null
  const drive = `${value[0]!.toUpperCase()}:`
  // 前缀已保证第三个字符是分隔符：换成反斜杠后去掉这一层，剩下的每段都不允许为空、`.`、`..` 或带冒号。
  const segments = value.slice(2).replace(/\//g, "\\").split("\\").slice(1)
  // 允许末尾一个空段（`C:\work\`）；`C:\\a`、`C:\a\\` 这种中间的空段仍然非法。
  if (segments.at(-1) === "") segments.pop()
  if (segments.length === 0) return `${drive}\\`
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || segment.includes(":")) return null
    if (DISTORTED_SEGMENT.test(segment) || RESERVED_DEVICE.test(segment)) return null
  }
  return `${drive}\\${segments.join("\\")}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function malformed(): never {
  throw directoryError(ACP_DIRECTORY_ERROR.FAILED)
}

/** 盘符条目：name 形如 C:，path 必须是 C:\；两者都按盘符大写返回。 */
function rootEntry(item: unknown): DaemonDirEntry {
  if (!isRecord(item) || typeof item.name !== "string" || !/^[A-Z]:$/i.test(item.name) || typeof item.path !== "string") malformed()
  const drive = `${item.name[0]!.toUpperCase()}:`
  const path = `${drive}\\`
  if (normalizeDirectoryPath(item.path) !== path) malformed()
  return { name: drive, path }
}

/** 父路径与子目录名的拼接：盘符根（C:\）本身已带分隔符，不能再补一个。 */
function childPath(parent: string, name: string): string {
  return parent.endsWith("\\") ? `${parent}${name}` : `${parent}\\${name}`
}

/** 目录条目：path 必须恰好是「请求目录 + 分隔符 + name」，防止被攻陷的 Daemon 塞入任意路径给界面回填。 */
function childEntry(item: unknown, parent: string): DaemonDirEntry {
  if (!isRecord(item) || typeof item.name !== "string" || !validEntryName(item.name) || typeof item.path !== "string") malformed()
  const path = childPath(parent, item.name)
  if (normalizeDirectoryPath(item.path) !== path) malformed()
  return { name: item.name, path }
}

/**
 * 严格校验 Daemon 的目录页。任何一项不符合协议都按读取失败处理：
 * 页面拿不到未经校验的路径、条数或分页信息。
 */
export function parseDirectoryPage(value: unknown, request: { path: string | null; offset: number; posix?: boolean }): DirectoryPage {
  if (!isRecord(value)) malformed()
  if (!Number.isSafeInteger(request.offset) || request.offset < 0) malformed()

  const normalize = request.posix ? posixDirectory : normalizeDirectoryPath
  let path: string | null = null
  if (request.path === null) {
    if (value.path !== null) malformed()
  } else {
    if (typeof value.path !== "string" || normalize(value.path) !== request.path) malformed()
    path = request.path
  }

  let home: string | null = null
  if (value.home === null) {
    home = null
  } else if (typeof value.home === "string" && request.path === null) {
    home = normalize(value.home)
    if (home === null) malformed()
  } else {
    malformed()
  }

  const rawEntries = value.entries
  if (!Array.isArray(rawEntries) || rawEntries.length > DAEMON_LIST_DIRS_PAGE) malformed()
  const entries = rawEntries.map((item) => {
    if (!request.posix) return request.path === null ? rootEntry(item) : childEntry(item, request.path)
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.path !== "string") malformed()
    if (request.path === null) {
      if (item.name !== "/" || item.path !== "/") malformed()
    } else {
      const parent = request.path === "/" ? "" : request.path
      if (!item.name || item.name.includes("/") || item.path !== parent + "/" + item.name || posixDirectory(item.path) !== item.path) malformed()
    }
    return { name: item.name, path: item.path }
  })

  const total = value.total
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < entries.length) malformed()

  const rawNext = value.nextOffset
  let nextOffset: number | null = null
  if (rawNext !== null) {
    if (typeof rawNext !== "number" || !Number.isSafeInteger(rawNext)) malformed()
    // Daemon 保证 nextOffset 恰好是「请求 offset + 本页条数」：别的值会让页面漏条目或空转，一律拒绝。
    if (rawNext <= request.offset || rawNext !== request.offset + entries.length || rawNext > total) malformed()
    nextOffset = rawNext
  }

  return { path, home, entries, total, nextOffset }
}

/** Daemon 通道的错误换成列目录的固定错误码；未知原因一律按读取失败处理。 */
function mapDaemonError(error: unknown): AcpDirectoryError {
  if (error instanceof AcpDirectoryError) return error
  const code = isRecord(error) && typeof error.code === "string" ? error.code : ""
  if (code === DAEMON_RPC_ERROR.OFFLINE || code === "daemon_host_offline") return directoryError(ACP_DIRECTORY_ERROR.OFFLINE)
  if (code === DAEMON_RPC_ERROR.NOT_SUPPORTED) return directoryError(ACP_DIRECTORY_ERROR.UPGRADE)
  if (code === DAEMON_RPC_ERROR.INVALID_PATH) return directoryError(ACP_DIRECTORY_ERROR.INVALID_PATH)
  if (code === DAEMON_RPC_ERROR.NOT_FOUND) return directoryError(ACP_DIRECTORY_ERROR.NOT_FOUND)
  if (code === DAEMON_RPC_ERROR.ACCESS_DENIED) return directoryError(ACP_DIRECTORY_ERROR.DENIED)
  if (code === DAEMON_RPC_ERROR.TOO_LARGE) return directoryError(ACP_DIRECTORY_ERROR.TOO_LARGE)
  if (code === DAEMON_RPC_ERROR.TIMEOUT) return directoryError(ACP_DIRECTORY_ERROR.TIMEOUT)
  if (code === DAEMON_RPC_ERROR.BUSY || code === DAEMON_RPC_ERROR.HOST_BUSY) return directoryError(ACP_DIRECTORY_ERROR.BUSY)
  return directoryError(ACP_DIRECTORY_ERROR.FAILED)
}

export function createAcpDirectories(daemon: AcpDaemonService): AcpDirectories {
  return {
    async list(hostId, params) {
      let result: unknown
      try {
        result = await daemon.listDirs(hostId, { path: params.path, offset: params.offset })
      } catch (error) {
        throw mapDaemonError(error)
      }
      return parseDirectoryPage(result, params)
    },
  }
}

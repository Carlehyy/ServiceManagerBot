/**
 * `listDirs` RPC：列出某个目录的下一级文件夹，供使用者在平台上逐级选择工作目录。
 *
 * 平台传来的参数一律不可信：路径必须是对应系统的规范化绝对路径（拒绝相对路径、`..`、UNC 与设备命名空间），
 * 名称过滤只留下真正的文件夹（符号链接与目录联接不跟出去），排序后分页；结果 JSON 再按单帧上限兜一层，
 * 超限时从末尾裁条目并把 nextOffset 回退，续页既不丢也不重。
 * 文件系统访问全部走异步 API：Daemon 的心跳与 RPC 在同一个事件循环里，同步读盘会把心跳一起堵住。
 * 盘符并行探测并各设上限，断开的映射网络盘拖不住列盘符。
 */
import { readdir, stat } from "node:fs/promises"
import os from "node:os"
import {
  posixDirectory,
  DAEMON_LIST_DIRS_MAX_ENTRIES,
  DAEMON_LIST_DIRS_PAGE,
  DAEMON_RPC_ERROR,
  type DaemonDirEntry,
  type DaemonListDirsResult,
} from "../../smbot/src/agent/acp/daemon-protocol.js"
import type { Logger } from "./log.js"
import { RpcError } from "./rpc.js"

/** 单帧守护的上限：与 ACP 单帧同量级，给封装与转义留足余量。 */
export const DIRS_MAX_FRAME_BYTES = 1024 * 1024
/** 列目录的处理预算：超时回 daemon_timeout，迟到的结果由分发层丢弃。 */
export const LIST_DIRS_TIMEOUT_MS = 10_000
/**
 * 单个盘符的探测上限：断开的映射网络盘会让探测长时间不返回，超过上限按不存在处理，
 * 一个盘符拖不住整个列表（该盘上的路径仍可手输，由处理超时兜底）。
 */
export const DRIVE_PROBE_TIMEOUT_MS = 3_000

/** 与 `isWindowsAbsolute` 同一套长度上限。 */
const MAX_PATH_LENGTH = 4096
/** Windows 单个名称的上限（UTF-16 码元）。 */
const MAX_ENTRY_NAME_LENGTH = 255
const CONTROL = /[\u0000-\u001f\u007f]/
const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/
const INVALID_PATH_CHARS = /[<>|"?*]/
/** 条目名里不可能出现分隔符与冒号：出现了说明它不该被选成工作目录。 */
const INVALID_NAME_CHARS = /[<>|"?*:\\/]/
/**
 * Win32 解析路径时会剥掉一段末尾的空格与点：`.. ` 实际等价于 `..`，`a. ` 等价于 `a`。
 * 这样的段写进路径后与真实目录对不上，请求里一律拒绝，目录里也一律不列。
 */
const DISTORTED_SEGMENT = /[ .]$/
/** Windows 保留设备名：`NUL`、`NUL.txt`、`COM1` 这类段会被解析成设备而不是目录。 */
const RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const DRIVE_LETTERS = Array.from({ length: 26 }, (_, index) => String.fromCharCode(65 + index))

/** 目录条目：只用到 `Dirent` 的名称与「是否目录」两项，测试可以造假的。 */
export interface DirEntryLike {
  readonly name: string
  isDirectory(): boolean
}

/** 文件系统与环境访问；默认用真实实现，测试注入假实现（无权限、超大目录、奇怪的盘符与用户目录）。 */
export interface ListDirsOptions {
  posix?: boolean
  /** 读目录内容；默认 `fs.promises.readdir` + `withFileTypes`。 */
  readdir?: (dir: string) => Promise<readonly DirEntryLike[]>
  /** 盘符根是否存在；默认异步 stat `X:\`。 */
  driveExists?: (root: string) => Promise<boolean>
  /** 单个盘符的探测上限；测试可以调短。 */
  probeTimeoutMs?: number
  /** 当前用户目录；默认 `os.homedir()`。 */
  homedir?: () => string
  /** 成功时最多记一条：条数与耗时，不含目录内容。 */
  log?: Logger
  /** 单帧上限；测试可以调小。 */
  maxFrameBytes?: number
}

/**
 * 规范化请求路径；不合法返回 null。
 * 只接受带盘符的绝对路径：`C:\`、`C:\work`、`C:\work\`、`C:/work/x` 合法；
 * `C:\a\..\b`、`C:\a\.\b`、`C:\\a`、`\\server\share`、`\\.\C:\x`、`\\?\C:\x`、`relative`、
 * `/home/x`、`C:\a:b` 全部拒绝。盘符大小写保持调用方给的原样——回显与条目路径用同一种写法。
 */
export function normalizeDirPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PATH_LENGTH) return null
  if (CONTROL.test(value) || INVALID_PATH_CHARS.test(value)) return null
  if (!DRIVE_ABSOLUTE.test(value)) return null
  const drive = value.slice(0, 2)
  // 前缀已经保证第三个字符是分隔符：换成反斜杠后去掉这一层，剩下的每一段都不允许为空、`.`、`..` 或带冒号。
  const segments = value.slice(2).replaceAll("/", "\\").split("\\").slice(1)
  // 允许末尾一个空段（`C:\work\`）；`C:\\a`、`C:\a\\` 这种中间的空段仍然非法。
  if (segments.at(-1) === "") segments.pop()
  if (segments.length === 0) return `${drive}\\`
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || segment.includes(":")) return null
    if (DISTORTED_SEGMENT.test(segment) || RESERVED_DEVICE.test(segment)) return null
  }
  return `${drive}\\${segments.join("\\")}`
}

interface ListDirsQuery {
  path: string | null
  offset: number
  limit: number
}

/** 计数参数：非负安全整数，`limit` 另有 1 的下限。 */
function countOf(value: unknown, fallback: number, name: string, min: number): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new RpcError(DAEMON_RPC_ERROR.FAILED, `${name} 必须是不小于 ${min} 的整数`)
  }
  return value
}

/**
 * 参数校验：不信任平台传来的任何东西。
 * 路径问题回 daemon_invalid_path，分页参数或整体形状不对回 daemon_failed——语义不同，平台映射的文案也不同。
 */
function parseQuery(params: unknown, posix: boolean): ListDirsQuery {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new RpcError(DAEMON_RPC_ERROR.FAILED, "listDirs 参数无效")
  }
  const record = params as Record<string, unknown>
  let path: string | null
  if (record.path === null) {
    path = null
  } else {
    path = posix ? posixDirectory(record.path) : normalizeDirPath(record.path)
    // 缺 path 也不能当成「列盘符」：只有显式 null 才是列盘符。
    if (path === null) throw new RpcError(DAEMON_RPC_ERROR.INVALID_PATH, "路径必须是规范化绝对路径")
  }
  return {
    path,
    offset: countOf(record.offset, 0, "offset", 0),
    limit: Math.min(countOf(record.limit, DAEMON_LIST_DIRS_PAGE, "limit", 1), DAEMON_LIST_DIRS_PAGE),
  }
}

/** `listDirs` RPC：`path` 为 null 列盘符，否则列该目录的下一级文件夹。 */
export async function listDirs(params: unknown, options: ListDirsOptions = {}): Promise<DaemonListDirsResult> {
  const posix = options.posix ?? process.platform !== "win32"
  const query = parseQuery(params, posix)
  const startedAt = Date.now()
  const result = query.path !== null ? await listDirectory(query.path, query, options)
    : posix ? { path: null, home: posixDirectory((options.homedir ?? os.homedir)()), entries: [{ name: "/", path: "/" }], total: 1, nextOffset: null }
    : await listDrives(options)
  if (options.log !== undefined) {
    // 日志里只留条数与耗时：目录名可能带项目或客户信息。
    options.log.info("dirs", `列目录 entries=${result.entries.length} total=${result.total} 耗时=${Date.now() - startedAt}ms`)
  }
  return result
}

/** 默认探测：异步 stat 盘符根。同步探测会让 A: 软驱或断开的网络盘把心跳一起堵住。 */
async function probeDriveRoot(root: string): Promise<boolean> {
  try {
    await stat(root)
    return true
  } catch {
    return false
  }
}

/** 探测失败或超过上限都按不存在处理；迟到的结果直接丢弃。 */
async function withinDeadline(probe: Promise<boolean>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      probe,
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
        timer.unref()
      }),
    ])
  } catch {
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function listDrives(options: ListDirsOptions): Promise<DaemonListDirsResult> {
  const exists = options.driveExists ?? probeDriveRoot
  const timeoutMs = options.probeTimeoutMs ?? DRIVE_PROBE_TIMEOUT_MS
  // 26 个盘符并行探测、各设上限：断开的映射网络盘各等各的，既不互相拖延，也不拖到整个请求超时。
  const present = await Promise.all(DRIVE_LETTERS.map((letter) => withinDeadline(exists(`${letter}:\\`), timeoutMs)))
  const entries = DRIVE_LETTERS.filter((_, index) => present[index] === true)
    .map((letter) => ({ name: `${letter}:`, path: `${letter}:\\` }))
  // 盘符最多 26 个：列盘符忽略分页参数。
  return { path: null, home: homeOf(options), entries, total: entries.length, nextOffset: null }
}

/** 用户目录必须是规范化的盘符绝对路径才回报：平台可能直接把它当工作目录。 */
function homeOf(options: ListDirsOptions): string | null {
  try {
    return normalizeDirPath((options.homedir ?? os.homedir)())
  } catch {
    return null
  }
}

async function listDirectory(dir: string, query: ListDirsQuery, options: ListDirsOptions): Promise<DaemonListDirsResult> {
  let raw: readonly DirEntryLike[]
  try {
    raw = await (options.readdir ?? readDirectory)(dir)
  } catch (error) {
    throw mapError(error)
  }
  // 超大目录先拒掉：不排序、不切片，避免占目标机的内存与 CPU。
  if (raw.length > DAEMON_LIST_DIRS_MAX_ENTRIES) {
    throw new RpcError(DAEMON_RPC_ERROR.TOO_LARGE, `目录条目超过 ${DAEMON_LIST_DIRS_MAX_ENTRIES} 个`)
  }
  const posix = dir.startsWith("/")
  const base = posix ? (dir === "/" ? "/" : dir + "/") : dir.endsWith("\\") ? dir : `${dir}\\`
  const entries: DaemonDirEntry[] = []
  for (const entry of raw) {
    // 符号链接与目录联接在 Dirent 里是链接而不是目录：自然被排除，不跟出当前目录。
    if (!entry.isDirectory()) continue
    if (posix) {
      if (entry.name.startsWith("$") || entry.name.includes("/") || !entry.name || !posixDirectory(base + entry.name)) continue
    } else if (!isListableName(entry.name)) continue
    entries.push({ name: entry.name, path: `${base}${entry.name}` })
  }
  entries.sort(compareNames)
  const result: DaemonListDirsResult = {
    path: dir,
    home: null,
    entries: entries.slice(query.offset, query.offset + query.limit),
    total: entries.length,
    nextOffset: null,
  }
  fitFrame(result, entries.length, query.offset, options.maxFrameBytes ?? DIRS_MAX_FRAME_BYTES)
  return result
}

/**
 * 名称过滤：`$` 开头的是回收站、系统保留目录与安全软件诱饵目录；
 * 名称不合法的条目也不能当工作目录；解析时会变形或是保留设备名的名称，拼成的路径过不了 normalizeDirPath，
 * 列出来也展不开，同样不列。只看名字本身，不读内容。
 */
function isListableName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_ENTRY_NAME_LENGTH && !name.startsWith("$")
    && !CONTROL.test(name) && !INVALID_NAME_CHARS.test(name)
    && !DISTORTED_SEGMENT.test(name) && !RESERVED_DEVICE.test(name)
}

/** 不区分大小写升序；只有大小写不同时再按原始字符串排，保证同一目录的分页顺序稳定。 */
function compareNames(left: DaemonDirEntry, right: DaemonDirEntry): number {
  const a = left.name.toLowerCase()
  const b = right.name.toLowerCase()
  if (a !== b) return a < b ? -1 : 1
  if (left.name === right.name) return 0
  return left.name < right.name ? -1 : 1
}

/**
 * 单帧守护：结果 JSON 超过上限时从末尾逐条裁减（至少保留一条），并让 `nextOffset` 跟着回退到实际返回的条数，
 * 平台据此续页，既不丢也不重。名称本身可以到 255 个字符，满页确实能顶到 1 MiB。
 */
function fitFrame(result: DaemonListDirsResult, total: number, offset: number, maxBytes: number): void {
  for (;;) {
    result.nextOffset = offset + result.entries.length < total ? offset + result.entries.length : null
    if (result.entries.length <= 1) return
    if (Buffer.byteLength(JSON.stringify(result), "utf8") <= maxBytes) return
    result.entries.pop()
  }
}

function readDirectory(dir: string): Promise<readonly DirEntryLike[]> {
  return readdir(dir, { withFileTypes: true })
}

/** 文件系统错误映射到协议里固定的错误码：平台按码给中文说明，不解析 message。 */
function mapError(error: unknown): RpcError {
  if (error instanceof RpcError) return error
  const code = typeof error === "object" && error !== null ? (error as NodeJS.ErrnoException).code : undefined
  switch (code) {
    case "ENOENT":
    case "ENOTDIR":
      return new RpcError(DAEMON_RPC_ERROR.NOT_FOUND, "目录不存在")
    case "EPERM":
    case "EACCES":
      return new RpcError(DAEMON_RPC_ERROR.ACCESS_DENIED, "无权读取该目录")
    case "ENAMETOOLONG":
      return new RpcError(DAEMON_RPC_ERROR.INVALID_PATH, "路径过长")
    default:
      return new RpcError(DAEMON_RPC_ERROR.FAILED, `读取目录失败${code === undefined ? "" : `（${code}）`}`)
  }
}

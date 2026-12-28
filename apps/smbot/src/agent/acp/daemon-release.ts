/**
 * Daemon 安装包（单文件 EXE）的读取：平台从固定目录取包，用于首次安装的下载与在线升级。
 * 目录里的文件被替换或半写入时宁可当作没有安装包，也不下发损坏的程序。
 */
import { createHash } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

export const DAEMON_EXE_NAME = "smbot-daemon.exe"
export const DAEMON_RELEASE_FILE = "release.json"

export interface DaemonRelease {
  version: string
  sha256: string
  size: number
  dir: string
  builtAt: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 读出整个安装包并与说明里的 SHA-256 比对；读不出来或对不上返回 false。 */
function bytesMatch(exe: string, sha256: string): boolean {
  try {
    return createHash("sha256").update(readFileSync(exe)).digest("hex") === sha256
  } catch {
    return false
  }
}

/**
 * 哈希校验结果按「说明里的哈希 + 文件身份（大小、修改时间、文件号）」缓存。
 * 概览、配对、下载、升级都会来问安装包可用不可用，而校验一次要读完整整个文件；
 * 安装包只在发布时更换，文件被重新写入或说明文件里的哈希变了才会重新校验。
 * 缓存只影响「可用不可用」的判断；真正下发的字节由 readDaemonExe 每次重新复核。
 */
const verified = new Map<string, { key: string; ok: boolean }>()

/** 目录里没有安装包，或安装包与说明文件对不上时返回 null。 */
export function readDaemonRelease(dir: string, posix = false): DaemonRelease | null {
  const file = path.join(dir, posix ? "release-posix.json" : DAEMON_RELEASE_FILE)
  const exe = path.join(dir, posix ? "smbot-daemon.cjs" : DAEMON_EXE_NAME)
  if (!existsSync(file) || !existsSync(exe)) return null
  try {
    const doc: unknown = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
    if (!isRecord(doc) || typeof doc.version !== "string" || !/^[\w.+-]{1,32}$/.test(doc.version)) return null
    if (typeof doc.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(doc.sha256)) return null
    const stat = statSync(exe)
    const size = stat.size
    if (!Number.isSafeInteger(doc.size) || doc.size !== size || size < 1024 || size > 512 * 1024 * 1024) return null
    // 同长度替换时大小看不出差别，必须核对 SHA-256：配对与概览不能给出一个装不上的安装命令。
    const key = `${doc.sha256}:${size}:${stat.mtimeMs}:${stat.ino}`
    const cached = verified.get(exe)
    let ok: boolean
    if (cached?.key === key) {
      ok = cached.ok
    } else {
      ok = bytesMatch(exe, doc.sha256)
      if (verified.size >= 16) verified.clear()
      verified.set(exe, { key, ok })
    }
    if (!ok) return null
    return { version: doc.version, sha256: doc.sha256, size, dir, builtAt: typeof doc.builtAt === "string" ? doc.builtAt : null }
  } catch {
    return null
  }
}

/** 读出安装包并复核哈希；不一致返回 null。 */
export function readDaemonExe(release: DaemonRelease, posix = false): Buffer | null {
  try {
    const exe = readFileSync(path.join(release.dir, posix ? "smbot-daemon.cjs" : DAEMON_EXE_NAME))
    if (exe.length !== release.size) return null
    return createHash("sha256").update(exe).digest("hex") === release.sha256 ? exe : null
  } catch {
    return null
  }
}

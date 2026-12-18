/**
 * 本地日志。
 *
 * 只记帧类型、流/请求 ID、字节数与错误码：帧内容可能含 ACP 会话正文，令牌、配对码、证书 PEM
 * 一律不进日志。写盘失败不能影响 Daemon 运行，因此所有 IO 都用 try/catch 兜住。
 */
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs"
import path from "node:path"
import { DAEMON_LOG_KEEP, DAEMON_LOG_MAX_BYTES } from "./paths.js"

export type LogLevel = "info" | "warn" | "error"

export interface Logger {
  log(level: LogLevel, tag: string, message: string): void
  info(tag: string, message: string): void
  warn(tag: string, message: string): void
  error(tag: string, message: string): void
}

/** 与仓库 `apps/smbot/src/logger.ts` 的 `nowText` 同一个格式，便于两边日志对照。 */
export function nowText(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export interface FileLoggerOptions {
  file: string
  /** 同时写 stderr：`run` 是 GUI 子系统的副本，stderr 落到空设备；交互命令仍能看到。 */
  echo?: boolean
  maxBytes?: number
  keep?: number
  now?: () => Date
}

/** 轮转：`daemon.log` 超过上限时改名成 `.1`，旧文件依次后移，最后一个丢弃。 */
function rotate(file: string, maxBytes: number, keep: number): void {
  let size: number
  try {
    size = statSync(file).size
  } catch {
    return
  }
  if (size <= maxBytes) return
  try {
    rmSync(`${file}.${keep}`, { force: true })
  } catch {
    // 删不掉就继续：最多多留一个旧文件。
  }
  for (let index = keep - 1; index >= 1; index -= 1) {
    try {
      renameSync(`${file}.${index}`, `${file}.${index + 1}`)
    } catch {
      // 目标不存在是正常情况。
    }
  }
  try {
    renameSync(file, `${file}.1`)
  } catch {
    // 改名失败时下一次写入继续追加。
  }
}

export function createFileLogger(options: FileLoggerOptions): Logger {
  const maxBytes = options.maxBytes ?? DAEMON_LOG_MAX_BYTES
  const keep = options.keep ?? DAEMON_LOG_KEEP
  const now = options.now ?? (() => new Date())
  let dirReady = false

  const write = (level: LogLevel, tag: string, message: string): void => {
    const line = `[${nowText(now())}] [${level}] [${tag}] ${message}\n`
    if (options.echo === true) {
      try {
        process.stderr.write(line)
      } catch {
        // stderr 不可写（GUI 子系统）时只依赖文件。
      }
    }
    try {
      if (!dirReady) {
        mkdirSync(path.dirname(options.file), { recursive: true })
        dirReady = true
      }
      rotate(options.file, maxBytes, keep)
      appendFileSync(options.file, line, "utf8")
    } catch {
      // 磁盘满、权限不足等：日志不能反过来拖垮 Daemon。
    }
  }

  return {
    log: write,
    info: (tag, message) => write("info", tag, message),
    warn: (tag, message) => write("warn", tag, message),
    error: (tag, message) => write("error", tag, message),
  }
}

/** 测试与单元测试用的内存日志：既能断言，又不落盘。 */
export function createMemoryLogger(): Logger & { lines: string[] } {
  const lines: string[] = []
  const write = (level: LogLevel, tag: string, message: string): void => {
    lines.push(`[${level}] [${tag}] ${message}`)
  }
  return { lines, log: write, info: (t, m) => write("info", t, m), warn: (t, m) => write("warn", t, m), error: (t, m) => write("error", t, m) }
}

export const silentLogger: Logger = { log: () => {}, info: () => {}, warn: () => {}, error: () => {} }

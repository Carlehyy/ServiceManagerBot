import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

const RENAME_RETRY_WINDOW_MS = 500
const RENAME_RETRY_DELAY_MS = 20
const RETRYABLE_RENAME_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"])
const waitArray = new Int32Array(new SharedArrayBuffer(4))

function shouldRetryRename(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return process.platform === "win32" && RETRYABLE_RENAME_ERRORS.has(code ?? "")
}

/**
 * 把临时文件替换到目标位置。Windows 的杀软或刚关闭的句柄可能短暂锁住目标：
 * 只同步短等并重试 rename，绝不删除旧目标。
 */
function replaceWithRetry(tmp: string, filePath: string): void {
  const retryDeadline = Date.now() + RENAME_RETRY_WINDOW_MS
  for (;;) {
    try {
      fs.renameSync(tmp, filePath)
      break
    } catch (error) {
      if (!shouldRetryRename(error)) throw error
      const remaining = retryDeadline - Date.now()
      if (remaining <= 0) throw error
      Atomics.wait(waitArray, 0, 0, Math.min(RENAME_RETRY_DELAY_MS, remaining))
    }
  }
}

/**
 * 原子写：内容先写进同目录的随机临时名文件（独占创建），再替换到目标位置。
 * 无论成败都不遗留临时文件；失败时目标文件保持原样。
 */
function writeAtomically(filePath: string, writeTmp: (tmp: string) => void): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomUUID()}.tmp`
  try {
    writeTmp(tmp)
    replaceWithRetry(tmp, filePath)
  } finally {
    try { fs.unlinkSync(tmp) } catch { /* rename 成功后临时路径已不存在；失败时尽力清理。 */ }
  }
}

export function atomicWriteText(filePath: string, text: string, maxBytes = 2 * 1024 * 1024, mode?: number): void {
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error(`内容超过 ${maxBytes} 字节`)
  writeAtomically(filePath, (tmp) => fs.writeFileSync(tmp, text, { encoding: "utf8", flag: "wx", mode }))
}

/** 二进制原子写：与文本写入共用同一套临时文件、替换与重试策略。 */
export function atomicWriteBuffer(filePath: string, data: Buffer): void {
  writeAtomically(filePath, (tmp) => fs.writeFileSync(tmp, data, { flag: "wx" }))
}

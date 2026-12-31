import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs"

/** 只读有界的 JSONL 文件尾。区分文件缺失、读取失败和坏行，保留有效记录的写入顺序。 */
export function readRecordTail(file: string, maxBytes: number) {
  const rows: Record<string, unknown>[] = []
  if (!existsSync(file)) return { rows, dropped: 0, error: "" }
  let fd = -1
  try {
    fd = openSync(file, "r")
    const size = fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    readSync(fd, buf, 0, buf.length, start)
    const lines = buf.toString("utf8").split(/\r?\n/)
    let dropped = 0
    // 截断窗口的第一行可能不完整。
    for (let i = start > 0 ? 1 : 0; i < lines.length; i++) {
      const line = lines[i]!
      if (!line.trim()) continue
      try {
        const value = JSON.parse(line)
        if (value && typeof value === "object" && !Array.isArray(value)) {
          rows.push(value)
          continue
        }
      } catch { /* 与非对象行一并计数 */ }
      dropped++
    }
    return { rows, dropped, error: "" }
  } catch (error) {
    return { rows: [], dropped: 0, error: error instanceof Error ? error.message : String(error) }
  } finally {
    if (fd >= 0) try { closeSync(fd) } catch { /* 已关闭 */ }
  }
}

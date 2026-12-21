import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { chmod, link, lstat, open, realpath, rename, unlink } from "node:fs/promises"
import { basename, dirname, extname, join } from "node:path"
import type { WorkspaceRequest, WorkspaceResult } from "../../smbot/src/agent/acp/daemon-protocol.js"

type Transfer = { file: string; hash: string; total: number; parts: Buffer[]; size: number; timer: NodeJS.Timeout }
const pending = new Map<string, Transfer>()
const writing = new Set<string>()

// Only the completed transfer touches disk. All chunks must name the same target and revision.
export async function saveOffice(file: string, p: WorkspaceRequest): Promise<WorkspaceResult> {
  const { expectedHash: hash, transferId: id, total } = p
  if (!/\.(docx|xlsx|pptx)$/i.test(file) || !hash || !/^[a-f0-9]{64}$/.test(hash) ||
    !id || !/^[a-f0-9-]{36}$/.test(id) || !total || !Number.isSafeInteger(total) || total < 1 ||
    total > 32 * 1024 * 1024 || !p.data || p.data.length > 350000) throw Error()
  const bytes = Buffer.from(p.data, "base64")
  if (!bytes.length || bytes.length > 256 * 1024 || bytes.toString("base64") !== p.data || p.offset + bytes.length > total) throw Error()
  let t = pending.get(id)
  if (!t && !p.offset && pending.size < 4) {
    const timer = setTimeout(() => pending.delete(id), 60000).unref()
    t = { file, hash, total, parts: [], size: 0, timer }
    pending.set(id, t)
  }
  if (!t || t.file !== file || t.hash !== hash || t.total !== total || t.size !== p.offset) throw Error()
  t.parts.push(bytes)
  t.size += bytes.length
  t.timer.refresh()
  if (t.size !== total) return { size: t.size }
  clearTimeout(t.timer)
  pending.delete(id)
  const lock = file.toLowerCase()
  if (writing.has(lock)) throw Error()
  writing.add(lock)
  try {
    return { size: total, savedName: await commit(file, hash, t.parts) }
  } finally { writing.delete(lock) }
}

async function commit(file: string, hash: string, parts: Buffer[]) {
  const dir = dirname(file)
  if (await realpath(dir) !== dir) throw Error()
  const tmp = join(dir, "." + randomUUID() + ".tmp")
  const staged = await open(tmp, "wx", 0o600)
  try {
    try {
      for (const part of parts) await staged.writeFile(part)
      await staged.sync()
    } finally { await staged.close() }
    const stat = await lstat(file).catch(err => {
      if (err.code !== "ENOENT") throw err
      return null
    })
    if (stat) {
      if (!stat.isFile() || stat.nlink !== 1 || await realpath(file) !== file) throw Error()
      const source = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      let matches = false
      try {
        const before = await source.stat()
        if (!before.isFile() || before.nlink !== 1 || before.ino !== stat.ino || before.dev !== stat.dev) throw Error()
        if (before.size <= 32 * 1024 * 1024 && (before.mode & 0o222)) {
          const digest = createHash("sha256")
          for await (const part of source.createReadStream({ autoClose: false, end: before.size })) digest.update(part)
          matches = digest.digest("hex") === hash
        }
      } finally { await source.close() }
      if (matches && process.platform !== "win32") await chmod(tmp, stat.mode & 0o777)
      const last = await lstat(file)
      if (matches && last.ino === stat.ino && last.ctimeMs === stat.ctimeMs && last.nlink === 1 && await realpath(file) === file) {
        await rename(tmp, file)
        return basename(file)
      }
    }
    const ext = extname(file)
    const name = basename(file, ext).slice(0, 60) + "-冲突副本-" + randomUUID().slice(0, 8) + ext
    if (await realpath(dir) !== dir) throw Error()
    await link(tmp, join(dir, name))
    return name
  } finally { await unlink(tmp).catch(() => {}) }
}

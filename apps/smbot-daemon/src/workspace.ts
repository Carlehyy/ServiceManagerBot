import { ensureWorkspace } from "./background.js"
import { saveOffice } from "./workspace-save.js"
import { workspaceGit } from "./workspace-git.js"
import { constants } from "node:fs"
import { lstat, mkdir, open, opendir, readdir, realpath } from "node:fs/promises"
import path from "node:path"
import { DAEMON_RPC_ERROR, type WorkspaceRequest, type WorkspaceResult } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { RpcError } from "./rpc.js"

function validPart(name: string) {
  return name.length > 0 && name.length <= 255 && name !== "." && name !== ".." &&
    !/[\\/:\x00-\x1f]/.test(name) && !/[. ]$/.test(name) &&
    !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)
}

const chunk = 256 * 1024
export async function workspaceRpc(input: unknown): Promise<WorkspaceResult> {
  try {
    const p = input as WorkspaceRequest
    if (!path.isAbsolute(p.root) || typeof p.path !== "string" || !Number.isSafeInteger(p.offset) || p.offset < 0) throw Error()
    ensureWorkspace(p.root)
    const root = await realpath(p.root)
    if (((p.action === "upload" || p.action === "save") && root === path.parse(root).root) || !(await lstat(root)).isDirectory()) throw Error()
    const parts = p.path ? p.path.split("/") : []
    if (parts.length > 100 || !parts.every(validPart)) throw Error()
    const writing = p.action === "upload"
    if (writing) {
      // Never overwrite an existing workspace file. Only append to a server-generated attachment.
      if (parts.length !== 3 || parts[0] !== "附件" || !/^[a-f0-9-]{36}$/.test(parts[1]!) || !p.data || p.data.length > 350000) throw Error()
    }
    let file = root
    for (const [i, part] of parts.entries()) {
      file = path.join(file, part)
      if (p.action === "save" && i === parts.length - 1) return await saveOffice(file, p)
      if (writing && i === 2 && !p.offset) break
      if (writing && !p.offset) {
        try { await mkdir(file, { mode: 0o700 }) }
        catch (err) { if (i !== 0 || (err as NodeJS.ErrnoException).code !== "EEXIST") throw err }
      }
      if ((await lstat(file)).isSymbolicLink() || await realpath(file) !== file) throw Error()
    }
    if (p.action === "list") {
      const names = (await readdir(file, { withFileTypes: true })).filter(d => validPart(d.name) && (d.isDirectory() || d.isFile()))
      const changes = p.skipGit ? new Map<string, string>() : await workspaceGit(file)
      const items: NonNullable<WorkspaceResult["entries"]> = names.map(d => ({
        name: d.name, directory: d.isDirectory(), git: changes.get(d.name),
      }))
      const existing = new Set(names.map(d => d.name))
      for (const [name, git] of changes) {
        if (git === "D" && validPart(name) && !existing.has(name)) items.push({ name, directory: false, git, deleted: true })
      }
      items.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name))
      // Keep archive traversal strict. For the browser, paginate accessible entries
      // rather than leaking denied names or skipping the next page after filtering.
      if (p.skipGit) return { entries: items.slice(p.offset,p.offset + 100), more: p.offset + 100 < items.length }
      const visible: typeof items = []
      for (let i = 0; i < items.length && visible.length <= p.offset + 100; i += 16) {
        const batch = items.slice(i,i+16)
        const readable = await Promise.all(batch.map(async entry => {
          if (entry.deleted) return true
          const child = path.join(file,entry.name)
          try {
            const stat = await lstat(child)
            if (stat.isSymbolicLink() || await realpath(child) !== child) return false
            if (entry.directory && stat.isDirectory()) await (await opendir(child)).close()
            else if (stat.isFile() && stat.nlink === 1) await (await open(child,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))).close()
            else return false
            return true
          } catch { return false }
        }))
        visible.push(...batch.filter((_,index) => readable[index]))
      }
      return { canEdit: root !== path.parse(root).root, entries: visible.slice(p.offset,p.offset+100), more: visible.length > p.offset + 100 }
    }
    if (!parts.length || (!writing && p.action !== "read")) throw Error()
    if (!writing && !(await lstat(file)).isFile()) throw Error()
    const flags = writing ? constants.O_WRONLY | (p.offset ? constants.O_APPEND : constants.O_CREAT | constants.O_EXCL) : constants.O_RDONLY
    const handle = await open(file, flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.nlink !== 1 || await realpath(file) !== file) throw Error()
      if (writing) {
        const data = Buffer.from(p.data!, "base64")
        if (data.length > chunk || stat.size !== p.offset || p.offset + data.length > 32 * 1024 * 1024) throw Error()
        await handle.writeFile(data)
        return { size: p.offset + data.length }
      }
      if (p.offset > stat.size) throw Error()
      const buffer = Buffer.alloc(Math.min(chunk, stat.size - p.offset))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, p.offset)
      return { canEdit: root !== path.parse(root).root && /\.(docx|xlsx|pptx)$/i.test(file) || undefined, size: stat.size, data: buffer.subarray(0, bytesRead).toString("base64") }
    } finally { await handle.close() }
  } catch (err) {
    if ((input as WorkspaceRequest | null)?.action === "list" && (err as NodeJS.ErrnoException).code === "ENOENT") return { missing: true }
    throw new RpcError(DAEMON_RPC_ERROR.FAILED, "无法访问工作空间中的文件或目录")
  }
}

import { posix, win32 } from "node:path"
import { normalizeDirectoryPath } from "../agent/acp/directories.js"
import { posixDirectory } from "../agent/acp/daemon-protocol.js"
import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify"
import type { ManagedAgent } from "../agent/acp/registry.js"
import type { AcpDaemonService } from "../agent/acp/daemon-service.js"

const MAX = 32 * 1024 * 1024
const CHUNK = 256 * 1024
const safeName = (name: unknown): name is string => typeof name === "string" && name.length > 0 &&
  name.length <= 255 && !/[\\/:\x00-\x1f]/.test(name) && !/[. ]$/.test(name)

export function registerEmployeeFiles(app: FastifyInstance, daemon: AcpDaemonService | undefined,
  owned: (req: FastifyRequest, reply: FastifyReply, id: string) => ManagedAgent | null) {
  const base = "/api/admin/digital-employee/agents/:id/files"
  type Params = { id: string }
  app.post<{ Params: Params }>(base, { bodyLimit: Math.ceil(MAX * 4 / 3) + 4096 }, async (req, reply) => {
    const agent = owned(req, reply, req.params.id)
    if (!agent) return
    const { name, data } = (req.body ?? {}) as Record<string, unknown>
    if (!safeName(name) || typeof data !== "string" || !data || data.length > Math.ceil(MAX * 4 / 3)) {
      return reply.code(400).send({ error: "请选择有效文件，单个不超过 32 MiB" })
    }
    const bytes = Buffer.from(data, "base64")
    if (bytes.length > MAX || bytes.toString("base64") !== data) return reply.code(400).send({ error: "文件数据无效" })
    const path = "附件/" + randomUUID() + "/" + name
    try {
      for (let offset = 0; offset < bytes.length; offset += CHUNK) {
        const end = Math.min(bytes.length, offset + CHUNK)
        const result = await daemon?.workspace(agent.host.id, { root: agent.profile.cwd, action: "upload", path, offset,
          data: bytes.subarray(offset, end).toString("base64") })
        if (result?.size !== end) throw Error()
      }
      return { path }
    } catch { return reply.code(409).send({ error: "上传失败，请检查目录写入权限及 Daemon 连接后重试" }) }
  })

  app.get<{ Params: Params; Querystring: { directory?: string; path?: string; download?: string; offset?: string } }>(base, async (req, reply) => {
    const agent = owned(req, reply, req.params.id)
    if (!agent) return
    const relative = req.query.path ?? ""
    const offset = Number(req.query.offset ?? 0)
    if (typeof relative !== "string" || relative.length > 4096 || (relative && !relative.split("/").every(safeName)) || !Number.isSafeInteger(offset) || offset < 0) {
      return reply.code(400).send({ error: "文件路径无效" })
    }
    reply.header("cache-control", "private, no-store")
    // 上传始终使用已登记的 cwd。仅所有者读取时允许切换至其他本地绝对目录。
    const windows = agent.host.os === "windows"
    const fs = windows ? win32 : posix
    const requested = req.query.directory
    if (requested !== undefined && typeof requested !== "string") return reply.code(400).send({ error: "文件路径无效" })
    const directory = requested === undefined ? agent.profile.cwd
      : windows ? normalizeDirectoryPath(requested) : posixDirectory(requested)
    if (!directory || agent.host.ownerId !== agent.ownerId) return reply.code(400).send({ error: "请输入目标电脑上的有效绝对目录" })
    // 从盘符或 / 逐段检查，不能将用户输入直接作为 RPC 的可信根。
    const root = requested === undefined ? directory : fs.parse(directory).root
    const path = [directory.slice(root.length).split(fs.sep).join("/"), relative].filter(Boolean).join("/")
    const current = fs.join(directory, relative)
    const parent = fs.dirname(current)
    try {
      if (!daemon) throw Error()
      if (req.query.download !== "1") {
        const page = await daemon.workspace(agent.host.id, { root, path, action: "list", offset })
        if (!Array.isArray(page.entries) || page.entries.length > 100 ||
          page.entries.some(entry => !safeName(entry.name) || typeof entry.directory !== "boolean")) throw Error()
        return { current, parent: parent === current ? null : parent, entries: page.entries.map(({ name, directory }) => ({ name, directory })), more: page.more === true }
      }
      const read = (offset: number) => daemon.workspace(agent.host.id, { root, path, action: "read", offset })
      const first = await read(0)
      const size = first.size
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || typeof first.data !== "string") throw Error()
      async function* contents(length: number) {
        let pos = 0
        while (pos < length) {
          const part = pos ? await read(pos) : first
          if (part.size !== length || typeof part.data !== "string") throw Error("文件已变化")
          const data = Buffer.from(part.data, "base64")
          if (!data.length || data.length > CHUNK || pos + data.length > length) throw Error("文件读取失败")
          pos += data.length
          yield data
        }
      }
      return reply.type("application/octet-stream").header("content-length", size)
        .header("content-disposition", "attachment; filename*=UTF-8''" + encodeURIComponent(path.split("/").at(-1)!).replaceAll("'", "%27"))
        .header("x-content-type-options", "nosniff").send(Readable.from(contents(size)))
    } catch { return reply.code(409).send({ error: "工作空间不可用，请检查文件权限、电脑连接和 Daemon 版本后重试" }) }
  })
}
